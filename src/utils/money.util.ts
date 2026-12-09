const MONEY_SCALE = 2;

export function parseMoney(value: string | number): number {
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(num)) {
    return 0;
  }
  return Math.round(num * 10 ** MONEY_SCALE) / 10 ** MONEY_SCALE;
}

export function formatMoney(value: number): string {
  return value.toFixed(MONEY_SCALE);
}

export function maskAccountNumber(accountNumber: string): string {
  const trimmed = accountNumber.trim();
  if (trimmed.length <= 4) {
    return trimmed;
  }
  return `****${trimmed.slice(-4)}`;
}

export function maskPhoneNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) {
    return phone;
  }
  const visible = digits.slice(-4);
  return `${phone.slice(0, Math.max(0, phone.length - 4))}${visible.replace(/./g, '*')}`;
}

export function generateReference(prefix: string): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `${prefix}-${stamp}-${random}`;
}
