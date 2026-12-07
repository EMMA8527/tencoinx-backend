import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { CryptoService } from './crypto.service';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { GetWalletsDto, GetTokensDto, GetAssetsDto } from './dto/wallets.dto';
import { AuthGuard } from 'src/common/guards/auth.guard';
import { EstimateWithdrawFeeDto, GetWithdrawAssetsDto } from './dto/withdraw.dto';
import { BuyCryptoDto, SellCryptoDto, GetTradeQuoteDto, GetTradeRatesDto, GetTradeAssetsDto } from './dto/crypto-trade.dto';
import { CryptoTransactionHistoryQueryDto } from './dto/crypto-transaction.dto';
import { type AuthRequest } from 'src/common/types/guards.types';
import { UserPinGuard } from 'src/common/guards/pin.guard';
import { NewDeviceGuard } from 'src/common/guards/new-device.guard';
import { UserPhoneVerificationGuard } from 'src/common/guards/phone-verification.guard';
import { RequirePlatformFeature } from 'src/common/guards/platform-feature.guard';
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
  ) { }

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
    @Query() query: { type?: string; status?: string; period?: string; search?: string; limit?: number },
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
  getAssets(
    @Req() req: AuthRequest,
    @Body() dto: GetAssetsDto,
  ) {
    return this.cryptoService.getAssets(req, dto);
  }

  @Get('wallets')
  @HttpCode(HttpStatus.CREATED)
  @RequirePlatformFeature('cryptoDepositsEnabled')
  @ApiOperation({ summary: 'Get user wallets' })
  getWallets(
    @Req() req: AuthRequest,
    @Query() dto: GetWalletsDto,
  ) {
    return this.cryptoService.getWallets(req, dto);
  }

  @Get('withdraw/assets')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Get user withdrawable assets' })
  getWithdrawableAssets(
    @Req() req: AuthRequest,
  ) {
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
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard, NewDeviceGuard)
  @RequirePlatformFeature('cryptoWithdrawalsEnabled')
  @WithdrawalRateLimit('crypto')
  @ApiOperation({ summary: 'Withdraw user assets' })
  withdrawAssets(
    @Req() req: AuthRequest,
    @Body() dto: GetWithdrawAssetsDto,
  ) {
    return this.cryptoService.withdrawAssets(req, dto);
  }

  @Get('tokens-with-chains')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get Supported tokens' })
  getSupportedTokens(
    @Query() dto: GetTokensDto,
  ) {
    return this.cryptoService.getSupportedTokens(dto);
  }

  @Get('trade-quote')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Calculate trade quote for buy or sell using live prices' })
  getTradeQuote(
    @Req() req: AuthRequest,
    @Query() dto: GetTradeQuoteDto,
  ) {
    return this.cryptoService.getTradeQuote(req, dto);
  }

  @Get('trade-rates')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get trade rates for currency' })
  getTradeRates(
    @Req() req: AuthRequest,
    @Query() dto: GetTradeRatesDto,
  ) {
    return this.cryptoService.getTradeRates(req, dto);
  }

  @Post('buy')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard)
  @RequirePlatformFeature('tradingEnabled')
  @ApiOperation({ summary: 'Buy Crypto' })
  buyCrypto(
    @Req() req: AuthRequest,
    @Body() dto: BuyCryptoDto,
  ) {
    return this.cryptoService.buyCrypto(req, dto);
  }

  @Post('sell')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard)
  @RequirePlatformFeature('tradingEnabled')
  @ApiOperation({ summary: 'Sell Crypto' })
  sellCrypto(
    @Req() req: AuthRequest,
    @Body() dto: SellCryptoDto,
  ) {
    return this.cryptoService.sellCrypto(req, dto);
  }
}

