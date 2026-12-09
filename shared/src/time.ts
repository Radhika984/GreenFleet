/** Org-local time (Asia/Kolkata, UTC+5:30, no daylight saving). */
export const IST_OFFSET_MS = 5.5 * 3_600_000;

/** Local (IST) calendar date key of an instant, e.g. "2026-12-09". */
export function localDay(at: Date | number): string {
  return new Date(+at + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC instant of local midnight for a date key. */
export function localMidnight(day: string): Date {
  return new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS);
}

/** Local hour of day as a fraction (e.g. 9.5 = 09:30). */
export function localHourOf(at: Date | number): number {
  const d = new Date(+at + IST_OFFSET_MS);
  return d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
}
