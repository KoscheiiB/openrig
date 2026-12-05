// Timed reminders for a pending human ask: opt-in by a rig setting or a row tag, at the schedule's waits from the post, in
// the ask's own thread, capped, never inside quiet hours, and cancelled when the row is answered or closed. Real SQLite,
// the real queue, the real gateway wire over a recording fetch. No Slack.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../src/domain/gateway/slack/config.js";
import { buildSlackGatewayWire } from "../src/domain/gateway/slack/slack-subsystem.js";
import { OUTBOUND_OP, toPayload } from "../src/domain/gateway/slack/outbound-driver.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { HumanQuietStore } from "../src/domain/gateway/human-quiet-windows.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { effectiveReminderSchedule, parseReminderSchedule, rowReminderSchedule } from "../src/domain/gateway/slack/human-reminder-schedule.js";
import { REMINDER_POSTED_PREFIX, makeHumanReminderPolicy, reconcileHumanReminderJob, reminderMayPost, reminderSummary, reminderState, runHumanReminders } from "../src/domain/policies/human-reminder.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { queueRoutes } from "../src/routes/queue.js";

const HUMAN = "person";
const MIN = 60_000;
const registry = {
  ok: true as const,
  entities: [{
    entityId: HUMAN, class: "human" as const, displayName: "Person", address: `${HUMAN}@external`,
    prefs: { deliveryClass: "A", availability: "available" },
    connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UPERSON" }],
  }],
};

describe("reminder schedules", () => {
  it("parses minutes and hours, and refuses anything else", () => {
    expect(parseReminderSchedule("1h,3h,8h")).toEqual([60, 180, 480]);
    expect(parseReminderSchedule("30m, 2h")).toEqual([30, 120]);
    for (const bad of ["", "0h", "1d", "1h,,2h", "abc", "1.5h", "-1h", "1h,1h,1h,1h,1h,1h,1h,1h,1h,1h,1h"]) expect(parseReminderSchedule(bad), bad).toBeNull();
  });

  it("a row's tag overrides the rig's: its own schedule, off, or (unreadable) the rig's", () => {
    expect(rowReminderSchedule(["remind:30m,2h"])).toEqual([30, 120]);
    expect(rowReminderSchedule(["remind:off"])).toBeNull();
    expect(rowReminderSchedule(["remind:nonsense"])).toBeUndefined();
    expect(rowReminderSchedule(["mission:x"])).toBeUndefined();
    expect(effectiveReminderSchedule(["remind:30m"], [60])).toEqual([30]);
    expect(effectiveReminderSchedule(["remind:off"], [60])).toBeNull();
    expect(effectiveReminderSchedule(["remind:nonsense"], [60])).toEqual([60]);
    expect(effectiveReminderSchedule([], [60])).toEqual([60]);
    expect(effectiveReminderSchedule([], undefined)).toBeNull();
  });

  it("is saved with the Slack config and refused when it is not whole minutes", () => {
    const home = mkdtempSync(join(tmpdir(), "reminder-config-"));
    try {
      saveConfig({ ...DEFAULT_CONFIG, humanReminders: { backoffMinutes: [60, 180] } }, home);
      expect(loadConfig(home).humanReminders).toEqual({ backoffMinutes: [60, 180] });
      expect(() => saveConfig({ ...DEFAULT_CONFIG, humanReminders: { backoffMinutes: [] } }, home)).toThrow(/humanReminders/);
      expect(() => saveConfig({ ...DEFAULT_CONFIG, humanReminders: { backoffMinutes: [1.5] } }, home)).toThrow(/humanReminders/);
      saveConfig({ ...DEFAULT_CONFIG }, home);
      expect(loadConfig(home).humanReminders).toBeUndefined();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("timed reminders for a pending human ask", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let quiet: HumanQuietStore;
  let wire: ReturnType<typeof buildSlackGatewayWire>;
  let posts: Array<Record<string, unknown>>;
  let logs: string[];
  let base: number;
  let clock: number;

  const startWire = () => {
    wire = buildSlackGatewayWire({
      home, queueRepo: repo, registry: { loadHumanRegistry: () => registry as never, resolveSlackHandle }, outboundIntervalMs: 3_600_000,
      now: () => new Date(clock), log: (message) => logs.push(message),
      fetchImpl: async (url, init) => {
        if (String(url).includes("chat.postMessage")) {
          posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true, ts: `1724.${100 + posts.length}` }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    wire.startServices?.();
  };

  beforeEach(() => {
    clock = Date.now();
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => registry as never });
    home = mkdtempSync(join(tmpdir(), "reminders-"));
    quiet = new HumanQuietStore(db);
    posts = [];
    logs = [];
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: secrets }, home);
    startWire();
  });
  afterEach(() => { wire.stop(); db.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  const setSchedule = (backoffMinutes: number[] | undefined) =>
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: join(home, "slack.env"), ...(backoffMinutes ? { humanReminders: { backoffMinutes } } : {}) }, home);
  const notes = (row: QueueItem) => repo.listTransitions(row.qitemId).map((t) => t.transitionNote ?? "");
  const remindersPosted = (row: QueueItem) => notes(row).filter((n) => n.startsWith(REMINDER_POSTED_PREFIX + " "));

  /** The ask, posted through the wire; its receipt is stamped at the fixed base time so the waits are exact. */
  async function postedAsk(extra: Record<string, unknown> = {}): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: `${HUMAN}@external`, body: "Choose the window", summary: "Choose",
      humanIntent: "decision", humanAlert: true, nudge: false, ...extra } as never) as QueueItem;
    const alert = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never).listHumanAlerts({ minimumLevel: "RECORD" })).find((a) => a.qitemId === row.qitemId)!;
    wire.dispatcher.dispatch(OUTBOUND_OP, alert.destinationSession!, toPayload(alert));
    await vi.waitFor(() => expect(notes(row).some((n) => n.startsWith("slack-owner-notification-posted "))).toBe(true));
    base = Date.now();
    clock = base;
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE 'slack-owner-notification-posted %'").run(new Date(base).toISOString(), row.qitemId);
    return row;
  }

  /** One pass of the job at a simulated time; the gateway's own quiet check reads the same clock. */
  const evaluate = (minutesAfterBase: number) => {
    clock = base + minutesAfterBase * MIN;
    return runHumanReminders({ queueRepo: repo, home, registry: { loadHumanRegistry: () => registry as never },
      dispatch: (op, ref, payload, opts) => wire.dispatcher.dispatch(op, ref, payload, opts as never), now: new Date(clock) });
  };
  /** Run one evaluation and, when it dispatched, wait for the post's receipt, then stamp it at the simulated time. */
  async function remind(row: QueueItem, minutesAfterBase: number): Promise<number> {
    const before = remindersPosted(row).length;
    const { dispatched } = await evaluate(minutesAfterBase);
    if (dispatched > 0) {
      await vi.waitFor(() => expect(remindersPosted(row)).toHaveLength(before + 1));
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE ?")
        .run(new Date(base + minutesAfterBase * MIN).toISOString(), row.qitemId, `${REMINDER_POSTED_PREFIX} %ordinal=${before + 1} %`);
    }
    return dispatched;
  }

  it("with no setting and no row tag, nothing is ever reminded", async () => {
    const row = await postedAsk();
    expect(await evaluate(24 * 60)).toMatchObject({ dispatched: 0, idleReason: "no reminder schedule is set" });
    expect(posts).toHaveLength(1);
    expect(remindersPosted(row)).toEqual([]);
  });

  it("reminds at the backoff times in the ask's own thread, then stops", async () => {
    setSchedule([60, 180, 480]);
    const row = await postedAsk();
    expect(posts[0]?.thread_ts).toBeUndefined();
    const root = new ThreadSeatMap(db).resolveByConversation(row.qitemId)!;

    expect(await remind(row, 59)).toBe(0);
    expect(await remind(row, 61)).toBe(1);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ channel: "C-TEST", thread_ts: root.threadTs });
    expect(String(posts[1]!.text)).toContain("Reminder: still waiting on this question");
    expect(posts[1]!.text).not.toBe(posts[0]!.text);

    expect(await remind(row, 61 + 179)).toBe(0);
    expect(await remind(row, 61 + 181)).toBe(1);
    expect(await remind(row, 61 + 181 + 479)).toBe(0);
    expect(await remind(row, 61 + 181 + 481)).toBe(1);
    expect(posts).toHaveLength(4);
    expect(posts.slice(1).every((p) => p.thread_ts === root.threadTs)).toBe(true);

    expect(await remind(row, 100 * 60)).toBe(0);
    expect(posts).toHaveLength(4);
    expect(remindersPosted(row)).toHaveLength(3);
  });

  it("shows the count and the cap in rig queue show", async () => {
    setSchedule([60, 180]);
    const row = await postedAsk();
    await remind(row, 61);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo); c.set("eventBus" as never, new EventBus(db)); await next(); });
    app.route("/api/queue", queueRoutes());
    vi.stubEnv("OPENRIG_HOME", home);
    const shown = await (await app.request(`/api/queue/${row.qitemId}`)).json();
    expect(shown.humanReminders).toMatchObject({ sent: 1, cap: 2 });
  });

  it("posts no reminder inside quiet hours, and posts it once they end", async () => {
    setSchedule([60]);
    const row = await postedAsk();
    quiet.setUntil(HUMAN, { until: new Date(base + 120 * MIN), timezone: "UTC", setBy: "t", now: new Date(base) });
    expect(await remind(row, 61)).toBe(0);
    expect(await remind(row, 119)).toBe(0);
    expect(posts).toHaveLength(1);
    expect(await remind(row, 121)).toBe(1);
    expect(posts).toHaveLength(2);
    expect(String(posts[1]!.text)).toContain("Reminder");
  });

  it("a reminder that waited in the buffer past the start of quiet hours posts nothing, and posts when sent again after", async () => {
    setSchedule([60]);
    const row = await postedAsk();
    const item = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never).listOpenAsks({ minimumLevel: "RECORD" })).find((e) => e.item.qitemId === row.qitemId)!.item;
    const payload = { ...toPayload(item), reminder: { askedAt: new Date().toISOString() }, humanReminder: { ordinal: 1 } };
    clock = base + 61 * MIN;
    quiet.setUntil(HUMAN, { until: new Date(clock + 60 * MIN), timezone: "UTC", setBy: "t", now: new Date(clock) });
    wire.dispatcher.dispatch(OUTBOUND_OP, payload.destinationSession!, payload, { decisionId: "buffered-1" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(posts).toHaveLength(1);
    clock += 61 * MIN;
    wire.dispatcher.dispatch(OUTBOUND_OP, payload.destinationSession!, payload, { decisionId: "buffered-2" });
    await vi.waitFor(() => expect(posts).toHaveLength(2));
  });

  it("a reminder for an ask that has since been asked again posts nothing", async () => {
    setSchedule([60]);
    const row = await postedAsk();
    const item = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never).listOpenAsks({ minimumLevel: "RECORD" })).find((e) => e.item.qitemId === row.qitemId)!.item;
    const payload = { ...toPayload(item), humanReminder: { ordinal: 1 } };
    expect(reminderMayPost(repo, payload)).toBe(true);
    expect(reminderMayPost(repo, { ...payload, notificationKey: `${row.qitemId}:older` })).toBe(false);
  });

  it("records why a reminder can't go out when the ask's thread is in another channel, and stops dispatching it", async () => {
    setSchedule([60]);
    const row = await postedAsk();
    wire.stop();
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: join(home, "slack.env"), humanReminders: { backoffMinutes: [60] },
      channelMap: [{ match: "asker@r", channel: "C-ELSEWHERE" }] }, home);
    startWire();
    expect(await evaluate(61)).toMatchObject({ dispatched: 1 });
    await vi.waitFor(() => expect(notes(row).some((n) => n.startsWith("human-reminder-skipped "))).toBe(true));
    expect(posts).toHaveLength(1);
    expect(await evaluate(62)).toMatchObject({ dispatched: 0 });
    const summary = reminderSummary(repo, home, repo.getById(row.qitemId)!);
    expect(summary).toMatchObject({ sent: 0, skipped: "thread-in-another-channel" });
  });

  it("a failed write of the skip note is logged and does not fail the delivery", async () => {
    setSchedule([60]);
    const row = await postedAsk();
    wire.stop();
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: join(home, "slack.env"), humanReminders: { backoffMinutes: [60] },
      channelMap: [{ match: "asker@r", channel: "C-ELSEWHERE" }] }, home);
    const update = repo.update.bind(repo);
    vi.spyOn(repo, "update").mockImplementation((input) => {
      if (String(input.transitionNote ?? "").startsWith("human-reminder-skipped ")) throw new Error("row is closed");
      return update(input);
    });
    startWire();
    expect(await evaluate(61)).toMatchObject({ dispatched: 1 });
    await vi.waitFor(() => expect(logs.some((l) => l.includes("reminder-skipped receipt write FAILED") && l.includes("row is closed"))).toBe(true));
    expect(posts).toHaveLength(1);
  });

  it("answering or closing the row cancels its reminders, including one still waiting to post", async () => {
    setSchedule([60, 60]);
    const answered = await postedAsk();
    const payload = { ...toPayload((await makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never).listOpenAsks({ minimumLevel: "RECORD" })).find((e) => e.item.qitemId === answered.qitemId)!.item),
      humanReminder: { ordinal: 1 } };
    repo.update({ qitemId: answered.qitemId, actorSession: `${HUMAN}@external`, state: "done", closureReason: "no-follow-on", transitionNote: "answered" });
    expect(reminderMayPost(repo, payload)).toBe(false);
    expect(await remind(answered, 61)).toBe(0);

    const closed = await postedAsk();
    repo.update({ qitemId: closed.qitemId, actorSession: "asker@r", state: "canceled", transitionNote: "no longer needed" });
    expect(await remind(closed, 61)).toBe(0);
    expect(posts).toHaveLength(2);
  });

  it("a second reminder is never posted for the same step, however often the job runs", async () => {
    setSchedule([60, 600]);
    const row = await postedAsk();
    expect(await remind(row, 61)).toBe(1);
    expect(await remind(row, 62)).toBe(0);
    expect(await remind(row, 63)).toBe(0);
    expect(posts).toHaveLength(2);
  });

  it("a row's own tag sets or disables reminders for that row against the rig's setting", async () => {
    const own = await postedAsk({ tags: ["remind:30m"] });
    expect(await remind(own, 31)).toBe(1);
    setSchedule([60]);
    const off = await postedAsk({ tags: ["remind:off"] });
    expect(await remind(off, 61)).toBe(0);
    expect(remindersPosted(off)).toEqual([]);
  });

  it("posts nothing for an ask with no open thread, rather than a new top-level message", async () => {
    setSchedule([60]);
    const row = await postedAsk();
    db.prepare("DELETE FROM thread_seat_map WHERE conversation_id = ?").run(row.qitemId);
    expect(await remind(row, 61)).toBe(0);
    expect(posts).toHaveLength(1);
  });

  it("never reminds a person of an update", async () => {
    setSchedule([60]);
    await postedAsk({ humanIntent: "update", humanAlert: false });
    expect(await evaluate(61)).toMatchObject({ dispatched: 0 });
  });
});

describe("the human-reminder watchdog job exists only while something asks for it", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let home: string;

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => registry as never });
    jobs = new WatchdogJobsRepository(db);
    home = mkdtempSync(join(tmpdir(), "reminder-job-"));
  });
  afterEach(() => { db.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  const reminderJobs = () => jobs.listAll().filter((j) => j.policy === "human-reminder");
  const saveSchedule = (backoffMinutes?: number[]) =>
    saveConfig({ ...DEFAULT_CONFIG, ...(backoffMinutes ? { humanReminders: { backoffMinutes } } : {}) }, home);
  const createAsk = (tags?: string[]) => repo.create({ sourceSession: "asker@r", destinationSession: `${HUMAN}@external`, body: "Choose",
    summary: "Choose", humanIntent: "decision", nudge: false, ...(tags ? { tags } : {}) } as never);

  it("a fresh daemon with no setting and no remind tag has no human-reminder job", () => {
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs()).toEqual([]);
  });

  it("registers the job once a rig schedule is set, and retires it when the setting goes off", () => {
    saveSchedule([60]);
    reconcileHumanReminderJob(jobs, repo, home);
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs().map((j) => j.state)).toEqual(["active"]);
    saveSchedule();
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs().map((j) => j.state)).toEqual(["terminal"]);
  });

  it("registers the job for a row tagged remind, and keeps it off the setting going off while that row is pending", async () => {
    saveSchedule([60]);
    const row = await createAsk(["remind:2h"]);
    reconcileHumanReminderJob(jobs, repo, home);
    saveSchedule();
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs().map((j) => j.state)).toEqual(["active"]);
    repo.update({ qitemId: row.qitemId, actorSession: "asker@r", state: "canceled", transitionNote: "no longer needed" });
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs().map((j) => j.state)).toEqual(["terminal"]);
  });

  it("registers again after a retirement, and leaves a job an operator stopped stopped", () => {
    saveSchedule([60]);
    reconcileHumanReminderJob(jobs, repo, home);
    saveSchedule();
    reconcileHumanReminderJob(jobs, repo, home);
    saveSchedule([30]);
    reconcileHumanReminderJob(jobs, repo, home);
    const [, again] = reminderJobs();
    expect(again?.state).toBe("active");
    jobs.stop(again!.jobId);
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs().map((j) => j.state)).toEqual(["terminal", "stopped"]);
  });

  it("creating a row with --remind, or tagging one later, registers the job; a plain row does not", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, repo); c.set("eventBus" as never, new EventBus(db)); c.set("watchdogJobsRepo" as never, jobs);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    vi.stubEnv("OPENRIG_HOME", home);
    const create = (tags?: string[]) => app.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "asker@r" },
      body: JSON.stringify({ sourceSession: "asker@r", destinationSession: `${HUMAN}@external`, body: "Choose", summary: "Choose",
        humanIntent: "decision", nudge: false, ...(tags ? { tags } : {}) }) });
    expect((await create()).status).toBe(201);
    expect(reminderJobs()).toEqual([]);
    const plain = (await (await create()).json()) as { qitemId: string };
    const tag = (add: string[]) => app.request(`/api/queue/${plain.qitemId}/tags`, { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "asker@r" },
      body: JSON.stringify({ add }) });
    expect((await tag(["mission:x"])).status).toBe(200);
    expect(reminderJobs()).toEqual([]);
    expect((await tag(["remind:1h"])).status).toBe(200);
    expect(reminderJobs().map((j) => j.state)).toEqual(["active"]);
  });

  it("a row tagged remind:off does not keep the job", async () => {
    await createAsk(["remind:off"]);
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs()).toEqual([]);
    await createAsk(["remind:30m"]);
    reconcileHumanReminderJob(jobs, repo, home);
    expect(reminderJobs().map((j) => j.state)).toEqual(["active"]);
  });

  it("the policy ends its own job on a pass that finds nothing asking for reminders", async () => {
    const policy = makeHumanReminderPolicy({ queueRepo: repo, home, registry: { loadHumanRegistry: () => registry as never }, dispatch: () => ({ ok: true }) });
    expect(await policy.evaluate({} as never)).toMatchObject({ action: "terminal" });
    saveSchedule([60]);
    expect(await policy.evaluate({} as never)).toMatchObject({ action: "skip" });
  });
});
