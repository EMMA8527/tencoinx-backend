import { AuthThrottle } from '../../common/throttle/auth-throttle.decorator';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  ApiErrorResponseDto,
  ApiSuccessResponseDto,
  MessageResponseDto,
  PayoutAccountListResponseDto,
  PayoutAccountResponseDto,
} from '../../common/dto/api-response.dto';
import { AuthGuard } from '../../common/guards/auth.guard';
import { UserPhoneVerificationGuard } from '../../common/guards/phone-verification.guard';
import {
  AddMobileMoneyDto,
  AddPayoutAccountDto,
  DeclareAddressDto,
  RequestPhoneNumberOTPDto,
  UpdateNotificationSettingsDto,
  UpdatePushNotificationTokenDto,
  VerifyPhoneNumberOTPDto,
} from './dto/profile.dto';
import { ProfileService } from './profile.service';
import { type AuthRequest } from 'src/common/types/guards.types';

@ApiTags('profile')
@ApiBearerAuth('session-token')
@Controller('profile')
@UseGuards(AuthGuard)
export class ProfileController {
  constructor(private readonly profileService: ProfileService) {}

  @Post('phone-number/otp')
  @AuthThrottle('otpSend', 'session', 'phoneNumber')
  @ApiOperation({ summary: 'Request OTP to phone number' })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  requestPhoneNumberOTP(
    @Req() req: AuthRequest,
    @Body() dto: RequestPhoneNumberOTPDto,
  ) {
    return this.profileService.requestPhoneNumberOTP(req.user.id, dto);
  }

  @Post('phone-number/verify')
  @AuthThrottle('otpVerify', 'session')
  @ApiOperation({ summary: 'Verify Phone number OTP' })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  verifyPhoneNumber(
    @Req() req: AuthRequest,
    @Body() dto: VerifyPhoneNumberOTPDto,
  ) {
    return this.profileService.verifyPhoneNumber(req.user.id, dto);
  }

  /** D-019: a verified identity is required; ProfileService refuses without one (requireVerifiedIdentity, B118). */
  @Post('payment-setup')
  @HttpCode(HttpStatus.OK)
  @UseGuards(UserPhoneVerificationGuard)
  @ApiOperation({
    summary:
      'Create virtual account or mobile money collection account for the user country',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  setupPayment(@Req() req: AuthRequest) {
    return this.profileService.setupPayment(req);
  }

  /** D-019: a verified identity is required; ProfileService refuses without one (requireVerifiedIdentity, B118). */
  @Post('virtual-account')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard)
  @ApiOperation({ summary: 'Create FlutterWave virtual account' })
  @ApiCreatedResponse({ type: ApiSuccessResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  createVirtualAccount(@Req() req: AuthRequest) {
    return this.profileService.createVirtualAccount(req);
  }

  @Post('mobile-money/account')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard)
  @ApiOperation({
    summary:
      'Create a mobile money collection account from the verified profile phone',
  })
  @ApiCreatedResponse({ type: PayoutAccountResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  createMobileMoney(@Req() req: AuthRequest) {
    return this.profileService.createMobileMoney(req);
  }

  @Get('payout-accounts')
  @ApiOperation({ summary: 'List linked payout accounts' })
  @ApiOkResponse({ type: PayoutAccountListResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  getPayoutAccounts(@Req() req: AuthRequest) {
    return this.profileService.getPayoutAccounts(req.user.id);
  }

  @Post('bank-account')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard)
  @ApiOperation({ summary: 'Add a linked bank account' })
  @ApiCreatedResponse({ type: PayoutAccountResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  addBackAccount(@Req() req: AuthRequest, @Body() dto: AddPayoutAccountDto) {
    return this.profileService.addBackAccount(req.user.id, dto);
  }

  @Post('mobile-money')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(UserPhoneVerificationGuard)
  @ApiOperation({ summary: 'Add a linked mobile money account' })
  @ApiCreatedResponse({ type: PayoutAccountResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  addMobileMoney(@Req() req: AuthRequest, @Body() dto: AddMobileMoneyDto) {
    return this.profileService.addMobileMoney(req.user.id, dto);
  }

  @Delete('payout-accounts/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a linked payout account' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  deletePayoutAccount(
    @Req() req: AuthRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.profileService.deletePayoutAccount(req.user.id, id);
  }

  // PUT is the original route; POST (below) is the same action. One route decorator per handler: Nest keeps only the last.
  @Put('push-notification-token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Register the push token of the device this session runs on',
    description:
      'tokenType FCM (the default) or APNS, an iPhone token exchanged for an FCM one here; apnsSandbox: true for a development build. 503, with nothing saved, when the exchange is not possible: send it again at the next launch.',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  upsertPushNotificationToken(
    @Req() req: AuthRequest,
    @Body() dto: UpdatePushNotificationTokenDto,
  ) {
    return this.profileService.upsertPushNotificationToken(
      req.user.id,
      req.session,
      dto,
    );
  }

  @Post('push-notification-token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Register the push token of the device this session runs on',
    description:
      'tokenType FCM (the default) or APNS, an iPhone token exchanged for an FCM one here; apnsSandbox: true for a development build. 503, with nothing saved, when the exchange is not possible: send it again at the next launch.',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  registerPushNotificationToken(
    @Req() req: AuthRequest,
    @Body() dto: UpdatePushNotificationTokenDto,
  ) {
    return this.upsertPushNotificationToken(req, dto);
  }

  @Put('address')
  @HttpCode(HttpStatus.OK)
  @AuthThrottle('profileEdit', 'session')
  @ApiOperation({
    summary: 'Save the address the customer lives at (YC4)',
    description:
      'Body { address, city, state }, all required (422 with the reason). Declared by the customer, not verified, and needed for no feature. Returns { message, data: { address, city, state, addressDeclaredAt } }. Sending the saved address again changes nothing.',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  declareAddress(@Req() req: AuthRequest, @Body() dto: DeclareAddressDto) {
    return this.profileService.declareAddress(req.user.id, dto);
  }

  @Put('notification')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update notification preferences' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  updateNotificationSettings(
    @Req() req: AuthRequest,
    @Body() dto: UpdateNotificationSettingsDto,
  ) {
    return this.profileService.updateNotificationSettings(req.user.id, dto);
  }

  @Get('notifications/types')
  @ApiOperation({ summary: 'List available notification event types' })
  getNotificationTypes() {
    return this.profileService.getNotificationTypes();
  }

  @Get('notifications')
  @ApiOperation({ summary: 'List user notifications' })
  listNotifications(@Req() req: AuthRequest) {
    return this.profileService.listNotifications(req.user.id);
  }
}
