import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  type AdminClient,
  adminClientOf,
} from '../../../common/admin/admin-client';
import { AdminAudit } from '../audit/admin-audit.service';
import { AdminSessions } from '../auth/admin-sessions.service';
import { STEP_UP_MS } from '../auth/admin-auth.constants';
import {
  forbidden,
  sessionEnded,
  stepUpRequired,
} from '../shared/admin-errors';
import {
  ADMIN_ACCESS,
  ADMIN_STEP_UP,
  type AdminAccess,
  type AdminActor,
  type AdminRequest,
} from './admin-access';
import { ADMIN_ALLOWLIST, type AddressAllowlist } from './address-allowlist';
import { holds, permissionLabel } from './permissions';

/**
 * Every admin route (docs-admin-design.md, section 2, rules 1, 3, 5, 7). In order: the gate let the request in, its address
 * is allowed, the handler says who may call it (no answer: refused), the session stands, the role allows it, the
 * authenticator code is fresh. The session, the admin and the role are read from the database each time, so a change to any
 * of them counts from the next request. A customer's token is looked for among admin sessions only, and is not there.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: AdminSessions,
    private readonly audit: AdminAudit,
    @Inject(ADMIN_ALLOWLIST) private readonly allowlist: AddressAllowlist,
  ) {}

  async canActivate(execution: ExecutionContext): Promise<boolean> {
    const request = execution.switchToHttp().getRequest<AdminRequest>();
    const client = adminClientOf(request);
    // The gate is mounted in configureApp. An app started without it has no admin API, rather than an open one.
    if (!client) throw new NotFoundException();
    const route = `${execution.getClass().name}.${execution.getHandler().name}`;

    if (!this.allowlist.allows(client.ipAddress)) {
      await this.refused(null, client, route, 'address not allowed');
      throw forbidden('The admin cannot be used from this address.');
    }

    const access = this.reflector.get<AdminAccess | undefined>(
      ADMIN_ACCESS,
      execution.getHandler(),
    );
    if (access?.kind === 'public') {
      request.adminContext = { actor: null, client };
      return true;
    }

    const actor = await this.sessions.read(request.headers.authorization);
    if (!actor) throw sessionEnded();

    if (
      !access ||
      (access.kind === 'permission' &&
        !access.permissions.some((one) => holds(actor.permissions, one)))
    ) {
      await this.refused(
        actor,
        client,
        route,
        access
          ? `needs the permission ${access.permissions.map((one) => `"${permissionLabel(one)}"`).join(' or ')}`
          : 'no declared permission',
      );
      throw forbidden();
    }

    const needsStepUp =
      this.reflector.get<true | undefined>(
        ADMIN_STEP_UP,
        execution.getHandler(),
      ) === true;
    if (needsStepUp && !isSteppedUp(actor, new Date())) {
      // Not logged as a refusal: the UI learns this way that it must ask for a code.
      throw stepUpRequired();
    }

    request.adminContext = { actor, client };
    return true;
  }

  private refused(
    actor: AdminActor | null,
    client: AdminClient,
    route: string,
    why: string,
  ): Promise<void> {
    return this.audit.recordRefusal(
      { actor, client },
      {
        action: 'access.denied',
        resource: 'route',
        resourceId: route,
        description: `Refused: ${why}`,
        result: 'denied',
      },
    );
  }
}

export function isSteppedUp(
  { steppedUpAt }: Pick<AdminActor, 'steppedUpAt'>,
  now: Date,
): boolean {
  return (
    steppedUpAt !== null && now.getTime() - steppedUpAt.getTime() < STEP_UP_MS
  );
}
