import { IsOptional, IsString } from "class-validator";


export class GetWalletsDto {

    @IsString()
    chain: string;

}

export class GetAssetsDto {

    @IsString()
    @IsOptional()
    token?: string;

    @IsString()
    @IsOptional()
    chain?: string;

}

export class GetTokensDto {

    @IsString()
    @IsOptional()
    chain?: string;

}

