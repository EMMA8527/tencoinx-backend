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
