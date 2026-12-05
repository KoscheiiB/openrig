// Cost per mission: usage joined with queue rows tagged mission:<id>. Real migrations on an in-memory database.
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { UsageSamplesStore } from "../src/domain/usage-samples-store.js";
import { attributeMissionUsage, coldRewriteOf, computeMissionUsage, missionOfTags } from "../src/domain/mission-usage.js";
import { telemetryRoutes } from "../src/routes/telemetry.js";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 10, minute, 0)).toISOString();

function seed(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig1', 'r')").run();
  for (const [id, logical, role] of [["n-impl", "impl", "implementer"], ["n-rev", "rev", "reviewer"], ["n-lead", "lead", "lead"]]) {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role) VALUES (?, 'rig1', ?, ?)").run(id, logical, role);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s-${id}`, id, `${logical}@r`);
  }
  const row = (id: string, minute: number, src: string, dst: string, tags: string[] | null) =>
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tags)
       VALUES (?, ?, ?, ?, ?, 'pending', 'b', ?)`,
    ).run(id, at(minute), at(minute), src, dst, tags ? JSON.stringify(tags) : null);
  row("q1", 10, "lead@r", "impl@r", ["mission:M1", "x"]);
  row("q2", 20, "impl@r", "rev@r", ["mission:M1"]);
  row("q3", 30, "rev@r", "impl@r", ["mission:M1"]);
  row("q4", 40, "lead@r", "rev@r", null);
  const entry = (id: string, seat: string, node: string, minute: number, fresh: number, write: number, read: number, out: number, cost: number | null) =>
    db.prepare(
      `INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, cost_total, origin, seat_session, node_id, recorded_at)
       VALUES ('ps', ?, ?, 'assistant', ?, ?, ?, ?, ?, 'own', ?, ?, ?)`,
    ).run(id, at(minute), fresh, out, read, write, cost, seat, node, at(minute));
  entry("e0", "impl@r", "n-impl", 5, 10, 0, 0, 5, 0.01);
  entry("e1", "impl@r", "n-impl", 11, 50, 900, 50, 20, 0.2);
  entry("e2", "impl@r", "n-impl", 21, 10, 0, 990, 10, 0.1);
  entry("e3", "rev@r", "n-rev", 22, 20, 0, 480, 30, 0.3);
  entry("e4", "rev@r", "n-rev", 41, 5, 0, 95, 5, null);
  return db;
}

describe("computeMissionUsage", () => {
  it("lists each seat's calls, the total and the share per role for a mission with three rows over two seats", () => {
    const report = computeMissionUsage(seed(), {});
    expect(report.missions.map((m) => m.mission)).toEqual(["M1"]);
    const m1 = report.missions[0]!;
    expect(m1.calls).toBe(3);
    expect(m1.bySeat.map((s) => [s.seat, s.role, s.calls])).toEqual([["impl@r", "implementer", 2], ["rev@r", "reviewer", 1]]);
    expect(m1.costUsd).toBeCloseTo(0.6);
    expect(m1.byRole.map((r) => [r.role, r.calls])).toEqual([["implementer", 2], ["reviewer", 1]]);
    expect(m1.byRole.map((r) => r.shareOfCost)).toEqual([expect.closeTo(0.5), expect.closeTo(0.5)]);
    expect(m1.byRole.reduce((n, r) => n + (r.shareOfTokens ?? 0), 0)).toBeCloseTo(1);
  });

  it("shows calls with no mission as overhead and keeps the grand total whole", () => {
    const report = computeMissionUsage(seed(), {});
    expect(report.overhead.calls).toBe(2);
    expect(report.overhead.unpricedCalls).toBe(1);
    expect(report.overhead.costUsd).toBeCloseTo(0.01);
    expect(report.total.calls).toBe(report.missions[0]!.calls + report.overhead.calls);
    expect(report.total.totalTokens).toBe(report.missions[0]!.totalTokens + report.overhead.totalTokens);
  });

  it("sums the token kinds to the total at every level", () => {
    const report = computeMissionUsage(seed(), {});
    for (const g of [report.missions[0]!, report.overhead, report.total]) {
      const t = g.tokens;
      expect(t.freshInput + t.cacheWrite + t.cacheRead + t.output + t.inputUnsplit).toBe(g.totalTokens);
      expect(g.bySeat.reduce((n, s) => n + s.totalTokens, 0)).toBe(g.totalTokens);
    }
    expect(report.missions[0]!.tokens).toMatchObject({ freshInput: 80, cacheWrite: 900, cacheRead: 1520, output: 60, inputUnsplit: 0 });
  });

  it("counts calls that wrote most of their context to the cache as cold rewrites", () => {
    const m1 = computeMissionUsage(seed(), {}).missions[0]!;
    expect(m1.coldRewrites).toBe(1);
    expect(m1.coldRewriteMeasurableCalls).toBe(3);
    expect(m1.bySeat.find((s) => s.seat === "impl@r")!.coldRewrites).toBe(1);
    expect(coldRewriteOf({ freshInput: 1, cacheWrite: 0, cacheRead: 0, output: 9, inputUnsplit: 0 }, true)).toBeNull();
  });

  it("flags cold rewrites the same with and without --since", () => {
    const db = seed();
    const withoutWindow = computeMissionUsage(db, {});
    const inWindow = computeMissionUsage(db, { sinceIso: at(11) });
    expect(inWindow.total.calls).toBe(withoutWindow.total.calls - 1);
    expect(inWindow.total.coldRewrites).toBe(withoutWindow.total.coldRewrites);
    expect(inWindow.missions[0]!.coldRewrites).toBe(1);
  });

  it("calls a session's first call cold only when an earlier call could have left a cache to expire", () => {
    const heavy = { freshInput: 10, cacheWrite: 900, cacheRead: 0, output: 5, inputUnsplit: 0 };
    expect(coldRewriteOf(heavy, false)).toBe(false);
    expect(coldRewriteOf(heavy, true)).toBe(true);
    expect(coldRewriteOf({ ...heavy, cacheWrite: 10, cacheRead: 900 }, true)).toBe(false);
  });

  it("honours --since and --mission", () => {
    const db = seed();
    const since = computeMissionUsage(db, { sinceIso: at(15) });
    expect(since.total.calls).toBe(3);
    expect(since.since).toBe(at(15));
    expect(computeMissionUsage(db, { mission: "other" }).missions).toEqual([]);
    expect(computeMissionUsage(db, { mission: "M1" }).missions).toHaveLength(1);
  });

  it("uses an unknown role for a seat the topology does not know", () => {
    const db = seed();
    db.prepare(
      `INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, cost_total, origin, seat_session, node_id, recorded_at)
       VALUES ('ps2', 'z', ?, 'assistant', 1, 1, 0, 0, 0.5, 'own', 'ghost@r', NULL, ?)`,
    ).run(at(50), at(50));
    expect(computeMissionUsage(db, {}).overhead.bySeat.find((s) => s.seat === "ghost@r")!.role).toBe("unknown");
  });

  it("charges the change between cumulative readings for seats without Pi entries, and says the input is not split", () => {
    const db = seed();
    const store = new UsageSamplesStore(db);
    const sample = (minute: number, input: number, output: number, cost: number) =>
      store.appendContextSample(
        { nodeId: "n-lead", seatSession: "lead@r", source: "claude_statusline_json", sampledAt: at(minute), totalInputTokens: input,
          totalOutputTokens: output, usedPercentage: 1, nativeSessionId: "ns", clientCostEstimateUsd: cost },
        at(minute),
      );
    sample(12, 1000, 100, 1);
    sample(13, 1500, 160, 1.5);
    sample(14, 200, 10, 0.2);
    const report = computeMissionUsage(db, {});
    const lead = report.missions[0]!.bySeat.find((s) => s.seat === "lead@r")!;
    expect(lead).toMatchObject({ role: "lead", calls: 2, totalTokens: 560 + 210 });
    expect(lead.costUsd).toBeCloseTo(0.7);
    expect(lead.coldRewriteMeasurableCalls).toBe(0);
    expect(report.missions[0]!.tokens.inputUnsplit).toBe(700);
    expect(report.coverage.usageSampleCalls).toBe(2);
    expect(report.coverage.inputNotSplitSeats).toEqual(["lead@r"]);
    expect(report.coverage.notes.join(" ")).toContain("not split");
  });

  it("does not charge a counter's first reading, however large it is", () => {
    const db = seed();
    const store = new UsageSamplesStore(db);
    store.appendContextSample(
      { nodeId: "n-lead", seatSession: "lead@r", source: "claude_statusline_json", sampledAt: at(12), totalInputTokens: 9_000_000, totalOutputTokens: 400_000, usedPercentage: 1, nativeSessionId: "ns" },
      at(12),
    );
    const report = computeMissionUsage(db, {});
    expect(report.coverage.usageSampleCalls).toBe(0);
    expect(report.total.totalTokens).toBe(computeMissionUsage(seed(), {}).total.totalTokens);
  });

  it("does not count a Pi seat's own context samples a second time, but counts the same seat's other runtimes", () => {
    const db = seed();
    const store = new UsageSamplesStore(db);
    const sample = (source: string, minute: number, input: number) => store.appendContextSample(
      { nodeId: "n-impl", seatSession: "impl@r", source, sampledAt: at(minute), totalInputTokens: input, totalOutputTokens: 50, usedPercentage: null, nativeSessionId: source },
      at(minute),
    );
    sample("pi_usage_entries", 12, 5000);
    sample("pi_usage_entries", 13, 6000);
    expect(computeMissionUsage(db, {}).total.calls).toBe(5);
    sample("claude_statusline_json", 14, 100);
    sample("claude_statusline_json", 15, 400);
    const after = computeMissionUsage(db, {});
    expect(after.total.calls).toBe(6);
    expect(after.coverage.inputNotSplitSeats).toEqual(["impl@r"]);
  });

  it("charges a priced partial sum, names the unpriced calls and keeps the role shares", () => {
    const m1 = computeMissionUsage(seed(), { sinceIso: at(0) }).missions[0]!;
    const db = seed();
    db.prepare(
      `INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, cost_total, origin, seat_session, node_id, recorded_at)
       VALUES ('ps', 'e5', ?, 'assistant', 5, 5, 0, 0, NULL, 'own', 'impl@r', 'n-impl', ?)`,
    ).run(at(25), at(25));
    const mixed = computeMissionUsage(db, {}).missions[0]!;
    expect(mixed.unpricedCalls).toBe(1);
    expect(mixed.costUsd).toBeCloseTo(m1.costUsd!);
    const impl = mixed.byRole.find((r) => r.role === "implementer")!;
    expect(impl.costUsd).toBeCloseTo(0.3);
    expect(impl.unpricedCalls).toBe(1);
    expect(mixed.byRole.map((r) => r.shareOfCost)).toEqual([expect.closeTo(0.5), expect.closeTo(0.5)]);
  });

  it("charges a cost once when a reading in between reports none", () => {
    const db = seed();
    const store = new UsageSamplesStore(db);
    const sample = (minute: number, cost?: number) => store.appendContextSample(
      { nodeId: "n-lead", seatSession: "lead@r", source: "claude_statusline_json", sampledAt: at(minute), totalInputTokens: minute * 100, totalOutputTokens: minute,
        usedPercentage: 1, nativeSessionId: "ns", ...(cost === undefined ? {} : { clientCostEstimateUsd: cost }) },
      at(minute),
    );
    sample(12, 1);
    sample(13);
    sample(14, 1.5);
    const lead = computeMissionUsage(db, {}).missions[0]!.bySeat.find((s) => s.seat === "lead@r")!;
    expect(lead.costUsd).toBeCloseTo(0.5);
    expect(lead.unpricedCalls).toBe(1);
  });

  it("joins a call recorded under the physical session name to rows addressed by the derived name", () => {
    const db = seed();
    db.prepare("UPDATE sessions SET session_name = 'impl-physical-1' WHERE node_id = 'n-impl'").run();
    db.prepare(
      `INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, cost_total, origin, seat_session, node_id, recorded_at)
       VALUES ('ps', 'p1', ?, 'assistant', 7, 3, 0, 0, 0.4, 'own', 'impl-physical-1', 'n-impl', ?)`,
    ).run(at(23), at(23));
    const m1 = computeMissionUsage(db, {}).missions[0]!;
    expect(m1.calls).toBe(4);
    expect(m1.bySeat.find((s) => s.seat === "impl-physical-1")!.role).toBe("implementer");
  });

  it("joins a seat that is down through its composed name", () => {
    const db = seed();
    db.prepare("DELETE FROM sessions WHERE node_id = 'n-impl'").run();
    const m1 = computeMissionUsage(db, {}).missions[0]!;
    expect(m1.bySeat.map((s) => s.seat)).toContain("impl@r");
    expect(m1.calls).toBe(3);
  });

  it("works on a migrated database with no usage at all", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    expect(computeMissionUsage(db, {}).total.calls).toBe(0);
  });
});

describe("attributeMissionUsage", () => {
  const tokens = { freshInput: 1, cacheWrite: 0, cacheRead: 0, output: 1, inputUnsplit: 0 };
  const call = (seat: string, atMs: number) => ({ seat, key: seat, atMs, tokens, costUsd: 1, coldRewrite: false, role: "r" });

  it("charges a call at a row's instant to that row, and a later untagged row ends the mission", () => {
    const custody = [{ seat: "a", atMs: 10, mission: "M" }, { seat: "a", atMs: 20, mission: null }];
    const out = attributeMissionUsage(custody, [call("a", 5), call("a", 10), call("a", 15), call("a", 25)]);
    expect(out.missions[0]!.calls).toBe(2);
    expect(out.overhead.calls).toBe(2);
  });

  it("reads the mission out of a tag list", () => {
    expect(missionOfTags('["x","mission:abc"]')).toBe("abc");
    expect(missionOfTags('["mission:"]')).toBeNull();
    expect(missionOfTags('["mission: abc "]')).toBe("abc");
    expect(missionOfTags("not json")).toBeNull();
    expect(missionOfTags(null)).toBeNull();
  });
});

describe("GET /api/telemetry/usage/mission", () => {
  it("serves the report and rejects a since that is not a time", async () => {
    const db = seed();
    const app = new Hono();
    app.route("/api/telemetry", telemetryRoutes({ db: () => db }));
    const ok = await app.request("/api/telemetry/usage/mission?mission=M1");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { missions: unknown[] }).missions).toHaveLength(1);
    expect((await app.request("/api/telemetry/usage/mission?since=garbage")).status).toBe(400);
  });
});
