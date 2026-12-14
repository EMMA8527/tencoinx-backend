import { MobileMoneyOperator } from '@prisma/client';
import { parsePhone, PHONE_COUNTRY_RULES } from '../../utils/phone.util';
import type { QuidaxBank } from './quidax.interfaces';

/**
 * What Quidax's answers about a mobile money payment mean (docs.quidax.io, initiate-ghs-momo-deposit,
 * verify-mobile-money-otp and the developer API errors page). Pure: no text of Quidax's leaves this file.
 */

/** Why no charge was made. Every one is final for that attempt; the customer may try again. */
export type ChargeRefusal =
  | 'NAME_MISMATCH'
  | 'NUMBER_NOT_ACCEPTED'
  | 'OPERATOR_NOT_SUPPORTED'
  | 'IDENTITY_NOT_ACCEPTED'
  | 'LIMIT_REACHED'
  | 'DECLINED'
  | 'UNAVAILABLE';

/** A failed call, as QuidaxRequestError carries it. `fields`: the keys of a message that is an object. */
export interface QuidaxFailure {
  readonly status: number | undefined;
  readonly message: string;
  readonly fields: readonly string[];
}

export type ChargeFailure =
  /** Documented as refused before any charge exists. */
  | { kind: 'refused'; reason: ChargeRefusal }
  /** "The mobile-money charge could not be created or processed": believed only once the order shows no live deposit. */
  | { kind: 'said-failed' }
  /** Anything else. The customer may have been charged: only the order can say. */
  | { kind: 'unclear'; reason: string };

/** Exact documented messages, lower case. Anything not here is unclear, never a refusal. */
const START_REFUSALS: ReadonlyMap<string, ChargeRefusal> = new Map([
  ['name does not match', 'NAME_MISMATCH'],
  ['invalid phone number', 'NUMBER_NOT_ACCEPTED'],
  ['failed to validate mobile money account', 'NUMBER_NOT_ACCEPTED'],
  ['failed to resolve bank account', 'NUMBER_NOT_ACCEPTED'],
  ['invalid bank code', 'OPERATOR_NOT_SUPPORTED'],
  ['mobile money network is not supported', 'OPERATOR_NOT_SUPPORTED'],
  ['provider not supported', 'OPERATOR_NOT_SUPPORTED'],
  ['invalid kyc profile', 'IDENTITY_NOT_ACCEPTED'],
  ['invalid customer', 'IDENTITY_NOT_ACCEPTED'],
  ['daily on-ramp limit reached', 'LIMIT_REACHED'],
  ['invalid currency', 'UNAVAILABLE'],
]);

const VALIDATED_FIELDS: ReadonlyMap<string, ChargeRefusal> = new Map([
  ['phone_number', 'NUMBER_NOT_ACCEPTED'],
  ['network_provider', 'OPERATOR_NOT_SUPPORTED'],
  ['merchant_reference', 'UNAVAILABLE'],
]);

const plain = (message: string) =>
  message
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');

/** A key, IP address or rate limit refused the call, so Quidax never looked at it. */
function turnedAway(status: number | undefined): boolean {
  return status === 401 || status === 403 || status === 429;
}

export function readChargeFailure(failure: QuidaxFailure): ChargeFailure {
  const { status, fields } = failure;
  const message = plain(failure.message);
  if (turnedAway(status)) return { kind: 'refused', reason: 'UNAVAILABLE' };
  if (status === 404 && message === 'transaction does not exist')
    return { kind: 'refused', reason: 'UNAVAILABLE' };
  if (status === 400) {
    const refusal = START_REFUSALS.get(message);
    if (refusal) return { kind: 'refused', reason: refusal };
    if (message === 'mobile money deposit failed')
      return { kind: 'said-failed' };
    const field = fields.map((name) => VALIDATED_FIELDS.get(name));
    if (field.length > 0 && field.every((reason) => reason !== undefined))
      return { kind: 'refused', reason: field[0] ?? 'UNAVAILABLE' };
  }
  return { kind: 'unclear', reason: `start-failed-${status ?? 'network'}` };
}

export type OtpFailure =
  | { kind: 'wrong' }
  /** Never looked at: the same code can be sent again. */
  | { kind: 'not-sent' }
  | { kind: 'unclear'; reason: string };

export function readOtpFailure(failure: QuidaxFailure): OtpFailure {
  const { status, fields } = failure;
  if (turnedAway(status)) return { kind: 'not-sent' };
  if (status === 400) {
    const message = plain(failure.message);
    if (message.startsWith('failed to verify the otp'))
      return { kind: 'wrong' };
    if (message === 'missing otp token' || fields.length > 0)
      return { kind: 'not-sent' };
  }
  return { kind: 'unclear', reason: `otp-failed-${status ?? 'network'}` };
}

/**
 * A mobile money number of `country` in E.164 digits ("233241234567"), from the forms customers type: "+233 24 123 4567",
 * "0241234567". Null when it is not a number of that country. Pure, O(length).
 */
export function mobileMoneyNumber(
  country: keyof typeof PHONE_COUNTRY_RULES,
  typed: string,
): string | null {
  const { callingCode, trunkZero } = PHONE_COUNTRY_RULES[country];
  const digits = typed.replace(/[\s()-]+/g, '');
  const parsed = parsePhone(
    trunkZero && /^0[1-9]/.test(digits)
      ? `${callingCode}${digits.slice(1)}`
      : digits,
  );
  return parsed.ok && parsed.digits.startsWith(callingCode)
    ? parsed.digits
    : null;
}

/** "233241234567" as "0241234567", the form of Quidax's payout account sample. */
export function localMobileMoneyNumber(
  country: keyof typeof PHONE_COUNTRY_RULES,
  number: string,
): string | null {
  const full = mobileMoneyNumber(country, number);
  return (
    full && `0${full.slice(PHONE_COUNTRY_RULES[country].callingCode.length)}`
  );
}

/**
 * Ghana's operators in GET banks?country=GH, which lists them among the banks with no type. The names our app stores on a
 * mobile money account (FLUTTERWAVE_MOBILE_MONEY_BANK_CODES, GH), old and new, to Quidax's. A wrong guess here pays
 * nobody: Quidax resolves the number's owner and the sale is refused unless it is the customer.
 */
const GHANA_OPERATORS: ReadonlyMap<string, string> = new Map([
  ['MTN', 'MTN'],
  ['VODAFONE', 'VODAFONE'],
  ['VOD', 'VODAFONE'],
  ['TELECEL', 'VODAFONE'],
  ['AIRTEL', 'AIRTEL'],
  ['AIRTELTIGO', 'AIRTEL'],
  ['TIGO', 'TIGO'],
]);

const operatorKey = (name: string) =>
  name
    .toUpperCase()
    .replace(/\b(MOBILE MONEY|MOMO|CASH|MONEY)\b/g, '')
    .replace(/[^A-Z]/g, '');

/** Whether an entry of the institution list is an operator, not a bank. */
export function isMobileMoneyOperator(institution: string): boolean {
  return GHANA_OPERATORS.has(operatorKey(institution));
}

/** Quidax's entry for the operator an account is with, or null. O(institutions). */
export function findOperator(
  institutions: readonly QuidaxBank[],
  operator: string,
): QuidaxBank | null {
  const wanted = GHANA_OPERATORS.get(operatorKey(operator));
  if (!wanted) return null;
  return (
    institutions.find(
      ({ name }) => GHANA_OPERATORS.get(operatorKey(name)) === wanted,
    ) ?? null
  );
}

/** The operators a charge takes are Quidax's own words. */
export const QUIDAX_OPERATOR = {
  MTN: 'MTN',
  AIRTEL: 'AIRTEL',
  VODAFONE: 'VODAFONE',
} as const satisfies Record<MobileMoneyOperator, string>;
