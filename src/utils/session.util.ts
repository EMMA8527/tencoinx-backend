export const SIGNIN_SESSION_TTL_HOURS =
  Number(process.env.SIGNIN_SESSION_TTL_HOURS) ||
  6;
export const SIGNIN_SESSION_IDLE_HOURS =
  Number(process.env.SIGNIN_SESSION_IDLE_HOURS) ||
  2;

/**
 * Calculates the expiry date for the sign-in session
 * @param from Date to calculate from (defaults to current date)
 * @returns Expiry date
 */
export function signInSessionExpiry(from = new Date()): Date {
  const expiresAt = new Date(from);
  expiresAt.setHours(expiresAt.getHours() + SIGNIN_SESSION_TTL_HOURS);
  return expiresAt;
}

/**
 * Checks if the sign-in session is idle
 * @param lastActiveAt Last active date
 * @param createdAt Creation date
 * @returns True if the session is idle, false otherwise
 */
export function isSignInSessionIdle(
  lastActiveAt: Date | null | undefined,
  createdAt: Date | null | undefined,
): boolean {
  const reference = lastActiveAt ?? createdAt;
  if (!reference) {
    return true;
  }

  const idleMs = SIGNIN_SESSION_IDLE_HOURS * 60 * 60 * 1000;
  return Date.now() - reference.getTime() > idleMs;
}

/**
 * Checks if the session is eligible for extended expiry
 * @param lastActiveAt Last active date
 * @returns True if the session is eligible for extended expiry, false otherwise
 */
export function isEligibleForExtendedExpiry(
  lastActiveAt: Date | null | undefined,
): boolean {
  const reference = lastActiveAt;
  if (!reference) {
    return false;
  }

  const idleMs = 30 * 60 * 1000; // 30 minutes
  return Date.now() - reference.getTime() > idleMs;
}

