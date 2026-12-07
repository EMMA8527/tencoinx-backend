import { Injectable } from '@nestjs/common';
import { FlutterWaveService } from '../../../services/flutterwave/flutterwave.service';
import { ResolveBankAccountDto } from '../dto/bank.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { FLUTTERWAVE_MOBILE_MONEY_BANK_CODES } from 'src/services/flutterwave/flutterwave.constants';

@Injectable()
export class BankService {
  constructor(
    private readonly flutterWave: FlutterWaveService,
    private readonly prisma: PrismaService
  ) { }

  async getMobileMoneyNetworks(userId: string) {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { countryCode: true },
    });

    const currencyCode = profile?.countryCode as string;
    const networks = await this.flutterWave.listMobileMoneyNetworks(currencyCode)

    if (!networks) {

      const mobileMoneyNetworks = FLUTTERWAVE_MOBILE_MONEY_BANK_CODES[currencyCode];

      const result = Object.entries(mobileMoneyNetworks || {}).map(([code, name]) => ({
        network: code,
        name,
      }));

      return {
        data: result
      }
    }

    const result = networks?.map((network) => ({
      network: network.network,
      name: network.name,
    }));

    return {
      data: result
    }
  }

  async listBanks(userId: string) {

    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { countryCode: true },
    });

    const country = profile?.countryCode ?? 'NG';
    const banks = await this.flutterWave.listBanks(country);

    return {
      data: banks,
    };
  }

  async resolveBankAccount(dto: ResolveBankAccountDto) {

    const resolved = await this.flutterWave.resolveAccount(
      dto.accountNumber.trim(),
      dto.bankCode.trim(),
    );

    return {
      data: resolved,
    };
  }
}
