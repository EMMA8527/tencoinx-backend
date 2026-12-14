import { BadRequestException, Injectable } from '@nestjs/common';
import {
  type ChainDirectory,
  resolveTradeChain,
} from 'src/modules/crypto/wallets/chain-index';
import { PrismaService } from 'src/prisma/prisma.service';
import { equalsIgnoreCase } from 'src/utils/query.util';

export type TradeAction = 'buy' | 'sell';

/** Read-only: tradeable assets are managed from the admin dashboard. */
@Injectable()
export class TradeableAssetService {
  constructor(private readonly prisma: PrismaService) {}

  async getTradeAssets(action: TradeAction) {
    const assets = await this.prisma.tradeableAsset.findMany({
      where: action === 'buy' ? { buyEnabled: true } : { sellEnabled: true },
      orderBy: [{ sortOrder: 'asc' }, { symbol: 'asc' }],
      include: {
        blockchains: {
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    const data = assets
      .map((asset) => ({
        symbol: asset.symbol,
        name: asset.name,
        decimals: asset.decimals,
        logoUrl: asset.logoUrl,
        blockchains: asset.blockchains.map((chain) => ({
          blockchain: chain.blockchain,
          displayName: chain.displayName,
        })),
      }))
      .filter((asset) => asset.blockchains.length > 0);

    return { data };
  }

  /** An asset with its active networks, by symbol, whatever its switches. */
  findAsset(symbol: string) {
    return this.prisma.tradeableAsset.findFirst({
      where: { symbol: equalsIgnoreCase(symbol) },
      include: {
        blockchains: {
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });
  }

  /**
   * The asset and the network of it that `blockchain` names, for a quote or a buy; 400 when there is none. The network is
   * matched by the chain rules a sale uses (resolveTradeChain), never by text, so an asset that can be bought on a network
   * can be sold on it too. `chains` is read only for an asset that is on.
   */
  async assertTradeable(
    symbol: string,
    blockchain: string,
    action: TradeAction,
    chains: Pick<ChainDirectory, 'snapshot'>,
  ) {
    const unavailable = () =>
      new BadRequestException(
        `${symbol.toUpperCase()} on ${blockchain} is not available to ${action}.`,
      );
    const asset = await this.findAsset(symbol);
    const enabled = action === 'buy' ? asset?.buyEnabled : asset?.sellEnabled;
    if (!asset || !enabled) throw unavailable();

    const found = resolveTradeChain(
      await chains.snapshot(),
      asset.blockchains.map((configured) => configured.blockchain),
      blockchain,
    );
    if (found.kind === 'ambiguous') {
      throw new BadRequestException(
        `Network "${blockchain}" matches more than one network. Send the network's slug instead.`,
      );
    }
    const chain =
      found.kind === 'found' &&
      asset.blockchains.find((c) => c.blockchain === found.configured);
    if (!chain) throw unavailable();
    return { asset, chain };
  }
}
