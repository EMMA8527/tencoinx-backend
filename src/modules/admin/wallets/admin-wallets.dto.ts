import { Transform } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { AdminPageDto, emptyIsNone } from '../shared/list.dto';

export const WALLET_TYPES = ['FIAT', 'CRYPTO'] as const;
export type WalletType = (typeof WALLET_TYPES)[number];

const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() || undefined : value;
const lower = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toLowerCase() || undefined : value;

export class AdminWalletsQueryDto extends AdminPageDto {
  /** One list is one kind: money and coins are never compared. Money unless asked. */
  @IsIn(WALLET_TYPES)
  @Transform(({ value }: { value: unknown }) => value || 'FIAT')
  type: WalletType = 'FIAT';

  @IsOptional()
  @Matches(/^[A-Z0-9]{2,12}$/)
  @Transform(upper)
  currency?: string;

  /** Coins only: the chain, as stored ("tron"). */
  @IsOptional()
  @Matches(/^[a-z0-9_-]{2,40}$/)
  @Transform(lower)
  network?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(emptyIsNone)
  search?: string;
}
