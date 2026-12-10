import type { Prisma, UnmatchedDepositReason } from '@prisma/client';
import { parseDecimal } from '../../utils/decimal.util';

export type DepositAmounts =
  | {
      ok: true;
      /** What the payer sent (Flutterwave `amount`). */
      charged: Prisma.Decimal;
      /** What reached us and is credited (Flutterwave `amount_settled`, B28). */
      credited: Prisma.Decimal;
      /** charged − credited: Flutterwave's fee, recorded for display. Never negative. */
      fee: Prisma.Decimal;
    }
  | {
      ok: false;
      reason: Extract<
        UnmatchedDepositReason,
        'AMOUNT_PRECISION' | 'SETTLED_AMOUNT_MISSING' | 'SETTLED_AMOUNT_INVALID'
      >;
    };

/**
 * What a verified charge credits (B28, D-007): `amount_settled`, what we actually receive, so the ledger never credits more
 * than arrived. Nothing is guessed or rounded (B42): a charged amount with more than 2 decimals, a missing settled amount,
 * or one that is not positive, has more than 2 decimals, or exceeds the charged amount, is refused with the reason, and
 * the caller parks the deposit for a person (B37). O(1).
 */
export function depositAmounts(
  amount: unknown,
  amountSettled: unknown,
): DepositAmounts {
  const charged = providerAmount(amount);
  if (!charged || !charged.isPositive() || charged.isZero()) {
    // verifyTransaction already refuses a non-positive amount; kept so this function is total.
    return { ok: false, reason: 'SETTLED_AMOUNT_INVALID' };
  }
  if (charged.decimalPlaces() > 2) {
    return { ok: false, reason: 'AMOUNT_PRECISION' };
  }

  if (amountSettled === undefined || amountSettled === null) {
    return { ok: false, reason: 'SETTLED_AMOUNT_MISSING' };
  }
  const credited = providerAmount(amountSettled);
  if (
    !credited ||
    !credited.isPositive() ||
    credited.isZero() ||
    credited.decimalPlaces() > 2 ||
    credited.greaterThan(charged)
  ) {
    return { ok: false, reason: 'SETTLED_AMOUNT_INVALID' };
  }

  return { ok: true, charged, credited, fee: charged.minus(credited) };
}

const PLAIN_DECIMAL = /^\d{1,30}(?:\.\d{1,30})?$/;

/** A JSON number, or a plain decimal string; never hex, binary, exponent or signed text, which Decimal would accept. */
function providerAmount(value: unknown): Prisma.Decimal | null {
  if (typeof value === 'string' && !PLAIN_DECIMAL.test(value.trim())) {
    return null;
  }
  return parseDecimal(value);
}
