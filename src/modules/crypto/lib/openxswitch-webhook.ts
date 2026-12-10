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
  UnmatchedDepositReason,
  UnmatchedDepositStatus,
} from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationService } from '../../../services/notification/notification.service';
import type { CryptoNotificationKind } from '../../../services/notification/notification.event';
import { bestEffort } from '../../../utils/best-effort.util';
import { decimalString } from '../../../utils/decimal.util';
import { redactForLog } from '../../../utils/text.util';
import {
  logUserActivity,
  USER_ACTIVITY,
} from '../../../utils/user-activity.util';
import {
  parseApiTransaction,
  type ApiTransaction,
} from '../../reconciliation/openxswitch-transaction';
import {
  flagCryptoForReview,
  flagUnsettledCryptoForReview,
  type ReviewReason,
} from '../../reconciliation/review';
import { canonicalChain, canonicalTokenSymbol } from './chains';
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

/** UnmatchedDeposit.provider for OpenXSwitch crypto deposits (M-1); Flutterwave's is FLUTTERWAVE in charge-deposit.ts. */
export const OPENXSWITCH_PROVIDER = 'openXSwitch';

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
 * B81 / M-1: the wallet is found by OpenXSwitch's wallet id alone, then the transaction's chain must be the wallet's
 * chain under the canonical identity (wallet-chain.ts): a display name and a slug for one chain agree. Rows sharing one
 * wallet id (one EVM address on several chains) are told apart the same way. What cannot be matched to exactly one
 * wallet is never applied to any wallet and never shown to the customer:
 * - a chain text the list does not know (`unknown`) asks for a fresh list and answers 502, so OpenXSwitch delivers it
 *   again; a successful deposit is also parked in suspense (CHAIN_UNRESOLVED) so it is on record even if the retries
 *   run out. The delivery that matches settles it and resolves the suspense row.
 * - a chain that resolves elsewhere (`different`) or to more than one wallet or chain (`ambiguous`) is final: a deposit is
 *   parked (CHAIN_MISMATCH, CHAIN_AMBIGUOUS) for a person, our own withdrawal is flagged and keeps its hold.
 *
 * B2.3: a deposit that matches one wallet while the crypto transaction we hold for it is on another wallet or in another
 * token (F3) is parked (RECORD_CONFLICT) and that transaction flagged, never answered 400 and lost after the retries. A
 * deposit whose suspense row a person already resolved (I6) is never settled automatically.
 *
 * Answers: 200 once the event is recorded, already recorded (I1: also when the chain is unknown but the transaction is
 * already settled), not ours, or parked or flagged for a person; 502 whenever the re-fetch is unclear (timeout, 5xx, 404,
 * an unreadable or different transaction, a balance lookup that failed, a successful withdrawal with no balance line
 * yet, a chain the list does not know, or a chain list we needed and could not get), so OpenXSwitch retries; 400 only
 * for a body without an id, or a withdrawal event that names a withdrawal of ours on another wallet or token.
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
  const index = await deps.chains.snapshot().catch((error: unknown) => {
    logger.warn(
      `[OpenXSwitch Webhook] chain list unavailable for ${tx.id}: ${redactForLog(error)}`,
    );
    return retryLater('chain list unavailable');
  });
  const match = walletForChain(index, candidates, eventChain);
  switch (match.kind) {
    case 'matched':
      break;
    case 'unknown':
      return deferUnknownChain(deps, candidates, tx, eventChain);
    case 'different':
      return flagChainMismatch(
        deps,
        candidates,
        tx,
        eventChain,
        'CHAIN_MISMATCH',
      );
    case 'ambiguous':
      return flagChainMismatch(
        deps,
        candidates,
        tx,
        eventChain,
        'CHAIN_AMBIGUOUS',
      );
    default: {
      const unreachable: never = match;
      throw new Error(`Unhandled wallet match ${JSON.stringify(unreachable)}`);
    }
  }
  const { wallet } = match;

  if (!isKnownApiTransaction(tx)) {
    return flagUnknownStatus(deps, wallet, tx);
  }

  const event = await walletEventFromApi(openXSwitch, deps.chains, tx, {
    walletId: tx.walletId,
    walletChain: wallet.chain,
    queryChain: eventChain,
    ownReference: tx.id,
  }).catch((error: unknown) => {
    logger.warn(
      `[OpenXSwitch Webhook] balance re-fetch for ${tx.id} failed: ${redactForLog(error)}`,
    );
    return retryLater('balance lookup failed');
  });
  if (!event) retryLater('no balance for the token yet');

  const outcome = await applyWalletEvent(deps, wallet, event);
  switch (outcome.kind) {
    case 'moved':
    case 'unchanged':
      break;
    case 'record-conflict':
      logger.error(
        `[OpenXSwitch Webhook] deposit ${event.providerId} matches crypto wallet=${wallet.id} (${event.token.symbol}), but crypto transaction=${outcome.existingId} is recorded on another wallet or token: ` +
          [
            outcome.flagged
              ? 'that transaction is flagged for review (record-conflict)'
              : 'that transaction is settled or already flagged; left as it is',
            outcome.parkedId
              ? `unmatched deposit=${outcome.parkedId} (RECORD_CONFLICT)`
              : 'nothing parked',
            'nothing applied; needs a person',
          ].join('; '),
      );
      return { message: 'Event flagged for review' };
    case 'held-for-review':
      logger.error(
        `[OpenXSwitch Webhook] deposit ${event.providerId} matches crypto wallet=${wallet.id}, but unmatched deposit=${outcome.unmatchedDepositId} was already resolved in review: not settled automatically`,
      );
      return { message: 'Event flagged for review' };
    default: {
      const unreachable: never = outcome;
      throw new Error(
        `Unhandled wallet event outcome ${JSON.stringify(unreachable)}`,
      );
    }
  }
  const recorded = outcome.kind === 'moved' ? outcome.transaction : null;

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

/** The row we already hold for this transaction among `candidates`: by OpenXSwitch's id, or, for an outgoing one, our key. */
function recordedAmong(
  db: Prisma.TransactionClient,
  candidates: readonly CryptoWallet[],
  tx: ApiTransaction,
) {
  const rowId = tx.outgoing ? ourRowId(tx.idempotencyKey) : null;
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { providerTransactionId: tx.id },
    ...(rowId ? [{ id: rowId }] : []),
  ];
  return db.cryptoTransaction.findFirst({
    where: {
      OR: ids,
      cryptoWalletId: { in: candidates.map((wallet) => wallet.id) },
    },
    select: { id: true, type: true, status: true },
  });
}

/**
 * M-1(a): the event's chain is not in OpenXSwitch's list (as we have it), so no wallet can be vouched for or ruled out.
 * Asks for a fresh list, parks a successful deposit not settled yet as CHAIN_UNRESOLVED (no balance change, nothing the
 * customer sees; parkCryptoDeposit skips a settled one), and answers 502 so OpenXSwitch delivers it again against the
 * fresher list. I1: a transaction we already settled (success can never move again, STATUS_RANK) is answered 200 at
 * once instead, so a late redelivery is not retried for 12 hours. Both are decided under the deposit lock, so a
 * settlement racing this delivery is seen. Logs carry provider ids and chain names only.
 */
async function deferUnknownChain(
  deps: OpenXSwitchWebhookDeps,
  candidates: CryptoWallet[],
  tx: ApiTransaction,
  eventChain: string,
): Promise<{ message: string }> {
  deps.chains.requestRefresh();
  const { settledId, parkedId } = await deps.prisma.$transaction(async (db) => {
    await lockOpenXSwitchDeposit(db, tx.id);
    const recorded = await recordedAmong(db, candidates, tx);
    if (recorded?.status === CRYPTO_TX_STATUS.SUCCESS) {
      return { settledId: recorded.id, parkedId: null };
    }
    const parked =
      !tx.outgoing &&
      isKnownApiTransaction(tx) &&
      tx.status === CRYPTO_TX_STATUS.SUCCESS
        ? await parkCryptoDeposit(
            db,
            suspenseFromApi(candidates, tx),
            'CHAIN_UNRESOLVED',
          )
        : null;
    return { settledId: null, parkedId: parked };
  });
  if (settledId) {
    deps.logger.warn(
      `[OpenXSwitch Webhook] transaction ${tx.id} is on chain ${eventChain}, which the chain list does not know, and is already settled as crypto transaction=${settledId}: chain list refresh requested, nothing to retry`,
    );
    return { message: 'Webhook already processed' };
  }
  deps.logger.warn(
    `[OpenXSwitch Webhook] transaction ${tx.id} is on chain ${eventChain}, which the chain list does not know (wallet ${tx.walletId} is on ${candidates.map((wallet) => wallet.chain).join(',')}): ` +
      `chain list refresh requested, retry asked${parkedId ? `, unmatched deposit=${parkedId} (CHAIN_UNRESOLVED)` : ''}`,
  );
  return retryLater('chain not in the chain list yet');
}

/**
 * M-1(b): OpenXSwitch's transaction names one of our customers' wallet ids but a chain none of those wallets is on, or
 * one that more than one wallet or chain answers to. Nothing is applied, nothing is attached to a guessed wallet, nothing
 * is dropped:
 * - our own withdrawal (found by OpenXSwitch's id or the key we sent) is flagged; its hold stays until a person decides;
 * - a successful deposit is parked in suspense (UnmatchedDeposit, `reason`), once, with no balance change and no
 *   notification; a row we already hold for it that is not settled is flagged too, which takes it out of the
 *   customer's history (crypto.service.ts, CUSTOMER_VISIBLE_CRYPTO);
 * - a transaction we already settled (status success, deposit or withdrawal) stays as it is and is never flagged (F2: a
 *   flag would hide a credited deposit from the customer's history); anything else (a pending or failed deposit we
 *   never saw, a status we cannot read, a withdrawal we did not start) is logged at error level.
 * B2.3 F2: the lookup, the flag and the parking run in one transaction under the deposit lock, which applyWalletEvent
 * also takes for a deposit, so a delivery that settles cannot slip between this one's read and its flag; the flag's own
 * UPDATE also refuses a settled row (flagUnsettledCryptoForReview), which covers our withdrawals, settled under the
 * wallet lock. Answered 200: a retry would find the same mismatch. Logs carry provider ids and chain names only.
 */
async function flagChainMismatch(
  deps: OpenXSwitchWebhookDeps,
  candidates: CryptoWallet[],
  tx: ApiTransaction,
  eventChain: string,
  reason: Extract<UnmatchedDepositReason, 'CHAIN_MISMATCH' | 'CHAIN_AMBIGUOUS'>,
) {
  const { prisma, logger } = deps;
  const { settledId, flaggedId, parkedId } = await prisma.$transaction(
    async (db) => {
      await lockOpenXSwitchDeposit(db, tx.id);
      const recorded = await recordedAmong(db, candidates, tx);
      if (recorded?.status === CRYPTO_TX_STATUS.SUCCESS) {
        return { settledId: recorded.id, flaggedId: null, parkedId: null };
      }
      const flagged =
        recorded &&
        (await flagUnsettledCryptoForReview(db, recorded.id, 'chain-mismatch'))
          ? recorded.id
          : null;
      const parked =
        !tx.outgoing &&
        isKnownApiTransaction(tx) &&
        tx.status === CRYPTO_TX_STATUS.SUCCESS
          ? await parkCryptoDeposit(db, suspenseFromApi(candidates, tx), reason)
          : null;
      return { settledId: null, flaggedId: flagged, parkedId: parked };
    },
  );

  const outcome = [
    flaggedId &&
      `crypto transaction=${flaggedId} flagged for review (chain-mismatch)`,
    parkedId && `unmatched deposit=${parkedId} (${reason})`,
    settledId &&
      `already settled as crypto transaction=${settledId}; left as it is`,
  ].filter(Boolean);
  logger.error(
    `[OpenXSwitch Webhook] transaction ${tx.id} is on chain ${eventChain}, wallet ${tx.walletId} is on ${candidates.map((wallet) => wallet.chain).join(',')}: ` +
      (outcome.length
        ? outcome.join('; ')
        : 'nothing of ours to flag; needs a person'),
  );
  return { message: 'Event flagged for review' };
}

/**
 * Serializes everything that settles, parks or flags one OpenXSwitch transaction (applyWalletEvent for a deposit,
 * flagChainMismatch, deferUnknownChain), so a delivery that parks or flags and one that settles cannot both win. Keyed by
 * OpenXSwitch's transaction id (not personal). Lock order: crypto wallet row (when held) -> this key; the paths that take
 * only this key cannot deadlock with it.
 *
 * I6: a person resolving an OpenXSwitch suspense row (a future admin tool) must take this lock and update the row only
 * while it is NEEDS_REVIEW, in one transaction. applyWalletEvent then sees the decision and never settles that deposit.
 */
export async function lockOpenXSwitchDeposit(
  db: Prisma.TransactionClient,
  providerTransactionId: string,
): Promise<void> {
  const key = `oxs-deposit:${providerTransactionId}`;
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/** What a parked OpenXSwitch deposit is recorded with, all from the verified re-fetch. */
type CryptoSuspense = {
  providerTransactionId: string;
  /** The chain hash, or OpenXSwitch's id without one. */
  providerReference: string;
  amount: Prisma.Decimal;
  tokenSymbol: string;
  /** The customer, when every wallet the deposit could belong to is theirs. */
  userId: string | null;
};

function suspenseFromApi(
  candidates: readonly CryptoWallet[],
  tx: KnownApiTransaction,
): CryptoSuspense {
  const owners = new Set(candidates.map((wallet) => wallet.userId));
  return {
    providerTransactionId: tx.id,
    providerReference: tx.txHash ?? tx.id,
    amount: tx.amount,
    tokenSymbol: tx.tokenSymbol,
    userId: owners.size === 1 ? candidates[0].userId : null,
  };
}

/** The reasons an OpenXSwitch deposit is parked with. CHAIN_UNRESOLVED is the only one a fresher list may settle. */
type CryptoSuspenseReason = Extract<
  UnmatchedDepositReason,
  'CHAIN_MISMATCH' | 'CHAIN_AMBIGUOUS' | 'CHAIN_UNRESOLVED' | 'RECORD_CONFLICT'
>;

/**
 * M-1: a successful deposit we cannot settle, recorded once in suspense from the verified re-fetch: the token symbol,
 * amount, chain hash and OpenXSwitch's id; the customer when known. A later, firmer reason (mismatch, ambiguous, record
 * conflict) replaces CHAIN_UNRESOLVED on a row still open. Nothing is parked when the deposit is already settled.
 * Call inside a transaction holding lockOpenXSwitchDeposit for this transaction (B2.3 F2: the caller's lookup, flag and
 * this parking are one locked unit). Returns the suspense row's id, or null when nothing was parked. Idempotent: the
 * unique (provider, provider transaction id) index plus ON CONFLICT DO NOTHING.
 */
async function parkCryptoDeposit(
  db: Prisma.TransactionClient,
  deposit: CryptoSuspense,
  reason: CryptoSuspenseReason,
): Promise<string | null> {
  const { providerTransactionId } = deposit;
  const settled = await db.cryptoTransaction.findFirst({
    where: { providerTransactionId, status: CRYPTO_TX_STATUS.SUCCESS },
    select: { id: true },
  });
  if (settled) return null;
  await db.unmatchedDeposit.createMany({
    data: [
      {
        provider: OPENXSWITCH_PROVIDER,
        providerTransactionId,
        providerReference: deposit.providerReference,
        amount: deposit.amount,
        currency: canonicalTokenSymbol(deposit.tokenSymbol),
        reason,
        userId: deposit.userId,
      },
    ],
    skipDuplicates: true,
  });
  if (reason !== 'CHAIN_UNRESOLVED') {
    await db.unmatchedDeposit.updateMany({
      where: {
        provider: OPENXSWITCH_PROVIDER,
        providerTransactionId,
        status: UnmatchedDepositStatus.NEEDS_REVIEW,
        reason: 'CHAIN_UNRESOLVED',
      },
      data: { reason },
    });
  }
  const row = await db.unmatchedDeposit.findUniqueOrThrow({
    where: {
      provider_providerTransactionId: {
        provider: OPENXSWITCH_PROVIDER,
        providerTransactionId,
      },
    },
    select: { id: true },
  });
  return row.id;
}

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

/** What applyWalletEvent did. The last two only ever happen to a deposit. */
export type WalletEventOutcome =
  /** The transaction moved forward (created, or a higher status); notified after the commit. */
  | { kind: 'moved'; transaction: CryptoTransaction }
  /** Nothing changed: a replay, a late or an older event. */
  | { kind: 'unchanged' }
  /**
   * F3: the crypto transaction we hold for this deposit is on another wallet or in another token. Nothing was applied.
   * `flagged`: that transaction was flagged `record-conflict` now (false when it is settled or was already flagged);
   * `parkedId`: the RECORD_CONFLICT suspense row, for a successful deposit we have not settled.
   */
  | {
      kind: 'record-conflict';
      existingId: string;
      flagged: boolean;
      parkedId: string | null;
    }
  /** I6: the deposit's suspense row was already resolved in review, so it is never settled automatically. */
  | { kind: 'held-for-review'; unmatchedDepositId: string };

/**
 * Records one wallet event under the wallet lock (and, for a deposit, the deposit lock): moves the transaction forward
 * (never back) and saves OpenXSwitch's balance. The one path for the webhook and the reconciliation job. Notifies only
 * after the commit, and only on a move.
 *
 * For a deposit (B2.3), before anything is written:
 * - F3: a transaction we hold for it on another wallet, or in another token, is a conflict between two verified answers:
 *   that transaction is flagged `record-conflict` (unless settled), a successful deposit not settled yet is parked
 *   (RECORD_CONFLICT), and nothing is applied. A withdrawal in that state is still a 400: it names a withdrawal of ours
 *   on another wallet or token.
 * - I6: a suspense row for it that is no longer NEEDS_REVIEW was resolved in review: nothing is applied. A row still
 *   NEEDS_REVIEW is resolved as "system" by the settlement, in this transaction, under the same lock a person's
 *   resolution must take, so the two can never both happen.
 */
export async function applyWalletEvent(
  { prisma, logger, notifications }: WebhookDeps,
  wallet: CryptoWallet,
  event: WalletEvent,
): Promise<WalletEventOutcome> {
  const { token } = event;
  const result = await prisma.$transaction(async (tx) => {
    await lockCryptoWallet(tx, wallet.id);
    if (event.type === TransactionType.DEPOSIT) {
      await lockOpenXSwitchDeposit(tx, event.providerId);
    }

    const found = await findTransaction(tx, wallet, event);
    if (found.kind === 'conflict') {
      if (event.type === TransactionType.WITHDRAW) {
        throw new BadRequestException(
          'Event does not match the recorded transaction',
        );
      }
      return recordDepositConflict(tx, wallet, event, found.transaction);
    }
    const existing = found.kind === 'found' ? found.transaction : null;
    if (existing && STATUS_RANK[event.status] <= statusRank(existing))
      return { kind: 'unchanged' } as const;

    if (event.type === TransactionType.DEPOSIT) {
      const parked = await tx.unmatchedDeposit.findUnique({
        where: {
          provider_providerTransactionId: {
            provider: OPENXSWITCH_PROVIDER,
            providerTransactionId: event.providerId,
          },
        },
        select: { id: true, status: true },
      });
      if (parked && parked.status !== UnmatchedDepositStatus.NEEDS_REVIEW) {
        return {
          kind: 'held-for-review',
          unmatchedDepositId: parked.id,
        } as const;
      }
    }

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
      // M-1: a delivery parked it earlier (chain not listed yet, or not matched then); it is settled now. I6: only a row
      // still NEEDS_REVIEW (checked above under the deposit lock; the WHERE repeats it).
      await tx.unmatchedDeposit.updateMany({
        where: {
          provider: OPENXSWITCH_PROVIDER,
          providerTransactionId: event.providerId,
          status: UnmatchedDepositStatus.NEEDS_REVIEW,
        },
        data: {
          status: UnmatchedDepositStatus.RESOLVED,
          resolvedAt: new Date(),
          resolvedBy: 'system',
          resolutionNote: `Settled automatically on crypto wallet ${wallet.id}: a later delivery matched the wallet's chain`,
        },
      });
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

    return { kind: 'moved', transaction, ours: Boolean(existing) } as const;
  });

  if (result.kind !== 'moved') return result;
  const { transaction } = result;

  const kind = notificationKind(event, result.ours);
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
  return { kind: 'moved', transaction };
}

/**
 * F3: a deposit event that matched `wallet`, while the transaction we hold for it (`existing`, found by OpenXSwitch's
 * id) is on another wallet or in another token. Runs inside applyWalletEvent's transaction, under the deposit lock.
 * Flags `existing` unless it is settled, parks a successful deposit we have not settled, applies nothing. The suspense
 * row carries the wallet's customer when `existing` is that customer's too, else none.
 */
async function recordDepositConflict(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  event: WalletEvent,
  existing: CryptoTransaction,
): Promise<Extract<WalletEventOutcome, { kind: 'record-conflict' }>> {
  const flagged = await flagUnsettledCryptoForReview(
    tx,
    existing.id,
    'record-conflict',
  );
  const parkedId =
    event.status === CRYPTO_TX_STATUS.SUCCESS
      ? await parkCryptoDeposit(
          tx,
          {
            providerTransactionId: event.providerId,
            providerReference: event.hash ?? event.providerId,
            amount: event.amount,
            tokenSymbol: event.token.symbol,
            userId: existing.userId === wallet.userId ? wallet.userId : null,
          },
          'RECORD_CONFLICT',
        )
      : null;
  return {
    kind: 'record-conflict',
    existingId: existing.id,
    flagged,
    parkedId,
  };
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

/** The transaction we hold for an event: none, one that agrees with it, or one on another wallet, type or token. */
type RecordedTransaction =
  | { kind: 'none' }
  | { kind: 'found'; transaction: CryptoTransaction }
  | { kind: 'conflict'; transaction: CryptoTransaction };

/**
 * Our own withdrawals are found by the key we sent, which is the row's id: the row exists before OpenXSwitch is called.
 * Never match on the hash. It can be missing, and a transfer between two customers has one hash for both sides.
 */
async function findTransaction(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  event: WalletEvent,
): Promise<RecordedTransaction> {
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { providerTransactionId: event.providerId },
  ];
  const rowId =
    event.type === TransactionType.WITHDRAW
      ? ourRowId(event.idempotencyKey)
      : null;
  if (rowId) ids.push({ id: rowId });

  const existing = await tx.cryptoTransaction.findFirst({ where: { OR: ids } });
  if (!existing) return { kind: 'none' };
  const agrees =
    existing.cryptoWalletId === wallet.id &&
    existing.type === event.type &&
    canonicalTokenSymbol(existing.tokenSymbol) ===
      canonicalTokenSymbol(event.token.symbol);
  return { kind: agrees ? 'found' : 'conflict', transaction: existing };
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

/**
 * M-1: a deposit flagged `chain-mismatch` by an earlier delivery is matched to this wallet now (applyWalletEvent only
 * runs for a matched wallet), so that flag no longer holds and the deposit is shown again. Other review reasons stay.
 */
function updateTransaction(
  tx: Prisma.TransactionClient,
  existing: CryptoTransaction,
  event: WalletEvent,
) {
  const mismatchCleared =
    existing.type === TransactionType.DEPOSIT &&
    existing.needsReview &&
    existing.reviewReason === ('chain-mismatch' satisfies ReviewReason);
  return tx.cryptoTransaction.update({
    where: { id: existing.id },
    data: {
      ...progressFields(event),
      ...(mismatchCleared ? { needsReview: false, reviewReason: null } : {}),
    },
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
 *
 * M-2: the line is keyed by (wallet, canonical token symbol, the wallet's canonical chain), never by the event's chain
 * text, so "BNB Smart Chain" and "bsc" events update one line. The unique index on that key backs it.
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
  const tokenSymbol = canonicalTokenSymbol(token.symbol);
  const chain = canonicalChain(wallet.chain);
  const asset = await tx.cryptoWalletAsset.findUnique({
    where: {
      cryptoWalletId_tokenSymbol_chain: {
        cryptoWalletId: wallet.id,
        tokenSymbol,
        chain,
      },
    },
  });

  if (!asset) {
    await tx.cryptoWalletAsset.create({
      data: {
        ticker: `${tokenSymbol}-${chain}`,
        cryptoWalletId: wallet.id,
        userId: wallet.userId,
        tokenName: token.name,
        tokenSymbol,
        chain,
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
