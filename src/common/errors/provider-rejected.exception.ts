import { BadRequestException } from '@nestjs/common';

/**
 * The provider definitely did not accept the request: it answered with a refusal, or the request was never sent.
 * Only this error may release held funds. After a timeout, a 5xx or an unreadable answer the payout may still go through.
 */
export class ProviderRejectedException extends BadRequestException {}

/** 4xx answers that do not prove the request was refused: timeout, duplicate, too early. */
const UNCLEAR_STATUSES = new Set([408, 409, 425]);

export function isDefiniteRefusal(httpStatus: number | undefined): boolean {
  return (
    httpStatus !== undefined &&
    httpStatus >= 400 &&
    httpStatus < 500 &&
    !UNCLEAR_STATUSES.has(httpStatus)
  );
}
