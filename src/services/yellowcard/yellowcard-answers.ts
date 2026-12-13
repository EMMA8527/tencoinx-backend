import { Prisma } from '@prisma/client';
import { cleanJson } from '../../utils/text.util';
import { exactDecimal, JsonNumber } from './yellowcard-json';
import {
  type AccountBalance,
  type Channel,
  type CryptoChannel,
  type FeeConfig,
  type FeeSchedule,
  type Network,
  ORDER_ERROR_CODES,
  ORDER_STATUSES,
  type OrderFees,
  type OrderSettlement,
  type Quote,
  type Rate,
  type ReceiveOrder,
  type ResolvedBankAccount,
  type ResolvedMomoAccount,
  type SendOrder,
  toOrderId,
  type UsdAndLocal,
} from './yellowcard.types';

/**
 * Reads Yellow Card's answers (parsed by parseExactJson) into our types. A field with the wrong type, or a needed one that
 * is missing, throws UnreadableAnswer, which the client turns into an `unclear` result. Fields we do not use are ignored,
 * so an addition on their side breaks nothing. Each reader is O(size of the answer).
 */

/** `field` is a path of field names we wrote ourselves, safe to log; the value never is. */
export class UnreadableAnswer extends Error {
  constructor(readonly field: string) {
    super(`unreadable field ${field}`);
  }
}

const MAX_TEXT_LENGTH = 2_048;
const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

/** A JSON object and where it sits. JSON null counts as absent. */
class Fields {
  private constructor(
    private readonly values: Readonly<Record<string, unknown>>,
    private readonly at: string,
  ) {}

  static of(value: unknown, at: string): Fields {
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      value instanceof JsonNumber
    ) {
      throw new UnreadableAnswer(at);
    }
    return new Fields(value as Record<string, unknown>, at);
  }

  fail(name: string): never {
    throw new UnreadableAnswer(`${this.at}.${name}`);
  }

  private get(name: string): unknown {
    return Object.hasOwn(this.values, name) ? this.values[name] : null;
  }

  optionalText(name: string): string | null {
    const value = this.get(name);
    if (value === null) return null;
    if (typeof value !== 'string' || value.length > MAX_TEXT_LENGTH) {
      return this.fail(name);
    }
    return cleanJson(value).trim() || null;
  }

  text(name: string): string {
    return this.optionalText(name) ?? this.fail(name);
  }

  /** As optionalText, but null when the field holds an object instead. */
  textUnlessObject(name: string): string | null {
    const value = this.get(name);
    const isObject =
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof JsonNumber);
    return isObject ? null : this.optionalText(name);
  }

  optionalFlag(name: string): boolean | null {
    const value = this.get(name);
    if (value === null || typeof value === 'boolean') return value;
    return this.fail(name);
  }

  /** An exact number, which may be below zero. */
  signed(name: string): Prisma.Decimal {
    const value = this.get(name);
    return (
      (value instanceof JsonNumber ? exactDecimal(value) : null) ??
      this.fail(name)
    );
  }

  /** An exact number of zero or more. */
  optionalAmount(name: string): Prisma.Decimal | null {
    if (this.get(name) === null) return null;
    const value = this.signed(name);
    return value.lt(0) ? this.fail(name) : value;
  }

  amount(name: string): Prisma.Decimal {
    return this.optionalAmount(name) ?? this.fail(name);
  }

  positive(name: string): Prisma.Decimal {
    const value = this.signed(name);
    return value.gt(0) ? value : this.fail(name);
  }

  /** An ISO 8601 text with a zone, or milliseconds since 1970 (the rates pages show both). */
  optionalDate(name: string): Date | null {
    const value = this.get(name);
    if (value === null) return null;
    let time = Number.NaN;
    if (typeof value === 'string' && ISO_DATE.test(value)) {
      time = Date.parse(value);
    } else if (value instanceof JsonNumber && /^\d{13}$/.test(value.source)) {
      time = Number(value.source);
    }
    return Number.isNaN(time) ? this.fail(name) : new Date(time);
  }

  optionalFields(name: string): Fields | null {
    const value = this.get(name);
    return value === null ? null : Fields.of(value, `${this.at}.${name}`);
  }

  optionalList<T>(name: string, read: (item: unknown, at: string) => T): T[] {
    const value = this.get(name);
    if (value === null) return [];
    if (!Array.isArray(value)) return this.fail(name);
    const at = `${this.at}.${name}[]`;
    return value.map((item: unknown) => read(item, at));
  }

  list<T>(name: string, read: (item: Fields) => T): T[] {
    if (this.get(name) === null) return this.fail(name);
    return this.optionalList(name, (item, at) => read(Fields.of(item, at)));
  }

  /** The object's own keys, each with its value as an object. */
  entries(): [string, Fields][] {
    return Object.entries(this.values).map(([key, value]) => [
      key,
      Fields.of(value, `${this.at}{}`),
    ]);
  }

  /** An object of amounts, e.g. limits per currency; empty when absent. */
  amounts(name: string): ReadonlyMap<string, Prisma.Decimal> {
    const inner = this.optionalFields(name);
    const amounts = new Map<string, Prisma.Decimal>();
    if (!inner) return amounts;
    for (const key of Object.keys(inner.values)) {
      const value = inner.get(key);
      const amount = value instanceof JsonNumber ? exactDecimal(value) : null;
      if (amount === null || amount.lt(0)) return this.fail(`${name}{}`);
      amounts.set(key.toUpperCase(), amount);
    }
    return amounts;
  }
}

function textItem(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.length > MAX_TEXT_LENGTH) {
    throw new UnreadableAnswer(at);
  }
  return cleanJson(value);
}

/** `value` when it is one of `known`, otherwise `other`: Yellow Card may add words, and a new one is not an error. */
function oneOf<const T extends string, const O extends string>(
  known: readonly T[],
  value: string,
  other: O,
): T | O {
  return known.find((word) => word === value) ?? other;
}

// --------------------------------------------------------------------------------------------------------------------
// Reference data
// --------------------------------------------------------------------------------------------------------------------

export function readChannels(answer: unknown): Channel[] {
  return Fields.of(answer, 'answer').list('channels', (channel) => {
    const apiStatus = channel.optionalText('apiStatus');
    const rampType = channel.text('rampType');
    return {
      id: channel.text('id'),
      country: channel.text('country').toUpperCase(),
      currency: channel.text('currency').toUpperCase(),
      direction:
        rampType === 'deposit'
          ? 'buy'
          : rampType === 'withdraw'
            ? 'sell'
            : 'other',
      method: oneOf(['bank', 'momo'], channel.text('channelType'), 'other'),
      active:
        channel.text('status') === 'active' &&
        (apiStatus === null || apiStatus === 'active'),
      min: channel.optionalAmount('min'),
      max: channel.optionalAmount('max'),
      settlement: oneOf(
        ['instant', 'manual'],
        channel.optionalText('settlementType') ?? '',
        'other',
      ),
      estimatedSettlementSeconds: channel.optionalAmount(
        'estimatedSettlementTime',
      ),
    };
  });
}

export function readNetworks(answer: unknown): Network[] {
  return Fields.of(answer, 'answer').list('networks', (network) => ({
    id: network.text('id'),
    name: network.text('name'),
    country: network.optionalText('country')?.toUpperCase() ?? null,
    code: network.textUnlessObject('code'),
    accountType: oneOf(
      ['phone', 'bank'],
      network.optionalText('accountNumberType') ?? '',
      'other',
    ),
    active: network.text('status') === 'active',
    channelIds: network.optionalList('channelIds', textItem),
  }));
}

export function readCryptoChannels(answer: unknown): CryptoChannel[] {
  return Fields.of(answer, 'answer').list('channels', (coin) => ({
    code: coin.text('code').toUpperCase(),
    active: coin.optionalFlag('enabled') === true,
    networks: (coin.optionalFields('networks')?.entries() ?? []).map(
      ([key, network]) => ({
        code: network.optionalText('network') ?? key,
        active: network.optionalFlag('enabled') === true,
        requiresMemo: network.optionalFlag('requiresMemo'),
        contractAddress: network.optionalText('contractAddress'),
      }),
    ),
    buyMin: coin.amounts('buyMinLocal'),
    buyMax: coin.amounts('buyMaxLocal'),
    sellMin: coin.amounts('sellMinLocal'),
    sellMax: coin.amounts('sellMaxLocal'),
  }));
}

export function readRates(answer: unknown): Rate[] {
  return Fields.of(answer, 'answer').list('rates', (rate) => ({
    code: rate.text('code').toUpperCase(),
    locale: rate.optionalText('locale')?.toUpperCase() ?? null,
    buy: rate.amount('buy'),
    sell: rate.amount('sell'),
    rateId: rate.optionalText('rateId'),
    updatedAt: rate.optionalDate('updatedAt'),
  }));
}

export function readFeeConfig(answer: unknown): FeeConfig {
  const config = Fields.of(answer, 'answer');
  const schedule = (name: string): FeeSchedule | null => {
    const fee = config.optionalFields(name);
    return (
      fee && {
        percentage: fee.optionalAmount('feePercentage'),
        flatLocal: fee.optionalAmount('flatFeeLocal'),
        minLocal: fee.optionalAmount('minFeeLocal'),
        maxLocal: fee.optionalAmount('maxFeeLocal'),
        tiers: fee.optionalList('tieredFees', (item, at) => {
          const tier = Fields.of(item, at);
          return {
            minAmount: tier.optionalAmount('minAmount'),
            maxAmount: tier.optionalAmount('maxAmount'),
            percentage: tier.optionalAmount('feePercentage'),
            feeLocal: tier.optionalAmount('feeLocal'),
          };
        }),
      }
    );
  };
  const service = schedule('serviceFee');
  const partner = schedule('partnerFee');
  // What the sandbox answers (200) for a country, currency and method without a schedule. It says nothing is set up, not
  // that a trade is free.
  if (config.optionalText('message') === 'no fees configured for input') {
    return { service, partner };
  }
  // Neither, in any other words, is an answer we do not understand.
  if (!service && !partner) return config.fail('serviceFee');
  return { service, partner };
}

/** The quote, with the words that say what it is a quote for. */
export function readQuote(answer: unknown): {
  quote: Quote;
  asked: {
    direction: string;
    currency: string;
    coin: string;
    network: string;
    channelId: string | null;
  };
} {
  const quote = Fields.of(answer, 'answer');
  return {
    quote: {
      rate: quote.positive('rateLocal'),
      localAmount: quote.optionalAmount('localAmount'),
      cryptoAmount: quote.optionalAmount('cryptoAmount'),
      cryptoReceived: quote.optionalAmount('cryptoReceived'),
      fiatReceived: quote.optionalAmount('fiatReceived'),
      fees: {
        service: usdAndLocal(quote, 'serviceFeeUSD', 'serviceFeeLocal'),
        network: usdAndLocal(quote, 'networkFeeUSD', 'networkFeeLocal'),
        partner: usdAndLocal(quote, 'partnerFeeUSD', 'partnerFeeLocal'),
      },
      localMin: quote.optionalAmount('transactionLimitMin'),
      localMax: quote.optionalAmount('transactionLimitMax'),
      expiresAt: quote.optionalDate('expireAt'),
    },
    asked: {
      direction: quote.text('transactionType').toLowerCase(),
      currency: quote.text('currency').toUpperCase(),
      coin: quote.text('coin').toUpperCase(),
      network: quote.text('network').toUpperCase(),
      channelId: quote.optionalText('channelId'),
    },
  };
}

export function readBankAccount(
  answer: unknown,
): ResolvedBankAccount & { accountNumber: string } {
  const account = Fields.of(answer, 'answer');
  return {
    accountNumber: account.text('accountNumber'),
    accountName: account.text('accountName'),
    bankName: account.optionalText('accountBank'),
  };
}

export function readMomoAccount(
  answer: unknown,
): ResolvedMomoAccount & { accountNumber: string } {
  const account = Fields.of(answer, 'answer');
  return {
    accountNumber: account.text('accountNumber'),
    network: account.text('network'),
  };
}

export function readAccount(answer: unknown): AccountBalance[] {
  return Fields.of(answer, 'answer').list('accounts', (account) => ({
    currency: account.text('currency').toUpperCase(),
    currencyType: account.optionalText('currencyType'),
    available: account.signed('available'),
  }));
}

// --------------------------------------------------------------------------------------------------------------------
// Orders
// --------------------------------------------------------------------------------------------------------------------

function usdAndLocal(from: Fields, usd: string, local: string): UsdAndLocal {
  return { usd: from.optionalAmount(usd), local: from.optionalAmount(local) };
}

function readFees(order: Fields): OrderFees {
  const fee = (name: string) =>
    usdAndLocal(order, `${name}AmountUSD`, `${name}AmountLocal`);
  return {
    service: fee('serviceFee'),
    network: fee('networkFee'),
    partner: fee('partnerFee'),
  };
}

function readSettlement(order: Fields): OrderSettlement | null {
  const info = order.optionalFields('settlementInfo');
  return (
    info && {
      coin: info.optionalText('cryptoCurrency'),
      network: info.optionalText('cryptoNetwork'),
      cryptoAmount: info.optionalAmount('cryptoAmount'),
      walletAddress: info.optionalText('walletAddress'),
      walletTag: info.optionalText('walletTag'),
      refundAddress: info.optionalText('refundAddress'),
      cryptoUsdRate: info.optionalAmount('cryptoUSDRate'),
      cryptoLocalRate: info.optionalAmount('cryptoLocalRate'),
      expiresAt: info.optionalDate('expiresAt'),
      transactionHash: info.optionalText('transactionHash'),
      refundTransactionHash: info.optionalText('refundTransactionHash'),
    }
  );
}

function readOrder(order: Fields) {
  const rawStatus = order.text('status');
  const settlementStatus = order.optionalText('settlementStatus');
  const errorCode = order.optionalText('errorCode');
  return {
    id: toOrderId(order.text('id')) ?? order.fail('id'),
    sequenceId: order.text('sequenceId'),
    status: oneOf(ORDER_STATUSES, rawStatus, 'unrecognised'),
    rawStatus,
    settlementStatus:
      settlementStatus === null
        ? null
        : oneOf(ORDER_STATUSES, settlementStatus, 'unrecognised'),
    errorCode:
      errorCode === null
        ? null
        : oneOf(ORDER_ERROR_CODES, errorCode, 'unrecognised'),
    country: order.text('country').toUpperCase(),
    currency: order.text('currency').toUpperCase(),
    customerUid: order.optionalText('customerUID'),
    usdAmount: order.optionalAmount('amount'),
    localAmount: order.optionalAmount('convertedAmount'),
    rate: order.optionalAmount('rate'),
    fees: readFees(order),
    directSettlement: order.optionalFlag('directSettlement'),
    settlement: readSettlement(order),
    createdAt: order.optionalDate('createdAt'),
    updatedAt: order.optionalDate('updatedAt'),
    expiresAt: order.optionalDate('expiresAt'),
  };
}

export function readReceiveOrder(answer: unknown): ReceiveOrder {
  const order = Fields.of(answer, 'answer');
  const bank = order.optionalFields('bankInfo');
  return {
    side: 'receive',
    ...readOrder(order),
    payment: {
      bankName: bank?.optionalText('name') ?? null,
      accountName: bank?.optionalText('accountName') ?? null,
      accountNumber: bank?.optionalText('accountNumber') ?? null,
      link: bank?.optionalText('paymentLink') ?? null,
      reference: order.optionalText('reference'),
    },
    refundFee: usdAndLocal(order, 'refundFeeAmountUSD', 'refundFeeAmountLocal'),
  };
}

export function readSendOrder(answer: unknown): SendOrder {
  const order = Fields.of(answer, 'answer');
  const destination = order.optionalFields('destination');
  return {
    side: 'send',
    ...readOrder(order),
    payTo: {
      method: destination?.optionalText('accountType') ?? null,
      accountName: destination?.optionalText('accountName') ?? null,
      accountNumber: destination?.optionalText('accountNumber') ?? null,
      networkId: destination?.optionalText('networkId') ?? null,
    },
    cryptoReceived: order.optionalAmount('totalCryptoReceived'),
  };
}

/** The error body's `code` and `message`; null when it is not Yellow Card's documented error shape. Never log `message`. */
export function readError(
  answer: unknown,
): { code: string; message: string } | null {
  try {
    const error = Fields.of(answer, 'error');
    return {
      code: error.text('code'),
      message: error.optionalText('message') ?? '',
    };
  } catch {
    return null;
  }
}
