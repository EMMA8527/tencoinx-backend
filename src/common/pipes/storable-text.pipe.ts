import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { hasUnstorableText } from '../../utils/text.util';

/** Refuses input the database cannot store or search for, instead of failing later with a 500 or after a payout. */
@Injectable()
export class StorableTextPipe implements PipeTransform {
  transform(value: unknown) {
    if (hasUnstorableText(value)) {
      // A list, so it is reported like every other validation error (422).
      throw new BadRequestException([
        'Text contains characters that are not allowed',
      ]);
    }
    return value;
  }
}
