import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import { buildContractExpiryCalendar } from "./ics.js";
import { AppConfig } from "./types.js";
import { ContractRepository } from "./contracts.js";

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

export function startServer(config: AppConfig): http.Server {
  const server = http.createServer(async (request, response) => {
    const url = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "localhost"}`
    );

    if (request.method === "OPTIONS") {
      response.writeHead(204, corsHeaders(config));
      response.end();
      return;
    }

    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, config, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && isWebhookPath(url.pathname)) {
      try {
        requireSecret(request, config.webhookSecret, "x-webhook-secret");
        const payload = await readJsonBody(request, config.maxBodyBytes);
        const source = normalizeSource(
          url.searchParams.get("source")
            ?? request.headers["x-webhook-source"]?.toString()
            ?? "default"
        );
        const result = syncWebhookPayload(config, payload, source);

        sendJson(response, config, 200, {
          ok: true,
          snapshotId: result.snapshotId,
          itemCount: result.itemCount,
          added: result.added.length,
          modified: result.modified.length,
          deleted: result.deleted.length,
          changes: result
        });
      } catch (error) {
        const statusCode = getErrorStatusCode(error, 400);
        sendJson(response, config, statusCode, {
          ok: false,
          error: getPublicErrorMessage(error, "Invalid webhook payload")
        });
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/sync-logs") {
      try {
        requireSecret(
          request,
          config.adminToken,
          "x-admin-token",
          url.searchParams.get("token")
        );
        const limit = parseLimit(url.searchParams.get("limit"));
        const logs = loadSyncLogs(config, limit);
        sendJson(response, config, 200, { ok: true, logs });
      } catch (error) {
        const statusCode = getErrorStatusCode(error, 500);
        sendJson(response, config, statusCode, {
          ok: false,
          error: getPublicErrorMessage(error, "Unable to load sync logs")
        });
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/contracts.ics") {
      try {
        requireSecret(
          request,
          config.calendarToken,
          "x-calendar-token",
          url.searchParams.get("token")
        );
        const calendar = loadCalendar(config);
        response.writeHead(200, {
          ...securityHeaders(),
          ...corsHeaders(config),
          "content-type": "text/calendar; charset=utf-8",
          "cache-control": "no-store",
          "content-disposition": 'inline; filename="contracts.ics"'
        });
        response.end(calendar);
      } catch (error) {
        const statusCode = getErrorStatusCode(error, 500);
        sendText(
          response,
          config,
          statusCode,
          getPublicErrorMessage(error, "Unable to build calendar")
        );
      }
      return;
    }

    sendText(
      response,
      config,
      404,
      "Not found. Use POST /webhook/contracts, POST /webhook/tickets, GET /contracts.ics, GET /sync-logs, or GET /health."
    );
  });

  server.on("error", (error) => {
    console.error(
      error instanceof Error
        ? `Failed to start ICS service: ${error.message}`
        : error
    );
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

function readJsonBody(
  request: http.IncomingMessage,
  maxBodyBytes: number
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      reject(new HttpError(415, "content-type must be application/json"));
      return;
    }

    const contentLength = request.headers["content-length"];
    if (contentLength) {
      const parsed = Number.parseInt(contentLength, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        reject(new HttpError(400, "Invalid content-length header"));
        return;
      }

      if (parsed > maxBodyBytes) {
        reject(bodyTooLargeError(maxBodyBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;

    request.on("data", (chunk: Buffer) => {
      if (rejected) {
        return;
      }

      size += chunk.length;
      if (size > maxBodyBytes) {
        rejected = true;
        reject(bodyTooLargeError(maxBodyBytes));
        request.destroy();
        return;
      }

      chunks.push(chunk);
    });

    request.on("end", () => {
      if (rejected) {
        return;
      }

      try {
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.trim() === "") {
          throw new HttpError(400, "Request body must not be empty");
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

function bodyTooLargeError(maxBodyBytes: number): HttpError {
  return new HttpError(413, `Request body is too large. Limit is ${maxBodyBytes} bytes.`);
}

function normalizeSource(source: string): string {
  const normalized = source.trim();
  if (normalized === "") {
    return "default";
  }

  if (normalized.length > 100) {
    throw new HttpError(400, "source must be 100 characters or fewer");
  }

  return normalized;
}

function requireSecret(
  request: http.IncomingMessage,
  expectedSecret: string | undefined,
  headerName: string,
  queryToken?: string | null
): void {
  if (!expectedSecret) {
    return;
  }

  const actualSecret = queryToken
    ?? getBearerToken(request.headers.authorization)
    ?? request.headers[headerName]?.toString();

  if (!actualSecret || !secretsEqual(actualSecret, expectedSecret)) {
    throw new HttpError(401, "Unauthorized");
  }
}

function getBearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) {
    return undefined;
  }

  const [scheme, token] = authorization.split(" ");
  return scheme?.toLowerCase() === "bearer" && token ? token : undefined;
}

function secretsEqual(actual: string, expected: string): boolean {
  const actualHash = crypto.createHash("sha256").update(actual).digest();
  const expectedHash = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

function sendJson(
  response: http.ServerResponse,
  config: AppConfig,
  statusCode: number,
  body: unknown
): void {
  response.writeHead(statusCode, jsonHeaders(config));
  response.end(JSON.stringify(body));
}

function sendText(
  response: http.ServerResponse,
  config: AppConfig,
  statusCode: number,
  body: string
): void {
  response.writeHead(statusCode, {
    ...securityHeaders(),
    ...corsHeaders(config),
    "content-type": "text/plain; charset=utf-8"
  });
  response.end(body);
}

function getErrorStatusCode(error: unknown, fallback: number): number {
  if (error instanceof HttpError) {
    return error.statusCode;
  }

  if (isValidationError(error)) {
    return 400;
  }

  return fallback;
}

function getPublicErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof HttpError || isValidationError(error)) {
    return error instanceof Error ? error.message : fallback;
  }

  return fallback;
}

function isValidationError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return /^(Duplicate|Invalid|Missing|required|Webhook|reminderDaysBefore)/.test(error.message);
}

function jsonHeaders(config: AppConfig): http.OutgoingHttpHeaders {
  return {
    ...securityHeaders(),
    ...corsHeaders(config),
    "content-type": "application/json; charset=utf-8"
  };
}

function securityHeaders(): http.OutgoingHttpHeaders {
  return {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  };
}

function corsHeaders(config: AppConfig): http.OutgoingHttpHeaders {
  if (!config.corsOrigin) {
    return {};
  }

  return {
    "access-control-allow-origin": config.corsOrigin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": [
      "authorization",
      "content-type",
      "x-admin-token",
      "x-calendar-token",
      "x-webhook-secret",
      "x-webhook-source"
    ].join(","),
    "vary": "origin"
  };
}
