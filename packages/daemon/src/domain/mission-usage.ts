// Cost per mission: join per-seat usage with queue rows.
//
// A mission is the `mission:<id>` tag on queue rows. Each usage call is charged to the mission of the last row its
// seat sent or received at or before the call. A seat whose last row carries no mission tag, or a call before any
// row, is `overhead`: never dropped, never guessed.
//
// Two kinds of call exist. A Pi entry is one real model call with all four token kinds. A context-lane usage sample
// is one reading of a cumulative counter: its delta since the seat's previous reading in the same native session is
// charged as one call, with input and output only (the sample has no cache split, so its input stays `inputUnsplit`).
// A seat that has Pi entries uses them alone, since the context monitor also samples Pi seats.
import type { Database } from "better-sqlite3";
import { hasClientCostColumns } from "./usage-samples-store.js";
import { hasPiUsageEntriesTable } from "./pi-usage-entries-store.js";

export interface TokenKinds {
  freshInput: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  inputUnsplit: number;
}

export interface MissionCustody { seat: string; atMs: number; mission: string | null }

export interface UsageCall {
  seat: string;
  atMs: number;
  source: "pi_entry" | "usage_sample";
  tokens: TokenKinds;
  costUsd: number | null;
  /** True when the call wrote most of its context to the cache; null when the source has no cache split. */
  coldRewrite: boolean | null;
  role: string;
}

export interface SeatMissionUsage {
  seat: string;
  role: string;
  calls: number;
  tokens: TokenKinds;
  totalTokens: number;
  costUsd: number | null;
  unpricedCalls: number;
  coldRewrites: number;
  coldRewriteMeasurableCalls: number;
}

export interface RoleMissionUsage {
  role: string;
  calls: number;
  totalTokens: number;
  costUsd: number | null;
  shareOfTokens: number | null;
  shareOfCost: number | null;
}

export interface MissionUsageGroup {
  calls: number;
  tokens: TokenKinds;
  totalTokens: number;
  costUsd: number | null;
  unpricedCalls: number;
  coldRewrites: number;
  coldRewriteMeasurableCalls: number;
  bySeat: SeatMissionUsage[];
  byRole: RoleMissionUsage[];
}

export interface MissionUsageReport {
  since: string | null;
  missions: Array<{ mission: string } & MissionUsageGroup>;
  overhead: MissionUsageGroup;
  total: MissionUsageGroup;
  coverage: { piEntryCalls: number; usageSampleCalls: number; notes: string[] };
}

export const MISSION_TAG_PREFIX = "mission:";
export const UNKNOWN_ROLE = "unknown";
const TOKEN_KEYS = ["freshInput", "cacheWrite", "cacheRead", "output", "inputUnsplit"] as const;

const emptyTokens = (): TokenKinds => ({ freshInput: 0, cacheWrite: 0, cacheRead: 0, output: 0, inputUnsplit: 0 });
const sumTokens = (t: TokenKinds): number => TOKEN_KEYS.reduce((n, k) => n + t[k], 0);

export function isColdRewrite(tokens: TokenKinds): boolean {
  const context = tokens.freshInput + tokens.cacheRead + tokens.cacheWrite;
  return tokens.cacheWrite > 0 && tokens.cacheWrite * 2 > context;
}

interface Acc {
  calls: number;
  tokens: TokenKinds;
  costUsd: number | null;
  unpricedCalls: number;
  coldRewrites: number;
  coldRewriteMeasurableCalls: number;
  seats: Map<string, { role: string; acc: Acc }>;
}

const newAcc = (): Acc => ({
  calls: 0, tokens: emptyTokens(), costUsd: 0, unpricedCalls: 0, coldRewrites: 0, coldRewriteMeasurableCalls: 0, seats: new Map(),
});

function add(acc: Acc, call: UsageCall): void {
  acc.calls++;
  for (const k of TOKEN_KEYS) acc.tokens[k] += call.tokens[k];
  if (call.costUsd === null) {
    acc.unpricedCalls++;
    acc.costUsd = null;
  } else if (acc.costUsd !== null) {
    acc.costUsd += call.costUsd;
  }
  if (call.coldRewrite !== null) {
    acc.coldRewriteMeasurableCalls++;
    if (call.coldRewrite) acc.coldRewrites++;
  }
}

function addToGroup(acc: Acc, call: UsageCall): void {
  add(acc, call);
  const seat = acc.seats.get(call.seat) ?? { role: call.role, acc: newAcc() };
  add(seat.acc, call);
  acc.seats.set(call.seat, seat);
}

function finish(acc: Acc): MissionUsageGroup {
  const totalTokens = sumTokens(acc.tokens);
  const bySeat: SeatMissionUsage[] = [...acc.seats.entries()]
    .map(([seat, s]) => ({
      seat, role: s.role, calls: s.acc.calls, tokens: s.acc.tokens, totalTokens: sumTokens(s.acc.tokens),
      costUsd: s.acc.costUsd, unpricedCalls: s.acc.unpricedCalls,
      coldRewrites: s.acc.coldRewrites, coldRewriteMeasurableCalls: s.acc.coldRewriteMeasurableCalls,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.seat.localeCompare(b.seat));
  const roles = new Map<string, { calls: number; totalTokens: number; costUsd: number | null }>();
  for (const s of bySeat) {
    const r = roles.get(s.role) ?? { calls: 0, totalTokens: 0, costUsd: 0 };
    r.calls += s.calls;
    r.totalTokens += s.totalTokens;
    r.costUsd = r.costUsd === null || s.costUsd === null ? null : r.costUsd + s.costUsd;
    roles.set(s.role, r);
  }
  const byRole: RoleMissionUsage[] = [...roles.entries()]
    .map(([role, r]) => ({
      role, calls: r.calls, totalTokens: r.totalTokens, costUsd: r.costUsd,
      shareOfTokens: totalTokens > 0 ? r.totalTokens / totalTokens : null,
      shareOfCost: r.costUsd !== null && acc.costUsd !== null && acc.costUsd > 0 ? r.costUsd / acc.costUsd : null,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.role.localeCompare(b.role));
  return {
    calls: acc.calls, tokens: acc.tokens, totalTokens, costUsd: acc.costUsd, unpricedCalls: acc.unpricedCalls,
    coldRewrites: acc.coldRewrites, coldRewriteMeasurableCalls: acc.coldRewriteMeasurableCalls, bySeat, byRole,
  };
}

/** Pure join. Rows at the same instant keep their input order, and a call at a row's instant belongs to that row. */
export function attributeMissionUsage(
  custody: readonly MissionCustody[],
  calls: readonly UsageCall[],
  opts: { sinceMs?: number | null; mission?: string | null } = {},
): Pick<MissionUsageReport, "missions" | "overhead" | "total"> {
  const bySeat = new Map<string, MissionCustody[]>();
  for (const row of [...custody].sort((a, b) => a.atMs - b.atMs)) {
    const list = bySeat.get(row.seat) ?? [];
    list.push(row);
    bySeat.set(row.seat, list);
  }
  const missions = new Map<string, Acc>();
  const overhead = newAcc();
  const total = newAcc();
  for (const call of calls) {
    if (opts.sinceMs != null && call.atMs < opts.sinceMs) continue;
    let active: MissionCustody | undefined;
    for (const row of bySeat.get(call.seat) ?? []) {
      if (row.atMs > call.atMs) break;
      active = row;
    }
    addToGroup(total, call);
    if (active?.mission) {
      if (opts.mission && active.mission !== opts.mission) continue;
      addToGroup(missions.get(active.mission) ?? missions.set(active.mission, newAcc()).get(active.mission)!, call);
    } else {
      addToGroup(overhead, call);
    }
  }
  return {
    missions: [...missions.entries()]
      .map(([mission, acc]) => ({ mission, ...finish(acc) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.mission.localeCompare(b.mission)),
    overhead: finish(overhead),
    total: finish(total),
  };
}

function hasTable(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function missionOfTags(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const tags = JSON.parse(raw) as unknown;
    if (!Array.isArray(tags)) return null;
    const tag = tags.find((t): t is string => typeof t === "string" && t.startsWith(MISSION_TAG_PREFIX) && t.length > MISSION_TAG_PREFIX.length);
    return tag ? tag.slice(MISSION_TAG_PREFIX.length) : null;
  } catch {
    return null;
  }
}

function loadCustody(db: Database): MissionCustody[] {
  if (!hasTable(db, "queue_items")) return [];
  const rows = db.prepare("SELECT source_session, destination_session, ts_created, tags FROM queue_items").all() as Array<{
    source_session: string; destination_session: string; ts_created: string; tags: string | null;
  }>;
  const out: MissionCustody[] = [];
  for (const r of rows) {
    const atMs = Date.parse(r.ts_created);
    if (!Number.isFinite(atMs)) continue;
    const mission = missionOfTags(r.tags);
    out.push({ seat: r.source_session, atMs, mission }, { seat: r.destination_session, atMs, mission });
  }
  return out;
}

function loadRoles(db: Database): { bySession: Map<string, string>; byNode: Map<string, string> } {
  const bySession = new Map<string, string>();
  const byNode = new Map<string, string>();
  if (hasTable(db, "nodes")) {
    for (const r of db.prepare("SELECT id, role FROM nodes WHERE role IS NOT NULL AND role != ''").all() as Array<{ id: string; role: string }>) {
      byNode.set(r.id, r.role);
    }
    if (hasTable(db, "sessions")) {
      const rows = db.prepare(
        `SELECT s.session_name AS name, n.role AS role FROM sessions s JOIN nodes n ON n.id = s.node_id
          WHERE n.role IS NOT NULL AND n.role != '' ORDER BY s.created_at ASC`,
      ).all() as Array<{ name: string; role: string }>;
      for (const r of rows) bySession.set(r.name, r.role);
    }
  }
  return { bySession, byNode };
}

function piCalls(db: Database, roleOf: (seat: string, nodeId: string | null) => string): UsageCall[] {
  if (!hasPiUsageEntriesTable(db)) return [];
  const rows = db.prepare(
    `SELECT seat_session, node_id, entry_timestamp, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_total
       FROM pi_usage_entries WHERE origin = 'own' ORDER BY entry_timestamp ASC, id ASC`,
  ).all() as Array<{
    seat_session: string; node_id: string | null; entry_timestamp: string; input_tokens: number; output_tokens: number;
    cache_read_tokens: number; cache_write_tokens: number; cost_total: number | null;
  }>;
  const out: UsageCall[] = [];
  for (const r of rows) {
    const atMs = Date.parse(r.entry_timestamp);
    if (!Number.isFinite(atMs)) continue;
    const tokens: TokenKinds = {
      freshInput: r.input_tokens, cacheWrite: r.cache_write_tokens, cacheRead: r.cache_read_tokens, output: r.output_tokens, inputUnsplit: 0,
    };
    out.push({ seat: r.seat_session, atMs, source: "pi_entry", tokens, costUsd: r.cost_total, coldRewrite: isColdRewrite(tokens), role: roleOf(r.seat_session, r.node_id) });
  }
  return out;
}

function sampleCalls(db: Database, skipSeats: ReadonlySet<string>, roleOf: (seat: string, nodeId: string | null) => string): UsageCall[] {
  const cost = hasClientCostColumns(db);
  if (!hasTable(db, "usage_samples")) return [];
  const rows = db.prepare(
    `SELECT seat_session, node_id, captured_at, total_input_tokens, total_output_tokens${cost ? ", native_session_id, client_cost_estimate_usd" : ""}
       FROM usage_samples WHERE lane = 'context' ORDER BY id ASC`,
  ).all() as Array<{
    seat_session: string; node_id: string | null; captured_at: string; total_input_tokens: number | null; total_output_tokens: number | null;
    native_session_id?: string | null; client_cost_estimate_usd?: number | null;
  }>;
  const previous = new Map<string, { input: number; output: number; cost: number | null }>();
  const out: UsageCall[] = [];
  for (const r of rows) {
    if (skipSeats.has(r.seat_session)) continue;
    const atMs = Date.parse(r.captured_at);
    if (!Number.isFinite(atMs) || r.total_input_tokens === null || r.total_output_tokens === null) continue;
    const key = `${r.seat_session}\0${r.native_session_id ?? ""}`;
    const prev = previous.get(key);
    const nowCost = r.client_cost_estimate_usd ?? null;
    previous.set(key, { input: r.total_input_tokens, output: r.total_output_tokens, cost: nowCost });
    const dIn = prev && r.total_input_tokens >= prev.input ? r.total_input_tokens - prev.input : r.total_input_tokens;
    const dOut = prev && r.total_output_tokens >= prev.output ? r.total_output_tokens - prev.output : r.total_output_tokens;
    const dCost = nowCost === null ? null : prev && prev.cost !== null && nowCost >= prev.cost ? nowCost - prev.cost : nowCost;
    if (dIn === 0 && dOut === 0 && !dCost) continue;
    out.push({
      seat: r.seat_session, atMs, source: "usage_sample", costUsd: dCost, coldRewrite: null, role: roleOf(r.seat_session, r.node_id),
      tokens: { freshInput: 0, cacheWrite: 0, cacheRead: 0, output: dOut, inputUnsplit: dIn },
    });
  }
  return out;
}

export function computeMissionUsage(db: Database, q: { sinceIso?: string; mission?: string }): MissionUsageReport {
  const sinceMs = q.sinceIso ? Date.parse(q.sinceIso) : null;
  const roles = loadRoles(db);
  const roleOf = (seat: string, nodeId: string | null): string =>
    roles.bySession.get(seat) ?? (nodeId ? roles.byNode.get(nodeId) : undefined) ?? UNKNOWN_ROLE;
  const pi = piCalls(db, roleOf);
  const samples = sampleCalls(db, new Set(pi.map((c) => c.seat)), roleOf);
  const calls = [...pi, ...samples].sort((a, b) => a.atMs - b.atMs);
  const attributed = attributeMissionUsage(loadCustody(db), calls, { sinceMs, mission: q.mission });
  const inRange = (c: UsageCall) => sinceMs === null || c.atMs >= sinceMs;
  const notes = [
    "Attribution is approximate: a call is charged to the mission of the last queue row its seat sent or received before it; a seat that works several missions at once can be misattributed.",
  ];
  if (samples.some(inRange)) {
    notes.push("Usage-sample calls are the change between a seat's successive cumulative readings, with input not split by cache kind and no cold-rewrite count; only Pi entries are per call with all four token kinds.");
  }
  return {
    since: q.sinceIso ?? null,
    ...attributed,
    coverage: { piEntryCalls: pi.filter(inRange).length, usageSampleCalls: samples.filter(inRange).length, notes },
  };
}
