import { Prisma } from '@prisma/client';
import { parseDecimal } from '../../utils/decimal.util';
import {
  classifyOpenXSwitchStatus,
  type OpenXSwitchStatus,
} from '../crypto/lib/openxswitch-status';

/**
 * An OpenXSwitch transaction from its API (GET /v2/transactions and /list), with every field the webhook (B36) and the
 * reconciler act on checked. API amounts are { formatted, raw }; webhooks use { value, rawValue }.
 */
export type ApiTransaction = {
  id: string;
  refId: string | null;
  idempotencyKey: string | null;
  /** Classified (openxswitch-status.ts). `unknown` is kept, not dropped, so the caller can flag the row (B41). */
  status: OpenXSwitchStatus;
  /** As OpenXSwitch sent it, for logs and the review reason. */
  rawStatus: string | null;
  outgoing: boolean;
  walletId: string | null;
  tokenName: string | null;
  tokenSymbol: string;
  tokenAddress: string | null;
  isNative: boolean;
  decimals: number;
  blockchain: string | null;
  amount: Prisma.Decimal;
  totalAmount: Prisma.Decimal | null;
  totalFee: Prisma.Decimal | null;
  txHash: string | null;
  confirmation: string | null;
  confirmedAt: Date | null;
  raw: Record<string, unknown>;
};

/** One balance line from GET /v2/wallets/balances. */
export type ApiTokenBalance = {
  symbol: string;
  blockchain: string;
  balance: Prisma.Decimal;
  updatedAt: Date;
};

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function text(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function date(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** { formatted } in whole tokens; null when missing, not a number, or negative. */
function apiAmount(value: unknown): Prisma.Decimal | null {
  const parsed = parseDecimal(asRecord(value)?.formatted);
  return parsed && !parsed.isNegative() ? parsed : null;
}

/**
 * Null when anything we act on is missing or malformed: the caller then leaves the transaction alone. An unrecognised
 * status is not malformed: it comes back as `unknown` (B41).
 */
export function parseApiTransaction(value: unknown): ApiTransaction | null {
  const tx = asRecord(value);
  if (!tx) return null;

  const id = text(tx.id);
  const rawStatus = text(tx.status);
  const txType = text(tx.txType)?.toLowerCase();
  const tokenSymbol = text(tx.tokenSymbol);
  const amount = apiAmount(tx.amount);
  const decimals = Number(tx.decimals);
  if (
    !id ||
    (txType !== 'incoming' && txType !== 'outgoing') ||
    !tokenSymbol ||
    !amount
  ) {
    return null;
  }

  return {
    id,
    refId: text(tx.refId),
    idempotencyKey: text(tx.idempotencyKey),
    status: classifyOpenXSwitchStatus(rawStatus),
    rawStatus,
    outgoing: txType === 'outgoing',
    walletId: text(tx.walletId),
    tokenName: text(tx.tokenName),
    tokenSymbol,
    tokenAddress: text(tx.tokenAddress),
    isNative: tx.isNative === true,
    decimals: Number.isInteger(decimals) && decimals >= 0 ? decimals : 0,
    blockchain: text(tx.blockchain),
    amount,
    totalAmount: apiAmount(tx.totalAmount),
    totalFee: apiAmount(tx.totalFee),
    txHash: text(tx.txHash),
    confirmation: text(tx.confirmation),
    confirmedAt: date(tx.confirmedAt),
    raw: tx,
  };
}

/** Balance lines with a readable token, amount and time; others are dropped. */
export function parseApiTokenBalances(value: unknown): ApiTokenBalance[] {
  if (!Array.isArray(value)) return [];
  const balances: ApiTokenBalance[] = [];
  for (const item of value) {
    const line = asRecord(item);
    const token = asRecord(line?.token);
    const symbol = text(token?.symbol);
    const blockchain = text(token?.blockchain);
    const balance = apiAmount(line?.amount);
    const updatedAt = date(line?.updatedAt);
    if (symbol && blockchain && balance && updatedAt) {
      balances.push({ symbol, blockchain, balance, updatedAt });
    }
  }
  return balances;
}
