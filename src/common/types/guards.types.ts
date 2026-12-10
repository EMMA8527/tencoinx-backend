import type { Request } from 'express';
import { UserSession, User, UserDevice, UserProfile } from '@prisma/client';
import { PlatformStatus } from 'src/services/platform-settings/platform-settings.service';

/** An Express request after AuthGuard (and the platform settings guard) have run. */
export interface AuthRequest extends Request {
  user: User & { profile?: UserProfile | null };
  session: UserSession & { device: UserDevice | null };
  sessionId: string;
  platformSettings: PlatformStatus;
}
