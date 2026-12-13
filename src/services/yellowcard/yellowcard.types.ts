import type { Prisma } from '@prisma/client';

/** Our own id for an order, Yellow Card's idempotency key. A UUID, saved before the order is placed and used once. */
export type SequenceId = string & { readonly __brand: 'YellowCardSequenceId' };
/** Yellow Card's id for an order. */
export type OrderId = string & { readonly __brand: 'YellowCardOrderId' };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Goes into a URL path: no dots or slashes, so it cannot name another route. */
const PATH_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function toSequenceId(text: string): SequenceId | null {
  return UUID.test(text) ? (text as SequenceId) : null;
}

export function toOrderId(text: string): OrderId | null {
  return PATH_SAFE_ID.test(text) ? (text as OrderId) : null;
}

// --------------------------------------------------------------------------------------------------------------------
// Results
// --------------------------------------------------------------------------------------------------------------------

/**
 * The error codes Yellow Card documents, with the HTTP status each comes with (docs/errors-api, and the examples in the
 * API reference: ValidationError, NotFoundError), plus WidgetQuoteValidationError, which the docs leave out and the sandbox
 * answers to a quote (2026-12-13). Nothing outside this list is ever a definite answer.
 */
export const YELLOW_CARD_ERROR_STATUS = {
  AuthenticationError: 401,
  PermissionError: 403,
  PaymentValidationError: 400,
  ValidationError: 400,
  InvalidRequestBody: 400,
  InvalidPhoneNumberFormat: 400,
  ResolveAccountError: 400,
  WidgetQuoteValidationError: 400,
  PaymentExpired: 400,
  PaymentInvalidState: 400,
  PaymentNotFound: 404,
  CollectionNotFoundError: 404,
  NotFoundError: 404,
} as const;

export type YellowCardErrorCode = keyof typeof YELLOW_CARD_ERROR_STATUS;

/** Why nothing happened. Holds no text of Yellow Card's, which may quote the customer's details. */
export type Refusal =
  /** We did not send it: this field of the input is missing, malformed, or an amount JSON cannot carry exactly. */
  | { readonly by: 'us'; readonly field: string }
  | { readonly by: 'yellow-card'; readonly code: YellowCardErrorCode };

export type UnclearReason =
  | 'timeout'
  | 'network'
  /** A status or error code the docs do not list as a definite answer for this call; 5xx included. */
  | 'unexpected-answer'
  /** A success status with a body that is not what the docs describe. */
  | 'unreadable-answer'
  /** A well-formed answer about something else than what we asked. */
  | 'answer-for-another-order'
  /** A refusal that speaks of an order already there. */
  | 'possible-duplicate';

export interface Unclear {
  readonly kind: 'unclear';
  readonly reason: UnclearReason;
  /** Yellow Card's HTTP status, or null when no answer came. */
  readonly httpStatus: number | null;
}

/**
 * Placing an order.
 * - `refused`: definite, no order exists for this sequenceId.
 * - `unclear`: there may be an order. Look it up by sequenceId; never place it again (docs-yellowcard-design.md 4.2).
 */
export type PlaceResult<Order> =
  | { readonly kind: 'placed'; readonly order: Order }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | Unclear;

/**
 * Accepting, denying, cancelling or refunding an order.
 * - `refused`: this call changed nothing. The order may already be in another state: fetch it.
 * - `unclear`: it may have been applied. Fetch the order.
 */
export type ActionResult<Order> =
  | { readonly kind: 'done'; readonly order: Order }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | Unclear;

/** Looking an order up. Right after placing one, `not_found` may only mean "not yet" (design 4.2). */
export type LookupResult<Order> =
  | { readonly kind: 'found'; readonly order: Order }
  | { readonly kind: 'not_found' }
  | Unclear;

/** Anything else we ask. */
export type ReadResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | Unclear;

// --------------------------------------------------------------------------------------------------------------------
// Reference data
// --------------------------------------------------------------------------------------------------------------------

export type PayMethod = 'bank' | 'momo';

/** GET /business/channels. `min` and `max` are in local currency; a `max` of 0 means no upper limit. */
export interface Channel {
  id: string;
  country: string;
  currency: string;
  /** `buy`: the customer pays in (Yellow Card's "deposit"). `sell`: the customer is paid ("withdraw"). */
  direction: 'buy' | 'sell' | 'other';
  method: PayMethod | 'other';
  /** Only when every status Yellow Card gives for the API says "active". */
  active: boolean;
  min: Prisma.Decimal | null;
  max: Prisma.Decimal | null;
  settlement: 'instant' | 'manual' | 'other';
  estimatedSettlementSeconds: Prisma.Decimal | null;
}

/** GET /business/networks: a bank or a mobile money operator. */
export interface Network {
  id: string;
  name: string;
  country: string | null;
  /** Null too for a bank that has one code per branch (an object, for some banks of KE, BW and GA). Orders use `id`. */
  code: string | null;
  accountType: 'phone' | 'bank' | 'other';
  active: boolean;
  channelIds: string[];
}

/** GET /business/channels/crypto: a coin and where it can go. */
export interface CryptoChannel {
  code: string;
  active: boolean;
  networks: CryptoNetwork[];
  /** Per local currency code. */
  buyMin: ReadonlyMap<string, Prisma.Decimal>;
  buyMax: ReadonlyMap<string, Prisma.Decimal>;
  sellMin: ReadonlyMap<string, Prisma.Decimal>;
  sellMax: ReadonlyMap<string, Prisma.Decimal>;
}

export interface CryptoNetwork {
  code: string;
  active: boolean;
  /** Null when Yellow Card does not say. Only `false` means an address is enough. */
  requiresMemo: boolean | null;
  contractAddress: string | null;
}

/** GET /business/rates: local currency units per 1 USD. A side that is 0 has no price: never use it. */
export interface Rate {
  code: string;
  locale: string | null;
  buy: Prisma.Decimal;
  sell: Prisma.Decimal;
  rateId: string | null;
  updatedAt: Date | null;
}

export interface FeeSchedule {
  /** 1.5 means 1.5%. */
  percentage: Prisma.Decimal | null;
  flatLocal: Prisma.Decimal | null;
  minLocal: Prisma.Decimal | null;
  maxLocal: Prisma.Decimal | null;
  tiers: {
    minAmount: Prisma.Decimal | null;
    maxAmount: Prisma.Decimal | null;
    percentage: Prisma.Decimal | null;
    feeLocal: Prisma.Decimal | null;
  }[];
}

/** POST /business/fees/get-config. Null when Yellow Card gives no such schedule. */
export interface FeeConfig {
  service: FeeSchedule | null;
  partner: FeeSchedule | null;
}

export interface FeeConfigInput {
  direction: 'buy' | 'sell';
  country: string;
  currency: string;
  method: PayMethod;
}

/** A sale is quoted by the crypto sold and nothing else: "provide cryptoAmount for Sell" (sandbox, 2026-12-13). */
export type QuoteInput = {
  currency: string;
  coin: CryptoCoin;
  network: CryptoNetworkCode;
  channelId: string;
} & (
  | { direction: 'buy'; localAmount: Prisma.Decimal }
  | { direction: 'sell'; cryptoAmount: Prisma.Decimal }
);

/** POST /business/api/quote. Indicative only: the price is set when the order is placed. */
export interface Quote {
  rate: Prisma.Decimal;
  localAmount: Prisma.Decimal | null;
  cryptoAmount: Prisma.Decimal | null;
  /** Buys: what the customer would receive. */
  cryptoReceived: Prisma.Decimal | null;
  /** Sells: what the customer would be paid. */
  fiatReceived: Prisma.Decimal | null;
  fees: OrderFees;
  localMin: Prisma.Decimal | null;
  localMax: Prisma.Decimal | null;
  expiresAt: Date | null;
}

/** POST /business/details/bank. Personal data: never logged. */
export interface ResolvedBankAccount {
  accountName: string;
  bankName: string | null;
}

/**
 * POST /business/details/momo. The answer names the operator only, NOT the owner of the number, so it is no proof that
 * the number is the customer's.
 */
export interface ResolvedMomoAccount {
  network: string;
}

/** GET /business/account. */
export interface AccountBalance {
  currency: string;
  currencyType: string | null;
  available: Prisma.Decimal;
}

// --------------------------------------------------------------------------------------------------------------------
// Orders
// --------------------------------------------------------------------------------------------------------------------

/** settlementInfo.cryptoCurrency and cryptoNetwork, as the submit pages list them. */
export const CRYPTO_COINS = [
  'USDT',
  'USDC',
  'PYUSD',
  'RLUSD',
  'EURC',
  'ETH',
] as const;
export type CryptoCoin = (typeof CRYPTO_COINS)[number];

export const CRYPTO_NETWORKS = [
  'TRC20',
  'ERC20',
  'BASE',
  'POLYGON',
  'SOL',
  'XLM',
  'BTC',
  'TON',
  'XRP',
  'CELO',
  'AVAX',
  'ADA',
  'APTOS',
] as const;
export type CryptoNetworkCode = (typeof CRYPTO_NETWORKS)[number];

/** The customer, always from the verified identity (D-019), never from typed profile fields. */
export interface OrderCustomer {
  /** users.uid: names the customer to Yellow Card without being personal data. */
  customerUid: string;
  name: string;
  /** ISO 3166 alpha-2. */
  country: string;
  /** E.164 with the leading +. */
  phone: string;
  email: string;
  /** As the customer declared it; null when they have not. The sandbox takes an order without one; live is unproven. */
  address: string | null;
  /** YYYY-MM-DD. Sent as MM/DD/YYYY. */
  dateOfBirth: string;
  idType: string;
  idNumber: string;
}

interface OrderInput {
  sequenceId: SequenceId;
  customer: OrderCustomer;
  country: string;
  currency: string;
  /**
   * false: the order waits in pending_approval for acceptReceive / acceptSend. The docs disagree on whether direct
   * settlement allows that (docs/direct-settlement says true; docs/buy-sell-digital-assets shows an accept step).
   */
  forceAccept: boolean;
}

/** A buy: the customer pays local currency and Yellow Card sends crypto to `walletAddress`. */
export interface ReceiveInput extends OrderInput {
  localAmount: Prisma.Decimal;
  payFrom:
    | { method: 'bank' }
    /** E.164 with the leading +; the operator's id from networks(). */
    | { method: 'momo'; phone: string; networkId: string };
  settlement: {
    walletAddress: string;
    coin: CryptoCoin;
    network: CryptoNetworkCode;
  };
  /** Where the hosted payment page returns to (South Africa; one page says Ivory Coast too). https. */
  redirectUrl?: string;
}

/** A sale: we send exactly `cryptoAmount` to the address in the answer and Yellow Card pays the customer. */
export interface SendInput extends OrderInput {
  payTo: {
    method: PayMethod;
    accountName: string;
    accountNumber: string;
    networkId: string;
  };
  settlement: {
    coin: CryptoCoin;
    network: CryptoNetworkCode;
    cryptoAmount: Prisma.Decimal;
    /** Required here: without it Yellow Card does not return the crypto of a failed payout by itself. */
    refundAddress: string;
  };
}

/**
 * Every order status in the API reference. What the sandbox really did (2026-12-13; the saved answers are replayed in
 * scripts/e2e/yellowcard-replay-checks.js). The last word of each line is where the order stopped:
 * - buy: pending_approval, process, processing, complete, settlement_pending, settlement_complete. So `complete` means
 *   paid, NOT finished: the crypto is still to come.
 * - buy whose crypto payout failed: ... complete, settlement_pending, pending_refund, refund_processing, refunded, with no
 *   call from us.
 * - buy not accepted in time: pending_approval, expired. Denied: pending_approval, denied. Payment failed: failed.
 * - sale: created, process, processing, complete. Here `complete` IS finished.
 * - sale whose payout failed: ... processing, pending_refund, refund_processing, then refunded or refund_failed.
 * The same word can therefore be final on one side and not on the other: never judge a status without the side.
 */
export const ORDER_STATUSES = [
  'pre_created',
  'created',
  'pending_approval',
  'pending_kyc',
  'process',
  'processing',
  'pending',
  'pending_refund',
  'pending_liquidity',
  'pending_provider',
  'pending_provider_liquidity',
  'refund_processing',
  'complete',
  'expired',
  'failed',
  'denied',
  'refunded',
  'cancelled',
  'rejected',
  'refund_failed',
  'pending_settlement',
  'pending_confirmation',
  'pending_hash_confirmation',
  'hash_confirmation_received',
  'settlement_pending',
  'settlement_processing',
  'settlement_complete',
  'settlement_failed',
  'pending_document',
  'document_completed',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Why an order failed (docs/error-codes plus the reference's own list). */
export const ORDER_ERROR_CODES = [
  'EXPIRED',
  'INVALID_RECIPIENT',
  'VALIDATION_FAILED',
  'INVALID_NETWORK',
  'INVALID_CURRENCY',
  'INSUFFICIENT_BALANCE',
  'REFUSED',
  'GATEWAY_TIMEOUT',
  'PROVIDER_ERROR',
  'POSSIBLE_DUPLICATE',
  'NEGATIVE_CRYPTO_AMOUNT',
  'FRAUD_CHECK',
  'NAME_MISMATCH',
  'OTHER_ERROR',
  'RECEIVE_AMOUNT_MISMATCH',
  'REFUNDED',
  'REFUND_FAILED',
  'SERVICE_UNAVAILABLE',
] as const;
export type OrderErrorCode = (typeof ORDER_ERROR_CODES)[number];

export interface UsdAndLocal {
  usd: Prisma.Decimal | null;
  local: Prisma.Decimal | null;
}

export interface OrderFees {
  service: UsdAndLocal;
  network: UsdAndLocal;
  partner: UsdAndLocal;
}

/** The crypto side of an order. The receive reference does not document it, the direct-settlement guide shows it. */
export interface OrderSettlement {
  coin: string | null;
  network: string | null;
  cryptoAmount: Prisma.Decimal | null;
  /** A buy: the customer's wallet. A sale: the address we must send to. */
  walletAddress: string | null;
  /** Set when the address needs a tag or memo. We do not support those: such an order must not be funded. */
  walletTag: string | null;
  refundAddress: string | null;
  cryptoUsdRate: Prisma.Decimal | null;
  cryptoLocalRate: Prisma.Decimal | null;
  expiresAt: Date | null;
  transactionHash: string | null;
  refundTransactionHash: string | null;
}

/**
 * What both kinds of order have. Only the ids, status, country and currency are certain to be there: every other field
 * is null when Yellow Card left it out, and a caller must treat a null it needs as a failed check. The customer's
 * details in the answer (name, date of birth, address, ID) are dropped here and never returned.
 *
 * The client has checked that the order is the one asked for, and nothing more. Country, currency, amounts, coin, network and
 * addresses are the caller's to compare with its own row before any money moves (docs-yellowcard-design.md 4.5).
 */
interface Order {
  id: OrderId;
  sequenceId: string;
  /** `unrecognised` goes to a person; the word itself is in `rawStatus`. */
  status: OrderStatus | 'unrecognised';
  rawStatus: string;
  /**
   * "Sub-status of the settlement leg, distinct from the top-level status". Null when there is none. Seen on buys only:
   * `pending` beside a top-level `complete`, then `complete` beside `settlement_complete`, or `failed` beside a refund. It
   * never says `settlement_complete` itself (B232).
   */
  settlementStatus: OrderStatus | 'unrecognised' | null;
  errorCode: OrderErrorCode | 'unrecognised' | null;
  country: string;
  currency: string;
  customerUid: string | null;
  usdAmount: Prisma.Decimal | null;
  /** convertedAmount. */
  localAmount: Prisma.Decimal | null;
  /** Local currency units per 1 USD. */
  rate: Prisma.Decimal | null;
  fees: OrderFees;
  directSettlement: boolean | null;
  settlement: OrderSettlement | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  expiresAt: Date | null;
}

export interface ReceiveOrder extends Order {
  side: 'receive';
  /** How the customer pays. Account numbers: for the customer's screen, never for a log. */
  payment: {
    bankName: string | null;
    accountName: string | null;
    accountNumber: string | null;
    /** Yellow Card's hosted page. Check https and the host before opening it. */
    link: string | null;
    reference: string | null;
  };
  refundFee: UsdAndLocal;
}

export interface SendOrder extends Order {
  side: 'send';
  /** The account to be paid, to compare with ours. Personal data: never logged. */
  payTo: {
    method: string | null;
    accountName: string | null;
    accountNumber: string | null;
    networkId: string | null;
  };
  cryptoReceived: Prisma.Decimal | null;
}
