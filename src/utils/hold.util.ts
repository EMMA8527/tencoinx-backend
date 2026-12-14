const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

/** Milliseconds left of a hold of `hours` that began at `startedAt`; 0 when it never began or is over. Pure, O(1). */
export function holdRemainingMs(
  startedAt: Date | null,
  hours: number,
  now: Date,
): number {
  if (!startedAt) return 0;
  return Math.max(0, startedAt.getTime() + hours * HOUR_MS - now.getTime());
}

/** Time left as the customer reads it, rounded up: "5 hours", then from one hour down "60 mins", then "45 secs". Pure. */
export function formatTimeLeft(remainingMs: number): string {
  const hours = Math.ceil(remainingMs / HOUR_MS);
  if (hours > 1) return `${hours} hours`;
  const minutes = Math.ceil(remainingMs / MINUTE_MS);
  if (minutes > 1) return `${minutes} mins`;
  return `${Math.ceil(remainingMs / SECOND_MS)} secs`;
}
