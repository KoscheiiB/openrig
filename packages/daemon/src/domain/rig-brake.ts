import type Database from "better-sqlite3";
import { resolveSessionNodeId } from "./queue-owner.js";

export interface RigBrake {
  id: number;
  rigId: string;
  reason: string;
  startedAt: string;
  untilAt: string | null;
  endedAt: string | null;
  endedBy: "off" | "expired" | null;
}

const columns = `id, rig_id AS rigId, reason, started_at AS startedAt, until_at AS untilAt, ended_at AS endedAt, ended_by AS endedBy`;

/** The brake windows of each rig. While one is active the delivery hold (RigDeliveryDrainStore.holds) covers the rig's
 *  agent seats, so no queue wake, wake intent, watchdog reminder or stall-sweep nudge is typed to them and their rows
 *  stay pending. A session with no node (an @external destination, a registered human) and a terminal seat are not held. */
export class RigBrakeStore {
  private readonly available: boolean;
  constructor(readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {
    this.available = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='rig_brakes'").get();
  }

  /** The rig's brake while it holds: not ended and not past its until time. */
  active(rigId: string): RigBrake | null {
    if (!this.available) return null;
    return (this.db.prepare(`SELECT ${columns} FROM rig_brakes WHERE rig_id = ? AND ended_at IS NULL
      AND (until_at IS NULL OR until_at > ?)`).get(rigId, this.now().toISOString()) as RigBrake | undefined) ?? null;
  }

  private activeRigIds(): string[] {
    if (!this.available) return [];
    return (this.db.prepare("SELECT rig_id AS rigId FROM rig_brakes WHERE ended_at IS NULL AND (until_at IS NULL OR until_at > ?)")
      .all(this.now().toISOString()) as Array<{ rigId: string }>).map((r) => r.rigId);
  }

  hasActive(): boolean {
    return this.activeRigIds().length > 0;
  }

  /** The rig of an agent seat: a seat with a node that is not a terminal, found by its live session or else by its
   *  composed name (`<logical id with dashes>@<rig>`), so a seat that is down is held too. Null for anything else. */
  agentSeatRig(session: string): string | null {
    const nodeId = resolveSessionNodeId(this.db, session);
    const node = nodeId
      ? this.db.prepare("SELECT rig_id AS rigId, runtime FROM nodes WHERE id = ?").get(nodeId) as { rigId: string; runtime: string | null } | undefined
      : this.composedNode(session);
    return node && node.runtime !== "terminal" ? node.rigId : null;
  }

  private composedNode(session: string): { rigId: string; runtime: string | null } | undefined {
    const at = session.lastIndexOf("@");
    if (at <= 0) return undefined;
    const rows = this.db.prepare(
      `SELECT n.rig_id AS rigId, n.runtime AS runtime FROM nodes n JOIN rigs r ON r.id = n.rig_id
        WHERE r.name = ? AND r.archived_at IS NULL AND REPLACE(n.logical_id, '.', '-') = ?`,
    ).all(session.slice(at + 1), session.slice(0, at)) as Array<{ rigId: string; runtime: string | null }>;
    return rows.length === 1 ? rows[0] : undefined;
  }

  holds(session: string): boolean {
    const rigs = this.activeRigIds();
    if (rigs.length === 0) return false;
    const rigId = this.agentSeatRig(session);
    return rigId !== null && rigs.includes(rigId);
  }

  /** The brake that holds this seat, for the seat's own queue view. */
  forSeat(session: string): RigBrake | null {
    try {
      const rigId = this.activeRigIds().length > 0 ? this.agentSeatRig(session) : null;
      return rigId ? this.active(rigId) : null;
    } catch {
      return null;
    }
  }

  /** Start a brake, or change the reason and until time of the one already active (no new window). */
  on(rigId: string, input: { reason: string; untilAt: string | null }): { brake: RigBrake; fresh: boolean } {
    return this.db.transaction(() => {
      const current = this.active(rigId);
      if (current) {
        this.db.prepare("UPDATE rig_brakes SET reason = ?, until_at = ? WHERE id = ?").run(input.reason, input.untilAt, current.id);
        return { brake: this.byId(current.id), fresh: false };
      }
      // An active row past its until time is ended here, as the expiry sweep would, before the new window opens.
      this.expireDue();
      const info = this.db.prepare("INSERT INTO rig_brakes (rig_id, reason, started_at, until_at) VALUES (?, ?, ?, ?)")
        .run(rigId, input.reason, this.now().toISOString(), input.untilAt);
      return { brake: this.byId(Number(info.lastInsertRowid)), fresh: true };
    })();
  }

  /** End the rig's brake. Null when none holds. */
  off(rigId: string): RigBrake | null {
    return this.db.transaction(() => {
      const current = this.active(rigId);
      if (!current) return null;
      this.db.prepare("UPDATE rig_brakes SET ended_at = ?, ended_by = 'off' WHERE id = ?").run(this.now().toISOString(), current.id);
      return this.byId(current.id);
    })();
  }

  /** End every brake whose until time has passed, at that time. Returns them, so each rig's held work is woken once. */
  expireDue(): RigBrake[] {
    if (!this.available) return [];
    return this.db.transaction(() => {
      const due = this.db.prepare(`SELECT ${columns} FROM rig_brakes WHERE ended_at IS NULL AND until_at IS NOT NULL AND until_at <= ?`)
        .all(this.now().toISOString()) as RigBrake[];
      for (const brake of due) this.db.prepare("UPDATE rig_brakes SET ended_at = until_at, ended_by = 'expired' WHERE id = ?").run(brake.id);
      return due.map((brake) => this.byId(brake.id));
    })();
  }

  history(rigId: string, limit = 20): RigBrake[] {
    if (!this.available) return [];
    return this.db.prepare(`SELECT ${columns} FROM rig_brakes WHERE rig_id = ? ORDER BY id DESC LIMIT ?`).all(rigId, limit) as RigBrake[];
  }

  private byId(id: number): RigBrake {
    return this.db.prepare(`SELECT ${columns} FROM rig_brakes WHERE id = ?`).get(id) as RigBrake;
  }
}
