import { AccountStatus, User, UserDevice, UserProfile, UserType } from '@prisma/client';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import { PROFILE_FEATURES } from 'src/services/platform-settings/platform-settings.service';
import { verifiedDisplayName } from 'src/utils/name-match.util';

@Exclude()
export class UserProfileEntity {

  @Expose()
  @ApiProperty({ example: true })
  phoneVerified: boolean

  @Expose()
  @ApiProperty({ example: 0 })
  kycLevel: number;

  @Expose()
  @ApiProperty({ example: 'PENDING', enum: ['PENDING', 'VERIFIED', 'FAILED'] })
  kycStatus: string;

  @Expose()
  @ApiProperty({ example: 0 })
  vipLevel: number;

  @Expose()
  @ApiPropertyOptional({ example: 'NG', nullable: true })
  countryCode: string | null;

  @Expose()
  @ApiPropertyOptional({ example: 'NGN', nullable: true })
  currencyCode: string | null;

  @Expose()
  @ApiPropertyOptional({ example: 'Lagos', nullable: true })
  state: string | null;

  @Expose()
  @ApiPropertyOptional({ nullable: true })
  city: string | null;

  @Expose()
  @ApiPropertyOptional({
    nullable: true,
    description: 'The street address the customer saved, or null',
  })
  address: string | null;

  @Expose()
  @ApiPropertyOptional({
    nullable: true,
    description: 'When the customer saved their address, or null',
  })
  addressDeclaredAt: Date | null;

  @Expose()
  @ApiPropertyOptional({ example: 'Nigeria', nullable: true })
  country: string | null;

  @Expose()
  @ApiPropertyOptional({ nullable: true })
  avatar: string | null;

  @Expose()
  @ApiPropertyOptional({ example: 'NGN', nullable: true })
  defaultCurrency: string | null;

  @Expose()
  @ApiProperty({ example: null })
  idVerificationMsg: string | null;

  @Expose()
  @ApiProperty({ example: false })
  idVerificationIsProcessing: boolean;

  @Expose()
  @ApiProperty({ example: false })
  identityVerified: boolean;

  @Expose()
  @ApiProperty({ example: new Date().toISOString(), nullable: true })
  identityVerifiedAt: string | null;

  @Expose()
  @ApiProperty({ example: false })
  profileUpdated: boolean;

  @Expose()
  @ApiProperty({ example: true })
  pushNotificationEnable: boolean;

  @Expose()
  @ApiProperty({ example: true })
  emailNotificationEnable: boolean;

  @Expose()
  @ApiProperty({ example: true })
  transactionNotificationEnable: boolean;

  @Expose()
  @ApiProperty({ example: true })
  loginNotificationEnable: boolean;

  @Expose()
  @ApiProperty({})
  reviewMessage?: string;

  @Expose()
  @ApiProperty({ example: true })
  fiatWithdrawalsEnabled: boolean;

  @Expose()
  @ApiProperty({ example: true })
  cryptoWithdrawalsEnabled: boolean;

  @Expose()
  @ApiProperty({ example: true })
  fiatDepositsEnabled: boolean;

  @Expose()
  @ApiProperty({ example: true })
  fiatSendEnabled: boolean;

  @Expose()
  @ApiProperty({ example: true })
  cryptoDepositsEnabled: boolean;

  @Expose()
  @ApiProperty({ example: true })
  tradingEnabled: boolean;

  static from(profile: UserProfile | null): UserProfileEntity | null {
    if (!profile) {
      return null;
    }

    const entity = Object.assign(new UserProfileEntity(), profile);
    for (const feature of PROFILE_FEATURES) {
      entity[feature] = profile[feature] !== false;
    }
    return entity;
  }
}

@Exclude()
export class UserDeviceEntity {

  constructor(partial: Partial<UserDevice | UserDevice[]>) {
    Object.assign(this, partial);
  }

  @Expose()
  @ApiProperty({ example: true })
  id: string;

  @Expose()
  @ApiProperty({ example: true })
  deviceId: string;

  @Expose()
  @ApiProperty({ example: true })
  deviceName: string;

  @Expose()
  @ApiProperty({ example: true })
  platform: "ios" | "android";

  @Expose()
  @ApiProperty({ example: true })
  lastSeenAt: string;

  @Expose()
  @ApiProperty({ example: true })
  isCurrent: boolean;

}


/** The user columns UserAuthEntity shows. */
type UserAuthFields = Pick<
  User,
  | 'id'
  | 'uid'
  | 'email'
  | 'phone'
  | 'fullName'
  | 'firstName'
  | 'lastName'
  | 'otherName'
  | 'username'
  | 'userType'
  | 'createdAt'
>;

/** Public user fields — no passwordHash, pinHash, or other secrets. */
@Exclude()
export class UserAuthEntity {
  @Expose()
  @ApiProperty({ example: '507f1f77bcf86cd799439011' })
  id: string;

  @Expose()
  @ApiProperty({ example: 'TCX-8F3K2Q' })
  uid: string;

  @Expose()
  @ApiProperty({ example: 'user@example.com' })
  email: string;

  @Expose()
  @ApiPropertyOptional({ example: '+2348012345678', nullable: true })
  phone: string | null;

  @Expose()
  @ApiProperty({
    example: 'Jane Mary Doe',
    description:
      'D-013: the name the customer gave at sign-up, as the app shows it (trimmed, single-spaced). Not a verified identity.',
  })
  fullName: string;

  @Expose()
  @ApiProperty({
    example: 'Jane',
    description:
      'Legacy: the first word of fullName, or the firstName a legacy app sent. Display only.',
  })
  firstName: string;

  @Expose()
  @ApiProperty({
    example: 'Mary Doe',
    description:
      'Legacy: the remaining words of fullName, or the lastName a legacy app sent. Display only.',
  })
  lastName: string;

  @Expose()
  @ApiPropertyOptional({ example: 'Mary', nullable: true })
  otherName: string | null;

  @Expose()
  @ApiPropertyOptional({ example: 'janedoe', nullable: true })
  username: string | null;

  @Expose()
  @ApiProperty({ enum: UserType, example: UserType.PERSONAL })
  userType: UserType;

  @Expose()
  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  createdAt: Date | null;

  static from(data: UserAuthFields): UserAuthEntity {
    const entity = new UserAuthEntity();
    entity.id = data.id;
    entity.uid = data.uid;
    entity.email = data.email;
    entity.phone = data.phone;
    entity.fullName = data.fullName;
    entity.firstName = data.firstName;
    entity.lastName = data.lastName;
    entity.otherName = data.otherName;
    entity.username = data.username;
    entity.userType = data.userType;
    entity.createdAt = data.createdAt;
    return entity;
  }
}

@Exclude()
export class UserSettingsEntity {
  @Expose()
  @ApiPropertyOptional({ example: '699bc0c8ff53144d759c474e', nullable: true })
  dojah_widget_id: string | null;
}

/** Authenticated profile view (GET /user/me). */
@Exclude()
export class UserEntity extends UserAuthEntity {
  @Expose()
  @ApiPropertyOptional({
    type: String,
    example: 'Jane Mary Doe',
    nullable: true,
    description:
      'B28.1 F5 (additive): the verified (KYC) name, first, middle and last, single-spaced; null before identity verification. fullName stays the name the customer typed.',
  })
  verifiedName: string | null;

  @Expose()
  @ApiProperty({
    example: true,
    description:
      'D-019 (additive): whether PATCH /user/me/name is allowed now: no verified identity, and no verification in progress or under review, except (B28.2) a review held only for the name, or an attempt with no result for 30 minutes, which the edit clears.',
  })
  nameEditable: boolean;

  @Expose()
  @ApiProperty({
    example: true,
    description:
      'D-019 (additive): whether the one username change (PATCH /user/me/username) is still unused.',
  })
  usernameChangeAvailable: boolean;

  @Expose()
  @ApiProperty({ enum: AccountStatus, example: AccountStatus.ACTIVE })
  accountStatus: AccountStatus;

  @Expose()
  @ApiProperty({ example: false })
  fingerprint: boolean;

  @Expose()
  @ApiProperty({ example: false })
  twoFactorAuth: boolean;

  @Expose()
  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  lastActiveAt: Date | null;

  @Expose()
  @Type(() => UserProfileEntity)
  @ApiPropertyOptional({ type: UserProfileEntity, nullable: true })
  profile: UserProfileEntity | null;

  @Expose()
  @ApiPropertyOptional({ type: UserDeviceEntity, nullable: true })
  devices: UserDeviceEntity[] | null;

  @Expose()
  @Type(() => UserSettingsEntity)
  @ApiPropertyOptional({ type: UserSettingsEntity, nullable: true })
  settings?: UserSettingsEntity | null;

  /** `nameEditable`: decideNameEdit's answer (UserService.getMe), the rule PATCH /user/me/name enforces. */
  static fromMe(
    data: User & { profile: UserProfile; devices: UserDevice[] },
    settings: UserSettingsEntity | null,
    nameEditable: boolean,
  ): UserEntity {
    const entity = Object.assign(new UserEntity(), UserAuthEntity.from(data));
    entity.accountStatus = data.accountStatus as AccountStatus;
    entity.fingerprint = data.fingerprint as boolean;
    entity.twoFactorAuth = data.twoFactorAuth as boolean;
    entity.lastActiveAt = data.lastActiveAt as Date | null;
    entity.verifiedName = verifiedDisplayName(data.profile);
    entity.nameEditable = nameEditable;
    entity.usernameChangeAvailable = data.usernameChangedAt === null;
    entity.profile = UserProfileEntity.from(data?.profile);
    entity.devices = data?.devices?.map(device => new UserDeviceEntity(device));
    entity.settings = settings ?? null;
    return entity;
  }
}

@Exclude()
export class AuthResultEntity {
  @Expose()
  @ApiProperty({
    example: 'sess_abc123...',
    description: 'Bearer token for authenticated requests',
  })
  accessToken: string;

  @Expose()
  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt: Date;

  @Expose()
  @Type(() => UserAuthEntity)
  @ApiProperty({ type: UserAuthEntity })
  user: UserAuthEntity;

  constructor(accessToken: string, expiresAt: Date, user: UserAuthEntity) {
    this.accessToken = accessToken;
    this.expiresAt = expiresAt;
    this.user = user;
  }

  static create(
    accessToken: string,
    expiresAt: Date,
    user: User,
  ): AuthResultEntity {
    return new AuthResultEntity(
      accessToken,
      expiresAt,
      UserAuthEntity.from(user),
    );
  }
}

export type AuthResult = AuthResultEntity;
