import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CURRENT_SCHEMA_VERSION } from "../../shared/db/current-schema.ts";
import { createDatabase } from "../../shared/db/connection.ts";

test("an empty database gets the current schema, reopening keeps its data, any other schema is refused", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ocd-schema-"));
  const filename = path.join(dir, "deploy.db");
  try {
    const created = createDatabase(filename);
    created.run("INSERT INTO settings (key,value) VALUES ('existing','preserved')");
    created.close();
    const reopened = createDatabase(filename);
    expect(reopened.query("SELECT version FROM schema_version").get()).toEqual({ version: CURRENT_SCHEMA_VERSION });
    expect(reopened.query("SELECT value FROM settings WHERE key='existing'").get()).toEqual({ value: "preserved" });
    reopened.run("UPDATE schema_version SET version = version - 1");
    reopened.close();
    expect(() => createDatabase(filename)).toThrow(`needs database schema ${CURRENT_SCHEMA_VERSION}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
