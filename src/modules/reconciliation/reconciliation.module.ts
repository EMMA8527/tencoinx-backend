import { Module } from '@nestjs/common';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { TradingModule } from '../crypto/trading/trading.module';
import { WithdrawalReconcilerService } from './withdrawal-reconciler.service';

/**
 * B35, plus the Quidax buy requery (B70) and the charge requery (B73). PrismaService, NotificationService, WalletProviders
 * and REDIS_CLIENT come from global modules.
 */
@Module({
  imports: [FlutterWaveModule, TradingModule],
  providers: [WithdrawalReconcilerService],
  exports: [WithdrawalReconcilerService],
})
export class ReconciliationModule {}
