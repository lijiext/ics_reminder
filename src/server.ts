import http from "node:http";
import { AddressInfo } from "node:net";
import { buildContractExpiryCalendar } from "./ics.js";
import { AppConfig } from "./types.js";
import { ContractRepository } from "./contracts.js";

const maxBodyBytes = 5 * 1024 * 1024;

export function startServer(config: AppConfig): http.Server {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

    if (request.method === "OPTIONS") {
      response.writeHead(204, corsHeaders());
      response.end();
      return;
    }

    if (request.method === "GET" && url.pathname === "/health") {
      response.writeHead(200, jsonHeaders());
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    if (request.method === "POST" && isWebhookPath(url.pathname)) {
      try {
        const payload = await readJsonBody(request);
        const source = url.searchParams.get("source")
          ?? request.headers["x-webhook-source"]?.toString()
          ?? "default";
        const result = syncWebhookPayload(config, payload, source);

        response.writeHead(200, jsonHeaders());
        response.end(JSON.stringify({
          ok: true,
          snapshotId: result.snapshotId,
          itemCount: result.itemCount,
          added: result.added.length,
          modified: result.modified.length,
          deleted: result.deleted.length,
          changes: result
        }));
      } catch (error) {
        response.writeHead(400, jsonHeaders());
        response.end(JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : "Invalid webhook payload"
        }));
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/sync-logs") {
      try {
        const limit = parseLimit(url.searchParams.get("limit"));
        const logs = loadSyncLogs(config, limit);
        response.writeHead(200, jsonHeaders());
        response.end(JSON.stringify({ ok: true, logs }));
      } catch (error) {
        response.writeHead(500, jsonHeaders());
        response.end(JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : "Unknown error"
        }));
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/contracts.ics") {
      try {
        const calendar = loadCalendar(config);
        response.writeHead(200, {
          ...corsHeaders(),
          "content-type": "text/calendar; charset=utf-8",
          "cache-control": "no-store",
          "content-disposition": 'inline; filename="contracts.ics"'
        });
        response.end(calendar);
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        response.end(error instanceof Error ? error.message : "Unknown error");
      }
      return;
    }

    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found. Use POST /webhook/contracts, POST /webhook/tickets, GET /contracts.ics, GET /sync-logs, or GET /health.");
  });

  server.on("error", (error) => {
    console.error(error instanceof Error ? `Failed to start ICS service: ${error.message}` : error);
    process.exitCode = 1;
  });

  server.listen(config.port, config.host, () => {
    const address = server.address() as AddressInfo;
    console.log(`ICS service listening on http://${address.address}:${address.port}/contracts.ics`);
  });

  return server;
}

function isWebhookPath(pathname: string): boolean {
  return pathname === "/webhook/contracts" || pathname === "/webhook/tickets";
}

function syncWebhookPayload(config: AppConfig, payload: unknown, source: string) {
  const repository = new ContractRepository(config.databasePath);
  try {
    repository.initialize();
    return repository.syncFromWebhook(payload, source);
  } finally {
    repository.close();
  }
}

function loadCalendar(config: AppConfig): string {
  const repository = new ContractRepository(config.databasePath);
  try {
    repository.initialize();
    const contracts = repository.listActiveContracts();
    return buildContractExpiryCalendar(contracts, { calendarName: config.calendarName });
  } finally {
    repository.close();
  }
}

function loadSyncLogs(config: AppConfig, limit: number): unknown[] {
  const repository = new ContractRepository(config.databasePath);
  try {
    repository.initialize();
    return repository.listSyncLogs(limit);
  } finally {
    repository.close();
  }
}

function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        reject(new Error(`Request body is too large. Limit is ${maxBodyBytes} bytes.`));
        request.destroy();
        return;
      }

      chunks.push(chunk);
    });

    request.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.trim() === "") {
          throw new Error("Request body must not be empty");
        }
        resolve(JSON.parse(text) as unknown);
      } catch (error) {
        reject(error);
      }
    });

    request.on("error", reject);
  });
}

function parseLimit(value: string | null): number {
  if (!value) {
    return 20;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("limit must be an integer between 1 and 100");
  }

  return parsed;
}

function jsonHeaders(): http.OutgoingHttpHeaders {
  return {
    ...corsHeaders(),
    "content-type": "application/json; charset=utf-8"
  };
}

function corsHeaders(): http.OutgoingHttpHeaders {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,x-webhook-source"
  };
}
