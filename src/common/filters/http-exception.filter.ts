import {
  ExceptionFilter,
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
} from '@nestjs/common';
import { SentryExceptionCaptured } from '@sentry/nestjs';
import { Request, Response } from 'express';

@Catch(HttpException)
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);
  @SentryExceptionCaptured()
  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    let status = exception.getStatus();

    this.logger.error({
      status,
      message: exception.stack,
      path: request.url,
      request: request.body,
    });

    let errorResponse = exception.getResponse() as any;
    let errorMessage: string | string[] = 'An error occurred';

    // Detect and handle ValidationPipe errors
    if (typeof errorResponse === 'object' && errorResponse !== null) {
      if (Array.isArray(errorResponse?.message)) {
        status = 422; // Change status to Unprocessable Entity for validation errors
        errorMessage = errorResponse.message; // Use the array of validation errors
      } else if (typeof errorResponse.message === 'string') {
        errorMessage = errorResponse.message; // Use the string error message
      }
    } else if (typeof errorResponse === 'string') {
      errorMessage = errorResponse; // Handle string-based errors
    }

    // Handle specific cases like invalid ObjectIDs
    if (/Malformed ObjectID/.test(exception.message)) {
      errorMessage = "Invalid ID provided.";
    }

    if ([401].includes(status)) {
      return response.status(status).json({
        statusCode: status,
        message: errorMessage,
      });
    }

    return response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
      message: errorMessage,
    });
  }
}
