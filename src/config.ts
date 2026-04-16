import path from "node:path";
import { AppConfig } from "./types.js";

const defaultMaxBodyBytes = 5 * 1024 * 1024;

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PORT value: ${value}`);
  }

  return parsed;
}

function parsePositiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name} value: ${value}`);
  }

  return parsed;
}

function optionalEnv(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized === "" ? undefined : normalized;
}

export function loadConfig(): AppConfig {
  return {
    databasePath: process.env.DATABASE_PATH ?? path.resolve("data", "contracts.sqlite"),
    outputPath: process.env.ICS_OUTPUT_PATH ?? path.resolve("dist", "contracts.ics"),
    host: process.env.HOST ?? "127.0.0.1",
    port: parsePort(process.env.PORT, 3000),
    calendarName: process.env.CALENDAR_NAME ?? "合同到期提醒",
    webhookSecret: optionalEnv(process.env.WEBHOOK_SECRET),
    calendarToken: optionalEnv(process.env.CALENDAR_TOKEN),
    adminToken: optionalEnv(process.env.ADMIN_TOKEN),
    corsOrigin: optionalEnv(process.env.CORS_ORIGIN),
    maxBodyBytes: parsePositiveInteger(process.env.MAX_BODY_BYTES, defaultMaxBodyBytes, "MAX_BODY_BYTES")
  };
}
