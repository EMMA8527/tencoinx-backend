import type { OrderCustomer } from '../../../services/yellowcard/yellowcard.types';

/**
 * Readiness item 7 (YC3): can this build fill each field Yellow Card requires, from the record of a customer whose identity
 * is verified? The design put this in the per-country list as something to look up, but it is not a fact about a country:
 * it follows from what our code stores and checks. So it is stated here, next to what is missing, and the batch that
 * supplies a field turns it to true. Whether one customer's record is complete is checked on each trade, not here.
 */
const FILLED_FROM_VERIFIED_RECORD: Record<keyof OrderCustomer, boolean> = {
  customerUid: true,
  name: true,
  phone: true,
  email: true,
  idNumber: true,
  // The country chosen at sign-up; nothing compares it with the country of the ID (B226).
  country: false,
  // user_profiles.address is never written by the backend, and Dojah's result carries none.
  address: false,
  // user_profiles.identity_verified_dob is free text as Dojah sent it; nothing turns it into a date we can trust.
  dateOfBirth: false,
  // Our ID types have no agreed Yellow Card names yet, in any country.
  idType: false,
};

export const MISSING_CUSTOMER_FIELDS: readonly (keyof OrderCustomer)[] = (
  Object.keys(FILLED_FROM_VERIFIED_RECORD) as (keyof OrderCustomer)[]
).filter((field) => !FILLED_FROM_VERIFIED_RECORD[field]);
