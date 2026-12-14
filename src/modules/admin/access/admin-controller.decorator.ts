import {
  applyDecorators,
  Controller,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { AdminExceptionFilter } from '../shared/admin-exception.filter';
import { ADMIN_ROUTE_PREFIX } from './admin-access';
import { AdminGuard } from './admin.guard';

/** A controller of the admin API: its path under /api/admin, the guard, the error shape, and no place in the public docs. */
export const AdminController = (path: string) =>
  applyDecorators(
    Controller(`${ADMIN_ROUTE_PREFIX}/${path}`),
    UseGuards(AdminGuard),
    UseFilters(AdminExceptionFilter),
    ApiExcludeController(),
  );
