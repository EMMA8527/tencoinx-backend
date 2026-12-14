import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SessionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PlatformSettingsService } from '../../services/platform-settings/platform-settings.service';
import { API_MESSAGES } from '../constants/api-messages';
import { hashSessionToken } from '../../utils/crypto.util';
import {
  isEligibleForExtendedExpiry,
  isSignInSessionIdle,
  signInSessionExpiry,
} from '../../utils/session.util';
import { AuthRequest } from '../types/guards.types';

const ALLOW_EXPIRED_SESSION = 'allow_expired_session';

/**
 * For sign-out alone: the route also takes a session that ran out of time, never a revoked one. A phone whose session
 * expired still receives pushes, so its customer must be able to end that. Such a request extends nothing.
 */
export const AllowExpiredSession = () =>
  SetMetadata(ALLOW_EXPIRED_SESSION, true);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly platformSettingsService: PlatformSettingsService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const token = this.extractToken(request.headers['authorization']);

    if (!token) {
      throw new UnauthorizedException();
    }

    const platformSettings = await this.platformSettingsService.getStatus();
    if (platformSettings.maintenanceMode) {
      throw new ServiceUnavailableException(
        platformSettings.maintenanceMessage ||
          API_MESSAGES.PLATFORM_MAINTENANCE,
      );
    }
    request.platformSettings = platformSettings;

    const allowExpired =
      this.reflector.get<true | undefined>(
        ALLOW_EXPIRED_SESSION,
        context.getHandler(),
      ) === true;
    const session = await this.prisma.userSession.findFirst({
      where: {
        sessionTokenHash: hashSessionToken(token),
        ...(allowExpired
          ? { status: { not: SessionStatus.REVOKED } }
          : { status: SessionStatus.ACTIVE, expiresAt: { gt: new Date() } }),
      },
      include: {
        user: {
          include: {
            profile: true,
          },
        },
        device: true,
      },
    });

    // B218: deletion revokes the sessions, but a deleted account is refused here too, whatever its sessions say.
    if (
      !session ||
      session.user.deletedAt !== null ||
      session.user.accountStatus !== 'ACTIVE'
    ) {
      throw new UnauthorizedException();
    }

    if (
      !allowExpired &&
      isSignInSessionIdle(session.lastActiveAt, session.createdAt)
    ) {
      await this.prisma.userSession.update({
        where: { id: session.id },
        data: { status: SessionStatus.EXPIRED },
      });
      throw new UnauthorizedException();
    }

    /* Update last active at and extends expiry date once every 30 minutes */
    if (!allowExpired && isEligibleForExtendedExpiry(session.lastActiveAt)) {
      const now = new Date();
      await this.prisma.userSession.update({
        where: { id: session.id },
        data: {
          lastActiveAt: now,
          expiresAt: signInSessionExpiry(now),
        },
      });
    }

    request.user = session.user;
    request.sessionId = session.id;
    request.session = session;

    return true;
  }

  private extractToken(header?: string): string | null {
    if (!header?.startsWith('Bearer ')) {
      return null;
    }

    const token = header.slice(7).trim();
    return token.length > 0 ? token : null;
  }
}
