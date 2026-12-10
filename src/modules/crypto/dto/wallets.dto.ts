import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { CHAIN_NAME } from '../lib/chains';

export const CHAIN_MESSAGE =
  'chain must be a supported chain name or slug, such as "Tron" or "ethereum"';

export class GetWalletsDto {
  @IsString()
  @Matches(CHAIN_NAME, { message: CHAIN_MESSAGE })
  chain: string;
}

/** Optional filters for GET /crypto/assets (query string), as the app's API client sends them. */
export class GetAssetsDto {
  @IsString()
  @IsOptional()
  @MaxLength(32)
  token?: string;

  @IsString()
  @IsOptional()
  @Matches(CHAIN_NAME, { message: CHAIN_MESSAGE })
  chain?: string;
}

export class GetTokensDto {
  @IsString()
  @IsOptional()
  @Matches(CHAIN_NAME, { message: CHAIN_MESSAGE })
  chain?: string;
}
