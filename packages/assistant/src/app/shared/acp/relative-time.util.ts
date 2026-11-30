const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Date-ish value accepted by {@link formatRelativeTime}. */
export type TimeInput = string | number | Date | null | undefined;

/**
 * Formats a timestamp as a locale-aware relative label and falls back to a
 * short absolute date for anything older than a month. Returns an empty string
 * for missing/invalid input.
 */
export function formatRelativeTime(
  value: TimeInput,
  locale = 'en-US',
  justNow = 'just now',
): string {
  if (value === null || value === undefined || value === '') return '';

  const time = value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : Date.parse(value);
  if (!Number.isFinite(time)) return '';

  const diffMs = Date.now() - time;
  if (diffMs < MINUTE_MS) return justNow;

  const isEnglish = locale.toLowerCase().startsWith('en');
  const relativeTime = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' });
  const diffMin = Math.floor(diffMs / MINUTE_MS);
  if (diffMin < 60) return isEnglish ? `${diffMin}m` : relativeTime.format(-diffMin, 'minute');

  const diffHr = Math.floor(diffMs / HOUR_MS);
  if (diffHr < 24) return isEnglish ? `${diffHr}h` : relativeTime.format(-diffHr, 'hour');

  const diffDay = Math.floor(diffMs / DAY_MS);
  if (diffDay < 30) return isEnglish ? `${diffDay}d` : relativeTime.format(-diffDay, 'day');

  const date = new Date(time);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(locale, sameYear
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Converts an ISO string / epoch millis / Date to epoch millis (`0` when unknown). */
export function toTimestamp(value: TimeInput): number {
  if (value === null || value === undefined || value === '') return 0;
  const time = value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}
