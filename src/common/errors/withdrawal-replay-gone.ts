import { ConflictException } from '@nestjs/common';

/**
 * B69: a withdrawal let through as a replay of a recorded one (no 2-minute slot claimed) whose first withdrawal was
 * refused and released in the meantime. Nothing was done; the next try with the same key is a new withdrawal and claims
 * the slot like any other.
 */
export function withdrawalReplayGone(): ConflictException {
  return new ConflictException(
    'Your previous attempt with this request did not go through. Please try again.',
  );
}
