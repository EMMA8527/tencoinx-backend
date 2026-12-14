import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type CryptoTradeTransaction,
  type MobileMoneyCharge,
  MobileMoneyChargeState,
  type MobileMoneyOperator,
  Prisma,
  TransactionStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { mobileMoneyNumber } from '../../../services/quidax/quidax-mobile-money';
import { phoneLastFour } from '../../../utils/phone.util';
import { flagTradeForReview } from '../../reconciliation/review';
import {
  ASKABLE,
  canAsk,
  CHARGE_REFRESH_MS,
  type ChargeNote,
  isMobileMoneyBuy,
  MAX_CHARGES_PER_HOUR,
  MAX_OTP_ATTEMPTS,
  paymentView,
  type PaymentView,
  TAKES_OTP,
} from '../lib/mobile-money-charge';
import type { ChargeAnswer, MobileMoneyCharger } from './trade-provider';
import { TradeProviders } from './trade-providers.service';

export interface MobileMoneyPayer {
  /** E.164 digits, of the customer's country. Used for the request and never stored. */
  readonly phoneNumber: string;
  readonly operator: MobileMoneyOperator;
}

type TradeWithCharge = {
  trade: CryptoTradeTransaction;
  charge: MobileMoneyCharge;
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * The payment of a mobile money buy, from the first ask to the customer's status screen. The state machine and its
 * invariants are in mobile-money-charge.ts; callers have checked who is asking, and here every read names the owner again.
 */
@Injectable()
export class MobileMoneyBuys {
  private readonly logger = new Logger(MobileMoneyBuys.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: TradeProviders,
  ) {}

  /** The payer a request names, checked against the customer's country, or a 400. */
  payer(
    country: 'GH',
    input: { phoneNumber: string; operator: MobileMoneyOperator },
  ): MobileMoneyPayer {
    const phoneNumber = mobileMoneyNumber(country, input.phoneNumber);
    if (!phoneNumber) {
      throw new BadRequestException(
        'Enter a valid Ghana mobile money number, for example 0241234567',
      );
    }
    return { phoneNumber, operator: input.operator };
  }

  /**
   * Asks the operator for the money of a saved buy, once. The claim moves the charge out of an askable state and counts the
   * attempt, so whoever loses it asks nothing. Never throws once the claim is made: whatever the answer, the trade stands.
   */
  async ask(
    { trade, charge }: TradeWithCharge,
    payer: MobileMoneyPayer,
  ): Promise<void> {
    const orderReference = trade.sequenceId;
    const charger = this.charger(trade);
    if (!orderReference) throw new Error(`Buy ${trade.id} has no order`);
    const now = new Date();
    if (!canAsk(trade, charge, now)) return;
    await this.assertNotTooMany(trade.userId, now);

    const attempt = charge.attempt + 1;
    const { count } = await this.prisma.mobileMoneyCharge.updateMany({
      where: {
        id: charge.id,
        state: { in: ASKABLE },
        attempt: charge.attempt,
        trade: { status: TransactionStatus.PENDING, needsReview: false },
      },
      data: {
        state: MobileMoneyChargeState.STARTING,
        attempt,
        operator: payer.operator,
        phoneLastFour: phoneLastFour(payer.phoneNumber),
        startedAt: now,
        note: null,
        otpAttempts: 0,
        otpSentAt: null,
        fee: null,
        earlierDepositId: charge.depositId,
      },
    });
    if (count !== 1) return;

    const line = `Mobile money charge for buy ${trade.reference}, attempt ${attempt}`;
    let answer: ChargeAnswer;
    try {
      answer = await charger.charge({
        orderReference,
        phoneNumber: payer.phoneNumber,
        operator: payer.operator,
      });
    } catch (error) {
      // Not a provider's answer but a fault of ours, possibly after the request left. The error may quote the request.
      this.logger.error(
        `${line}: failed (${error instanceof Error ? error.name : 'unknown error'}); outcome unknown`,
      );
      answer = { kind: 'unclear', reason: 'internal-error' };
    }
    await this.recordAnswer(trade, charge.id, attempt, answer, line);
  }

  private async recordAnswer(
    trade: CryptoTradeTransaction,
    chargeId: string,
    attempt: number,
    answer: ChargeAnswer,
    line: string,
  ): Promise<void> {
    /** The order may have been fetched meanwhile and say more: only a charge it has not closed is written. */
    const write = (
      state: MobileMoneyChargeState,
      note: ChargeNote | null,
      fee: Prisma.Decimal | null = null,
    ) =>
      this.prisma.mobileMoneyCharge.updateMany({
        where: {
          id: chargeId,
          attempt,
          state: {
            in: [
              MobileMoneyChargeState.STARTING,
              MobileMoneyChargeState.AWAITING_APPROVAL,
            ],
          },
        },
        data: { state, note, fee: fee?.isNegative() ? null : fee },
      });
    switch (answer.kind) {
      case 'awaiting-approval':
      case 'needs-otp': {
        this.logger.log(`${line}: ${answer.kind}`);
        await write(
          answer.kind === 'needs-otp'
            ? MobileMoneyChargeState.NEEDS_OTP
            : MobileMoneyChargeState.AWAITING_APPROVAL,
          null,
          answer.fee,
        );
        const { amount, fee } = answer;
        const expected =
          !amount ||
          amount.equals(trade.fiatAmount) ||
          (fee !== null && amount.equals(trade.fiatAmount.plus(fee)));
        if (!expected) {
          this.logger.error(
            `${line}: the operator asks for ${amount.toFixed()}, not ${trade.fiatAmount.toFixed()}; flagged for review`,
          );
          await flagTradeForReview(
            this.prisma,
            trade.id,
            'amount-or-currency-mismatch',
          );
        }
        return;
      }
      case 'refused':
        this.logger.warn(`${line}: refused (${answer.reason})`);
        await write(MobileMoneyChargeState.REFUSED, answer.reason);
        return;
      case 'said-failed':
        this.logger.warn(`${line}: reported failed; asking for the order`);
        await write(MobileMoneyChargeState.STARTING, 'SAID_FAILED');
        await this.sync(trade);
        return;
      case 'unclear':
        this.logger.warn(
          `${line}: outcome unknown (${answer.reason}); not asked again, the order decides`,
        );
        return;
      default: {
        const unreachable: never = answer;
        throw new Error(`Unhandled answer ${JSON.stringify(unreachable)}`);
      }
    }
  }

  /**
   * Asks again for a buy that was not charged. The order is fetched first, whatever our row says: only a charge the provider
   * says is not open is asked for again. Any other is answered with where it stands. 503 when the order cannot be fetched.
   */
  async askAgain(
    userId: string,
    tradeId: string,
    payer: MobileMoneyPayer,
  ): Promise<TradeWithCharge> {
    const before = await this.load(userId, tradeId);
    if (before.trade.status !== TransactionStatus.PENDING) return before;
    if (!(await this.sync(before.trade))) {
      throw new ServiceUnavailableException(
        'We could not check your payment just now. Nothing new was charged. Please try again shortly.',
      );
    }
    const current = await this.load(userId, tradeId);
    await this.ask(current, payer);
    return this.load(userId, tradeId);
  }

  /**
   * Passes the customer's code on. Claimed per code, so a double tap sends it once. The code is in `otp` and the request to
   * the provider, nowhere else.
   */
  async submitOtp(
    userId: string,
    tradeId: string,
    otp: string,
  ): Promise<TradeWithCharge> {
    const { trade, charge } = await this.load(userId, tradeId);
    if (
      trade.status !== TransactionStatus.PENDING ||
      !TAKES_OTP.includes(charge.state)
    ) {
      // A repeated tap, or a payment that has moved on: where it stands is the answer.
      return { trade, charge };
    }
    if (!trade.sequenceId) throw new Error(`Buy ${trade.id} has no order`);
    if (charge.otpAttempts >= MAX_OTP_ATTEMPTS) {
      throw new ConflictException(
        'Too many wrong codes for this payment. Wait for it to expire, then start again.',
      );
    }
    const charger = this.charger(trade);
    const claimed = {
      id: charge.id,
      attempt: charge.attempt,
      otpAttempts: charge.otpAttempts + 1,
      state: MobileMoneyChargeState.CHECKING_OTP,
    };
    const { count } = await this.prisma.mobileMoneyCharge.updateMany({
      where: {
        id: charge.id,
        attempt: charge.attempt,
        otpAttempts: charge.otpAttempts,
        state: charge.state,
      },
      data: {
        state: MobileMoneyChargeState.CHECKING_OTP,
        otpAttempts: claimed.otpAttempts,
        otpSentAt: new Date(),
        note: null,
      },
    });
    if (count !== 1) return this.load(userId, tradeId);

    const line = `Mobile money code for buy ${trade.reference}, try ${claimed.otpAttempts}`;
    const write = (
      data: Prisma.MobileMoneyChargeUpdateManyMutationInput,
    ): Promise<unknown> =>
      this.prisma.mobileMoneyCharge.updateMany({ where: claimed, data });
    let answer: Awaited<ReturnType<MobileMoneyCharger['submitOtp']>>;
    try {
      answer = await charger.submitOtp({
        orderReference: trade.sequenceId,
        otp,
      });
    } catch (error) {
      // Never its message: it could quote the code.
      this.logger.error(
        `${line}: failed (${error instanceof Error ? error.name : 'unknown error'})`,
      );
      answer = { kind: 'unclear', reason: 'internal-error' };
    }
    switch (answer.kind) {
      case 'accepted':
        this.logger.log(`${line}: accepted`);
        await write({ state: MobileMoneyChargeState.CONFIRMING });
        break;
      case 'wrong':
        this.logger.warn(`${line}: not accepted`);
        await write({
          state: charge.state,
          note: 'WRONG_OTP' satisfies ChargeNote,
        });
        break;
      case 'not-sent':
        this.logger.error(`${line}: not looked at by the provider`);
        await write({
          state: charge.state,
          note: 'OTP_NOT_SENT' satisfies ChargeNote,
          // Nothing was guessed.
          otpAttempts: charge.otpAttempts,
        });
        break;
      case 'unclear':
        this.logger.warn(
          `${line}: outcome unknown (${answer.reason}); the order decides`,
        );
        break;
      default: {
        const unreachable: never = answer;
        throw new Error(`Unhandled answer ${JSON.stringify(unreachable)}`);
      }
    }
    return this.load(userId, tradeId);
  }

  /**
   * Where a buy stands, asking the provider first when its payment is open and nobody asked in the last CHARGE_REFRESH_MS: a
   * customer waiting at a prompt should not depend on a webhook alone. Never fails for a provider problem.
   */
  async refreshed(trade: CryptoTradeTransaction): Promise<TradeWithCharge> {
    const current = await this.load(trade.userId, trade.id);
    const open =
      trade.status === TransactionStatus.PENDING ||
      trade.status === TransactionStatus.PROCESSING;
    if (!open || current.charge.attempt === 0) return current;
    const now = new Date();
    const { count } = await this.prisma.mobileMoneyCharge.updateMany({
      where: {
        id: current.charge.id,
        OR: [
          { checkedAt: null },
          { checkedAt: { lt: new Date(now.getTime() - CHARGE_REFRESH_MS) } },
        ],
      },
      data: { checkedAt: now },
    });
    if (count !== 1) return current;
    await this.sync(current.trade);
    return this.load(trade.userId, trade.id);
  }

  /** The app's view of the payment; null for a buy paid another way. */
  async view(trade: CryptoTradeTransaction): Promise<PaymentView | null> {
    if (!isMobileMoneyBuy(trade)) return null;
    const { charge } = await this.load(trade.userId, trade.id);
    return paymentView(trade, charge);
  }

  async load(userId: string, tradeId: string): Promise<TradeWithCharge> {
    const { mobileMoneyCharge: charge, ...trade } =
      await this.prisma.cryptoTradeTransaction.findFirstOrThrow({
        where: { id: tradeId, userId },
        include: { mobileMoneyCharge: true },
      });
    if (!charge) throw new Error(`Buy ${tradeId} has no mobile money payment`);
    return { trade, charge };
  }

  /** Fetches the order and applies it, the webhook's own path. False when nothing was learnt. */
  private async sync(trade: CryptoTradeTransaction): Promise<boolean> {
    const synced = await this.providers.require(trade.provider).syncBuy(trade);
    return synced.kind === 'applied';
  }

  private charger(trade: CryptoTradeTransaction): MobileMoneyCharger {
    const charger = this.providers.require(trade.provider).mobileMoney;
    if (!charger)
      throw new Error(`${trade.provider} takes no mobile money payments`);
    return charger;
  }

  /** Each ask puts a prompt on a phone the customer names. Two at once may both pass the last one: it is a nuisance bound. */
  async assertNotTooMany(userId: string, now = new Date()): Promise<void> {
    const { _sum } = await this.prisma.mobileMoneyCharge.aggregate({
      where: {
        trade: { userId },
        startedAt: { gt: new Date(now.getTime() - HOUR_MS) },
      },
      _sum: { attempt: true },
    });
    if ((_sum.attempt ?? 0) >= MAX_CHARGES_PER_HOUR) {
      throw new HttpException(
        'You have started too many mobile money payments. Please try again in an hour.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
