#!/usr/bin/env node
/**
 * Puts fiat withdrawals flagged `no-record-refund-disabled` back into the reconciler's scan, after
 * RECONCILE_REFUND_ON_NOT_FOUND was turned on (runbook: NOTES.md, "Reconciler").
 *
 * Those rows were taken out of the scan only because refunding on "no record" was switched off. With it on, the
 * reconciler looks each one up again and refunds it only if Flutterwave still has no record and the account fingerprint
 * still matches; anything else it flags again with the real reason. No money moves here.
 *
 * Usage:  DATABASE_URL=... node scripts/reconcile-rescan-refund-disabled.js            (dry run: counts only)
 *         DATABASE_URL=... node scripts/reconcile-rescan-refund-disabled.js --apply    (clears the flags)
 *
 * Idempotent and resumable: it only touches rows that still carry this exact reason and are still open, in batches of
 * 500, each batch its own statement. Re-running after a partial run picks up what is left; a second full run changes 0.
 */
'use strict';

const { Pool } = require('pg');

const REASON = 'no-record-refund-disabled';
const BATCH = 500;

async function main() {
  const apply = process.argv.includes('--apply');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  if (apply && process.env.RECONCILE_REFUND_ON_NOT_FOUND !== 'true') {
    // Without it the reconciler would only flag them again.
    throw new Error(
      'Set RECONCILE_REFUND_ON_NOT_FOUND=true (as deployed) before applying',
    );
  }

  const pool = new Pool({ connectionString: url, max: 1 });
  const where = `type = 'WITHDRAW' AND status IN ('PENDING', 'PROCESSING') AND needs_review = true AND review_reason = $1`;
  try {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM fiat_transactions WHERE ${where}`,
      [REASON],
    );
    console.log(`[rescan] ${rows[0].n} open withdrawal(s) flagged ${REASON}`);
    if (!apply) {
      console.log('[rescan] dry run: nothing changed (pass --apply)');
      return;
    }

    let total = 0;
    for (;;) {
      const { rowCount } = await pool.query(
        `UPDATE fiat_transactions
            SET needs_review = false, review_reason = NULL, next_reconcile_at = now(), updated_at = now()
          WHERE id IN (SELECT id FROM fiat_transactions WHERE ${where} ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`,
        [REASON],
      );
      total += rowCount;
      console.log(`[rescan] batch: ${rowCount} returned to the scan (total ${total})`);
      if (rowCount < BATCH) break;
    }
    console.log(`[rescan] done: ${total} withdrawal(s) returned to the scan`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`[rescan] failed: ${error.message}`);
  process.exitCode = 1;
});
