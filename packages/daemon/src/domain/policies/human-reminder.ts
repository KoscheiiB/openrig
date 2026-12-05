// Reminders for a human row still waiting for its answer, on the watchdog substrate (no timer of its own). One repeating
// job looks at every posted human ask that has a reminder schedule, the rig's (`humanReminders` in the Slack config) or the
// row's own (`remind:` tag), and posts the next reminder when its wait has passed:
// - the waits are counted from the post (then from each reminder), one step of the schedule per reminder, and the
//   schedule's length is the cap: after the last reminder nothing more is posted;
// - a reminder is the short "asked again" message in the ask's own thread. With no open thread to put it in, nothing posts:
//   a reminder never starts a new top-level message;
// - nothing posts while the person's quiet hours are on. The wait has simply passed by the time they end, so the reminder
//   goes out on the first evaluation after;
// - an answered, closed or re-parked row is not reminded: the job and the gateway both check the row as it is now;
// - each posted reminder is a receipt on the row (`human-reminder-posted`), written by the gateway after the real post;
//   the count shown by `rig queue show` and the cap both read those receipts, so a restart loses nothing.
// The job exists only while something asks for it: a rig schedule, or a pending row tagged `remind:`. A daemon with neither
// has no `human-reminder` job at all; `reconcileHumanReminderJob` registers it when one appears (daemon start, a tagged row
// created, `rig slack setup --human-reminders`) and the job retires itself on the first pass that finds neither.

import type { QueueRepository } from "../queue-repository.js";
import { hasLiveHumanGate } from "../queue-repository.js";
import { makeQueuePorts } from "../gateway/slack/queue-access.js";
import { OUTBOUND_OP, toPayload, type OutboundPostPayload } from "../gateway/slack/outbound-driver.js";
import { loadConfig, type SlackConnectorConfig } from "../gateway/slack/config.js";
import { effectiveReminderSchedule, REMIND_TAG_PREFIX, rowReminderSchedule } from "../gateway/slack/human-reminder-schedule.js";
import { ThreadSeatMap } from "../gateway/slack/thread-seat-map.js";
import { quietHoldFor } from "../gateway/human-quiet-windows.js";
import { DAEMON_NOTE_ACTOR } from "../reply-to-choice.js";
import { field } from "../gateway/slack/settled-asks.js";
import { hasToken } from "./quiet-release.js";
import { isHumanSeatSessionRef } from "../session-name.js";
import type { QueueTransition } from "../queue-transition-log.js";
import type { WatchdogJobsRepository } from "../watchdog-jobs-repository.js";
import type { Policy, PolicyJob, PolicyEvaluation } from "./types.js";

export const HUMAN_REMINDER_POLICY = "human-reminder";
export const REMINDER_POSTED_PREFIX = "human-reminder-posted";
export const REMINDER_DECISION_PREFIX = "human-reminder:";
export const HUMAN_REMINDER_TARGET = "human-reminder@kernel";
export const NO_REMINDER_SCHEDULE = "no reminder schedule is set";
const OWNER_POSTED_PREFIX = "slack-owner-notification-posted";

const trusted = (t: QueueTransition): boolean => t.actorSession === DAEMON_NOTE_ACTOR && t.identityProvenance === null;

export function formatReminderPosted(input: { notificationKey: string; ordinal: number; messageTs: string; threadTs: string }): string {
  return `${REMINDER_POSTED_PREFIX} notification_key=${input.notificationKey} ordinal=${input.ordinal} message_ts=${input.messageTs} thread_ts=${input.threadTs}`;
}

export const REMINDER_SKIPPED_PREFIX = "human-reminder-skipped";

/** The gateway's record that a reminder can't post in this setup (a relay connector, a channel map that puts the thread
 *  elsewhere): written once per step, so the job stops dispatching it and `rig queue show` says why. */
export function noteReminderSkipped(queueRepo: QueueRepository, input: { qitemId: string; notificationKey: string; ordinal: number; reason: string }): void {
  const history = queueRepo.transitionLog.listForQitem(input.qitemId);
  if (reminderState(history, input.notificationKey).skipped?.ordinal === input.ordinal) return;
  queueRepo.update({ qitemId: input.qitemId, actorSession: DAEMON_NOTE_ACTOR,
    transitionNote: `${REMINDER_SKIPPED_PREFIX} notification_key=${input.notificationKey} ordinal=${input.ordinal} reason=${input.reason}` });
}

/** How many reminders an episode has had, when the last posted, and the step the gateway refused, from the notes the daemon wrote. */
export function reminderState(history: readonly QueueTransition[], notificationKey: string):
  { sent: number; lastAt: string | null; skipped: { ordinal: number; reason: string } | null } {
  let sent = 0;
  let lastAt: string | null = null;
  let skipped: { ordinal: number; reason: string } | null = null;
  for (const t of history) {
    const note = t.transitionNote ?? "";
    if (!trusted(t)) continue;
    if (hasToken(note, REMINDER_POSTED_PREFIX, notificationKey)) {
      sent++;
      lastAt = t.ts;
    } else if (hasToken(note, REMINDER_SKIPPED_PREFIX, notificationKey)) {
      skipped = { ordinal: Number(field(note, "ordinal")), reason: field(note, "reason") ?? "" };
    }
  }
  return { sent, lastAt, skipped };
}

/** The notification key of the row's latest posted ask: the episode a reminder belongs to. */
function latestPostedKey(history: readonly QueueTransition[]): string | undefined {
  const latest = [...history].reverse().find((t) => (t.transitionNote ?? "").startsWith(OWNER_POSTED_PREFIX + " "));
  return latest ? field(latest.transitionNote ?? "", "notification_key") : undefined;
}

/** The rig's schedule from the Slack config; a value that isn't a list of whole minutes counts as none. */
export function rigReminderSchedule(cfg: SlackConnectorConfig): number[] | undefined {
  const steps = cfg.humanReminders?.backoffMinutes;
  return Array.isArray(steps) && steps.length > 0 && steps.every((n) => Number.isInteger(n) && n >= 1) ? steps : undefined;
}

/** The rig's schedule from this home's config; a config that can't be read counts as none. */
function readRigSchedule(home: string): number[] | undefined {
  try { return rigReminderSchedule(loadConfig(home)); } catch { return undefined; }
}

/** Whether a pending row asks for reminders of its own, so the job has something to look at with no rig setting. */
export function anyRemindTagged(queueRepo: QueueRepository): boolean {
  const rows = queueRepo.db.prepare(
    "SELECT tags FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked') AND tags LIKE ?",
  ).all(`%"${REMIND_TAG_PREFIX}%`) as Array<{ tags: string }>;
  return rows.some((row) => Array.isArray(rowReminderSchedule(JSON.parse(row.tags) as string[])));
}

export interface RunHumanRemindersInput {
  queueRepo: QueueRepository;
  home: string;
  registry: { loadHumanRegistry: (home: string) => { ok: boolean; entities?: Array<{ entityId: string; connectorBindings?: readonly unknown[] }> } };
  dispatch: (op: string, entityBindingRef: string, payload: unknown, opts?: { decisionId?: string }) => { ok: boolean; error?: string };
  now?: Date;
}

export interface HumanReminderResult {
  dispatched: number;
  idleReason?: string;
}

export async function runHumanReminders(input: RunHumanRemindersInput): Promise<HumanReminderResult> {
  const { queueRepo } = input;
  const now = input.now ?? new Date();
  let cfg: SlackConnectorConfig;
  try {
    cfg = loadConfig(input.home);
  } catch (error) {
    return { dispatched: 0, idleReason: `the Slack config can't be read: ${(error as Error).message}` };
  }
  const rig = rigReminderSchedule(cfg);
  if (!rig && !anyRemindTagged(queueRepo)) return { dispatched: 0, idleReason: NO_REMINDER_SCHEDULE };
  const reg = input.registry.loadHumanRegistry(input.home);
  if (!reg.ok) return { dispatched: 0, idleReason: "the human registry can't be read" };
  const ports = makeQueuePorts(queueRepo, { loadHumanRegistry: () => reg } as never);
  const episodes = await ports.listOpenAsks({ minimumLevel: cfg.minimumLevelThatPosts });
  const threads = new ThreadSeatMap(queueRepo.db);
  let dispatched = 0;
  for (const { item, posted } of episodes) {
    const destination = item.destinationSession;
    if (!posted || item.sharedChannel || !destination || !isHumanSeatSessionRef(destination)) continue;
    const row = queueRepo.getById(item.qitemId, { waiting: false });
    if (!row || !hasLiveHumanGate(row) || queueRepo.getHumanAnswer(row.qitemId, destination)) continue;
    const schedule = effectiveReminderSchedule(row.tags, rig);
    if (!schedule) continue;
    const key = item.notificationKey ?? item.qitemId;
    const history = queueRepo.transitionLog.listForQitem(row.qitemId);
    const receipt = history.find((t) => hasToken(t.transitionNote ?? "", OWNER_POSTED_PREFIX, key));
    if (!receipt) continue;
    const { sent, lastAt, skipped } = reminderState(history, key);
    if (sent >= schedule.length || skipped?.ordinal === sent + 1) continue;
    if (now.getTime() < Date.parse(lastAt ?? receipt.ts) + schedule[sent]! * 60_000) continue;
    const root = threads.resolveByConversation(row.qitemId);
    if (!root || root.state !== "open") continue;
    try {
      if (quietHoldFor(queueRepo.db, destination.split("@")[0] ?? "", now)) continue;
    } catch {
      continue;
    }
    const ordinal = sent + 1;
    const res = input.dispatch(OUTBOUND_OP, destination,
      { ...toPayload(item), reminder: { askedAt: now.toISOString() }, humanReminder: { ordinal } },
      { decisionId: `${REMINDER_DECISION_PREFIX}${key}:${ordinal}` });
    if (res.ok) dispatched++;
  }
  return { dispatched };
}

/** The gateway's half: whether a dispatched reminder may still post, from the row as it is now. A reminder that waited in the
 *  buffer past an answer, a close, a newer ask, a newer reminder or the start of quiet hours posts nothing; the job asks again when it
 *  is due. */
export function reminderMayPost(queueRepo: QueueRepository, p: OutboundPostPayload, now: Date = new Date()): boolean {
  const ordinal = p.humanReminder?.ordinal;
  const destination = p.destinationSession;
  if (!ordinal || !destination || !p.qitemId) return false;
  const row = queueRepo.getById(p.qitemId, { waiting: false });
  if (!row || !hasLiveHumanGate(row) || queueRepo.getHumanAnswer(row.qitemId, destination)) return false;
  const key = p.notificationKey ?? p.qitemId;
  const history = queueRepo.transitionLog.listForQitem(row.qitemId);
  if (key !== latestPostedKey(history) || reminderState(history, key).sent !== ordinal - 1) return false;
  try {
    return !quietHoldFor(queueRepo.db, destination.split("@")[0] ?? "", now);
  } catch {
    return false;
  }
}

/** What `rig queue show` reports for a human row: reminders sent and the cap, when the row has any or has a schedule, and
 *  why the next one can't go out when the gateway refused it. */
export function reminderSummary(queueRepo: QueueRepository, home: string, row: { qitemId: string; tags: readonly string[] | null }):
  { sent: number; cap: number | null; lastAt: string | null; skipped?: string } | null {
  const history = queueRepo.transitionLog.listForQitem(row.qitemId);
  const key = latestPostedKey(history);
  if (!key) return null;
  const { sent, lastAt, skipped } = reminderState(history, key);
  const schedule = effectiveReminderSchedule(row.tags, readRigSchedule(home));
  if (sent === 0 && !schedule) return null;
  return { sent, cap: schedule ? schedule.length : null, lastAt, ...(skipped?.ordinal === sent + 1 ? { skipped: skipped.reason } : {}) };
}

/** Watchdog-engine policy wrapper: the scheduler's cadence drives evaluation; each row's own wait owns the timing. */
export function makeHumanReminderPolicy(deps: Omit<RunHumanRemindersInput, "now">): Policy {
  return {
    name: HUMAN_REMINDER_POLICY,
    async evaluate(_job: PolicyJob): Promise<PolicyEvaluation> {
      const r = await runHumanReminders(deps);
      if (r.idleReason === NO_REMINDER_SCHEDULE) return { action: "terminal", reason: "no reminder schedule is set and no pending row asks for one" };
      return { action: "skip", reason: r.dispatched > 0 ? `${r.dispatched} reminder(s) dispatched` : r.idleReason ?? "no reminder is due" };
    },
  } as Policy;
}

/** Whether anything asks for reminders now: the rig's schedule, or a pending row tagged `remind:`. */
export function reminderJobWanted(queueRepo: QueueRepository, home: string): boolean {
  return readRigSchedule(home) !== undefined || anyRemindTagged(queueRepo);
}

/** Registers the `human-reminder` job when something asks for reminders, and retires it when nothing does. A job an operator
 *  stopped stays stopped. */
export function reconcileHumanReminderJob(jobsRepo: WatchdogJobsRepository, queueRepo: QueueRepository, home: string,
  warn: (message: string) => void = () => undefined): void {
  const live = jobsRepo.listAll().filter((j) => j.policy === HUMAN_REMINDER_POLICY && j.state === "active");
  if (reminderJobWanted(queueRepo, home)) {
    jobsRepo.ensureAutoRegistrationAtStartup({
      policy: HUMAN_REMINDER_POLICY,
      targetSession: HUMAN_REMINDER_TARGET,
      registeredBySession: "daemon@kernel",
      intervalSeconds: 60,
      activeWakeIntervalSeconds: null,
      scanIntervalSeconds: null,
      specYaml: `policy: ${HUMAN_REMINDER_POLICY}\ntarget:\n  session: ${HUMAN_REMINDER_TARGET}\n`,
    }, warn);
    return;
  }
  for (const job of live) jobsRepo.markTerminal(job.jobId, "no reminder schedule is set and no pending row asks for one");
}
