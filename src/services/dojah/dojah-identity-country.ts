import { servedCountry } from '../../utils/country.util';

/** What an issuing country may be named as in an ID document's data. */
const ISSUER_FIELDS = [
  'issuing_country',
  'issuing_country_code',
  'issuer_country',
  'country_of_issue',
] as const;

/**
 * B226: the country that issued a verified ID (ISO 3166 alpha-2), or null when the record does not prove one. Evidence,
 * each from what Dojah checked:
 * - the ID type: a BVN is Nigerian, an 11-digit `nin` is, and Dojah prefixes other countries' records ("ug-nin");
 * - an issuing country on the document; nationality only for a passport or a national ID, which a country gives to its own
 *   citizens (a driver's licence it gives to residents too).
 * `data.countries` is never read: it is the country the customer picked in the widget, not a check.
 * Any evidence that names a country we do not know, or two that differ, gives null: the caller then refuses. A guess here
 * would let an ID of one country trade in another. Pure, O(fields).
 */
export function identityCountryOf(
  idType: string,
  idNumber: string,
  idDocument: Readonly<Record<string, unknown>> | null,
): string | null {
  const named: string[] = [];
  const type = idType.trim().toLowerCase();
  const prefix = /^([a-z]{2})[-_]/.exec(type)?.[1];
  if (type === 'bvn' || (type === 'nin' && /^\d{11}$/.test(idNumber))) {
    named.push('NG');
  } else if (prefix && servedCountry(prefix)) {
    named.push(prefix);
  }
  const fields: string[] = [...ISSUER_FIELDS];
  if (/passport|national/.test(type)) fields.push('nationality');
  for (const field of fields) {
    const value = idDocument?.[field];
    if (typeof value === 'string' && value.trim()) named.push(value);
  }
  const countries = new Set(named.map(servedCountry));
  const [only = null] = [...countries];
  return countries.size === 1 ? only : null;
}
