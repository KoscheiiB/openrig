// The reminder schedule grammar, for `rig queue create --remind` and `rig slack setup --human-reminders`: one parser, the daemon's.
export { MAX_REMINDERS, parseReminderSchedule } from "./domain/gateway/slack/human-reminder-schedule.js";
