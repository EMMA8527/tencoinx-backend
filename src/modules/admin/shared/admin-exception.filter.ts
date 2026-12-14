import { type ArgumentsHost, Catch } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Response } from 'express';
import { HttpExceptionFilter } from '../../../common/filters/http-exception.filter';
import { AdminLockedException } from './admin-errors';

const DEFAULT_WAIT_SECONDS = 60;

/** The API's one error shape, plus what the contract asks of a lockout: the code LOCKED and Retry-After in seconds. */
@Catch()
export class AdminExceptionFilter extends HttpExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    if (exception instanceof ThrottlerException) {
      // The throttler has set the header already.
      const wait = Number(response.getHeader('Retry-After'));
      return super.catch(
        new AdminLockedException(wait > 0 ? wait : DEFAULT_WAIT_SECONDS),
        host,
      );
    }
    if (exception instanceof AdminLockedException) {
      response.setHeader('Retry-After', String(exception.retryAfterSeconds));
    }
    return super.catch(exception, host);
  }
}
