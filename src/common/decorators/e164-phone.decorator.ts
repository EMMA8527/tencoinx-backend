import { registerDecorator, type ValidationArguments } from 'class-validator';
import {
  e164Digits,
  parsePhone,
  type PhoneRefusal,
} from '../../utils/phone.util';

/** The refusal for a phone number that is not international (B166). */
export const PHONE_NOT_E164 =
  'Enter your phone number with its country code, for example +2348031234567';

/**
 * B28.2 N1: the refusal for a number under a served calling code with the wrong number of digits, e.g. "This phone
 * number should have 9 digits after +254". Says nothing about the number itself.
 */
export function phoneWrongLengthMessage(
  refusal: Extract<PhoneRefusal, { kind: 'length' }>,
): string {
  return `This phone number should have ${refusal.nationalLengths.join(' or ')} digits after +${refusal.callingCode}`;
}

/**
 * B166, B28.2 N1: a phone number parsePhone accepts. Pair it with a Transform to e164Digits, so the handler gets the
 * stored form; the check parses again, which is idempotent. A number that is not international gets `formatMessage`;
 * one with the wrong length for its country gets phoneWrongLengthMessage. O(length).
 */
export function IsE164Phone(formatMessage: string = PHONE_NOT_E164) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isE164Phone',
      target: object.constructor,
      propertyName,
      options: {
        message: ({ value }: ValidationArguments) => {
          const parsed = typeof value === 'string' ? parsePhone(value) : null;
          return parsed && !parsed.ok && parsed.refusal.kind === 'length'
            ? phoneWrongLengthMessage(parsed.refusal)
            : formatMessage;
        },
      },
      validator: {
        validate(value: unknown) {
          return typeof value === 'string' && e164Digits(value) !== null;
        },
      },
    });
  };
}

/** For @Transform: the E.164 digits of a string that has them, anything else unchanged (IsE164Phone then refuses it). */
export const toE164Digits = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? (e164Digits(value) ?? value) : value;
