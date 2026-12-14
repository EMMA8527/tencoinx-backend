/** OpenXSwitch's answers as its documentation describes them. Nothing here was checked: the parsers do that. */

export interface OpenXSwitchWalletObject {
  id: string;
  address: string;
  blockchain: string;
  protocol: string;
  network: string;
  isEvmCompatible: boolean;
  type: string;
  intent: string;
  gaslessWithdraw: boolean;
  autoSweep: boolean;
  state: string;
  custodyType: string;
  userId: string;
  accountId: string;
  workspaceId: string;
  createdAt: string; // ISO 8601 Date String
  updatedAt: string; // ISO 8601 Date String
  decimals: number;
  name: string;
  refId: string;
}

export interface TokenAmount {
  formatted: string;
  raw: string;
}

export interface OpenXSwitchTransactionObject {
  id: string;
  refId: string;
  idempotencyKey: string;
  tokenName: string;
  tokenSymbol: string;
  tokenTicker: string;
  tokenAddress: string;
  decimals: number;
  isNative: boolean;
  amount: TokenAmount;
  totalAmount: TokenAmount;
  chainDecimals: number;
  blockchain: string;
  protocol: string;
  environment: string;
  network: string;
  standard: string;
  txType: string;
  txSubType: string;
  status: string;
  fromAddress: string;
  toAddress: string;
  txHash: string;
  totalFee: TokenAmount;
  feeLevel: string;
  feeToken: string;
  isBatch: boolean;
  note: string;
  triggerOrigin: string;
  transactionGroupId: string;
  confirmation: number;
  confirmed: boolean;
  confirmedAt: string; // ISO 8601 Date String
  userId: string;
  walletId: string;
  accountId: string;
  workspaceId: string;
}

export interface OpenXSwitchFeeEstimate {
  /** Estimated fee in units of `token` */
  fee: string;
  feeInUSD: string;
  token: string;
}
