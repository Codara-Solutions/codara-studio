/** "17:40" today, "tomorrow 09:00", "Wed 17:00" later. */
export function formatClock(ms: number, nowMs: number): string {
  const date = new Date(ms);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const day = new Date(nowMs);
  if (date.toDateString() === day.toDateString()) return time;
  day.setDate(day.getDate() + 1);
  if (date.toDateString() === day.toDateString()) return `tomorrow ${time}`;
  return `${date.toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
}
