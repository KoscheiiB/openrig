// One status card per Slack thread, kept current by editing one message in place. The thread's owner (or a seat it
// delegated the thread to) sets the card's body; the first body is posted as a reply in the thread, and every later one
// edits that message with chat.update. The card's message ts is stored with the thread (thread_status_cards), so a
// restart edits the same message instead of posting another.
//
// Requests only write the latest body to the table. A flush loop owns Slack: it posts or edits a card when its requested
// body differs from the posted one, at most once per card per interval, so several requests between edits leave one edit
// with the last body.

import type Database from "better-sqlite3";
import { callWebApi, postChatMessage, type FetchImpl } from "./slack-api.js";
import { SLACK_SECTION_CAP, escapeSlackText, redactSecrets } from "./message.js";
import type { ThreadMapping } from "./thread-seat-map.js";

export const STATUS_CARD_MIN_EDIT_INTERVAL_MS = 5_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
const BLOCK_ID = "or-status-card";

export interface StatusCard {
  channel: string;
  threadTs: string;
  conversationId: string;
  cardTs: string | null;
  body: string;
  postedBody: string | null;
  requestedAt: string;
  postedAt: string | null;
  lastError: string | null;
}

interface CardRow {
  channel: string; thread_ts: string; conversation_id: string; card_ts: string | null; body: string;
  posted_body: string | null; requested_at: string; posted_at: string | null; next_attempt_at: string | null; last_error: string | null;
}

const project = (r: CardRow): StatusCard => ({
  channel: r.channel, threadTs: r.thread_ts, conversationId: r.conversation_id, cardTs: r.card_ts, body: r.body,
  postedBody: r.posted_body, requestedAt: r.requested_at, postedAt: r.posted_at, lastError: r.last_error,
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

  /** Cards whose requested body is not yet the posted one, oldest request first. */
  owed(): StatusCard[] {
    const rows = this.db.prepare(
      "SELECT * FROM thread_status_cards WHERE posted_body IS NULL OR posted_body != body ORDER BY requested_at",
    ).all() as CardRow[];
    return rows.map(project);
  }
}

export interface StatusCardFlusherOpts {
  db: Database.Database;
  token: string;
  fetchImpl?: FetchImpl;
  log: (message: string) => void;
  /** Called once when a card is first posted, with its message ts. */
  onPosted?: (card: StatusCard, messageTs: string) => void;
  now?: () => Date;
  minIntervalMs?: number;
  tickMs?: number;
}

export class StatusCardFlusher {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly cards: ThreadStatusCards;
  private readonly now: () => Date;
  private readonly minIntervalMs: number;
  constructor(private readonly opts: StatusCardFlusherOpts) {
    this.now = opts.now ?? (() => new Date());
    this.cards = new ThreadStatusCards(opts.db, this.now);
    this.minIntervalMs = opts.minIntervalMs ?? STATUS_CARD_MIN_EDIT_INTERVAL_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.flush(); }, this.opts.tickMs ?? 2_000);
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
        const row = this.opts.db.prepare("SELECT next_attempt_at FROM thread_status_cards WHERE channel = ? AND thread_ts = ?")
          .get(card.channel, card.threadTs) as { next_attempt_at: string | null } | undefined;
        if (row?.next_attempt_at && Date.parse(row.next_attempt_at) > now) continue;
        if (card.postedAt && now - Date.parse(card.postedAt) < this.minIntervalMs) continue;
        if (await this.send(card)) sent++;
      }
    } finally {
      this.running = false;
    }
    return sent;
  }

  private async send(card: StatusCard): Promise<boolean> {
    const { text, blocks } = renderStatusCard(card.body);
    let messageTs = card.cardTs;
    let error: string | undefined;
    let retryAfterMs = RETRY_AFTER_FAILURE_MS;
    if (messageTs === null) {
      const posted = await postChatMessage(this.opts.token, { channel: card.channel, thread_ts: card.threadTs, text, blocks }, this.opts.fetchImpl);
      if (posted.ok) messageTs = posted.ts;
      else error = posted.error;
    } else {
      const edited = await callWebApi("chat.update", this.opts.token, { channel: card.channel, ts: messageTs, text, blocks }, this.opts.fetchImpl);
      if (!edited.ok) {
        error = edited.error;
        if (edited.status === 429 && edited.retryAfterSeconds) retryAfterMs = Math.max(retryAfterMs, edited.retryAfterSeconds * 1000);
      }
    }
    const at = this.now();
    if (error !== undefined || messageTs === null) {
      this.opts.db.prepare("UPDATE thread_status_cards SET last_error = ?, next_attempt_at = ? WHERE channel = ? AND thread_ts = ?")
        .run(error ?? "no message ts", new Date(at.getTime() + retryAfterMs).toISOString(), card.channel, card.threadTs);
      this.opts.log(`status card for ${card.conversationId} not sent: ${error ?? "no message ts"}`);
      return false;
    }
    this.opts.db.prepare(
      "UPDATE thread_status_cards SET card_ts = ?, posted_body = ?, posted_at = ?, next_attempt_at = NULL, last_error = NULL WHERE channel = ? AND thread_ts = ?",
    ).run(messageTs, card.body, at.toISOString(), card.channel, card.threadTs);
    if (card.cardTs === null) this.opts.onPosted?.({ ...card, cardTs: messageTs }, messageTs);
    return true;
  }
}
