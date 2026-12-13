import { ServiceUnavailableException } from '@nestjs/common';

/**
 * Which Yellow Card we talk to (docs.yellowcard.engineering/docs/environments-api). The host follows from the
 * environment; it is never a setting of its own, so keys cannot be sent to another server by a typing mistake.
 */
export const YELLOW_CARD_ORIGINS = {
  sandbox: 'https://sandbox.api.yellowcard.io',
  production: 'https://api.yellowcard.io',
} as const;

export type YellowCardEnvironment = keyof typeof YELLOW_CARD_ORIGINS;

export function isYellowCardEnvironment(
  value: string,
): value is YellowCardEnvironment {
  return Object.hasOwn(YELLOW_CARD_ORIGINS, value);
}

export interface YellowCardConnection {
  readonly environment: YellowCardEnvironment;
  readonly origin: string;
  readonly apiKey: string;
  readonly secretKey: string;
}

export type ConnectionProblem =
  | 'keys-environment-not-set'
  | 'keys-environment-unknown'
  | 'server-environment-not-set'
  | 'server-environment-unknown'
  | 'environments-differ'
  | 'sandbox-in-production'
  | 'keys-not-set';

/**
 * The connection to use, or why there is none. Two separate statements must agree:
 * - `keysEnvironment`: which environment the stored keys are for (platform_settings, saved together with the keys).
 * - `serverEnvironment`: which one this process may call (YELLOWCARD_ENVIRONMENT).
 *
 * Yellow Card deactivates a production key used from an address that is not whitelisted (docs/go-live-api). The database
 * row travels (a copy, a laptop pointed at it); the process setting does not. So `production` on the server is the
 * deliberate statement "this machine's address is whitelisted", and without it production keys are never used. It also
 * stops a live server from trading on sandbox keys. Nothing is assumed when a value is missing. Pure, O(1).
 *
 * `production` (NODE_ENV): such a server never uses the sandbox, even when both settings say so (design 9.5). The rates it
 * syncs are shown to customers, and sandbox rates are invented.
 */
export function resolveYellowCardConnection(input: {
  keysEnvironment: string;
  serverEnvironment: string;
  apiKey: string;
  secretKey: string;
  production?: boolean;
}):
  | { ok: true; connection: YellowCardConnection }
  | { ok: false; problem: ConnectionProblem } {
  const { keysEnvironment, serverEnvironment, apiKey, secretKey } = input;
  const no = (problem: ConnectionProblem) => ({ ok: false, problem }) as const;

  if (!keysEnvironment) return no('keys-environment-not-set');
  if (!isYellowCardEnvironment(keysEnvironment)) {
    return no('keys-environment-unknown');
  }
  if (!serverEnvironment) return no('server-environment-not-set');
  if (!isYellowCardEnvironment(serverEnvironment)) {
    return no('server-environment-unknown');
  }
  if (keysEnvironment !== serverEnvironment) return no('environments-differ');
  if (input.production && keysEnvironment === 'sandbox') {
    return no('sandbox-in-production');
  }
  if (!apiKey || !secretKey) return no('keys-not-set');
  return {
    ok: true,
    connection: {
      environment: keysEnvironment,
      origin: YELLOW_CARD_ORIGINS[keysEnvironment],
      apiKey,
      secretKey,
    },
  };
}

/** Why Yellow Card cannot be called. `runtime-too-old`: this Node cannot read its amounts exactly. */
export type YellowCardProblem = ConnectionProblem | 'runtime-too-old';

/** Yellow Card cannot be called as this server is set up. Always thrown before anything is sent. 503. */
export class YellowCardUnavailableException extends ServiceUnavailableException {
  constructor(readonly problem: YellowCardProblem) {
    super('This service is not available right now. Please try again later.');
  }
}
