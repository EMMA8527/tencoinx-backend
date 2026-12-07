export type TradeAction = 'buy' | 'sell';

/**
 * Customer-facing rate with the platform fee built in, so the fee never has to be shown separately.
 * Buying costs more per unit (`rate × (1 + p)`); selling pays out less per unit (`rate × (1 − p)`).
 */
export function applyPlatformFeeToRate(rate: number, feePercent: number, action: TradeAction): number {
    const p = (Number(feePercent) || 0) / 100;
    return action === 'buy' ? rate * (1 + p) : rate * (1 - p);
}
