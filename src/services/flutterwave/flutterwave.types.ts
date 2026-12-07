export type FlutterWaveJson = Record<string, any>;

export type FlutterWaveBank = {
  id: number;
  code: string;
  name: string;
};

export type FlutterWaveMobileNetwork = {
  id: number;
  network: string;
  name: string;
};

export type FlutterWaveResolvedAccount = {
  accountNumber: string;
  accountName: string;
};

export type FlutterWaveVirtualAccount = {
  orderReference: string;
  accountNumber: string;
  accountName: string;
  bankName: string;
  flwRef?: string;
  metaData?: any;
};

export type FlutterWaveTransferResult = {
  id: number;
  reference: string;
  status: string;
  fee?: number;
  data: any;
};

export enum FlutterWavePaymentMethodType {
  BANK_TRANSFER = 'bank_transfer',
  MOBILE_MONEY = 'mobile_money',
}

export type FlutterWavePayoutRequestInput = {
  reference: string;
  amount: number;
  currency: string;
  beneficiaryName: string;
  narration: string;
  type: FlutterWavePaymentMethodType;
  accountNumber: string;
  countryCode: string;
  bankCode?: string | null;
  mobileMoneyProvider?: string | null;
  senderName?: string;
  senderCountry?: string;
  senderMobile?: string;
};

export interface FlutterWaveMobileMoneyTransferRequest {
  action: 'instant';
  type: FlutterWavePaymentMethodType.MOBILE_MONEY;
  narration: string;
  reference: string;
  payment_instruction: {
    source_currency: string;
    destination_currency: string;
    amount: FlutterWaveMobileMoneyPaymentAmount;
    recipient: FlutterWaveMobileMoneyRecipient;
  };
}

export interface FlutterWaveMobileMoneyPaymentAmount {
  /**
   * Determines which currency the amount refers to.
   * e.g. "source_currency" | "destination_currency"
   */
  applies_to: 'source_currency' | 'destination_currency';
  value: number;
}

export interface FlutterWaveMobileMoneyRecipient {
  name: {
    first: string;
    last: string;
  };
  mobile_money: {
    network: string;
    msisdn: string;
  };
}

export interface FlutterWaveVirtualAccountResponseData {
  response_code: string;
  response_message: string;
  flw_ref: string;
  order_ref: string;
  account_number: string;
  frequency: string;
  bank_name: string;
  created_at: string;
  expiry_date: string;
  note: string;
  amount: string;
}

export interface FlutterWaveCustomer {
  id: number;
  name: string;
  phone_number: string | null;
  email: string;
  created_at: string;
}

export interface FlutterWaveVerifiedTransaction {
  id: number;
  tx_ref: string;
  flw_ref: string;
  amount: number;
  currency: string;
  status: string;
}

export interface FlutterWaveChargeData {
  id: number;
  tx_ref: string;
  flw_ref: string;
  device_fingerprint: string;
  amount: number;
  currency: string;
  charged_amount: number;
  app_fee: number;
  merchant_fee: number;
  processor_response: string;
  auth_model: string;
  ip: string;
  narration: string;
  status: string;
  payment_type: string;
  created_at: string;
  account_id: number;
  customer: FlutterWaveCustomer;
}

export interface FlutterWaveVirtualAccountMetaData {
  virtualaccountnumber?: string;
  originatorname?: string;
  bankname?: string;
  bankcode?: string;
  originatoramount?: string;
  originatoraccountnumber?: string;
}

export interface FlutterWaveChargeCompletedWebhook {
  event: 'charge.completed';
  data: FlutterWaveChargeData;
  meta_data?: FlutterWaveVirtualAccountMetaData;
}

export interface FlutterWaveTransferData {
  id: number;
  account_number: string;
  bank_name: string;
  bank_code: string;
  fullname: string;
  created_at: string;
  currency: string;
  debit_currency: string;
  amount: number;
  fee: number;
  status: string;
  reference: string;
  meta?: any;
  narration?: string;
  approver?: any;
  complete_message?: string;
  requires_approval?: number;
  is_approved?: number;
}

export interface FlutterWaveTransferCompletedWebhook {
  event: 'transfer.completed';
  'event.type'?: string;
  data: FlutterWaveTransferData;
}
