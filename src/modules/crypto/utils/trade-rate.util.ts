/**
 * The display buy rate with the platform buy fee built in, so the fee never has to be shown separately: buying costs more
 * per unit (`rate × (1 + p)`). There is no sell counterpart: D-014 (B111) removed the sell fee, because Quidax pays the
 * customer's bank directly and there is nothing to take it from, so the display sell rate is the market rate as is.
 */
export function applyBuyFeeToRate(rate: number, feePercent: number): number {
  const p = (Number(feePercent) || 0) / 100;
  return rate * (1 + p);
}
