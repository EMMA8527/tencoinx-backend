import { BlockList, isIP } from 'node:net';

export const ADMIN_ALLOWLIST = 'ADMIN_ALLOWLIST';

/**
 * ADMIN_ALLOWED_IPS: addresses and ranges ("203.0.113.7", "203.0.113.0/24", "2001:db8::/32") the admin may be used from.
 * Empty: everywhere. A typo stops the app from starting; it must not quietly let nobody, or everybody, in.
 */
export class AddressAllowlist {
  private readonly list = new BlockList();
  private readonly open: boolean;

  constructor(entries: readonly string[]) {
    this.open = entries.length === 0;
    for (const entry of entries) {
      const [address, prefix, ...rest] = entry.split('/');
      const version = isIP(address);
      const bits = version === 6 ? 128 : 32;
      const length =
        prefix === undefined ? bits : /^\d{1,3}$/.test(prefix) ? +prefix : -1;
      if (version === 0 || rest.length > 0 || length < 0 || length > bits) {
        throw new Error(
          `ADMIN_ALLOWED_IPS: "${entry}" is not an address or a range`,
        );
      }
      this.list.addSubnet(address, length, version === 6 ? 'ipv6' : 'ipv4');
    }
  }

  /** An unknown address is never on a list. */
  allows(address: string | null): boolean {
    if (this.open) return true;
    if (address === null) return false;
    return this.list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
  }
}
