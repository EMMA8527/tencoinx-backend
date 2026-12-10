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
 *
 * A row locked by another transaction (the reconciler settling it, say) is skipped, never waited on, and the batches go
 * on until one clears nothing (L8). Rows still flagged after that were locked: they are retried up to LOCKED_RETRIES
 * times, LOCKED_RETRY_MS apart. The rows still flagged are counted at the end: exit 0 when none are left, exit 3 when some
 * stayed locked throughout, so re-run.
 */
'use strict';

const { Pool } = require('pg');

const REASON = 'no-record-refund-disabled';
const BATCH = 500;
const LOCKED_RETRIES = 5;
const LOCKED_RETRY_MS = 1_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

    const countFlagged = async () => (await pool.query(`SELECT count(*)::int AS n FROM fiat_transactions WHERE ${where}`, [REASON])).rows[0].n;
    let total = 0;
    let remaining = 0;
    for (let attempt = 0; ; attempt++) {
      // Every batch that clears nothing ends the pass, and every other clears at least one row, so a pass ends.
      for (;;) {
        const { rowCount } = await pool.query(
          `UPDATE fiat_transactions
              SET needs_review = false, review_reason = NULL, next_reconcile_at = now(), updated_at = now()
            WHERE id IN (SELECT id FROM fiat_transactions WHERE ${where} ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`,
          [REASON],
        );
        total += rowCount;
        console.log(`[rescan] batch: ${rowCount} returned to the scan (total ${total})`);
        // Not `rowCount < BATCH`: SKIP LOCKED can return a short batch while unlocked rows remain.
        if (rowCount === 0) break;
      }
      remaining = await countFlagged();
      if (remaining === 0 || attempt === LOCKED_RETRIES) break;
      console.log(`[rescan] ${remaining} flagged row(s) locked by another transaction; retrying in ${LOCKED_RETRY_MS}ms`);
      await sleep(LOCKED_RETRY_MS);
    }
    console.log(`[rescan] done: ${total} withdrawal(s) returned to the scan; remaining flagged: ${remaining}`);
    if (remaining > 0) {
      console.error(`[rescan] ${remaining} row(s) were locked by another transaction and are still flagged: run again`);
      process.exitCode = 3;
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`[rescan] failed: ${error.message}`);
  process.exitCode = 1;
});
