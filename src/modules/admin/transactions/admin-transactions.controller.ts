import { Get, Param, ParseEnumPipe, Query } from '@nestjs/common';
import { RequirePermission } from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import {
  AdminPeriodDto,
  AdminTransactionsQueryDto,
  type TransactionKind,
} from './admin-transactions.dto';
import { AdminTransactionsService } from './admin-transactions.service';
import { IdPipe } from '../shared/id.pipe';

const KIND: Record<TransactionKind, TransactionKind> = {
  FIAT: 'FIAT',
  CRYPTO: 'CRYPTO',
  TRADE: 'TRADE',
};

@AdminController('transactions')
export class AdminTransactionsController {
  constructor(private readonly transactions: AdminTransactionsService) {}

  @Get()
  @RequirePermission('transactions:view')
  list(@Query() query: AdminTransactionsQueryDto) {
    return this.transactions.list(query);
  }

  @Get('summary')
  @RequirePermission('transactions:view')
  async summary(@Query() query: AdminPeriodDto) {
    return { data: await this.transactions.summary(query) };
  }

  @Get(':kind/:id')
  @RequirePermission('transactions:view')
  async get(
    @Param('kind', new ParseEnumPipe(KIND)) kind: TransactionKind,
    @Param('id', IdPipe) id: string,
  ) {
    return { data: await this.transactions.get(kind, id) };
  }
}
