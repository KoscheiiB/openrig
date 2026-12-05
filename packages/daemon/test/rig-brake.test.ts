// Rig brake: a rig's agent seats get no new-work nudges while it is on; rows stay pending; off or expiry wakes each
// seat with pending rows once. Real migrations, the real queue repository and a recording transport.
import { describe, it, expect, vi, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createTestApp } from "./helpers/test-app.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler, WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { RigBrakeStore } from "../src/domain/rig-brake.js";
import { RigDeliveryDrainStore } from "../src/domain/rig-delivery-drain.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { runStuckSweep, createStuckSweepStatus, findingDedupTag } from "../src/domain/queue-stuck-sweep.js";

const jsonPost = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function freshDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  return db;
}

function addRig(db: Database.Database, id: string, name: string, nodes: Array<[string, string]>): void {
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(id, name);
  for (const [logical, runtime] of nodes) {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(`${id}-${logical}`, id, logical, runtime);
    db.prepare("INSERT INTO bindings (id, node_id, tmux_session) VALUES (?, ?, ?)").run(`b-${id}-${logical}`, `${id}-${logical}`, `${logical}@${name}`);
  }
}

afterEach(() => { vi.useRealTimers(); });

describe("RigBrakeStore", () => {
  it("keeps one window per brake, and history says how long each held", () => {
    const db = freshDb();
    let nowMs = Date.parse("2026-12-01T10:00:00Z");
    const store = new RigBrakeStore(db, () => new Date(nowMs));
    addRig(db, "r1", "alpha", [["worker", "claude-code"]]);
    expect(store.active("r1")).toBeNull();
    const first = store.on("r1", { reason: "allowance low", untilAt: null });
    expect(first.fresh).toBe(true);
    nowMs += 60_000;
    const again = store.on("r1", { reason: "still low", untilAt: null });
    expect(again.fresh).toBe(false);
    expect(again.brake.id).toBe(first.brake.id);
    expect(again.brake.reason).toBe("still low");
    nowMs += 3_600_000;
    const ended = store.off("r1");
    expect(ended).toMatchObject({ endedBy: "off", startedAt: "2026-12-01T10:00:00.000Z", endedAt: "2026-12-01T11:01:00.000Z" });
    expect(store.off("r1")).toBeNull();
    expect(store.active("r1")).toBeNull();
    store.on("r1", { reason: "again", untilAt: null });
    expect(store.history("r1").map((b) => [b.reason, b.endedBy])).toEqual([["again", null], ["still low", "off"]]);
  });

  it("stops holding at the until time and records the expiry at that time", () => {
    const db = freshDb();
    let nowMs = Date.parse("2026-12-01T10:00:00Z");
    const store = new RigBrakeStore(db, () => new Date(nowMs));
    addRig(db, "r1", "alpha", [["worker", "claude-code"]]);
    store.on("r1", { reason: "nap", untilAt: "2026-12-01T10:30:00.000Z" });
    expect(store.holds("worker@alpha")).toBe(true);
    nowMs = Date.parse("2026-12-01T10:30:00Z");
    expect(store.holds("worker@alpha")).toBe(false);
    expect(store.active("r1")).toBeNull();
    const expired = store.expireDue();
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({ endedBy: "expired", endedAt: "2026-12-01T10:30:00.000Z" });
    expect(store.expireDue()).toEqual([]);
  });

  it("holds agent seats of the braked rig only, not terminals, other rigs, @external or people", () => {
    const db = freshDb();
    const store = new RigBrakeStore(db);
    addRig(db, "r1", "alpha", [["worker", "claude-code"], ["shell", "terminal"]]);
    addRig(db, "r2", "beta", [["worker", "claude-code"]]);
    store.on("r1", { reason: "hold", untilAt: null });
    expect(store.holds("worker@alpha")).toBe(true);
    expect(store.holds("shell@alpha")).toBe(false);
    expect(store.holds("worker@beta")).toBe(false);
    expect(store.holds("ops@external")).toBe(false);
    expect(store.holds("human-1@kernel")).toBe(false);
    expect(store.holds("nobody@alpha")).toBe(false);
  });

  it("keeps the end time when the reason is changed without one, and replaces it when one is given", () => {
    const db = freshDb();
    const store = new RigBrakeStore(db, () => new Date("2026-12-01T10:00:00Z"));
    addRig(db, "r1", "alpha", [["worker", "claude-code"]]);
    store.on("r1", { reason: "nap", untilAt: "2026-12-01T12:00:00.000Z" });
    expect(store.on("r1", { reason: "longer nap", untilAt: null }).brake).toMatchObject({ reason: "longer nap", untilAt: "2026-12-01T12:00:00.000Z" });
    expect(store.on("r1", { reason: "longer nap", untilAt: "2026-12-01T13:00:00.000Z" }).brake.untilAt).toBe("2026-12-01T13:00:00.000Z");
  });

  it("leaves another rig's due brake to the expiry sweep, which wakes its seats", () => {
    const db = freshDb();
    let nowMs = Date.parse("2026-12-01T10:00:00Z");
    const store = new RigBrakeStore(db, () => new Date(nowMs));
    addRig(db, "r1", "alpha", [["worker", "claude-code"]]);
    addRig(db, "r2", "beta", [["worker", "claude-code"]]);
    store.on("r1", { reason: "a", untilAt: "2026-12-01T10:10:00.000Z" });
    store.on("r2", { reason: "b", untilAt: "2026-12-01T10:10:00.000Z" });
    nowMs = Date.parse("2026-12-01T10:20:00Z");
    store.on("r1", { reason: "a again", untilAt: null });
    expect(store.expireDue().map((b) => b.rigId)).toEqual(["r2"]);
    expect(store.history("r1").map((b) => [b.reason, b.endedBy])).toEqual([["a again", null], ["a", "expired"]]);
  });

  it("reads a brake past its until time as ended there before the sweep has recorded it", () => {
    const db = freshDb();
    let nowMs = Date.parse("2026-12-01T10:00:00Z");
    const store = new RigBrakeStore(db, () => new Date(nowMs));
    addRig(db, "r1", "alpha", [["worker", "claude-code"]]);
    store.on("r1", { reason: "nap", untilAt: "2026-12-01T10:30:00.000Z" });
    nowMs = Date.parse("2026-12-01T10:40:00Z");
    expect(store.history("r1")[0]).toMatchObject({ endedBy: "expired", endedAt: "2026-12-01T10:30:00.000Z" });
  });

  it("holds a seat that is down, found by its composed name, and reads no brake once the database is closed", () => {
    const db = freshDb();
    const store = new RigBrakeStore(db);
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("alpha");
    rigs.addNode(rig.id, "pod.worker", { runtime: "claude-code" });
    store.on(rig.id, { reason: "hold", untilAt: null });
    expect(store.holds("pod-worker@alpha")).toBe(true);
    expect(store.forSeat("pod-worker@alpha")).toMatchObject({ reason: "hold" });
    db.close();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(store.forSeat("pod-worker@alpha")).toBeNull();
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("is part of the delivery hold the queue, sweeps, watchdog and hook bridge already read", () => {
    const db = freshDb();
    const drains = new RigDeliveryDrainStore(db);
    addRig(db, "r1", "alpha", [["worker", "claude-code"]]);
    expect(drains.anyHeld()).toBe(false);
    expect(drains.holds("worker@alpha")).toBe(false);
    drains.brakes.on("r1", { reason: "hold", untilAt: null });
    expect(drains.anyHeld()).toBe(true);
    expect(drains.holds("worker@alpha", "some-job")).toBe(true);
    expect(drains.drainHolds("worker@alpha")).toBe(true);
    drains.brakes.off("r1");
    expect(drains.holds("worker@alpha")).toBe(false);
    expect(drains.anyHeld()).toBe(false);
  });
});

describe("rig brake over the queue", () => {
  function setup() {
    const db = freshDb();
    addRig(db, "r1", "alpha", [["worker", "claude-code"], ["checker", "claude-code"], ["shell", "terminal"]]);
    const sends: Array<{ session: string; text: string }> = [];
    const queue = new QueueRepository(db, new EventBus(db), {
      transport: { send: async (session, text) => { sends.push({ session, text }); return { ok: true, verified: true }; } },
    });
    const outbox = new OutboxHandler(db);
    queue.attachOutbox(outbox);
    const { app } = createTestApp(db, { appDeps: { queueRepo: queue } });
    return { db, queue, outbox, app, sends };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("nudges nothing while on and leaves rows pending; off wakes each seat with pending rows once", async () => {
    const { db, queue, outbox, app, sends } = setup();
    try {
      const on = await app.request("/api/rigs/r1/brake", jsonPost({ reason: "allowance low" }));
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ active: true, fresh: true, brake: { reason: "allowance low" } });
      const a1 = await queue.create({ sourceSession: "lead@gamma", destinationSession: "worker@alpha", body: "one" });
      const a2 = await queue.create({ sourceSession: "lead@gamma", destinationSession: "worker@alpha", body: "two" });
      const b1 = await queue.create({ sourceSession: "lead@gamma", destinationSession: "checker@alpha", body: "three" });
      await settle();
      expect(sends).toEqual([]);
      for (const row of [a1, a2, b1]) {
        expect(queue.getById(row.qitemId)?.state).toBe("pending");
        expect(queue.getById(row.qitemId)?.lastNudgeAttempt).toBeNull();
        expect(outbox.getById(WAKE_INTENT_PREFIX + row.qitemId)?.deliveryState).toBe("pending");
      }
      const off = await app.request("/api/rigs/r1/brake/off", jsonPost({}));
      expect(await off.json()).toMatchObject({ active: false, ended: true });
      await vi.waitFor(() => expect(sends.map((s) => s.session).sort()).toEqual(["checker@alpha", "worker@alpha"]));
      await settle();
      expect(sends).toHaveLength(2);
      const offAgain = await app.request("/api/rigs/r1/brake/off", jsonPost({}));
      expect(await offAgain.json()).toMatchObject({ ended: false });
      await settle();
      expect(sends).toHaveLength(2);
    } finally { db.close(); }
  });

  it("nudges as before once the brake is off, and never held a row to another rig or a terminal seat", async () => {
    const { db, queue, app, sends } = setup();
    try {
      addRig(db, "r2", "beta", [["worker", "claude-code"]]);
      await app.request("/api/rigs/r1/brake", jsonPost({ reason: "hold" }));
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "worker@beta", body: "other rig" });
      await vi.waitFor(() => expect(sends.map((s) => s.session)).toEqual(["worker@beta"]));
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "shell@alpha", body: "terminal" });
      await settle();
      expect(sends.map((s) => s.session)).toEqual(["worker@beta"]);
      await app.request("/api/rigs/r1/brake/off", jsonPost({}));
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "worker@alpha", body: "after off" });
      await vi.waitFor(() => expect(sends.map((s) => s.session)).toContain("worker@alpha"));
    } finally { db.close(); }
  });

  it("wakes the held seats once when the until time passes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const { db, queue, app, sends } = setup();
    try {
      await app.request("/api/rigs/r1/brake", jsonPost({ reason: "nap", until: "2026-12-01T10:30:00Z" }));
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "worker@alpha", body: "held" });
      await settle();
      expect(sends).toEqual([]);
      vi.setSystemTime(new Date("2026-12-01T10:30:01Z"));
      await queue.releaseExpiredBrakes();
      expect(sends.map((s) => s.session)).toEqual(["worker@alpha"]);
      await queue.releaseExpiredBrakes();
      expect(sends).toHaveLength(1);
    } finally { db.close(); }
  });

  it("wakes a seat whose wake notice was delivered before the brake, once, when the brake is lifted", async () => {
    const { db, queue, app, sends } = setup();
    try {
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "worker@alpha", body: "before" });
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      await app.request("/api/rigs/r1/brake", jsonPost({ reason: "hold" }));
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "checker@alpha", body: "during" });
      await settle();
      expect(sends).toHaveLength(1);
      await app.request("/api/rigs/r1/brake/off", jsonPost({}));
      await vi.waitFor(() => expect(sends.map((s) => s.session).sort()).toEqual(["checker@alpha", "worker@alpha", "worker@alpha"]));
      await settle();
      expect(sends).toHaveLength(3);
    } finally { db.close(); }
  });

  it("does not wake a seat for a row sent without a nudge", async () => {
    const { db, queue, app, sends } = setup();
    try {
      await app.request("/api/rigs/r1/brake", jsonPost({ reason: "hold" }));
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "worker@alpha", body: "quiet", nudge: false });
      await queue.create({ sourceSession: "lead@gamma", destinationSession: "checker@alpha", body: "loud" });
      await app.request("/api/rigs/r1/brake/off", jsonPost({}));
      await vi.waitFor(() => expect(sends.map((s) => s.session)).toEqual(["checker@alpha"]));
      await settle();
      expect(sends.map((s) => s.session)).toEqual(["checker@alpha"]);
    } finally { db.close(); }
  });

  it("does nothing when the expiry sweep runs after the database is closed", async () => {
    const { db, queue } = setup();
    db.close();
    await expect(queue.releaseExpiredBrakes()).resolves.toBeUndefined();
  });

  it("marks the rig under a brake in rig ps, and no other", async () => {
    const { db, app } = setup();
    try {
      addRig(db, "r2", "beta", [["worker", "claude-code"]]);
      await app.request("/api/rigs/r1/brake", jsonPost({ reason: "allowance low", until: "2099-01-01T00:00:00Z" }));
      const ps = await (await app.request("/api/ps")).json() as Array<{ rigId: string; brake?: { reason: string; untilAt: string | null } }>;
      expect(ps.find((e) => e.rigId === "r1")!.brake).toMatchObject({ reason: "allowance low", untilAt: "2099-01-01T00:00:00.000Z" });
      expect(ps.find((e) => e.rigId === "r2")!.brake).toBeUndefined();
    } finally { db.close(); }
  });

  it("shows the brake and its reason in a seat's queue whoami, and not to other rigs", async () => {
    const { db, app } = setup();
    try {
      addRig(db, "r2", "beta", [["worker", "claude-code"]]);
      const before = await (await app.request("/api/queue/whoami?session=worker%40alpha")).json();
      expect(before.brake).toBeUndefined();
      await app.request("/api/rigs/r1/brake", jsonPost({ reason: "allowance low" }));
      const held = await (await app.request("/api/queue/whoami?session=worker%40alpha")).json();
      expect(held.brake).toMatchObject({ rigId: "r1", reason: "allowance low", untilAt: null });
      const other = await (await app.request("/api/queue/whoami?session=worker%40beta")).json();
      expect(other.brake).toBeUndefined();
    } finally { db.close(); }
  });

  it("validates the request and reports the history with held seconds", async () => {
    const { db, app } = setup();
    try {
      expect((await app.request("/api/rigs/nope/brake")).status).toBe(404);
      expect((await app.request("/api/rigs/r1/brake", jsonPost({}))).status).toBe(400);
      expect((await app.request("/api/rigs/r1/brake", jsonPost({ reason: "x", until: "garbage" }))).status).toBe(400);
      expect((await app.request("/api/rigs/r1/brake", jsonPost({ reason: "x", until: "2020-01-01T00:00:00Z" }))).status).toBe(400);
      await app.request("/api/rigs/r1/brake", jsonPost({ reason: "x" }));
      await app.request("/api/rigs/r1/brake/off", jsonPost({}));
      const status = await (await app.request("/api/rigs/r1/brake")).json();
      expect(status).toMatchObject({ active: false, brake: null });
      expect(status.history).toHaveLength(1);
      expect(status.history[0]).toMatchObject({ reason: "x", endedBy: "off" });
      expect(typeof status.history[0].heldSeconds).toBe("number");
    } finally { db.close(); }
  });
});

describe("rig brake and the stuck sweep", () => {
  it("defers overdue findings for the braked rig while other rigs continue", async () => {
    const db = freshDb();
    try {
      const rigs = new RigRepository(db);
      const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
      const held = rigs.createRig("held-one");
      const other = rigs.createRig("other-two");
      rigs.addNode(held.id, "worker", { runtime: "claude-code" });
      rigs.addNode(other.id, "worker", { runtime: "claude-code" });
      const overdue = async (destinationSession: string) => {
        const row = await queue.create({ sourceSession: "sender@third", destinationSession, body: "retained work", nudge: false });
        queue.claim({ qitemId: row.qitemId, destinationSession });
        db.prepare("UPDATE queue_items SET closure_required_at=? WHERE qitem_id=?").run(new Date(Date.now() - 60_000).toISOString(), row.qitemId);
        return row;
      };
      const heldRow = await overdue("worker@held-one");
      const otherRow = await overdue("worker@other-two");
      queue.deliveryDrains.brakes.on(held.id, { reason: "hold", untilAt: null });
      await runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), unclaimedAgeMinutes: 60,
        log: () => {}, isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
      const findings = (id: string) => (db.prepare("SELECT qitem_id FROM queue_items WHERE tags LIKE ?").all('%"' + findingDedupTag("overdue-claim", id) + '"%')).length;
      expect(findings(heldRow.qitemId)).toBe(0);
      expect(findings(otherRow.qitemId)).toBe(1);
    } finally { db.close(); }
  });
});

describe("rig brake and the watchdog reminder", () => {
  it("skips a reminder to a braked seat without recording it, and delivers it once the brake is off", async () => {
    const db = freshDb();
    try {
      const rigs = new RigRepository(db);
      const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      const held = rigs.createRig("held-one");
      const other = rigs.createRig("other-two");
      rigs.addNode(held.id, "worker", { runtime: "claude-code" });
      rigs.addNode(other.id, "worker", { runtime: "claude-code" });
      const jobs = new WatchdogJobsRepository(db);
      const history = new WatchdogHistoryLog(db);
      const makeJob = (session: string) => jobs.register({ policy: "periodic-reminder", targetSession: session, registeredBySession: "owner@third",
        intervalSeconds: 1, specYaml: JSON.stringify({ target: { session }, message: "work" }) });
      const heldJob = makeJob("worker@held-one");
      const otherJob = makeJob("worker@other-two");
      const deliver = vi.fn(async () => ({ status: "ok" as const }));
      const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: new EventBus(db), deliver,
        deliveryDeferred: (jobId, session) => queue.deliveryDrains.holds(session, jobId) });
      queue.deliveryDrains.brakes.on(held.id, { reason: "hold", untilAt: null });
      expect((await engine.evaluate(heldJob)).outcome).toMatchObject({ action: "skip", reason: "rig_delivery_drain" });
      expect(history.countForJob(heldJob.jobId)).toBe(0);
      expect(deliver).not.toHaveBeenCalled();
      await engine.evaluate(otherJob);
      expect(deliver).toHaveBeenCalledTimes(1);
      queue.deliveryDrains.brakes.off(held.id);
      await engine.evaluate(heldJob);
      expect(deliver).toHaveBeenCalledTimes(2);
    } finally { db.close(); }
  });
});
