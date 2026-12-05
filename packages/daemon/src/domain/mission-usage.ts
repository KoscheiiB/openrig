// Cost per mission: join per-seat usage with queue rows.
//
// A mission is the `mission:<id>` tag on queue rows. Each usage call is charged to the mission of the last row its
// seat sent or received at or before the call. A seat whose last row carries no mission tag, or a call before any
// row, is `overhead`: never dropped, never guessed. A seat is its node where one resolves, so a row addressed by the
// derived name and usage recorded under the physical name still meet.
//
// Two kinds of call exist. A Pi entry is one real model call with all four token kinds. A context-lane usage sample
// is one reading of a cumulative counter: its delta since the previous reading of the same node, source and native
// session is charged as one call, with input and output only (the sample has no cache split, so its input stays
// `inputUnsplit`). The first reading of a counter is its baseline and is not charged. The context monitor also samples
// Pi seats from their entries, so samples of that source are left out.
import type { Database } from "better-sqlite3";
import { hasClientCostColumns } from "./usage-samples-store.js";
import { hasPiUsageEntriesTable } from "./pi-usage-entries-store.js";
import { MISSION_TAG, tagValues } from "./current-work.js";
import { resolveSessionNodeId } from "./queue-owner.js";
import { composedSeatNode } from "./rig-brake.js";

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
  /** What the join compares: the seat's node where one resolves, else its name. */
  key: string;
  atMs: number;
  tokens: TokenKinds;
  costUsd: number | null;
  /** True when the call wrote most of its context to the cache after an earlier call; null when the call has no cache figures. */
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
  unpricedCalls: number;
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
  coverage: { piEntryCalls: number; usageSampleCalls: number; inputNotSplitSeats: string[]; notes: string[] };
}

const UNKNOWN_ROLE = "unknown";
const TOKEN_KEYS = ["freshInput", "cacheWrite", "cacheRead", "output", "inputUnsplit"] as const;

const emptyTokens = (): TokenKinds => ({ freshInput: 0, cacheWrite: 0, cacheRead: 0, output: 0, inputUnsplit: 0 });
const sumTokens = (t: TokenKinds): number => TOKEN_KEYS.reduce((n, k) => n + t[k], 0);

/** Cold when the call wrote most of its context to the cache after an earlier call, so the cache had expired. Null when
 *  the call reports no cache figures at all. */
export function coldRewriteOf(tokens: TokenKinds, hasEarlierCall: boolean): boolean | null {
  if (tokens.cacheWrite + tokens.cacheRead === 0) return null;
  return hasEarlierCall && tokens.cacheWrite * 2 > tokens.freshInput + tokens.cacheRead + tokens.cacheWrite;
}

interface Tally {
  calls: number;
  tokens: TokenKinds;
  pricedUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  coldRewrites: number;
  coldRewriteMeasurableCalls: number;
}

interface Acc extends Tally {
  seats: Map<string, { role: string; tally: Tally }>;
}

const newTally = (): Tally => ({
  calls: 0, tokens: emptyTokens(), pricedUsd: 0, pricedCalls: 0, unpricedCalls: 0, coldRewrites: 0, coldRewriteMeasurableCalls: 0,
});
const newAcc = (): Acc => ({ ...newTally(), seats: new Map() });

function add(tally: Tally, call: UsageCall): void {
  tally.calls++;
  for (const k of TOKEN_KEYS) tally.tokens[k] += call.tokens[k];
  if (call.costUsd === null) {
    tally.unpricedCalls++;
  } else {
    tally.pricedCalls++;
    tally.pricedUsd += call.costUsd;
  }
  if (call.coldRewrite !== null) {
    tally.coldRewriteMeasurableCalls++;
    if (call.coldRewrite) tally.coldRewrites++;
  }
}

function addToGroup(acc: Acc, call: UsageCall): void {
  add(acc, call);
  const seat = acc.seats.get(call.seat) ?? { role: call.role, tally: newTally() };
  add(seat.tally, call);
  acc.seats.set(call.seat, seat);
}

const pricedOrNull = (t: Tally): number | null => (t.pricedCalls > 0 ? t.pricedUsd : null);

function finish(acc: Acc): MissionUsageGroup {
  const totalTokens = sumTokens(acc.tokens);
  const bySeat: SeatMissionUsage[] = [...acc.seats.entries()]
    .map(([seat, s]) => ({
      seat, role: s.role, calls: s.tally.calls, tokens: s.tally.tokens, totalTokens: sumTokens(s.tally.tokens),
      costUsd: pricedOrNull(s.tally), unpricedCalls: s.tally.unpricedCalls,
      coldRewrites: s.tally.coldRewrites, coldRewriteMeasurableCalls: s.tally.coldRewriteMeasurableCalls,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.seat.localeCompare(b.seat));
  const roles = new Map<string, Tally>();
  for (const s of acc.seats.values()) {
    const r = roles.get(s.role) ?? newTally();
    r.calls += s.tally.calls;
    r.pricedUsd += s.tally.pricedUsd;
    r.pricedCalls += s.tally.pricedCalls;
    r.unpricedCalls += s.tally.unpricedCalls;
    for (const k of TOKEN_KEYS) r.tokens[k] += s.tally.tokens[k];
    roles.set(s.role, r);
  }
  const byRole: RoleMissionUsage[] = [...roles.entries()]
    .map(([role, r]) => ({
      role, calls: r.calls, totalTokens: sumTokens(r.tokens), costUsd: pricedOrNull(r), unpricedCalls: r.unpricedCalls,
      shareOfTokens: totalTokens > 0 ? sumTokens(r.tokens) / totalTokens : null,
      shareOfCost: r.pricedCalls > 0 && acc.pricedUsd > 0 ? r.pricedUsd / acc.pricedUsd : null,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.role.localeCompare(b.role));
  return {
    calls: acc.calls, tokens: acc.tokens, totalTokens, costUsd: pricedOrNull(acc), unpricedCalls: acc.unpricedCalls,
    coldRewrites: acc.coldRewrites, coldRewriteMeasurableCalls: acc.coldRewriteMeasurableCalls, bySeat, byRole,
  };
}

/** The last row at or before `atMs`, by binary search over a seat's rows in time order. */
function activeRow(rows: readonly MissionCustody[], atMs: number): MissionCustody | undefined {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.atMs <= atMs) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? rows[lo - 1] : undefined;
}

/** Pure join. Rows at the same instant keep their input order, and a call at a row's instant belongs to that row. */
export function attributeMissionUsage(
  custody: readonly MissionCustody[],
  calls: readonly UsageCall[],
  opts: { mission?: string | null } = {},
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
    const active = activeRow(bySeat.get(call.key) ?? [], call.atMs);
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

export function missionOfTags(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const tags = JSON.parse(raw) as unknown;
    if (!Array.isArray(tags)) return null;
    return tagValues(tags.filter((t): t is string => typeof t === "string"), MISSION_TAG)[0] ?? null;
  } catch {
    return null;
  }
}

/** A seat's identity for the join: its node where its name (physical, derived or composed) or the recorded node id
 *  resolves, else the name. Each name resolves once. */
function seatKeyResolver(db: Database): (session: string, nodeId?: string | null) => string {
  const byName = new Map<string, string>();
  return (session, nodeId) => {
    if (nodeId) return nodeId;
    let key = byName.get(session);
    if (key === undefined) {
      key = resolveSessionNodeId(db, session) ?? composedSeatNode(db, session)?.nodeId ?? session;
      byName.set(session, key);
    }
    return key;
  };
}

function loadCustody(db: Database, keyOf: (session: string) => string): MissionCustody[] {
  const rows = db.prepare("SELECT source_session, destination_session, ts_created, tags FROM queue_items").all() as Array<{
    source_session: string; destination_session: string; ts_created: string; tags: string | null;
  }>;
  const out: MissionCustody[] = [];
  for (const r of rows) {
    const atMs = Date.parse(r.ts_created);
    if (!Number.isFinite(atMs)) continue;
    const mission = missionOfTags(r.tags);
    out.push({ seat: keyOf(r.source_session), atMs, mission }, { seat: keyOf(r.destination_session), atMs, mission });
  }
  return out;
}

function loadRoles(db: Database): { bySession: Map<string, string>; byNode: Map<string, string> } {
  const bySession = new Map<string, string>();
  const byNode = new Map<string, string>();
  for (const r of db.prepare("SELECT id, role FROM nodes WHERE role IS NOT NULL AND role != ''").all() as Array<{ id: string; role: string }>) {
    byNode.set(r.id, r.role);
  }
  const rows = db.prepare(
    `SELECT s.session_name AS name, n.role AS role FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE n.role IS NOT NULL AND n.role != '' ORDER BY s.created_at ASC`,
  ).all() as Array<{ name: string; role: string }>;
  for (const r of rows) bySession.set(r.name, r.role);
  return { bySession, byNode };
}

type RoleOf = (seat: string, key: string) => string;

function piCalls(db: Database, sinceIso: string | undefined, keyOf: ReturnType<typeof seatKeyResolver>, roleOf: RoleOf): UsageCall[] {
  if (!hasPiUsageEntriesTable(db)) return [];
  const rows = db.prepare(
    `SELECT seat_session, node_id, pi_session_id, entry_timestamp, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_total
       FROM pi_usage_entries WHERE origin = 'own' ${sinceIso ? "AND entry_timestamp >= ? " : ""}ORDER BY entry_timestamp ASC, id ASC`,
  ).all(...(sinceIso ? [sinceIso] : [])) as Array<{
    seat_session: string; node_id: string | null; pi_session_id: string; entry_timestamp: string; input_tokens: number; output_tokens: number;
    cache_read_tokens: number; cache_write_tokens: number; cost_total: number | null;
  }>;
  const seen = new Set<string>();
  const out: UsageCall[] = [];
  for (const r of rows) {
    const atMs = Date.parse(r.entry_timestamp);
    if (!Number.isFinite(atMs)) continue;
    const tokens: TokenKinds = {
      freshInput: r.input_tokens, cacheWrite: r.cache_write_tokens, cacheRead: r.cache_read_tokens, output: r.output_tokens, inputUnsplit: 0,
    };
    const session = `${r.seat_session}\0${r.pi_session_id}`;
    const key = keyOf(r.seat_session, r.node_id);
    out.push({ seat: r.seat_session, key, atMs, tokens, costUsd: r.cost_total, coldRewrite: coldRewriteOf(tokens, seen.has(session)), role: roleOf(r.seat_session, key) });
    seen.add(session);
  }
  return out;
}

const PI_SAMPLE_SOURCE = "pi_usage_entries";

function sampleCalls(db: Database, keyOf: ReturnType<typeof seatKeyResolver>, roleOf: RoleOf): UsageCall[] {
  const cost = hasClientCostColumns(db);
  const rows = db.prepare(
    `SELECT seat_session, node_id, source, captured_at, total_input_tokens, total_output_tokens${cost ? ", native_session_id, client_cost_estimate_usd" : ""}
       FROM usage_samples WHERE lane = 'context' ORDER BY id ASC`,
  ).all() as Array<{
    seat_session: string; node_id: string | null; source: string | null; captured_at: string; total_input_tokens: number | null;
    total_output_tokens: number | null; native_session_id?: string | null; client_cost_estimate_usd?: number | null;
  }>;
  // A counter's baseline is its first reading; cost keeps the last figure the harness reported, so a reading without
  // one is not charged again when the next one arrives.
  const previous = new Map<string, { input: number; output: number; cost: number | null }>();
  const out: UsageCall[] = [];
  for (const r of rows) {
    if (r.source === PI_SAMPLE_SOURCE) continue;
    const atMs = Date.parse(r.captured_at);
    if (!Number.isFinite(atMs) || r.total_input_tokens === null || r.total_output_tokens === null) continue;
    const counter = JSON.stringify([r.seat_session, r.node_id, r.source, r.native_session_id ?? null]);
    const prev = previous.get(counter);
    const nowCost = r.client_cost_estimate_usd ?? null;
    previous.set(counter, { input: r.total_input_tokens, output: r.total_output_tokens, cost: nowCost ?? prev?.cost ?? null });
    if (!prev) continue;
    const dIn = r.total_input_tokens >= prev.input ? r.total_input_tokens - prev.input : r.total_input_tokens;
    const dOut = r.total_output_tokens >= prev.output ? r.total_output_tokens - prev.output : r.total_output_tokens;
    const dCost = nowCost === null || prev.cost === null ? null : nowCost >= prev.cost ? nowCost - prev.cost : nowCost;
    if (dIn === 0 && dOut === 0 && !dCost) continue;
    const key = keyOf(r.seat_session, r.node_id);
    out.push({
      seat: r.seat_session, key, atMs, costUsd: dCost, coldRewrite: null, role: roleOf(r.seat_session, key),
      tokens: { freshInput: 0, cacheWrite: 0, cacheRead: 0, output: dOut, inputUnsplit: dIn },
    });
  }
  return out;
}

export function computeMissionUsage(db: Database, q: { sinceIso?: string; mission?: string }): MissionUsageReport {
  const sinceMs = q.sinceIso ? Date.parse(q.sinceIso) : null;
  const roles = loadRoles(db);
  const roleOf: RoleOf = (seat, key) => roles.byNode.get(key) ?? roles.bySession.get(seat) ?? UNKNOWN_ROLE;
  const keyOf = seatKeyResolver(db);
  const inRange = (c: UsageCall) => sinceMs === null || c.atMs >= sinceMs;
  const pi = piCalls(db, sinceMs !== null && Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : undefined, keyOf, roleOf).filter(inRange);
  const samples = sampleCalls(db, keyOf, roleOf).filter(inRange);
  const calls = [...pi, ...samples].sort((a, b) => a.atMs - b.atMs);
  const attributed = attributeMissionUsage(loadCustody(db, keyOf), calls, { mission: q.mission });
  const inputNotSplitSeats = [...new Set(samples.map((c) => c.seat))].sort();
  const notes = [
    "Attribution is approximate: a call is charged to the mission of the last queue row its seat sent or received before it; a seat that works several missions at once can be misattributed.",
  ];
  if (samples.length > 0) {
    notes.push(`Input is not split by cache kind for Claude, Codex and every other non-Pi seat (here: ${inputNotSplitSeats.join(", ")}): their calls are the change between successive cumulative readings (fresh input, cache write and cache read read 0, the input is under "input not split"), with no cold-rewrite count. Only Pi entries are per call with all four token kinds.`);
  }
  return {
    since: q.sinceIso ?? null,
    ...attributed,
    coverage: { piEntryCalls: pi.length, usageSampleCalls: samples.length, inputNotSplitSeats, notes },
  };
}
