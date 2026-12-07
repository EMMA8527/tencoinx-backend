import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class CryptoTransactionHistoryQueryDto {
  @ApiPropertyOptional({ example: 50, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ example: 0, default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({
    description: 'Transaction type: DEPOSIT, WITHDRAW, SEND, RECEIVE, BUY_CRYPTO, SELL_CRYPTO',
    example: 'WITHDRAW',
  })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional({
    description: 'Status filter: pending, processing, completed, failed, all',
    example: 'completed',
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({
    description: 'Period filter: week, month, year, all',
    example: 'month',
  })
  @IsOptional()
  @IsString()
  period?: string;

  @ApiPropertyOptional({
    description: 'Search by reference, txHash, addresses, token symbol, etc.',
    example: '0x123',
  })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({
    description: 'Blockchain filter, e.g. BSC, ETHEREUM, POLYGON, TRON',
    example: 'BSC',
  })
  @IsOptional()
  @IsString()
  blockchain?: string;

  @ApiPropertyOptional({
    description: 'Token symbol filter, e.g. USDT, BTC, ETH',
    example: 'USDT',
  })
  @IsOptional()
  @IsString()
  tokenSymbol?: string;
}
