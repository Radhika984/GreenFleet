/** Display formats shared by the dispatcher screens. Times are shown in the org time zone (data-api §6). */

const clockFormats = new Map<string, Intl.DateTimeFormat>();

/** "14:31:54" in the org time zone. */
export function clockText(at: Date | string | number, timeZone: string): string {
  let f = clockFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    clockFormats.set(timeZone, f);
  }
  return f.format(new Date(at));
}

/** "2 min ago", "1 h ago" (Command queue cards). */
export function minAgo(at: Date | string | number, now = Date.now()): string {
  const min = Math.max(0, Math.floor((now - new Date(at).getTime()) / 60_000));
  if (min < 60) return `${Math.max(1, min)} min ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

/** "11 min", "1 h 5 min" (durations such as idle time). */
export function minutes(min: number): string {
  const m = Math.max(0, Math.floor(min));
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 60)} h`;
}

/** 1520 → "1,520". */
export const int = (n: number): string => Math.round(n).toLocaleString('en-US');

/** km with one decimal under 10 km ("1.6 km"), whole above ("12 km"). */
export const km = (n: number): string => `${n < 10 ? (Math.round(n * 10) / 10).toFixed(1) : Math.round(n)} km`;

/** "1 bay" / "2 bays". */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
