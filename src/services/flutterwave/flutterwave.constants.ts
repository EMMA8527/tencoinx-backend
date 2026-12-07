/** Shared country-code normalisation for payment providers. */
export function normalizeCountryCode(countryCode: string): string {
  return countryCode.trim().toUpperCase();
}

/** FlutterWave `account_bank` codes for mobile-money payouts, keyed by country then provider label. */
export const FLUTTERWAVE_MOBILE_MONEY_BANK_CODES: Record<
  string,
  Record<string, string>
> = {
  CM: { MTN: 'MTN', ORANGE: 'ORANGE' },
  CI: { MTN: 'MTN', ORANGE: 'ORANGE', MOOV: 'MOOV' },
  ET: { MPESA: 'MPESA', 'M-PESA': 'MPESA' },
  GH: {
    MTN: 'MTN',
    VODAFONE: 'VOD',
    VOD: 'VOD',
    AIRTEL: 'ATL',
    AIRTELTIGO: 'TGO',
    TIGO: 'TGO',
  },
  KE: { MPESA: 'MPS', 'M-PESA': 'MPS' },
  MW: { AIRTEL: 'AIRTEL', TNM: 'TNM' },
  RW: { MTN: 'MTN', AIRTEL: 'AIRTEL' },
  SN: { ORANGE: 'ORANGE', FREE: 'FREE' },
  TZ: {
    MPESA: 'MPESA',
    'M-PESA': 'MPESA',
    TIGO: 'TIGO',
    AIRTEL: 'AIRTEL',
    HALOTEL: 'HALOTEL',
  },
  UG: { MTN: 'MTNUG', AIRTEL: 'AIRTELUG' },
  ZM: { MTN: 'MTN', AIRTEL: 'AIRTEL' },
};
