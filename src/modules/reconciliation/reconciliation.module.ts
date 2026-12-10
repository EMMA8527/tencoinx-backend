import { Module } from '@nestjs/common';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { QuidaxModule } from '../../services/quidax/quidax.module';
import { WithdrawalReconcilerService } from './withdrawal-reconciler.service';

/**
 * B35, plus the Quidax buy requery (B70) and the charge requery (B73). PrismaService, NotificationService, OpenXSwitchLib
 * and REDIS_CLIENT come from global modules.
 */
@Module({
  imports: [FlutterWaveModule, QuidaxModule],
  providers: [WithdrawalReconcilerService],
  exports: [WithdrawalReconcilerService],
})
export class ReconciliationModule {}
