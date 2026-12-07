import { Controller, Get, HttpCode, HttpStatus, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags, ApiQuery } from '@nestjs/swagger';
import { MarketService } from './market.service';

@Controller('market')
@ApiTags('market')
export class MarketController {
  constructor(private readonly marketService: MarketService) {}

  @Get('tickers')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get cryptocurrency market tickers from CoinMarketCap with pagination' })
  @ApiQuery({ name: 'start', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'symbol', required: false, type: String })
  @ApiQuery({ name: 'baseCurrency', required: false, type: String, example: 'USD' })
  getTickers(
    @Query('start') start?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('symbol') symbol?: string,
    @Query('baseCurrency') baseCurrency?: string,
  ) {
    return this.marketService.getTickers({
      start: start ? Number(start) : 1,
      limit: limit ? Number(limit) : 20,
      search,
      symbol,
      baseCurrency,
    });
  }

  @Get('tickers/:symbol')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get market ticker and coin details' })
  @ApiQuery({ name: 'baseCurrency', required: false, type: String, example: 'USD' })
  getTickerDetails(
    @Param('symbol') symbol: string,
    @Query('baseCurrency') baseCurrency?: string,
  ) {
    return this.marketService.getTickerDetails(symbol, baseCurrency);
  }

  @Get('prices')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get fiat crypto prices from OpenXSwitch' })
  @ApiQuery({ name: 'baseCurrency', required: false, type: String, example: 'USD' })
  @ApiQuery({ name: 'coins', required: false, type: String, example: 'BTC,ETH,USDT' })
  getPrices(
    @Query('baseCurrency') baseCurrency?: string,
    @Query('coins') coins?: string,
  ) {
    return this.marketService.getFiatPrices(baseCurrency, coins);
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get all market tickers with pagination' })
  getDefaultTickers(
    @Query('start') start?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('symbol') symbol?: string,
    @Query('baseCurrency') baseCurrency?: string,
  ) {
    return this.marketService.getTickers({
      start: start ? Number(start) : 1,
      limit: limit ? Number(limit) : 20,
      search,
      symbol,
      baseCurrency,
    });
  }
}
