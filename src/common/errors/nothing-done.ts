import { ServiceUnavailableException } from '@nestjs/common';

/**
 * The `code` of a 503 that is certain to have done nothing: for this request nothing was held, no money or crypto was
 * sent, and no order was placed that can still take either. The app then says "it did not happen" instead of "it may have
 * gone through" (B332), so a wrong one can cost a double payment and a missing one only a vague sentence: leave it out
 * whenever it is not certain.
 *
 * It speaks of THIS request alone. An earlier request with the same key may have been accepted, or may still be running
 * with nothing recorded yet, so:
 * - the server uses it only once it has looked the key up and found nothing recorded;
 * - the app, when an earlier try with the key was never answered, keeps following that one whatever the next try says.
 */
export const NOTHING_DONE = 'NOTHING_DONE';

/** A 503 that says nothing was done. `message` is shown to the customer. */
export function nothingDone(
  message: string,
  options?: { cause: unknown },
): ServiceUnavailableException {
  return new ServiceUnavailableException(
    { message, code: NOTHING_DONE },
    options,
  );
}

/**
 * Runs a step that comes before anything is held, placed or sent, and marks the 503 it may refuse with, words unchanged.
 * For checks shared with paths that must not carry the code. `certain` is false when the key was found recorded: the
 * refusal then says nothing about what that request did. Any other error passes as it is.
 */
export async function nothingDoneOn503<T>(
  step: () => Promise<T>,
  certain = true,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (certain && error instanceof ServiceUnavailableException) {
      throw nothingDone(error.message, { cause: error });
    }
    throw error;
  }
}
