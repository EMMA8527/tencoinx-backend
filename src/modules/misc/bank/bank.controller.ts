import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiSuccessResponseDto, MessageResponseDto } from '../../../common/dto/api-response.dto';
import { ResolveBankAccountDto } from '../dto/bank.dto';
import { BankService } from './bank.service';
import { AuthGuard } from 'src/common/guards/auth.guard';
import { type AuthRequest } from 'src/common/types/guards.types';

@ApiTags('bank')
@Controller('bank')
@ApiBearerAuth('session-token')
@UseGuards(AuthGuard)
export class BankController {
  constructor(private readonly bankService: BankService) { }

  @Post('mobile-money-networks')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get all mobile money networks' })
  @ApiOkResponse({ type: MessageResponseDto })
  getMobileMoneyNetworks(@Req() req: AuthRequest) {
    return this.bankService.getMobileMoneyNetworks(req.user?.id);
  }

  @Post('list')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List supported banks' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  listBanks(@Req() req: AuthRequest) {
    return this.bankService.listBanks(req.user?.id);
  }

  @Post('resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resolve bank account details' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  resolveBankAccount(@Body() dto: ResolveBankAccountDto) {
    return this.bankService.resolveBankAccount(dto);
  }
}
