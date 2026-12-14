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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AuthThrottle } from '../../common/throttle/auth-throttle.decorator';
import { UserRateLimit } from '../../common/throttle/user-rate-limit.guard';
import {
  FindRecipientDto,
  InitiateWithdrawDto,
  SendMoneyDto,
  TransactionHistoryQueryDto,
} from './dto/pay.dto';
import { PayService } from './pay.service';
import { type AuthRequest } from 'src/common/types/guards.types';
import { UserPinGuard } from 'src/common/guards/pin.guard';
import { WithdrawalHoldGuard } from 'src/common/guards/withdrawal-hold.guard';
import { UserPhoneVerificationGuard } from 'src/common/guards/phone-verification.guard';
import { RequirePlatformFeature } from 'src/common/guards/platform-feature.guard';
import { WithdrawalRateLimit } from 'src/common/interceptor/withdrawal-rate-limit.interceptor';

@ApiTags('pay')
@ApiBearerAuth('session-token')
@Controller('pay')
@UseGuards(AuthGuard)
export class PayController {
  constructor(private readonly payService: PayService) {}

  @Get('deposit')
  @RequirePlatformFeature('fiatDepositsEnabled')
  @ApiOperation({
    summary: 'Deposit instructions — virtual account and mobile money details',
  })
  getDepositDetails(@Req() req: AuthRequest) {
    return this.payService.getDepositDetails(req);
  }

  @Post('withdraw')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard, WithdrawalHoldGuard)
  @RequirePlatformFeature('fiatWithdrawalsEnabled')
  @WithdrawalRateLimit('fiat')
  @ApiOperation({ summary: 'Initiate a withdrawal to a saved payout account' })
  initiateWithdraw(@Req() req: AuthRequest, @Body() dto: InitiateWithdrawDto) {
    return this.payService.initiateWithdraw(req, dto);
  }

  @Post('send/find-recipient')
  @HttpCode(HttpStatus.OK)
  // B28.2 N3: 30 lookups per 15 minutes per session (429 after), so the directory cannot be walked; B196 (B28.3): and 60
  // an hour per user, however many sessions the account opens (counted after AuthGuard).
  @AuthThrottle('recipientLookup', 'session')
  @UserRateLimit('recipientLookup')
  @ApiOperation({
    summary: 'Find a TENCOINX member to send money to',
    description:
      'Rate limited: 30 per 15 minutes per session and 60 per hour per user (429). By phone, only a verified number finds its owner. verifiedName is masked ("Tunde A*** O***"). displayName is the typed name to show.',
  })
  findRecipient(@Req() req: AuthRequest, @Body() dto: FindRecipientDto) {
    return this.payService.findRecipient(req.user.id, dto);
  }

  @Post('send')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard, UserPinGuard, WithdrawalHoldGuard)
  @RequirePlatformFeature('fiatSendEnabled')
  @ApiOperation({ summary: 'Send money to a TENCOINX member' })
  sendMoney(@Req() req: AuthRequest, @Body() dto: SendMoneyDto) {
    return this.payService.sendMoney(req, dto);
  }

  @Get('beneficiaries')
  @ApiOperation({ summary: 'List saved send beneficiaries' })
  getBeneficiaries(@Req() req: AuthRequest) {
    return this.payService.getBeneficiaries(req.user.id);
  }

  @Get('transactions')
  @ApiOperation({ summary: 'Transaction history with formatted list items' })
  getTransactions(
    @Req() req: AuthRequest,
    @Query() query: TransactionHistoryQueryDto,
  ) {
    return this.payService.getTransactions(req, query);
  }

  @Get('transactions/:reference')
  @ApiOperation({ summary: 'Single transaction receipt by reference' })
  getTransactionByReference(
    @Req() req: AuthRequest,
    @Param('reference') reference: string,
  ) {
    return this.payService.getTransactionByReference(req, reference);
  }
}
