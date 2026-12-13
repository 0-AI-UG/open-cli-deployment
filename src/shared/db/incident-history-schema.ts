import type { Database } from "bun:sqlite";

/** One durable row per outage occurrence. panel_alerts remains the reconciler's
 * current-condition table and can replace a row when the same condition recurs. */
export function initializeIncidentHistorySchema(db: Database): void {
  db.run(`CREATE TABLE panel_incident_history (
    incident_id TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    path TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    opened_at INTEGER,
    resolved_at INTEGER
  )`);
  db.run("CREATE INDEX panel_incident_history_recent ON panel_incident_history(first_seen DESC)");
}
