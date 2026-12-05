import { Hono } from "hono";
import type { RigRepository } from "../domain/rig-repository.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import type { RigBrake } from "../domain/rig-brake.js";

export const rigBrakeRoutes = new Hono();
rigBrakeRoutes.use("*", async (c, next) => {
  const rigs = c.get("rigRepo" as never) as RigRepository;
  if (!rigs.getRig(c.req.param("rigId")!)) return c.json({ error: "rig_not_found" }, 404);
  await next();
});

function view(brake: RigBrake, now: number) {
  const end = brake.endedAt ? Date.parse(brake.endedAt) : now;
  return { ...brake, heldSeconds: Math.max(0, Math.round((end - Date.parse(brake.startedAt)) / 1000)) };
}

function status(queue: QueueRepository, rigId: string) {
  const store = queue.deliveryDrains.brakes;
  const now = Date.now();
  const active = store.active(rigId);
  return { rigId, active: active !== null, brake: active ? view(active, now) : null, history: store.history(rigId).map((b) => view(b, now)) };
}

rigBrakeRoutes.get("/", (c) => c.json(status(c.get("queueRepo" as never) as QueueRepository, c.req.param("rigId")!)));

rigBrakeRoutes.post("/", async (c) => {
  const body = await c.req.json().catch(() => null) as { reason?: unknown; until?: unknown } | null;
  if (!body || typeof body.reason !== "string" || !body.reason.trim()) return c.json({ error: "reason is required" }, 400);
  let untilAt: string | null = null;
  if (body.until !== undefined && body.until !== null) {
    const ms = typeof body.until === "string" ? Date.parse(body.until) : NaN;
    if (!Number.isFinite(ms)) return c.json({ error: "until must be an ISO date or time" }, 400);
    if (ms <= Date.now()) return c.json({ error: "until must be in the future" }, 400);
    untilAt = new Date(ms).toISOString();
  }
  const queue = c.get("queueRepo" as never) as QueueRepository;
  const rigId = c.req.param("rigId")!;
  const { fresh } = queue.deliveryDrains.brakes.on(rigId, { reason: body.reason.trim(), untilAt });
  return c.json({ ...status(queue, rigId), fresh });
});

rigBrakeRoutes.post("/off", (c) => {
  const queue = c.get("queueRepo" as never) as QueueRepository;
  const rigId = c.req.param("rigId")!;
  const ended = queue.deliveryDrains.brakes.off(rigId);
  if (ended) queueMicrotask(() => {
    void queue.releaseBrakeWakes(rigId).catch((error) => console.error("Rig brake off wake pass:", error));
  });
  return c.json({ ...status(queue, rigId), ended: ended !== null, releaseScheduled: ended !== null });
});
