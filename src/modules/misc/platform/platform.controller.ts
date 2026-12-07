import { Controller, Get, HttpCode, Param } from '@nestjs/common';
import { PlatformService } from './platform.service';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import { KycTierResponseDto } from '../entity/platform.entity';
import { MessageResponseDto } from 'src/common/dto/api-response.dto';
import { ApiArrayOkResponse } from 'src/common/decorators/ApiArrayOkResponse';
import { PlatformSettingsService } from 'src/services/platform-settings/platform-settings.service';

@Controller('platform')
export class PlatformController {
  constructor(
    private readonly platformService: PlatformService,
    private readonly platformSettingsService: PlatformSettingsService,
  ) { }

  @Get('settings')
  @HttpCode(200)
  @ApiOperation({ summary: 'Platform status flags (withdrawals, deposits, sends, trading, cards, maintenance)' })
  async settings() {
    return { data: await this.platformSettingsService.getStatus() };
  }

  @Get('fiat-currencies')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get all fiat currencies' })
  @ApiOkResponse({ type: MessageResponseDto })
  fiatCurrencies() {
    return this.platformService.getAllFiatCurrencies();
  }

  @Get('kyc-tier-rules/:countryId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get KYC tier rules by country' })
  @ApiArrayOkResponse(KycTierResponseDto)
  getKycTierRules(@Param('countryId') countryId: string) {
    return this.platformService.getKycTierRules(countryId);
  }

}


