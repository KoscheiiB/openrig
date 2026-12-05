import { InvalidArgumentError } from "commander";
import { MAX_REMINDERS, parseReminderSchedule } from "@openrig/daemon/human-reminder-schedule";

/** Commander parser for `--remind` and `--human-reminders`: `off`, or a schedule such as 1h,3h,8h. */
export function reminderScheduleArg(value: string): string {
  if (value !== "off" && parseReminderSchedule(value) === null) {
    throw new InvalidArgumentError(`must be off, or up to ${MAX_REMINDERS} waits such as 30m or 2h separated by commas; got '${value}'`);
  }
  return value;
}
