import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { ContractRepository } from "./contracts.js";
import { buildContractExpiryCalendar } from "./ics.js";
import { startServer } from "./server.js";

interface ParsedArgs {
  command: string;
  options: Record<string, string | boolean>;
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2));
  const baseConfig = loadConfig();
  const config = {
    ...baseConfig,
    databasePath: getStringOption(options, "db") ?? baseConfig.databasePath,
    outputPath: getStringOption(options, "output") ?? baseConfig.outputPath,
    host: getStringOption(options, "host") ?? baseConfig.host,
    port: getNumberOption(options, "port") ?? baseConfig.port
  };

  switch (command) {
    case "init-db":
      initializeDatabase(config.databasePath);
      break;
    case "seed-sample":
      seedSampleData(config.databasePath);
      break;
    case "generate":
      generateCalendar(config.databasePath, config.outputPath, config.calendarName);
      break;
    case "serve":
      startServer(config);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

function initializeDatabase(databasePath: string): void {
  const repository = new ContractRepository(databasePath);
  try {
    repository.initialize();
    console.log(`SQLite database is ready: ${databasePath}`);
  } finally {
    repository.close();
  }
}

function seedSampleData(databasePath: string): void {
  const repository = new ContractRepository(databasePath);
  try {
    repository.initialize();
    repository.seedSampleData();
    console.log(`Sample contract data is ready: ${databasePath}`);
  } finally {
    repository.close();
  }
}

function generateCalendar(databasePath: string, outputPath: string, calendarName: string): void {
  const repository = new ContractRepository(databasePath);
  try {
    repository.initialize();
    const contracts = repository.listActiveContracts();
    const calendar = buildContractExpiryCalendar(contracts, { calendarName });
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, calendar, "utf8");
    console.log(`Generated ${contracts.length} contract reminders: ${outputPath}`);
  } finally {
    repository.close();
  }
}

function parseArgs(args: string[]): ParsedArgs {
  const [command = "help", ...rest] = args;
  const options: Record<string, string | boolean> = {};

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!arg.startsWith("--")) {
      continue;
    }

    const key = arg.slice(2);
    const next = rest[index + 1];
    if (next && !next.startsWith("--")) {
      options[key] = next;
      index += 1;
    } else {
      options[key] = true;
    }
  }

  return { command, options };
}

function getStringOption(options: Record<string, string | boolean>, key: string): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

function getNumberOption(options: Record<string, string | boolean>, key: string): number | undefined {
  const value = getStringOption(options, key);
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid --${key} value: ${value}`);
  }

  return parsed;
}

function printHelp(): void {
  console.log(`
Usage:
  npm start -- init-db [--db ./data/contracts.sqlite]
  npm start -- seed-sample [--db ./data/contracts.sqlite]
  npm start -- generate [--db ./data/contracts.sqlite] [--output ./dist/contracts.ics]
  npm start -- serve [--db ./data/contracts.sqlite] [--host 127.0.0.1] [--port 3000]

Commands:
  init-db      Create SQLite schema.
  seed-sample  Insert sample data when the table is empty.
  generate     Generate an ICS file from active contracts.
  serve        Start an HTTP service exposing webhook, ICS, logs, and health endpoints.
`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
