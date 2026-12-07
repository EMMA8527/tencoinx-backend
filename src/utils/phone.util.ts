export function normalizePhoneNumber(value: string): string {
  const digits = value.replace(/\D/g, '');

  if (digits.startsWith('234') && digits.length === 13) {
    return digits;
  }

  if (digits.startsWith('0') && digits.length === 11) {
    return `234${digits.slice(1)}`;
  }

  if (digits.length === 10) {
    return `234${digits}`;
  }

  return digits;
}

export function isValidNigerianPhone(value: string): boolean {
  return /^234[0-9]{10}$/.test(normalizePhoneNumber(value));
}
