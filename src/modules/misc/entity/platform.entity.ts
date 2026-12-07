
import { ApiProperty } from '@nestjs/swagger';

export class KycTierResponseDto {
    @ApiProperty({
        example: '6a326f2bb638e16d635c1dd4',
    })
    id: string;

    @ApiProperty({
        example: 1,
        description: 'KYC tier level',
    })
    level: number;

    @ApiProperty({
        example: 'Basic Verification',
    })
    title: string;

    @ApiProperty({
        example: 50000,
        description: 'Daily transaction limit in local currency',
    })
    dailyLimitLocal: number;

    @ApiProperty({
        example: 200000,
        description: 'Monthly transaction limit in local currency',
    })
    monthlyLimitLocal: number;

    @ApiProperty({
        type: [String],
        example: ['Phone verification'],
    })
    requirements: string[];

    @ApiProperty({
        type: [String],
        example: [],
    })
    documentTypes: string[];

    @ApiProperty({
        example: '2026-06-17T09:55:54.900Z',
    })
    createdAt: Date;

    @ApiProperty({
        example: '2026-06-17T09:55:54.900Z',
    })
    updatedAt: Date;

    @ApiProperty({
        example: 'ng_ngn',
        description: 'Associated fiat currency configuration ID',
    })
    fiatCurrencyConfigId: string;
}
