import type {
  CryptoSaleState,
  CryptoTradeTransaction,
  MobileMoneyOperator,
  PaymentMethodType,
  PayoutAccount,
  Prisma,
  TradeProviderId,
  TransactionStatus,
} from '@prisma/client';
import type { ChargeRefusal } from '../../../services/quidax/quidax-mobile-money';
import type { VerifiedName } from '../../../utils/name-match.util';
import type { ReviewReason } from '../../reconciliation/review';
import type { BuyDestination } from '../lib/buy-destination';

/**
 * YC1 (D-022): what TENCOINX needs from a company that buys and sells crypto with our customers. Everything outside a
 * provider's own files speaks these types, so a provider's status words, field names and request order stay behind it.
 *
 * The shape follows what is shared, not one provider's steps:
 * - The caller owns everything about the customer and the money: identity, PIN, limits, the destination wallet, the price
 *   floor, the network-fee gross-up, the hold, the send and the trade row.
 * - The provider owns the order: how many calls it takes, in what order, what it checks in the answers, and what its
 *   later records mean for the trade.
 *
 * Contract for every implementation
 * - A method that throws an HttpException has a message fit for the customer; the provider's own text is only logged.
 * - A throw from placeBuy or placeSell means "record nothing": at most an unpaid, unfunded order is left at the provider,
 *   which lapses. A step whose lost answer could mean more than that is not part of placeBuy: it runs after the trade is
 *   saved, behind a claim, and its outcome comes from a lookup. Charging mobile money is one (MobileMoneyCharger).
 * - Amounts are Decimal. The one exception is PaymentInstructions.amountExpected, shown to the customer exactly as sent.
 * - No method is called inside a database transaction.
 */
export interface TradeProvider {
  readonly id: TradeProviderId;
  /** The company's name, for our logs. Never for a customer. */
  readonly name: string;

  /** The provider's own name for a chain (a stored chain, or any spelling knownChain knows). 400 when it does not trade on it. Pure, O(1). */
  resolveNetwork(chain: string): string;

  /** What a buy would give. May place an unpaid order (kind 'order') that placeBuy then uses. */
  quoteBuy(input: BuyOrderInput): Promise<TradeQuote>;

  /** What a sale would pay. Never places an order. */
  quoteSell(input: SellQuoteInput): Promise<IndicativeQuote>;

  /** Set by a provider whose buys can be paid by mobile money. */
  readonly mobileMoney?: MobileMoneyCharger;

  /** 503 when nothing can be asked of the company now (no key configured). Asks it nothing. */
  assertReady(): Promise<void>;

  /** Places the order and returns how the customer pays for it. Never takes money. */
  placeBuy(
    input: BuyOrderInput & { orderReference: string },
  ): Promise<PlacedBuy>;

  /** Places the order and returns where the crypto goes. The order is for exactly `amount`. */
  placeSell(input: PlaceSellInput): Promise<PlacedSell>;

  /**
   * Fetches the trade's order from the provider, by the reference we stored, and moves the trade to what it says. The one
   * path for webhooks and the reconciler. Never throws for a provider problem (kind 'unclear').
   */
  syncBuy(
    trade: CryptoTradeTransaction,
    now?: Date,
  ): Promise<SyncResult<BuyApplyResult>>;

  /** As syncBuy, for a sale. */
  syncSale(
    trade: CryptoTradeTransaction,
    now?: Date,
  ): Promise<SyncResult<SaleApplyResult>>;
}

/** Whom an order names: always the verified (KYC) identity (requireVerifiedIdentity, D-019), never a typed name. */
export interface TradeCustomer {
  readonly userId: string;
  readonly email: string;
  readonly name: VerifiedName;
}

export interface BuyOrderInput {
  customer: TradeCustomer;
  token: string;
  /** The network as configured on the asset and named in the answer; the order itself goes to destination.slug. */
  network: string;
  /** The customer's own wallet, found on the server (B97). */
  destination: BuyDestination;
  /** The wallet currency, upper case. */
  currency: string;
  fiatAmount: Prisma.Decimal;
  /** The route's way of paying. */
  paymentMethod: PaymentMethodType;
}

/**
 * Asks a mobile money operator for the customer's money. MobileMoneyBuys alone calls it, and only after claiming the
 * trade's charge row: neither method is safe to repeat. Never throws for a provider problem.
 */
export interface MobileMoneyCharger {
  charge(input: {
    orderReference: string;
    /** E.164 digits. */
    phoneNumber: string;
    operator: MobileMoneyOperator;
  }): Promise<ChargeAnswer>;
  /** Passes the customer's code on. Implementations neither store nor log it. */
  submitOtp(input: { orderReference: string; otp: string }): Promise<OtpAnswer>;
}

/** What is said to be charged, where the provider says. */
interface ChargeFigures {
  readonly amount: Prisma.Decimal | null;
  readonly fee: Prisma.Decimal | null;
}

export type ChargeAnswer =
  | ({ kind: 'awaiting-approval' } & ChargeFigures)
  | ({ kind: 'needs-otp' } & ChargeFigures)
  /** No charge exists. */
  | { kind: 'refused'; reason: ChargeRefusal }
  /** The provider says the charge failed, in words that could cover one that was made: the order decides. */
  | { kind: 'said-failed' }
  /** The customer may have been charged. */
  | { kind: 'unclear'; reason: string };

export type OtpAnswer =
  /** Taken. Not a payment: the order says when there is one. */
  | { kind: 'accepted' }
  | { kind: 'wrong' }
  /** Never looked at. */
  | { kind: 'not-sent' }
  | { kind: 'unclear'; reason: string };

export interface SellQuoteInput {
  token: string;
  network: string;
  currency: string;
  cryptoAmount: Prisma.Decimal;
}

export interface PlaceSellInput {
  customer: TradeCustomer;
  /** Our reference for this order, never used before: each attempt gets its own (F2). */
  orderReference: string;
  token: string;
  /** The chain as the wallet company lists it. */
  chain: string;
  currency: string;
  cryptoAmount: Prisma.Decimal;
  /**
   * The customer's own account, its name already matched to the verified one. For mobile money that name is the customer's
   * by construction and proves nothing (B115): the provider must resolve the owner itself.
   */
  payoutAccount: PayoutAccount;
}

/** A price with no order behind it. */
export interface IndicativeQuote {
  readonly kind: 'indicative';
  readonly fiatAmount: Prisma.Decimal;
  readonly cryptoAmount: Prisma.Decimal;
}

/** A price that is an unpaid order at the provider. */
export interface OrderQuote {
  readonly kind: 'order';
  readonly fiatAmount: Prisma.Decimal;
  readonly cryptoAmount: Prisma.Decimal;
  readonly orderReference: string;
  readonly providerReference: string;
}

export type TradeQuote = IndicativeQuote | OrderQuote;

/** How the customer pays for a buy. One variant per way of paying. */
export type PaymentInstructions =
  | {
      kind: typeof PaymentMethodType.BANK_TRANSFER;
      accountName: string;
      accountNumber: string;
      bankName: string;
      /** Exactly as the provider wrote it: the customer must pay this figure. */
      amountExpected: string;
      reference: string;
    }
  /** Nothing to show yet: the operator is asked once the trade is saved (MobileMoneyCharger). */
  | { kind: typeof PaymentMethodType.MOBILE_MONEY };

interface PlacedOrder {
  /** The trade's own reference, which the customer sees. */
  reference: string;
  /** Stored as sequenceId: what webhooks and the reconciler find and fetch the order by. */
  orderReference: string;
  /** Stored as transactionId. */
  providerTransactionId: string;
  fiatAmount: Prisma.Decimal;
}

export interface PlacedBuy extends PlacedOrder {
  cryptoAmount: Prisma.Decimal;
  cryptoCurrency: string;
  /** What the provider charges, in the fiat currency. */
  providerFee: Prisma.Decimal;
  payment: PaymentInstructions;
  /** The provider's answers as stored on the trade, for support. settlementInfo is also in the app's answer. */
  records: {
    settlementInfo: Prisma.InputJsonObject;
    fiatResponse: Prisma.InputJsonObject;
    tradeResponse: Prisma.InputJsonObject;
  };
}

export interface PlacedSell extends PlacedOrder {
  depositAddress: string;
  /** As PlacedBuy.records. bankInfo and settlementInfo are in the app's answer; account numbers are masked. */
  records: {
    bankInfo: Prisma.InputJsonObject;
    settlementInfo: Prisma.InputJsonObject;
    cryptoResponse: Prisma.InputJsonObject;
    tradeResponse: Prisma.InputJsonObject;
  };
}

export type SyncResult<T> =
  | { kind: 'applied'; result: T }
  /** Nothing usable was learnt and nothing changed: look again later. */
  | { kind: 'unclear'; reason: string };

export interface BuyApplyResult {
  /** The trade's status after this call. */
  status: TransactionStatus;
  /** True when this call moved it. */
  moved: boolean;
  /** Set when the trade is (now or already) waiting on a person because of this record. */
  review: ReviewReason | null;
}

export interface SaleApplyResult extends BuyApplyResult {
  state: CryptoSaleState;
}
