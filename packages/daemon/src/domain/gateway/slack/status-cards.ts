// One status card per Slack thread, kept current by editing one message in place. The thread's owner (or a seat it
// delegated the thread to) sets the card's body; the first body is posted as a reply in the thread, and every later one
// edits that message with chat.update. The card's message ts is stored with the thread (thread_status_cards), so a
// restart edits the same message instead of posting another.
//
// Requests only write the latest body to the table. A flush loop owns Slack: it posts or edits a card when its requested
// body differs from the posted one, at most once per card per interval, so several requests between edits leave one edit
// with the last body. A card whose first post may have landed (a failure, a crash) is looked for in the thread before another
// is posted. A card Slack refuses for good, or whose thread has closed, is not retried.

import type Database from "better-sqlite3";
import { callWebApi, postChatMessage, type FetchImpl } from "./slack-api.js";
import { SLACK_SECTION_CAP, escapeSlackText, redactSecrets } from "./message.js";
import { goneErrors, permanentErrors } from "./settled-asks.js";
import type { ThreadMapping } from "./thread-seat-map.js";

const MIN_EDIT_INTERVAL_MS = 5_000;
const TICK_MS = 2_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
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
}

interface CardRow {
  channel: string; thread_ts: string; conversation_id: string; card_ts: string | null; body: string;
  posted_body: string | null; requested_at: string; posted_at: string | null; next_attempt_at: string | null; last_error: string | null;
}

const project = (r: CardRow): StatusCard => ({
  channel: r.channel, threadTs: r.thread_ts, conversationId: r.conversation_id, cardTs: r.card_ts, body: r.body,
  postedBody: r.posted_body, requestedAt: r.requested_at, postedAt: r.posted_at, nextAttemptAt: r.next_attempt_at, lastError: r.last_error,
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

  /** Cards whose requested body is not yet the posted one and whose thread is still open, oldest request first. */
  owed(): StatusCard[] {
    const rows = this.db.prepare(
      `SELECT * FROM thread_status_cards c WHERE (posted_body IS NULL OR posted_body != body)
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
}

export class StatusCardFlusher {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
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

  /** The card an earlier first post may have left in the thread: its message ts, null when there is none, undefined when the
   *  thread can't be read. */
  private async findPostedCard(card: StatusCard): Promise<string | null | undefined> {
    const read = await callWebApi("conversations.replies", this.opts.token, { channel: card.channel, ts: card.threadTs, limit: 200 },
      this.opts.fetchImpl, undefined, "get-query");
    if (!read.ok) return undefined;
    const messages = (read.json.messages ?? []) as Array<{ ts?: string; blocks?: Array<{ block_id?: string }> }>;
    return messages.find((m) => m.blocks?.some((b) => b.block_id === BLOCK_ID))?.ts ?? null;
  }

  private async send(card: StatusCard): Promise<boolean> {
    const { text, blocks } = renderStatusCard(card.body);
    let messageTs = card.cardTs;
    let error: string | undefined;
    let retryAfterMs = RETRY_AFTER_FAILURE_MS;
    if (messageTs === null) {
      if (card.lastError !== null) {
        const earlier = await this.findPostedCard(card);
        if (earlier === undefined) error = "could not check the thread for an earlier card";
        else messageTs = earlier;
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
