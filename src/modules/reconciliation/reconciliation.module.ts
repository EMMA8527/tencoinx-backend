import { Module } from '@nestjs/common';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { WithdrawalReconcilerService } from './withdrawal-reconciler.service';

/** B35. PrismaService, NotificationService, OpenXSwitchLib and REDIS_CLIENT come from global modules. */
@Module({
  imports: [FlutterWaveModule],
  providers: [WithdrawalReconcilerService],
  exports: [WithdrawalReconcilerService],
})
export class ReconciliationModule {}
