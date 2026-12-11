import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';

/**
 * Valid only when `property` was not sent (undefined), for request fields that are two alternative forms of one value
 * (D-013: fullName, or the legacy firstName and lastName). Pair it with ValidateIf when the decorated field is optional:
 * it only runs when the decorated field is validated. O(1).
 */
export function AbsentWith(
  property: string,
  validationOptions?: ValidationOptions,
) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'absentWith',
      target: object.constructor,
      propertyName,
      constraints: [property],
      options: validationOptions,
      validator: {
        validate(_value: unknown, args: ValidationArguments) {
          const [otherProperty] = args.constraints as [string];
          return Reflect.get(args.object, otherProperty) === undefined;
        },
        defaultMessage(args: ValidationArguments) {
          const [otherProperty] = args.constraints as [string];
          return `${args.property} cannot be sent with ${otherProperty}`;
        },
      },
    });
  };
}
