import db from "./connection.ts";
import { parseBaseDomains } from "../base-domains.ts";

export function getSettings(): Record<string, string> {
  const rows = db.query("SELECT key, value FROM settings").all() as Array<{ key: string; value: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) result[row.key] = row.value;
  return result;
}

/** The domains apps can live under; the first is the default. */
export function getBaseDomains(): string[] {
  return JSON.parse(getSettings().base_domains || "[]");
}

/** Throws when a domain is invalid. */
export function saveBaseDomains(domains: unknown): void {
  saveSetting("base_domains", JSON.stringify(parseBaseDomains(domains)));
}

export function saveSetting(key: string, value: string): void {
  db.query("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
    key,
    value
  );
}
