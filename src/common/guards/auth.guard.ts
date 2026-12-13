import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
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

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly platformSettingsService: PlatformSettingsService,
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

    const session = await this.prisma.userSession.findFirst({
      where: {
        sessionTokenHash: hashSessionToken(token),
        status: SessionStatus.ACTIVE,
        expiresAt: { gt: new Date() },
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

    if (isSignInSessionIdle(session.lastActiveAt, session.createdAt)) {
      await this.prisma.userSession.update({
        where: { id: session.id },
        data: { status: SessionStatus.EXPIRED },
      });
      throw new UnauthorizedException();
    }

    /* Update last active at and extends expiry date once every 30 minutes */
    if (isEligibleForExtendedExpiry(session.lastActiveAt)) {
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
