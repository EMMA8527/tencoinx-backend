import type { Prisma, WalletProviderId } from '@prisma/client';
import type { ProviderRejectedException } from '../../../common/errors/provider-rejected.exception';
import type { CryptoTxStatus } from '../lib/crypto-wallet-lock';
import type { ChainDirectory } from './chain-index';

/**
 * A company that holds customers' crypto wallets (D-036). A wallet belongs to one company for life, so everything about
 * an existing wallet goes to the company stored on it (WalletProviders.require), never to whichever is used today.
 *
 * An adapter speaks the company's language and nothing more: requests, credentials, parsing, statuses, what its errors
 * mean. The money rules are ours and stay outside: holds, locks, limits, the order of record, hold, send and find, the
 * review queue, and what a settled transaction does.
 *
 * `chain` in every request is the company's own name for the chain, taken from its `chains` (companyChain). A transaction
 * or a balance line it reports carries whatever it wrote, and is compared through `chains` too.
 */
export interface WalletProvider {
  readonly id: WalletProviderId;
  /** For logs, stored notes and answers to the company itself. Never shown to a customer. */
  readonly name: string;
  readonly chains: ChainDirectory;

  /**
   * Which account of the company the current credentials reach (B62): stored on a withdrawal before it is sent, so only
   * that account's "no record" can ever fail it. Reveals nothing about the key. Throws when none is configured.
   */
  accountRef(): Promise<string>;

  /**
   * Makes a wallet, or answers the one already made for this key. Throws on any failure, an answer without a wallet id or
   * an address included; nothing is stored then.
   */
  createAddress(request: CreateAddressRequest): Promise<CreatedAddress>;

  /** The wallet's balance lines for a token; lines that cannot be read are left out. Throws when they cannot be had. */
  tokenBalances(query: TokenBalanceQuery): Promise<TokenBalance[]>;

  estimateSend(query: EstimateSendQuery): Promise<SendEstimate>;

  /** Sends. Never throws for an answer it can name; a caller treats a throw as `unclear`. */
  send(order: SendOrder): Promise<SendResult>;

  /** What became of a send whose answer we may have lost. */
  findSend(query: FindSendQuery): Promise<SendLookup>;

  /** One transaction as the company's API gives it, or null when it cannot be read. Throws when it cannot be had. */
  fetchTransaction(
    providerTransactionId: string,
  ): Promise<WalletTransaction | null>;

  /**
   * Which transaction a webhook body (its signature already checked) is about. Nothing else in the body is ever used: the
   * transaction is fetched. Throws a 400 for a body that names none.
   */
  readWebhook(body: unknown): WebhookNotice;

  /**
   * Deposits the company has, one page per call: to find any whose webhook never came. `next` is null only once everything
   * since `since` was seen; a page that leaves that in doubt throws, or goes on. New deposits may put one on two pages,
   * never on none.
   */
  listIncoming(query: ListIncomingQuery): Promise<IncomingPage>;
}

export type CreateAddressRequest = {
  /** walletIdempotencyKey: the same for every request for this customer and chain. */
  idempotencyKey: string;
  /** The customer's reference at the company (User.walletRefId). */
  refId: string;
  chain: string;
};

export type CreatedAddress = {
  walletId: string;
  address: string;
  name: string;
  protocol: string;
  isEvmCompatible: boolean;
};

export type TokenBalanceQuery = {
  walletId: string;
  token: string;
  chain: string;
};

export type TokenBalance = {
  symbol: string;
  /** As the company wrote it: compare with balanceLineOnWalletChain. */
  chain: string;
  balance: Prisma.Decimal;
  updatedAt: Date;
};

export type EstimateSendQuery = {
  walletId: string;
  token: string;
  chain: string;
  address: string;
  /** Plain decimal text, in whole tokens. */
  amount: string;
};

export type SendEstimate =
  | {
      kind: 'estimate';
      /**
       * Who pays the network fee. `recipient`: it is taken out of the amount sent. The only kind the holds, the sale's
       * gross-up and the fee screen know; a company that charges on top needs those changed first, and adding it here
       * makes every place that assumes `recipient` fail to compile (assertRecipientPays).
       */
      bearer: 'recipient';
      /** As answered, unchecked: each caller decides what an unreadable fee means. */
      fee: string | null;
      feeInUsd: string | null;
      feeToken: string | null;
    }
  /** `reason`: the company's own words, only for a clear refusal of what the customer asked; null for anything else. */
  | { kind: 'unavailable'; reason: string | null; error: unknown };

/** Compiles only while the recipient always pays the network fee: every caller that relies on it goes through here. */
export const assertRecipientPays = (bearer: 'recipient'): void => void bearer;

export type SendOrder = {
  /** Our row's id: the webhook and findSend give it back. */
  idempotencyKey: string;
  /** Our reference, to find the send by when its answer was lost. */
  refId: string;
  /** accountRef() as recorded on the row. Sent with exactly that account's credentials, or refused unsent. */
  accountRef: string;
  walletId: string;
  token: string;
  chain: string;
  address: string;
  amount: string;
};

export type SendResult =
  | {
      kind: 'accepted';
      transactionId: string | undefined;
      hash: string | null | undefined;
      environment: string | undefined;
      network: string | undefined;
      fee: Prisma.Decimal | null;
      raw: Prisma.InputJsonObject;
    }
  /** Definitely not sent: the only answer that may release a hold. `refusal` is worded for the customer. */
  | { kind: 'refused'; refusal: ProviderRejectedException; error: unknown }
  /** It may still go through: the hold stays until the company says. */
  | { kind: 'unclear'; error: unknown };

export type FindSendQuery = {
  /** The company's id, when its answer reached us. */
  transactionId: string | null;
  idempotencyKey: string;
  refId: string;
  walletId: string;
  token: string;
};

export type SendLookup =
  | { kind: 'found'; transaction: WalletTransaction }
  /** A definite answer that the account `accountRef` has no such send. Proves nothing about another account. */
  | { kind: 'none'; accountRef: string }
  /** The id we stored names a transaction that is not this send. */
  | { kind: 'foreign' }
  /** Anything else: an error, a timeout, an odd answer. Never acted on. */
  | { kind: 'unclear'; reason: string };

/** A transaction from the company's API with every field we act on checked. Amounts are in whole tokens. */
export type WalletTransaction = {
  id: string;
  /** The key we sent, for a send of ours. */
  idempotencyKey: string | null;
  /** `unknown` is kept, not dropped, so the caller can flag the row (B41). */
  status: CryptoTxStatus | 'unknown';
  /** As the company wrote it, for logs and the review reason. */
  rawStatus: string | null;
  outgoing: boolean;
  walletId: string | null;
  /** As the company wrote it: compare through its ChainDirectory, never by text. */
  chain: string | null;
  tokenName: string | null;
  tokenSymbol: string;
  tokenTicker: string | null;
  tokenAddress: string | null;
  isNative: boolean;
  decimals: number;
  protocol: string | null;
  environment: string | null;
  network: string | null;
  amount: Prisma.Decimal;
  totalAmount: Prisma.Decimal | null;
  totalFee: Prisma.Decimal | null;
  fromAddress: string | null;
  toAddress: string | null;
  note: string | null;
  txHash: string | null;
  confirmation: string | null;
  /** When the company made the record; null when it does not say. */
  createdAt: Date | null;
  confirmedAt: Date | null;
  /** The whole answer, stored with our row. */
  raw: Record<string, unknown>;
};

export type WebhookNotice =
  | { kind: 'transaction'; transactionId: string }
  /** An event we do not act on; `event` is its name, for the log. */
  | { kind: 'ignored'; event: string };

export type ListIncomingQuery = {
  since: Date;
  /** `next` of the page before; null for the first. */
  cursor: string | null;
};

export type IncomingPage = {
  transactions: WalletTransaction[];
  /** Items that could not be read. Never silently dropped: any of them may be somebody's money. */
  unreadable: UnreadableItem[];
  next: string | null;
};

export type UnreadableItem = {
  /** The company's transaction id, when that much could be read: it can still be fetched by it. */
  id: string | null;
  /** The same for the same item, so one listed on every pass is reported once. Reveals nothing of its content. */
  fingerprint: string;
};
