import type { Migration } from "../migrate.js";

// One status card per Slack thread: a message the thread's owner keeps current by editing it in place. The card's message
// ts is stored with the thread, so a restart edits the same message. `body` is the latest body requested and
// `posted_body` the one on Slack, so a requested body that differs from the posted one is still owed, and several
// requests between edits leave only the last.
export const threadStatusCardsSchema: Migration = {
  name: "209_thread_status_cards.sql",
  sql: `
    CREATE TABLE thread_status_cards (
      channel         TEXT NOT NULL,
      thread_ts       TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      card_ts         TEXT,
      body            TEXT NOT NULL,
      posted_body     TEXT,
      requested_at    TEXT NOT NULL,
      posted_at       TEXT,
      next_attempt_at TEXT,
      last_error      TEXT,
      PRIMARY KEY (channel, thread_ts)
    );
  `,
};
