export type PlatformPaymentMethodSlug =
  | 'bank_transfer'
  | 'mobile_money'
  | 'card';

export const PLATFORM_PAYMENT_METHOD_SLUGS: PlatformPaymentMethodSlug[] = [
  'bank_transfer',
  'mobile_money',
  'card',
];

/** Default MoMo network when auto-provisioning a collection account at payment setup. */
export const DEFAULT_MOBILE_MONEY_PROVIDERS: Record<string, string> = {
  CM: 'MTN',
  CI: 'MTN',
  ET: 'M-PESA',
  GH: 'MTN',
  KE: 'M-PESA',
  MW: 'AIRTEL',
  SN: 'ORANGE',
  RW: 'MTN',
  TZ: 'M-PESA',
  UG: 'MTN',
  ZM: 'MTN',
};
