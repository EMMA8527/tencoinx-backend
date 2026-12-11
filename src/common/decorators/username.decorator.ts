import { registerDecorator } from 'class-validator';
import { isReservedUsername } from '../../utils/username.util';

/** D-019: the refusal for a username with a reserved word in it (RESERVED_USERNAME_WORDS). */
export const USERNAME_RESERVED =
  'This username is reserved. Please choose another one.';

/**
 * D-019, B28.2 N5: a username without a reserved word (isReservedUsername, leet digits read as letters); non-strings are
 * left to IsString. `enabled: false` makes it a no-op, for SignupDto while RESERVED_USERNAMES_AT_LEGACY_SIGNUP is off
 * (B181). O(length).
 */
export function IsNotReservedUsername(
  { enabled }: { enabled: boolean } = { enabled: true },
) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isNotReservedUsername',
      target: object.constructor,
      propertyName,
      options: { message: USERNAME_RESERVED },
      validator: {
        validate: (value: unknown) =>
          !enabled || typeof value !== 'string' || !isReservedUsername(value),
      },
    });
  };
}
