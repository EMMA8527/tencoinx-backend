import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { findProfileFiatConfig } from '../../utils/fiat-config.util';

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

    const fiatConfig = await findProfileFiatConfig(this.prisma, profile);

    return {
      data: {
        code: fiatConfig?.countryCode ?? countryCode,
        name: fiatConfig?.country ?? profile.country ?? countryCode,
        currency: fiatConfig?.currencyCode ?? currencyCode,
        flag: fiatConfig?.flag ?? null,
      },
    };
  }

  /**
   * The countries an identity can be verified in: the active ones in the configuration (the admin's), with the document
   * types set for each. An empty list means none, never a built-in list: that offered countries we do not serve.
   */
  async getCountries() {
    const configs = await this.prisma.fiatCurrencyConfig.findMany({
      where: { isActive: true },
      select: {
        countryCode: true,
        country: true,
        currencyCode: true,
        flag: true,
        kycDocumentTypes: {
          select: {
            type: true,
            label: true,
            description: true,
            requiresIdNumber: true,
            requiresDocumentUpload: true,
            requiresBackImage: true,
            estimatedMinutes: true,
          },
          orderBy: { type: 'asc' },
        },
      },
      orderBy: { country: 'asc' },
    });

    return {
      data: configs.map((config) => ({
        code: config.countryCode,
        name: config.country,
        currency: config.currencyCode,
        flag: config.flag ?? null,
        documentTypes: config.kycDocumentTypes,
      })),
    };
  }
}
