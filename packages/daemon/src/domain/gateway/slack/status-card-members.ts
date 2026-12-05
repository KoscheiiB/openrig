// What an automatic status card shows: the rows that belong to a Slack thread, the card text OpenRig renders from them
// (plus the one line the thread's seat may add), and the reaction the root message carries while the thread waits on the
// person or is finished. A row belongs to a thread when it is the root's own row, replies to a row of the thread
// (`--reply-to`), or carries the tag `thread:<root row id>`.

import type Database from "better-sqlite3";
import { REPLY_TO_CHAIN_LIMIT } from "../../reply-to-choice.js";
import { isHumanSeatSessionRef } from "../../session-name.js";
import type { ThreadMapping } from "./thread-seat-map.js";

export const THREAD_TAG_PREFIX = "thread:";
export const REACTION_DONE = "white_check_mark";
export const REACTION_WAITING = "raised_hand";

export const TAGGED_ROW_LIMIT = 500;
const MEMBER_LIMIT = 40;
const LINE_LIMIT = 15;
const SUMMARY_CHARS = 100;
const TERMINAL_STATES = new Set(["done", "handed-off", "failed", "denied", "canceled"]);
const STATE_MARK: Record<string, string> = {
  done: ":white_check_mark:", "handed-off": ":arrow_right:", failed: ":x:", denied: ":x:", canceled: ":x:",
  blocked: ":no_entry:", "in-progress": ":hammer_and_wrench:", pending: ":hourglass_flowing_sand:",
};

export interface CardMember {
  qitemId: string;
  state: string;
  summary: string;
  owner: string;
  open: boolean;
  waitingOnPerson: boolean;
}

interface MemberRow {
  qitem_id: string; state: string; summary: string | null; body: string | null; destination_session: string;
  blocked_on: string | null; human_intent: string | null; ts_created: string;
}

/** The thread tags on the newest rows of the queue, as root row id to the rows that name it; `truncated` when older tagged
 *  rows were left out. One scan serves every thread. */
export function taggedThreadRows(db: Database.Database): { byRoot: Map<string, string[]>; truncated: boolean } {
  const found = db.prepare(
    "SELECT qitem_id, tags FROM queue_items WHERE tags LIKE ? AND json_valid(tags) ORDER BY rowid DESC LIMIT ?",
  ).all(`%"${THREAD_TAG_PREFIX}%`, TAGGED_ROW_LIMIT + 1) as Array<{ qitem_id: string; tags: string }>;
  const rows = found.slice(0, TAGGED_ROW_LIMIT);
  const byRoot = new Map<string, string[]>();
  for (const row of rows) {
    for (const tag of JSON.parse(row.tags) as unknown[]) {
      if (typeof tag !== "string" || !tag.startsWith(THREAD_TAG_PREFIX)) continue;
      const root = tag.slice(THREAD_TAG_PREFIX.length);
      byRoot.set(root, [...(byRoot.get(root) ?? []), row.qitem_id]);
    }
  }
  return { byRoot, truncated: found.length > rows.length };
}

function memberIds(db: Database.Database, root: ThreadMapping, tagged: readonly string[]): string[] {
  const ids = new Set<string>([root.conversationId, ...tagged]);
  const replies = db.prepare("SELECT qitem_id FROM queue_items WHERE reply_to = ? ORDER BY rowid LIMIT ?");
  let frontier = [...ids];
  for (let depth = 0; depth < REPLY_TO_CHAIN_LIMIT && frontier.length > 0 && ids.size < MEMBER_LIMIT; depth++) {
    const next: string[] = [];
    for (const parent of frontier) {
      for (const { qitem_id } of replies.all(parent, MEMBER_LIMIT) as Array<{ qitem_id: string }>) {
        if (ids.has(qitem_id) || ids.size >= MEMBER_LIMIT) continue;
        ids.add(qitem_id);
        next.push(qitem_id);
      }
    }
    frontier = next;
  }
  return [...ids];
}

const firstLine = (text: string | null): string => (text ?? "").trim().split("\n")[0]!.trim();

export function threadMembers(db: Database.Database, root: ThreadMapping, tagged: readonly string[] = []): CardMember[] {
  const read = db.prepare(
    `SELECT qitem_id, state, summary, substr(body, 1, 200) AS body, destination_session, blocked_on, human_intent, ts_created
       FROM queue_items WHERE qitem_id = ?`,
  );
  const rows = memberIds(db, root, tagged).flatMap((id) => {
    const row = read.get(id) as MemberRow | undefined;
    return row ? [row] : [];
  });
  rows.sort((a, b) => (a.qitem_id === root.conversationId ? -1 : b.qitem_id === root.conversationId ? 1 : a.ts_created.localeCompare(b.ts_created)));
  return rows.map((r) => {
    const open = !TERMINAL_STATES.has(r.state);
    const toPerson = r.human_intent !== "update" && (isHumanSeatSessionRef(r.destination_session)
      || (r.state === "blocked" && isHumanSeatSessionRef(r.blocked_on ?? "")));
    const summary = firstLine(r.summary) || firstLine(r.body) || r.qitem_id;
    return {
      qitemId: r.qitem_id, state: r.state, open, waitingOnPerson: open && toPerson,
      summary: summary.length > SUMMARY_CHARS ? `${summary.slice(0, SUMMARY_CHARS - 3)}...` : summary,
      owner: isHumanSeatSessionRef(r.destination_session) ? "you" : r.destination_session,
    };
  });
}

/** The card text: a heading, the seat's note when it left one, then a line per row, oldest first, the latest few when there are many. */
export function renderThreadStatus(members: readonly CardMember[], note: string | null): string {
  const lines = ["*Status*"];
  if (note && note.trim()) lines.push(note.trim());
  const shown = members.slice(-LINE_LIMIT);
  if (members.length > shown.length) lines.push(`${members.length - shown.length} earlier rows not shown`);
  for (const m of shown) {
    const state = m.waitingOnPerson ? "waiting on you" : m.state === "in-progress" ? "working" : m.state === "pending" ? "waiting" : m.state;
    lines.push(`${STATE_MARK[m.state] ?? ":small_blue_diamond:"} ${m.summary} (${state}, ${m.owner})`);
  }
  return lines.join("\n");
}

/** The reaction the root carries: waiting on you while any row waits on the person, done once every row is finished, none otherwise. */
export function desiredReaction(members: readonly CardMember[]): string | null {
  if (members.some((m) => m.waitingOnPerson)) return REACTION_WAITING;
  return members.length > 0 && members.every((m) => !m.open) ? REACTION_DONE : null;
}
