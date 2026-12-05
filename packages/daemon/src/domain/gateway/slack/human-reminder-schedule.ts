// A reminder schedule for a pending human row: the waits between the post and each reminder, then nothing more. Written as
// a comma list of durations ("1h,3h,8h"); the row tag `remind:<list>` overrides the rig's setting for that row, and
// `remind:off` turns reminders off for it.

export const REMIND_TAG_PREFIX = "remind:";
export const MAX_REMINDERS = 10;
const UNIT_MINUTES = { m: 1, h: 60 } as const;

/** Minutes between each step, or null when the text is not a schedule ("1h,3h,8h", "30m,2h"; 1 to 10 steps of at least a minute). */
export function parseReminderSchedule(text: string): number[] | null {
  const parts = text.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.length > MAX_REMINDERS) return null;
  const minutes: number[] = [];
  for (const part of parts) {
    const m = /^([1-9]\d{0,3})([mh])$/.exec(part);
    if (!m) return null;
    minutes.push(Number(m[1]) * UNIT_MINUTES[m[2] as "m" | "h"]);
  }
  return minutes;
}

export function formatReminderSchedule(minutes: readonly number[]): string {
  return minutes.map((n) => (n % 60 === 0 ? `${n / 60}h` : `${n}m`)).join(",");
}

/** The schedule a row asks for: `null` = off, `undefined` = it says nothing (or says something unreadable), so the rig's applies. */
export function rowReminderSchedule(tags: readonly string[] | null | undefined): number[] | null | undefined {
  const tag = tags?.find((t) => t.startsWith(REMIND_TAG_PREFIX));
  if (tag === undefined) return undefined;
  const value = tag.slice(REMIND_TAG_PREFIX.length);
  if (value === "off") return null;
  return parseReminderSchedule(value) ?? undefined;
}

/** What applies to a row: its own tag, else the rig's setting, else nothing (no reminders). */
export function effectiveReminderSchedule(tags: readonly string[] | null | undefined, rig: readonly number[] | undefined): number[] | null {
  const row = rowReminderSchedule(tags);
  if (row !== undefined) return row;
  return rig && rig.length > 0 ? [...rig] : null;
}
