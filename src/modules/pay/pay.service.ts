import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  BeneficiaryType,
  FiatTransaction,
  GenericStatus,
  KycStatus,
  PaymentMethodType,
  Prisma,
  TransactionStatus,
  TransactionType,
  User,
  VirtualAccountStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import { PayoutAccountRecord } from '../../common/types/payout-account-delegate.types';
import { generateReference, maskAccountNumber } from '../../utils/money.util';
import {
  assertFundsMovable,
  assertFundsNotLocked,
} from '../../utils/row-locks.util';
import {
  BANK_ACCOUNT_NAME_MISMATCH,
  namesMatch,
  maskedTypedDisplayName,
  recipientTypedName,
  recipientVerifiedName,
  type StoredVerifiedNameColumns,
  STORED_VERIFIED_NAME_SELECT,
  type VerifiedName,
} from '../../utils/name-match.util';
import { e164Digits } from '../../utils/phone.util';
import {
  requireVerifiedIdentity,
  VERIFY_BEFORE,
} from '../../utils/verified-name.util';
import {
  DepositMethodKey,
  RecipientSearchKey,
  SEND_PLATFORM_FEE_PERCENT,
  VIP_TIER_LABELS,
  WITHDRAW_METHODS,
  WithdrawMethodKey,
} from './constants/pay.constants';
import { PayTxMethod, PayTxStatus, PayTxType } from './constants/pay.enums';
import { formatTransactionHistoryItem } from './utils/transaction-history.util';
import {
  FindRecipientDto,
  InitiateWithdrawDto,
  SendMoneyDto,
  TransactionHistoryQueryDto,
} from './dto/pay.dto';
import { NotificationService } from '../../services/notification/notification.service';
import { ProfileService } from '../profile/profile.service';
import { AuthRequest } from 'src/common/types/guards.types';
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import {
  FlutterWavePaymentMethodType,
  type FlutterWaveTransferResult,
} from 'src/services/flutterwave/flutterwave.types';
import { formatUserName } from '../../utils/user-name.util';
import { ProviderRejectedException } from '../../common/errors/provider-rejected.exception';
import { nothingDoneOn503 } from '../../common/errors/nothing-done';
import {
  withdrawalReplayFailed,
  withdrawalReplayGone,
} from '../../common/errors/withdrawal-replay-gone';
import { bestEffort } from '../../utils/best-effort.util';
import {
  fiatPercentage,
  fiatString,
  parseDecimal,
} from '../../utils/decimal.util';
import { findProfileFiatConfig } from '../../utils/fiat-config.util';
import { redactForLog } from '../../utils/text.util';
import {
  getFiatBalance,
  lockFiatWallets,
  postFiatEntries,
} from './ledger/fiat-ledger';
import { assertWithinKycLimits, type LimitProfile } from './limits/kyc-limits';
import { settleFiatWithdrawal } from './ledger/fiat-withdrawal';
import { containsIgnoreCase, equalsIgnoreCase } from '../../utils/query.util';

type PayUserContext = {
  userId: string;
  currencyCode: string;
  countryCode: string;
  symbol: string;
  minDeposit: number;
  maxDeposit: number;
  minWithdraw: number;
  maxWithdraw: number;
  /** Largest single send (B39): the country's maxSend, else its maxWithdraw, capped by the platform's fiatSendMax. */
  maxSend: number;
  /** What the KYC limits are looked up by (B38). */
  limitProfile: LimitProfile;
  kycStatus: KycStatus;
  kycLevel: number;
  vipLevel: number;
  accountStatus: string;
  fundsLocked: boolean;
  displayName: string;
  firstName: string;
  lastName: string;
  otherName: string | null;
  /** The stored verified (KYC) name columns, for requireVerifiedIdentity (B127, D-019). */
  storedVerifiedNameColumns: StoredVerifiedNameColumns;
  username: string | null;
  phone: string | null;
  hasVirtualAccount: boolean;
  hasMobileMoneyAccount: boolean;
  identityVerified: boolean;
};

const isTransactionStatus = (value: string): value is TransactionStatus =>
  Object.hasOwn(TransactionStatus, value);

/** A wallet amount as typed by the customer. More than two decimals is refused, never rounded into a different amount. */
function parsePayAmount(value: string): Prisma.Decimal {
  const amount = parseDecimal(value);
  if (!amount) {
    throw new BadRequestException('Enter a valid amount');
  }
  if (amount.decimalPlaces() > 2) {
    throw new BadRequestException('Amount can have at most 2 decimal places');
  }
  return amount;
}

/**
 * Thrown inside the debit transaction when, under the wallet lock, the row for this idempotency key turns out to exist:
 * a twin request committed first. The caller replays it. Checked before the limits, so the twin is never counted twice.
 */
class IdempotencyTwinCommitted extends Error {}

async function assertNoTwin(
  tx: Prisma.TransactionClient,
  userId: string,
  idempotencyKey: string | undefined,
): Promise<void> {
  if (!idempotencyKey) return;
  const twin = await tx.fiatTransaction.findUnique({
    where: { userId_idempotencyKey: { userId, idempotencyKey } },
    select: { id: true },
  });
  if (twin) throw new IdempotencyTwinCommitted();
}

const WITHDRAWAL_INITIATED = {
  message: 'Withdrawal initiated successfully',
  data: {},
} as const;

const SEND_RECIPIENT_FIELDS = {
  id: true,
  username: true,
  firstName: true,
  lastName: true,
  otherName: true,
} as const satisfies Prisma.UserSelect;

type SendRecipient = Prisma.UserGetPayload<{
  select: typeof SEND_RECIPIENT_FIELDS;
}>;

/**
 * The send answer; a replay (B39) gives the same shape. D-020: it names the recipient in full, so call it only for a
 * send that committed: after sendMoney's transaction, or for the COMPLETED row a replay found.
 */
function sendResponse(
  reference: string,
  amount: Prisma.Decimal,
  recipient: SendRecipient,
) {
  return {
    message: 'Transfer completed successfully',
    data: {
      reference,
      amount: fiatString(amount),
      recipient: {
        id: recipient.id,
        username: recipient.username,
        firstName: recipient.firstName,
        lastName: recipient.lastName,
        otherName: recipient.otherName,
      },
    },
  };
}

/**
 * Outgoing money in the history summary. Failed and cancelled transactions moved nothing in the end, so they are left out, but
 * for what was taken back of a failed withdrawal the bank paid after all (B318).
 */
const OUTGOING_TYPES = new Set<TransactionType>([
  TransactionType.WITHDRAW,
  TransactionType.SEND,
]);
const SETTLED_OR_OPEN = new Set<TransactionStatus>([
  TransactionStatus.PENDING,
  TransactionStatus.PROCESSING,
  TransactionStatus.COMPLETED,
]);

@Injectable()
export class PayService {
  private readonly logger = new Logger(PayService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterWave: FlutterWaveService,
    private readonly notifications: NotificationService,
    private readonly profileService: ProfileService,
  ) {}

  /** Fiat side of the user overview; also provisions deposit accounts for verified users. */
  async getFiatOverview(req: AuthRequest) {
    const { user } = req;
    const userId = user.id;
    const ctx = await this.getUserContext(user);
    const balance = await getFiatBalance(this.prisma, userId, ctx.currencyCode);

    if (ctx?.identityVerified) {
      // setup payment account if not exists — provisioning must never break the overview
      if (!ctx?.hasVirtualAccount) {
        await this.tryProvision('virtual account', () =>
          this.profileService.createVirtualAccount(req),
        );
      }
      if (!ctx?.hasMobileMoneyAccount) {
        await this.tryProvision('mobile money', () =>
          this.profileService.createMobileMoney(req),
        );
      }
    }

    const quickSend = await this.getQuickSendContacts(userId);

    return {
      currency: ctx.currencyCode,
      symbol: ctx.symbol,
      balance,
      kyc: {
        status: ctx.kycStatus,
        level: ctx.kycLevel,
        label: ctx.kycStatus === KycStatus.VERIFIED ? 'Active' : 'Pending',
      },
      vipTier: VIP_TIER_LABELS[ctx.vipLevel] ?? 'Bronze',
      accountStatus: ctx.accountStatus,
      quickSend,
    };
  }

  async getDepositDetails(req: AuthRequest) {
    const { user } = req;
    const userId = user.id;
    const ctx = await this.getUserContext(user);

    this.assertPayEnabled(ctx);

    const [virtualAccount, mobileMoneyAccount] = await Promise.all([
      this.prisma.virtualAccount.findFirst({
        where: { userId, status: VirtualAccountStatus.ACTIVE },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.payoutAccount.findFirst({
        where: {
          userId,
          methodType: PaymentMethodType.MOBILE_MONEY,
          status: GenericStatus.ACTIVE,
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      data: {
        BANK_TRANSFER: virtualAccount
          ? {
              bankName: virtualAccount.bankName,
              accountName: virtualAccount.accountName,
              accountNumber: virtualAccount.accountNumber,
            }
          : null,
        MOBILE_MONEY: mobileMoneyAccount
          ? {
              phonePrefix: mobileMoneyAccount.phonePrefix,
              phoneNumber: mobileMoneyAccount.accountNumber,
              network: mobileMoneyAccount.bankName,
              fullname: mobileMoneyAccount.accountName,
            }
          : null,
      },
    };
  }

  async initiateWithdraw(req: AuthRequest, dto: InitiateWithdrawDto) {
    const { user } = req;
    const userId = user.id;

    const ctx = await this.getUserContext(user);
    this.assertPayEnabled(ctx);

    if (dto.idempotencyKey) {
      const replay = await this.replayWithdrawal(userId, dto);
      if (replay) return replay;
    }
    // B69: let through without the 2-minute slot as a replay, but the first withdrawal was released in between.
    if (req.withdrawalReplayOnly) throw withdrawalReplayGone();

    const payoutAccount = await this.prisma.payoutAccount.findFirst({
      where: {
        id: dto.payoutAccountId,
        userId,
        status: GenericStatus.ACTIVE,
      },
    });

    if (!payoutAccount) {
      throw new NotFoundException('Payout account not found');
    }

    const withdrawMethod = this.resolveWithdrawMethodKey(
      payoutAccount.methodType,
    );
    this.assertWithdrawMethodSupported(ctx.countryCode, withdrawMethod);

    // B127, D-019 (B28.1 F4, B28.2): who the payout is from, always the verified identity (the flag and the KYC name
    // parts, requireVerifiedIdentity: one rule for both rails), resolved before anything is debited, fail closed. A bank
    // payout must also go to an account in that name (D-014 N2, B110).
    const holder: VerifiedName =
      withdrawMethod === 'bank_transfer'
        ? this.bankPayoutHolder(ctx, payoutAccount)
        : requireVerifiedIdentity(
            {
              identityVerified: ctx.identityVerified,
              ...ctx.storedVerifiedNameColumns,
            },
            VERIFY_BEFORE.mobileMoneyPayout,
            { logger: this.logger, userId, action: 'Withdrawal' },
          );

    const amount = parsePayAmount(dto.amount);
    if (
      !amount ||
      !amount.greaterThan(0) ||
      amount.lessThan(ctx.minWithdraw) ||
      amount.greaterThan(ctx.maxWithdraw)
    ) {
      throw new BadRequestException(
        `Amount must be between ${ctx.symbol}${ctx.minWithdraw.toLocaleString()} and ${ctx.symbol}${ctx.maxWithdraw.toLocaleString()}`,
      );
    }

    // Mobile money pays whole units only. Rounding would send a different amount than the one debited.
    if (withdrawMethod === 'mobile_money' && !amount.isInteger()) {
      throw new BadRequestException(
        'Mobile money withdrawals must be a whole amount',
      );
    }

    return this.withdrawToExternal(
      userId,
      ctx,
      amount,
      fiatPercentage(amount, req.platformSettings.fiatWithdrawFeePercent),
      payoutAccount,
      withdrawMethod,
      holder,
      dto,
    );
  }

  /**
   * B32: the withdrawal this key already made, answered as the first request was. Null when the key is new. The same
   * key for another amount or payout account is a client bug, refused rather than guessed at. L1: a withdrawal that
   * failed or was cancelled after it was recorded answers 409 (did not go through), never "initiated", as crypto does.
   */
  private async replayWithdrawal(userId: string, dto: InitiateWithdrawDto) {
    const prior = await this.findByIdempotencyKey(userId, dto.idempotencyKey);
    if (!prior) return null;
    const amount = parsePayAmount(dto.amount);
    if (
      prior.type !== PayTxType.WITHDRAW ||
      !amount?.equals(prior.amount) ||
      prior.payoutAccountId !== dto.payoutAccountId
    ) {
      throw new ConflictException(
        'This request key was already used for a different transaction',
      );
    }
    if (
      prior.status === TransactionStatus.FAILED ||
      prior.status === TransactionStatus.CANCELLED
    ) {
      throw withdrawalReplayFailed();
    }
    return WITHDRAWAL_INITIATED;
  }

  private findByIdempotencyKey(userId: string, idempotencyKey?: string) {
    return idempotencyKey
      ? this.prisma.fiatTransaction.findUnique({
          where: { userId_idempotencyKey: { userId, idempotencyKey } },
        })
      : Promise.resolve(null);
  }

  /** This request lost the race to another with the same key: seen under the lock, or by the unique index. */
  private isIdempotencyRace(error: unknown, idempotencyKey?: string): boolean {
    return (
      !!idempotencyKey &&
      (error instanceof IdempotencyTwinCommitted ||
        (error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'))
    );
  }

  async findRecipient(userId: string, dto: FindRecipientDto) {
    const query = dto.query.trim();
    if (!query) {
      throw new BadRequestException('Search query is required');
    }

    const where = this.buildRecipientSearchWhere(dto.searchBy, query);
    const recipient = await this.prisma.user.findFirst({
      where: {
        ...where,
        id: { not: userId },
        accountStatus: 'ACTIVE',
        deletedAt: null,
      },
      // M1 (B39): only what the send screen shows. Never the recipient's email or phone, even when they were the search.
      select: {
        id: true,
        uid: true,
        username: true,
        firstName: true,
        lastName: true,
        otherName: true,
        profile: {
          select: {
            avatar: true,
            countryCode: true,
            country: true,
            currencyCode: true,
            identityVerified: true,
            ...STORED_VERIFIED_NAME_SELECT,
          },
        },
      },
    });

    if (!recipient) {
      throw new NotFoundException('Recipient not found');
    }

    // D-020 (B192): masked before money moves, typed and verified alike; the send result then names them in full.
    const typed = recipientTypedName(recipient);
    return {
      data: {
        id: recipient.id,
        uid: recipient.uid,
        username: recipient.username,
        // The name the recipient typed (D-013) and (B28.1 F5, additive) the verified KYC name, null before verification,
        // both masked ("Tunde A*** O***"), so lookups cannot harvest names: enough to check who the money reaches.
        firstName: typed.firstName,
        lastName: typed.lastName,
        otherName: typed.otherName,
        // B28.3 (additive): the typed name to show, masked the same way.
        displayName: typed.displayName,
        verifiedName: recipientVerifiedName(recipient.profile),
        avatar: recipient.profile?.avatar ?? null,
        countryCode: recipient.profile?.countryCode ?? null,
        countryName: recipient.profile?.country ?? null,
        flag: null,
        currencyCode: recipient.profile?.currencyCode ?? null,
        currencySymbol: recipient.profile?.currencyCode ?? null,
        isVerified: recipient.profile?.identityVerified ?? false,
        accountType: 'Personal',
      },
    };
  }

  async sendMoney(req: AuthRequest, dto: SendMoneyDto) {
    const { user } = req;
    const userId = user.id;

    const ctx = await this.getUserContext(user);
    this.assertPayEnabled(ctx);

    if (dto.receiverId === userId) {
      throw new BadRequestException('You cannot send money to yourself');
    }

    const amount = parsePayAmount(dto.amount);
    if (!amount?.greaterThan(0)) {
      throw new BadRequestException('Amount must be greater than zero');
    }

    // B39: a repeat of a send already made returns it, before any limit that may have changed since.
    if (dto.idempotencyKey) {
      const replay = await this.replaySend(userId, dto, amount);
      if (replay) return replay;
    }

    const maxSend = Math.min(ctx.maxSend, req.platformSettings.fiatSendMax);
    if (amount.greaterThan(maxSend)) {
      throw new BadRequestException(
        `You can send at most ${ctx.symbol}${maxSend.toLocaleString()} at a time`,
      );
    }

    //TODO - remove platform fee if required - pls ignore this for now
    const platformFee = fiatPercentage(amount, SEND_PLATFORM_FEE_PERCENT);
    const totalDebit = amount.plus(platformFee);
    const currency = ctx.currencyCode;

    // A deleted (soft-deleted) account keeps its row but can no longer use its wallet: never a recipient.
    const recipient = await this.prisma.user.findUnique({
      where: { id: dto.receiverId, deletedAt: null },
      select: {
        ...SEND_RECIPIENT_FIELDS,
        accountStatus: true,
        profile: { select: { currencyCode: true } },
      },
    });

    if (!recipient || recipient.accountStatus !== 'ACTIVE') {
      throw new NotFoundException('Recipient not found');
    }

    // There is no conversion: crediting the same number in another currency would create or destroy money.
    const recipientCurrency = recipient.profile?.currencyCode;
    if (recipientCurrency !== currency) {
      throw new BadRequestException(
        `You can only send ${currency} to members with a ${currency} wallet. This recipient's wallet is in ${recipientCurrency ?? 'another currency'}.`,
      );
    }

    const reference = generateReference('SND');
    const transactionGroupId = generateReference('SND-G');
    const formattedAmount = fiatString(amount);

    let committed: { sendTransactionId: string; receiveTransactionId: string };
    try {
      committed = await this.prisma.$transaction(async (tx) => {
        // Both wallets, in postFiatEntries' order, before the limit check: the sum it reads cannot change until commit.
        await lockFiatWallets(tx, [
          { userId, currency },
          { userId: recipient.id, currency },
        ]);
        // Either account was deleted or restricted after the reads above: re-read under a share lock, which the delete's or
        // freeze's UPDATE waits for (or this waits for it), so money never lands in an account closed in between, nor
        // leaves one frozen in between. Both rows in one statement, in id order: step 4 of the lock order.
        const open = await tx.$queryRaw<{ id: string; fundsLocked: boolean }[]>`
          SELECT id, funds_locked AS "fundsLocked" FROM users
          WHERE id IN (${userId}::uuid, ${recipient.id}::uuid)
            AND deleted_at IS NULL AND account_status = 'ACTIVE'
          ORDER BY id
          FOR SHARE`;
        const sender = open.find(({ id }) => id === userId);
        if (!sender) throw new UnauthorizedException();
        assertFundsNotLocked(sender);
        if (!open.some(({ id }) => id === recipient.id)) {
          throw new NotFoundException('Recipient not found');
        }
        await assertNoTwin(tx, userId, dto.idempotencyKey);
        await assertWithinKycLimits(tx, {
          userId,
          profile: ctx.limitProfile,
          currency,
          amount,
        });

        const sendTransaction = await tx.fiatTransaction.create({
          data: {
            reference,
            idempotencyKey: dto.idempotencyKey ?? null,
            userId,
            type: PayTxType.SEND,
            status: PayTxStatus.COMPLETED,
            method: PayTxMethod.TCX_USER,
            amount,
            totalAmount: totalDebit,
            fee: platformFee,
            transactionGroupId,
            currency,
            description: dto.note ?? 'Member transfer',
            provider: 'TENCOINX',
            providerTransactionId: reference,
            customer: {
              id: recipient.id,
              firstName: recipient.firstName,
              lastName: recipient.lastName,
              otherName: recipient.otherName,
              userName: recipient.username,
            },
            confirmed: true,
            confirmedAt: new Date(),
            counterpartyId: recipient.id,
            counterpartyLabel: recipient.username ?? formatUserName(recipient),
            updatedAt: new Date(),
          },
        });

        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.FIAT_TRANSFER_SENT,
          // B197 (B28.3): the username, or the name masked as another member sees it; never a full name.
          description: `Sent ${formattedAmount} ${currency} to ${recipient.username ?? maskedTypedDisplayName(recipient) ?? 'a member'}`,
          meta: { reference, transactionId: sendTransaction.id },
        });

        /**
         * Recipient record updates
         */

        const recipientTransaction = await tx.fiatTransaction.create({
          data: {
            reference: `${reference}-RCV`,
            userId: recipient.id,
            type: PayTxType.RECEIVE,
            status: PayTxStatus.COMPLETED,
            method: PayTxMethod.TCX_USER,
            amount,
            totalAmount: amount,
            fee: 0,
            currency,
            description: dto.note ?? 'Member transfer received',
            transactionGroupId,
            provider: 'TENCOINX',
            providerTransactionId: reference,
            customer: {
              id: ctx.userId,
              firstName: ctx.firstName,
              lastName: ctx.lastName,
              otherName: ctx.otherName,
              userName: ctx.username,
            },
            counterpartyId: userId,
            counterpartyLabel: ctx.username ?? ctx.displayName,
            updatedAt: new Date(),
          },
        });

        await postFiatEntries(tx, [
          {
            userId,
            currency,
            direction: 'debit',
            amount: totalDebit,
            source: PayTxType.SEND,
            transactionId: sendTransaction.id,
            transactionGroupId,
            reference,
            description: dto.note ?? 'Member transfer',
          },
          {
            userId: recipient.id,
            currency,
            direction: 'credit',
            amount,
            source: PayTxType.RECEIVE,
            transactionId: recipientTransaction.id,
            transactionGroupId,
            reference,
            description: dto.note ?? 'Member transfer',
          },
        ]);

        return {
          sendTransactionId: sendTransaction.id,
          receiveTransactionId: recipientTransaction.id,
        };
      });
    } catch (error) {
      if (this.isIdempotencyRace(error, dto.idempotencyKey)) {
        const replay = await this.replaySend(userId, dto, amount);
        if (replay) return replay;
      }
      throw error;
    }
    const { sendTransactionId, receiveTransactionId } = committed;

    // After the commit: a rolled-back send announces nothing.
    await Promise.all([
      bestEffort(this.logger, `Saving beneficiary for ${reference}`, () =>
        this.saveSendBeneficiary(userId, recipient),
      ),
      bestEffort(this.logger, `Sender notification for ${reference}`, () =>
        this.notifications.notify({
          kind: 'send.completed',
          userId,
          fiatTransactionId: sendTransactionId,
        }),
      ),
      bestEffort(this.logger, `Recipient notification for ${reference}`, () =>
        this.notifications.notify({
          kind: 'receive.completed',
          userId: recipient.id,
          fiatTransactionId: receiveTransactionId,
        }),
      ),
    ]);

    return sendResponse(reference, amount, recipient);
  }

  /** B39: the send this key already made, in the first answer's shape; null when the key is new. */
  private async replaySend(
    userId: string,
    dto: SendMoneyDto,
    amount: Prisma.Decimal,
  ) {
    const prior = await this.findByIdempotencyKey(userId, dto.idempotencyKey);
    if (!prior) return null;
    if (
      prior.type !== PayTxType.SEND ||
      !prior.amount.equals(amount) ||
      prior.counterpartyId !== dto.receiverId
    ) {
      throw new ConflictException(
        'This request key was already used for a different transaction',
      );
    }
    const recipient = await this.prisma.user.findUnique({
      where: { id: dto.receiverId },
      select: SEND_RECIPIENT_FIELDS,
    });
    if (!recipient) throw new NotFoundException('Recipient not found');
    return sendResponse(prior.reference, prior.amount, recipient);
  }

  async getBeneficiaries(userId: string) {
    // One query: each TCX user beneficiary's verified name comes with it (a join), never one lookup per row.
    const beneficiaries = await this.prisma.beneficiary.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        tcxUser: {
          select: { profile: { select: STORED_VERIFIED_NAME_SELECT } },
        },
      },
    });

    return {
      data: beneficiaries.map((item) => ({
        id: item.id,
        type: item.beneficiaryType,
        nickname: item.nickname,
        bankName: item.bankName,
        accountNumber: item.accountNumber,
        accountName: item.accountName,
        momoNumber: item.momoNumber,
        momoProvider: item.momoProvider,
        tcxUsername: item.tcxUsername,
        tcxUserId: item.tcxUserId,
        // B28.1 F5 (additive): a TCX user's verified KYC name, masked (D-020); null for bank and mobile money
        // beneficiaries, and before the user is verified. `nickname` is the full typed name: only a completed send saves a
        // TCX user (saveSendBeneficiary), and no route lets a customer add one.
        verifiedName: recipientVerifiedName(item.tcxUser?.profile),
        createdAt: item.createdAt,
      })),
    };
  }

  /** Start of the current week (Monday), month or year, in UTC like every stored timestamp. */
  private getPeriodStartDate(period?: string): Date | null {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    switch (period) {
      case 'week': {
        const daysSinceMonday = (now.getUTCDay() + 6) % 7;
        return new Date(
          Date.UTC(year, month, now.getUTCDate() - daysSinceMonday),
        );
      }
      case 'month':
        return new Date(Date.UTC(year, month, 1));
      case 'year':
        return new Date(Date.UTC(year, 0, 1));
      default:
        return null;
    }
  }

  async getTransactions(
    req: AuthRequest,
    query: TransactionHistoryQueryDto = {},
  ) {
    const { user } = req;
    const userId = user.id;

    const ctx = await this.getUserContext(user);
    const limit = Math.min(query.limit ?? 10, 100);

    const where: Prisma.FiatTransactionWhereInput = { userId };
    const periodStart = this.getPeriodStartDate(query.period);
    if (periodStart) {
      where.createdAt = { gte: periodStart };
    }

    if (query.type) where.type = query.type;
    if (query.status && query.status !== 'all') {
      const status = query.status.toUpperCase();
      if (!isTransactionStatus(status)) {
        throw new BadRequestException('Unknown transaction status');
      }
      where.status = status;
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { reference: containsIgnoreCase(q) },
        { description: containsIgnoreCase(q) },
        { counterpartyLabel: containsIgnoreCase(q) },
      ];
    }

    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * limit;

    const periodWhere: Prisma.FiatTransactionWhereInput = {
      userId,
      ...(periodStart ? { createdAt: { gte: periodStart } } : {}),
    };

    // One row per type and status instead of every transaction in the period: O(1) rows back, whatever the history size.
    const [transactions, total, periodTotals] = await Promise.all([
      this.prisma.fiatTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
      }),
      this.prisma.fiatTransaction.count({ where }),
      this.prisma.fiatTransaction.groupBy({
        by: ['type', 'status'],
        where: periodWhere,
        _sum: { amount: true, totalAmount: true, recoveredAmount: true },
        _count: { _all: true },
      }),
    ]);

    let totalSent = new Prisma.Decimal(0);
    let totalReceived = new Prisma.Decimal(0);
    let txCount = 0;
    for (const group of periodTotals) {
      txCount += group._count._all;
      if (!SETTLED_OR_OPEN.has(group.status)) {
        totalSent = totalSent.plus(group._sum.recoveredAmount ?? 0);
        continue;
      }
      // What moved the wallet (walletEffect): debits by totalAmount, credits by amount (L4).
      if (OUTGOING_TYPES.has(group.type)) {
        totalSent = totalSent.plus(group._sum.totalAmount ?? 0);
      } else {
        totalReceived = totalReceived.plus(group._sum.amount ?? 0);
      }
    }

    const items = transactions.map((tx) =>
      formatTransactionHistoryItem(tx, ctx.symbol),
    );

    return {
      data: {
        currency: ctx.currencyCode,
        symbol: ctx.symbol,
        items,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        // Numbers, as the app expects; summed exactly as decimals first.
        analytics: {
          totalSent: totalSent.toNumber(),
          totalReceived: totalReceived.toNumber(),
          netFlow: totalReceived.minus(totalSent).toNumber(),
          txCount,
        },
      },
    };
  }

  async getTransactionByReference(req: AuthRequest, reference: string) {
    const { user } = req;
    const userId = user.id;

    const ctx = await this.getUserContext(user);

    const transaction = await this.prisma.fiatTransaction.findFirst({
      where: { userId, reference },
    });

    if (!transaction) {
      throw new NotFoundException('Transaction not found');
    }

    return {
      data: formatTransactionHistoryItem(transaction, ctx.symbol),
    };
  }

  /**
   * The withdrawal and its debit are committed before the provider is called, so the money is held whatever happens next.
   * Only a definite refusal returns it. After a timeout or an unclear answer the withdrawal stays PROCESSING, because the
   * payout may still go through: the transfer webhook closes it.
   */
  private async withdrawToExternal(
    userId: string,
    ctx: PayUserContext,
    amount: Prisma.Decimal,
    fee: Prisma.Decimal,
    payoutAccount: PayoutAccountRecord,
    withdrawMethod: WithdrawMethodKey,
    holder: VerifiedName,
    dto: InitiateWithdrawDto,
  ) {
    if (withdrawMethod === 'bank_transfer' && !payoutAccount.bankCode?.trim()) {
      throw new BadRequestException(
        'Payout account is missing a bank code required for transfer',
      );
    }

    // Before the debit: with no keys configured this refuses (503) and nothing is held.
    const providerAccount = await nothingDoneOn503(() =>
      this.flutterWave.accountFingerprint(),
    );
    let withdrawal: FiatTransaction;
    try {
      withdrawal = await this.recordWithdrawal(
        userId,
        ctx,
        amount,
        fee,
        payoutAccount,
        withdrawMethod,
        providerAccount,
        dto.idempotencyKey,
      );
    } catch (error) {
      // Another request with this key recorded it first; only that one pays out.
      if (this.isIdempotencyRace(error, dto.idempotencyKey)) {
        const replay = await this.replayWithdrawal(userId, dto);
        if (replay) return replay;
      }
      throw error;
    }
    const { reference } = withdrawal;

    try {
      const transfer = await this.submitPayout(
        withdrawal,
        providerAccount,
        ctx,
        payoutAccount,
        withdrawMethod,
        holder,
      );

      await bestEffort(
        this.logger,
        `Saving the provider answer for ${reference}`,
        () =>
          this.prisma.fiatTransaction.updateMany({
            // The webhook can arrive first; keep what it saved.
            where: { id: withdrawal.id, confirmedAt: null },
            data: {
              providerTransactionId: String(transfer.id),
              metaData: transfer,
            },
          }),
      );
    } catch (error) {
      if (error instanceof ProviderRejectedException) {
        this.logger.warn(`Payout ${reference} refused: ${redactForLog(error)}`);
        await settleFiatWithdrawal(this.prisma, withdrawal, {
          result: 'failed',
          message: error.message,
        });
        // Nothing was sent: free the key, so a retry with it is a new attempt rather than a replay of this refusal.
        if (dto.idempotencyKey) {
          await this.prisma.fiatTransaction.updateMany({
            where: { id: withdrawal.id, status: TransactionStatus.FAILED },
            data: { idempotencyKey: null },
          });
        }
        throw error;
      }
      this.logger.error(
        `Payout ${reference} has no clear result, left PROCESSING: ${redactForLog(error)}`,
      );
    }

    // The 2-minute limit was claimed by WithdrawalRateLimitInterceptor before this ran; nothing to record here.
    await bestEffort(
      this.logger,
      `Withdrawal notification for ${reference}`,
      () =>
        this.notifications.notify({
          kind: 'withdraw.initiated',
          userId,
          fiatTransactionId: withdrawal.id,
        }),
    );

    return WITHDRAWAL_INITIATED;
  }

  private recordWithdrawal(
    userId: string,
    ctx: PayUserContext,
    amount: Prisma.Decimal,
    fee: Prisma.Decimal,
    payoutAccount: PayoutAccountRecord,
    withdrawMethod: WithdrawMethodKey,
    providerAccount: string,
    idempotencyKey: string | undefined,
  ): Promise<FiatTransaction> {
    const reference = generateReference('WDR');
    const transactionGroupId = generateReference('TCX');
    const totalDebit = amount.plus(fee);
    const counterpartyLabel = `${payoutAccount.bankName} ${maskAccountNumber(payoutAccount.accountNumber)}`;
    const description = `${WITHDRAW_METHODS[withdrawMethod].label} withdrawal`;

    return this.prisma.$transaction(async (tx) => {
      // The lock postFiatEntries takes below, taken first so the limit sum cannot change before the debit commits.
      await lockFiatWallets(tx, [{ userId, currency: ctx.currencyCode }]);
      await assertFundsMovable(tx, userId);
      await assertNoTwin(tx, userId, idempotencyKey);
      await assertWithinKycLimits(tx, {
        userId,
        profile: ctx.limitProfile,
        currency: ctx.currencyCode,
        amount,
      });

      const withdrawal = await tx.fiatTransaction.create({
        data: {
          reference,
          idempotencyKey: idempotencyKey ?? null,
          userId,
          type: PayTxType.WITHDRAW,
          status: PayTxStatus.PROCESSING,
          method: this.mapWithdrawMethod(withdrawMethod),
          amount,
          totalAmount: totalDebit,
          fee,
          currency: ctx.currencyCode,
          description,
          payoutAccountId: payoutAccount.id,
          transactionGroupId,
          counterpartyLabel,
          provider: 'flutterWave',
          providerAccount,
          customer: {
            id: ctx.userId,
            firstName: ctx.firstName,
            lastName: ctx.lastName,
            otherName: ctx.otherName,
            userName: ctx.username,
          },
        },
      });

      await postFiatEntries(tx, [
        {
          userId,
          currency: ctx.currencyCode,
          direction: 'debit',
          amount: totalDebit,
          source: PayTxType.WITHDRAW,
          transactionId: withdrawal.id,
          transactionGroupId,
          reference,
          description,
        },
      ]);

      await logUserActivity(tx, {
        userId,
        action: USER_ACTIVITY.FIAT_WITHDRAWAL_REQUESTED,
        description: `Withdrawal of ${fiatString(amount)} ${ctx.currencyCode} to ${counterpartyLabel}`,
        meta: { reference, transactionId: withdrawal.id },
      });

      return withdrawal;
    });
  }

  private submitPayout(
    withdrawal: FiatTransaction,
    providerAccount: string,
    ctx: PayUserContext,
    payoutAccount: PayoutAccountRecord,
    withdrawMethod: WithdrawMethodKey,
    holder: VerifiedName,
  ): Promise<FlutterWaveTransferResult> {
    // The Decimal itself (B46): FlutterWaveService turns it into the request number exactly, or refuses unsent.
    const { reference, currency, amount } = withdrawal;
    const narration = `TenCoinX ${WITHDRAW_METHODS[withdrawMethod].label} withdrawal`;

    if (withdrawMethod === 'bank_transfer') {
      return this.flutterWave.initiateTransfer({
        reference,
        providerAccount,
        amount,
        currency,
        beneficiaryName: payoutAccount.accountName,
        narration,
        type: FlutterWavePaymentMethodType.BANK_TRANSFER,
        accountNumber: payoutAccount.accountNumber,
        countryCode: ctx.countryCode,
        bankCode: payoutAccount.bankCode,
        mobileMoneyProvider: payoutAccount.bankName,
        senderName: holder.full,
        senderCountry: ctx.countryCode,
        senderMobile: ctx.phone ?? payoutAccount.accountNumber,
      });
    }

    return this.flutterWave.initiateDirectMobileMoneyTransfer({
      reference,
      providerAccount,
      amount,
      currency,
      narration,
      destinationCurrency: currency,
      firstName: holder.first,
      lastName: [holder.middle, holder.last].filter(Boolean).join(' '),
      network: payoutAccount.bankName,
      phoneNumber: payoutAccount.accountNumber,
      countryCode: ctx.countryCode,
    });
  }

  private async saveSendBeneficiary(
    userId: string,
    recipient: {
      id: string;
      username: string | null;
      firstName: string;
      lastName: string;
      otherName: string | null;
    },
  ) {
    const existing = await this.prisma.beneficiary.findFirst({
      where: {
        userId,
        beneficiaryType: BeneficiaryType.TCX_USER,
        tcxUserId: recipient.id,
      },
    });

    if (existing) {
      return existing;
    }

    return this.prisma.beneficiary.create({
      data: {
        userId,
        beneficiaryType: BeneficiaryType.TCX_USER,
        tcxUserId: recipient.id,
        tcxUsername: recipient.username,
        nickname: formatUserName(recipient),
        isVerified: true,
      },
    });
  }

  private async getQuickSendContacts(userId: string) {
    const recent = await this.prisma.fiatTransaction.findMany({
      where: {
        userId,
        type: { in: [PayTxType.SEND, PayTxType.RECEIVE] },
        counterpartyId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: { counterpartyId: true, counterpartyLabel: true },
    });

    const uniqueIds = [
      ...new Set(
        recent
          .map((item) => item.counterpartyId)
          .filter((id): id is string => Boolean(id)),
      ),
    ].slice(0, 6);

    if (!uniqueIds.length) {
      return [];
    }

    const users = await this.prisma.user.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        username: true,
        firstName: true,
        lastName: true,
        otherName: true,
        profile: { select: { avatar: true } },
      },
    });

    return users.map((user) => ({
      id: user.id,
      name: user.firstName,
      username: user.username ? `@${user.username}` : null,
      avatar: user.profile?.avatar ?? null,
    }));
  }

  private buildRecipientSearchWhere(
    searchBy: RecipientSearchKey,
    query: string,
  ) {
    switch (searchBy) {
      case 'email':
        return { email: equalsIgnoreCase(query) };
      case 'phone':
        // B28.2 N2: only a VERIFIED phone names its owner (unverified numbers may be shared, or squatted), and the
        // partial unique index users_verified_phone_key makes the match unique. The query is read in the stored form
        // (e164Digits: "+254 0712 345 678" finds 254712345678); anything else is compared as typed and finds nothing.
        return { phone: e164Digits(query) ?? query, phoneVerified: true };
      case 'uid':
        return { uid: equalsIgnoreCase(query) };
      case 'username':
      default:
        return {
          username: equalsIgnoreCase(query.replace(/^@/, '')),
        };
    }
  }

  private mapWithdrawMethod(method: WithdrawMethodKey): PayTxMethod {
    switch (method) {
      case 'bank_transfer':
        return PayTxMethod.BANK_TRANSFER;
      case 'mobile_money':
        return PayTxMethod.MOBILE_MONEY;
      default:
        return PayTxMethod.BANK_TRANSFER;
    }
  }

  /**
   * B110: a bank withdrawal pays only an account in the customer's verified (KYC) name, by the one shared rule
   * (namesMatch). Checked at withdrawal time, not only when the account was added, so an account added before the rule
   * (or under an older, looser one) cannot be paid until it passes; the stored name is the one the bank resolved when
   * the account was added. Refused before anything is debited.
   *
   * B28.2: the verified identity is read by requireVerifiedIdentity, the rule every other identity-bound action uses
   * (D-019): the verified flag AND readable name parts. A name without the flag (B118: an approval that was later
   * undone, or written by hand) is refused like no name. Returns the holder's name. O(length), no query: the context
   * already holds the profile.
   */
  private bankPayoutHolder(
    ctx: PayUserContext,
    payoutAccount: PayoutAccountRecord,
  ): VerifiedName {
    const verifiedName = requireVerifiedIdentity(
      {
        identityVerified: ctx.identityVerified,
        ...ctx.storedVerifiedNameColumns,
      },
      // N2 (decided, D-014: bank payouts need a verified identity). Shipped apps show this message as sent
      // (services/api.ts throws body.message).
      'Verify your identity before withdrawing to a bank account',
      { logger: this.logger, userId: ctx.userId, action: 'Withdrawal' },
    );
    if (!namesMatch(verifiedName, payoutAccount.accountName)) {
      this.logger.warn(
        `Withdrawal refused for user ${ctx.userId}: payout account ${payoutAccount.id} is not in the verified name`,
      );
      throw new BadRequestException(BANK_ACCOUNT_NAME_MISMATCH);
    }
    return verifiedName;
  }

  private resolveWithdrawMethodKey(
    methodType: string | undefined,
  ): WithdrawMethodKey {
    switch (methodType) {
      case PaymentMethodType.BANK_TRANSFER:
      case 'BANK_TRANSFER':
        return 'bank_transfer';
      case PaymentMethodType.MOBILE_MONEY:
      case 'MOBILE_MONEY':
        return 'mobile_money';
      default:
        throw new BadRequestException(
          'This payout account cannot be used for withdrawals',
        );
    }
  }

  private assertDepositMethodSupported(
    countryCode: string,
    method: DepositMethodKey,
  ): void {
    switch (method) {
      // case 'virtual_account':
      //   if (!this.flutterWave.supportsVirtualAccount(countryCode)) {
      //     throw new BadRequestException(
      //       'Virtual account deposits are not supported in your country via FlutterWave',
      //     );
      //   }
      //   break;
      case 'mobile_money':
        if (!this.flutterWave.supportsMobileMoney(countryCode)) {
          throw new BadRequestException(
            'Mobile money deposits are not supported in your country via FlutterWave',
          );
        }
        break;
      case 'bank_transfer':
        break;
    }
  }

  private assertWithdrawMethodSupported(
    countryCode: string,
    method: WithdrawMethodKey,
  ): void {
    if (
      method === 'mobile_money' &&
      !this.flutterWave.supportsMobileMoney(countryCode)
    ) {
      throw new BadRequestException(
        'Mobile money withdrawals are not supported in your country via FlutterWave',
      );
    }
  }

  private assertPayEnabled(ctx: PayUserContext) {
    assertFundsNotLocked(ctx);

    if (ctx.accountStatus !== 'ACTIVE') {
      throw new ForbiddenException('Your account is not active');
    }
  }

  private async tryProvision(label: string, provision: () => Promise<unknown>) {
    try {
      await provision();
    } catch (error) {
      this.logger.warn(
        `Skipped ${label} provisioning: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async getUserContext(user: User): Promise<PayUserContext> {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId: user.id },
    });

    if (!profile) {
      throw new NotFoundException('User profile not found');
    }

    const currencyCode = profile.currencyCode ?? 'NGN';
    const countryCode = profile.countryCode ?? 'NG';

    const fiatConfig = await findProfileFiatConfig(this.prisma, profile);

    return {
      userId: user.id,
      currencyCode,
      countryCode,
      symbol: fiatConfig?.symbol ?? '₦',
      minDeposit: fiatConfig?.minDeposit ?? 500,
      maxDeposit: fiatConfig?.maxDeposit ?? 5_000_000,
      minWithdraw: fiatConfig?.minWithdraw ?? 1000,
      maxWithdraw: fiatConfig?.maxWithdraw ?? 2_000_000,
      maxSend: fiatConfig?.maxSend ?? fiatConfig?.maxWithdraw ?? 2_000_000,
      limitProfile: {
        kycTierId: profile.kycTierId,
        fiatCurrencyConfigId: profile.fiatCurrencyConfigId,
        countryCode: profile.countryCode,
      },
      kycStatus: profile.kycStatus,
      kycLevel: profile.kycLevel,
      vipLevel: profile.vipLevel,
      accountStatus: user.accountStatus,
      fundsLocked: user.fundsLocked,
      displayName: formatUserName(user),
      firstName: user.firstName,
      lastName: user.lastName,
      otherName: user.otherName,
      storedVerifiedNameColumns: {
        identityVerifiedName: profile.identityVerifiedName,
        identityVerifiedFirstName: profile.identityVerifiedFirstName,
        identityVerifiedMiddleName: profile.identityVerifiedMiddleName,
        identityVerifiedLastName: profile.identityVerifiedLastName,
      },
      username: user.username,
      phone: user.phone,
      identityVerified: profile.identityVerified ?? false,
      hasVirtualAccount: profile.hasVirtualAccount ?? false,
      hasMobileMoneyAccount: profile.hasMobileMoneyAccount ?? false,
    };
  }
}
