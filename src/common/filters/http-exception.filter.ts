import {
  ExceptionFilter,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ArgumentsHost,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SentryExceptionCaptured } from '@sentry/nestjs';
import { Request, Response } from 'express';
import { redactForLog, withoutLinkSecret } from '../../utils/text.util';

const INTERNAL_ERROR_MESSAGE = 'Something went wrong. Please try again.';

/**
 * Every error leaves the API in one shape. Anything that is not an HttpException (a database or library error) is
 * answered with a generic 500: its message can hold table names, constraint names or values, so it is only logged,
 * and only in short, masked form.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  @SentryExceptionCaptured()
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    if (!(exception instanceof HttpException)) {
      this.logger.error({
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        error: describeUnexpectedError(exception),
        method: request.method,
        path: withoutLinkSecret(request.path),
      });
      return response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        timestamp: new Date().toISOString(),
        path: withoutLinkSecret(request.path),
        message: INTERNAL_ERROR_MESSAGE,
      });
    }

    let status: number = exception.getStatus();

    // B136: the message is masked (an HttpException can be built from provider text or user input), and the stack is
    // kept only for a 5xx, frames only, each masked. Never the body or the query string: they carry passwords, PINs,
    // codes and personal data.
    this.logger.error({
      status,
      message:
        status >= 500
          ? `${oneLineForLog(exception.message)}\n${stackFramesForLog(exception.stack)}`
          : oneLineForLog(exception.message),
      method: request.method,
      path: withoutLinkSecret(request.path),
    });

    const errorResponse: unknown = exception.getResponse();
    const code = errorCode(errorResponse);
    let errorMessage: string | string[] = 'An error occurred';

    // Detect and handle ValidationPipe errors
    if (
      typeof errorResponse === 'object' &&
      errorResponse !== null &&
      'message' in errorResponse
    ) {
      const { message } = errorResponse;
      if (Array.isArray(message)) {
        status = 422; // Change status to Unprocessable Entity for validation errors
        errorMessage = message.filter(
          (item): item is string => typeof item === 'string',
        );
      } else if (typeof message === 'string') {
        errorMessage = message;
      }
    } else if (typeof errorResponse === 'string') {
      errorMessage = errorResponse;
    }

    if (status === 401) {
      return response.status(status).json({
        statusCode: status,
        message: errorMessage,
        ...code,
      });
    }

    return response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      // The path only: the query string can carry search terms and other personal data.
      path: withoutLinkSecret(request.path),
      message: errorMessage,
      ...code,
    });
  }
}

/** A machine-readable `code` an exception carries beside its message. */
function errorCode(response: unknown): { code?: string } {
  return typeof response === 'object' &&
    response !== null &&
    'code' in response &&
    typeof response.code === 'string'
    ? { code: response.code }
    : {};
}

/** Enough to find the cause, without the message text of database errors, which can quote the values written. */
function describeUnexpectedError(exception: unknown): string {
  if (exception instanceof Prisma.PrismaClientKnownRequestError) {
    const model = exception.meta?.modelName;
    return `Prisma ${exception.code} on ${typeof model === 'string' ? model : 'unknown model'}`;
  }
  if (exception instanceof Prisma.PrismaClientValidationError) {
    return 'Prisma validation error (query arguments not logged)';
  }
  if (exception instanceof Error) {
    return `${exception.name}: ${oneLineForLog(exception.message)}\n${stackFramesForLog(exception.stack)}`;
  }
  return 'Non-error value thrown';
}

const LOGGED_STACK_FRAMES = 5;

/** A message for the logs: masked and bounded (redactForLog), on one line. */
function oneLineForLog(message: string): string {
  return redactForLog(message).replace(/\s+/g, ' ');
}

/**
 * The first stack frames ("    at …" lines), each masked and bounded. Only frame lines: a multi-line message repeats
 * at the top of the stack, and is logged (masked) once, by oneLineForLog. O(stack length).
 */
function stackFramesForLog(stack: string | undefined): string {
  if (!stack) return '';
  const frames: string[] = [];
  for (const line of stack.split('\n')) {
    if (frames.length === LOGGED_STACK_FRAMES) break;
    if (/^\s+at /.test(line)) frames.push(redactForLog(line.trim()));
  }
  return frames.join('\n');
}
