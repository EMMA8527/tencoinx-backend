import { Module } from '@nestjs/common';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { TradingModule } from '../crypto/trading/trading.module';
import { WalletDepositCheckService } from './wallet-deposit-check.service';
import { WithdrawalReconcilerService } from './withdrawal-reconciler.service';

/**
 * B35, plus the Quidax buy requery (B70) and the charge requery (B73); and the check for missed crypto deposits (B302).
 * PrismaService, NotificationService, WalletProviders, CryptoBalanceRefreshProducer and REDIS_CLIENT come from global modules.
 */
@Module({
  imports: [FlutterWaveModule, TradingModule],
  providers: [WithdrawalReconcilerService, WalletDepositCheckService],
  exports: [WithdrawalReconcilerService, WalletDepositCheckService],
})
export class ReconciliationModule {}
