import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';

export type TradeAction = 'buy' | 'sell';

/** Read-only: tradeable assets are managed from the admin dashboard. */
@Injectable()
export class TradeableAssetService {
  constructor(private readonly prisma: PrismaService) { }

  async getTradeAssets(action: TradeAction) {
    const assets = await this.prisma.tradeableAsset.findMany({
      where: action === 'buy' ? { buyEnabled: true } : { sellEnabled: true },
      orderBy: [{ sortOrder: 'asc' }, { symbol: 'asc' }],
    });

    const data = assets
      .map((asset) => ({
        symbol: asset.symbol,
        name: asset.name,
        decimals: asset.decimals,
        logoUrl: asset.logoUrl,
        blockchains: asset.blockchains
          .filter((chain) => chain.isActive)
          .map((chain) => ({
            blockchain: chain.blockchain,
            displayName: chain.displayName,
          })),
      }))
      .filter((asset) => asset.blockchains.length > 0);

    return { data };
  }

  async assertTradeable(symbol: string, blockchain: string, action: TradeAction) {
    const asset = await this.prisma.tradeableAsset.findFirst({
      where: { symbol: { equals: symbol, mode: 'insensitive' } },
    });

    const enabled = action === 'buy' ? asset?.buyEnabled : asset?.sellEnabled;
    const chain = asset?.blockchains.find(
      (c) => c.isActive && c.blockchain.toLowerCase() === blockchain.toLowerCase(),
    );

    if (!asset || !enabled || !chain) {
      throw new BadRequestException(
        `${symbol.toUpperCase()} on ${blockchain} is not available to ${action}.`,
      );
    }

    return { asset, chain };
  }
}
