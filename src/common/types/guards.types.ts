import type { Request } from 'express';
import { UserSession, User, UserDevice, UserProfile } from '@prisma/client';
import { PlatformStatus } from 'src/services/platform-settings/platform-settings.service';

/** An Express request after AuthGuard (and the platform settings guard) have run. */
export interface AuthRequest extends Request {
  user: User & { profile?: UserProfile | null };
  session: UserSession & { device: UserDevice | null };
  sessionId: string;
  platformSettings: PlatformStatus;
  /**
   * B66/B69: set by WithdrawalRateLimitInterceptor when it let a withdrawal through without claiming the 2-minute slot
   * because its idempotency key named a withdrawal already recorded. The handler may then only replay that withdrawal;
   * if it is gone (refused, key released, in between) the handler must refuse, never make a new one unclaimed.
   */
  withdrawalReplayOnly?: true;
}
