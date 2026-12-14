import type { FiatTransaction } from '@prisma/client';
import { isOurTransferReference } from '../../services/flutterwave/flutterwave-reference';
import type { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import type {
  FlutterWaveTransferLookup,
  FlutterWaveVerifiedTransfer,
} from '../../services/flutterwave/flutterwave.types';
import { redactForLog } from '../../utils/text.util';
import { PayTxMethod } from '../pay/constants/pay.enums';
import type { ReviewReason } from './review';

/**
 * What Flutterwave says about a bank payout, and when its "I have no record of it" proves the money never left. One place
 * for the reconciler, which acts on it alone, and for the admin's "return a withdrawal", which two people act on.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the provider says about one withdrawal. */
export type ProviderView<T> =
  | { kind: 'found'; record: T }
  /** A definite, well-formed answer that it holds nothing for our reference. */
  | { kind: 'none' }
  /** The id we stored names a record that is not this withdrawal's. It will not fix itself: a person must look. */
  | { kind: 'foreign'; reason: ReviewReason }
  /** Anything else: an error, a timeout, an odd answer. Never acted on; looked at again later. */
  | { kind: 'unclear'; reason: string };

/**
 * By the transfer id when we have it (then a missing transfer is unclear, never "none": it existed, and one naming
 * another reference is for a person). Otherwise by our reference over an explicit window from a day before the
 * withdrawal to a day past now (whole UTC days; the margin covers Flutterwave's own time zone). Only that path can say
 * "none". Never throws.
 */
export async function lookupPayout(
  flutterWave: Pick<
    FlutterWaveService,
    'getTransfer' | 'findTransferByReference'
  >,
  row: Pick<
    FiatTransaction,
    'providerTransactionId' | 'reference' | 'createdAt'
  >,
  now: Date,
): Promise<ProviderView<FlutterWaveVerifiedTransfer>> {
  try {
    if (row.providerTransactionId) {
      const transfer = await flutterWave.getTransfer(row.providerTransactionId);
      return isOurTransferReference(transfer.reference, row.reference)
        ? { kind: 'found', record: transfer }
        : {
            kind: 'foreign',
            reason: 'transfer-id-points-at-another-reference',
          };
    }
    const lookup: FlutterWaveTransferLookup =
      await flutterWave.findTransferByReference(row.reference, {
        from: new Date(row.createdAt.getTime() - DAY_MS),
        to: new Date(now.getTime() + DAY_MS),
      });
    switch (lookup.kind) {
      case 'found':
        return { kind: 'found', record: lookup.transfer };
      case 'none':
        return { kind: 'none' };
      case 'unclear':
        return { kind: 'unclear', reason: lookup.reason.replace(/\s+/g, '-') };
      default: {
        const unreachable: never = lookup;
        throw new Error(`Unhandled lookup ${JSON.stringify(unreachable)}`);
      }
    }
  } catch (error) {
    return {
      kind: 'unclear',
      reason: `lookup-error:${redactForLog(error).replace(/\s+/g, '-')}`,
    };
  }
}

type RowDoubt =
  /** Too soon: it may still appear. */
  | { readonly kind: 'young'; readonly maturesAt: Date }
  /** Mobile money goes through another endpoint, which we have not confirmed this lookup sees (B25). */
  | { readonly kind: 'not-a-bank-transfer' };
type AccountDoubt =
  | { readonly kind: 'account-unknown' }
  /** Today's keys ask another account or mode: its empty list says nothing about the account the payout went to. */
  | { readonly kind: 'account-changed' };

/*
 * Flutterwave listed nothing for our reference: why that does not yet prove the payout was never received. Null when it
 * does, and the money may go back only when both say so.
 */

export function doubtFromRow(
  row: Pick<FiatTransaction, 'createdAt' | 'method'>,
  now: Date,
  { notFoundAfterMs }: { notFoundAfterMs: number },
): RowDoubt | null {
  const maturesAt = new Date(row.createdAt.getTime() + notFoundAfterMs);
  if (now < maturesAt) return { kind: 'young', maturesAt };
  return row.method === PayTxMethod.BANK_TRANSFER
    ? null
    : { kind: 'not-a-bank-transfer' };
}

/** Throws when the keys in use cannot be read. */
export async function doubtFromAccount(
  flutterWave: Pick<FlutterWaveService, 'accountFingerprint'>,
  row: Pick<FiatTransaction, 'providerAccount'>,
): Promise<AccountDoubt | null> {
  if (!row.providerAccount) return { kind: 'account-unknown' };
  return row.providerAccount === (await flutterWave.accountFingerprint())
    ? null
    : { kind: 'account-changed' };
}
