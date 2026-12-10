import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PendingChargeStatus, Prisma, TransactionType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DojahService } from '../../services/dojah/dojah.service';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import { NotificationService } from '../../services/notification/notification.service';
import { QuidaxService } from '../../services/quidax/quidax.service';
import { OpenXSwitchChains } from '../../services/openxswitch/openxswitch-chains';
import { redactForLog } from '../../utils/text.util';
import { handleOpenXSwitchWebhook } from '../crypto/lib/openxswitch-webhook';
import { syncQuidaxBuy } from '../crypto/lib/quidax-buy';
import { syncQuidaxSale } from '../crypto/lib/crypto-sale';
import { CryptoBalanceRefreshProducer } from '../../queue/crypto-balance.producer';
import type { OpenXSwitchLib } from '../crypto/lib/openxswitchlib';
import { PayTxType } from '../pay/constants/pay.enums';
import { applyVerifiedTransfer } from '../pay/ledger/fiat-withdrawal';
import { flagFiatForReview } from '../reconciliation/review';
import {
  closePendingCharge,
  creditVerifiedCharge,
  pendingChargeStatusFor,
  recordPendingCharge,
} from './charge-deposit';
import { classifyChargeStatus } from './charge-status';
import type { FlutterWaveVerifiedTransaction } from '../../services/flutterwave/flutterwave.types';
import type {
  DojahWebhook,
  FlutterWaveWebhook,
  OpenXSwitchWebhook,
  QuidaxWebhook,
} from './dto/webhook.dto';
import {
  isOurTransferReference,
  ourTransferReference,
} from '../../services/flutterwave/flutterwave-reference';

const QUIDAX = 'quidax';

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly dojahService: DojahService,
    private readonly flutterWaveService: FlutterWaveService,
    @Inject('OpenXSwitchLib') private readonly openXSwitch: OpenXSwitchLib,
    private readonly balanceRefresh: CryptoBalanceRefreshProducer,
    private readonly quidax: QuidaxService,
    private readonly chains: OpenXSwitchChains,
  ) {}

  /** The body only says which record to fetch. Amount, currency, status, reference and owner come from the API. */
  async handleFlutterWaveWebhook({
    event,
    dataId,
    metaData,
  }: FlutterWaveWebhook) {
    // Events we do not act on are acknowledged, so Flutterwave stops sending them.
    // The transfer status is always fetched, so a transfer.failed event is handled the same way.
    const isTransfer =
      event === 'transfer.completed' || event === 'transfer.failed';
    if (event !== 'charge.completed' && !isTransfer) {
      this.logger.log(`[FlutterWave Webhook] ignored event=${event ?? 'none'}`);
      return { message: 'Event ignored', event };
    }

    if (!dataId) {
      throw new BadRequestException(
        'Invalid webhook payload — body must include data.id',
      );
    }

    this.logger.log(
      `[FlutterWave Webhook] event=${event} flutterWaveId=${dataId}`,
    );

    return isTransfer
      ? this.handleFlutterWaveTransfer(dataId)
      : this.handleFlutterWaveCharge(dataId, metaData);
  }

  /**
   * charge.completed. Every fact comes from the verify endpoint. A final, successful charge is credited (or parked) by
   * creditVerifiedCharge; a final failure is acknowledged and closes any open record. A charge that is not final yet, or
   * whose verify call failed, is recorded in pending_charges and answered 200: the charge requery (B73/B78) verifies it
   * again with backoff until it is final, so nothing rests on Flutterwave's three retries any more.
   */
  private async handleFlutterWaveCharge(
    chargeId: string,
    metaData: Prisma.InputJsonObject | null,
  ) {
    let verified: FlutterWaveVerifiedTransaction;
    try {
      verified = await this.flutterWaveService.verifyTransaction(chargeId);
    } catch (error) {
      // A 4xx (Flutterwave knows no such charge, or refused us) is the caller's to see; anything else may clear later.
      if (error instanceof HttpException && error.getStatus() < 500)
        throw error;
      this.logger.warn(
        `[FlutterWave Webhook] verify of charge ${chargeId} failed, recorded for the requery: ${redactForLog(error)}`,
      );
      await recordPendingCharge(this.prisma, chargeId, 'verify-unavailable');
      return {
        message: 'Charge recorded; it will be verified again',
        chargeId,
      };
    }
    const { flw_ref: reference } = verified;

    if (String(verified.id) !== chargeId) {
      throw new BadRequestException(
        'FlutterWave returned a different charge than requested',
      );
    }

    switch (classifyChargeStatus(verified.status)) {
      case 'credit':
        break;
      case 'final-no-credit':
        this.logger.warn(
          `[FlutterWave Webhook] charge ${verified.id} not credited: status=${verified.status}`,
        );
        await closePendingCharge(
          this.prisma,
          chargeId,
          PendingChargeStatus.FAILED,
          verified.status,
        );
        return { message: 'Charge is not successful', reference };
      case 'not-final':
        // M5/B73: never credited now, never forgotten either: the requery verifies it again until it is final.
        this.logger.warn(
          `[FlutterWave Webhook] charge ${verified.id} not final yet: status=${verified.status}; recorded for the requery`,
        );
        await recordPendingCharge(this.prisma, chargeId, verified.status);
        return {
          message: 'Charge is not final yet; it will be verified again',
          reference,
        };
    }

    const result = await creditVerifiedCharge(
      this.chargeDeps(),
      verified,
      metaData,
    );
    await closePendingCharge(
      this.prisma,
      chargeId,
      pendingChargeStatusFor(result),
      verified.status,
    );
    return result;
  }

  private chargeDeps() {
    return {
      prisma: this.prisma,
      notifications: this.notifications,
      logger: this.logger,
    };
  }

  private async handleFlutterWaveTransfer(transferId: string) {
    const verified = await this.flutterWaveService.getTransfer(transferId);
    const { reference } = verified;

    if (String(verified.id) !== transferId) {
      throw new BadRequestException(
        'FlutterWave returned a different transfer than requested',
      );
    }

    // Sandbox transfers carry `<ours>_PMCKDU_<n>` (B48); the same rule as the reconciler's.
    const withdrawal = await this.prisma.fiatTransaction.findUnique({
      where: { reference: ourTransferReference(reference) },
    });

    if (
      withdrawal?.type !== PayTxType.WITHDRAW ||
      !isOurTransferReference(reference, withdrawal.reference)
    ) {
      this.logger.warn(
        `[FlutterWave Webhook] No withdrawal found for transfer reference=${reference}`,
      );
      throw new BadRequestException(
        `No TenCoinX withdrawal matches the transfer reference: ${reference}`,
      );
    }

    const applied = await applyVerifiedTransfer(
      {
        prisma: this.prisma,
        notifications: this.notifications,
        logger: this.logger,
      },
      withdrawal,
      verified,
    );

    switch (applied.outcome) {
      case 'mismatch':
        throw new BadRequestException(
          'FlutterWave transfer does not match the withdrawal',
        );
      case 'open':
        this.logger.log(
          `[FlutterWave Webhook] transfer ${reference} still open: status=${applied.status}`,
        );
        return {
          message: 'Transfer is not final',
          reference,
          transactionId: withdrawal.id,
        };
      case 'already-closed':
        // B42: Flutterwave paid a withdrawal we had refunded. The customer has the money twice: a person must act.
        // L2: logged on every delivery, and the reason replaces any other the row was flagged with (review.ts).
        if (applied.paidAfterRefund) {
          const flagged = await flagFiatForReview(
            this.prisma,
            withdrawal.id,
            'paid-after-refund',
          );
          this.logger.error(
            `[FlutterWave Webhook] withdrawal=${withdrawal.id} paid after refund: ${flagged ? 'flagged for review' : 'already flagged paid-after-refund'}`,
          );
        }
        return { transactionId: withdrawal.id, alreadyProcessed: true };
      case 'settled':
        return {
          message:
            applied.result === 'completed'
              ? 'Withdrawal completed'
              : 'Withdrawal failed and funds refunded',
          reference,
          transactionId: withdrawal.id,
        };
      default: {
        const unreachable: never = applied;
        throw new Error(
          `Unhandled transfer outcome ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  handleCryptoWebhook(event: OpenXSwitchWebhook) {
    return handleOpenXSwitchWebhook(
      {
        prisma: this.prisma,
        logger: this.logger,
        notifications: this.notifications,
        openXSwitch: this.openXSwitch,
        balanceRefresh: this.balanceRefresh,
        chains: this.chains,
      },
      event,
    );
  }

  handleDojahWebhook(event: DojahWebhook) {
    return this.dojahService.handleWebhook(event);
  }

  /**
   * Quidax Ramp (B70). The signed body names the order and nothing else is taken from it: the order is re-fetched from
   * Quidax by the merchant reference WE stored, and applied by syncQuidaxBuy, the requery's own path.
   *
   * Answers: 200 once handled, already handled (event + public_id seen, per Quidax's guidance), not ours, or flagged for a
   * person; 503 when the re-fetch is unclear, so Quidax retries (5 attempts over about 15 minutes) and the requery keeps
   * looking after that.
   *
   * B26: sell_transaction.* events (processing, successful, failed) take the same path for sales: the order is
   * re-fetched from GET off_ramp_transaction/{merchant reference} and applied by syncQuidaxSale, the sale requery's own
   * path. The owner, amount, status and reference all come from that record and from OUR trade row, never the body.
   */
  async handleQuidaxWebhook(event: QuidaxWebhook) {
    const side: TransactionType | null = event.event.startsWith(
      'buy_transaction.',
    )
      ? TransactionType.BUY_CRYPTO
      : event.event.startsWith('sell_transaction.')
        ? TransactionType.SELL_CRYPTO
        : null;
    if (!side) {
      this.logger.log(`[Quidax Webhook] ignored event=${event.event}`);
      return { message: 'Event ignored', event: event.event };
    }
    const noun = side === TransactionType.BUY_CRYPTO ? 'buy' : 'sale';

    const subjectId =
      event.publicId ?? event.refundReference ?? event.merchantReference;
    if (!subjectId) {
      throw new BadRequestException(
        'Invalid webhook payload: data must include public_id or merchant_reference',
      );
    }
    const receipt = {
      provider: QUIDAX,
      event: event.event,
      subjectId,
    };
    const seen = await this.prisma.webhookReceipt.findUnique({
      where: { provider_event_subjectId: receipt },
      select: { id: true },
    });
    if (seen) return { message: 'Webhook already processed' };

    // L2: a refund event that names the order only by refund_reference names no buy of ours (we never learn refund
    // references). Nothing to re-fetch: logged at warn with provider references only, acknowledged, no receipt. The buy
    // requery (B70) settles the order from Quidax's own record.
    if (!event.merchantReference && !event.publicId) {
      this.logger.warn(
        `[Quidax Webhook] ${event.event} names no order (refund_reference=${event.refundReference ?? 'none'} only): acknowledged, the requery settles the buy`,
      );
      return { message: 'Event ignored: no matching order' };
    }

    // The body may name any order; it only decides which of OUR buys to re-fetch. Ours by merchant reference first.
    const or: Prisma.CryptoTradeTransactionWhereInput[] = [];
    if (event.merchantReference)
      or.push({ sequenceId: event.merchantReference });
    if (event.publicId) or.push({ transactionId: event.publicId });
    const trade = await this.prisma.cryptoTradeTransaction.findFirst({
      where: { OR: or, type: side, provider: 'QUIDAX' },
    });

    if (!trade) {
      // L1: an order placed with Quidax but refused by our limit recheck has no trade; if the customer paid it anyway,
      // a person must match the money. Logged at error with the reference, then acknowledged. No receipt is written:
      // the trade row is committed after Quidax confirms the order, so an early event's retry must be handled in full.
      this.logger.error(
        `[Quidax Webhook] ${event.event} for merchant_reference=${event.merchantReference ?? 'none'} public_id=${event.publicId ?? 'none'}: no ${noun} of ours`,
      );
      return { message: 'Event ignored: no matching order' };
    }

    const deps = {
      prisma: this.prisma,
      notifications: this.notifications,
      logger: this.logger,
      quidax: this.quidax,
    };
    const synced =
      side === TransactionType.BUY_CRYPTO
        ? await syncQuidaxBuy(deps, trade)
        : await syncQuidaxSale(deps, trade);
    if (synced.kind === 'unclear') {
      this.logger.warn(
        `[Quidax Webhook] ${event.event} for ${noun} ${trade.reference}: re-fetch unclear (${synced.reason}); asking Quidax to retry`,
      );
      throw new ServiceUnavailableException(
        'Could not confirm this order with Quidax yet; please retry',
      );
    }
    // Only now: a delivery that failed above was never recorded, so its retry is handled in full.
    await this.prisma.webhookReceipt.createMany({
      data: [receipt],
      skipDuplicates: true,
    });
    return {
      message: synced.result.review
        ? 'Order flagged for review'
        : 'Webhook processed successfully',
      status: synced.result.status,
    };
  }
}
