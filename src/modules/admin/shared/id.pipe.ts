import { Injectable, ParseUUIDPipe, type PipeTransform } from '@nestjs/common';

/**
 * An id in an address, in the one spelling we store. Postgres reads "AB…" and "ab…" as the same UUID, but an advisory lock's
 * name, a proposal's `resource_id` and a comparison in code do not.
 */
@Injectable()
export class IdPipe implements PipeTransform<string, Promise<string>> {
  private readonly uuid = new ParseUUIDPipe();

  async transform(value: string): Promise<string> {
    const id = await this.uuid.transform(value, { type: 'param' });
    return id.toLowerCase();
  }
}
