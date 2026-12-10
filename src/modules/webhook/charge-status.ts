/**
 * What a verified Flutterwave charge status means for a deposit (M5). FlutterWaveService.verifyTransaction lower-cases it.
 *
 * - `successful`: credit it (or park it, B37).
 * - `failed`, `cancelled`, `error`: final, nothing arrived. Acknowledged (200) and nothing credited.
 * - anything else (`pending` and statuses we have not seen): not final. Answered non-2xx so Flutterwave delivers the
 *   event again (3 retries, 30 minutes apart, NOTES.md) and the charge is verified afresh each time.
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
