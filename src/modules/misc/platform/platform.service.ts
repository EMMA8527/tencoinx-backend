import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';

/** Countries, currencies and KYC tiers are imported and edited from the admin dashboard. */
@Injectable()
export class PlatformService {

    constructor(private readonly prisma: PrismaService) { }

    async getAllFiatCurrencies() {
        const fiatCurrencies = await this.prisma.fiatCurrencyConfig.findMany({
            where: {
                isActive: true
            },
            orderBy: { country: 'asc' },
        });

        return {
            data: fiatCurrencies
        }
    }

    async getKycTierRules(countryId: string) {

        const kycRules = await this.prisma.kycTierRule.findMany({
            where: {
                fiatCurrencyConfigId: countryId
            },
            orderBy: { level: 'asc' },
        });

        return {
            data: kycRules.map((rule) => ({
                ...rule,
                dailyLimitLocal: rule.dailyLimitLocal?.toNumber() ?? null,
                monthlyLimitLocal: rule.monthlyLimitLocal?.toNumber() ?? null,
            }))
        }
    }

}
