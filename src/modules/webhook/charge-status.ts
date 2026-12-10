/**
 * What a verified Flutterwave charge status means for a deposit (M5). FlutterWaveService.verifyTransaction lower-cases it.
 *
 * - `successful`: credit it (or park it, B37).
 * - `failed`, `cancelled`, `error`: final, nothing arrived. Acknowledged (200) and nothing credited.
 * - anything else (`pending` and statuses we have not seen): not final. Nothing is credited; the charge is recorded in
 *   pending_charges and answered 200 (B73/B78), and the charge requery verifies it again with backoff until it is final
 *   (or sends it to a person after RECONCILE_MAX_ATTEMPTS looks). Flutterwave's own retries are no longer relied on.
 */
export type ChargeOutcome = 'credit' | 'final-no-credit' | 'not-final';

const FINAL_FAILURES: ReadonlySet<string> = new Set([
  'failed',
  'cancelled',
  'error',
]);

/** O(1). */
export function classifyChargeStatus(status: string): ChargeOutcome {
  if (status === 'successful') return 'credit';
  return FINAL_FAILURES.has(status) ? 'final-no-credit' : 'not-final';
}
