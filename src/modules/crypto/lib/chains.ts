/**
 * Chain names as we store and compare them (B74). OpenXSwitch and the app write a chain in any case ("TRON", "tron"), so
 * every stored CryptoWallet.chain is the trimmed lower-case form: the unique (user_id, chain) index then also stops two
 * wallets that differ only in case.
 */

/**
 * A chain name as clients send it (the `name` or `slug` of an OpenXSwitch blockchain): letters, digits, space, ".", "_"
 * and "-". Checked in the DTOs before any lookup; it keeps control characters and LIKE wildcards out.
 */
export const CHAIN_SLUG = /^[A-Za-z0-9 ._-]{1,64}$/;

/** The stored form of a chain name. Pure, O(length). */
export function canonicalChain(chain: string): string {
  return chain.trim().toLowerCase();
}
