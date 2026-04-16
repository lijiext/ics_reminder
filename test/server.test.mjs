import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startServer } from "../dist/server.js";

const defaultConfig = {
  databasePath: "",
  outputPath: "",
  host: "127.0.0.1",
  port: 0,
  calendarName: "合同到期提醒",
  webhookSecret: "webhook-secret",
  calendarToken: "calendar-token",
  adminToken: "admin-token",
  maxBodyBytes: 1024 * 1024
};

const ticketOne = {
  id: "ticket-001",
  userName: "张三",
  expiresAt: "2026-05-01T10:00:00+08:00",
  description: "A 产品 120 件",
  reminderDaysBefore: 1
};

const ticketTwo = {
  id: "ticket-002",
  userName: "李四",
  expiresAt: "2026-05-10T18:00:00+08:00",
  description: "B 产品 80 件",
  reminderDaysBefore: 3
};

test("protected endpoints reject requests without configured tokens", async () => {
  await withServer(async ({ baseUrl }) => {
    const webhook = await postJson(`${baseUrl}/webhook/tickets`, {
      tickets: [ticketOne]
    });
    assert.equal(webhook.status, 401);
    assert.equal((await webhook.json()).error, "Unauthorized");

    const calendar = await fetch(`${baseUrl}/contracts.ics`);
    assert.equal(calendar.status, 401);
    assert.equal(await calendar.text(), "Unauthorized");

    const logs = await fetch(`${baseUrl}/sync-logs`);
    assert.equal(logs.status, 401);
    assert.equal((await logs.json()).error, "Unauthorized");
  });
});

test("webhook snapshots update the dynamic calendar and sync logs", async () => {
  await withServer(async ({ baseUrl }) => {
    const firstSync = await postJson(
      `${baseUrl}/webhook/tickets?source=test-system`,
      { tickets: [ticketOne, ticketTwo] },
      { "x-webhook-secret": "webhook-secret" }
    );
    const firstBody = await firstSync.json();

    assert.equal(firstSync.status, 200);
    assert.equal(firstBody.added, 2);
    assert.equal(firstBody.modified, 0);
    assert.equal(firstBody.deleted, 0);
    assert.equal(firstBody.itemCount, 2);

    const firstCalendar = await getText(
      `${baseUrl}/contracts.ics?token=calendar-token`
    );
    assert.match(firstCalendar, /BEGIN:VCALENDAR/);
    assert.match(firstCalendar, /UID:ticket-001@contract-expiry-ics/);
    assert.match(firstCalendar, /UID:ticket-002@contract-expiry-ics/);

    const changedTicketOne = {
      ...ticketOne,
      expiresAt: "2026-05-02T10:00:00+08:00",
      description: "A 产品 150 件",
      reminderDaysBefore: 2
    };
    const ticketThree = {
      id: "ticket-003",
      userName: "王五",
      expiresAt: "2026-05-20T09:30:00+08:00",
      description: "C 产品 20 件",
      reminderDaysBefore: 7
    };

    const secondSync = await postJson(
      `${baseUrl}/webhook/tickets?source=test-system`,
      { tickets: [changedTicketOne, ticketThree] },
      { "x-webhook-secret": "webhook-secret" }
    );
    const secondBody = await secondSync.json();

    assert.equal(secondSync.status, 200);
    assert.equal(secondBody.added, 1);
    assert.equal(secondBody.modified, 1);
    assert.equal(secondBody.deleted, 1);
    assert.equal(secondBody.changes.added[0].id, "ticket-003");
    assert.equal(secondBody.changes.modified[0].id, "ticket-001");
    assert.equal(secondBody.changes.deleted[0].id, "ticket-002");

    const latestCalendar = await getText(
      `${baseUrl}/contracts.ics?token=calendar-token`
    );
    assert.match(latestCalendar, /UID:ticket-001@contract-expiry-ics/);
    assert.match(latestCalendar, /UID:ticket-003@contract-expiry-ics/);
    assert.doesNotMatch(latestCalendar, /UID:ticket-002@contract-expiry-ics/);
    assert.match(latestCalendar, /A 产品 150 件/);

    const logs = await getJson(`${baseUrl}/sync-logs?token=admin-token&limit=1`);
    assert.equal(logs.ok, true);
    assert.equal(logs.logs.length, 1);
    assert.equal(logs.logs[0].added[0].id, "ticket-003");
    assert.equal(logs.logs[0].modified[0].id, "ticket-001");
    assert.equal(logs.logs[0].deleted[0].id, "ticket-002");
  });
});

test("webhook validation rejects unsafe or malformed payloads", async () => {
  await withServer(async ({ baseUrl }) => {
    const wrongContentType = await fetch(`${baseUrl}/webhook/tickets`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-webhook-secret": "webhook-secret"
      },
      body: JSON.stringify({ tickets: [ticketOne] })
    });
    assert.equal(wrongContentType.status, 415);

    const emptySnapshot = await postJson(
      `${baseUrl}/webhook/tickets`,
      { tickets: [] },
      { "x-webhook-secret": "webhook-secret" }
    );
    assert.equal(emptySnapshot.status, 400);
    assert.match((await emptySnapshot.json()).error, /at least one item/);

    const duplicateIds = await postJson(
      `${baseUrl}/webhook/tickets`,
      { tickets: [ticketOne, ticketOne] },
      { "x-webhook-secret": "webhook-secret" }
    );
    assert.equal(duplicateIds.status, 400);
    assert.match((await duplicateIds.json()).error, /Duplicate contract id/);
  });
});

test("webhook body size limit is enforced", async () => {
  await withServer({ maxBodyBytes: 64 }, async ({ baseUrl }) => {
    const response = await postJson(
      `${baseUrl}/webhook/tickets`,
      { tickets: [ticketOne] },
      { "x-webhook-secret": "webhook-secret" }
    );

    assert.equal(response.status, 413);
    assert.match((await response.json()).error, /Request body is too large/);
  });
});

async function withServer(overridesOrCallback, maybeCallback) {
  const overrides = typeof overridesOrCallback === "function"
    ? {}
    : overridesOrCallback;
  const callback = typeof overridesOrCallback === "function"
    ? overridesOrCallback
    : maybeCallback;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-ics-test-"));
  const config = {
    ...defaultConfig,
    ...overrides,
    databasePath: path.join(tempDir, "contracts.sqlite"),
    outputPath: path.join(tempDir, "contracts.ics")
  };
  const server = startServer(config);

  try {
    if (!server.listening) {
      await once(server, "listening");
    }

    const address = server.address();
    assert.ok(address && typeof address === "object");

    await callback({
      baseUrl: `http://127.0.0.1:${address.port}`,
      config
    });
  } finally {
    await closeServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers
    },
    body: JSON.stringify(body)
  });
}

async function getJson(url) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  return response.json();
}

async function getText(url) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  return response.text();
}
