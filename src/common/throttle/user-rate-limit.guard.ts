import { createHash } from 'crypto';
import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  Injectable,
  InternalServerErrorException,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerStorage,
  ThrottlerException,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { Response } from 'express';
import type { AuthRequest } from '../types/guards.types';
import { TOO_MANY_REQUESTS_MESSAGE } from './app-throttler.guard';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * B196 (B28.3): budgets keyed on the signed-in USER, for routes whose session budget (AuthThrottle) is not enough because
 * one account can open many sessions. Counted after AuthGuard, on the same Redis counters as the throttler
 * (RedisThrottlerStorage: one script call, fail-open to per-instance memory like every other throttle).
 */
export const USER_RATE_LIMIT_PRESETS = {
  /**
   * POST /pay/send/find-recipient: 60 lookups an hour per user, however many sessions they come from, beside the
   * per-session 30 per 15 minutes (recipientLookup). A send needs one or two lookups.
   */
  recipientLookup: { limit: 60, ttl: HOUR, blockDuration: HOUR },
  /** New support requests and messages in them together: a person typing does not get there. */
  supportMessage: {
    limit: 20,
    ttl: 10 * MINUTE,
    blockDuration: 10 * MINUTE,
  },
} as const satisfies Record<
  string,
  { limit: number; ttl: number; blockDuration: number }
>;

export type UserRateLimitPreset = keyof typeof USER_RATE_LIMIT_PRESETS;

const USER_RATE_LIMIT_METADATA = 'tencoinx:user-rate-limit';

/** The user, hashed, so no account id is stored in Redis in clear. O(1). */
function userTracker(userId: string): string {
  return `user:${createHash('sha256').update(userId).digest('hex').slice(0, 32)}`;
}

/**
 * Applies a per-user budget (429 past it). Method level, so it runs after the controller's AuthGuard and sees
 * req.user; a route without AuthGuard fails loudly (500) rather than going unlimited.
 */
@Injectable()
export class UserRateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const preset = this.reflector.get<UserRateLimitPreset | undefined>(
      USER_RATE_LIMIT_METADATA,
      context.getHandler(),
    );
    if (preset === undefined) return true;
    const http = context.switchToHttp();
    const userId = http.getRequest<Partial<AuthRequest>>().user?.id;
    if (!userId) {
      throw new InternalServerErrorException(
        'A per-user rate limit needs AuthGuard before it',
      );
    }
    const { limit, ttl, blockDuration } = USER_RATE_LIMIT_PRESETS[preset];
    const record = await this.storage.increment(
      userTracker(userId),
      ttl,
      limit,
      blockDuration,
      `user-${preset}`,
    );
    if (record.isBlocked) {
      http
        .getResponse<Response>()
        .setHeader('Retry-After', String(record.timeToBlockExpire));
      throw new ThrottlerException(TOO_MANY_REQUESTS_MESSAGE);
    }
    return true;
  }
}

/** Marks a route for a per-user budget; the controller must apply AuthGuard (class level) first. */
export function UserRateLimit(preset: UserRateLimitPreset) {
  return applyDecorators(
    SetMetadata(USER_RATE_LIMIT_METADATA, preset),
    UseGuards(UserRateLimitGuard),
  );
}
