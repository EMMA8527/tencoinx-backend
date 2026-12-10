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

/**
 * L1: a replay of a withdrawal that was recorded and then failed (the provider, the webhook or the reconciler said so).
 * Its key stays on the failed row, so answering "accepted" would tell the customer money is on its way when it is not.
 * A 409 instead, for fiat and crypto alike; the app shows the message, and a new attempt needs a new key.
 */
export function withdrawalReplayFailed(): ConflictException {
  return new ConflictException(
    'This withdrawal did not go through. Please start a new withdrawal.',
  );
}
