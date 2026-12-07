import { IsNotEmpty, IsOptional, IsString } from "class-validator";

export class GetWithdrawAssetsDto {

    @IsString()
    @IsNotEmpty()
    idempotencyKey: string;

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

    @IsString()
    @IsOptional()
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
