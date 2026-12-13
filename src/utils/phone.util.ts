export function normalizePhoneNumber(value: string): string {
  const digits = value.replace(/\D/g, '');

  if (digits.startsWith('234') && digits.length === 13) {
    return digits;
  }

  if (digits.startsWith('0') && digits.length === 11) {
    return `234${digits.slice(1)}`;
  }

  if (digits.length === 10) {
    return `234${digits}`;
  }

  return digits;
}

export function isValidNigerianPhone(value: string): boolean {
  return /^234[0-9]{10}$/.test(normalizePhoneNumber(value));
}

/** E.164: a country code and number, 7 to 15 digits, never starting with 0. Stored without the "+". */
export const E164_DIGITS_PATTERN = /^[1-9][0-9]{6,14}$/;

/** How one served country writes its numbers (B28.2 N1). */
export type PhoneCountryRule = {
  /** ITU-T E.164 country calling code, digits only. */
  readonly callingCode: string;
  /**
   * The domestic trunk prefix is 0 and no national (significant) number starts with 0, so a 0 typed right after the
   * calling code is the trunk prefix and is dropped. False where there is no trunk prefix (Cameroon, Senegal) or where
   * national numbers themselves start with 0 (Côte d'Ivoire since 2021).
   */
  readonly trunkZero: boolean;
  /** Allowed lengths of the national significant number (after the calling code and any trunk 0), mobile plans. */
  readonly nationalLengths: readonly number[];
};

/**
 * The countries TENCOINX serves or may open (DEFAULT_MOBILE_MONEY_PROVIDERS, Nigeria, and since YC4 every country Yellow
 * Card lists; the shipped app's country list is wider, see NOTES). A rule opens nothing by itself. Every number here receives SMS codes and mobile money, so the lengths are the mobile plans'. Sources
 * (ITU-T E.164 national numbering plan notifications, summarised in NOTES "Phones"): NG 10, GH/KE/TZ/UG/RW/ZM/MW/ET/
 * CM/SN 9, CI 10. YC4: ZA/CG/CD 9, BW/BF/ML/TG/GA 8, BJ 10 (since November 2024, all start with 01). CG, BJ, CI numbers
 * themselves start with 0. A number under any other calling code keeps the plain E.164 rule (7 to 15 digits, no trunk handling).
 */
export const PHONE_COUNTRY_RULES = {
  NG: { callingCode: '234', trunkZero: true, nationalLengths: [10] },
  GH: { callingCode: '233', trunkZero: true, nationalLengths: [9] },
  KE: { callingCode: '254', trunkZero: true, nationalLengths: [9] },
  TZ: { callingCode: '255', trunkZero: true, nationalLengths: [9] },
  UG: { callingCode: '256', trunkZero: true, nationalLengths: [9] },
  RW: { callingCode: '250', trunkZero: true, nationalLengths: [9] },
  ZM: { callingCode: '260', trunkZero: true, nationalLengths: [9] },
  MW: { callingCode: '265', trunkZero: true, nationalLengths: [9] },
  ET: { callingCode: '251', trunkZero: true, nationalLengths: [9] },
  CM: { callingCode: '237', trunkZero: false, nationalLengths: [9] },
  SN: { callingCode: '221', trunkZero: false, nationalLengths: [9] },
  CI: { callingCode: '225', trunkZero: false, nationalLengths: [10] },
  ZA: { callingCode: '27', trunkZero: true, nationalLengths: [9] },
  CD: { callingCode: '243', trunkZero: true, nationalLengths: [9] },
  GA: { callingCode: '241', trunkZero: true, nationalLengths: [8] },
  CG: { callingCode: '242', trunkZero: false, nationalLengths: [9] },
  BJ: { callingCode: '229', trunkZero: false, nationalLengths: [10] },
  BW: { callingCode: '267', trunkZero: false, nationalLengths: [8] },
  BF: { callingCode: '226', trunkZero: false, nationalLengths: [8] },
  ML: { callingCode: '223', trunkZero: false, nationalLengths: [8] },
  TG: { callingCode: '228', trunkZero: false, nationalLengths: [8] },
} as const satisfies Record<string, PhoneCountryRule>;

/** By calling code: 3 digits, or 2 (South Africa). No code starts another (E.164), so at most two reads find the rule. */
const RULE_BY_CALLING_CODE: ReadonlyMap<string, PhoneCountryRule> = new Map(
  Object.values(PHONE_COUNTRY_RULES).map((rule) => [rule.callingCode, rule]),
);
const CALLING_CODE_LENGTHS = [3, 2] as const;
if (
  [...RULE_BY_CALLING_CODE.keys()].some(
    (code) => code.length !== 3 && code.length !== 2,
  )
) {
  throw new Error('PHONE_COUNTRY_RULES: a calling code has 2 or 3 digits');
}

function ruleFor(digits: string): PhoneCountryRule | undefined {
  for (const length of CALLING_CODE_LENGTHS) {
    const rule = RULE_BY_CALLING_CODE.get(digits.slice(0, length));
    if (rule) return rule;
  }
  return undefined;
}

/** Why a phone number was refused: not an international number at all, or the wrong length for its country. */
export type PhoneRefusal =
  | { readonly kind: 'format' }
  | {
      readonly kind: 'length';
      readonly callingCode: string;
      readonly nationalLengths: readonly number[];
    };

export type ParsedPhone =
  | { readonly ok: true; readonly digits: string }
  | { readonly ok: false; readonly refusal: PhoneRefusal };

/**
 * B166, B28.2 N1: a phone number in its one stored form, E.164 digits without the "+" ("2348031234567"). Accepts an
 * optional leading "+" and whitespace. Under a served calling code (PHONE_COUNTRY_RULES): one trunk 0 is dropped where
 * the country has one, a second 0 is refused (no national number there starts with 0), and the national number must
 * have one of the country's lengths. Calling codes are prefix-free, so a number starting with a served code belongs to
 * that country. Idempotent: the output parses to itself. Pure, O(length).
 */
export function parsePhone(value: string): ParsedPhone {
  const match = /^\+?([0-9]+)$/.exec(value.replace(/\s+/g, ''));
  if (!match) return { ok: false, refusal: { kind: 'format' } };
  const digits = match[1];
  const rule = ruleFor(digits);
  if (rule === undefined) {
    return E164_DIGITS_PATTERN.test(digits)
      ? { ok: true, digits }
      : { ok: false, refusal: { kind: 'format' } };
  }
  let national = digits.slice(rule.callingCode.length);
  if (rule.trunkZero && national.startsWith('0')) {
    national = national.slice(1);
    if (national.startsWith('0')) {
      return { ok: false, refusal: { kind: 'format' } };
    }
  }
  if (!rule.nationalLengths.includes(national.length)) {
    return {
      ok: false,
      refusal: {
        kind: 'length',
        callingCode: rule.callingCode,
        nationalLengths: rule.nationalLengths,
      },
    };
  }
  const stored = `${rule.callingCode}${national}`;
  return E164_DIGITS_PATTERN.test(stored)
    ? { ok: true, digits: stored }
    : { ok: false, refusal: { kind: 'format' } };
}

/** parsePhone's stored form, or null when the value is refused. Pure, O(length). */
export function e164Digits(value: string): string | null {
  const parsed = parsePhone(value);
  return parsed.ok ? parsed.digits : null;
}

/**
 * B197 (B28.3): the most of a phone number an audit or log text may carry: its last four digits ("6789"), so support can
 * tell numbers apart without the text holding the number. Non-digits are ignored. Pure, O(length).
 */
export function phoneLastFour(phone: string): string {
  return phone.replace(/\D/g, '').slice(-4);
}
