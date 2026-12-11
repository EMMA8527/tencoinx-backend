/**
 * B97 (D-014): a crypto buy is delivered only to the buyer's own TenCoinX wallet on the network bought on. Sending crypto
 * anywhere else is a withdrawal, with its own limits, PIN, holds and review; a buy must never be a way around them.
 *
 * The destination is always the caller's wallet, looked up by user id and chain on the server. `BuyCryptoDto.walletAddress`
 * stays in the contract only so an old client that sends it is not refused by the validation pipe for an unknown field
 * (no shipped app sends it); when it is sent it must name that same wallet.
 */

const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i;

/**
 * True when the address a client sent names the wallet `own`. EVM addresses are hex, so case carries only the optional
 * EIP-55 checksum and is ignored; every other format compared here (Tron and Bitcoin base58, Solana, TON) is
 * case-sensitive, so those must match exactly. Surrounding whitespace is ignored. Pure, O(length).
 */
export function isOwnWalletAddress(sent: string, own: string): boolean {
  const a = sent.trim();
  const b = own.trim();
  if (!a || !b) return false;
  if (EVM_ADDRESS.test(a) && EVM_ADDRESS.test(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

export const BUY_DESTINATION_NOT_OWN =
  'Crypto you buy is delivered to your own TenCoinX wallet on this network only. To send crypto to another address, buy it first, then withdraw it.';
