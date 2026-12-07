export interface YellowCardBuyCryptoRequest {
  amount: number;
  currency: string;
  country: string;
  channelType?: string;
  walletAddress: string;
  cryptoCurrency: string;
  cryptoNetwork: string;
}

export interface YellowCardSellCryptoRequest {
  cryptoAmount: number;
  cryptoCurrency: string;
  cryptoNetwork: string;
  refundAddress: string;
  channelType: string;
  networkId: string;
  accountType: string;
}

export interface YellowCardRecipient {
  additionalIdNumber: string;
  additionalIdType: string;
  country: string;
  dob: string;
  email: string;
  idNumber: string;
  idType: string;
  name: string;
  phone: string;
}

export interface YellowCardSource {
  accountType: string;
  accountNumber?: string;
}

export interface YellowCardSettlementInfo {
  cryptoAmount: number;
  cryptoCurrency: string;
  cryptoLocalRate: number;
  cryptoNetwork: string;
  cryptoUSDRate: number;
  walletAddress: string;
}

export interface YellowCardBankInfo {
  accountName: string;
  accountNumber: string;
  name: string;
}

export interface YellowCardTravelRuleData {
  firstName: string;
  lastName: string;
}

export interface YellowCardBuyCryptoResponse {
  amount: number;
  bankFeeAmountLocal: number;
  bankFeeAmountUSD: number;
  bankInfo: YellowCardBankInfo;
  channelId: string;
  convertedAmount: number;
  country: string;
  createdAt: string;
  currency: string;
  customerUID: string;
  depositId: string;
  directSettlement: boolean;
  expiresAt: string;
  fiatSettlement: boolean;
  fiatWallet: string;
  forceAccept: boolean;
  generatedCustomerUUID: string;
  id: string;
  ledgerCurrencyResolved: boolean;
  networkFeeAmountLocal: number;
  networkFeeAmountUSD: number;
  partnerFeeAmountLocal: number;
  partnerFeeAmountUSD: number;
  partnerId: string;
  provider: string;
  rate: number;
  reason: string;
  recipient: YellowCardRecipient;
  reference: string;
  refundRetry: number;
  requestSource: string;
  sequenceId: string;
  serviceFeeAmountLocal: number;
  serviceFeeAmountUSD: number;
  settlementInfo: YellowCardSettlementInfo;
  source: YellowCardSource;
  status: string;
  tier0Active: boolean;
  travelRuleData: YellowCardTravelRuleData;
  updatedAt: string;
}

export interface YellowCardSellCryptoResponse {
  status: string;
  transactionId: string;
  channelId?: string;
  settlementInfo: {
    cryptoCurrency: string;
    cryptoNetwork: string;
    cryptoAmount: number;
    walletAddress: string;
    cryptoUSDRate: number;
    expiresAt: string;
  };
  [key: string]: any;
}

export interface YellowCardRate {
  buy: number;
  sell: number;
  locale?: string;
  rateId?: string;
  code: string;
  updatedAt?: number;
}
