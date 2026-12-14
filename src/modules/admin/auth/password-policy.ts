import { BadRequestException } from '@nestjs/common';

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;
const MIN_DIFFERENT = 6;
/** "mypassword1234" leaves "my1234": different enough, and still the first thing to guess. */
const MIN_LEFT = 8;
const COMMON = [
  'password',
  'tencoin',
  'qwerty',
  '123456',
  'letmein',
  'welcome',
];

/**
 * Length first, no rules about kinds of characters (NIST SP 800-63B), but not the words somebody guessing at an admin of
 * this company tries first: those are taken out, and what is left must still be a password. Throws a 422.
 */
export function assertStrongPassword(
  password: string,
  about: { email: string; name: string },
): void {
  let rest = password.toLowerCase();
  const personal = [about.email.split('@')[0], ...about.name.split(/\s+/)]
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= 3);
  for (const word of [...COMMON, ...personal]) rest = rest.replaceAll(word, '');
  if (
    password.length < PASSWORD_MIN ||
    password.length > PASSWORD_MAX ||
    rest.length < MIN_LEFT ||
    new Set(rest).size < MIN_DIFFERENT
  ) {
    throw new BadRequestException([
      `Use a password of at least ${PASSWORD_MIN} characters that is not built from your name, your email or a common word`,
    ]);
  }
}
