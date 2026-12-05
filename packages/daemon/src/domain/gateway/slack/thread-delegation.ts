// A seat that owns a Slack thread root can delegate posting into it to another seat, and take the delegation back. Each is
// a note on the root's conversation row, written by the daemon on the owner's request, so the row's history shows who
// delegated what, and it survives a restart. The reply-to thread choice reads it: a human update from a delegated seat threads under
// the root instead of posting as a new top-level message. Replies the human types in the thread still reach the
// root's own seat; delegation only widens who may post.

import { REPLY_TO_CHAIN_LIMIT, DAEMON_NOTE_ACTOR } from "../../reply-to-choice.js";
import type { QueueItem, QueueRepository } from "../../queue-repository.js";
import { isHumanSeatSessionRef } from "../../session-name.js";
import type { ThreadMapping, ThreadSeatMap } from "./thread-seat-map.js";

const DELEGATE_PREFIX = "slack-thread-delegate";
const UNDELEGATE_PREFIX = "slack-thread-undelegate";

export interface ThreadDelegation {
  threadTs: string;
  channel: string;
  seat: string;
  by: string;
}

export function formatThreadDelegation(d: ThreadDelegation): string {
  return `${DELEGATE_PREFIX} thread_ts=${d.threadTs} channel=${d.channel} seat=${d.seat} by=${d.by}`;
}

export function formatThreadUndelegation(d: ThreadDelegation): string {
  return `${UNDELEGATE_PREFIX} thread_ts=${d.threadTs} channel=${d.channel} seat=${d.seat} by=${d.by}`;
}

function parseThreadNote(prefix: string, note: string): ThreadDelegation | null {
  if (!note.startsWith(prefix + " ")) return null;
  const fields = new Map<string, string>();
  for (const token of note.slice(prefix.length + 1).split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  const threadTs = fields.get("thread_ts");
  const channel = fields.get("channel");
  const seat = fields.get("seat");
  const by = fields.get("by");
  return threadTs && channel && seat && by ? { threadTs, channel, seat, by } : null;
}

export const parseThreadDelegation = (note: string): ThreadDelegation | null => parseThreadNote(DELEGATE_PREFIX, note);

/** The delegations in force for a root, oldest first: each delegate note, less the seats a later undelegate note took back.
 *  Only an in-process daemon write counts (the same trust rule as the reply-to choice): a note any caller could add over
 *  HTTP never grants posting rights. */
export function threadDelegationsFor(queueRepo: QueueRepository, root: ThreadMapping): ThreadDelegation[] {
  let out: ThreadDelegation[] = [];
  for (const t of queueRepo.transitionLog.listForQitem(root.conversationId)) {
    if (t.actorSession !== DAEMON_NOTE_ACTOR || t.identityProvenance !== null) continue;
    const note = t.transitionNote ?? "";
    const given = parseThreadDelegation(note);
    if (given && given.threadTs === root.threadTs && given.channel === root.channel) out.push(given);
    const taken = parseThreadNote(UNDELEGATE_PREFIX, note);
    if (taken && taken.threadTs === root.threadTs && taken.channel === root.channel) out = out.filter((d) => d.seat !== taken.seat);
  }
  return out;
}

export function isThreadDelegate(queueRepo: QueueRepository, root: ThreadMapping, seat: string): boolean {
  return threadDelegationsFor(queueRepo, root).some((d) => d.seat === seat);
}

/** Follows a row's reply-to chain back to the item that owns a thread root: the root's mapping, the last row read, and
 *  whether the chain ended by itself (no earlier row) rather than at the depth bound. */
export function walkToRoot(queueRepo: QueueRepository, threadMap: ThreadSeatMap, qitemId: string):
  { root: ThreadMapping | null; last: QueueItem | null; complete: boolean } {
  let item = queueRepo.getById(qitemId, { waiting: false });
  let last = item;
  for (let depth = 0; item && depth < REPLY_TO_CHAIN_LIMIT; depth++) {
    const root = threadMap.resolveByConversation(item.qitemId);
    if (root) return { root, last: item, complete: false };
    last = item;
    item = item.replyTo ? queueRepo.getById(item.replyTo, { waiting: false }) : null;
  }
  return { root: null, last, complete: item === null };
}

/** The root a row posts into: its own, or the one its reply-to chain reaches. */
export const rootForRow = (queueRepo: QueueRepository, threadMap: ThreadSeatMap, qitemId: string): ThreadMapping | null =>
  walkToRoot(queueRepo, threadMap, qitemId).root;

export type DelegateResult =
  | { ok: true; alreadyDelegated: boolean; root: ThreadMapping; delegation: ThreadDelegation }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; message: string };

export type UndelegateResult =
  | { ok: true; alreadyRevoked: boolean; root: ThreadMapping; delegation: ThreadDelegation }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; message: string };

type Refusal = { ok: false; status: 400 | 403 | 404 | 409; error: string; message: string };

/** The root the caller owns, or why not. A thread another seat owns, or whose row is gone, is refused. */
function ownedRoot(queueRepo: QueueRepository, threadMap: ThreadSeatMap, qitemId: string, actor: string, verb: string, allowClosed: boolean):
  { root: ThreadMapping } | Refusal {
  if (!queueRepo.exists(qitemId)) return { ok: false, status: 404, error: "qitem_not_found", message: `No row ${qitemId}` };
  const root = rootForRow(queueRepo, threadMap, qitemId);
  if (!root || !queueRepo.exists(root.conversationId)) return { ok: false, status: 409, error: "thread_root_missing", message: `${qitemId} has no Slack thread to ${verb}` };
  if (root.state === "closed" && !allowClosed) return { ok: false, status: 409, error: "thread_closed", message: `The thread of ${qitemId} is closed` };
  if (root.seat !== actor) {
    return { ok: false, status: 403, error: "not_thread_owner", message: `Only the seat that owns the thread (${root.seat}) can ${verb} it` };
  }
  return { root };
}

const notASeat = (to: string): boolean => !to || to.trim() !== to || !to.includes("@") || isHumanSeatSessionRef(to);

const seatAdvisory = (queueRepo: QueueRepository, seat: string) => {
  try { return queueRepo.destinationAdvisory(seat); }
  catch { return null; }
};

export function delegateThread(input: { queueRepo: QueueRepository; threadMap: ThreadSeatMap; qitemId: string; to: string; actor: string }): DelegateResult {
  const { queueRepo, threadMap, qitemId, to, actor } = input;
  if (notASeat(to)) {
    return { ok: false, status: 400, error: "delegate_invalid", message: "--to takes an agent seat, such as name@rig; a person is not a delegate" };
  }
  const advisory = seatAdvisory(queueRepo, to);
  if (advisory && (advisory.code === "unmatched_destination_seat" || advisory.status === "missing" || advisory.status === "archived")) {
    return { ok: false, status: 404, error: "seat_not_found", message: advisory.message };
  }
  const owned = ownedRoot(queueRepo, threadMap, qitemId, actor, "delegate", false);
  if (!("root" in owned)) return owned;
  const { root } = owned;
  const delegation: ThreadDelegation = { threadTs: root.threadTs, channel: root.channel, seat: to, by: actor };
  if (to === root.seat || isThreadDelegate(queueRepo, root, to)) return { ok: true, alreadyDelegated: true, root, delegation };
  try {
    queueRepo.update({ qitemId: root.conversationId, actorSession: DAEMON_NOTE_ACTOR, transitionNote: formatThreadDelegation(delegation) });
  } catch (error) {
    return { ok: false, status: 409, error: "delegation_not_recorded", message: `The delegation could not be recorded: ${(error as Error).message}` };
  }
  return { ok: true, alreadyDelegated: false, root, delegation };
}

/** Takes a delegation back. Same trust as delegating: only the seat that owns the thread, recorded by the daemon. A seat that
 *  holds no delegation is already revoked. */
export function undelegateThread(input: { queueRepo: QueueRepository; threadMap: ThreadSeatMap; qitemId: string; from: string; actor: string }): UndelegateResult {
  const { queueRepo, threadMap, qitemId, from, actor } = input;
  if (notASeat(from)) {
    return { ok: false, status: 400, error: "delegate_invalid", message: "--from takes an agent seat, such as name@rig" };
  }
  const owned = ownedRoot(queueRepo, threadMap, qitemId, actor, "revoke a delegation of", true);
  if (!("root" in owned)) return owned;
  const { root } = owned;
  const delegation: ThreadDelegation = { threadTs: root.threadTs, channel: root.channel, seat: from, by: actor };
  if (!isThreadDelegate(queueRepo, root, from)) return { ok: true, alreadyRevoked: true, root, delegation };
  try {
    queueRepo.update({ qitemId: root.conversationId, actorSession: DAEMON_NOTE_ACTOR, transitionNote: formatThreadUndelegation(delegation) });
  } catch (error) {
    return { ok: false, status: 409, error: "revocation_not_recorded", message: `The revocation could not be recorded: ${(error as Error).message}` };
  }
  return { ok: true, alreadyRevoked: false, root, delegation };
}
