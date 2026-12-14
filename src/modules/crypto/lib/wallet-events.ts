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
  WalletProviderId,
} from '@prisma/client';
import { isUUID } from 'class-validator';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { NotificationService } from '../../../services/notification/notification.service';
import type { CryptoNotificationKind } from '../../../services/notification/notification.event';
import { bestEffort } from '../../../utils/best-effort.util';
import { decimalString } from '../../../utils/decimal.util';
import { redactForLog } from '../../../utils/text.util';
import {
  logUserActivity,
  USER_ACTIVITY,
} from '../../../utils/user-activity.util';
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
import type {
  WalletProvider,
  WalletTransaction,
} from '../wallets/wallet-provider';
import { hasKnownStatus, verifiedWalletEvent } from './verified-wallet-event';
import { walletForChain } from './wallet-chain';
import {
  depositLockKey,
  suspenseProvider,
  WALLET_PROVIDER_NAMES,
} from './wallet-provider-keys';
import {
  applySaleSendOutcome,
  notifySaleSendOutcome,
  type SaleSendResult,
} from './crypto-sale';

export type WebhookDeps = {
  prisma: PrismaService;
  logger: Logger;
  notifications: NotificationService;
};

/** Asks for a deposit's balance to be fetched again later (crypto-balance-refresh.ts). Never throws. */
export type DepositBalanceRefresher = {
  request(cryptoTransactionId: string): Promise<void>;
};

export type WalletWebhookDeps = WebhookDeps & {
  /** The company whose webhook this is: it alone is asked, and only its wallets and transactions are touched. */
  provider: Pick<
    WalletProvider,
    | 'id'
    | 'name'
    | 'chains'
    | 'readWebhook'
    | 'fetchTransaction'
    | 'tokenBalances'
  >;
  balanceRefresh: DepositBalanceRefresher;
};

/**
 * What came of one wallet transaction, whoever asked about it. `message` is the webhook's answer. An unclear lookup is not
 * here: it throws (retryLater).
 */
export type WalletDelivery = { message: string } & (
  | {
      /** It is on record in our books at its own status; `moved` when this call put it there. */
      kind: 'recorded';
      type: WalletEvent['type'];
      status: CryptoTxStatus;
      moved: boolean;
      confirmedAt: Date | null;
    }
  /** Nothing was applied, and only a person settles it. A successful deposit is in unmatched_deposits. */
  | { kind: 'for-a-person'; status: WalletTransaction['status'] }
  | { kind: 'unknown-status'; rawStatus: string | null }
  /** On a wallet that is not a customer's. */
  | { kind: 'not-ours' }
);

/** At most this many of our wallets can share one provider wallet id (one per EVM chain); more is a data problem. */
const MAX_WALLETS_PER_PROVIDER_WALLET = 50;

/** A deposit or withdrawal event with every field we rely on checked. Built from the company's API, never a body. */
export type WalletEvent = {
  /** The company's transaction id. */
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
  /** When the company last changed the transaction; the balance in the event belongs to this moment. */
  occurredAt: Date;
  providerWalletId: string;
  token: {
    name: string;
    symbol: string;
    blockchain: string;
    contractAddress: string | null;
    isNative: boolean;
    decimals: number;
    /** The company's balance at `occurredAt`; null when the source carries none, and then the balance is left as is. */
    balance: Prisma.Decimal | null;
  };
  /** What only a new row is written with, as the company gave it. */
  details: Pick<
    WalletTransaction,
    | 'tokenTicker'
    | 'protocol'
    | 'fromAddress'
    | 'toAddress'
    | 'note'
    | 'environment'
    | 'network'
  >;
  raw: Record<string, unknown>;
};

/** The token fields a balance line is stored with (CryptoWalletAsset). */
export type WalletToken = Omit<WalletEvent['token'], 'balance'>;

/** An event only counts when it moves the transaction forward, so replays and late events change nothing. */
const STATUS_RANK: Record<CryptoTxStatus, number> = {
  pending: 0,
  failed: 1,
  success: 2,
};

/** Answered with a 502 so the company delivers the event again (OpenXSwitch: every 5 minutes, for up to 12 hours). */
function retryLater(name: string, reason: string): never {
  throw new BadGatewayException(
    `${name} could not confirm this transaction yet (${reason}); please retry`,
  );
}

/**
 * A wallet company's webhook (B36): the body gives a transaction id and nothing else, and settleWalletTransaction does the
 * rest. Call it only for a request whose signature was checked. 400 for a body without an id.
 */
export async function handleWalletWebhook(
  deps: WalletWebhookDeps,
  body: unknown,
): Promise<{ message: string }> {
  const { logger, provider } = deps;
  const notice = provider.readWebhook(body);
  if (notice.kind === 'ignored') {
    logger.log(`[${provider.name} Webhook] ignored method=${notice.event}`);
    return { message: 'Event ignored' };
  }
  const { message } = await settleWalletTransaction(deps, notice.transactionId);
  return { message };
}

/**
 * Records a wallet company's deposit or withdrawal (B36), known by its transaction id alone. The one way in for the webhook
 * and for the check that finds deposits whose webhook never came (wallet-deposit-check.service.ts). Amount, status, token,
 * wallet and balance are fetched from the company's API (the transaction, then the balances for a success), as AGENTS.md
 * §4 requires.
 *
 * B81 / M-1: the wallet is found by the company and its wallet id alone, then the transaction's chain must be the wallet's
 * chain under the canonical identity (wallet-chain.ts): a display name and a slug for one chain agree. Rows sharing one
 * wallet id (one EVM address on several chains) are told apart the same way. What cannot be matched to exactly one
 * wallet is never applied to any wallet and never shown to the customer:
 * - a chain text the list does not know (`unknown`) asks for a fresh list and answers 502, so the company delivers it
 *   again; a successful deposit is also parked in suspense (CHAIN_UNRESOLVED) so it is on record even if the retries
 *   run out. The delivery that matches settles it and resolves the suspense row.
 * - a chain that resolves elsewhere (`different`) or to more than one wallet or chain (`ambiguous`) is final: a deposit is
 *   parked (CHAIN_MISMATCH, CHAIN_AMBIGUOUS) for a person, our own withdrawal is flagged and keeps its hold.
 *
 * B2.3: a deposit that matches one wallet while the crypto transaction we hold for it is on another wallet or in another
 * token (F3) is parked (RECORD_CONFLICT) and that transaction flagged, never answered 400 and lost after the retries. A
 * deposit whose suspense row a person already resolved (I6) is never settled automatically.
 *
 * B2.4: a deposit we already settled that a verified answer now places on another chain, wallet or token (F-D) gets a
 * review-only suspense row (SETTLED_CONFLICT); the customer's history is left alone. One chain list snapshot per
 * delivery (F-B).
 *
 * Answers, as the webhook gives them: 200 once the event is recorded, already recorded (I1: also when the chain is unknown but the transaction is
 * already settled), not ours, or parked or flagged for a person; 502 whenever the re-fetch is unclear (timeout, 5xx, 404,
 * an unreadable or different transaction, a balance lookup that failed, a successful withdrawal with no balance line
 * yet, a chain the list does not know, or a chain list we needed and could not get), so the company retries; 400 only
 * for a body without an id, or a withdrawal event that names a withdrawal of ours on another wallet or token.
 *
 * A successful deposit with no balance line yet (M4) is recorded and answered 200: retrying could lose it after 12 hours.
 * Its balance is left as it was and refreshed by a queued job, or by the token's next event.
 */
export async function settleWalletTransaction(
  deps: WalletWebhookDeps,
  providerId: string,
): Promise<WalletDelivery> {
  const { prisma, logger, provider } = deps;
  const { name } = provider;
  let tx: WalletTransaction | null;
  try {
    tx = await provider.fetchTransaction(providerId);
  } catch (error) {
    logger.warn(
      `[${name} Webhook] re-fetch of ${providerId} failed: ${redactForLog(error)}`,
    );
    retryLater(name, 'lookup failed');
  }

  if (!tx) retryLater(name, 'unreadable transaction');
  if (tx.id !== providerId) {
    logger.error(
      `[${name} Webhook] asked for ${providerId}, ${name} returned ${tx.id}`,
    );
    retryLater(name, 'a different transaction came back');
  }
  if (!tx.walletId || !tx.chain)
    retryLater(name, 'no wallet on the transaction');

  const candidates = await prisma.cryptoWallet.findMany({
    where: { provider: provider.id, walletId: tx.walletId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MAX_WALLETS_PER_PROVIDER_WALLET,
  });

  // Normal for wallets that are not a customer's, such as our settlement wallet.
  if (candidates.length === 0) {
    logger.warn(
      `[${name} Webhook] transaction ${tx.id} ignored: no customer wallet ${tx.walletId}`,
    );
    return { kind: 'not-ours', message: 'Event ignored' };
  }

  const eventChain = tx.chain;
  const index = await provider.chains.snapshot().catch((error: unknown) => {
    logger.warn(
      `[${name} Webhook] chain list unavailable for ${tx.id}: ${redactForLog(error)}`,
    );
    return retryLater(name, 'chain list unavailable');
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

  if (!hasKnownStatus(tx)) {
    return flagUnknownStatus(deps, wallet, tx);
  }

  // B2.4 F-B: the snapshot the wallet was matched under; the delivery never reads the list again.
  const event = await verifiedWalletEvent(provider, index, tx, {
    walletId: tx.walletId,
    walletChain: wallet.chain,
    queryChain: eventChain,
    ownReference: tx.id,
  }).catch((error: unknown) => {
    logger.warn(
      `[${name} Webhook] balance re-fetch for ${tx.id} failed: ${redactForLog(error)}`,
    );
    return retryLater(name, 'balance lookup failed');
  });
  if (!event) retryLater(name, 'no balance for the token yet');

  const outcome = await applyWalletEvent(deps, wallet, event);
  switch (outcome.kind) {
    case 'moved':
    case 'unchanged':
      break;
    case 'record-conflict':
      logger.error(
        `[${name} Webhook] deposit ${event.providerId} matches crypto wallet=${wallet.id} (${event.token.symbol}), but crypto transaction=${outcome.existingId} is recorded on another wallet or token: ` +
          [
            outcome.flagged
              ? 'that transaction is flagged for review (record-conflict)'
              : 'that transaction is settled or already flagged; left as it is',
            outcome.parked
              ? `unmatched deposit=${outcome.parked.id} (${outcome.parked.reason})`
              : 'nothing parked',
            'nothing applied; needs a person',
          ].join('; '),
      );
      return forAPerson(tx);
    case 'held-for-review':
      logger.error(
        `[${name} Webhook] deposit ${event.providerId} matches crypto wallet=${wallet.id}, but ${describeHold(outcome.hold)}, which only a person settles: nothing applied`,
      );
      return forAPerson(tx);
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
        where: {
          provider_providerTransactionId: {
            provider: provider.id,
            providerTransactionId: event.providerId,
          },
        },
        select: { id: true },
      }));
    if (deposit) {
      logger.warn(
        `[${name} Webhook] deposit ${event.providerId} recorded without a balance line for ${event.token.symbol} on ${event.token.blockchain}: balance refresh queued`,
      );
      await deps.balanceRefresh.request(deposit.id);
    }
  }

  return {
    kind: 'recorded',
    type: event.type,
    status: event.status,
    moved: recorded !== null,
    confirmedAt: event.confirmedAt,
    message: recorded
      ? 'Webhook processed successfully'
      : 'Webhook already processed',
  };
}

const forAPerson = ({ status }: WalletTransaction): WalletDelivery => ({
  kind: 'for-a-person',
  status,
  message: 'Event flagged for review',
});

/** The hold in a log line: ids and enum values only. */
function describeHold(hold: DepositHold): string {
  switch (hold.by) {
    case 'suspense':
      return `unmatched deposit=${hold.unmatchedDepositId} is ${hold.status} (${hold.reason})`;
    case 'record-conflict-flag':
      return `crypto transaction=${hold.cryptoTransactionId} is flagged record-conflict${hold.parkedId ? ` (suspense: unmatched deposit=${hold.parkedId})` : ''}`;
    default: {
      const unreachable: never = hold;
      throw new Error(`Unhandled deposit hold ${JSON.stringify(unreachable)}`);
    }
  }
}

/** The company's idempotencyKey when it is one of our row ids (a uuid); anything else can name no row of ours. */
function ourRowId(idempotencyKey: string | null): string | null {
  return idempotencyKey !== null && isUUID(idempotencyKey)
    ? idempotencyKey
    : null;
}

/** The row we already hold for this transaction among `candidates`: by the company's id, or, for an outgoing one, our key. */
function recordedAmong(
  db: Prisma.TransactionClient,
  provider: WalletProviderId,
  candidates: readonly CryptoWallet[],
  tx: WalletTransaction,
) {
  const rowId = tx.outgoing ? ourRowId(tx.idempotencyKey) : null;
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { provider, providerTransactionId: tx.id },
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
 * M-1(a): the event's chain is not in the company's list (as we have it), so no wallet can be vouched for or ruled out.
 * Asks for a fresh list, parks a successful deposit not settled yet as CHAIN_UNRESOLVED (no balance change, nothing the
 * customer sees; parkCryptoDeposit skips a settled one), and answers 502 so the company delivers it again against the
 * fresher list. I1: a transaction we already settled (success can never move again, STATUS_RANK) is answered 200 at
 * once instead, so a late redelivery is not retried for 12 hours. Both are decided under the deposit lock, so a
 * settlement racing this delivery is seen. Logs carry provider ids and chain names only.
 */
async function deferUnknownChain(
  deps: WalletWebhookDeps,
  candidates: CryptoWallet[],
  tx: WalletTransaction,
  eventChain: string,
): Promise<WalletDelivery> {
  deps.provider.chains.requestRefresh();
  const { settledId, parkedId } = await deps.prisma.$transaction(async (db) => {
    await lockWalletDeposit(db, deps.provider.id, tx.id);
    const recorded = await recordedAmong(db, deps.provider.id, candidates, tx);
    if (recorded?.status === CRYPTO_TX_STATUS.SUCCESS) {
      return { settledId: recorded.id, parkedId: null };
    }
    const parked =
      !tx.outgoing &&
      hasKnownStatus(tx) &&
      tx.status === CRYPTO_TX_STATUS.SUCCESS
        ? await parkCryptoDeposit(
            db,
            suspenseFromTransaction(deps.provider.id, candidates, tx),
            'CHAIN_UNRESOLVED',
          )
        : null;
    return { settledId: null, parkedId: parked };
  });
  if (settledId) {
    deps.logger.warn(
      `[${deps.provider.name} Webhook] transaction ${tx.id} is on chain ${eventChain}, which the chain list does not know, and is already settled as crypto transaction=${settledId}: chain list refresh requested, nothing to retry`,
    );
    return {
      kind: 'recorded',
      type: tx.outgoing ? TransactionType.WITHDRAW : TransactionType.DEPOSIT,
      status: CRYPTO_TX_STATUS.SUCCESS,
      moved: false,
      confirmedAt: tx.confirmedAt,
      message: 'Webhook already processed',
    };
  }
  deps.logger.warn(
    `[${deps.provider.name} Webhook] transaction ${tx.id} is on chain ${eventChain}, which the chain list does not know (wallet ${tx.walletId} is on ${candidates.map((wallet) => wallet.chain).join(',')}): ` +
      `chain list refresh requested, retry asked${parkedId ? `, unmatched deposit=${parkedId} (CHAIN_UNRESOLVED)` : ''}`,
  );
  return retryLater(deps.provider.name, 'chain not in the chain list yet');
}

/**
 * M-1(b): the company's transaction names one of our customers' wallet ids but a chain none of those wallets is on, or
 * one that more than one wallet or chain answers to. Nothing is applied, nothing is attached to a guessed wallet, nothing
 * is dropped:
 * - our own withdrawal (found by the company's id or the key we sent) is flagged; its hold stays until a person decides;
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
 *
 * B2.4 F-D: when the transaction we hold is a deposit we already settled, the disagreement is put on record for a person
 * as a review-only SETTLED_CONFLICT suspense row (recordSettledConflict), in the same locked transaction; the deposit
 * itself stays as it is and stays in the customer's history.
 */
async function flagChainMismatch(
  deps: WalletWebhookDeps,
  candidates: CryptoWallet[],
  tx: WalletTransaction,
  eventChain: string,
  reason: Extract<UnmatchedDepositReason, 'CHAIN_MISMATCH' | 'CHAIN_AMBIGUOUS'>,
): Promise<WalletDelivery> {
  const { prisma, logger } = deps;
  const { settledId, settledConflictId, flaggedId, parkedId } =
    await prisma.$transaction(async (db) => {
      await lockWalletDeposit(db, deps.provider.id, tx.id);
      const recorded = await recordedAmong(
        db,
        deps.provider.id,
        candidates,
        tx,
      );
      if (recorded?.status === CRYPTO_TX_STATUS.SUCCESS) {
        const settledConflictId =
          !tx.outgoing && recorded.type === TransactionType.DEPOSIT
            ? await recordSettledConflict(
                db,
                suspenseFromTransaction(deps.provider.id, candidates, tx),
              )
            : null;
        return {
          settledId: recorded.id,
          settledConflictId,
          flaggedId: null,
          parkedId: null,
        };
      }
      const flagged =
        recorded &&
        (await flagUnsettledCryptoForReview(db, recorded.id, 'chain-mismatch'))
          ? recorded.id
          : null;
      const parked =
        !tx.outgoing &&
        hasKnownStatus(tx) &&
        tx.status === CRYPTO_TX_STATUS.SUCCESS
          ? await parkCryptoDeposit(
              db,
              suspenseFromTransaction(deps.provider.id, candidates, tx),
              reason,
            )
          : null;
      return {
        settledId: null,
        settledConflictId: null,
        flaggedId: flagged,
        parkedId: parked,
      };
    });

  const outcome = [
    flaggedId &&
      `crypto transaction=${flaggedId} flagged for review (chain-mismatch)`,
    parkedId && `unmatched deposit=${parkedId} (${reason})`,
    settledId &&
      `already settled as crypto transaction=${settledId}; left as it is`,
    settledConflictId &&
      `unmatched deposit=${settledConflictId} (SETTLED_CONFLICT, review only)`,
  ].filter(Boolean);
  logger.error(
    `[${deps.provider.name} Webhook] transaction ${tx.id} is on chain ${eventChain}, wallet ${tx.walletId} is on ${candidates.map((wallet) => wallet.chain).join(',')}: ` +
      (outcome.length
        ? outcome.join('; ')
        : 'nothing of ours to flag; needs a person'),
  );
  return forAPerson(tx);
}

/**
 * Serializes everything that settles, parks or flags one provider transaction (applyWalletEvent for a deposit,
 * flagChainMismatch, deferUnknownChain), so a delivery that parks or flags and one that settles cannot both win. Keyed by
 * the company's transaction id (not personal). Lock order: crypto wallet row (when held) -> this key; the paths that take
 * only this key cannot deadlock with it.
 *
 * I6: a person resolving a crypto suspense row (a future admin tool) must take this lock and update the row only
 * while it is NEEDS_REVIEW, in one transaction. applyWalletEvent then sees the decision and never settles that deposit.
 */
export async function lockWalletDeposit(
  db: Prisma.TransactionClient,
  provider: WalletProviderId,
  providerTransactionId: string,
): Promise<void> {
  const key = depositLockKey(provider, providerTransactionId);
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/** What a parked crypto deposit is recorded with, all from the verified re-fetch. */
type CryptoSuspense = {
  provider: WalletProviderId;
  providerTransactionId: string;
  /** The chain hash, or the company's id without one. */
  providerReference: string;
  amount: Prisma.Decimal;
  tokenSymbol: string;
  /** The customer, when every wallet the deposit could belong to is theirs. */
  userId: string | null;
};

/** The suspense record for a verified deposit event; `userId` only when the deposit is surely that customer's. */
function suspenseFromEvent(
  provider: WalletProviderId,
  event: WalletEvent,
  userId: string | null,
): CryptoSuspense {
  return {
    provider,
    providerTransactionId: event.providerId,
    providerReference: event.hash ?? event.providerId,
    amount: event.amount,
    tokenSymbol: event.token.symbol,
    userId,
  };
}

function suspenseFromTransaction(
  provider: WalletProviderId,
  candidates: readonly CryptoWallet[],
  tx: WalletTransaction,
): CryptoSuspense {
  const owners = new Set(candidates.map((wallet) => wallet.userId));
  return {
    provider,
    providerTransactionId: tx.id,
    providerReference: tx.txHash ?? tx.id,
    amount: tx.amount,
    tokenSymbol: tx.tokenSymbol,
    userId: owners.size === 1 ? candidates[0].userId : null,
  };
}

/** The reasons an unsettled crypto deposit is parked with (parkCryptoDeposit). */
type CryptoSuspenseReason = Extract<
  UnmatchedDepositReason,
  'CHAIN_MISMATCH' | 'CHAIN_AMBIGUOUS' | 'CHAIN_UNRESOLVED' | 'RECORD_CONFLICT'
>;

/**
 * B2.4 F-E: the suspense reasons a later delivery may settle, resolving the row as "system" (applyWalletEvent). They
 * are the chain reasons: the deposit was parked because of how its chain text read under the list we had then, and a
 * delivery that now matches exactly one wallet under the canonical identity (a fresher list, or the company's corrected
 * text) is the answer the row was waiting for. Never RECORD_CONFLICT (our own record disagrees with the company) or
 * SETTLED_CONFLICT (review only, the deposit is already credited): no list settles those, and an open row with either
 * holds the deposit for a person (held-for-review).
 */
const SETTLED_BY_A_MATCHING_DELIVERY = [
  'CHAIN_UNRESOLVED',
  'CHAIN_MISMATCH',
  'CHAIN_AMBIGUOUS',
] as const satisfies readonly CryptoSuspenseReason[];
const SETTLED_BY_A_MATCHING_DELIVERY_SET: ReadonlySet<UnmatchedDepositReason> =
  new Set(SETTLED_BY_A_MATCHING_DELIVERY);

/**
 * The open (NEEDS_REVIEW) suspense reasons a firmer `reason` replaces, so the row says why it must wait for a person:
 * - CHAIN_MISMATCH, CHAIN_AMBIGUOUS replace CHAIN_UNRESOLVED (the chain now reads; it is still not one wallet's);
 * - B2.5 N-1: RECORD_CONFLICT replaces every chain reason. Left as a chain reason, a later delivery that matched one
 *   wallet would settle it (SETTLED_BY_A_MATCHING_DELIVERY), although two verified answers disagree about it.
 * A row a person resolved, or a RECORD_CONFLICT or SETTLED_CONFLICT row, is never rewritten. Pure; O(1).
 */
function suspenseReasonsReplacedBy(
  reason: CryptoSuspenseReason,
): readonly CryptoSuspenseReason[] {
  switch (reason) {
    case 'CHAIN_UNRESOLVED':
      return [];
    case 'CHAIN_MISMATCH':
    case 'CHAIN_AMBIGUOUS':
      return ['CHAIN_UNRESOLVED'];
    case 'RECORD_CONFLICT':
      return SETTLED_BY_A_MATCHING_DELIVERY;
    default: {
      const unreachable: never = reason;
      throw new Error(`Unhandled suspense reason ${String(unreachable)}`);
    }
  }
}

/**
 * M-1: a successful deposit we cannot settle, recorded once in suspense from the verified re-fetch: the token symbol,
 * amount, chain hash and the company's id; the customer when known. A firmer reason replaces a weaker one on a row
 * still open (suspenseReasonsReplacedBy). Nothing is parked when the deposit is already settled.
 * Call inside a transaction holding lockWalletDeposit for this transaction (B2.3 F2: the caller's lookup, flag and
 * this parking are one locked unit). Returns the suspense row's id, or null when nothing was parked. Idempotent: the
 * unique (provider, provider transaction id) index plus ON CONFLICT DO NOTHING.
 */
async function parkCryptoDeposit(
  db: Prisma.TransactionClient,
  deposit: CryptoSuspense,
  reason: CryptoSuspenseReason,
): Promise<string | null> {
  const { providerTransactionId } = deposit;
  const provider = suspenseProvider(deposit.provider);
  const settled = await db.cryptoTransaction.findFirst({
    where: {
      provider: deposit.provider,
      providerTransactionId,
      status: CRYPTO_TX_STATUS.SUCCESS,
    },
    select: { id: true },
  });
  if (settled) return null;
  await db.unmatchedDeposit.createMany({
    data: [
      {
        provider,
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
  const replaced = suspenseReasonsReplacedBy(reason);
  if (replaced.length > 0) {
    await db.unmatchedDeposit.updateMany({
      where: {
        provider,
        providerTransactionId,
        status: UnmatchedDepositStatus.NEEDS_REVIEW,
        reason: { in: [...replaced] },
      },
      data: { reason },
    });
  }
  const row = await db.unmatchedDeposit.findUniqueOrThrow({
    where: {
      provider_providerTransactionId: {
        provider,
        providerTransactionId,
      },
    },
    select: { id: true },
  });
  return row.id;
}

/**
 * B2.4 F-D: a deposit we already settled (credited, in the customer's history) that a verified answer now places on
 * another chain, wallet or token. The crypto transaction is left exactly as it is: flagging it would hide a credited
 * deposit from the customer's history (B2.3 F2), and nothing is reversed automatically. What is written is a durable
 * record for a person: the deposit's suspense row with reason SETTLED_CONFLICT, NEEDS_REVIEW, from the verified answer.
 *
 * SETTLED_CONFLICT is review only, never creditable: the money was already credited once. No delivery resolves it
 * (SETTLED_BY_A_MATCHING_DELIVERY), and a person resolving it records a decision, never a credit (schema.prisma
 * UnmatchedDeposit, NOTES.md).
 *
 * The suspense table holds one row per OpenXSwitch transaction, so a row parked before the deposit settled (resolved by
 * that settlement, or by a person) is reopened as SETTLED_CONFLICT, and its earlier reason and resolution are kept in the
 * note. A row already SETTLED_CONFLICT is left alone, whatever its status: replays add nothing and a person's decision
 * on it stands. Call inside a transaction holding lockWalletDeposit. Returns the row's id. O(1) queries.
 */
async function recordSettledConflict(
  db: Prisma.TransactionClient,
  deposit: CryptoSuspense,
): Promise<string> {
  const { providerTransactionId } = deposit;
  const provider = suspenseProvider(deposit.provider);
  const facts = {
    providerReference: deposit.providerReference,
    amount: deposit.amount,
    currency: canonicalTokenSymbol(deposit.tokenSymbol),
    userId: deposit.userId,
    reason: UnmatchedDepositReason.SETTLED_CONFLICT,
    status: UnmatchedDepositStatus.NEEDS_REVIEW,
  };
  const prior = await db.unmatchedDeposit.findUnique({
    where: {
      provider_providerTransactionId: {
        provider,
        providerTransactionId,
      },
    },
    select: {
      id: true,
      reason: true,
      status: true,
      resolvedAt: true,
      resolvedBy: true,
      resolutionNote: true,
    },
  });
  if (!prior) {
    const created = await db.unmatchedDeposit.create({
      data: { provider, providerTransactionId, ...facts },
      select: { id: true },
    });
    return created.id;
  }
  if (prior.reason === UnmatchedDepositReason.SETTLED_CONFLICT) return prior.id;
  const earlier = [
    `${prior.reason}, ${prior.status}`,
    prior.resolvedBy && `by ${prior.resolvedBy}`,
    prior.resolvedAt && `at ${prior.resolvedAt.toISOString()}`,
  ]
    .filter(Boolean)
    .join(' ');
  await db.unmatchedDeposit.update({
    where: { id: prior.id },
    data: {
      ...facts,
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: `Reopened: the deposit is settled, and ${WALLET_PROVIDER_NAMES[deposit.provider]} now places it on another chain, wallet or token. Earlier: ${earlier}${prior.resolutionNote ? ` (${prior.resolutionNote})` : ''}`,
    },
  });
  return prior.id;
}

/**
 * B41: a status we cannot interpret is never acted on. Our open withdrawal is flagged for a person (once) and leaves the
 * reconciler's scan, so its hold stays until someone decides; anything else is logged. Answered 200: retrying the same
 * unknown status for 12 hours would change nothing.
 */
async function flagUnknownStatus(
  { prisma, logger, provider }: WalletWebhookDeps,
  wallet: CryptoWallet,
  tx: WalletTransaction,
): Promise<WalletDelivery> {
  const { rawStatus } = tx;
  const status = rawStatus ?? 'none';
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { provider: provider.id, providerTransactionId: tx.id },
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
      `[${provider.name} Webhook] transaction ${tx.id} has unknown status=${status}; nothing of ours is open for it`,
    );
    return {
      kind: 'unknown-status',
      rawStatus,
      message: 'Event ignored: unknown status',
    };
  }

  const flagged = await flagCryptoForReview(
    prisma,
    ours.id,
    'unknown-provider-status',
  );
  if (flagged) {
    logger.error(
      `[${provider.name} Webhook] crypto withdrawal=${ours.id} transaction=${tx.id} unknown status=${status}: flagged for review`,
    );
  }
  return {
    kind: 'unknown-status',
    rawStatus,
    message: 'Event flagged for review',
  };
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
   * `parked`: the suspense row: RECORD_CONFLICT for a successful deposit we have not settled, SETTLED_CONFLICT (B2.4
   * F-D, review only) when the transaction we hold is settled; null when nothing was parked.
   */
  | {
      kind: 'record-conflict';
      existingId: string;
      flagged: boolean;
      parked: {
        id: string;
        reason: Extract<
          UnmatchedDepositReason,
          'RECORD_CONFLICT' | 'SETTLED_CONFLICT'
        >;
      } | null;
    }
  /** Nothing applied automatically: a person must decide (DepositHold says why). */
  | { kind: 'held-for-review'; hold: DepositHold };

/** Why a deposit is held for a person rather than applied. */
export type DepositHold =
  /**
   * I6 / B2.4 F-E: the deposit's suspense row was resolved in review, or is open with a reason no delivery settles
   * (RECORD_CONFLICT, SETTLED_CONFLICT).
   */
  | {
      by: 'suspense';
      unmatchedDepositId: string;
      status: UnmatchedDepositStatus;
      reason: UnmatchedDepositReason;
    }
  /**
   * B2.5 N-1(b): the crypto transaction we hold for it is flagged `record-conflict` (two verified answers disagree),
   * and no delivery lifts that flag. `parkedId`: the deposit's suspense row when this was a successful delivery
   * (parked as RECORD_CONFLICT, or the row already there, which a person's decision or a firmer reason keeps as it
   * is); null for a pending or failed delivery, or when the deposit is settled.
   */
  | {
      by: 'record-conflict-flag';
      cryptoTransactionId: string;
      parkedId: string | null;
    };

/**
 * Records one wallet event under the wallet lock (and, for a deposit, the deposit lock): moves the transaction forward
 * (never back) and saves the company's balance. The one path for the webhook and the reconciliation job. Notifies only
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
 * - B2.4 F-E: only for the chain reasons (SETTLED_BY_A_MATCHING_DELIVERY). An open RECORD_CONFLICT or SETTLED_CONFLICT
 *   row holds the deposit for a person (held-for-review).
 * - B2.5 N-1(b): a transaction we hold flagged `record-conflict` holds the deposit too, checked first, whatever the
 *   suspense row says; a successful delivery is parked (RECORD_CONFLICT) so it is on record for that person.
 * - B2.4 F-C: a settlement that saw an open row must resolve exactly that row (count 1). Anything else means a writer
 *   changed it without the deposit lock: the transaction is rolled back (nothing credited) and the delivery answered
 *   502, so the next one sees the row as it now is.
 */
export async function applyWalletEvent(
  { prisma, logger, notifications }: WebhookDeps,
  wallet: CryptoWallet,
  event: WalletEvent,
): Promise<WalletEventOutcome> {
  const { token } = event;
  const name = WALLET_PROVIDER_NAMES[wallet.provider];
  const result = await prisma.$transaction(async (tx) => {
    await lockCryptoWallet(tx, wallet.id);
    if (event.type === TransactionType.DEPOSIT) {
      await lockWalletDeposit(tx, wallet.provider, event.providerId);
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
    // B2.5 N-1(b): a record conflict is never lifted by a delivery, whatever the suspense row says (it may still carry
    // a chain reason, or none for a conflict met while pending). A success is parked, so it is on record for a person.
    if (
      event.type === TransactionType.DEPOSIT &&
      existing &&
      isFlaggedRecordConflict(existing)
    ) {
      const parkedId =
        event.status === CRYPTO_TX_STATUS.SUCCESS
          ? await parkCryptoDeposit(
              tx,
              suspenseFromEvent(wallet.provider, event, wallet.userId),
              'RECORD_CONFLICT',
            )
          : null;
      return {
        kind: 'held-for-review',
        hold: {
          by: 'record-conflict-flag',
          cryptoTransactionId: existing.id,
          parkedId,
        },
      } as const;
    }
    if (existing && STATUS_RANK[event.status] <= statusRank(existing))
      return { kind: 'unchanged' } as const;

    let openParkedId: string | null = null;
    if (event.type === TransactionType.DEPOSIT) {
      const parked = await tx.unmatchedDeposit.findUnique({
        where: {
          provider_providerTransactionId: {
            provider: suspenseProvider(wallet.provider),
            providerTransactionId: event.providerId,
          },
        },
        select: { id: true, status: true, reason: true },
      });
      if (parked) {
        if (
          parked.status !== UnmatchedDepositStatus.NEEDS_REVIEW ||
          !SETTLED_BY_A_MATCHING_DELIVERY_SET.has(parked.reason)
        ) {
          return {
            kind: 'held-for-review',
            hold: {
              by: 'suspense',
              unmatchedDepositId: parked.id,
              status: parked.status,
              reason: parked.reason,
            },
          } as const;
        }
        openParkedId = parked.id;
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
      // M-1: a delivery parked it earlier (chain not listed yet, or not matched then); it is settled now. I6 / F-E: only a
      // row still NEEDS_REVIEW with a chain reason (checked above under the deposit lock; the WHERE repeats it).
      const resolved = await tx.unmatchedDeposit.updateMany({
        where: {
          provider: suspenseProvider(wallet.provider),
          providerTransactionId: event.providerId,
          status: UnmatchedDepositStatus.NEEDS_REVIEW,
          reason: { in: [...SETTLED_BY_A_MATCHING_DELIVERY] },
        },
        data: {
          status: UnmatchedDepositStatus.RESOLVED,
          resolvedAt: new Date(),
          resolvedBy: 'system',
          resolutionNote: `Settled automatically on crypto wallet ${wallet.id}: a later delivery matched the wallet's chain`,
        },
      });
      // F-C: the row seen open must be the row resolved, or this credit would sit beside a decision made in review.
      if (openParkedId !== null && resolved.count !== 1) {
        logger.error(
          `[${name} Webhook] deposit ${event.providerId}: unmatched deposit=${openParkedId} changed between the read and the resolve (resolved ${resolved.count}); a writer skipped the deposit lock. Rolled back, nothing credited`,
        );
        retryLater(name, 'the parked deposit changed in review');
      }
      await logUserActivity(tx, {
        userId: wallet.userId,
        action: USER_ACTIVITY.CRYPTO_DEPOSIT_RECEIVED,
        description: `Deposit of ${decimalString(event.amount)} ${token.symbol} on ${token.blockchain} received`,
        meta: { reference: transaction.reference, hash: transaction.hash },
      });
    }

    if (!existing && event.type === TransactionType.WITHDRAW) {
      logger.warn(
        `[${name} Webhook] withdrawal ${event.providerId} was not started by this API`,
      );
    }

    // B26: a withdrawal that is a sale's send moves its sale in this transaction, under this wallet lock. Pending says
    // nothing new (the sale is SENDING from the moment it is recorded).
    let sale: SaleSendResult | null = null;
    if (
      existing &&
      event.type === TransactionType.WITHDRAW &&
      event.status !== CRYPTO_TX_STATUS.PENDING
    ) {
      sale = await applySaleSendOutcome(
        tx,
        transaction.id,
        event.status === CRYPTO_TX_STATUS.SUCCESS ? 'succeeded' : 'failed',
      );
    }

    return {
      kind: 'moved',
      transaction,
      startedByUs: existing !== null && startedByUs(existing),
      sale,
    } as const;
  });

  if (result.kind !== 'moved') return result;
  const { transaction } = result;

  // B26: a sale's send is told as the sale (crypto.sell.*), never as a withdrawal the customer did not ask for.
  if (result.sale) {
    await notifySaleSendOutcome({ notifications, logger }, result.sale);
    return { kind: 'moved', transaction };
  }

  const kind = notificationKind(event, result.startedByUs);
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
 * F3: a deposit event that matched `wallet`, while the transaction we hold for it (`existing`, found by the company's
 * id) is on another wallet or in another token. Runs inside applyWalletEvent's transaction, under the deposit lock.
 * Flags `existing` unless it is settled, parks a successful deposit we have not settled, applies nothing. B2.4 F-D: when
 * `existing` is settled, the disagreement is recorded as a review-only SETTLED_CONFLICT row instead (whatever this
 * event's status), and `existing` stays as it is. The suspense row carries the wallet's customer when `existing` is that
 * customer's too, else none.
 */
async function recordDepositConflict(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  event: WalletEvent,
  existing: CryptoTransaction,
): Promise<Extract<WalletEventOutcome, { kind: 'record-conflict' }>> {
  const deposit = suspenseFromEvent(
    wallet.provider,
    event,
    existing.userId === wallet.userId ? wallet.userId : null,
  );
  if (existing.status === CRYPTO_TX_STATUS.SUCCESS) {
    return {
      kind: 'record-conflict',
      existingId: existing.id,
      flagged: false,
      parked: {
        id: await recordSettledConflict(tx, deposit),
        reason: UnmatchedDepositReason.SETTLED_CONFLICT,
      },
    };
  }
  const flagged = await flagUnsettledCryptoForReview(
    tx,
    existing.id,
    'record-conflict',
  );
  const parkedId =
    event.status === CRYPTO_TX_STATUS.SUCCESS
      ? await parkCryptoDeposit(tx, deposit, 'RECORD_CONFLICT')
      : null;
  return {
    kind: 'record-conflict',
    existingId: existing.id,
    flagged,
    parked: parkedId
      ? { id: parkedId, reason: UnmatchedDepositReason.RECORD_CONFLICT }
      : null,
  };
}

/** Deposits on success; our own withdrawals when they finish. Pending moves and foreign withdrawals say nothing. */
function notificationKind(
  event: WalletEvent,
  startedByUs: boolean,
): CryptoNotificationKind | null {
  if (event.type === TransactionType.DEPOSIT) {
    return event.status === CRYPTO_TX_STATUS.SUCCESS
      ? 'crypto.deposit.credited'
      : null;
  }
  if (!startedByUs) return null;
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
 * Our own withdrawals are found by the key we sent, which is the row's id: the row exists before the company is called.
 * Never match on the hash. It can be missing, and a transfer between two customers has one hash for both sides.
 */
async function findTransaction(
  tx: Prisma.TransactionClient,
  wallet: CryptoWallet,
  event: WalletEvent,
): Promise<RecordedTransaction> {
  const ids: Prisma.CryptoTransactionWhereInput[] = [
    { provider: wallet.provider, providerTransactionId: event.providerId },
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
 * B300: whether the customer asked us for this withdrawal. Having a row is not enough: one made at the company itself gets
 * a row from its first event. recordWithdrawal alone stores a key and the sending account; a refusal frees the key only.
 */
function startedByUs(transaction: CryptoTransaction): boolean {
  return (
    transaction.providerAccount !== null || transaction.idempotencyKey !== null
  );
}

/** B2.3 F3: flagged because two verified answers disagree about it; only a person clears that (review.ts). */
function isFlaggedRecordConflict(transaction: CryptoTransaction): boolean {
  return (
    transaction.needsReview &&
    transaction.reviewReason === ('record-conflict' satisfies ReviewReason)
  );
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
    webhookMetaData: event.raw as Prisma.InputJsonObject,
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
  const { details, token } = event;
  return tx.cryptoTransaction.create({
    data: {
      provider: wallet.provider,
      reference: event.reference,
      tokenName: token.name,
      tokenSymbol: token.symbol,
      tokenTicker: details.tokenTicker ?? `${token.symbol}_${token.blockchain}`,
      blockchain: token.blockchain,
      protocol: details.protocol ?? wallet.protocol,
      contractAddress: token.contractAddress,
      isNative: token.isNative,
      decimals: token.decimals,
      fromAddress: details.fromAddress,
      toAddress: details.toAddress,
      amount: event.amount,
      totalAmount: event.totalAmount ?? event.amount,
      note: details.note,
      environment: details.environment,
      network: details.network,
      type: event.type,
      userId: wallet.userId,
      cryptoWalletId: wallet.id,
      ...progressFields(event),
    },
  });
}

/**
 * Overwrites the balance with the company's own figure, unless a newer one is already stored.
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
