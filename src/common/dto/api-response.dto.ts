import { ApiProperty } from '@nestjs/swagger';
import {
  UserAuthEntity,
  UserEntity,
} from '../../modules/user/entity/user.entity';

export class ApiSuccessResponseDto {
  @ApiProperty({ example: true })
  success: boolean;
}

export class MessageResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({ example: 'Operation successful' })
  message: string;
}

export class SignupResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({
    example: 'Your account has been created successfully. Sign in to continue.',
  })
  message: string;

  @ApiProperty({ type: UserAuthEntity })
  user: UserAuthEntity;
}

export class SigninOtpResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({
    example:
      'If an account with this email exists, you will receive an OTP  code.',
  })
  message: string;

  @ApiProperty({
    example: '507f1f77bcf86cd799439011',
    description: 'User ID — required for OTP verification or PIN sign-in',
  })
  userId: string;
}

export class AuthResultResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({
    example: 'sess_abc123...',
    description: 'Bearer token for authenticated requests',
  })
  accessToken: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt: Date;

  @ApiProperty({ type: UserAuthEntity })
  user: UserAuthEntity;
}

/** D-039: what `supportOnly: true` answers instead. */
export class SupportSessionResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({ description: 'Opens the support requests and sign-out only' })
  accessToken: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: '24 hours after the sign-in. Never extended',
  })
  expiresAt: Date;

  @ApiProperty({ enum: ['SUPPORT'] })
  scope: 'SUPPORT';

  @ApiProperty({ example: 'Jane' })
  firstName: string;
}

class UnlockedSessionDto {
  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt: Date;
}

export class UnlockResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({ type: UnlockedSessionDto })
  data: UnlockedSessionDto;
}

export class UserMeResponseDto extends UserEntity {
  @ApiProperty({ example: true })
  success: boolean;
}

export class PayoutAccountDto {
  @ApiProperty({ example: '507f1f77bcf86cd799439011' })
  id: string;

  @ApiProperty({ example: 'Access Bank' })
  bankName: string;

  @ApiProperty({ example: 'John Doe' })
  accountName: string;

  @ApiProperty({ example: '0123456789' })
  accountNumber: string;

  @ApiProperty({ example: 'NGN' })
  currency: string;

  @ApiProperty({
    example: 'BANK_TRANSFER',
    enum: ['BANK_TRANSFER', 'MOBILE_MONEY'],
  })
  paymentMethod: string;

  @ApiProperty({ example: '507f1f77bcf86cd799439012' })
  paymentMethodId: string;

  @ApiProperty({ example: true })
  isDefault: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;
}

export class PayoutAccountListResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({ type: [PayoutAccountDto] })
  data: PayoutAccountDto[];
}

export class PayoutAccountResponseDto extends ApiSuccessResponseDto {
  @ApiProperty({ type: PayoutAccountDto })
  data: PayoutAccountDto;
}

export class ApiErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode: number;

  @ApiProperty({
    oneOf: [
      { type: 'string', example: 'Invalid credentials.' },
      {
        type: 'array',
        items: { type: 'string' },
        example: ['email must be an email'],
      },
    ],
  })
  message: string | string[];

  @ApiProperty({ example: 'Bad Request' })
  error: string;
}
