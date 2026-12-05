// A seat that owns a Slack thread root can delegate posting into it to another seat. The delegation is a note on the
// root's conversation row, written by the daemon on the owner's request, so the row's history shows who delegated what,
// and it survives a restart. The reply-to thread choice reads it: a human update from a delegated seat threads under
// the root instead of posting as a new top-level message. Replies the human types in the thread still reach the
// root's own seat; delegation only widens who may post.

import { REPLY_TO_CHAIN_LIMIT, REPLY_TO_CHOICE_ACTOR } from "../../reply-to-choice.js";
import type { QueueRepository } from "../../queue-repository.js";
import { isHumanSeatSessionRef } from "../../session-name.js";
import type { ThreadMapping, ThreadSeatMap } from "./thread-seat-map.js";

const DELEGATE_PREFIX = "slack-thread-delegate";

export interface ThreadDelegation {
  threadTs: string;
  channel: string;
  seat: string;
  by: string;
}

export function formatThreadDelegation(d: ThreadDelegation): string {
  return `${DELEGATE_PREFIX} thread_ts=${d.threadTs} channel=${d.channel} seat=${d.seat} by=${d.by}`;
}

export function parseThreadDelegation(note: string): ThreadDelegation | null {
  if (!note.startsWith(DELEGATE_PREFIX + " ")) return null;
  const fields = new Map<string, string>();
  for (const token of note.slice(DELEGATE_PREFIX.length + 1).split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  const threadTs = fields.get("thread_ts");
  const channel = fields.get("channel");
  const seat = fields.get("seat");
  const by = fields.get("by");
  return threadTs && channel && seat && by ? { threadTs, channel, seat, by } : null;
}

/** The delegations recorded for a root, oldest first. Only an in-process daemon write counts (the same trust rule as the
 *  reply-to choice): a note any caller could add over HTTP never grants posting rights. */
export function threadDelegationsFor(queueRepo: QueueRepository, root: ThreadMapping): ThreadDelegation[] {
  const out: ThreadDelegation[] = [];
  for (const t of queueRepo.transitionLog.listForQitem(root.conversationId)) {
    if (t.actorSession !== REPLY_TO_CHOICE_ACTOR || t.identityProvenance !== null) continue;
    const d = parseThreadDelegation(t.transitionNote ?? "");
    if (d && d.threadTs === root.threadTs && d.channel === root.channel) out.push(d);
  }
  return out;
}

export function isThreadDelegate(queueRepo: QueueRepository, root: ThreadMapping, seat: string): boolean {
  return threadDelegationsFor(queueRepo, root).some((d) => d.seat === seat);
}

/** The root a row posts into: its own, or the one its reply-to chain reaches. */
export function rootForRow(queueRepo: QueueRepository, threadMap: ThreadSeatMap, qitemId: string): ThreadMapping | null {
  let item = queueRepo.getById(qitemId, { waiting: false });
  for (let depth = 0; item && depth < REPLY_TO_CHAIN_LIMIT; depth++) {
    const root = threadMap.resolveByConversation(item.qitemId);
    if (root) return root;
    item = item.replyTo ? queueRepo.getById(item.replyTo, { waiting: false }) : null;
  }
  return null;
}

export type DelegateResult =
  | { ok: true; alreadyDelegated: boolean; root: ThreadMapping; delegation: ThreadDelegation }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; message: string };

export function delegateThread(input: { queueRepo: QueueRepository; threadMap: ThreadSeatMap; qitemId: string; to: string; actor: string }): DelegateResult {
  const { queueRepo, threadMap, qitemId, to, actor } = input;
  if (!queueRepo.exists(qitemId)) return { ok: false, status: 404, error: "qitem_not_found", message: `No row ${qitemId}` };
  if (!to || to.trim() !== to || !to.includes("@") || isHumanSeatSessionRef(to)) {
    return { ok: false, status: 400, error: "delegate_invalid", message: "--to takes an agent seat, such as name@rig; a person is not a delegate" };
  }
  const root = rootForRow(queueRepo, threadMap, qitemId);
  if (!root) return { ok: false, status: 409, error: "thread_root_missing", message: `${qitemId} has no Slack thread to delegate` };
  if (root.state === "closed") return { ok: false, status: 409, error: "thread_closed", message: `The thread of ${qitemId} is closed` };
  if (root.seat !== actor) {
    return { ok: false, status: 403, error: "not_thread_owner", message: `Only the seat that owns the thread (${root.seat}) can delegate it` };
  }
  const delegation: ThreadDelegation = { threadTs: root.threadTs, channel: root.channel, seat: to, by: actor };
  if (to === root.seat || isThreadDelegate(queueRepo, root, to)) return { ok: true, alreadyDelegated: true, root, delegation };
  queueRepo.update({ qitemId: root.conversationId, actorSession: REPLY_TO_CHOICE_ACTOR, transitionNote: formatThreadDelegation(delegation) });
  return { ok: true, alreadyDelegated: false, root, delegation };
}
