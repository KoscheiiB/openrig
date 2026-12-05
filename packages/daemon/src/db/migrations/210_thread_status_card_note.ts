import type { Migration } from "../migrate.js";

// A status card OpenRig renders from the thread's rows may carry one line the thread's seat wrote (`note`), and the root
// message may carry one reaction that follows the thread's state (`reaction`). `body` stays the text the card should show
// and `posted_body` the text on Slack.
export const threadStatusCardNoteSchema: Migration = {
  name: "210_thread_status_card_note.sql",
  sql: `
    ALTER TABLE thread_status_cards ADD COLUMN note TEXT;
    ALTER TABLE thread_status_cards ADD COLUMN reaction TEXT;
  `,
};
