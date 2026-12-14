import {
  createParamDecorator,
  type ExecutionContext,
  SetMetadata,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AdminClient } from '../../../common/admin/admin-client';
import type { Permission } from './permissions';

/** Who may call a handler. Every admin handler says exactly one; the app does not start otherwise (admin-routes.service.ts). */
export type AdminAccess =
  /** Before a session exists: signing in, invitation and reset links. */
  | { readonly kind: 'public' }
  /** Any signed-in admin, about themselves only. */
  | { readonly kind: 'self' }
  /** Any one of `permissions` opens it. A route with several says in its service which of them the call itself needs. */
  | {
      readonly kind: 'permission';
      readonly permissions: readonly [Permission, ...Permission[]];
    };

export const ADMIN_ACCESS = 'tencoinx:admin-access';
export const ADMIN_STEP_UP = 'tencoinx:admin-step-up';
/** The first part of every admin path under /api. */
export const ADMIN_ROUTE_PREFIX = 'admin';

/** The signed-in admin, as read from the database for this request. */
export type AdminActor = {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly role: { readonly id: string; readonly name: string };
  readonly permissions: readonly string[];
  readonly lastLoginAt: Date | null;
  readonly sessionId: string;
  readonly steppedUpAt: Date | null;
};

/** Who is asking, for the audit log: `actor` is null on the routes before a session. */
export type AdminRequestContext = {
  readonly actor: AdminActor | null;
  readonly client: AdminClient;
};

export interface AdminRequest extends Request {
  adminContext?: AdminRequestContext;
}

const access = (value: AdminAccess) => SetMetadata(ADMIN_ACCESS, value);
export const PublicAdminRoute = () => access({ kind: 'public' });
export const AnyAdmin = () => access({ kind: 'self' });
export const RequirePermission = (permission: Permission) =>
  access({ kind: 'permission', permissions: [permission] });
/** For a route over several kinds of record. Its service must check the permission of the kind it is asked about. */
export const RequireAnyPermission = (
  ...permissions: readonly [Permission, ...Permission[]]
) => access({ kind: 'permission', permissions });

/** The call needs an authenticator code given in the last five minutes. */
export const RequireStepUp = () => SetMetadata(ADMIN_STEP_UP, true);
/**
 * A write that the design says needs no fresh code: daily work on tickets and cases (docs-admin-design.md, section 8), and a
 * look that writes only its own audit entry (section 9). Never for money, accounts, staff or settings. The app does not start with a write that says neither.
 */
export const WithoutStepUp = () => SetMetadata(ADMIN_STEP_UP, false);

function contextOf(execution: ExecutionContext): AdminRequestContext {
  const context = execution
    .switchToHttp()
    .getRequest<AdminRequest>().adminContext;
  if (!context) throw new Error('an admin handler ran without AdminGuard');
  return context;
}

/** The signed-in admin and where the call came from. Only on routes that need a session. */
export type SignedInContext = AdminRequestContext & {
  readonly actor: AdminActor;
};
export const CurrentAdmin = createParamDecorator(
  (_: unknown, execution: ExecutionContext): SignedInContext => {
    const { actor, client } = contextOf(execution);
    if (!actor) throw new Error('CurrentAdmin on a route without a session');
    return { actor, client };
  },
);

export const Caller = createParamDecorator(
  (_: unknown, execution: ExecutionContext): AdminClient =>
    contextOf(execution).client,
);
