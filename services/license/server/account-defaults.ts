export const DEFAULT_ACCOUNT_DAILY_MINUTES = 60;

// Three calendar months in Beijing time, clamped to the destination month's end.
export function defaultAccountExpiry(now: number): number {
  const date = new Date(now + 8 * 3600_000);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 3);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.getTime() - 8 * 3600_000;
}
