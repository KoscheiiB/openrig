// One status card per Slack thread, kept current by editing one message in place. The first body is posted as a reply in
// the thread, and every later one edits that message with chat.update. The card's message ts is stored with the thread
// (thread_status_cards), so a restart edits the same message instead of posting another.
//
// Two ways to get a body. By default the thread's owner (or a seat it delegated the thread to) sets it. With status cards
// on for the connector, OpenRig renders it from the thread's rows instead (status-card-members.ts), the owner adds at most
// one note line, and the flusher keeps it current as the rows change and moves the root's reaction with the thread's state.
//
// Requests only write the latest body to the table. A flush loop owns Slack: it posts or edits a card when its requested
// body differs from the posted one, at most once per card per interval, so several requests between edits leave one edit
// with the last body. A card whose first post may have landed (a failure, a crash) is looked for in the thread before another
// is posted. A card Slack refuses for good, or whose thread has closed, is not retried.

import type Database from "better-sqlite3";
import { callWebApi, postChatMessage, type FetchImpl } from "./slack-api.js";
import { SLACK_SECTION_CAP, escapeSlackText, redactSecrets } from "./message.js";
import { goneErrors, permanentErrors } from "./settled-asks.js";
import { TAGGED_ROW_LIMIT, desiredReaction, renderThreadStatus, taggedThreadRows, threadMembers } from "./status-card-members.js";
import { ThreadSeatMap, type ThreadMapping } from "./thread-seat-map.js";

const MIN_EDIT_INTERVAL_MS = 5_000;
const TICK_MS = 2_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
const REFRESH_INTERVAL_MS = 5_000;
const ROOTS_PER_REFRESH = 200;
const REPLY_PAGES = 50;
const BLOCK_ID = "or-status-card";
const FIRST_POST_UNCONFIRMED = "first post not confirmed";
const sending = new Set<string>();

export interface StatusCard {
  channel: string;
  threadTs: string;
  conversationId: string;
  cardTs: string | null;
  body: string;
  postedBody: string | null;
  requestedAt: string;
  postedAt: string | null;
  nextAttemptAt: string | null;
  lastError: string | null;
  note: string | null;
  reaction: string | null;
}

interface CardRow {
  channel: string; thread_ts: string; conversation_id: string; card_ts: string | null; body: string;
  posted_body: string | null; requested_at: string; posted_at: string | null; next_attempt_at: string | null; last_error: string | null;
  note: string | null; reaction: string | null;
}

const project = (r: CardRow): StatusCard => ({
  channel: r.channel, threadTs: r.thread_ts, conversationId: r.conversation_id, cardTs: r.card_ts, body: r.body,
  postedBody: r.posted_body, requestedAt: r.requested_at, postedAt: r.posted_at, nextAttemptAt: r.next_attempt_at, lastError: r.last_error,
  note: r.note, reaction: r.reaction,
});

/** What the card shows: the body, redacted and escaped like the rest of what is posted, within one section's cap. */
export function renderStatusCard(body: string): { text: string; blocks: unknown[] } {
  let text = "";
  for (const character of redactSecrets(body.trim())) {
    const piece = escapeSlackText(character);
    if (text.length + piece.length >= SLACK_SECTION_CAP - 3) { text += "..."; break; }
    text += piece;
  }
  return { text, blocks: [{ type: "section", block_id: BLOCK_ID, text: { type: "mrkdwn", text } }] };
}

export class ThreadStatusCards {
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}

  get(channel: string, threadTs: string): StatusCard | null {
    const row = this.db.prepare("SELECT * FROM thread_status_cards WHERE channel = ? AND thread_ts = ?").get(channel, threadTs) as CardRow | undefined;
    return row ? project(row) : null;
  }

  /** Record the body the card should show. The last body before a flush wins; a body the card already shows, with nothing
   *  newer waiting, changes nothing. */
  request(root: ThreadMapping, body: string): { card: StatusCard; changed: boolean } {
    const at = this.now().toISOString();
    const existing = this.get(root.channel, root.threadTs);
    if (existing && existing.body === body) return { card: existing, changed: false };
    this.db.prepare(
      `INSERT INTO thread_status_cards (channel, thread_ts, conversation_id, body, requested_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(channel, thread_ts) DO UPDATE SET body = excluded.body, requested_at = excluded.requested_at`,
    ).run(root.channel, root.threadTs, root.conversationId, body, at);
    return { card: this.get(root.channel, root.threadTs)!, changed: true };
  }

  /** Record the seat's note line for a thread whose card OpenRig renders; null removes it. The card's body follows on the next refresh. */
  setNote(root: ThreadMapping, note: string | null): { card: StatusCard | null; changed: boolean } {
    const existing = this.get(root.channel, root.threadTs);
    if ((existing?.note ?? null) === note) return { card: existing, changed: false };
    this.db.prepare(
      `INSERT INTO thread_status_cards (channel, thread_ts, conversation_id, body, requested_at, note) VALUES (?, ?, ?, '', ?, ?)
       ON CONFLICT(channel, thread_ts) DO UPDATE SET note = excluded.note`,
    ).run(root.channel, root.threadTs, root.conversationId, this.now().toISOString(), note);
    return { card: this.get(root.channel, root.threadTs)!, changed: true };
  }

  /** Record the body OpenRig rendered for the thread; a body the card already shows changes nothing. */
  requestRendered(root: ThreadMapping, body: string): StatusCard {
    const existing = this.get(root.channel, root.threadTs);
    if (existing?.body === body) return existing;
    this.db.prepare(
      `INSERT INTO thread_status_cards (channel, thread_ts, conversation_id, body, requested_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(channel, thread_ts) DO UPDATE SET body = excluded.body, requested_at = excluded.requested_at`,
    ).run(root.channel, root.threadTs, root.conversationId, body, this.now().toISOString());
    return this.get(root.channel, root.threadTs)!;
  }

  /** The newest open threads that have rows to show or a card already, plus those named by a `thread:` tag, whose root row
   *  still exists; `truncated` when older open threads were left out. */
  autoRoots(tagged: Map<string, string[]>): { roots: ThreadMapping[]; truncated: boolean } {
    const map = new ThreadSeatMap(this.db);
    const found = this.db.prepare(
      `SELECT t.channel, t.thread_ts FROM thread_seat_map t WHERE t.state = 'open'
         AND EXISTS (SELECT 1 FROM queue_items r WHERE r.qitem_id = t.conversation_id) AND (
         EXISTS (SELECT 1 FROM queue_items q WHERE q.reply_to = t.conversation_id)
         OR EXISTS (SELECT 1 FROM thread_status_cards c WHERE c.channel = t.channel AND c.thread_ts = t.thread_ts))
       ORDER BY CAST(t.thread_ts AS REAL) DESC LIMIT ?`,
    ).all(ROOTS_PER_REFRESH + 1) as Array<{ channel: string; thread_ts: string }>;
    const roots = new Map<string, ThreadMapping>();
    for (const row of found.slice(0, ROOTS_PER_REFRESH)) {
      const root = map.resolveByThread(row.thread_ts, row.channel);
      if (root) roots.set(`${root.channel}:${root.threadTs}`, root);
    }
    const rootRowExists = this.db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?");
    for (const id of tagged.keys()) {
      const root = map.resolveByConversation(id);
      if (root && root.state === "open" && rootRowExists.get(id)) roots.set(`${root.channel}:${root.threadTs}`, root);
    }
    return { roots: [...roots.values()], truncated: found.length > ROOTS_PER_REFRESH };
  }

  /** Cards whose requested body is not yet the posted one and whose thread is still open, oldest request first. */
  owed(): StatusCard[] {
    const rows = this.db.prepare(
      `SELECT * FROM thread_status_cards c WHERE body != '' AND (posted_body IS NULL OR posted_body != body)
         AND NOT EXISTS (SELECT 1 FROM thread_seat_map t WHERE t.channel = c.channel AND t.thread_ts = c.thread_ts AND t.state = 'closed')
       ORDER BY requested_at`,
    ).all() as CardRow[];
    return rows.map(project);
  }
}

export interface StatusCardFlusherOpts {
  db: Database.Database;
  token: string;
  fetchImpl?: FetchImpl;
  log: (message: string) => void;
  now?: () => Date;
  /** Asked on every pass: whether status cards are on, so OpenRig renders each thread's card from its rows and keeps the root's reaction current. */
  auto?: () => boolean;
}

export class StatusCardFlusher {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private lastRefreshAt = 0;
  private reactionsUnavailable = false;
  private readonly reactionRetryAt = new Map<string, number>();
  private readonly limitsLogged = new Set<string>();
  private readonly cards: ThreadStatusCards;
  private readonly now: () => Date;
  constructor(private readonly opts: StatusCardFlusherOpts) {
    this.now = opts.now ?? (() => new Date());
    this.cards = new ThreadStatusCards(opts.db, this.now);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.flush(); }, TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass: each owed card whose last post or edit is at least the interval ago, and whose retry time has come, is
   *  posted (no card yet) or edited (card ts known) with its latest requested body. */
  async flush(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      if (this.now().getTime() - this.lastRefreshAt >= REFRESH_INTERVAL_MS) {
        this.lastRefreshAt = this.now().getTime();
        if (this.opts.auto?.()) await this.refresh();
      }
      for (const card of this.cards.owed()) {
        const now = this.now().getTime();
        if (card.nextAttemptAt && Date.parse(card.nextAttemptAt) > now) continue;
        if (card.postedAt && now - Date.parse(card.postedAt) < MIN_EDIT_INTERVAL_MS) continue;
        const key = `${card.channel}:${card.threadTs}`;
        if (sending.has(key)) continue;
        sending.add(key);
        try {
          if (await this.send(card)) sent++;
        } finally {
          sending.delete(key);
        }
      }
    } finally {
      this.running = false;
    }
    return sent;
  }

  /** Renders every thread that has rows to show, and moves each root's reaction to match. */
  private async refresh(): Promise<void> {
    const { byRoot: tagged, truncated: taggedCut } = taggedThreadRows(this.opts.db);
    const { roots, truncated: rootsCut } = this.cards.autoRoots(tagged);
    this.logLimitOnce("tagged", taggedCut, `status cards: more than ${TAGGED_ROW_LIMIT} rows are tagged thread:, so the oldest are not on any card`);
    this.logLimitOnce("roots", rootsCut, `status cards: more than ${ROOTS_PER_REFRESH} open threads, so the oldest are no longer refreshed`);
    for (const root of roots) {
      const members = threadMembers(this.opts.db, root, tagged.get(root.conversationId));
      const card = this.cards.requestRendered(root, renderThreadStatus(members, this.cards.get(root.channel, root.threadTs)?.note ?? null));
      await this.swapReaction(card, desiredReaction(members));
    }
  }

  private logLimitOnce(limit: string, hit: boolean, message: string): void {
    if (hit && !this.limitsLogged.has(limit)) this.opts.log(message);
    if (hit) this.limitsLogged.add(limit);
    else this.limitsLogged.delete(limit);
  }

  /** Puts `wanted` on the root message in place of the reaction there. A workspace whose app lacks the reactions scope is left
   *  without reactions for the rest of the run; any other refusal is tried again after a minute. */
  private async swapReaction(card: StatusCard, wanted: string | null): Promise<void> {
    const key = `${card.channel}:${card.threadTs}`;
    if (this.reactionsUnavailable || card.reaction === wanted) return;
    if ((this.reactionRetryAt.get(key) ?? 0) > this.now().getTime()) return;
    const target = { channel: card.channel, timestamp: card.threadTs };
    const apply = async (): Promise<string | null> => {
      if (card.reaction) {
        const removed = await callWebApi("reactions.remove", this.opts.token, { ...target, name: card.reaction }, this.opts.fetchImpl);
        if (!removed.ok && removed.error !== "no_reaction") return removed.error ?? "reaction not removed";
      }
      if (wanted) {
        const added = await callWebApi("reactions.add", this.opts.token, { ...target, name: wanted }, this.opts.fetchImpl);
        if (!added.ok && added.error !== "already_reacted") return added.error ?? "reaction not added";
      }
      return null;
    };
    const error = await apply();
    if (error === null) {
      this.opts.db.prepare("UPDATE thread_status_cards SET reaction = ? WHERE channel = ? AND thread_ts = ?").run(wanted, card.channel, card.threadTs);
      this.reactionRetryAt.delete(key);
    } else if (error === "missing_scope") {
      this.reactionsUnavailable = true;
      this.opts.log("status card reactions skipped: the Slack app has no reactions:write scope");
    } else {
      this.reactionRetryAt.set(key, this.now().getTime() + RETRY_AFTER_FAILURE_MS);
      this.opts.log(`status card reaction for ${card.conversationId} not changed: ${error}`);
    }
  }

  /** The card an earlier first post may have left in the thread, read across all its replies: its message ts, null when there
   *  is none, or the refusal when the thread can't be read. */
  private async findPostedCard(card: StatusCard): Promise<{ ts: string | null } | { error: string; retryAfterSeconds?: number }> {
    let cursor: string | undefined;
    for (let page = 0; page < REPLY_PAGES; page++) {
      const read = await callWebApi("conversations.replies", this.opts.token, { channel: card.channel, ts: card.threadTs, limit: 200, cursor },
        this.opts.fetchImpl, undefined, "get-query");
      if (!read.ok) return { error: read.error ?? "could not check the thread for an earlier card", retryAfterSeconds: read.retryAfterSeconds };
      const messages = (read.json.messages ?? []) as Array<{ ts?: string; blocks?: Array<{ block_id?: string }> }>;
      const found = messages.find((m) => m.blocks?.some((b) => b.block_id === BLOCK_ID))?.ts;
      if (found) return { ts: found };
      const next = (read.json.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
      cursor = typeof next === "string" && next.trim() ? next.trim() : undefined;
      if (!cursor) break;
    }
    return { ts: null };
  }

  private async send(card: StatusCard): Promise<boolean> {
    const { text, blocks } = renderStatusCard(card.body);
    let messageTs = card.cardTs;
    let error: string | undefined;
    let retryAfterMs = RETRY_AFTER_FAILURE_MS;
    if (messageTs === null) {
      if (card.lastError !== null) {
        const earlier = await this.findPostedCard(card);
        if ("error" in earlier) {
          error = earlier.error;
          if (earlier.retryAfterSeconds) retryAfterMs = Math.max(retryAfterMs, earlier.retryAfterSeconds * 1000);
        } else messageTs = earlier.ts;
      }
    }
    if (error === undefined && messageTs === null) {
      this.opts.db.prepare("UPDATE thread_status_cards SET last_error = ? WHERE channel = ? AND thread_ts = ?")
        .run(FIRST_POST_UNCONFIRMED, card.channel, card.threadTs);
      const posted = await postChatMessage(this.opts.token, { channel: card.channel, thread_ts: card.threadTs, text, blocks }, this.opts.fetchImpl);
      if (posted.ok) messageTs = posted.ts;
      else error = posted.error;
    } else if (error === undefined) {
      const edited = await callWebApi("chat.update", this.opts.token, { channel: card.channel, ts: messageTs!, text, blocks }, this.opts.fetchImpl);
      if (!edited.ok) {
        error = edited.error;
        if (edited.status === 429 && edited.retryAfterSeconds) retryAfterMs = Math.max(retryAfterMs, edited.retryAfterSeconds * 1000);
      }
    }
    const at = this.now();
    if (error !== undefined || messageTs === null) {
      const reason = error ?? "no message ts";
      if (permanentErrors.has(reason)) {
        this.opts.db.prepare(
          "UPDATE thread_status_cards SET card_ts = ?, posted_body = body, next_attempt_at = NULL, last_error = ? WHERE channel = ? AND thread_ts = ?",
        ).run(goneErrors.has(reason) ? null : card.cardTs, reason, card.channel, card.threadTs);
        this.opts.log(`status card for ${card.conversationId} given up on: ${reason}`);
        return false;
      }
      this.opts.db.prepare("UPDATE thread_status_cards SET last_error = ?, next_attempt_at = ? WHERE channel = ? AND thread_ts = ?")
        .run(reason, new Date(at.getTime() + retryAfterMs).toISOString(), card.channel, card.threadTs);
      this.opts.log(`status card for ${card.conversationId} not sent: ${reason}`);
      return false;
    }
    this.opts.db.prepare(
      "UPDATE thread_status_cards SET card_ts = ?, posted_body = ?, posted_at = ?, next_attempt_at = NULL, last_error = NULL WHERE channel = ? AND thread_ts = ?",
    ).run(messageTs, card.body, at.toISOString(), card.channel, card.threadTs);
    return true;
  }
}
