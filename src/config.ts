import path from "node:path";
import { AppConfig } from "./types.js";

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

export function loadConfig(): AppConfig {
  return {
    databasePath: process.env.DATABASE_PATH ?? path.resolve("data", "contracts.sqlite"),
    outputPath: process.env.ICS_OUTPUT_PATH ?? path.resolve("dist", "contracts.ics"),
    host: process.env.HOST ?? "127.0.0.1",
    port: parsePort(process.env.PORT, 3000),
    calendarName: process.env.CALENDAR_NAME ?? "合同到期提醒"
  };
}
