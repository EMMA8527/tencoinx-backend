import { AuthThrottle } from '../../common/throttle/auth-throttle.decorator';
import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  ApiErrorResponseDto,
  AuthResultResponseDto,
  MessageResponseDto,
  SigninOtpResponseDto,
  SignupResponseDto,
} from '../../common/dto/api-response.dto';
import { AuthenticationService } from './authentication.service';
import {
  ForgotPasswordDto,
  PinSigninDto,
  ResetPasswordDto,
  SigninDto,
  SignupDto,
  VerifySigninDto,
} from './dto/auth.dto';
import { type AuthRequest } from 'src/common/types/guards.types';
import { clientContextFromRequest } from 'src/utils/request-context.util';

@ApiTags('auth')
@Controller('auth')
export class AuthenticationController {
  constructor(private readonly authService: AuthenticationService) {}

  @Post('signup')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register a new account' })
  @ApiCreatedResponse({
    description: 'Account created',
    type: SignupResponseDto,
  })
  @ApiConflictResponse({
    description: 'Email, username, or phone already registered',
    type: ApiErrorResponseDto,
  })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  signup(@Body() dto: SignupDto, @Req() req: AuthRequest) {
    return this.authService.signup(dto, clientContextFromRequest(req));
  }

  @Post('signin')
  @AuthThrottle('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with email and password',
    description:
      'Validates credentials and sends a one-time verification code. Use the returned `userId` with `/auth/signin/verify`.',
  })
  @ApiOkResponse({
    description:
      'OTP sent (response is the same whether or not the email exists)',
    type: SigninOtpResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Invalid credentials or inactive account',
    type: ApiErrorResponseDto,
  })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  signin(@Body() dto: SigninDto, @Req() req: AuthRequest) {
    return this.authService.signin(dto, clientContextFromRequest(req));
  }

  @Post('signin/verify')
  @AuthThrottle('otpVerify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify sign-in OTP',
    description: 'Completes sign-in and returns a session token.',
  })
  @ApiOkResponse({
    description: 'Signed in successfully',
    type: AuthResultResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'Invalid or expired verification code',
    type: ApiErrorResponseDto,
  })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  verifySignin(@Body() dto: VerifySigninDto, @Req() req: AuthRequest) {
    return this.authService.verifySignin(dto, clientContextFromRequest(req));
  }

  @Post('signin/pin')
  @AuthThrottle('pin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with transaction PIN',
    description:
      'Alternative sign-in using a 4-digit PIN. Returns a session token on success.',
  })
  @ApiOkResponse({
    description: 'Signed in successfully',
    type: AuthResultResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Invalid PIN or credentials',
    type: ApiErrorResponseDto,
  })
  signinWithPin(@Body() dto: PinSigninDto, @Req() req: AuthRequest) {
    return this.authService.signinWithPin(dto, clientContextFromRequest(req));
  }

  @Post('forgot-password')
  @AuthThrottle('otpSend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'AuthRequest password reset code',
    description:
      'Sends a reset code if an active account exists. Response is always the same to avoid email enumeration.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: AuthRequest) {
    return this.authService.forgotPassword(dto, clientContextFromRequest(req));
  }

  @Post('reset-password')
  @AuthThrottle('otpVerify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reset password with OTP',
    description:
      'Revokes all active sessions after a successful password reset.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({
    description: 'Invalid or expired verification code',
    type: ApiErrorResponseDto,
  })
  resetPassword(@Body() dto: ResetPasswordDto, @Req() req: AuthRequest) {
    return this.authService.resetPassword(dto, clientContextFromRequest(req));
  }
}
