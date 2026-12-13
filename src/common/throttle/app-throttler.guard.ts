import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { clientIp } from './auth-throttle.decorator';

/** The 429 message of every throttle, the per-user budgets (user-rate-limit.guard.ts) included. */
export const TOO_MANY_REQUESTS_MESSAGE =
  'Too many requests. Please wait a moment and try again.';

/** Provider callbacks are authenticated by signature and retried by the provider; a 429 would only delay money. */
const SKIP_PATH_PREFIXES = ['/api/webhooks'] as const;

/**
 * The global guard (Waysdrop's AppThrottlerGuard, minus JWT keying: our session tokens are opaque, and keying on an
 * unverified token would hand every request a fresh bucket). The default throttler is per client IP; the identity
 * throttler brings its own tracker through @AuthThrottle.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    if (await super.shouldSkip(context)) return true;
    if (context.getType() !== 'http') return true;

    const req = context.switchToHttp().getRequest<Request>();
    const path = req.path || req.url?.split('?')[0] || '';
    return SKIP_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
  }

  protected getTracker(req: Record<string, unknown>): Promise<string> {
    return Promise.resolve(`ip:${clientIp(req)}`);
  }

  protected getErrorMessage(): Promise<string> {
    return Promise.resolve(TOO_MANY_REQUESTS_MESSAGE);
  }
}
