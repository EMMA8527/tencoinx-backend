/**
 * Flutterwave's test mode appends `_PMCKDU_<n>` to the transfer reference we send (B48). This is the one rule for "is
 * this transfer reference ours", used by the transfer webhook, the reference lookup and the reconciler's transfer-id path,
 * so they can never disagree.
 */
const SANDBOX_SUFFIX = /_PMCKDU_\d+$/;

/** True when `candidate` is exactly `reference`, or `reference` followed by `_PMCKDU_` and one or more digits. */
export function isOurTransferReference(
  candidate: string,
  reference: string,
): boolean {
  return (
    candidate === reference ||
    (SANDBOX_SUFFIX.test(candidate) &&
      candidate.replace(SANDBOX_SUFFIX, '') === reference)
  );
}

/** The reference we sent, from what Flutterwave reports: the sandbox suffix removed, anything else unchanged. */
export function ourTransferReference(candidate: string): string {
  return candidate.replace(SANDBOX_SUFFIX, '');
}
