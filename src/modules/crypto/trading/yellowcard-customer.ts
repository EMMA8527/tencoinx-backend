import type { User, UserProfile } from '@prisma/client';
import type { OrderCustomer } from '../../../services/yellowcard/yellowcard.types';
import { parseBirthDate } from '../../../utils/birth-date.util';
import { servedCountry } from '../../../utils/country.util';
import { readStoredVerifiedName } from '../../../utils/name-match.util';

/**
 * The customer's details for a Yellow Card order (YC4, docs-yellowcard-design.md 6.1), from what was verified and stored,
 * or the reason there are none. Pure. Nothing is guessed: a field we cannot vouch for refuses the trade (D-019).
 */
export type CustomerRefusal =
  | 'identity-not-verified'
  | 'verified-name-unreadable'
  | 'phone-not-verified'
  /** B226: we could not tell which country issued the verified ID. */
  | 'identity-country-unknown'
  /** B226: the ID is of another country than the one chosen at sign-up. */
  | 'identity-country-differs'
  | 'birth-date-unclear'
  | 'id-type-not-accepted'
  | 'id-number-missing';

export type YellowCardCustomer =
  | { readonly ok: true; readonly customer: OrderCustomer }
  | { readonly ok: false; readonly reason: CustomerRefusal };

/** Prisma `select` for a user whose details are asked for. */
export const YELLOW_CARD_CUSTOMER_SELECT = {
  id: true,
  email: true,
  phone: true,
  phoneVerified: true,
  profile: {
    select: {
      userId: true,
      countryCode: true,
      phoneVerified: true,
      identityVerified: true,
      identityVerifiedName: true,
      identityVerifiedFirstName: true,
      identityVerifiedMiddleName: true,
      identityVerifiedLastName: true,
      identityVerifiedDob: true,
      identityType: true,
      identityNumber: true,
      identityNumberEnc: true,
      identityCountry: true,
      address: true,
      city: true,
      state: true,
      addressDeclaredAt: true,
    },
  },
} as const;

export type CustomerRecord = Pick<
  User,
  'id' | 'email' | 'phone' | 'phoneVerified'
> & {
  readonly profile: Pick<
    UserProfile,
    keyof typeof YELLOW_CARD_CUSTOMER_SELECT.profile.select
  > | null;
};

const DOCUMENT_CODES = {
  passport: 'PASSPORT',
  internationalpassport: 'PASSPORT',
  dl: 'DRIVERS_LICENSE',
  driverslicense: 'DRIVERS_LICENSE',
  driverslicence: 'DRIVERS_LICENSE',
  driverlicense: 'DRIVERS_LICENSE',
  driverlicence: 'DRIVERS_LICENSE',
  drivinglicense: 'DRIVERS_LICENSE',
  drivinglicence: 'DRIVERS_LICENSE',
  nationalid: 'NATIONAL_ID',
  nationalidcard: 'NATIONAL_ID',
  nationalidentitycard: 'NATIONAL_ID',
  nin: 'NATIONAL_ID',
} as const;

/**
 * Yellow Card's code for an ID Dojah verified, or null: refuse the trade.
 *
 * NOT CONFIRMED (B236): no document we hold lists the codes, and the sandbox takes any text. The first real order in a
 * country proves them, which is readiness item 11 (a staff trade with real money, before any customer's). A voter's card and
 * every type not listed are refused rather than sent under a guessed name. Nigeria is refused whatever the type: Yellow
 * Card wants a NIN and a BVN together there, and Nigeria trades through Quidax. O(length).
 */
export function yellowCardIdType(
  countryCode: string,
  storedType: string,
): string | null {
  if (!canNameIdsOf(countryCode)) return null;
  const type = storedType.trim().toLowerCase();
  const prefix = /^([a-z]{2})[-_]/.exec(type)?.[1];
  // "ke-..." names the issuer; only this country's own prefix is dropped ("dl" has none).
  const name = (
    prefix === countryCode.toLowerCase() ? type.slice(3) : type
  ).replace(/[^a-z]/g, '');
  return Object.hasOwn(DOCUMENT_CODES, name)
    ? DOCUMENT_CODES[name as keyof typeof DOCUMENT_CODES]
    : null;
}

function canNameIdsOf(countryCode: string): boolean {
  return countryCode !== 'NG' && servedCountry(countryCode) === countryCode;
}

/**
 * Readiness item 7: which of the fields Yellow Card requires this build cannot fill for anybody in a country. Whether one
 * customer's record is complete is checked on every trade (buildYellowCardCustomer). The address is not here: an order
 * without one is accepted, and it never keeps a customer out (YC4).
 */
export function customerFieldsWeCannotFill(
  countryCode: string,
): readonly (keyof OrderCustomer)[] {
  return canNameIdsOf(countryCode) ? [] : ['idType'];
}

/** `idNumber` is read through the IdentityVault by the caller, only when there is an ID. O(length). */
export function buildYellowCardCustomer(
  user: CustomerRecord,
  idNumber: string | null,
  now: Date,
): YellowCardCustomer {
  const refuse = (reason: CustomerRefusal) => ({ ok: false, reason }) as const;
  const { profile } = user;
  if (!profile?.identityVerified) return refuse('identity-not-verified');
  const stored = readStoredVerifiedName(profile);
  if (stored.kind !== 'ok') return refuse('verified-name-unreadable');
  if (!user.phone || !user.phoneVerified || !profile.phoneVerified) {
    return refuse('phone-not-verified');
  }
  const country = profile.countryCode.trim().toUpperCase();
  if (profile.identityCountry === null) {
    return refuse('identity-country-unknown');
  }
  if (profile.identityCountry !== country) {
    return refuse('identity-country-differs');
  }
  const dateOfBirth = parseBirthDate(profile.identityVerifiedDob ?? '', now);
  if (dateOfBirth === null) return refuse('birth-date-unclear');
  const idType = yellowCardIdType(country, profile.identityType ?? '');
  if (idType === null) return refuse('id-type-not-accepted');
  if (!idNumber?.trim()) return refuse('id-number-missing');
  const { first, middle, last } = stored.name;
  return {
    ok: true,
    customer: {
      customerUid: user.id,
      name: [first, middle, last].filter(Boolean).join(' '),
      country,
      phone: `+${user.phone}`,
      email: user.email,
      address: declaredAddress(profile),
      dateOfBirth,
      idType,
      idNumber: idNumber.trim(),
    },
  };
}

/** One line of text, or null when the customer never declared one. Sign-up's placeholder state ('--') is not a place. */
function declaredAddress(
  profile: Pick<
    UserProfile,
    'address' | 'city' | 'state' | 'addressDeclaredAt'
  >,
): string | null {
  if (profile.addressDeclaredAt === null) return null;
  const parts = [profile.address, profile.city, profile.state]
    .map((part) => part?.trim())
    .filter((part) => part && part !== '--');
  return parts.length > 0 ? parts.join(', ') : null;
}
