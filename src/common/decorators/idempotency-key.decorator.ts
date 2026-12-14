import {
  BadRequestException,
  createParamDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';

const KEY = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * The Idempotency-Key header, for a call that writes something down: the same key sent again answers with what the first one
 * made. Required, so that a retry after a lost answer can never write twice. A 422 without a usable one.
 */
export const IdempotencyKey = createParamDecorator(
  (_: unknown, execution: ExecutionContext): string => {
    const key = execution
      .switchToHttp()
      .getRequest<Request>()
      .header('idempotency-key');
    if (key === undefined || !KEY.test(key)) {
      throw new BadRequestException([
        'The Idempotency-Key header must be 8-128 letters, digits, - or _',
      ]);
    }
    return key;
  },
);
