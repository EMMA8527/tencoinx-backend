/**
 * The company that holds the customers' crypto, as people write it. One company today, and no column says which: when
 * crypto_wallets.provider and crypto_transactions.provider arrive (D-036, feat/wallet-provider), read it from them here, and
 * group by it in AdminWalletsService.summary.
 */
export const walletCompany = (): string => 'OpenXSwitch';
