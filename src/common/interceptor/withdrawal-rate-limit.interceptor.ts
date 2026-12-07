import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import { API_MESSAGES } from '../constants/api-messages';
import { AuthRequest } from '../types/guards.types';
import {
  WithdrawalRateLimitService,
  type WithdrawalKind,
} from './withdrawal-rate-limit.service';

const WITHDRAWAL_RATE_LIMIT_KEY = 'withdrawal_rate_limit';

@Injectable()
export class WithdrawalRateLimitInterceptor implements NestInterceptor {
  private readonly logger = new Logger(WithdrawalRateLimitInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly withdrawalRateLimit: WithdrawalRateLimitService,
  ) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const kind = this.reflector.get<WithdrawalKind | undefined>(
      WITHDRAWAL_RATE_LIMIT_KEY,
      context.getHandler(),
    );
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const userId = request.user?.id;

    if (!kind || !userId) return next.handle();

    let result: { allowed: boolean; resetAt: number };
    try {
      result = await this.withdrawalRateLimit.canWithdraw(userId, kind);
    } catch (error) {
      this.logger.error(
        `Withdrawal rate limiter unavailable (${kind}), allowing request: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return next.handle();
    }

    if (!result.allowed) {
      throw new HttpException(
        API_MESSAGES.WITHDRAWAL_RATE_LIMITED(
          this.formatRemaining(result.resetAt),
        ),
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return next.handle();
  }

  private formatRemaining(resetAt: number): string {
    const remainingMs = Math.max(0, resetAt - Date.now());
    const minutes = Math.ceil(remainingMs / 60_000);
    if (minutes > 1) return `${minutes} mins`;
    return `${Math.max(1, Math.ceil(remainingMs / 1000))} secs`;
  }
}

export const WithdrawalRateLimit = (kind: WithdrawalKind) =>
  applyDecorators(
    SetMetadata(WITHDRAWAL_RATE_LIMIT_KEY, kind),
    UseInterceptors(WithdrawalRateLimitInterceptor),
  );
