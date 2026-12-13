import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SessionStatus } from '@prisma/client';
import { cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { firebaseCredentials } from '../../config/env.config';
import { PrismaService } from '../../prisma/prisma.service';
import { lockPushTokenRows } from '../../utils/row-locks.util';

/** Our own named app, so a library that initialises the default Firebase app cannot clash with it. */
const FIREBASE_APP_NAME = 'tencoinx-push';

/** A customer rarely has more than a few signed-in devices; the cap bounds one job's work. */
const MAX_DEVICES_PER_USER = 20;

/** FCM codes meaning the token will never work again: the device row's token is cleared. */
const DEAD_TOKEN_CODES: ReadonlySet<string> = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

export type PushMessage = {
  title: string;
  body: string;
  /** Small, non-personal routing data for the app (event kind, our reference). */
  data: Record<string, string>;
};

export type PushResult = {
  /** No credentials, so nothing was attempted. */
  disabled: boolean;
  targeted: number;
  sent: number;
  /** Tokens FCM reported as dead, now cleared. */
  cleared: number;
  /** Other failures (FCM down, quota): worth a retry. */
  failed: number;
};

/** Never the error itself: it can carry the request, with the token. */
function fcmErrorCode(error: unknown): string {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return error instanceof Error ? error.name : 'unknown error';
}

/**
 * Firebase Cloud Messaging (D-005). Credentials come from FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and
 * FIREBASE_PRIVATE_KEY; without them push is off, with one warning at startup, and in-app notifications still work.
 */
@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);
  /** The send seam; the e2e check replaces it with a stub. */
  messaging: Pick<Messaging, 'send'> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    const credentials = firebaseCredentials();
    if (!credentials) {
      this.logger.warn(
        'Push notifications are disabled: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY are not all set. In-app notifications still work.',
      );
      return;
    }
    const app = getApps().some(
      (existing) => existing.name === FIREBASE_APP_NAME,
    )
      ? getApp(FIREBASE_APP_NAME)
      : initializeApp(
          { credential: cert(credentials), projectId: credentials.projectId },
          FIREBASE_APP_NAME,
        );
    this.messaging = getMessaging(app);
    this.logger.log('Push notifications enabled (FCM)');
  }

  get enabled(): boolean {
    return this.messaging !== null;
  }

  /**
   * Sends to every device of the customer that has a token and a live session, so a signed-out phone gets nothing.
   * Tokens are unique per device row (schema), so nobody receives another customer's push. O(devices) sends, capped.
   */
  async sendToUser(userId: string, message: PushMessage): Promise<PushResult> {
    const messaging = this.messaging;
    if (!messaging)
      return { disabled: true, targeted: 0, sent: 0, cleared: 0, failed: 0 };

    const now = new Date();
    const devices = await this.prisma.userDevice.findMany({
      where: {
        userId,
        pushToken: { not: null },
        sessions: {
          some: { status: SessionStatus.ACTIVE, expiresAt: { gt: now } },
        },
      },
      select: { id: true, pushToken: true },
      orderBy: { pushTokenUpdatedAt: 'desc' },
      take: MAX_DEVICES_PER_USER,
    });

    const deadTokens: string[] = [];
    let sent = 0;
    let failed = 0;

    await Promise.all(
      devices.map(async ({ id, pushToken }) => {
        if (!pushToken) return;
        try {
          await messaging.send({
            token: pushToken,
            notification: { title: message.title, body: message.body },
            data: message.data,
            android: { priority: 'high' },
            apns: { payload: { aps: { sound: 'default' } } },
          });
          sent += 1;
        } catch (error) {
          const code = fcmErrorCode(error);
          if (DEAD_TOKEN_CODES.has(code)) {
            this.logger.warn(
              `Push token on device ${id} is no longer valid (${code}); clearing it`,
            );
            deadTokens.push(pushToken);
          } else {
            failed += 1;
            this.logger.error(`Push to device ${id} failed: ${code}`);
          }
        }
      }),
    );

    const cleared = deadTokens.length ? await this.clearTokens(deadTokens) : 0;
    return { disabled: false, targeted: devices.length, sent, cleared, failed };
  }

  /**
   * Only the push address is dead: the session stays, because FCM rotates tokens on its own and the app registers the new
   * one when it next opens. The matching profile copy (kept for old readers) is cleared too.
   */
  private async clearTokens(tokens: string[]): Promise<number> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      // Lock order steps 2, 6 (utils/row-locks.util.ts), as the token save does (B202).
      const { profileIds, deviceIds } = await lockPushTokenRows(tx, tokens);
      await tx.userProfile.updateMany({
        where: {
          id: { in: profileIds },
          pushNotificationToken: { in: tokens },
        },
        data: { pushNotificationToken: null },
      });
      const { count } = await tx.userDevice.updateMany({
        where: { id: { in: deviceIds }, pushToken: { in: tokens } },
        data: { pushToken: null, pushTokenUpdatedAt: now },
      });
      return count;
    });
  }
}
