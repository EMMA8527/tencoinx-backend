import type { Prisma } from '@prisma/client';
import { jsonAmount } from './yellowcard-json';
import {
  CRYPTO_COINS,
  CRYPTO_NETWORKS,
  type FeeConfigInput,
  type OrderCustomer,
  type QuoteInput,
  type ReceiveInput,
  type SendInput,
  toSequenceId,
} from './yellowcard.types';

/**
 * Builds the JSON bodies Yellow Card takes (docs.yellowcard.engineering/reference: submit-receive-africa,
 * submit-send-africa, api-quote, get-transaction-fee-config). An input that cannot be sent as it is throws InvalidInput,
 * which the client turns into a refusal by us: nothing is trimmed into shape, rounded or left out. Pure.
 */

/** `field` is our own field name, safe to log. */
export class InvalidInput extends Error {
  constructor(readonly field: string) {
    super(`invalid input: ${field}`);
  }
}

const COUNTRY = /^[A-Z]{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const PHONE = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
const MAX_TEXT_LENGTH = 500;

function matching(pattern: RegExp, value: string, field: string): string {
  if (!pattern.test(value)) throw new InvalidInput(field);
  return value;
}

export function requiredText(value: string, field: string): string {
  if (!value.trim() || value.length > MAX_TEXT_LENGTH) {
    throw new InvalidInput(field);
  }
  return value;
}

/** A listed value; the types already say so, but our rows and the app's requests are plain text. */
function listed<T extends string>(
  values: readonly T[],
  value: T,
  field: string,
): T {
  if (!values.includes(value)) throw new InvalidInput(field);
  return value;
}

function amount(value: Prisma.Decimal, field: string): number {
  const sent = value.gt(0) ? jsonAmount(value) : null;
  if (sent === null) throw new InvalidInput(field);
  return sent;
}

/** YYYY-MM-DD as Yellow Card's MM/DD/YYYY. Refuses a day that does not exist. */
export function usDate(iso: string, field: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const date = match && new Date(`${iso}T00:00:00.000Z`);
  if (
    !match ||
    !date ||
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== iso
  ) {
    throw new InvalidInput(field);
  }
  return `${match[2]}/${match[3]}/${match[1]}`;
}

function customerDetails(customer: OrderCustomer) {
  return {
    name: requiredText(customer.name, 'customer.name'),
    country: matching(COUNTRY, customer.country, 'customer.country'),
    phone: matching(PHONE, customer.phone, 'customer.phone'),
    email: matching(EMAIL, customer.email, 'customer.email'),
    ...(customer.address === null
      ? {}
      : { address: requiredText(customer.address, 'customer.address') }),
    dob: usDate(customer.dateOfBirth, 'customer.dateOfBirth'),
    idType: requiredText(customer.idType, 'customer.idType'),
    idNumber: requiredText(customer.idNumber, 'customer.idNumber'),
  };
}

function orderDetails(input: ReceiveInput | SendInput) {
  if (!toSequenceId(input.sequenceId)) throw new InvalidInput('sequenceId');
  return {
    sequenceId: input.sequenceId,
    country: matching(COUNTRY, input.country, 'country'),
    currency: matching(CURRENCY, input.currency, 'currency'),
    customerType: 'retail',
    customerUID: requiredText(
      input.customer.customerUid,
      'customer.customerUid',
    ),
    forceAccept: input.forceAccept,
    directSettlement: true,
  };
}

function coinAndNetwork(settlement: (ReceiveInput | SendInput)['settlement']) {
  return {
    cryptoCurrency: listed(CRYPTO_COINS, settlement.coin, 'settlement.coin'),
    cryptoNetwork: listed(
      CRYPTO_NETWORKS,
      settlement.network,
      'settlement.network',
    ),
  };
}

export function receiveBody(input: ReceiveInput): object {
  const { payFrom, redirectUrl } = input;
  if (redirectUrl !== undefined) {
    matching(/^https:\/\/[^\s/]+/, redirectUrl, 'redirectUrl');
  }
  return {
    ...orderDetails(input),
    channelType: listed(['bank', 'momo'], payFrom.method, 'payFrom.method'),
    localAmount: amount(input.localAmount, 'localAmount'),
    recipient: customerDetails(input.customer),
    source:
      payFrom.method === 'momo'
        ? {
            accountType: 'momo',
            accountNumber: matching(PHONE, payFrom.phone, 'payFrom.phone'),
            networkId: requiredText(payFrom.networkId, 'payFrom.networkId'),
          }
        : { accountType: 'bank' },
    settlementInfo: {
      ...coinAndNetwork(input.settlement),
      walletAddress: requiredText(
        input.settlement.walletAddress,
        'settlement.walletAddress',
      ),
    },
    ...(redirectUrl === undefined ? {} : { redirectUrl }),
  };
}

/**
 * Priced by settlementInfo.cryptoAmount alone: the API refuses a direct-settlement sale that also names `amount` or
 * `localAmount` (sandbox, 2026-12-13).
 */
export function sendBody(input: SendInput): object {
  const { payTo, settlement } = input;
  const method = listed(['bank', 'momo'], payTo.method, 'payTo.method');
  return {
    ...orderDetails(input),
    channelType: method,
    reason: 'other',
    sender: customerDetails(input.customer),
    destination: {
      accountType: method,
      accountName: requiredText(payTo.accountName, 'payTo.accountName'),
      accountNumber:
        method === 'momo'
          ? matching(PHONE, payTo.accountNumber, 'payTo.accountNumber')
          : requiredText(payTo.accountNumber, 'payTo.accountNumber'),
      networkId: requiredText(payTo.networkId, 'payTo.networkId'),
    },
    settlementInfo: {
      ...coinAndNetwork(settlement),
      cryptoAmount: amount(settlement.cryptoAmount, 'settlement.cryptoAmount'),
      refundAddress: requiredText(
        settlement.refundAddress,
        'settlement.refundAddress',
      ),
    },
  };
}

export function quoteBody(input: QuoteInput): object {
  return {
    currency: matching(CURRENCY, input.currency, 'currency'),
    coin: listed(CRYPTO_COINS, input.coin, 'coin'),
    network: listed(CRYPTO_NETWORKS, input.network, 'network'),
    channelId: requiredText(input.channelId, 'channelId'),
    transactionType: input.direction === 'buy' ? 'Buy' : 'Sell',
    ...(input.direction === 'buy'
      ? { localAmount: amount(input.localAmount, 'localAmount') }
      : { cryptoAmount: amount(input.cryptoAmount, 'cryptoAmount') }),
  };
}

/** The docs say `collection` and `payment`; the API refuses both and names `receive` and `send` (sandbox, 2026-12-13). */
export function feeConfigBody(input: FeeConfigInput): object {
  return {
    txType: input.direction === 'buy' ? 'receive' : 'send',
    country: matching(COUNTRY, input.country, 'country'),
    currency: matching(CURRENCY, input.currency, 'currency'),
    channelType: listed(['bank', 'momo'], input.method, 'method'),
    directSettlement: true,
  };
}

export function bankAccountBody(input: {
  accountNumber: string;
  networkId: string;
}): object {
  return {
    accountNumber: requiredText(input.accountNumber, 'accountNumber'),
    networkId: requiredText(input.networkId, 'networkId'),
  };
}

export function momoAccountBody(phone: string): object {
  return { accountNumber: matching(PHONE, phone, 'phone') };
}

/** A query string from optional filters; '' when none is given. */
export function query(filters: Record<string, string | undefined>): string {
  const given = Object.entries(filters).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  return given.length ? `?${new URLSearchParams(given).toString()}` : '';
}
