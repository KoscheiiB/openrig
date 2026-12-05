// An update posted into an earlier item's thread can mention the person when it is marked --alert, through the same
// delivery rules as a top-level alert: the person's register, availability and quiet hours apply as they do there.
// Without --alert a threaded update never mentions. A decision never takes --reply-to. Real SQLite, the real queue, the
// real gateway wire over a recording fetch. No Slack.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { buildSlackGatewayWire } from "../src/domain/gateway/slack/slack-subsystem.js";
import { OUTBOUND_OP, toPayload } from "../src/domain/gateway/slack/outbound-driver.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { HumanQuietStore } from "../src/domain/gateway/human-quiet-windows.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { QUIET_RELEASE_POLICY, runQuietRelease } from "../src/domain/policies/quiet-release.js";

const HUMAN = "person";
const ADDRESS = `${HUMAN}@external`;
const MIN = 60_000;
const prefs: { deliveryClass: "A" | "B" | "C" | "D"; availability: "available" | "focus" | "away" | "off" } = { deliveryClass: "B", availability: "available" };
const registry = {
  ok: true as const,
  entities: [{
    entityId: HUMAN, class: "human" as const, displayName: "Person", address: ADDRESS, prefs,
    connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UPERSON" }],
  }],
};

describe("a threaded update marked --alert mentions the person", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let quiet: HumanQuietStore;
  let wire: ReturnType<typeof buildSlackGatewayWire>;
  let posts: Array<Record<string, unknown>>;
  let clock: number;

  beforeEach(() => {
    prefs.deliveryClass = "B";
    prefs.availability = "available";
    clock = Date.now();
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => registry as never });
    home = mkdtempSync(join(tmpdir(), "threaded-alert-"));
    quiet = new HumanQuietStore(db);
    posts = [];
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: secrets }, home);
    wire = buildSlackGatewayWire({
      home, queueRepo: repo, registry: { loadHumanRegistry: () => registry as never, resolveSlackHandle }, outboundIntervalMs: 3_600_000,
      now: () => new Date(clock),
      fetchImpl: async (url, init) => {
        if (String(url).includes("chat.postMessage")) {
          posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true, ts: `1724.${100 + posts.length}` }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    wire.startServices?.();
  });
  afterEach(() => { wire.stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  const notes = (row: QueueItem) => repo.listTransitions(row.qitemId).map((t) => t.transitionNote ?? "");
  const posted = (row: QueueItem) => notes(row).some((n) => n.startsWith("slack-owner-notification-posted "));
  const mentioned = (post: Record<string, unknown> | undefined) => JSON.stringify(post).includes("<@UPERSON>");
  const send = async (row: QueueItem) => {
    const alert = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never).listHumanAlerts({ minimumLevel: "RECORD" })).find((a) => a.qitemId === row.qitemId)!;
    expect(alert).toBeDefined();
    wire.dispatcher.dispatch(OUTBOUND_OP, alert.destinationSession!, toPayload(alert));
  };
  const post = async (row: QueueItem) => { await send(row); await vi.waitFor(() => expect(posted(row)).toBe(true)); };

  /** An earlier decision, posted and answered, whose thread the updates go into. */
  async function answeredRoot(): Promise<QueueItem> {
    const root = await repo.create({ sourceSession: "asker@r", destinationSession: ADDRESS, body: "Choose", summary: "Choose", humanIntent: "decision", nudge: false } as never) as QueueItem;
    await post(root);
    repo.update({ qitemId: root.qitemId, actorSession: ADDRESS, state: "done", closureReason: "no-follow-on", transitionNote: "answered" });
    return root;
  }
  const update = (root: QueueItem, extra: Record<string, unknown> = {}) =>
    repo.create({ sourceSession: "asker@r", destinationSession: ADDRESS, body: "It is done", summary: "Done", humanIntent: "update", replyTo: root.qitemId, nudge: false, ...extra } as never) as Promise<QueueItem>;

  it("posts in the thread and mentions the person", async () => {
    const root = await answeredRoot();
    const alerted = await update(root, { humanAlert: true });
    await post(alerted);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ channel: "C-TEST", thread_ts: "1724.101" });
    expect(mentioned(posts[1])).toBe(true);
    expect(mentioned(posts[0])).toBe(false);
  });

  it("a threaded update without --alert posts in the thread and mentions no one", async () => {
    const root = await answeredRoot();
    const plain = await update(root);
    await post(plain);
    expect(posts[1]).toMatchObject({ thread_ts: "1724.101" });
    expect(mentioned(posts[1])).toBe(false);
  });

  it("an escalation tag with --alert lifts it like a top-level alert", async () => {
    prefs.availability = "focus";
    const root = await answeredRoot();
    const plain = await update(root, { humanAlert: true });
    await post(plain);
    expect(mentioned(posts[1])).toBe(false);
    const escalated = await update(root, { humanAlert: true, tags: ["escalation"] });
    await post(escalated);
    expect(posts[2]).toMatchObject({ thread_ts: "1724.101" });
    expect(mentioned(posts[2])).toBe(true);
  });

  it("availability off still posts it in the thread, unmentioned", async () => {
    prefs.availability = "off";
    const root = await answeredRoot();
    const alerted = await update(root, { humanAlert: true });
    await post(alerted);
    expect(posts[1]).toMatchObject({ thread_ts: "1724.101" });
    expect(mentioned(posts[1])).toBe(false);
  });

  it("quiet hours hold a threaded alert like a top-level one", async () => {
    const root = await answeredRoot();
    quiet.setUntil(HUMAN, { until: new Date(clock + 120 * MIN), timezone: "UTC", setBy: "t", now: new Date(clock) });
    const alerted = await update(root, { humanAlert: true });
    const topLevel = await repo.create({ sourceSession: "asker@r", destinationSession: ADDRESS, body: "Choose again", summary: "Again", humanIntent: "decision", humanAlert: true, nudge: false } as never) as QueueItem;
    await send(alerted);
    await send(topLevel);
    await vi.waitFor(() => expect(notes(alerted).some((n) => n.startsWith("delivery-decision: quiet-hold "))).toBe(true));
    await vi.waitFor(() => expect(notes(topLevel).some((n) => n.startsWith("delivery-decision: quiet-hold "))).toBe(true));
    expect(posts).toHaveLength(1);
    expect(posted(alerted)).toBe(false);
  });

  it("a held threaded alert posts in its thread, unmentioned, once quiet hours end", async () => {
    const root = await answeredRoot();
    quiet.setUntil(HUMAN, { until: new Date(clock + 120 * MIN), timezone: "UTC", setBy: "t", now: new Date(clock) });
    const alerted = await update(root, { humanAlert: true });
    await send(alerted);
    await vi.waitFor(() => expect(notes(alerted).some((n) => n.startsWith("delivery-decision: quiet-hold "))).toBe(true));
    expect(posts).toHaveLength(1);
    quiet.end(HUMAN, { endedBy: "t", now: new Date(clock) });
    clock += 121 * MIN;
    const jobs = new WatchdogJobsRepository(db);
    const [job] = jobs.listActive().filter((j) => j.policy === QUIET_RELEASE_POLICY);
    await runQuietRelease({ queueRepo: repo, jobsRepo: jobs, home, jobId: job!.jobId, now: new Date(clock),
      registry: { loadHumanRegistry: () => registry as never },
      dispatch: (op, ref, payload, opts) => wire.dispatcher.dispatch(op, ref, payload, opts as never) });
    await vi.waitFor(() => expect(posted(alerted)).toBe(true));
    expect(posts[1]).toMatchObject({ thread_ts: "1724.101" });
    expect(mentioned(posts[1])).toBe(false);
  });

  it("an alert whose thread can't be used posts at the top level and mentions no one", async () => {
    const plainRow = await repo.create({ sourceSession: "asker@r", destinationSession: ADDRESS, body: "Earlier", summary: "Earlier", humanIntent: "update", nudge: false } as never) as QueueItem;
    const noThread = await update(plainRow, { humanAlert: true });
    await post(noThread);
    expect(posts[0]!.thread_ts).toBeUndefined();
    expect(mentioned(posts[0])).toBe(false);
    expect(repo.getById(noThread.qitemId)?.replyToFallback).toMatch(/^root-missing/);

    const root = await answeredRoot();
    const stranger = await update(root, { humanAlert: true, sourceSession: "other@r" });
    await post(stranger);
    expect(posts.at(-1)!.thread_ts).toBeUndefined();
    expect(mentioned(posts.at(-1))).toBe(false);
    expect(repo.getById(stranger.qitemId)?.replyToFallback).toMatch(/^root-other-seat/);
  });

  it("an urgent threaded alert still posts inside quiet hours, and mentions", async () => {
    const root = await answeredRoot();
    quiet.setUntil(HUMAN, { until: new Date(clock + 120 * MIN), timezone: "UTC", setBy: "t", now: new Date(clock) });
    const escalated = await update(root, { humanAlert: true, tags: ["escalation"] });
    await post(escalated);
    expect(posts[1]).toMatchObject({ thread_ts: "1724.101" });
    expect(mentioned(posts[1])).toBe(true);
  });

  it("a decision never takes --reply-to, and an update takes --alert only with it", async () => {
    const root = await answeredRoot();
    await expect(repo.create({ sourceSession: "asker@r", destinationSession: ADDRESS, body: "x", summary: "x", humanIntent: "decision", humanAlert: true, replyTo: root.qitemId, nudge: false } as never))
      .rejects.toMatchObject({ code: "reply_to_requires_update" });
    await expect(repo.create({ sourceSession: "asker@r", destinationSession: ADDRESS, body: "x", summary: "x", humanIntent: "update", humanAlert: true, nudge: false } as never))
      .rejects.toMatchObject({ code: "invalid_human_notification" });
    const ok = await update(root, { humanAlert: true });
    expect(repo.getById(ok.qitemId)).toMatchObject({ humanIntent: "update", replyTo: root.qitemId });
  });
});
