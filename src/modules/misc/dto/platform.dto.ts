
import { IsString, IsNotEmpty, IsEnum } from 'class-validator';

export class GetKycTierRulesDto {
    @IsString()
    @IsNotEmpty()
    countryId: string;
}
