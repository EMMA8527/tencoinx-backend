import { registerDecorator, ValidationOptions } from 'class-validator';
import { e164Digits } from '../../utils/phone.util';

/** The refusal for a phone number that is not international (B166). */
export const PHONE_NOT_E164 =
  'Enter your phone number with its country code, for example +2348031234567';

/**
 * B166: a phone number e164Digits accepts. Pair it with a Transform to e164Digits, so the handler gets the stored form;
 * the check runs e164Digits again, which is idempotent. O(length).
 */
export function IsE164Phone(validationOptions?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isE164Phone',
      target: object.constructor,
      propertyName,
      options: { message: PHONE_NOT_E164, ...validationOptions },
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
