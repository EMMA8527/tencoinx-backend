import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { parseDecimal } from '../../../../utils/decimal.util';
import type {
  TokenBalance,
  UnreadableItem,
  WalletTransaction,
} from '../wallet-provider';
import { classifyOpenXSwitchStatus } from './openxswitch-status';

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
 * An OpenXSwitch transaction from its API (GET /v2/transactions and /list), with every field we act on checked. API amounts
 * are { formatted, raw }; webhooks use { value, rawValue }.
 * Null when anything we act on is missing or malformed: the caller then leaves the transaction alone. An unrecognised
 * status is not malformed: it comes back as `unknown` (B41).
 */
export function parseApiTransaction(value: unknown): WalletTransaction | null {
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
    idempotencyKey: text(tx.idempotencyKey),
    status: classifyOpenXSwitchStatus(rawStatus),
    rawStatus,
    outgoing: txType === 'outgoing',
    walletId: text(tx.walletId),
    chain: text(tx.blockchain),
    tokenName: text(tx.tokenName),
    tokenSymbol,
    tokenTicker: text(tx.tokenTicker),
    tokenAddress: text(tx.tokenAddress),
    isNative: tx.isNative === true,
    decimals: Number.isInteger(decimals) && decimals >= 0 ? decimals : 0,
    protocol: text(tx.protocol),
    environment: text(tx.environment),
    network: text(tx.network),
    amount,
    totalAmount: apiAmount(tx.totalAmount),
    totalFee: apiAmount(tx.totalFee),
    fromAddress: text(tx.fromAddress),
    toAddress: text(tx.toAddress),
    note: text(tx.note),
    txHash: text(tx.txHash),
    confirmation: text(tx.confirmation),
    createdAt: createdAtOf(tx),
    confirmedAt: date(tx.confirmedAt),
    raw: tx,
  };
}

/** Balance lines with a readable token, amount and time; others are dropped. */
export function parseApiTokenBalances(value: unknown): TokenBalance[] {
  if (!Array.isArray(value)) return [];
  const balances: TokenBalance[] = [];
  for (const item of value) {
    const line = asRecord(item);
    const token = asRecord(line?.token);
    const symbol = text(token?.symbol);
    const chain = text(token?.blockchain);
    const balance = apiAmount(line?.amount);
    const updatedAt = date(line?.updatedAt);
    if (symbol && chain && balance && updatedAt) {
      balances.push({ symbol, chain, balance, updatedAt });
    }
  }
  return balances;
}

/** When OpenXSwitch made a transaction; null when it does not say. */
export const createdAtOf = (value: unknown): Date | null =>
  date(asRecord(value)?.createdAt);

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/** A listed item parseApiTransaction could not read. */
export const unreadableItem = (value: unknown): UnreadableItem => ({
  id: text(asRecord(value)?.id),
  fingerprint: sha256(JSON.stringify(value) ?? 'undefined'),
});

/** Which transactions a page holds, in order. Two pages with the same one are the same page. */
export const pageFingerprint = (items: readonly unknown[]): string =>
  sha256(
    JSON.stringify(items.map((item) => text(asRecord(item)?.id) ?? item)),
  ).slice(0, 16);

/** Whether a page is in the order newest first, and shows it: every item dated, none after a newer one, two dates at least. */
export function isNewestFirst(items: readonly unknown[]): boolean {
  const times = items.map((item) => createdAtOf(item)?.getTime() ?? NaN);
  return (
    times.every((time, i) => (i === 0 ? time > 0 : time <= times[i - 1])) &&
    times[0] > times[times.length - 1]
  );
}
