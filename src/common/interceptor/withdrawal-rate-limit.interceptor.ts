import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NestInterceptor,
  ServiceUnavailableException,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, from, Observable, switchMap, throwError } from 'rxjs';
import { API_MESSAGES } from '../constants/api-messages';
import { AuthRequest } from '../types/guards.types';
import { redactForLog } from '../../utils/text.util';
import { PrismaService } from '../../prisma/prisma.service';
import {
  WithdrawalRateLimitService,
  type WithdrawalKind,
  type WithdrawalSlotClaim,
} from './withdrawal-rate-limit.service';

const WITHDRAWAL_RATE_LIMIT_KEY = 'withdrawal_rate_limit';

/**
 * Claims the customer's withdrawal slot before the handler runs and keeps it for the window when the withdrawal is
 * accepted. When the handler throws (validation, insufficient balance, a provider refusal that was refunded) the slot is
 * given back, so only an accepted withdrawal starts the 2 minutes, as before.
 */
@Injectable()
export class WithdrawalRateLimitInterceptor implements NestInterceptor {
  private readonly logger = new Logger(WithdrawalRateLimitInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly withdrawalRateLimit: WithdrawalRateLimitService,
    private readonly prisma: PrismaService,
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

    // B32: a fiat retry carrying the key of a withdrawal already recorded moves no money; the handler replays the first
    // answer. It must not be refused as a second withdrawal inside the window. A new key always claims the slot.
    if (kind === 'fiat' && (await this.isFiatReplay(userId, request.body))) {
      return next.handle();
    }

    let claim: WithdrawalSlotClaim;
    try {
      claim = await this.withdrawalRateLimit.claim(userId, kind);
    } catch (error) {
      // Fail closed: see WithdrawalRateLimitService.
      this.logger.error(
        `Withdrawal limiter unavailable (${kind}), refusing the withdrawal: ${redactForLog(error)}`,
      );
      throw new ServiceUnavailableException(
        'Withdrawals are temporarily unavailable. Please try again in a few minutes.',
      );
    }

    if (!claim.allowed) {
      throw new HttpException(
        API_MESSAGES.WITHDRAWAL_RATE_LIMITED(
          this.formatRemaining(claim.resetAt),
        ),
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const { lease } = claim;
    return next.handle().pipe(
      catchError((error: unknown) =>
        from(
          lease.release().catch((releaseError: unknown) => {
            // The slot then simply runs out with its TTL.
            this.logger.warn(
              `Could not give back the ${kind} withdrawal slot: ${redactForLog(releaseError)}`,
            );
          }),
        ).pipe(switchMap(() => throwError(() => error))),
      ),
    );
  }

  private async isFiatReplay(userId: string, body: unknown): Promise<boolean> {
    const idempotencyKey =
      typeof body === 'object' && body !== null && 'idempotencyKey' in body
        ? body.idempotencyKey
        : undefined;
    if (typeof idempotencyKey !== 'string' || !idempotencyKey) return false;
    const prior = await this.prisma.fiatTransaction.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
      select: { id: true },
    });
    return prior !== null;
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
