import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';

/** The `code` of every admin refusal the UI acts on (docs-admin-design.md, sections 3 and 5). */
export type AdminErrorCode =
  | 'STEP_UP_REQUIRED'
  | 'FORBIDDEN'
  | 'SESSION_ENDED'
  | 'CHALLENGE_ENDED'
  | 'INVALID_LOGIN'
  | 'LOCKED'
  | 'CONFLICT'
  // Both 409s of the name on an ID: the page says something else for each.
  | 'CHECK_NOT_IN_REVIEW'
  | 'NO_NAME_ON_RECORD';

const body = (message: string, code: AdminErrorCode) => ({ message, code });

export const sessionEnded = () =>
  new UnauthorizedException(
    body('Your session has ended. Sign in again.', 'SESSION_ENDED'),
  );

export const challengeEnded = () =>
  new UnauthorizedException(
    body(
      'That sign-in has expired. Enter your password again.',
      'CHALLENGE_ENDED',
    ),
  );

/** One set of words for an unknown email, a wrong password, a disabled account and a wrong code. */
export const invalidLogin = () =>
  new UnauthorizedException(
    body('Those details are not right.', 'INVALID_LOGIN'),
  );

export const forbidden = (message = 'Your role does not allow this.') =>
  new ForbiddenException(body(message, 'FORBIDDEN'));

export const stepUpRequired = () =>
  new ForbiddenException(
    body(
      'Enter a code from your authenticator app to continue.',
      'STEP_UP_REQUIRED',
    ),
  );

export const conflict = (
  message: string,
  code: Extract<
    AdminErrorCode,
    'CONFLICT' | 'CHECK_NOT_IN_REVIEW' | 'NO_NAME_ON_RECORD'
  > = 'CONFLICT',
) => new ConflictException(body(message, code));

/** Too many attempts. AdminExceptionFilter sends the wait as Retry-After. */
export class AdminLockedException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      body('Too many attempts. Wait a while before trying again.', 'LOCKED'),
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
