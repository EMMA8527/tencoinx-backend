export enum QuidaxNetwork {
  ERC20 = 'erc20',
  BEP20 = 'bep20',
  TRC20 = 'trc20',
  POLYGON = 'polygon',
  SOLANA = 'solana',
  BITCOIN = 'btc',
  BASE = 'base',
  AVALANCHE = 'avax',
  TON = 'ton',
  CELO = 'celo',
}

export interface QuidaxCustomer {
  email: string;
  first_name: string;
  last_name: string;
}

export interface QuidaxRampTransaction {
  public_id: string;
  reference: string;
  merchant_reference: string;
  from_currency: string;
  to_currency: string;
  from_amount: string;
  to_amount: string;
  status: string;
  network?: string;
  blockchain_fee?: string;
  created_at?: string;
  updated_at?: string;
}

export interface QuidaxRampResponse {
  status: string;
  message: string;
  data: QuidaxRampTransaction;
}

export interface QuidaxOnRampConfirmation {
  public_id: string;
  account_name: string;
  account_number: string;
  bank_name: string;
  reference: string;
  amount: string;
  amount_expected: string;
  processor_fee?: string;
  vat?: string;
  created_at?: string;
  updated_at?: string;
}

export interface QuidaxBank {
  public_id: string;
  code: string;
  name: string;
}

export interface QuidaxBankListResponse {
  status: string;
  message: string;
  data: QuidaxBank[];
}

export interface QuidaxPayoutAccount {
  public_id: string;
  metadata: {
    account_number: string;
    bank_code: string;
    account_name: string;
  };
  status: string;
  created_at?: string;
  updated_at?: string;
}

export interface QuidaxOffRampConfirmation {
  id: string;
  address: string;
  tag: string | null;
  network: string;
  currency: string;
  assigned_at?: string;
  status: string;
}

export interface QuidaxResourceResponse<T> {
  status: string;
  message: string;
  data: T;
}

/**
 * An on-ramp (buy) order as Quidax's API reports it (GET /api/v1/merchants/on_ramp_transaction/{merchant_reference}),
 * with every field we act on checked. Built only from that response, never from a webhook body (B70).
 */
export interface QuidaxOnRampRecord {
  publicId: string;
  merchantReference: string;
  /** Lower-case, as Quidax sends it: pending, processing, completed, needs_attention, failed, ... (quidax-buy.ts). */
  status: string;
  mode: string;
  fromCurrency: string;
  toCurrency: string;
  fromAmount: string;
  toAmount: string;
  errorMessage: string | null;
  cryptoPayout: {
    status: string | null;
    transactionHash: string | null;
    amount: string | null;
  } | null;
  fiatDeposit: { status: string | null; amount: string | null } | null;
  /** A buy paid by mobile money (GHS); null for a bank transfer, and until a charge was asked for. */
  mobileMoneyDeposit: {
    publicId: string | null;
    /** Documented: `success`. A failed one is read as `failed`; anything else is still open. */
    status: string | null;
    amount: string | null;
    fee: string | null;
  } | null;
}

/** POST initiate_mobile_money: the customer's next step. Its `instruction` text is Quidax's and is never shown (B130). */
export interface QuidaxMobileMoneyCharge {
  /** Upper case. Documented: PIN (approve on the phone) and OTP (send us the code). */
  nextStep: string;
  amount: string | null;
  fee: string | null;
  currency: string | null;
}

/** GET purchase_limits/buy: the least and most one customer may buy for, as plain decimals. */
export interface QuidaxBuyLimits {
  min: string;
  max: string;
}

/** What the requery learnt: the order, a definite "Quidax has no such order", or nothing usable. */
export type QuidaxOnRampLookup =
  | { kind: 'found'; record: QuidaxOnRampRecord }
  | { kind: 'not-found' }
  | { kind: 'unclear'; reason: string };

/**
 * B26: an off-ramp (sell) order as Quidax's API reports it (GET /api/v1/merchants/off_ramp_transaction/{merchant
 * reference}), with every field we act on checked. Built only from that response, never from a webhook body.
 */
export interface QuidaxOffRampRecord {
  publicId: string;
  merchantReference: string;
  /** Lower-case, as Quidax sends it: pending, processing, completed, needs_attention, ... (crypto-sale.ts). */
  status: string;
  /** "sell" for an off-ramp order. */
  mode: string;
  /** The token, lower-case (usdt). */
  fromCurrency: string;
  /** The fiat, lower-case (ngn). */
  toCurrency: string;
  /** The exact crypto amount Quidax expects at the deposit address. */
  fromAmount: string;
  toAmount: string;
  errorMessage: string | null;
  cryptoDeposit: {
    status: string | null;
    amount: string | null;
    txid: string | null;
  } | null;
  fiatPayout: {
    status: string | null;
    amount: string | null;
    currency: string | null;
  } | null;
}

/** What the sell requery learnt: the order, a definite "Quidax has no such order", or nothing usable. */
export type QuidaxOffRampLookup =
  | { kind: 'found'; record: QuidaxOffRampRecord }
  | { kind: 'not-found' }
  | { kind: 'unclear'; reason: string };

/**
 * B26.1 / B109: Quidax's non-binding sell price (GET purchase_quotes/sell). Plain decimal strings, checked: `fiatAmount`
 * is positive; `fee` (Quidax's blockchain processing fee estimate) is null when absent or unreadable.
 */
export interface QuidaxSellQuote {
  fiatAmount: string;
  fee: string | null;
}
