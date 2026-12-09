import { IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

export class GetWithdrawAssetsDto {

    @IsString()
    @IsNotEmpty()
    @MaxLength(128)
    idempotencyKey: string;

    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    token: string;

    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    chain: string;

    @IsString()
    @IsNotEmpty()
    @MaxLength(256)
    address: string;

    @IsString()
    @IsNotEmpty()
    amount: string;

    @IsString()
    @IsOptional()
    @MaxLength(500)
    note?: string;

    @IsString()
    @IsNotEmpty()
    pin: string;

}


export class EstimateWithdrawFeeDto {

    @IsString()
    @IsNotEmpty()
    token: string;

    @IsString()
    @IsNotEmpty()
    chain: string;

    @IsString()
    @IsNotEmpty()
    address: string;

    @IsString()
    @IsNotEmpty()
    amount: string;

}
