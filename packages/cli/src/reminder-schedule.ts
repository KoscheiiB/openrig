/** Minutes between each step of a reminder schedule such as "1h,3h,8h" (1 to 10 steps of 1m to 9999h), or null when the
 *  text is not one. The daemon reads the same format (human-reminder-schedule.ts). */
export function parseReminderMinutes(text: string): number[] | null {
  const parts = text.split(",").map((part) => part.trim());
  if (parts.length > 10) return null;
  const minutes: number[] = [];
  for (const part of parts) {
    const m = /^([1-9]\d{0,3})([mh])$/.exec(part);
    if (!m) return null;
    minutes.push(Number(m[1]) * (m[2] === "h" ? 60 : 1));
  }
  return minutes;
}
