const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

/** Two ways a session ends by itself (docs-admin-design.md, section 2, rule 3). */
export const SESSION_IDLE_MS = 30 * MINUTE_MS;
export const SESSION_MAX_MS = 12 * HOUR_MS;
/** Activity is written at most this often, so a session can end up to this much before its 30 idle minutes. */
export const SESSION_TOUCH_MS = MINUTE_MS;

/** How long one authenticator code covers sensitive actions (rule 7). */
export const STEP_UP_MS = 5 * MINUTE_MS;
/** This many wrong step-up codes in a row end the session: whoever holds it is not its owner. */
export const MAX_STEP_UP_FAILURES = 5;

export const CHALLENGE_MS = 5 * MINUTE_MS;
export const MAX_CHALLENGE_ATTEMPTS = 5;

export const INVITATION_MS = 72 * HOUR_MS;
export const PASSWORD_RESET_MS = 30 * MINUTE_MS;

/** An address an admin finished signing in from in this time is known for that admin (admin-auth.service.ts). */
export const KNOWN_ADDRESS_MS = 90 * 24 * HOUR_MS;

export type AttemptLimit = {
  readonly name: string;
  readonly attempts: number;
  readonly windowMs: number;
};

/**
 * Attempts allowed per window, counted before the work is done. The `account` ones count every address together, so guesses
 * spread over many addresses run out too; an address the admin is known at is let past them, so a stranger who uses them up
 * cannot keep the real admin out (a lockout that anybody could hold for ever).
 */
export const LIMITS = {
  loginAddress: {
    name: 'login-address',
    attempts: 30,
    windowMs: 15 * MINUTE_MS,
  },
  loginPair: { name: 'login-pair', attempts: 5, windowMs: 15 * MINUTE_MS },
  loginAccount: { name: 'login-account', attempts: 50, windowMs: HOUR_MS },
  codeAddress: { name: 'code-address', attempts: 30, windowMs: 15 * MINUTE_MS },
  codePair: { name: 'code-pair', attempts: 10, windowMs: HOUR_MS },
  // A 6-digit code is right by chance 3 times in a million, so one day of this is 1 in 16,000.
  codeAccount: { name: 'code-account', attempts: 20, windowMs: 24 * HOUR_MS },
  linkAddress: { name: 'link-address', attempts: 20, windowMs: 15 * MINUTE_MS },
  forgotAddress: {
    name: 'forgot-address',
    attempts: 10,
    windowMs: 15 * MINUTE_MS,
  },
  forgotAccount: { name: 'forgot-account', attempts: 5, windowMs: HOUR_MS },
  currentPassword: {
    name: 'current-password',
    attempts: 5,
    windowMs: 15 * MINUTE_MS,
  },
  invitationsSent: {
    name: 'invitations-sent',
    attempts: 20,
    windowMs: HOUR_MS,
  },
  // D-040. Per admin, and counted whatever the answer: each one asks Dojah.
  namesOnIds: { name: 'names-on-ids', attempts: 60, windowMs: HOUR_MS },
} as const satisfies Record<string, AttemptLimit>;
