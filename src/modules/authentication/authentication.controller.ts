import { AuthThrottle } from '../../common/throttle/auth-throttle.decorator';
import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import {
  ApiErrorResponseDto,
  AuthResultResponseDto,
  MessageResponseDto,
  SigninOtpResponseDto,
  SignupResponseDto,
  SupportSessionResponseDto,
  UnlockResponseDto,
} from '../../common/dto/api-response.dto';
import { AuthenticationService } from './authentication.service';
import {
  ForgotPasswordDto,
  PinSigninDto,
  ResetPasswordDto,
  SigninDto,
  SignupDto,
  UnlockDto,
  VerifySigninDto,
} from './dto/auth.dto';
import { type AuthRequest } from 'src/common/types/guards.types';
import {
  bearerToken,
  clientContextFromRequest,
} from 'src/utils/request-context.util';
import { AuthGuard } from '../../common/guards/auth.guard';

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
    description:
      'Invalid credentials or inactive account. `code: ACCOUNT_RESTRICTED`: the same request with `supportOnly: true` opens support',
    type: ApiErrorResponseDto,
  })
  @ApiConflictResponse({
    description:
      '`code: ACCOUNT_OPEN`: `supportOnly` for an account that is not restricted. Sign in as usual',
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
    description:
      'Completes sign-in and returns a session token. With `supportOnly: true`, one that opens support requests and sign-out alone.',
  })
  @ApiExtraModels(AuthResultResponseDto, SupportSessionResponseDto)
  @ApiOkResponse({
    description: 'Signed in successfully',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(AuthResultResponseDto) },
        { $ref: getSchemaPath(SupportSessionResponseDto) },
      ],
    },
  })
  @ApiConflictResponse({
    description: '`code: ACCOUNT_OPEN`, as in the first step',
    type: ApiErrorResponseDto,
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
      'Alternative sign-in using a 4-digit PIN. Returns a session token on success. Send the session token the app still holds as `Authorization: Bearer` and that session ends with the sign-in.',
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
    return this.authService.signinWithPin(
      dto,
      clientContextFromRequest(req),
      bearerToken(req.headers.authorization),
    );
  }

  // No AuthThrottle: those budgets count every request, and a correct unlock must never be refused for being frequent.
  // Wrong PINs are what is limited, in PinAttemptService; the per-IP default throttle still applies.
  @Post('unlock')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Unlock the app with the PIN, on the current session',
    description:
      'Opens no new session. Wrong PINs count towards both the money PIN lockout and the PIN sign-in lockout; a 403 means PIN sign-in is locked and the customer signs in with password and email code.',
  })
  @ApiOkResponse({ type: UnlockResponseDto })
  @ApiBadRequestResponse({
    description: 'No PIN is set',
    type: ApiErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description:
      '`Incorrect transaction PIN`, or `Unauthorized` when the session has ended',
    type: ApiErrorResponseDto,
  })
  @ApiForbiddenResponse({
    description: 'PIN sign-in is locked',
    type: ApiErrorResponseDto,
  })
  @ApiTooManyRequestsResponse({
    description: 'Too many incorrect PINs, or too many checks at once',
    type: ApiErrorResponseDto,
  })
  unlock(@Body() dto: UnlockDto, @Req() req: AuthRequest) {
    return this.authService.unlock(req, dto.pin);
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
