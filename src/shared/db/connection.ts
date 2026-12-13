import { Database } from "bun:sqlite";
import path from "path";
import { mkdirSync } from "fs";
import { DATA_DIR } from "../paths.ts";
import { CURRENT_SCHEMA_VERSION, initializeCurrentSchema } from "./current-schema.ts";

function log(context: string, ...args: unknown[]) {
  console.log(`[${new Date().toISOString()}] [db:${context}]`, ...args);
}

/** Open a database, creating the schema in an empty one. A database with any
 * other schema is refused; OCD does not convert databases. */
export function createDatabase(dbPathOrMemory: string): Database {
  const instance = new Database(dbPathOrMemory);
  instance.run("PRAGMA journal_mode = WAL");
  instance.run("PRAGMA foreign_keys = ON");
  instance.run("PRAGMA busy_timeout = 5000");
  if (isEmpty(instance)) initializeCurrentSchema(instance);
  else assertCurrentSchema(instance);
  return instance;
}

function isEmpty(instance: Database): boolean {
  return !instance.query(`SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`).get();
}

function assertCurrentSchema(instance: Database): void {
  const hasVersion = instance.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get();
  const version = hasVersion
    ? (instance.query("SELECT version FROM schema_version").get() as { version: number } | null)?.version
    : undefined;
  if (version !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`This OCD release needs database schema ${CURRENT_SCHEMA_VERSION}, but the database has ${version ?? "none"}`);
  }
}

const dataDir = DATA_DIR;
mkdirSync(dataDir, { recursive: true });

const dbPath = path.join(dataDir, "deploy.db");
log("init", `Opening database at ${dbPath}`);
const db = createDatabase(dbPath);
log("init", "Database opened successfully");

export default db;
