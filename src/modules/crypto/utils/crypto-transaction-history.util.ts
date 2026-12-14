import { CryptoTransaction, TransactionType } from '@prisma/client';
import { decimalString } from '../../../utils/decimal.util';

export type CryptoHistoryIcon =
  | 'deposit'
  | 'withdraw'
  | 'send'
  | 'receive'
  | 'buy'
  | 'sell';

export type FormattedCryptoTransactionItem = {
  id: string;
  refId: string;
  reference: string;
  type: string;
  txType: 'incoming' | 'outgoing';
  icon: CryptoHistoryIcon;
  title: string;
  sub: string;
  status: string;
  statusLabel: string;
  amountLocal: string;
  totalAmount: string;
  amount: string;
  fee: string;
  networkFee: string;
  gasFee: string;
  platformFee?: string | null;
  direction: 'credit' | 'debit';
  currency: string;
  symbol: string;
  tokenSymbol: string;
  tokenName: string;
  tokenTicker: string;
  /** The chain as stored: OpenXSwitch's slug ("bsc") for rows written since M-2. Kept for the explorer link and filters. */
  blockchain: string;
  /** M-2 (additive): the chain's display name from OpenXSwitch's list ("BNB Smart Chain"); the stored text when unknown. */
  blockchainName: string;
  network: string;
  protocol?: string | null;
  isNative?: boolean | null;
  decimals?: number | null;
  contractAddress?: string | null;
  fromAddress?: string | null;
  toAddress?: string | null;
  toAddresss?: string | null;
  senderAddress?: string | null;
  receiverAddress?: string | null;
  txHash?: string | null;
  hash?: string | null;
  explorerUrl?: string | null;
  confirmation?: string | null;
  confirmed?: boolean | null;
  confirmedAt?: string | null;
  note?: string | null;
  formattedAmount: string;
  date: string;
  time: string;
  hasReceipt: boolean;
  createdAt: string;
  completedAt?: string | null;
};

export function formatRelativeTime(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const mins = Math.floor(diffMs / 60_000);

  if (mins < 1) return 'Just now';
  if (mins === 1) return '1 min ago';
  if (mins < 60) return `${mins} mins ago`;

  const hours = Math.floor(mins / 60);
  if (hours === 1) return '1 hour ago';
  if (hours < 24) return `${hours} hours ago`;

  const days = Math.floor(hours / 24);
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;

  return date.toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    year:
      date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
  });
}

function truncateAddress(address?: string | null): string {
  if (!address || address.length <= 12) return address || '';
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function getBlockExplorerUrl(
  blockchain?: string | null,
  hash?: string | null,
): string | null {
  if (!hash) return null;
  const chain = String(blockchain || '').toUpperCase();
  if (chain.includes('BSC') || chain.includes('BINANCE')) {
    return `https://bscscan.com/tx/${hash}`;
  }
  if (chain.includes('ETH') || chain.includes('ETHEREUM')) {
    return `https://etherscan.io/tx/${hash}`;
  }
  if (chain.includes('POLYGON') || chain.includes('MATIC')) {
    return `https://polygonscan.com/tx/${hash}`;
  }
  if (chain.includes('TRON') || chain.includes('TRX')) {
    return `https://tronscan.org/#/transaction/${hash}`;
  }
  if (chain.includes('SOL') || chain.includes('SOLANA')) {
    return `https://solscan.io/tx/${hash}`;
  }
  if (chain.includes('BTC') || chain.includes('BITCOIN')) {
    return `https://mempool.space/tx/${hash}`;
  }
  return `https://etherscan.io/tx/${hash}`;
}

function resolveCryptoDirection(type?: TransactionType | null): {
  direction: 'credit' | 'debit';
  txType: 'incoming' | 'outgoing';
} {
  if (!type) return { direction: 'credit', txType: 'incoming' };
  switch (type) {
    case TransactionType.WITHDRAW:
    case TransactionType.SEND:
    case TransactionType.SELL_CRYPTO:
      return { direction: 'debit', txType: 'outgoing' };
    case TransactionType.DEPOSIT:
    case TransactionType.RECEIVE:
    case TransactionType.BUY_CRYPTO:
    default:
      return { direction: 'credit', txType: 'incoming' };
  }
}

function resolveCryptoIcon(type?: TransactionType | null): CryptoHistoryIcon {
  if (!type) return 'deposit';
  switch (type) {
    case TransactionType.WITHDRAW:
      return 'withdraw';
    case TransactionType.SEND:
      return 'send';
    case TransactionType.RECEIVE:
      return 'receive';
    case TransactionType.BUY_CRYPTO:
      return 'buy';
    case TransactionType.SELL_CRYPTO:
      return 'sell';
    case TransactionType.DEPOSIT:
    default:
      return 'deposit';
  }
}

function resolveCryptoTitle(tx: CryptoTransaction): string {
  const symbol = tx.tokenSymbol || 'Crypto';
  switch (tx.type) {
    case TransactionType.DEPOSIT:
      return `Deposit ${symbol}`;
    case TransactionType.RECEIVE:
      return `Received ${symbol}`;
    case TransactionType.WITHDRAW:
      return `Withdrawal ${symbol}`;
    case TransactionType.SEND:
      return `Sent ${symbol}`;
    case TransactionType.BUY_CRYPTO:
      return `Bought ${symbol}`;
    case TransactionType.SELL_CRYPTO:
      return `Sold ${symbol}`;
    default:
      return `${symbol} Transaction`;
  }
}

function resolveCryptoSubtitle(
  tx: CryptoTransaction,
  blockchainName: string,
): string {
  if (tx.note?.trim()) {
    return tx.note.trim();
  }
  if (tx.type === TransactionType.WITHDRAW && tx.toAddress) {
    return `To: ${truncateAddress(tx.toAddress)}`;
  }
  if (tx.type === TransactionType.DEPOSIT && tx.fromAddress) {
    return `From: ${truncateAddress(tx.fromAddress)}`;
  }
  if (tx.blockchain) {
    return `${tx.tokenName || tx.tokenSymbol} · ${blockchainName}`;
  }
  return tx.tokenName || tx.tokenSymbol || 'Crypto Transfer';
}

function resolveCryptoStatus(rawStatus?: string | null): {
  status: string;
  statusLabel: string;
} {
  const normalized = String(rawStatus || '').toLowerCase();
  if (
    normalized === 'completed' ||
    normalized === 'complete' ||
    normalized === 'success' ||
    normalized === 'confirmed'
  ) {
    return { status: 'completed', statusLabel: 'Completed' };
  }
  if (normalized === 'processing' || normalized === 'in_progress') {
    return { status: 'processing', statusLabel: 'Processing' };
  }
  if (
    normalized === 'failed' ||
    normalized === 'failure' ||
    normalized === 'cancelled' ||
    normalized === 'rejected'
  ) {
    return { status: 'failed', statusLabel: 'Failed' };
  }
  return { status: 'pending', statusLabel: 'Pending' };
}

function formatCryptoSignedAmount(
  amountStr: string,
  symbol: string,
  direction: 'credit' | 'debit',
): string {
  const value = parseFloat(amountStr);
  const formatted = Number.isFinite(value)
    ? value.toLocaleString('en-US', {
        maximumFractionDigits: 8,
      })
    : amountStr;
  const prefix = direction === 'credit' ? '+' : '-';
  return `${prefix}${formatted} ${symbol}`;
}

/**
 * `blockchainName`: the chain's display name (CryptoService.chainDisplayNames); defaults to the stored text.
 * `hideOwnAddress` (D-030): the customer's own wallet address, the receiving side of money in and the sending side of money
 * out, is null. The other party's address stays.
 */
export function formatCryptoTransactionHistoryItem(
  tx: CryptoTransaction,
  blockchainName: string = tx.blockchain,
  { hideOwnAddress = false }: { hideOwnAddress?: boolean } = {},
): FormattedCryptoTransactionItem {
  const createdAt =
    tx.createdAt instanceof Date ? tx.createdAt : new Date(tx.createdAt);
  const { direction, txType } = resolveCryptoDirection(tx.type);
  const fromAddress =
    hideOwnAddress && direction === 'debit' ? null : tx.fromAddress;
  const toAddress =
    hideOwnAddress && direction === 'credit' ? null : tx.toAddress;
  const { status, statusLabel } = resolveCryptoStatus(tx.status);
  const amount = decimalString(tx.amount);
  const totalFee = tx.totalFee && decimalString(tx.totalFee);
  const networkFee = tx.networkFee && decimalString(tx.networkFee);
  const symbol = tx.tokenSymbol || 'CRYPTO';
  const explorerUrl = getBlockExplorerUrl(tx.blockchain, tx.hash);

  return {
    id: tx.id,
    refId: tx.reference,
    reference: tx.reference,
    type: tx.type ? tx.type.toLowerCase() : 'deposit',
    txType,
    icon: resolveCryptoIcon(tx.type),
    title: resolveCryptoTitle(tx),
    sub: resolveCryptoSubtitle(tx, blockchainName),
    status,
    statusLabel,
    amountLocal: decimalString(tx.amount.abs()),
    totalAmount: tx.totalAmount ? decimalString(tx.totalAmount) : amount,
    amount,
    fee: totalFee || networkFee || '0',
    networkFee: networkFee || totalFee || '0',
    gasFee: networkFee || totalFee || '0',
    platformFee: tx.platformFee && decimalString(tx.platformFee),
    direction,
    currency: symbol,
    symbol,
    tokenSymbol: symbol,
    tokenName: tx.tokenName,
    tokenTicker: tx.tokenTicker,
    blockchain: tx.blockchain,
    blockchainName,
    network: tx.network || tx.blockchain,
    protocol: tx.protocol || null,
    isNative: tx.isNative ?? null,
    decimals: tx.decimals ?? null,
    contractAddress: tx.contractAddress,
    fromAddress,
    toAddress,
    toAddresss: toAddress,
    senderAddress: fromAddress,
    receiverAddress: toAddress,
    txHash: tx.hash,
    hash: tx.hash,
    explorerUrl,
    confirmation:
      tx.confirmation ||
      (status === 'completed' ? 'Confirmed on-chain' : '0 Confirmations'),
    confirmed: tx.confirmed ?? status === 'completed',
    confirmedAt: tx.confirmedAt ? tx.confirmedAt.toISOString() : null,
    note: tx.note,
    formattedAmount: formatCryptoSignedAmount(amount, symbol, direction),
    date: createdAt.toISOString(),
    time: formatRelativeTime(createdAt),
    hasReceipt: Boolean(tx.hash || tx.reference),
    createdAt: createdAt.toISOString(),
    completedAt: tx.updatedAt ? tx.updatedAt.toISOString() : null,
  };
}
