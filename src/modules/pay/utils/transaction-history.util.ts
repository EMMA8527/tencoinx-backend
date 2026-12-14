import type { FiatTransaction } from '@prisma/client';
import { PayTxStatus, PayTxType } from '../constants/pay.enums';
import { fiatString } from '../../../utils/decimal.util';

export type HistoryIcon = 'deposit' | 'withdraw' | 'send' | 'receive';

export type TransactionHistoryItem = {
  id: string;
  type: string;
  reference: string;
  icon: HistoryIcon;
  title: string;
  sub: string;
  status: string;
  statusLabel: string;
  amountLocal: string;
  totalAmount: string;
  formattedAmount: string;
  fee: string;
  /**
   * B318: of a withdrawal that was refunded and that the bank then paid, what was taken back from the wallet. "0.00" on every
   * other row.
   */
  recoveredAmount: string;
  direction: 'credit' | 'debit';
  currency: string;
  symbol: string;
  date: string;
  time: string;
  hasReceipt: boolean;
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

  return date.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    year:
      date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
  });
}

function formatHandle(label?: string | null): string | null {
  if (!label?.trim()) return null;
  const trimmed = label.trim();
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function isRequestPayment(tx: FiatTransaction): boolean {
  const text = `${tx.description ?? ''}`.toLowerCase();
  return text.includes('request');
}

function resolveTitle(tx: FiatTransaction): string {
  const handle = formatHandle(tx.counterpartyLabel);

  switch (tx.type) {
    case PayTxType.DEPOSIT:
      return 'Deposit';
    case PayTxType.WITHDRAW:
      return 'Withdrawal';
    case PayTxType.SEND:
      return handle ? `Sent to ${handle}` : 'Transfer Sent';
    case PayTxType.RECEIVE:
      if (isRequestPayment(tx)) {
        return handle ? `Request from ${handle}` : 'Payment Received';
      }
      return handle ? `Received from ${handle}` : 'Payment Received';
    default:
      return 'Transaction';
  }
}

function resolveSubtitle(tx: FiatTransaction): string {
  switch (tx.method) {
    case 'BANK_TRANSFER':
      return tx.type === PayTxType.WITHDRAW
        ? 'Via Bank Transfer'
        : 'Via Bank Transfer';
    case 'MOBILE_MONEY':
      return tx.type === PayTxType.WITHDRAW ? 'To MoMo' : 'Via Mobile Money';
    case 'TCX_USER':
      if (tx.type === PayTxType.RECEIVE && isRequestPayment(tx)) {
        return 'Payment Received';
      }
      return 'Fiat Transfer';
    default:
      return tx.description?.trim() || 'Wallet';
  }
}

function resolveIcon(tx: FiatTransaction): HistoryIcon {
  switch (tx.type) {
    case PayTxType.DEPOSIT:
      return 'deposit';
    case PayTxType.WITHDRAW:
      return 'withdraw';
    case PayTxType.SEND:
      return 'send';
    case PayTxType.RECEIVE:
      return 'receive';
    default:
      return 'deposit';
  }
}

function resolveDirection(
  tx: Pick<FiatTransaction, 'type'>,
): 'credit' | 'debit' {
  return tx.type === PayTxType.DEPOSIT || tx.type === PayTxType.RECEIVE
    ? 'credit'
    : 'debit';
}

function resolveStatusLabel(status: string): string {
  switch (status) {
    case PayTxStatus.COMPLETED:
      return 'Completed';
    case PayTxStatus.PROCESSING:
      return 'Processing';
    case PayTxStatus.PENDING:
      return 'Pending';
    case PayTxStatus.FAILED:
      return 'Failed';
    case PayTxStatus.CANCELLED:
      return 'Cancelled';
    default:
      return status;
  }
}

function formatSignedAmount(
  amount: string,
  symbol: string,
  direction: 'credit' | 'debit',
): string {
  const value = parseFloat(amount);
  const formatted = Number.isFinite(value)
    ? value.toLocaleString('en-NG', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })
    : amount;
  const prefix = direction === 'credit' ? '+' : '-';
  return `${prefix}${symbol}${formatted}`;
}

/**
 * What the row moves in the customer's wallet when it goes through: credits add `amount` (a deposit's fee was taken before it
 * arrived), debits take `totalAmount` (amount plus our fee). Equal to totalAmount for every row but a deposit with a fee (L4).
 * A failed row moved nothing in the end, but for what was taken back (`recoveredAmount`).
 */
export function walletEffect(
  tx: Pick<FiatTransaction, 'type' | 'amount' | 'totalAmount'>,
) {
  return resolveDirection(tx) === 'credit' ? tx.amount : tx.totalAmount;
}

export function formatTransactionHistoryItem(
  tx: FiatTransaction,
  symbol: string,
): TransactionHistoryItem {
  const createdAt =
    tx.createdAt instanceof Date ? tx.createdAt : new Date(tx.createdAt);
  const direction = resolveDirection(tx);
  const totalAmount = fiatString(tx.totalAmount);

  return {
    id: tx.id,
    type: tx.type,
    reference: tx.reference,
    icon: resolveIcon(tx),
    title: resolveTitle(tx),
    sub: resolveSubtitle(tx),
    status: tx.status,
    statusLabel: resolveStatusLabel(tx.status),
    amountLocal: fiatString(tx.amount),
    totalAmount,
    fee: fiatString(tx.fee),
    recoveredAmount: fiatString(tx.recoveredAmount),
    formattedAmount: formatSignedAmount(
      fiatString(walletEffect(tx)),
      symbol,
      direction,
    ),
    direction,
    currency: tx.currency,
    symbol,
    date: createdAt.toISOString(),
    time: formatRelativeTime(createdAt),
    hasReceipt: tx.status === PayTxStatus.COMPLETED,
  };
}
