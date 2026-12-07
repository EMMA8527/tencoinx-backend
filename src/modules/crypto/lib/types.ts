
export interface EndUserEntity {
    id: string;
    refId: string;
    email: string;
    displayName: string;
    isActive: string; // Or boolean, if normalized downstream
    createdAt: string; // ISO 8601 Date string
    updatedAt: string; // ISO 8601 Date string
    workspaceId: string;
}

export interface CryptoWalletEntity {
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

export interface TokenDetails {
    name: string;
    symbol: string;
    blockchain: string;
    isNative: boolean;
    standard: string;
    tokenAddress: string;
    decimals: number;
}

export interface AmountDetails {
    formatted: string;
    raw: string;
}

export interface CryptoWalletBalanceEntity {
    token: TokenDetails;
    amount: AmountDetails;
    environment: string;
    createdAt: string; // ISO 8601 Date string
    updatedAt: string; // ISO 8601 Date string
}


export interface WebhookAmountValue {
    value: string;
    rawValue: string;
}

export interface WebhookTotalFeeValue {
    value: string;
    rawValue: string;
}

export interface WebhookWithdrawalDestination {
    address: string;
    value: string;
    rawValue: string;
}

export interface WebhookWalletTokenBalance {
    value: string;
    rawValue: string;
}

export interface WebhookWalletTokenDetails {
    name: string;
    symbol: string;
    blockchain: string;
    tokenAddress: string;
    isNative: boolean;
    decimals: number;
    standard: string;
    balance: WebhookWalletTokenBalance;
}

export interface WebhookWalletInfo {
    id: string;
    address: string;
    type: string;
    protocol: string;
    isEvmCompatible: boolean;
    name: string;
    userId: string;
    refId: string;
    custodyType: string;
    token: WebhookWalletTokenDetails;
}

export interface OpenXSwitchWebhookParams {
    id: string;
    refId: string;
    idempotencyKey: string;
    tokenName: string;
    tokenSymbol: string;
    tokenTicker: string;
    tokenAddress: string;
    decimals: number;
    isNative: boolean;
    amount: WebhookAmountValue;
    totalAmount?: WebhookAmountValue;
    chainDecimals: number;
    blockchain: string;
    protocol: string;
    environment: string;
    network: string;
    txType: string;
    status: string;
    fromAddress: string;
    toAddress: string;
    txHash: string;
    totalFee?: WebhookTotalFeeValue;
    feeLevel: string;
    feeToken: string;
    isBatch: boolean;
    destinations?: WebhookWithdrawalDestination[];
    note: string | null;
    triggerOrigin: string;
    confirmation: string | null;
    confirmed: boolean;
    confirmedAt: string | null;
    userId: string;
    walletId: string;
    accountId: string;
    workspaceId: string;
    createdAt: string; // ISO 8601 Date String
    updatedAt: string; // ISO 8601 Date String
    wallet: WebhookWalletInfo;
}

export interface OpenXSwitchWebhookEvent {
    requestId: string;
    method: string;
    params: OpenXSwitchWebhookParams;
}

export interface TokenAmount {
    formatted: string;
    raw: string;
}

export type ProtocolType = 'EVM' | 'BITCOIN' | 'SOLANA' | "TRON";
export type EnvironmentType = 'mainnet' | 'testnet' | string;
export type TransactionType = 'incoming' | 'outgoing' | string;
export type TransactionSubType = 'DEPOSIT' | 'WITHDRAW' | 'SWAP' | string;
export type TransactionStatus = 'pending' | 'success' | 'failed' | 'queued';
export type FeeLevel = 'slow' | 'normal' | 'fast' | string;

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
    protocol: ProtocolType;
    environment: EnvironmentType;
    network: string;
    standard: string;
    txType: TransactionType;
    txSubType: TransactionSubType;
    status: TransactionStatus;
    fromAddress: string;
    toAddress: string;
    txHash: string;
    totalFee: TokenAmount;
    feeLevel: FeeLevel;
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
