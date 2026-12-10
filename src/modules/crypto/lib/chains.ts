/**
 * Chain names as we store and compare them (B74, B83). A wallet's CryptoWallet.chain is the trimmed lower-case form of
 * the chain's OpenXSwitch slug (OpenXSwitchChains resolves a name or slug to it), so the unique (user_id, chain) index
 * stops a second wallet for one chain however the app spells it.
 */

/**
 * L4: a chain as clients send it, an OpenXSwitch chain's `name` or `slug` ("BNB Smart Chain (BEP20)", "tron"). What
 * validates it is membership in OpenXSwitch's list (OpenXSwitchChains.resolve, a 400 otherwise); this pattern only caps
 * the length and keeps a safe character class: ASCII letters, digits, space and the punctuation real chain names use
 * (. _ - ( ) / + : ,), with at least one letter or digit. No control characters, quotes, `%`, `\` or `;`.
 */
export const CHAIN_NAME = /^(?=.*[A-Za-z0-9])[A-Za-z0-9 ._()/+:,-]{1,64}$/;

/** The stored form of a chain name. Pure, O(length). */
export function canonicalChain(chain: string): string {
  return chain.trim().toLowerCase();
}

/**
 * M-2: a token symbol as we store and compare it on balance lines (CryptoWalletAsset.tokenSymbol) and withdrawals:
 * trimmed, upper case. A CHECK in the init migration holds the stored form, so the unique (wallet, token, chain) index
 * cannot be dodged by case. Pure, O(length).
 */
export function canonicalTokenSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}
