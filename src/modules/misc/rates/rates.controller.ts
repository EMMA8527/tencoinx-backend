import { Controller, Get, HttpCode, HttpStatus, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ExchangeRateService } from 'src/services/exchange-rate/exchange-rate.service';

@Controller('rates')
@ApiTags('rates')
export class RatesController {
  constructor(private readonly exchangeRateService: ExchangeRateService) { }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'All synced USD → local currency rates' })
  async listRates() {
    return { data: await this.exchangeRateService.listRates() };
  }

  @Get(':currency')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'USD → local currency rate; usdToLocal is the rate used across the app' })
  async getRate(@Param('currency') currency: string) {
    return { data: await this.exchangeRateService.getRate(currency) };
  }
}
