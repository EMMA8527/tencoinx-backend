import {
  Controller,
  Get,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiSuccessResponseDto } from '../../common/dto/api-response.dto';
import { AuthGuard } from '../../common/guards/auth.guard';
import { KycService } from './kyc.service';
import { type AuthRequest } from 'src/common/types/guards.types';

@ApiTags('kyc')
@Controller('kyc')
@UseGuards(AuthGuard)
export class KycController {
  constructor(private readonly kycService: KycService) { }

  @Get('country')
  @ApiBearerAuth('session-token')
  @ApiOperation({ summary: 'Get supported KYC country' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  getUserCountry(@Req() req: AuthRequest) {
    return this.kycService.getUserCountry(req.user.id);
  }

  @Get('countries')
  @ApiBearerAuth('session-token')
  @ApiOperation({ summary: 'List supported KYC countries' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  getCountries() {
    return this.kycService.getCountries();
  }
}
