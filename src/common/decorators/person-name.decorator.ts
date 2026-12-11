import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import {
  FULL_NAME_MAX_LENGTH,
  fullNameRefusal,
  legacyFullName,
  type NameField,
  type NameRefusal,
  namePartRefusal,
  nameRefusalMessage,
} from '../../utils/user-name.util';

/**
 * A name field checked by one of the user-name.util rules, with the refusal's own plain-words message (B28.1 F1, F3).
 * Non-strings are left to IsString, which runs alongside with the field's "required" message. O(length).
 */
function nameRule(
  name: string,
  field: NameField,
  refusalOf: (normalized: string) => NameRefusal | null,
  validationOptions?: ValidationOptions,
) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name,
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          return typeof value !== 'string' || refusalOf(value) === null;
        },
        defaultMessage(args: ValidationArguments) {
          const value: unknown = args.value;
          const refusal = typeof value === 'string' ? refusalOf(value) : null;
          // Only reached when validate failed, so a refusal exists; the fallback keeps the message total.
          return nameRefusalMessage(refusal ?? 'characters', field);
        },
      },
    });
  };
}

/** D-013: a full name (fullNameRefusal) on a value already normalised by normalizeFullName. */
export function IsFullName(validationOptions?: ValidationOptions) {
  return nameRule('isFullName', 'fullName', fullNameRefusal, validationOptions);
}

/** B28.1 F1: a legacy firstName or lastName part (namePartRefusal), already normalised. */
export function IsNamePart(
  field: Exclude<NameField, 'fullName'>,
  validationOptions?: ValidationOptions,
) {
  return nameRule('isNamePart', field, namePartRefusal, validationOptions);
}

/**
 * B28.1 F1: on lastName, that "firstName lastName" (the full name a legacy sign-up stores) fits FULL_NAME_MAX_LENGTH.
 * Each part's own rule is IsNamePart; this only fails on the joined length, and stays quiet while either part is not a
 * string (IsString reports that). O(length).
 */
export function FitsFullNameWith(
  firstNameProperty: string,
  validationOptions?: ValidationOptions,
) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'fitsFullNameWith',
      target: object.constructor,
      propertyName,
      constraints: [firstNameProperty],
      options: validationOptions,
      validator: {
        validate(value: unknown, args: ValidationArguments) {
          const [firstProperty] = args.constraints as [string];
          const first: unknown = Reflect.get(args.object, firstProperty);
          if (typeof value !== 'string' || typeof first !== 'string') {
            return true;
          }
          return legacyFullName(first, value).length <= FULL_NAME_MAX_LENGTH;
        },
        defaultMessage() {
          return `First and last name together must be at most ${FULL_NAME_MAX_LENGTH} characters`;
        },
      },
    });
  };
}
