import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CryptoService } from './crypto.service';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { GetWalletsDto, GetTokensDto, GetAssetsDto } from './dto/wallets.dto';
import { AuthGuard } from 'src/common/guards/auth.guard';
import {
  EstimateWithdrawFeeDto,
  GetWithdrawAssetsDto,
} from './dto/withdraw.dto';
import {
  BuyCryptoDto,
  SellCryptoDto,
  GetTradeQuoteDto,
  GetTradeRatesDto,
  GetTradeAssetsDto,
  RetryMobileMoneyDto,
  SubmitMobileMoneyOtpDto,
} from './dto/crypto-trade.dto';
import { CryptoTransactionHistoryQueryDto } from './dto/crypto-transaction.dto';
import { type AuthRequest } from 'src/common/types/guards.types';
import { UserPinGuard } from 'src/common/guards/pin.guard';
import { WithdrawalHoldGuard } from 'src/common/guards/withdrawal-hold.guard';
import { UserPhoneVerificationGuard } from 'src/common/guards/phone-verification.guard';
import { RequirePlatformFeature } from 'src/common/guards/platform-feature.guard';
import { AuthThrottle } from 'src/common/throttle/auth-throttle.decorator';
import { WithdrawalRateLimit } from 'src/common/interceptor/withdrawal-rate-limit.interceptor';
import { TradeableAssetService } from 'src/services/tradeable-asset/tradeable-asset.service';

@Controller('crypto')
@ApiTags('crypto')
@ApiBearerAuth('session-token')
@UseGuards(AuthGuard)
export class CryptoController {
  constructor(
    private readonly cryptoService: CryptoService,
    private readonly tradeableAssetService: TradeableAssetService,
  ) {}

  @Get('trade-assets')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Tokens and blockchains enabled for buy or sell' })
  getTradeAssets(@Query() dto: GetTradeAssetsDto) {
    return this.tradeableAssetService.getTradeAssets(dto.action);
  }

  @Get('transactions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get crypto transaction history' })
  getTransactions(
    @Req() req: AuthRequest,
    @Query() query: CryptoTransactionHistoryQueryDto,
  ) {
    return this.cryptoService.getTransactions(req, query);
  }

  @Get('trade-transactions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get crypto trade transaction history (buy/sell)' })
  getTradeTransactions(
    @Req() req: AuthRequest,
    @Query()
    query: {
      type?: string;
      status?: string;
      period?: string;
      search?: string;
      limit?: number;
    },
  ) {
    return this.cryptoService.getTradeTransactions(req, query);
  }

  @Get('transactions/:reference')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get single crypto transaction by reference' })
  getTransactionByReference(
    @Req() req: AuthRequest,
    @Param('reference') reference: string,
  ) {
    return this.cryptoService.getTransactionByReference(req, reference);
  }

  @Get('assets')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Get user assets' })
  getAssets(@Req() req: AuthRequest, @Query() dto: GetAssetsDto) {
    return this.cryptoService.getAssets(req, dto);
  }

  @Get('wallets')
  @HttpCode(HttpStatus.CREATED)
  @RequirePlatformFeature('cryptoDepositsEnabled')
  @ApiOperation({
    summary: "The caller's deposit wallet on a chain, created on first use",
    description:
      'Needs a verified identity (400 "Verify your identity before receiving crypto" otherwise).',
  })
  getWallets(@Req() req: AuthRequest, @Query() dto: GetWalletsDto) {
    return this.cryptoService.getWallets(req, dto);
  }

  @Get('withdraw/assets')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Get user withdrawable assets' })
  getWithdrawableAssets(@Req() req: AuthRequest) {
    return this.cryptoService.getWithdrawableAssets(req);
  }

  @Get('withdraw/estimate-fee')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Estimate the network fee for a crypto withdrawal' })
  estimateWithdrawFee(
    @Req() req: AuthRequest,
    @Query() dto: EstimateWithdrawFeeDto,
  ) {
    return this.cryptoService.estimateWithdrawFee(req, dto);
  }

  @Post('withdraw')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard, WithdrawalHoldGuard)
  @RequirePlatformFeature('cryptoWithdrawalsEnabled')
  @WithdrawalRateLimit('crypto')
  @ApiOperation({
    summary: 'Withdraw user assets',
    description:
      'Needs a verified identity (400 "Verify your identity before sending crypto" otherwise); the key of a withdrawal already recorded still answers as it did.',
  })
  withdrawAssets(@Req() req: AuthRequest, @Body() dto: GetWithdrawAssetsDto) {
    return this.cryptoService.withdrawAssets(req, dto);
  }

  @Get('tokens-with-chains')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get Supported tokens' })
  getSupportedTokens(@Query() dto: GetTokensDto) {
    return this.cryptoService.getSupportedTokens(dto);
  }

  /**
   * B28.1: a buy quote places a Quidax on-ramp order under the customer's name (see FINDINGS, a GET with side effects),
   * so it takes the phone check /crypto/buy takes. Sell quotes place nothing, but a sale needs a verified phone too, and
   * the shipped app only quotes for identity-verified customers, whose KYC flow verifies the phone first.
   */
  @Get('trade-quote')
  @HttpCode(HttpStatus.OK)
  @UseGuards(UserPhoneVerificationGuard)
  @ApiOperation({
    summary: 'Calculate trade quote for buy or sell using live prices',
    description:
      'Needs a verified phone (400 "Phone number verification is required before proceeding" otherwise), like /crypto/buy.',
  })
  getTradeQuote(@Req() req: AuthRequest, @Query() dto: GetTradeQuoteDto) {
    return this.cryptoService.getTradeQuote(req, dto);
  }

  @Get('trade-rates')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get trade rates for currency' })
  getTradeRates(@Req() req: AuthRequest, @Query() dto: GetTradeRatesDto) {
    return this.cryptoService.getTradeRates(req, dto);
  }

  @Post('buy')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard)
  @RequirePlatformFeature('tradingEnabled')
  @ApiOperation({ summary: 'Buy Crypto' })
  buyCrypto(@Req() req: AuthRequest, @Body() dto: BuyCryptoDto) {
    return this.cryptoService.buyCrypto(req, dto);
  }

  @Get('buy/:reference')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "One of the caller's buys by reference, with its payment step",
    description:
      'For a mobile money buy, `payment.step` says what to show: NOT_STARTED, CHECKING, AWAITING_APPROVAL, NEEDS_OTP, PAID, COMPLETED, REFUSED, FAILED or EXPIRED. Poll it every few seconds while the step is CHECKING or AWAITING_APPROVAL. `payment` is null for a bank transfer.',
  })
  getBuy(@Req() req: AuthRequest, @Param('reference') reference: string) {
    return this.cryptoService.getBuy(req, reference);
  }

  @Post('buy/:reference/mobile-money/otp')
  @HttpCode(HttpStatus.OK)
  @AuthThrottle('otpVerify', 'session')
  @ApiOperation({
    summary:
      'Send the code the operator gave the customer (payment.canSubmitOtp)',
    description:
      'Always answers with the payment as it now stands: a wrong code is a 200 with step NEEDS_OTP and reason WRONG_OTP. At most 5 codes a payment.',
  })
  submitMobileMoneyOtp(
    @Req() req: AuthRequest,
    @Param('reference') reference: string,
    @Body() dto: SubmitMobileMoneyOtpDto,
  ) {
    return this.cryptoService.submitMobileMoneyOtp(req, reference, dto);
  }

  @Post('buy/:reference/mobile-money/retry')
  @HttpCode(HttpStatus.OK)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard)
  @RequirePlatformFeature('tradingEnabled')
  @AuthThrottle('mobileMoneyCharge', 'session')
  @ApiOperation({
    summary: 'Ask the operator for the payment again (payment.canRetry)',
    description:
      'Only starts a new payment when the last one is known not to have charged the customer; otherwise it answers with where that one stands. May name another number.',
  })
  retryMobileMoney(
    @Req() req: AuthRequest,
    @Param('reference') reference: string,
    @Body() dto: RetryMobileMoneyDto,
  ) {
    return this.cryptoService.retryMobileMoney(req, reference, dto);
  }

  /**
   * B26 (D-011): the customer's crypto leaves through the locked withdrawal path, so a sale takes every gate a crypto
   * withdrawal takes: phone, PIN, the 12-hour holds, the crypto-withdrawal switches and the 2-minute withdrawal slot.
   */
  @Post('sell')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard, WithdrawalHoldGuard)
  @RequirePlatformFeature('tradingEnabled', 'cryptoWithdrawalsEnabled')
  @WithdrawalRateLimit('crypto')
  @ApiOperation({
    summary: 'Sell crypto for a bank payout (Quidax off-ramp)',
    description:
      'Sends amount + network fee from the wallet to Quidax, which pays the payout account directly; the fiat wallet is never credited. ' +
      'The answer carries saleState (SENDING, CRYPTO_SENT, QUIDAX_RECEIVED, NEEDS_ATTENTION, PAID_OUT, FAILED, REFUNDED), sendAmount and networkFee (additive). ' +
      'Refused (400) when the balance cannot cover the amount and the fee, or when the payout account is not in the verified name.',
  })
  sellCrypto(@Req() req: AuthRequest, @Body() dto: SellCryptoDto) {
    return this.cryptoService.sellCrypto(req, dto);
  }

  @Get('sell/:reference')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "One of the caller's sales by reference, with its saleState (B26, additive)",
  })
  getSale(@Req() req: AuthRequest, @Param('reference') reference: string) {
    return this.cryptoService.getSale(req, reference);
  }
}
