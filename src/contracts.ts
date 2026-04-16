import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  Contract,
  ContractChange,
  ContractRow,
  ContractSnapshot,
  IncomingContract,
  SyncResult
} from "./types.js";

export class ContractRepository {
  private readonly db: DatabaseSync;

  constructor(databasePath: string) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
    `);
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS contracts (
        id TEXT PRIMARY KEY,
        user_name TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        description TEXT NOT NULL,
        reminder_days_before INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (reminder_days_before >= 0)
      );

      CREATE INDEX IF NOT EXISTS idx_contracts_status_expires_at
      ON contracts(status, expires_at);

      CREATE TABLE IF NOT EXISTS webhook_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        source TEXT NOT NULL DEFAULT 'default',
        item_count INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id INTEGER NOT NULL,
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        added_json TEXT NOT NULL,
        modified_json TEXT NOT NULL,
        deleted_json TEXT NOT NULL,
        FOREIGN KEY(snapshot_id) REFERENCES webhook_snapshots(id)
      );
    `);
  }

  seedSampleData(referenceDate = new Date()): void {
    const count = this.db.prepare("SELECT COUNT(*) AS count FROM contracts").get() as {
      count: number;
    };
    if (count.count > 0) {
      return;
    }

    const insert = this.db.prepare(`
      INSERT INTO contracts (
        id,
        user_name,
        expires_at,
        description,
        reminder_days_before,
        status
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    const samples = [
      {
        id: "contract-001",
        userName: "张三",
        expiresAt: addDays(referenceDate, 7),
        description: "A 产品 120 件，年度服务合同",
        reminderDaysBefore: 1
      },
      {
        id: "contract-002",
        userName: "李四",
        expiresAt: addDays(referenceDate, 15),
        description: "B 产品 80 件，季度续约合同",
        reminderDaysBefore: 3
      },
      {
        id: "contract-003",
        userName: "王五",
        expiresAt: addDays(referenceDate, 30),
        description: "C 产品 20 件，试用转正式合同",
        reminderDaysBefore: 7
      }
    ];

    for (const sample of samples) {
      insert.run(
        sample.id,
        sample.userName,
        sample.expiresAt.toISOString(),
        sample.description,
        sample.reminderDaysBefore,
        "active"
      );
    }
  }

  listActiveContracts(): Contract[] {
    const rows = this.db.prepare(`
      SELECT
        id,
        user_name,
        expires_at,
        description,
        reminder_days_before,
        status
      FROM contracts
      WHERE status = 'active'
      ORDER BY expires_at ASC
    `).all() as ContractRow[];

    return rows.map(mapContractRow);
  }

  syncFromWebhook(payload: unknown, source = "default"): SyncResult {
    const contracts = normalizeIncomingPayload(payload);
    const activeBefore = this.listActiveContracts();
    const activeBeforeById = new Map(activeBefore.map((contract) => [contract.id, contract]));
    const incomingById = new Map(contracts.map((contract) => [contract.id, contract]));

    const added: ContractChange[] = [];
    const modified: ContractChange[] = [];
    const deleted: ContractChange[] = [];

    for (const contract of contracts) {
      const before = activeBeforeById.get(contract.id);
      const after = snapshotIncomingContract(contract);

      if (!before) {
        added.push({ id: contract.id, after });
        continue;
      }

      const beforeSnapshot = snapshotContract(before);
      if (!snapshotsEqual(beforeSnapshot, after)) {
        modified.push({ id: contract.id, before: beforeSnapshot, after });
      }
    }

    for (const contract of activeBefore) {
      if (!incomingById.has(contract.id)) {
        deleted.push({ id: contract.id, before: snapshotContract(contract) });
      }
    }

    this.db.exec("BEGIN");
    try {
      const snapshotResult = this.db.prepare(`
        INSERT INTO webhook_snapshots (source, item_count, payload_json)
        VALUES (?, ?, ?)
      `).run(source, contracts.length, JSON.stringify(payload));

      const upsert = this.db.prepare(`
        INSERT INTO contracts (
          id,
          user_name,
          expires_at,
          description,
          reminder_days_before,
          status,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          user_name = excluded.user_name,
          expires_at = excluded.expires_at,
          description = excluded.description,
          reminder_days_before = excluded.reminder_days_before,
          status = 'active',
          updated_at = CURRENT_TIMESTAMP
      `);

      for (const contract of contracts) {
        upsert.run(
          contract.id,
          contract.userName,
          contract.expiresAt.toISOString(),
          contract.description,
          contract.reminderDaysBefore
        );
      }

      const markDeleted = this.db.prepare(`
        UPDATE contracts
        SET status = 'deleted',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `);

      for (const change of deleted) {
        markDeleted.run(change.id);
      }

      const snapshotId = snapshotResult.lastInsertRowid;

      this.db.prepare(`
        INSERT INTO sync_logs (
          snapshot_id,
          added_json,
          modified_json,
          deleted_json
        ) VALUES (?, ?, ?, ?)
      `).run(
        snapshotResult.lastInsertRowid,
        JSON.stringify(added),
        JSON.stringify(modified),
        JSON.stringify(deleted)
      );

      this.db.exec("COMMIT");

      return {
        snapshotId: snapshotId.toString(),
        itemCount: contracts.length,
        added,
        modified,
        deleted
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listSyncLogs(limit = 20): unknown[] {
    return this.db.prepare(`
      SELECT
        id,
        snapshot_id,
        received_at,
        added_json,
        modified_json,
        deleted_json
      FROM sync_logs
      ORDER BY id DESC
      LIMIT ?
    `).all(limit).map((row) => {
      const log = row as {
        id: number;
        snapshot_id: number;
        received_at: string;
        added_json: string;
        modified_json: string;
        deleted_json: string;
      };

      return {
        id: log.id,
        snapshotId: log.snapshot_id,
        receivedAt: log.received_at,
        added: JSON.parse(log.added_json) as ContractChange[],
        modified: JSON.parse(log.modified_json) as ContractChange[],
        deleted: JSON.parse(log.deleted_json) as ContractChange[]
      };
    });
  }

  close(): void {
    this.db.close();
  }
}

function mapContractRow(row: ContractRow): Contract {
  const expiresAt = new Date(row.expires_at);
  if (Number.isNaN(expiresAt.getTime())) {
    throw new Error(`Invalid expires_at for contract ${row.id}: ${row.expires_at}`);
  }

  return {
    id: row.id,
    userName: row.user_name,
    expiresAt,
    description: row.description,
    reminderDaysBefore: row.reminder_days_before,
    status: row.status
  };
}

function normalizeIncomingPayload(payload: unknown): IncomingContract[] {
  const rawItems = extractItems(payload);
  if (rawItems.length === 0) {
    throw new Error("Webhook payload must contain at least one item");
  }

  if (rawItems.length > 5000) {
    throw new Error("Webhook payload cannot contain more than 5000 items");
  }

  const seenIds = new Set<string>();

  return rawItems.map((item, index) => {
    const record = asRecord(item, `items[${index}]`);
    const id = getRequiredString(
      record,
      ["id", "contractId", "ticketId", "workOrderId"],
      `items[${index}].id`,
      128
    );

    if (seenIds.has(id)) {
      throw new Error(`Duplicate contract id in webhook payload: ${id}`);
    }
    seenIds.add(id);

    const userName = getRequiredString(
      record,
      ["userName", "user_name", "username", "user", "customerName"],
      `items[${index}].userName`,
      200
    );
    const expiresAtText = getRequiredString(
      record,
      ["expiresAt", "expires_at", "expireTime", "expire_time", "expiredAt", "dueAt", "due_at"],
      `items[${index}].expiresAt`,
      100
    );
    const expiresAt = new Date(expiresAtText);
    if (Number.isNaN(expiresAt.getTime())) {
      throw new Error(`Invalid expiresAt for item ${id}: ${expiresAtText}`);
    }

    const description = getRequiredString(
      record,
      ["description", "summary", "brief", "remark", "content"],
      `items[${index}].description`,
      2000
    );
    const reminderDaysBefore = getOptionalInteger(
      record,
      ["reminderDaysBefore", "reminder_days_before", "remindDaysBefore", "alarmDaysBefore"],
      0,
      `items[${index}].reminderDaysBefore`
    );

    if (reminderDaysBefore < 0) {
      throw new Error(`reminderDaysBefore must be greater than or equal to 0 for item ${id}`);
    }

    return {
      id,
      userName,
      expiresAt,
      description,
      reminderDaysBefore
    };
  });
}

function extractItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }

  const record = asRecord(payload, "payload");
  for (const key of ["contracts", "tickets", "items", "data"]) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value;
    }
  }

  throw new Error(
    "Webhook payload must be an array or an object with contracts, tickets, items, or data array"
  );
}

function asRecord(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }

  return value as Record<string, unknown>;
}

function getRequiredString(
  record: Record<string, unknown>,
  keys: string[],
  fieldName: string,
  maxLength: number
): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") {
      return normalizeString(value, fieldName, maxLength);
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return normalizeString(String(value), fieldName, maxLength);
    }
  }

  throw new Error(`Missing required field: ${fieldName}`);
}

function normalizeString(value: string, fieldName: string, maxLength: number): string {
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new Error(`${fieldName} must be ${maxLength} characters or fewer`);
  }

  return normalized;
}

function getOptionalInteger(
  record: Record<string, unknown>,
  keys: string[],
  fallback: number,
  fieldName: string
): number {
  for (const key of keys) {
    const value = record[key];
    if (value === undefined || value === null || value === "") {
      continue;
    }

    const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
    if (!Number.isInteger(parsed)) {
      throw new Error(`Invalid integer field: ${fieldName}`);
    }

    return parsed;
  }

  return fallback;
}

function snapshotsEqual(left: ContractSnapshot, right: ContractSnapshot): boolean {
  return left.userName === right.userName
    && left.expiresAt === right.expiresAt
    && left.description === right.description
    && left.reminderDaysBefore === right.reminderDaysBefore;
}

function snapshotContract(contract: Contract): ContractSnapshot {
  return {
    id: contract.id,
    userName: contract.userName,
    expiresAt: contract.expiresAt.toISOString(),
    description: contract.description,
    reminderDaysBefore: contract.reminderDaysBefore
  };
}

function snapshotIncomingContract(contract: IncomingContract): ContractSnapshot {
  return {
    id: contract.id,
    userName: contract.userName,
    expiresAt: contract.expiresAt.toISOString(),
    description: contract.description,
    reminderDaysBefore: contract.reminderDaysBefore
  };
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  next.setMinutes(0, 0, 0);
  return next;
}
