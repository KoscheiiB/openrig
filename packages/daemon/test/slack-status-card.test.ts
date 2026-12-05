// One status card per Slack thread: the first body posts a reply in the thread, every later body edits that message, the
// message ts is stored with the thread, edits are spaced, and requests between edits leave only the last body.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { StatusCardFlusher, ThreadStatusCards, renderStatusCard } from "../src/domain/gateway/slack/status-cards.js";
import type { FetchImpl } from "../src/domain/gateway/slack/slack-api.js";

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const human = "human-founder@external";
const token = "test-token-not-real";

describe("thread status card", () => {
  let db: ReturnType<typeof createDb>;
  let repo: QueueRepository;
  let app: Hono;
  let clock: number;
  let calls: Array<{ method: string; body: Record<string, unknown> }>;
  let failNext: { status?: number; error: string; retryAfter?: number } | null;
  let rootId: string;

  let threadMessages: Array<{ ts: string; blocks?: unknown }>;
  let loseNextPost: boolean;

  const fetchImpl: FetchImpl = async (url, init) => {
    const method = String(url).split("?")[0]!.split("/").pop()!;
    if (method === "conversations.replies") {
      calls.push({ method, body: {} });
      return reply({ ok: true, messages: threadMessages });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ method, body });
    if (loseNextPost && method === "chat.postMessage") {
      loseNextPost = false;
      threadMessages.push({ ts: "50.1", blocks: body.blocks });
      return new Response("upstream timeout", { status: 504 });
    }
    if (failNext) {
      const f = failNext; failNext = null;
      return new Response(JSON.stringify({ ok: false, error: f.error }), { status: f.status ?? 200, headers: { "content-type": "application/json", ...(f.retryAfter ? { "retry-after": String(f.retryAfter) } : {}) } });
    }
    return reply({ ok: true, ts: "50.1", channel: body.channel });
  };
  const flusher = () => new StatusCardFlusher({ db, token, fetchImpl, log: () => {}, now: () => new Date(clock) });
  const post = (path: string, session: string, body: unknown) => app.request(path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session }, body: JSON.stringify(body) });
  const setCard = (qitemId: string, body: string, session = "lead@rig") => post("/api/queue/status-card", session, { qitemId, body });

  beforeEach(async () => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    app = new Hono();
    app.use("*", async (c, next) => { c.set("eventBus" as never, bus); c.set("queueRepo" as never, repo); await next(); });
    app.route("/api/queue", queueRoutes());
    clock = Date.parse("2026-01-01T00:00:00Z");
    calls = [];
    failNext = null;
    threadMessages = [];
    loseNextPost = false;
    const root = await repo.create({ sourceSession: "lead@rig", destinationSession: human, summary: "Plan", body: "Plan.", nudge: false, humanAlert: true });
    rootId = root.qitemId;
    new ThreadSeatMap(db).open({ threadTs: "10.1", channel: "C-TEST", human, seat: "lead@rig", conversationId: rootId });
  });
  afterEach(() => db.close());

  it("posts the card once as a reply in the thread, then edits that same message and never posts another", async () => {
    expect(await (await setCard(rootId, "Step 1")).json()).toMatchObject({ state: "post-queued", threadTs: "10.1" });
    await flusher().flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "chat.postMessage", body: { channel: "C-TEST", thread_ts: "10.1" } });

    clock += 6_000;
    expect(await (await setCard(rootId, "Step 2")).json()).toMatchObject({ state: "edit-queued", cardTs: "50.1" });
    await flusher().flush();
    expect(calls.map((c) => c.method)).toEqual(["chat.postMessage", "chat.update"]);
    expect(calls[1]!.body).toMatchObject({ channel: "C-TEST", ts: "50.1" });
    expect(String(calls[1]!.body.text)).toContain("Step 2");
  });

  it("stores the card's message ts, so a restarted flusher edits the same message", async () => {
    await setCard(rootId, "Step 1");
    await flusher().flush();
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")?.cardTs).toBe("50.1");
    clock += 6_000;
    await setCard(rootId, "Step 2");
    await flusher().flush(); // a new instance, as after a restart
    expect(calls.map((c) => c.method)).toEqual(["chat.postMessage", "chat.update"]);
  });

  it("edits a card at most once per interval, and several requests in between leave one edit with the last body", async () => {
    await setCard(rootId, "Step 1");
    const f = flusher();
    await f.flush();
    clock += 1_000;
    await setCard(rootId, "Step 2");
    await setCard(rootId, "Step 3");
    await setCard(rootId, "Step 4");
    expect(await f.flush()).toBe(0);
    expect(calls).toHaveLength(1);
    clock += 5_000;
    expect(await f.flush()).toBe(1);
    expect(calls).toHaveLength(2);
    expect(String(calls[1]!.body.text)).toContain("Step 4");
    clock += 60_000;
    expect(await f.flush()).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("sends nothing for a body the card already shows, or one set back to what is posted", async () => {
    await setCard(rootId, "Step 1");
    const f = flusher();
    await f.flush();
    clock += 10_000;
    expect(await (await setCard(rootId, "Step 1")).json()).toMatchObject({ state: "unchanged" });
    await setCard(rootId, "Step 2");
    await setCard(rootId, "Step 1");
    expect(await f.flush()).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("keeps the edit owed after a failure and retries it later without posting a new message", async () => {
    await setCard(rootId, "Step 1");
    const f = flusher();
    await f.flush();
    clock += 6_000;
    await setCard(rootId, "Step 2");
    failNext = { status: 429, error: "ratelimited", retryAfter: 120 };
    expect(await f.flush()).toBe(0);
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")?.lastError).toBe("ratelimited");
    clock += 30_000;
    expect(await f.flush()).toBe(0);
    expect(calls).toHaveLength(2);
    clock += 100_000;
    expect(await f.flush()).toBe(1);
    expect(calls.map((c) => c.method)).toEqual(["chat.postMessage", "chat.update", "chat.update"]);
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")).toMatchObject({ postedBody: "Step 2", lastError: null });
  });

  it("looks for the card before posting again when the first post may have landed, and edits it", async () => {
    await setCard(rootId, "Step 1");
    loseNextPost = true;
    const f = flusher();
    expect(await f.flush()).toBe(0);
    clock += 61_000;
    expect(await f.flush()).toBe(1);
    expect(calls.map((c) => c.method)).toEqual(["chat.postMessage", "conversations.replies", "chat.update"]);
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")).toMatchObject({ cardTs: "50.1", postedBody: "Step 1", lastError: null });
  });

  it("looks first after a restart that came between the post and recording it", async () => {
    await setCard(rootId, "Step 1");
    db.prepare("UPDATE thread_status_cards SET last_error = 'first post not confirmed'").run();
    threadMessages.push({ ts: "50.1", blocks: [{ type: "section", block_id: "or-status-card" }] });
    await flusher().flush();
    expect(calls.map((c) => c.method)).toEqual(["conversations.replies", "chat.update"]);
  });

  it("posts nothing when the thread can't be read to look for an earlier card", async () => {
    await setCard(rootId, "Step 1");
    db.prepare("UPDATE thread_status_cards SET last_error = 'first post not confirmed'").run();
    const unreadable: FetchImpl = async () => new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 200, headers: { "content-type": "application/json" } });
    expect(await new StatusCardFlusher({ db, token, fetchImpl: unreadable, log: () => {}, now: () => new Date(clock) }).flush()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("finds an earlier card on a later page of a long thread instead of posting a second", async () => {
    await setCard(rootId, "Step 1");
    db.prepare("UPDATE thread_status_cards SET last_error = 'first post not confirmed'").run();
    const cursors: Array<string | null> = [];
    const paged: FetchImpl = async (url, init) => {
      const method = String(url).split("?")[0]!.split("/").pop()!;
      if (method !== "conversations.replies") { calls.push({ method, body: JSON.parse(String(init?.body)) }); return reply({ ok: true, ts: "50.9" }); }
      const cursor = new URL(String(url)).searchParams.get("cursor");
      cursors.push(cursor);
      return reply(cursor
        ? { ok: true, messages: [{ ts: "50.1", blocks: [{ type: "section", block_id: "or-status-card" }] }] }
        : { ok: true, messages: [{ ts: "20.1" }], response_metadata: { next_cursor: "page-2" } });
    };
    await new StatusCardFlusher({ db, token, fetchImpl: paged, log: () => {}, now: () => new Date(clock) }).flush();
    expect(cursors).toEqual([null, "page-2"]);
    expect(calls.map((c) => c.method)).toEqual(["chat.update"]);
    expect(calls[0]!.body).toMatchObject({ ts: "50.1" });
  });

  it("gives up once, and logs once, when the thread can't be read for lack of a scope", async () => {
    await setCard(rootId, "Step 1");
    db.prepare("UPDATE thread_status_cards SET last_error = 'first post not confirmed'").run();
    const logs: string[] = [];
    let reads = 0;
    const refused: FetchImpl = async () => { reads++; return reply({ ok: false, error: "missing_scope" }); };
    const f = new StatusCardFlusher({ db, token, fetchImpl: refused, log: (m) => logs.push(m), now: () => new Date(clock) });
    await f.flush();
    clock += 600_000;
    await f.flush();
    expect(reads).toBe(1);
    expect(calls).toHaveLength(0);
    expect(logs.filter((l) => l.includes("missing_scope"))).toHaveLength(1);
  });

  it("stops retrying a card Slack refuses for good, and tries again only for a newer body", async () => {
    await setCard(rootId, "Step 1");
    const f = flusher();
    await f.flush();
    clock += 6_000;
    await setCard(rootId, "Step 2");
    failNext = { error: "message_not_found" };
    expect(await f.flush()).toBe(0);
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")).toMatchObject({ lastError: "message_not_found", cardTs: null });
    clock += 600_000;
    expect(await f.flush()).toBe(0);
    expect(calls).toHaveLength(2);
    await setCard(rootId, "Step 3");
    expect(await f.flush()).toBe(1);
    expect(calls.map((c) => c.method)).toEqual(["chat.postMessage", "chat.update", "conversations.replies", "chat.postMessage"]);
  });

  it("does not post or edit the card of a thread that has closed", async () => {
    await setCard(rootId, "Step 1");
    new ThreadSeatMap(db).close("10.1");
    expect(await flusher().flush()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("escapes and bounds what the card shows", () => {
    const { text } = renderStatusCard("a & b <c> " + "x".repeat(5000));
    expect(text.startsWith("a &amp; b &lt;c&gt; ")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(3000);
  });

  it("lets the thread's owner and a delegated seat set the card, and refuses anyone else", async () => {
    expect((await setCard(rootId, "Step 1", "helper@rig")).status).toBe(403);
    await post("/api/queue/thread/delegate", "lead@rig", { qitemId: rootId, to: "helper@rig" });
    expect((await setCard(rootId, "Step 1", "helper@rig")).status).toBe(200);
    expect((await setCard(rootId, "Step 2", "other@rig")).status).toBe(403);
  });

  it("refuses a row with no thread, a closed thread and an empty body", async () => {
    const plain = await repo.create({ sourceSession: "lead@rig", destinationSession: "worker@rig", body: "Work.", nudge: false });
    expect(await (await setCard(plain.qitemId, "x")).json()).toMatchObject({ error: "thread_root_missing" });
    expect((await setCard(rootId, "  ")).status).toBe(400);
    new ThreadSeatMap(db).close("10.1");
    expect(await (await setCard(rootId, "x")).json()).toMatchObject({ error: "thread_closed" });
  });

  it("shows the card and the delegations in rig queue show", async () => {
    await setCard(rootId, "Step 1");
    await post("/api/queue/thread/delegate", "lead@rig", { qitemId: rootId, to: "helper@rig" });
    await flusher().flush();
    const shown = await (await app.request(`/api/queue/${rootId}`)).json();
    expect(shown.statusCard).toMatchObject({ cardTs: "50.1", pending: false });
    expect(shown.threadDelegates).toEqual([{ seat: "helper@rig", by: "lead@rig" }]);
  });

  it("takes a delegation back over the route: the card is refused again, and show and the history say so", async () => {
    await post("/api/queue/thread/delegate", "lead@rig", { qitemId: rootId, to: "helper@rig" });
    expect((await post("/api/queue/thread/undelegate", "helper@rig", { qitemId: rootId, from: "helper@rig" })).status).toBe(403);
    const revoked = await post("/api/queue/thread/undelegate", "lead@rig", { qitemId: rootId, from: "helper@rig" });
    expect(await revoked.json()).toMatchObject({ qitemId: rootId, seat: "helper@rig", alreadyRevoked: false });
    expect((await setCard(rootId, "Step 1", "helper@rig")).status).toBe(403);
    const shown = await (await app.request(`/api/queue/${rootId}`)).json();
    expect(shown.threadDelegates).toBeUndefined();
    const notes = repo.listTransitions(rootId).map((t) => t.transitionNote ?? "").filter((n) => n.startsWith("slack-thread-"));
    expect(notes.map((n) => n.split(" ")[0])).toEqual(["slack-thread-delegate", "slack-thread-undelegate"]);
    expect(await (await post("/api/queue/thread/undelegate", "lead@rig", { qitemId: rootId })).json()).toMatchObject({ error: "delegate_invalid" });
  });
});
