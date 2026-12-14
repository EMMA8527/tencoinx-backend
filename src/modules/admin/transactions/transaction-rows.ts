import {
  type CryptoTransaction,
  Prisma,
  type TradeProviderId,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import { decimalString } from '../../../utils/decimal.util';
import { getBlockExplorerUrl } from '../../crypto/utils/crypto-transaction-history.util';
import { WALLET_PROVIDER_NAMES } from '../../crypto/lib/wallet-provider-keys';
import type { TransactionKind } from './admin-transactions.dto';

/** Three tables in one shape. Pure: what each stored column means is said here and nowhere else. */

const CUSTOMER = {
  select: { id: true, fullName: true, username: true },
} as const;

export const FIAT_ROW = {
  user: CUSTOMER,
} satisfies Prisma.FiatTransactionInclude;
export const CRYPTO_ROW = {
  user: CUSTOMER,
} satisfies Prisma.CryptoTransactionInclude;
export const TRADE_ROW = {
  user: CUSTOMER,
} satisfies Prisma.CryptoTradeTransactionInclude;

type FiatRow = Prisma.FiatTransactionGetPayload<{ include: typeof FIAT_ROW }>;
type CryptoRow = Prisma.CryptoTransactionGetPayload<{
  include: typeof CRYPTO_ROW;
}>;
type TradeRow = Prisma.CryptoTradeTransactionGetPayload<{
  include: typeof TRADE_ROW;
}>;

export type TransactionRow = {
  id: string;
  kind: TransactionKind;
  type: string;
  status: string;
  detailStatus: string | null;
  reference: string;
  customer: { id: string; fullName: string; username: string | null };
  amount: string;
  currency: string;
  counterAmount: string | null;
  counterCurrency: string | null;
  fee: string | null;
  feeCurrency: string | null;
  provider: string | null;
  needsReview: boolean;
  createdAt: string;
};

const FIAT_DECIMALS = 2;
const fiat = (value: Prisma.Decimal) => decimalString(value, FIAT_DECIMALS);

/** crypto_transactions.status is text (crypto-wallet-lock.ts), not our enum. */
export const CRYPTO_STATUS: ReadonlyMap<TransactionStatus, string> = new Map([
  [TransactionStatus.PENDING, 'pending'],
  [TransactionStatus.COMPLETED, 'success'],
  [TransactionStatus.FAILED, 'failed'],
]);
const FROM_CRYPTO_STATUS = new Map(
  [...CRYPTO_STATUS].map(([ours, theirs]) => [theirs, ours]),
);
const NOT_STORED = 'UNKNOWN';

const PROVIDER_NAMES: ReadonlyMap<string, string> = new Map([
  ['flutterwave', 'Flutterwave'],
  ['openxswitch', 'OpenXSwitch'],
  ['tencoinx', 'TenCoinX'],
]);
/** A stored provider as people write it. */
export const providerName = (stored: string): string =>
  PROVIDER_NAMES.get(stored.toLowerCase()) ?? stored;
const TRADE_PROVIDER_NAMES: Record<TradeProviderId, string> = {
  QUIDAX: 'Quidax',
  YELLOW_CARD: 'Yellow Card',
};

export const cryptoStatus = ({
  status,
}: Pick<CryptoTransaction, 'status'>): string =>
  (status && FROM_CRYPTO_STATUS.get(status.toLowerCase())) ??
  status?.toUpperCase() ??
  NOT_STORED;

/** `amount` is what reaches the recipient, or the customer on a deposit; `fee` is beside it, never inside it. */
export function fiatRow(row: FiatRow): TransactionRow {
  return {
    id: row.id,
    kind: 'FIAT',
    type: row.type,
    status: row.status,
    detailStatus: null,
    reference: row.reference,
    customer: row.user,
    amount: fiat(row.amount),
    currency: row.currency,
    counterAmount: null,
    counterCurrency: null,
    fee: fiat(row.fee),
    feeCurrency: row.currency,
    provider: providerName(row.provider),
    needsReview: row.needsReview,
    createdAt: row.createdAt.toISOString(),
  };
}

export function cryptoRow(row: CryptoRow): TransactionRow {
  return {
    id: row.id,
    kind: 'CRYPTO',
    type: row.type ?? NOT_STORED,
    status: cryptoStatus(row),
    detailStatus: null,
    reference: row.reference,
    customer: row.user,
    amount: decimalString(row.amount),
    currency: row.tokenSymbol,
    counterAmount: null,
    counterCurrency: null,
    fee: row.platformFee && decimalString(row.platformFee),
    feeCurrency: row.platformFee && row.tokenSymbol,
    provider: WALLET_PROVIDER_NAMES[row.provider],
    needsReview: row.needsReview,
    createdAt: row.createdAt.toISOString(),
  };
}

/** `amount` is what the customer gave, `counterAmount` what they get: money for crypto on a buy, the reverse on a sale. */
export function tradeRow(row: TradeRow): TransactionRow {
  const money = { amount: fiat(row.fiatAmount), currency: row.fiatCurrency };
  const coins = {
    amount: decimalString(row.cryptoAmount),
    currency: row.cryptoCurrency,
  };
  const [given, got] =
    row.type === TransactionType.SELL_CRYPTO ? [coins, money] : [money, coins];
  return {
    id: row.id,
    kind: 'TRADE',
    type: row.type,
    status: row.status,
    detailStatus: row.saleState,
    reference: row.reference,
    customer: row.user,
    ...given,
    counterAmount: got.amount,
    counterCurrency: got.currency,
    fee: fiat(row.fee),
    feeCurrency: row.fiatCurrency,
    provider: TRADE_PROVIDER_NAMES[row.provider],
    needsReview: row.needsReview,
    createdAt: row.createdAt.toISOString(),
  };
}

const ETHERSCAN = 'https://etherscan.io/';

/**
 * The transfer on its chain's own explorer. getBlockExplorerUrl answers with Ethereum's for a chain it does not know, where
 * the transfer is not: null then. A hash that is not plain letters and digits is never put in a link.
 */
export function explorerUrl(chain: string, hash: string | null): string | null {
  if (!hash || !/^[A-Za-z0-9]{16,128}$/.test(hash)) return null;
  const url = getBlockExplorerUrl(chain, hash);
  return url?.startsWith(ETHERSCAN) && !/^eth/i.test(chain) ? null : url;
}
