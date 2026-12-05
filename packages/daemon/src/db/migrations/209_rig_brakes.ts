import type { Migration } from "../migrate.js";

// A rig brake: while one is active, the rig's agent seats are nudged for no new work and their rows stay pending.
// One row per brake window, kept after it ends, so the table is also the history of how long work was held.
// ended_by is 'off' for `rig brake off` and 'expired' when the brake's until time passed.
export const rigBrakesSchema: Migration = {
  name: "209_rig_brakes.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS rig_brakes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rig_id TEXT NOT NULL REFERENCES rigs(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      started_at TEXT NOT NULL,
      until_at TEXT,
      ended_at TEXT,
      ended_by TEXT CHECK (ended_by IN ('off', 'expired') OR ended_by IS NULL)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rig_brakes_active
      ON rig_brakes(rig_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_rig_brakes_rig_time
      ON rig_brakes(rig_id, started_at);
  `,
};
