import { AuthThrottle } from '../../common/throttle/auth-throttle.decorator';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  ApiErrorResponseDto,
  MessageResponseDto,
  UserMeResponseDto,
} from '../../common/dto/api-response.dto';
import { AllowExpiredSession, AuthGuard } from '../../common/guards/auth.guard';
import { AllowSupportSession } from '../../common/guards/support-session.decorator';
import {
  ChangePasswordDto,
  ChangePinDto,
  ChangeUsernameDto,
  DeleteAccountDto,
  LogoutDeviceDto,
  UpdateFullNameDto,
} from './dto/user.dto';
import { UserService } from './user.service';
import { ForgotPinDto, ResetPinDto } from '../authentication/dto/auth.dto';
import { type AuthRequest } from 'src/common/types/guards.types';

@ApiTags('user')
@ApiBearerAuth('session-token')
@Controller('user')
@UseGuards(AuthGuard)
export class UserController {
  constructor(private readonly userService: UserService) {}

  @Get('me')
  @ApiOperation({ summary: 'Get authenticated user profile' })
  @ApiOkResponse({ type: UserMeResponseDto })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid session token',
    type: ApiErrorResponseDto,
  })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  getMe(@Req() req: AuthRequest) {
    return this.userService.getMe(req.user.id);
  }

  @Patch('me/name')
  @HttpCode(HttpStatus.OK)
  @AuthThrottle('profileEdit', 'session')
  @ApiOperation({
    summary: 'Correct the full name before identity verification (D-019)',
    description:
      'Body { fullName }, the sign-up rule (422 with the reason). 409 once the identity is verified, or while a verification is in progress or under review. Returns { message, user } (the sign-up user shape). Idempotent.',
  })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  updateFullName(@Req() req: AuthRequest, @Body() dto: UpdateFullNameDto) {
    return this.userService.updateFullName(req.user.id, dto);
  }

  @Patch('me/username')
  @HttpCode(HttpStatus.OK)
  @AuthThrottle('profileEdit', 'session')
  @ApiOperation({
    summary: 'Change the username, once (D-019)',
    description:
      'Body { username }: 3 to 20 letters, digits or underscores, stored lower case, no reserved word (422). 409 "username already taken", or after the one change. Returns { message, user }. Asking for the current username succeeds without using the change.',
  })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  changeUsername(@Req() req: AuthRequest, @Body() dto: ChangeUsernameDto) {
    return this.userService.changeUsername(req.user.id, dto);
  }

  @Get('overview')
  @ApiOperation({
    summary:
      'Home overview — fiat wallet, crypto holdings, total balance and USD rate',
  })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  getOverview(@Req() req: AuthRequest) {
    return this.userService.getOverview(req);
  }

  @Post('logout')
  @AllowExpiredSession()
  @AllowSupportSession()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign out and revoke current session',
    description:
      'Also ends pushes to this device. Works with a session that has run out of time (not one already signed out: 401).',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  logout(@Req() req: AuthRequest) {
    return this.userService.logout(req);
  }

  @Post('change-password')
  @AuthThrottle('login', 'session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Change password',
    description:
      'Revokes all other active sessions after a successful password change.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiUnauthorizedResponse({
    description: 'Current password is incorrect',
    type: ApiErrorResponseDto,
  })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  changePassword(@Body() dto: ChangePasswordDto, @Req() req: AuthRequest) {
    return this.userService.changePassword(req, dto);
  }

  @Post('pin/change')
  @AuthThrottle('pin', 'session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Change transaction PIN' })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({
    description: 'No PIN set or new PIN matches current PIN',
    type: ApiErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Current PIN is incorrect',
    type: ApiErrorResponseDto,
  })
  changePin(@Body() dto: ChangePinDto, @Req() req: AuthRequest) {
    return this.userService.changePin(req, dto);
  }

  @Post('forgot-pin')
  @AuthThrottle('otpSend', 'session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Request PIN reset code',
    description:
      'Sends a reset code if an active account exists. Response is always the same to avoid email enumeration.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  // The body is still validated (shipped apps send their email), but the code always goes to the session's own email.
  forgotPin(@Body() _dto: ForgotPinDto, @Req() req: AuthRequest) {
    return this.userService.forgotPin(req);
  }

  @Post('reset-pin')
  @AuthThrottle('otpVerify', 'session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset transaction PIN with OTP' })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({
    description: 'Invalid or expired verification code',
    type: ApiErrorResponseDto,
  })
  resetPin(@Body() dto: ResetPinDto, @Req() req: AuthRequest) {
    return this.userService.resetPin(req, dto);
  }

  @Post('delete-account')
  @AuthThrottle('login', 'session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete my account',
    description:
      'Soft-deletes the account after password verification and explicit confirmation.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({
    description: 'Confirmation required or no password set',
    type: ApiErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Current password is incorrect',
    type: ApiErrorResponseDto,
  })
  deleteAccount(@Body() dto: DeleteAccountDto, @Req() req: AuthRequest) {
    return this.userService.deleteAccount(req, dto);
  }

  //TODO
  /**
   *
   *
   * Create two endpoints
   * 1. logout a device (should require deviceId of the device to be logged out) - you can handle the rest here
   * 2. logout from all devices (should not require any extra parameter) - you can handle the rest here
   */

  @Post('device/logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign out a specific device and revoke its sessions',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  logoutDevice(@Body() dto: LogoutDeviceDto, @Req() req: AuthRequest) {
    return this.userService.logoutDevice(req, dto.deviceId);
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign out from all devices and revoke every active session',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  logoutAllDevices(@Req() req: AuthRequest) {
    return this.userService.logoutAllDevices(req);
  }

  /**
   * TODO; when a user login to a new device that device would not be allowed to withdraw for the first 12 hours
   */
}
