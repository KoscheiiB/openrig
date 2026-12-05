// Status cards on: OpenRig renders one card per thread from the thread's rows plus the seat's one note line, refreshes it
// when a row changes (coalesced, one edit per card per interval), and moves a reaction on the root as the thread's state
// changes. Off by default, where the seat sets the card itself.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { rootForRow } from "../src/domain/gateway/slack/thread-delegation.js";
import { StatusCardFlusher, ThreadStatusCards } from "../src/domain/gateway/slack/status-cards.js";
import { desiredReaction, renderThreadStatus, taggedThreadRows, threadMembers } from "../src/domain/gateway/slack/status-card-members.js";
import { DEFAULT_CONFIG, saveConfig, statusCardsOn } from "../src/domain/gateway/slack/config.js";
import type { FetchImpl } from "../src/domain/gateway/slack/slack-api.js";

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const human = "human-founder@external";
const token = "test-token-not-real";

describe("automatic thread status card", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let repo: QueueRepository;
  let app: Hono;
  let clock: number;
  let calls: Array<{ method: string; body: Record<string, unknown> }>;
  let failReactions: string | null;
  let rootId: string;
  let logs: string[];

  const fetchImpl: FetchImpl = async (url, init) => {
    const method = String(url).split("?")[0]!.split("/").pop()!;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ method, body });
    if (method.startsWith("reactions.") && failReactions) return reply({ ok: false, error: failReactions });
    return reply({ ok: true, ts: "50.1", channel: body.channel });
  };
  const flusher = (auto = true) => new StatusCardFlusher({ db, token, fetchImpl, log: (m) => logs.push(m), now: () => new Date(clock), auto: () => auto });
  const post = (session: string, body: unknown) => app.request("/api/queue/status-card", {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session }, body: JSON.stringify(body) });
  const cardCalls = () => calls.filter((c) => c.method === "chat.postMessage" || c.method === "chat.update");
  const reactionCalls = () => calls.filter((c) => c.method.startsWith("reactions.")).map((c) => `${c.method}:${c.body.name}`);
  const work = (summary: string) => repo.create({ sourceSession: "lead@rig", destinationSession: "worker@rig", summary, body: summary, nudge: false, tags: [`thread:${rootId}`] });
  const finish = (qitemId: string) => repo.update({ qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on" });
  const answerRoot = () => repo.update({ qitemId: rootId, actorSession: human, state: "done", closureReason: "no-follow-on", transitionNote: "approved" });

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "status-card-auto-"));
    vi.stubEnv("OPENRIG_HOME", home);
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    app = new Hono();
    app.use("*", async (c, next) => { c.set("eventBus" as never, bus); c.set("queueRepo" as never, repo); await next(); });
    app.route("/api/queue", queueRoutes());
    clock = Date.parse("2026-01-01T00:00:00Z");
    calls = [];
    logs = [];
    failReactions = null;
    const root = await repo.create({ sourceSession: "lead@rig", destinationSession: human, summary: "Merge the fix?", body: "Approve?", nudge: false, humanAlert: true });
    rootId = root.qitemId;
    new ThreadSeatMap(db).open({ threadTs: "10.1", channel: "C-TEST", human, seat: "lead@rig", conversationId: rootId });
  });
  afterEach(() => { db.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  const turnOn = () => saveConfig({ ...DEFAULT_CONFIG, statusCards: "on" }, home);

  it("renders the card from the root, rows that reply to it and rows tagged for the thread", async () => {
    const build = await work("Build the fix");
    await repo.create({ sourceSession: "lead@rig", destinationSession: human, humanIntent: "update", summary: "Heads up", body: "Heads up.", replyTo: rootId, nudge: false });
    const root = new ThreadSeatMap(db).resolveByConversation(rootId)!;
    const members = threadMembers(db, root, [build.qitemId]);
    expect(members.map((m) => m.summary)).toEqual(["Merge the fix?", "Build the fix", "Heads up"]);
    const text = renderThreadStatus(members, "Reviewing now");
    expect(text.split("\n")[0]).toBe("*Status*");
    expect(text).toContain("Reviewing now");
    expect(text).toContain("Merge the fix? (waiting on you, you)");
    expect(text).toContain("Build the fix (waiting, worker@rig)");
    expect(text).not.toContain(human);
  });

  it("posts the card once, then edits it when a row changes, and never posts another", async () => {
    const build = await work("Build the fix");
    const f = flusher();
    await f.flush();
    expect(cardCalls().map((c) => c.method)).toEqual(["chat.postMessage"]);
    expect(String(cardCalls()[0]!.body.text)).toContain("Build the fix");
    expect(cardCalls()[0]!.body).toMatchObject({ channel: "C-TEST", thread_ts: "10.1" });

    clock += 6_000;
    finish(build.qitemId);
    await f.flush();
    expect(cardCalls().map((c) => c.method)).toEqual(["chat.postMessage", "chat.update"]);
    expect(String(cardCalls()[1]!.body.text)).toContain("Build the fix (done, worker@rig)");
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")?.cardTs).toBe("50.1");
  });

  it("leaves a card alone when nothing changed, and coalesces several changes into one edit", async () => {
    const a = await work("Step A");
    const b = await work("Step B");
    const f = flusher();
    await f.flush();
    clock += 6_000;
    await f.flush();
    expect(cardCalls()).toHaveLength(1);

    clock += 6_000;
    finish(a.qitemId);
    await f.flush();
    finish(b.qitemId);
    clock += 1_000;
    await f.flush();
    expect(cardCalls()).toHaveLength(2);
    clock += 6_000;
    await f.flush();
    expect(cardCalls()).toHaveLength(3);
    expect(String(cardCalls()[2]!.body.text)).toContain("Step B (done, worker@rig)");

    const changes = cardCalls().length;
    clock += 60_000;
    await f.flush();
    expect(cardCalls()).toHaveLength(changes);
  });

  it("is off by default: rows alone produce no card and no reaction", async () => {
    await work("Build the fix");
    await flusher(false).flush();
    expect(calls).toEqual([]);
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")).toBeNull();
  });

  it("does not render a thread nobody has rows for, or one that has closed", async () => {
    await flusher().flush();
    expect(calls).toEqual([]);
    await work("Build the fix");
    new ThreadSeatMap(db).close("10.1");
    await flusher().flush();
    expect(calls).toEqual([]);
  });

  it("the seat's body is the note line when status cards are on, and clear removes it", async () => {
    turnOn();
    const set = await post("lead@rig", { qitemId: rootId, body: "Waiting on CI" });
    expect(await set.json()).toMatchObject({ state: "note-set", threadTs: "10.1" });
    const f = flusher();
    await f.flush();
    expect(String(cardCalls()[0]!.body.text)).toContain("Waiting on CI");
    expect(String(cardCalls()[0]!.body.text)).toContain("Merge the fix?");

    clock += 6_000;
    expect(await (await post("lead@rig", { qitemId: rootId, body: "Waiting on CI" })).json()).toMatchObject({ state: "unchanged" });
    expect(await (await post("lead@rig", { qitemId: rootId, clear: true })).json()).toMatchObject({ state: "note-cleared" });
    await f.flush();
    expect(String(cardCalls().at(-1)!.body.text)).not.toContain("Waiting on CI");
    expect(await (await post("lead@rig", { qitemId: rootId, clear: true })).json()).toMatchObject({ state: "unchanged" });
  });

  it("keeps the explicit behaviour when off: the body is the card, and there is no note to clear", async () => {
    expect(await (await post("lead@rig", { qitemId: rootId, body: "Step 1" })).json()).toMatchObject({ state: "post-queued" });
    await flusher(false).flush();
    expect(String(cardCalls()[0]!.body.text)).toContain("Step 1");
    const cleared = await post("lead@rig", { qitemId: rootId, clear: true });
    expect(cleared.status).toBe(409);
    expect(await cleared.json()).toMatchObject({ error: "status_cards_off" });
  });

  it("refuses a note from a seat that does not own the thread, an empty note, and body with clear", async () => {
    turnOn();
    expect((await post("other@rig", { qitemId: rootId, body: "x" })).status).toBe(403);
    expect((await post("lead@rig", { qitemId: rootId, body: "  " })).status).toBe(400);
    expect((await post("lead@rig", { qitemId: rootId, body: "x", clear: true })).status).toBe(400);
    expect((await post("lead@rig", { qitemId: rootId })).status).toBe(400);
  });

  it("marks the root while the thread waits on the person, swaps it when everything is done, and shows it in rig queue show", async () => {
    const build = await work("Build the fix");
    const f = flusher();
    await f.flush();
    expect(reactionCalls()).toEqual(["reactions.add:raised_hand"]);
    expect(calls.find((c) => c.method === "reactions.add")!.body).toMatchObject({ channel: "C-TEST", timestamp: "10.1" });

    clock += 6_000;
    await f.flush();
    expect(reactionCalls()).toEqual(["reactions.add:raised_hand"]);

    clock += 6_000;
    answerRoot();
    finish(build.qitemId);
    await f.flush();
    expect(reactionCalls()).toEqual(["reactions.add:raised_hand", "reactions.remove:raised_hand", "reactions.add:white_check_mark"]);
    const shown = await (await app.request(`/api/queue/${rootId}`)).json();
    expect(shown.statusCard).toMatchObject({ reaction: "white_check_mark" });
  });

  it("works out the reaction from the rows: waiting wins over done, none while work is in flight", async () => {
    const build = await work("Build the fix");
    const root = new ThreadSeatMap(db).resolveByConversation(rootId)!;
    expect(desiredReaction(threadMembers(db, root, [build.qitemId]))).toBe("raised_hand");
    answerRoot();
    expect(desiredReaction(threadMembers(db, root, [build.qitemId]))).toBeNull();
    finish(build.qitemId);
    expect(desiredReaction(threadMembers(db, root, [build.qitemId]))).toBe("white_check_mark");
  });

  it("skips reactions quietly when the app lacks the scope, still keeps the card, and does not ask again", async () => {
    failReactions = "missing_scope";
    const build = await work("Build the fix");
    const f = flusher();
    await f.flush();
    expect(cardCalls()).toHaveLength(1);
    expect(reactionCalls()).toEqual(["reactions.add:raised_hand"]);
    expect(logs.filter((l) => l.includes("reactions:write"))).toHaveLength(1);

    clock += 6_000;
    answerRoot();
    finish(build.qitemId);
    await f.flush();
    expect(reactionCalls()).toHaveLength(1);
    expect(cardCalls()).toHaveLength(2);
    expect(logs.filter((l) => l.includes("reactions:write"))).toHaveLength(1);
  });

  it("tries a refused reaction again after a minute, not on every refresh", async () => {
    failReactions = "message_not_found";
    await work("Build the fix");
    const f = flusher();
    await f.flush();
    clock += 6_000;
    await f.flush();
    expect(reactionCalls()).toHaveLength(1);
    failReactions = null;
    clock += 60_000;
    await f.flush();
    expect(reactionCalls()).toHaveLength(2);
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")?.reaction).toBe("raised_hand");
  });

  it("follows a status-cards change in the config without a rewire, for the note route and the flusher alike", async () => {
    const f = new StatusCardFlusher({ db, token, fetchImpl, log: (m) => logs.push(m), now: () => new Date(clock), auto: () => statusCardsOn(home) });
    await work("Build the fix");
    await f.flush();
    expect(calls).toEqual([]);
    turnOn();
    expect(await (await post("lead@rig", { qitemId: rootId, body: "Waiting on CI" })).json()).toMatchObject({ state: "note-set" });
    clock += 6_000;
    await f.flush();
    expect(String(cardCalls()[0]!.body.text)).toContain("Waiting on CI");
    saveConfig({ ...DEFAULT_CONFIG, statusCards: "off" }, home);
    expect((await post("lead@rig", { qitemId: rootId, clear: true })).status).toBe(409);
    const before = calls.length;
    clock += 6_000;
    await work("Another step");
    await f.flush();
    expect(calls).toHaveLength(before);
  });

  it("does not recreate the card of a thread whose root row was erased, and leaves the posted message alone", async () => {
    const build = await work("Build the fix");
    const f = flusher();
    await f.flush();
    expect(cardCalls()).toHaveLength(1);
    db.prepare("DELETE FROM thread_status_cards").run();
    db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(rootId);
    clock += 6_000;
    await f.flush();
    expect(cardCalls()).toHaveLength(1);
    expect(new ThreadStatusCards(db).get("C-TEST", "10.1")).toBeNull();
    expect(build.qitemId).toBeTruthy();
  });

  it("says once when more open threads or tagged rows exist than a refresh covers", async () => {
    const map = new ThreadSeatMap(db);
    for (let i = 0; i < 201; i++) {
      const row = await repo.create({ sourceSession: "lead@rig", destinationSession: human, summary: `Ask ${i}`, body: "Approve?", nudge: false, humanAlert: true });
      map.open({ threadTs: `${20 + i}.1`, channel: "C-TEST", human, seat: "lead@rig", conversationId: row.qitemId });
      await repo.create({ sourceSession: "lead@rig", destinationSession: human, humanIntent: "update", summary: `Reply ${i}`, body: "x", nudge: false, replyTo: row.qitemId });
    }
    await work("Build the fix");
    const f = flusher();
    await f.flush();
    clock += 6_000;
    await f.flush();
    expect(logs.filter((l) => l.includes("more than 200 open threads"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("more than 500 rows"))).toBe(false);
  });

  it("reads a tagged-row scan past the limit as truncated", async () => {
    for (let i = 0; i < 501; i++) {
      db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, tags) VALUES (?, ?, ?, ?, ?, 'pending', 'routine', 'x', ?)")
        .run(`q-tag-${i}`, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "lead@rig", "worker@rig", JSON.stringify([`thread:${rootId}`]));
    }
    const scan = taggedThreadRows(db);
    expect(scan.truncated).toBe(true);
    expect(scan.byRoot.get(rootId)).toHaveLength(500);
  });

  it("reads a row's chain without computing its waiting state", async () => {
    const reply = await repo.create({ sourceSession: "lead@rig", destinationSession: human, humanIntent: "update", summary: "Reply", body: "x", nudge: false, replyTo: rootId });
    const read = vi.spyOn(repo, "getById");
    expect(rootForRow(repo, new ThreadSeatMap(db), reply.qitemId)?.conversationId).toBe(rootId);
    expect(read.mock.calls.length).toBeGreaterThan(0);
    for (const call of read.mock.calls) expect(call[1]).toEqual({ waiting: false });
  });
});
