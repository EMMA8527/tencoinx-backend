import { BadRequestException, Logger } from '@nestjs/common';
import {
  CryptoTransaction,
  CryptoWallet,
  Prisma,
  TransactionType,
} from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationService } from '../../../services/notification/notification.service';
import type { CryptoNotificationKind } from '../../../services/notification/notification.event';
import { bestEffort } from '../../../utils/best-effort.util';
import { decimalString, parseDecimal } from '../../../utils/decimal.util';
import { equalsIgnoreCase } from '../../../utils/query.util';
import {
  logUserActivity,
  USER_ACTIVITY,
} from '../../../utils/user-activity.util';
import {
  CRYPTO_TX_STATUS,
  CryptoTxStatus,
  lockCryptoWallet,
} from './crypto-wallet-lock';

export type WebhookDeps = {
  prisma: PrismaService;
  logger: Logger;
  notifications: NotificationService;
};

type Json = Record<string, unknown>;

/** A deposit or withdrawal event with every field we rely on checked. */
export type WalletEvent = {
  providerId: string;
  reference: string;
  idempotencyKey: string | null;
  type: 'DEPOSIT' | 'WITHDRAW';
  status: CryptoTxStatus;
  amount: Prisma.Decimal;
  totalAmount: Prisma.Decimal | null;
  totalFee: Prisma.Decimal | null;
  hash: string | null;
  confirmation: string | null;
  confirmedAt: Date | null;
  /** When OpenXSwitch last changed the transaction; the balance in the event belongs to this moment. */
  occurredAt: Date;
  providerWalletId: string;
  token: {
    name: string;
    symbol: string;
    blockchain: string;
    contractAddress: string | null;
    isNative: boolean;
    decimals: number;
    /** OpenXSwitch's balance at `occurredAt`; null when the source carries none, and then the balance is left as is. */
    balance: Prisma.Decimal | null;
  };
  params: Json;
};

/** An event only counts when it moves the transaction forward, so replays and late events change nothing. */
const STATUS_RANK: Record<CryptoTxStatus, number> = {
  pending: 0,
  failed: 1,
  success: 2,
};

const PROVIDER_STATUSES: Record<string, CryptoTxStatus> = {
  queued: CRYPTO_TX_STATUS.PENDING,
  pending: CRYPTO_TX_STATUS.PENDING,
  success: CRYPTO_TX_STATUS.SUCCESS,
  failed: CRYPTO_TX_STATUS.FAILED,
};

/**
 * Records an OpenXSwitch deposit or withdrawal event. Call it only for a request whose signature was checked.
 * The transaction and the wallet balance are written together. Anything invalid throws, so OpenXSwitch delivers it again.
 */
export async function handleOpenXSwitchWebhook(
  { prisma, logger, notifications }: WebhookDeps,
  { method, params }: { method: string; params: Json },
) {
  if (!/^wallets:(deposit|withdraw)\./.test(method)) {
    logger.log(`[OpenXSwitch Webhook] ignored method=${method}`);
    return { message: 'Event ignored' };
  }

  const event = parseWalletEvent(params);
  const { token } = event;

  const wallet = await prisma.cryptoWallet.findFirst({
    where: {
      walletId: event.providerWalletId,
      chain: equalsIgnoreCase(token.blockchain),
    },
  });

  // Normal for wallets that are not a customer's, such as our settlement wallet.
  if (!wallet) {
    logger.warn(
      `[OpenXSwitch Webhook] transaction ${event.providerId} ignored: no customer wallet ${event.providerWalletId} on ${token.blockchain}`,
    );
    return { message: 'Event ignored' };
  }

  const recorded = await applyWalletEvent(
    { prisma, logger, notifications },
    wallet,
    event,
  );
  if (!recorded) return { message: 'Webhook already processed' };

  return { message: 'Webhook processed successfully' };
}

/**
 * Records one wallet event under the wallet lock: moves the transaction forward (never back) and saves OpenXSwitch's
 * balance. The one path for the webhook and the reconciliation job. Returns the transaction when this call moved it, null
 * when the event changed nothing (replay, late or older event). Notifies only after the commit, and only on a move.
 */
export async function applyWalletEvent(
  { prisma, logger, notifications }: WebhookDeps,
  wallet: CryptoWallet,
  event: WalletEvent,
): Promise<CryptoTransaction | null> {
  const { token } = event;
  const moved = await prisma.$transaction(async (tx) => {
    await lockCryptoWallet(tx, wallet.id);

    const existing = await findTransaction(tx, wallet, event);
    if (existing && STATUS_RANK[event.status] <= statusRank(existing))
      return null;

    const transaction = existing
      ? await updateTransaction(tx, existing, event)
      : await createTransaction(tx, wallet, event);

    if (event.status !== CRYPTO_TX_STATUS.PENDING) {
      await saveBalance(tx, wallet, event);
    }

    if (
      event.type === TransactionType.DEPOSIT &&
      event.status === CRYPTO_TX_STATUS.SUCCESS
    ) {
      await logUserActivity(tx, {
        userId: wallet.userId,
        action: USER_ACTIVITY.CRYPTO_DEPOSIT_RECEIVED,
        description: `Deposit of ${decimalString(event.amount)} ${token.symbol} on ${token.blockchain} received`,
        meta: { reference: transaction.reference, hash: transaction.hash },
      });
    }

    if (!existing && event.type === TransactionType.WITHDRAW) {
      logger.warn(
        `[OpenXSwitch Webhook] withdrawal ${event.providerId} was not started by this API`,
      );
    }

    return { transaction, ours: Boolean(existing) };
  });

  if (!moved) return null;
  const { transaction } = moved;

  const kind = notificationKind(event, moved.ours);
  if (kind) {
    await bestEffort(
      logger,
      `Crypto notification for ${transaction.reference}`,
      () =>
        notifications.notify({
          kind,
          userId: wallet.userId,
          cryptoTransactionId: transaction.id,
        }),
    );
  }
  return transaction;
}

/** Deposits on success; our own withdrawals when they finish. Pending moves and foreign withdrawals say nothing. */
function notificationKind(
  event: WalletEvent,
  ours: boolean,
): CryptoNotificationKind | null {
  if (event.type === TransactionType.DEPOSIT) {
    return event.status === CRYPTO_TX_STATUS.SUCCESS
      ? 'crypto.deposit.credited'
      : null;
  }
  if (!ours) return null;
  switch (event.status) {
    case CRYPTO_TX_STATUS.SUCCESS:
      return 'crypto.withdraw.completed';
    case CRYPTO_TX_STATUS.FAILED:
      return 'crypto.withdraw.failed';
    case CRYPTO_TX_STATUS.PENDING:
      return null;
    default: {
      const unreachable: never = event.status;
      throw new Error(`Unhandled crypto status ${String(unreachable)}`);
    }
  }
}

/**
 * Our own withdrawals are found by the key we sent, which is the row's id: the row exists before OpenXSwitch is called.
 * Never match on the hash. It can be missing, and a transfer between two customers has one hash for both sides.
 */
async function findTransaction(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  event: WalletEvent,
): Promise<CryptoTransaction | null> {
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { providerTransactionId: event.providerId },
  ];
  if (event.type === TransactionType.WITHDRAW && isUUID(event.idempotencyKey)) {
    ids.push({ id: event.idempotencyKey! });
  }

  const existing = await tx.cryptoTransaction.findFirst({ where: { OR: ids } });
  if (
    existing &&
    (existing.cryptoWalletId !== wallet.id ||
      existing.type !== event.type ||
      existing.tokenSymbol.toUpperCase() !== event.token.symbol.toUpperCase())
  ) {
    throw new BadRequestException(
      'Event does not match the recorded transaction',
    );
  }
  return existing;
}

function statusRank(transaction: CryptoTransaction): number {
  return STATUS_RANK[
    (transaction.status ?? CRYPTO_TX_STATUS.PENDING) as CryptoTxStatus
  ];
}

/** Fields an event can change. The amount is not one: a withdrawal keeps what the customer asked for, fee included. */
function progressFields(event: WalletEvent) {
  const succeeded = event.status === CRYPTO_TX_STATUS.SUCCESS;
  return {
    providerTransactionId: event.providerId,
    status: event.status,
    confirmed: succeeded,
    confirmedAt: succeeded ? (event.confirmedAt ?? event.occurredAt) : null,
    ...(event.hash ? { hash: event.hash } : {}),
    ...(event.confirmation ? { confirmation: event.confirmation } : {}),
    ...(event.totalFee ? { totalFee: event.totalFee } : {}),
    webhookMetaData: event.params as Prisma.InputJsonObject,
  };
}

function updateTransaction(
  tx: Prisma.TransactionClient,
  existing: CryptoTransaction,
  event: WalletEvent,
) {
  return tx.cryptoTransaction.update({
    where: { id: existing.id },
    data: progressFields(event),
  });
}

function createTransaction(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  event: WalletEvent,
) {
  const { params, token } = event;
  return tx.cryptoTransaction.create({
    data: {
      reference: event.reference,
      tokenName: token.name,
      tokenSymbol: token.symbol,
      tokenTicker:
        optionalText(params.tokenTicker) ??
        `${token.symbol}_${token.blockchain}`,
      blockchain: token.blockchain,
      protocol: optionalText(params.protocol) ?? wallet.protocol,
      contractAddress: token.contractAddress,
      isNative: token.isNative,
      decimals: token.decimals,
      fromAddress: optionalText(params.fromAddress),
      toAddress: optionalText(params.toAddress),
      amount: event.amount,
      totalAmount: event.totalAmount ?? event.amount,
      note: optionalText(params.note),
      environment: optionalText(params.environment),
      network: optionalText(params.network),
      type: event.type,
      userId: wallet.userId,
      cryptoWalletId: wallet.id,
      ...progressFields(event),
    },
  });
}

/** Overwrites the balance with OpenXSwitch's own figure, as its docs require, unless a newer event already did. */
async function saveBalance(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  { token, occurredAt }: WalletEvent,
): Promise<void> {
  const { balance } = token;
  if (!balance) return;

  const asset = await tx.cryptoWalletAsset.findFirst({
    where: {
      cryptoWalletId: wallet.id,
      tokenSymbol: equalsIgnoreCase(token.symbol),
      chain: equalsIgnoreCase(token.blockchain),
    },
  });

  if (!asset) {
    await tx.cryptoWalletAsset.create({
      data: {
        ticker: `${token.symbol}-${token.blockchain}`,
        cryptoWalletId: wallet.id,
        userId: wallet.userId,
        tokenName: token.name,
        tokenSymbol: token.symbol,
        chain: token.blockchain,
        contractAddress: token.contractAddress,
        decimals: token.decimals,
        isNative: token.isNative,
        balance,
        balanceAsOf: occurredAt,
      },
    });
    return;
  }

  if (asset.balanceAsOf && asset.balanceAsOf > occurredAt) return;

  await tx.cryptoWalletAsset.update({
    where: { id: asset.id },
    data: { balance, balanceAsOf: occurredAt },
  });
}

function parseWalletEvent(params: Json): WalletEvent {
  const wallet = requiredObject(params.wallet, 'wallet');
  const token = requiredObject(wallet.token, 'wallet.token');
  const txType = requiredText(params.txType, 'txType').toLowerCase();
  const status =
    PROVIDER_STATUSES[requiredText(params.status, 'status').toLowerCase()];

  if (txType !== 'incoming' && txType !== 'outgoing') invalid('txType');
  if (!status) invalid('status');

  const decimals = Number(token.decimals);
  if (!Number.isInteger(decimals) || decimals < 0)
    invalid('wallet.token.decimals');

  const symbol = requiredText(token.symbol, 'wallet.token.symbol');

  return {
    providerId: requiredText(params.id, 'id'),
    reference: requiredText(params.refId, 'refId'),
    idempotencyKey: optionalText(params.idempotencyKey),
    type:
      txType === 'incoming'
        ? TransactionType.DEPOSIT
        : TransactionType.WITHDRAW,
    status,
    amount: requiredAmount(params.amount, 'amount'),
    totalAmount: amountValue(params.totalAmount),
    totalFee: amountValue(params.totalFee),
    hash: optionalText(params.txHash),
    confirmation: optionalText(params.confirmation),
    confirmedAt: optionalDate(params.confirmedAt),
    occurredAt: optionalDate(params.updatedAt) ?? invalid('updatedAt'),
    providerWalletId: requiredText(wallet.id, 'wallet.id'),
    token: {
      name: optionalText(token.name) ?? symbol,
      symbol,
      blockchain: requiredText(token.blockchain, 'wallet.token.blockchain'),
      contractAddress: optionalText(token.tokenAddress),
      isNative: token.isNative === true,
      decimals,
      balance: requiredAmount(token.balance, 'wallet.token.balance'),
    },
    params,
  };
}

function invalid(field: string): never {
  throw new BadRequestException(`Invalid webhook payload: ${field}`);
}

function requiredObject(value: unknown, field: string): Json {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : invalid(field);
}

function optionalText(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  return (typeof value === 'string' && value.trim()) || null;
}

function requiredText(value: unknown, field: string): string {
  return optionalText(value) ?? invalid(field);
}

function optionalDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Amounts arrive as { value, rawValue }; value is in whole tokens. */
function amountValue(amount: unknown): Prisma.Decimal | null {
  const value =
    amount && typeof amount === 'object' ? (amount as Json).value : undefined;
  const parsed = parseDecimal(value);
  return parsed?.isNegative() ? null : parsed;
}

function requiredAmount(amount: unknown, field: string): Prisma.Decimal {
  return amountValue(amount) ?? invalid(field);
}
