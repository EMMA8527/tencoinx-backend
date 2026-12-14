import { SetMetadata } from '@nestjs/common';

const ALLOW_SUPPORT_SESSION = 'allow_support_session';

/**
 * D-039: opens one route to a support-only session, the only kind a frozen account can have. On the handler, never on a
 * controller, so a route added later is closed until somebody opens it. AuthGuard refuses such a session everywhere else.
 * scripts/e2e/support-session-checks.js lists every customer route and fails when the set of open ones changes.
 */
export const AllowSupportSession = () =>
  SetMetadata(ALLOW_SUPPORT_SESSION, true);

/** O(1). */
export const allowsSupportSession = (handler: object): boolean =>
  Reflect.getMetadata(ALLOW_SUPPORT_SESSION, handler) === true;
