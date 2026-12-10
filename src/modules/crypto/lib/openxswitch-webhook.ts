import {
  BadGatewayException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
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
import { decimalString } from '../../../utils/decimal.util';
import { equalsIgnoreCase } from '../../../utils/query.util';
import { redactForLog } from '../../../utils/text.util';
import {
  logUserActivity,
  USER_ACTIVITY,
} from '../../../utils/user-activity.util';
import {
  parseApiTransaction,
  type ApiTransaction,
} from '../../reconciliation/openxswitch-transaction';
import { flagCryptoForReview } from '../../reconciliation/review';
import {
  CRYPTO_TX_STATUS,
  type CryptoTxStatus,
  isCryptoTxStatus,
  lockCryptoWallet,
} from './crypto-wallet-lock';
import {
  isKnownApiTransaction,
  walletEventFromApi,
  type KnownApiTransaction,
} from './openxswitch-verified';
import type { OpenXSwitchLib } from './openxswitchlib';
import { walletForChain, type ChainDirectory } from './wallet-chain';

export type WebhookDeps = {
  prisma: PrismaService;
  logger: Logger;
  notifications: NotificationService;
};

/** Asks for a deposit's balance to be fetched again later (crypto-balance-refresh.ts). Never throws. */
export type DepositBalanceRefresher = {
  request(cryptoTransactionId: string): Promise<void>;
};

export type OpenXSwitchWebhookDeps = WebhookDeps & {
  openXSwitch: Pick<
    OpenXSwitchLib,
    'getTransaction' | 'getWalletTokenBalances'
  >;
  balanceRefresh: DepositBalanceRefresher;
  /** B81: the canonical chain identity, to match the event's chain to the wallet's. */
  chains: ChainDirectory;
};

/** At most this many of our wallets can share one OpenXSwitch wallet id (one per EVM chain); more is a data problem. */
const MAX_WALLETS_PER_PROVIDER_WALLET = 50;

type Json = Record<string, unknown>;

/** A deposit or withdrawal event with every field we rely on checked. Built from OpenXSwitch's API, never a body. */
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

/** The token fields a balance line is stored with (CryptoWalletAsset). */
export type WalletToken = Omit<WalletEvent['token'], 'balance'>;

/** An event only counts when it moves the transaction forward, so replays and late events change nothing. */
const STATUS_RANK: Record<CryptoTxStatus, number> = {
  pending: 0,
  failed: 1,
  success: 2,
};

/** Answered with a 502 so OpenXSwitch delivers the event again (every 5 minutes, for up to 12 hours). */
function retryLater(reason: string): never {
  throw new BadGatewayException(
    `OpenXSwitch could not confirm this transaction yet (${reason}); please retry`,
  );
}

/**
 * Records an OpenXSwitch deposit or withdrawal event (B36). Call it only for a request whose signature was checked; even
 * so, the signed body is used for one thing only, the transaction id. Amount, status, token, wallet and balance are
 * fetched from OpenXSwitch's API (GET /v2/transactions, then /v2/wallets/balances for a success), as AGENTS.md §4 requires.
 *
 * B81: the wallet is found by OpenXSwitch's wallet id alone, then the transaction's chain must be the wallet's chain
 * under the canonical identity (wallet-chain.ts): a display name and a slug for one chain agree. Rows sharing one
 * wallet id (one EVM address on several chains) are told apart the same way. A real mismatch is never ignored: it is
 * logged and flagged for review (chain-mismatch), and nothing about it is applied automatically.
 *
 * Answers: 200 once the event is recorded, already recorded, not ours, or flagged for a person; 502 whenever the re-fetch
 * is unclear (timeout, 5xx, 404, an unreadable or different transaction, a balance lookup that failed, a successful
 * withdrawal with no balance line yet, or a chain list we needed and could not get), so OpenXSwitch retries; 400 only
 * for a body without an id, or an event that names another customer's withdrawal.
 *
 * A successful deposit with no balance line yet (M4) is recorded and answered 200: retrying could lose it after 12 hours.
 * Its balance is left as it was and refreshed by a queued job, or by the token's next event.
 */
export async function handleOpenXSwitchWebhook(
  deps: OpenXSwitchWebhookDeps,
  { method, params }: { method: string; params: Json },
) {
  const { prisma, logger, openXSwitch } = deps;
  if (!/^wallets:(deposit|withdraw)\./.test(method)) {
    logger.log(`[OpenXSwitch Webhook] ignored method=${method}`);
    return { message: 'Event ignored' };
  }

  const providerId =
    optionalText(params.id) ??
    (() => {
      throw new BadRequestException('Invalid webhook payload: id');
    })();

  let fetched: unknown;
  try {
    fetched = await openXSwitch.getTransaction(providerId);
  } catch (error) {
    logger.warn(
      `[OpenXSwitch Webhook] re-fetch of ${providerId} failed: ${redactForLog(error)}`,
    );
    retryLater('lookup failed');
  }

  const tx = parseApiTransaction(fetched);
  if (!tx) retryLater('unreadable transaction');
  if (tx.id !== providerId) {
    logger.error(
      `[OpenXSwitch Webhook] asked for ${providerId}, OpenXSwitch returned ${tx.id}`,
    );
    retryLater('a different transaction came back');
  }
  if (!tx.walletId || !tx.blockchain)
    retryLater('no wallet on the transaction');

  const candidates = await prisma.cryptoWallet.findMany({
    where: { walletId: tx.walletId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MAX_WALLETS_PER_PROVIDER_WALLET,
  });

  // Normal for wallets that are not a customer's, such as our settlement wallet.
  if (candidates.length === 0) {
    logger.warn(
      `[OpenXSwitch Webhook] transaction ${tx.id} ignored: no customer wallet ${tx.walletId}`,
    );
    return { message: 'Event ignored' };
  }

  const eventChain = tx.blockchain;
  const wallet = await walletForChain(
    deps.chains,
    candidates,
    eventChain,
  ).catch((error: unknown) => {
    logger.warn(
      `[OpenXSwitch Webhook] chain list unavailable for ${tx.id}: ${redactForLog(error)}`,
    );
    return retryLater('chain list unavailable');
  });
  if (!wallet) return flagChainMismatch(deps, candidates, tx, eventChain);

  if (!isKnownApiTransaction(tx)) {
    return flagUnknownStatus(deps, wallet, tx);
  }

  const event = await walletEventFromApi(openXSwitch, tx, {
    walletId: tx.walletId,
    blockchain: tx.blockchain,
    ownReference: tx.id,
  }).catch((error: unknown) => {
    logger.warn(
      `[OpenXSwitch Webhook] balance re-fetch for ${tx.id} failed: ${redactForLog(error)}`,
    );
    return retryLater('balance lookup failed');
  });
  if (!event) retryLater('no balance for the token yet');

  const recorded = await applyWalletEvent(deps, wallet, event);

  if (
    event.type === TransactionType.DEPOSIT &&
    event.status === CRYPTO_TX_STATUS.SUCCESS &&
    event.token.balance === null
  ) {
    // On every delivery, not only the first: the job id dedupes, and a replay re-asks if an earlier enqueue was lost.
    const deposit =
      recorded ??
      (await prisma.cryptoTransaction.findUnique({
        where: { providerTransactionId: event.providerId },
        select: { id: true },
      }));
    if (deposit) {
      logger.warn(
        `[OpenXSwitch Webhook] deposit ${event.providerId} recorded without a balance line for ${event.token.symbol} on ${event.token.blockchain}: balance refresh queued`,
      );
      await deps.balanceRefresh.request(deposit.id);
    }
  }

  if (!recorded) return { message: 'Webhook already processed' };
  return { message: 'Webhook processed successfully' };
}

/** OpenXSwitch's idempotencyKey when it is one of our row ids (a uuid); anything else can name no row of ours. */
function ourRowId(idempotencyKey: string | null): string | null {
  return idempotencyKey !== null && isUUID(idempotencyKey)
    ? idempotencyKey
    : null;
}

/**
 * B81: OpenXSwitch's transaction names one of our customers' wallet ids but a chain none of those wallets is on (or more
 * than one could be). Nothing is applied automatically, and nothing is dropped:
 * - our own withdrawal (found by OpenXSwitch's id or the key we sent) is flagged; its hold stays until a person decides;
 * - a deposit is recorded once on the first wallet with that id, flagged, with OpenXSwitch's chain as sent, and no
 *   balance change and no notification;
 * - anything else (a status we cannot read, a withdrawal we did not start) is logged at error level.
 * Answered 200: a retry would find the same mismatch. Logs carry provider ids and chain names only.
 */
async function flagChainMismatch(
  deps: OpenXSwitchWebhookDeps,
  candidates: CryptoWallet[],
  tx: ApiTransaction,
  eventChain: string,
) {
  const { prisma, logger } = deps;
  const walletChains = candidates.map((wallet) => wallet.chain).join(',');
  const rowId = tx.outgoing ? ourRowId(tx.idempotencyKey) : null;
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { providerTransactionId: tx.id },
    ...(rowId ? [{ id: rowId }] : []),
  ];
  const recorded = await prisma.cryptoTransaction.findFirst({
    where: {
      OR: ids,
      cryptoWalletId: { in: candidates.map((wallet) => wallet.id) },
    },
    select: { id: true },
  });

  let flaggedId: string | null = recorded?.id ?? null;
  if (!recorded && !tx.outgoing && isKnownApiTransaction(tx)) {
    flaggedId = await recordFlaggedDeposit(deps, candidates[0], tx, eventChain);
  }
  if (flaggedId) {
    await flagCryptoForReview(prisma, flaggedId, 'chain-mismatch');
  }
  logger.error(
    `[OpenXSwitch Webhook] transaction ${tx.id} is on chain ${eventChain}, wallet ${tx.walletId} is on ${walletChains}: ` +
      (flaggedId
        ? `crypto transaction=${flaggedId} flagged for review (chain-mismatch)`
        : 'nothing of ours to flag; needs a person'),
  );
  return { message: 'Event flagged for review' };
}

/**
 * A deposit whose chain does not match its wallet, recorded once (under the wallet lock, and the unique provider id) so a
 * person can see it. Its balance is not touched: which balance line it belongs to is exactly what is in doubt.
 */
async function recordFlaggedDeposit(
  { prisma }: OpenXSwitchWebhookDeps,
  wallet: CryptoWallet,
  tx: KnownApiTransaction,
  eventChain: string,
): Promise<string> {
  const event = await walletEventFromApi(NO_BALANCE_LOOKUP, tx, {
    walletId: wallet.walletId,
    blockchain: eventChain,
    ownReference: tx.id,
  });
  if (!event) throw new Error(`No event for deposit ${tx.id}`);
  try {
    return await prisma.$transaction(async (db) => {
      await lockCryptoWallet(db, wallet.id);
      const existing = await db.cryptoTransaction.findUnique({
        where: { providerTransactionId: tx.id },
        select: { id: true },
      });
      if (existing) return existing.id;
      const created = await createTransaction(db, wallet, event);
      return created.id;
    });
  } catch (error) {
    // The same deposit delivered twice at once: the other delivery recorded it.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const existing = await prisma.cryptoTransaction.findUnique({
        where: { providerTransactionId: tx.id },
        select: { id: true },
      });
      if (existing) return existing.id;
    }
    throw error;
  }
}

/** A balance source with no lines: a flagged deposit is recorded without a balance (walletEventFromApi, M4). */
const NO_BALANCE_LOOKUP: Pick<OpenXSwitchLib, 'getWalletTokenBalances'> = {
  getWalletTokenBalances: () => Promise.resolve([]),
};

/**
 * B41: a status we cannot interpret is never acted on. Our open withdrawal is flagged for a person (once) and leaves the
 * reconciler's scan, so its hold stays until someone decides; anything else is logged. Answered 200: retrying the same
 * unknown status for 12 hours would change nothing.
 */
async function flagUnknownStatus(
  { prisma, logger }: OpenXSwitchWebhookDeps,
  wallet: CryptoWallet,
  tx: ApiTransaction,
) {
  const status = tx.rawStatus ?? 'none';
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { providerTransactionId: tx.id },
  ];
  const rowId = tx.outgoing ? ourRowId(tx.idempotencyKey) : null;
  if (rowId) ids.push({ id: rowId });
  const ours = await prisma.cryptoTransaction.findFirst({
    where: {
      OR: ids,
      cryptoWalletId: wallet.id,
      type: TransactionType.WITHDRAW,
      status: CRYPTO_TX_STATUS.PENDING,
    },
    select: { id: true },
  });

  if (!ours) {
    logger.warn(
      `[OpenXSwitch Webhook] transaction ${tx.id} has unknown status=${status}; nothing of ours is open for it`,
    );
    return { message: 'Event ignored: unknown status' };
  }

  const flagged = await flagCryptoForReview(
    prisma,
    ours.id,
    'unknown-provider-status',
  );
  if (flagged) {
    logger.error(
      `[OpenXSwitch Webhook] crypto withdrawal=${ours.id} transaction=${tx.id} unknown status=${status}: flagged for review`,
    );
  }
  return { message: 'Event flagged for review' };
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

    if (event.status !== CRYPTO_TX_STATUS.PENDING && token.balance) {
      await saveTokenBalance(tx, wallet, {
        token,
        balance: token.balance,
        occurredAt: event.occurredAt,
      });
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
  const rowId =
    event.type === TransactionType.WITHDRAW
      ? ourRowId(event.idempotencyKey)
      : null;
  if (rowId) ids.push({ id: rowId });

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

/**
 * Only CRYPTO_TX_STATUS values are ever written. A null status (rows from before the column was filled) or any other
 * value ranks as pending, so a real event can still move the row forward, as it always could.
 */
function statusRank(transaction: CryptoTransaction): number {
  return isCryptoTxStatus(transaction.status)
    ? STATUS_RANK[transaction.status]
    : STATUS_RANK[CRYPTO_TX_STATUS.PENDING];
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

/**
 * Overwrites the balance with OpenXSwitch's own figure, as its docs require, unless a newer one is already stored.
 * Call under lockCryptoWallet. Returns false when the stored balance was newer and kept.
 */
export async function saveTokenBalance(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  {
    token,
    balance,
    occurredAt,
  }: { token: WalletToken; balance: Prisma.Decimal; occurredAt: Date },
): Promise<boolean> {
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
    return true;
  }

  if (asset.balanceAsOf && asset.balanceAsOf > occurredAt) return false;

  await tx.cryptoWalletAsset.update({
    where: { id: asset.id },
    data: { balance, balanceAsOf: occurredAt },
  });
  return true;
}

function optionalText(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  return (typeof value === 'string' && value.trim()) || null;
}
