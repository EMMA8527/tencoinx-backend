import {
  Equals,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  KYC_ID_TYPES,
} from '../constants/kyc.constants';

const ID_TYPES = Object.values(KYC_ID_TYPES);

export class StartKycDto {
  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'countryCode must be a 2-letter ISO code' })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  countryCode: string;

  @IsString()
  @IsIn(ID_TYPES)
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  idType: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(32)
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  idNumber?: string;

  @IsBoolean()
  @Equals(true, {
    message: 'you must accept KYC data processing and identity verification',
  })
  dataProcessingConsent: boolean;
}

export class UploadKycDocumentsDto {
  @IsOptional()
  @IsString()
  @MinLength(20)
  frontImage?: string;

  @IsOptional()
  @IsString()
  @MinLength(20)
  backImage?: string;
}

export class SubmitKycLivenessDto {
  @IsOptional()
  @IsString()
  @MinLength(20)
  selfieImage?: string;
}

