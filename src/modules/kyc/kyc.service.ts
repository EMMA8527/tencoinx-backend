import {
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KYC_COUNTRIES } from './constants/kyc.constants';

@Injectable()
export class KycService {
  constructor(private readonly prisma: PrismaService) {}

  async getUserCountry(userId: string) {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundException('User profile not found');
    }

    const currencyCode = profile.currencyCode ?? 'NGN';
    const countryCode = profile.countryCode ?? 'NG';

    const fiatConfig = await this.prisma.fiatCurrencyConfig.findFirst({
      where: {
        OR: [{ currencyCode }, { countryCode }],
        isActive: true,
      },
    });

    return {
      data: {
        code: fiatConfig?.countryCode ?? countryCode,
        name: fiatConfig?.country ?? 'Nigeria',
        currency: fiatConfig?.currencyCode ?? currencyCode,
        flag: fiatConfig?.flag ?? null,
      },
    };
  }

  async getCountries() {
    const configs = await this.prisma.fiatCurrencyConfig.findMany({
      where: { isActive: true },
      select: {
        countryCode: true,
        country: true,
        currencyCode: true,
        flag: true,
      },
      orderBy: { country: 'asc' },
    });

    if (!configs.length) {
      return { data: KYC_COUNTRIES };
    }

    return {
      data: configs.map((config) => ({
        code: config.countryCode,
        name: config.country,
        currency: config.currencyCode,
        flag: config.flag ?? null,
      })),
    };
  }
}
