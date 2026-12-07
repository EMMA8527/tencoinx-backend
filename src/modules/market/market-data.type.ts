export interface MarketDataItem {
  id: number;
  cmcId: number;
  rank: number;
  cmc_rank: number;
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  name: string;
  logo: string;
  price: number;
  change24h: number;
  percent_change_24h: number;
  percent_change_1h: number;
  percent_change_7d: number;
  volume24h: number;
  marketCap: number;
  circulatingSupply: number | null;
  totalSupply: number | null;
  maxSupply: number | null;
  formattedPrice: string;
  status: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isMarketDataItem(value: unknown): value is MarketDataItem {
  if (!isRecord(value)) return false;

  return (
    isFiniteNumber(value.id) &&
    isFiniteNumber(value.cmcId) &&
    isFiniteNumber(value.rank) &&
    isFiniteNumber(value.cmc_rank) &&
    typeof value.symbol === 'string' &&
    typeof value.baseCoin === 'string' &&
    typeof value.quoteCoin === 'string' &&
    typeof value.name === 'string' &&
    typeof value.logo === 'string' &&
    isFiniteNumber(value.price) &&
    isFiniteNumber(value.change24h) &&
    isFiniteNumber(value.percent_change_24h) &&
    isFiniteNumber(value.percent_change_1h) &&
    isFiniteNumber(value.percent_change_7d) &&
    isFiniteNumber(value.volume24h) &&
    isFiniteNumber(value.marketCap) &&
    (value.circulatingSupply === null ||
      isFiniteNumber(value.circulatingSupply)) &&
    (value.totalSupply === null || isFiniteNumber(value.totalSupply)) &&
    (value.maxSupply === null || isFiniteNumber(value.maxSupply)) &&
    typeof value.formattedPrice === 'string' &&
    typeof value.status === 'string'
  );
}

export function isMarketData(value: unknown): value is MarketDataItem[] {
  return Array.isArray(value) && value.every(isMarketDataItem);
}
