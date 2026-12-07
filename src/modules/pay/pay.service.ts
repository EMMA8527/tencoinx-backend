import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  BeneficiaryType,
  GenericStatus,
  KycStatus,
  PaymentMethodType,
  User,
  VirtualAccountStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import { WalletTransactionRecord } from '../../common/types/pay-delegates.types';
import { PayoutAccountRecord } from '../../common/types/payout-account-delegate.types';
import {
  addMoney,
  formatMoney,
  generateReference,
  isWithinRange,
  maskAccountNumber,
  multiplyMoney,
  parseMoney,
  subtractMoney,
} from '../../utils/money.util';
import {
  DepositMethodKey,
  RecipientSearchKey,
  SEND_PLATFORM_FEE_PERCENT,
  VIP_TIER_LABELS,
  WITHDRAW_METHODS,
  WithdrawMethodKey,
} from './constants/pay.constants';
import {
  PayTxMethod,
  PayTxStatus,
  PayTxType,
} from './constants/pay.enums';
import {
  formatTransactionHistoryItem,
} from './utils/transaction-history.util';
import {
  FindRecipientDto,
  InitiateWithdrawDto,
  SendMoneyDto,
  TransactionHistoryQueryDto,
} from './dto/pay.dto';
import { NotificationService } from '../../services/notification/notification.service';
import { ProfileService } from '../profile/profile.service';
import { WithdrawalRateLimitService } from '../../common/interceptor/withdrawal-rate-limit.service';
import { AuthRequest } from 'src/common/types/guards.types';
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import { FlutterWavePaymentMethodType } from 'src/services/flutterwave/flutterwave.types';
import { formatUserName } from '../../utils/user-name.util';

type PayUserContext = {
  userId: string;
  currencyCode: string;
  countryCode: string;
  symbol: string;
  minDeposit: number;
  maxDeposit: number;
  minWithdraw: number;
  maxWithdraw: number;
  kycStatus: KycStatus;
  kycLevel: number;
  vipLevel: number;
  accountStatus: string;
  fundsLocked: boolean;
  displayName: string;
  firstName: string;
  lastName: string;
  otherName: string | null;
  username: string | null;
  hasVirtualAccount: boolean;
  hasMobileMoneyAccount: boolean;
  identityVerified: boolean;
};

@Injectable()
export class PayService {
  private readonly logger = new Logger(PayService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterWave: FlutterWaveService,
    private readonly notifications: NotificationService,
    private readonly profileService: ProfileService,
    private readonly withdrawalRateLimit: WithdrawalRateLimitService,
  ) { }

  /** Fiat side of the user overview; also provisions deposit accounts for verified users. */
  async getFiatOverview(req: AuthRequest) {
    const { user } = req;
    const userId = user.id;
    const ctx = await this.getUserContext(user);
    const wallet = await this.getFiatWallet(userId, ctx.currencyCode);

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
      balance: wallet.balance,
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

  async getFiatBalance(userId: string, currency: string): Promise<string> {
    return (await this.getFiatWallet(userId, currency)).balance;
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

    const withdrawMethod = this.resolveWithdrawMethodKey(payoutAccount.methodType);
    this.assertWithdrawMethodSupported(ctx.countryCode, withdrawMethod);

    if (
      !isWithinRange(dto.amount, ctx.minWithdraw, ctx.maxWithdraw)
    ) {
      throw new BadRequestException(
        `Amount must be between ${ctx.symbol}${ctx.minWithdraw.toLocaleString()} and ${ctx.symbol}${ctx.maxWithdraw.toLocaleString()}`,
      );
    }

    const wallet = await this.getFiatWallet(userId, ctx.currencyCode);
    const spendableBalance = wallet.balance;

    const amount = parseMoney(dto.amount);
    const feePercent = req.platformSettings.fiatWithdrawFeePercent;
    const fee = parseMoney(multiplyMoney(amount, feePercent));
    const totalDebit = amount + fee;

    if (parseMoney(spendableBalance) < totalDebit) {
      throw new BadRequestException('Insufficient wallet balance');
    }

    return this.withdrawToExternal(
      userId,
      ctx,
      amount,
      fee,
      payoutAccount,
      withdrawMethod,
      spendableBalance,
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
      },
      select: {
        id: true,
        uid: true,
        username: true,
        firstName: true,
        lastName: true,
        otherName: true,
        email: true,
        phone: true,
        profile: {
          select: {
            avatar: true,
            countryCode: true,
            country: true,
            defaultCurrency: true,
            currencyCode: true,
            kycStatus: true,
            kycLevel: true,
            vipLevel: true,
            identityVerified: true
          }
        },
      },
    });

    if (!recipient) {
      throw new NotFoundException('Recipient not found');
    }

    return {
      data: {
        id: recipient.id,
        uid: recipient.uid,
        username: recipient.username,
        firstName: recipient.firstName,
        lastName: recipient.lastName,
        otherName: recipient.otherName,
        email: recipient.email,
        phone: recipient.phone ?? null,
        avatar: recipient.profile?.avatar ?? null,
        countryCode: recipient.profile?.countryCode ?? null,
        countryName: recipient.profile?.country ?? null,
        flag: null,
        currencyCode: recipient.profile?.currencyCode ?? null,
        currencySymbol: recipient.profile?.currencyCode ?? null,
        isVerified: recipient.profile?.identityVerified,
        accountType: "Personal",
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

    const amount = parseMoney(dto.amount);
    if (amount <= 0) {
      throw new BadRequestException('Amount must be greater than zero');
    }

    //TODO - remove platform fee if required - pls ignore this for now
    const platformFee = parseMoney(
      multiplyMoney(amount, SEND_PLATFORM_FEE_PERCENT),
    );
    const totalDebit = amount + platformFee;

    const senderWallet = await this.getFiatWallet(userId, ctx.currencyCode);
    const spendableBalance = senderWallet.balance;

    if (parseMoney(spendableBalance) < totalDebit) {
      throw new BadRequestException('Insufficient wallet balance');
    }

    const recipient = await this.prisma.user.findUnique({
      where: { id: dto.receiverId },
      select: {
        id: true,
        username: true,
        firstName: true,
        lastName: true,
        otherName: true,
        accountStatus: true,
        profile: { select: { currencyCode: true } },
      },
    });

    if (!recipient || recipient.accountStatus !== 'ACTIVE') {
      throw new NotFoundException('Recipient not found');
    }

    const recipientCurrency = recipient.profile?.currencyCode ?? ctx.currencyCode;

    const reference = generateReference('SND');
    const transactionGroupId = generateReference('SND-G');
    const formattedAmount = formatMoney(amount);
    const formattedFee = formatMoney(platformFee);
    const formattedTotalDebit = formatMoney(totalDebit);

    const recipientWallet = await this.getFiatWallet(recipient.id, recipientCurrency);
    const recipientSpendableBalance = recipientWallet.balance;

    await this.prisma.$transaction(async (tx) => {

      const sendAfterBalance = subtractMoney(
        spendableBalance,
        formattedTotalDebit,
      );
      const recipientAfterBalance = addMoney(
        recipientSpendableBalance,
        formattedAmount,
      );

      const sendTransaction = await tx.fiatTransaction.create({
        data: {
          reference,
          userId,
          type: PayTxType.SEND,
          status: PayTxStatus.COMPLETED,
          method: PayTxMethod.TCX_USER,
          amount: formattedAmount,
          totalAmount: formattedTotalDebit,
          fee: formattedFee,
          transactionGroupId,
          currency: ctx.currencyCode,
          description: dto.note ?? 'Member transfer',
          provider: "TENCOINX",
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
          updateAt: new Date(),
        },
      });

      await logUserActivity(tx, {
        userId,
        action: USER_ACTIVITY.FIAT_TRANSFER_SENT,
        description: `Sent ${formattedAmount} ${ctx.currencyCode} to ${recipient.username ?? formatUserName(recipient)}`,
        meta: { reference, transactionId: sendTransaction.id },
      });

      // Create sender balance history
      await tx.fiatBalanceHistory.create({
        data: {
          userId,
          amount: String(totalDebit),
          rawAmount: String(totalDebit),
          currency: ctx.currencyCode,
          decimals: 2,
          beforeBalance: spendableBalance,
          afterBalance: sendAfterBalance,
          transactionSource: PayTxType.SEND,
          transactionId: sendTransaction.id,
          transactionGroupId,
          description: dto.note ?? 'Member transfer',
          metaData: {
            transactionId: sendTransaction.id,
            transactionGroupId: reference,
          },
        },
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
          amount: formattedAmount,
          totalAmount: formattedAmount,
          fee: '0.00',
          currency: recipientCurrency,
          description: dto.note ?? 'Member transfer received',
          transactionGroupId,
          provider: "TENCOINX",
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
          updateAt: new Date(),
          metaData: dto as any,
        },
      });

      await tx.fiatBalanceHistory.create({
        data: {
          userId: recipient.id,
          amount: String(amount),
          rawAmount: String(amount),
          currency: recipientCurrency,
          decimals: 2,
          beforeBalance: recipientSpendableBalance,
          afterBalance: recipientAfterBalance,
          transactionSource: PayTxType.RECEIVE,
          transactionId: recipientTransaction.id,
          transactionGroupId,
          description: dto.note ?? 'Member transfer',
          metaData: {
            transactionId: recipientTransaction.id,
            transactionGroupId: reference,
          },
        },
      });

    });

    await this.saveSendBeneficiary(userId, recipient);

    const senderLabel = recipient.username
      ? `@${recipient.username}`
      : formatUserName(recipient);
    const receiverLabel = ctx.username ? `@${ctx.username}` : ctx.displayName;

    await Promise.all([
      this.notifications.notifyMoneySent({
        userId,
        amount: formattedAmount,
        currency: ctx.currencyCode,
        reference,
        counterpartyLabel: senderLabel,
      }),
      this.notifications.notifyMoneyReceived({
        userId: recipient.id,
        amount: formattedAmount,
        currency: recipientCurrency,
        reference: `${reference}-RCV`,
        counterpartyLabel: receiverLabel,
      }),
    ]);

    return {
      message: 'Transfer completed successfully',
      data: {
        reference,
        amount: formattedAmount,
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

  async getBeneficiaries(userId: string) {
    const beneficiaries = await this.prisma.beneficiary.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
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
        createdAt: item.createdAt,
      })),
    };
  }

  private getPeriodStartDate(period?: string): Date | null {
    if (!period || period === 'all') return null;
    const now = new Date();
    if (period === 'week') {
      const start = new Date(now);
      const day = start.getDay();
      const daysSinceMonday = day === 0 ? 6 : day - 1;
      start.setDate(start.getDate() - daysSinceMonday);
      start.setHours(0, 0, 0, 0);
      return start;
    }
    if (period === 'month') {
      return new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);
    }
    if (period === 'year') {
      return new Date(now.getFullYear(), 0, 1, 0, 0, 0);
    }
    return null;
  }

  async getTransactions(req: AuthRequest, query: TransactionHistoryQueryDto = {}) {
    const { user } = req;
    const userId = user.id;

    const ctx = await this.getUserContext(user);
    const limit = Math.min(query.limit ?? 10, 100);

    const where: any = { userId };
    const periodStart = this.getPeriodStartDate(query.period);
    if (periodStart) {
      where.createdAt = { gte: periodStart };
    }

    if (query.type) where.type = query.type;
    if (query.status && query.status !== 'all') {
      where.status = query.status.toUpperCase();
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { reference: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
        { note: { contains: q, mode: 'insensitive' } },
        { senderLabel: { contains: q, mode: 'insensitive' } },
        { counterpartyLabel: { contains: q, mode: 'insensitive' } },
      ];
    }

    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * limit;

    const [transactions, total, allPeriodTxs] = await Promise.all([
      this.prisma.fiatTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
      }),
      this.prisma.fiatTransaction.count({ where }),
      this.prisma.fiatTransaction.findMany({
        where: {
          userId,
          ...(periodStart ? { createdAt: { gte: periodStart } } : {}),
        },
        select: {
          totalAmount: true,
          amount: true,
          type: true,
          status: true,
        },
      }),
    ]);

    let totalSent = 0;
    let totalReceived = 0;
    for (const tx of allPeriodTxs) {
      const amt = Math.abs(parseFloat(tx.totalAmount || tx.amount || '0')) || 0;
      const isOutgoing = tx.type === 'WITHDRAW' || tx.type === 'SEND';
      if (isOutgoing) {
        totalSent += amt;
      } else {
        totalReceived += amt;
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
        analytics: {
          totalSent,
          totalReceived,
          netFlow: totalReceived - totalSent,
          txCount: allPeriodTxs.length,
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

  private async withdrawToExternal(
    userId: string,
    ctx: PayUserContext,
    amount: number,
    fee: number,
    payoutAccount: PayoutAccountRecord,
    withdrawMethod: WithdrawMethodKey,
    spendableBalance: string,
  ) {

    const wallet = await this.getFiatWallet(userId, ctx.currencyCode);

    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }

    if (withdrawMethod === 'bank_transfer' && !payoutAccount.bankCode?.trim()
    ) {
      throw new BadRequestException(
        'Payout account is missing a bank code required for transfer',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        firstName: true,
        lastName: true,
        otherName: true,
        phone: true,
      },
    });

    const totalDebit = amount + fee;
    const formattedAmount = formatMoney(amount);
    const formattedFee = formatMoney(fee);
    const formattedTotal = formatMoney(totalDebit);
    const reference = generateReference('WDR');
    const transactionGroupId = generateReference('TCX');
    const method = this.mapWithdrawMethod(withdrawMethod);
    const counterpartyLabel = `${payoutAccount.bankName} ${maskAccountNumber(payoutAccount.accountNumber)}`;
    const countryCode = ctx.countryCode;

    let transaction: WalletTransactionRecord | {} = {}

    const firstName = user?.firstName ?? ctx.displayName;
    const lastName = [user?.otherName, user?.lastName]
      .filter(Boolean)
      .join(' ');

    try {

      let transfer: any = {};

      if (withdrawMethod === 'bank_transfer') {

        transfer = await this.flutterWave.initiateTransfer({
          reference,
          amount,
          currency: ctx.currencyCode,
          beneficiaryName: payoutAccount.accountName,
          narration: `TenCoinX ${WITHDRAW_METHODS[withdrawMethod].label} withdrawal`,
          type: withdrawMethod as FlutterWavePaymentMethodType.BANK_TRANSFER,
          accountNumber: payoutAccount.accountNumber,
          countryCode,
          bankCode: payoutAccount.bankCode,
          mobileMoneyProvider: payoutAccount.bankName,
          senderName: user ? formatUserName(user) : payoutAccount.accountName,
          senderCountry: countryCode,
          senderMobile: user?.phone ?? payoutAccount.accountNumber,
        });

      } else {

        transfer = await this.flutterWave.initiateDirectMobileMoneyTransfer({
          reference,
          amount,
          currency: ctx.currencyCode,
          narration: `TenCoinX ${WITHDRAW_METHODS[withdrawMethod].label} withdrawal`,
          destinationCurrency: ctx.currencyCode,
          firstName,
          lastName,
          network: payoutAccount.bankName,
          phoneNumber: payoutAccount.accountNumber,
          countryCode: countryCode,
        });

      }

      await this.withdrawalRateLimit.recordSuccessfulWithdrawal(
        userId,
        'fiat',
      );

      transaction = await this.prisma.$transaction(async (tx) => {

        const spendableAfterHold = subtractMoney(spendableBalance, formattedTotal);

        const _transaction = await tx.fiatTransaction.create({
          data: {
            reference,
            userId,
            type: PayTxType.WITHDRAW,
            status: PayTxStatus.PROCESSING,
            method,
            amount: formattedAmount,
            totalAmount: formattedTotal,
            fee: formattedFee,
            currency: ctx.currencyCode,
            description: `${WITHDRAW_METHODS[withdrawMethod].label} withdrawal`,
            payoutAccountId: payoutAccount.id,
            transactionGroupId,
            counterpartyLabel,
            provider: 'flutterWave',
            customer: {
              id: ctx.userId,
              firstName: ctx.firstName,
              lastName: ctx.lastName,
              otherName: ctx.otherName,
              userName: ctx.username,
            },
            providerTransactionId: String(transfer.id),
            metaData: transfer,
          },
        });

        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.FIAT_WITHDRAWAL_REQUESTED,
          description: `Withdrawal of ${formattedAmount} ${ctx.currencyCode} to ${counterpartyLabel}`,
          meta: { reference, transactionId: _transaction.id },
        });

        await tx.fiatBalanceHistory.create({
          data: {
            userId,
            amount: formattedTotal,
            rawAmount: formattedTotal,
            currency: ctx.currencyCode,
            decimals: 2,
            beforeBalance: spendableBalance,
            afterBalance: spendableAfterHold,
            transactionSource: PayTxType.WITHDRAW,
            transactionId: _transaction.id,
            transactionGroupId,
            description: `${WITHDRAW_METHODS[withdrawMethod].label} withdrawal`,
            metaData: {
              transactionId: _transaction.id,
              transactionGroupId: reference,
            },
          },
        });

        return _transaction;

      });

    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'FlutterWave transfer failed';

      throw error;
    }

    await this.notifications.notifyWithdrawInitiated({
      userId,
      amount: formattedAmount,
      currency: ctx.currencyCode,
      reference,
      method: withdrawMethod,
    });

    return {
      message: 'Withdrawal initiated successfully',
      data: {},
    };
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
        return { email: { equals: query, mode: 'insensitive' as const } };
      case 'phone':
        return { phone: query };
      case 'uid':
        return { uid: { equals: query, mode: 'insensitive' as const } };
      case 'username':
      default:
        return {
          username: {
            equals: query.replace(/^@/, ''),
            mode: 'insensitive' as const,
          },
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

  private resolveWithdrawMethodKey(methodType: string | undefined): WithdrawMethodKey {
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
    if (ctx.fundsLocked) {
      throw new ForbiddenException('Your funds are currently locked');
    }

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

    const fiatConfig = await this.prisma.fiatCurrencyConfig.findFirst({
      where: {
        OR: [{ currencyCode }, { countryCode }],
        isActive: true,
      },
      select: {
        symbol: true,
        minDeposit: true,
        maxDeposit: true,
        minWithdraw: true,
        maxWithdraw: true,
      },
    });

    return {
      userId: user.id,
      currencyCode,
      countryCode,
      symbol: fiatConfig?.symbol ?? '₦',
      minDeposit: fiatConfig?.minDeposit ?? 500,
      maxDeposit: fiatConfig?.maxDeposit ?? 5_000_000,
      minWithdraw: fiatConfig?.minWithdraw ?? 1000,
      maxWithdraw: fiatConfig?.maxWithdraw ?? 2_000_000,
      kycStatus: profile.kycStatus,
      kycLevel: profile.kycLevel,
      vipLevel: profile.vipLevel,
      accountStatus: user.accountStatus,
      fundsLocked: user.fundsLocked,
      displayName: formatUserName(user),
      firstName: user.firstName,
      lastName: user.lastName,
      otherName: user.otherName,
      username: user.username,
      identityVerified: profile.identityVerified ?? false,
      hasVirtualAccount: profile.hasVirtualAccount ?? false,
      hasMobileMoneyAccount: profile.hasMobileMoneyAccount ?? false,
    };
  }

  private async getFiatWallet(userId: string, currency: string): Promise<{ balance: string }> {

    const latest = await this.prisma.fiatBalanceHistory.findFirst({
      where: { userId, currency },
      orderBy: { createdAt: 'desc' },
    });

    if (latest) {
      return { balance: latest.afterBalance };
    }

    return { balance: "0" }

  }

}
