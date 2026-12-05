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
      expect(await off.json()).toMatchObject({ active: false, ended: true, releaseScheduled: true });
      await vi.waitFor(() => expect(sends.map((s) => s.session).sort()).toEqual(["checker@alpha", "worker@alpha"]));
      await settle();
      expect(sends).toHaveLength(2);
      const offAgain = await app.request("/api/rigs/r1/brake/off", jsonPost({}));
      expect(await offAgain.json()).toMatchObject({ ended: false, releaseScheduled: false });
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
      const expired = queue.deliveryDrains.brakes.expireDue();
      expect(expired.map((b) => b.rigId)).toEqual(["r1"]);
      await queue.releaseBrakeWakes("r1");
      expect(sends.map((s) => s.session)).toEqual(["worker@alpha"]);
      expect(queue.deliveryDrains.brakes.expireDue()).toEqual([]);
      await queue.releaseBrakeWakes("r1");
      expect(sends).toHaveLength(1);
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
