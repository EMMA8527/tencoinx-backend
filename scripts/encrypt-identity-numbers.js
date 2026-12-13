#!/usr/bin/env node
/**
 * B92 (YC4): moves every ID number still stored in plain text (user_profiles.identity_number, nin_number, bvn_number) into
 * its encrypted column, with the keyed hash one ID is unique by. Also the second half of a key change: values encrypted
 * with an older key are encrypted with the first one in IDENTITY_ENCRYPTION_KEYS, and hashes are made again when
 * IDENTITY_HASH_KEY changed. Runbook: NOTES.md, "ID number keys".
 *
 * Usage:  npm run build, then with DATABASE_URL, IDENTITY_ENCRYPTION_KEYS and IDENTITY_HASH_KEY exactly as deployed:
 *         node scripts/encrypt-identity-numbers.js            (dry run: counts, and checks every stored value opens)
 *         node scripts/encrypt-identity-numbers.js --apply
 *
 * Run --apply only when every server runs the release that reads the encrypted columns: the one before it sees no number at
 * all in a moved row. Take a backup first.
 *
 * - Each row is its own transaction: locked, encrypted, written, read back and opened again before it commits, so a plain
 *   number is only ever cleared once the encrypted one is proven to give it back.
 * - Idempotent and resumable: it only touches rows that still need it. Rows locked by a live request are skipped, then tried
 *   again up to 5 times.
 * - A row whose ID another verified account already holds (B86), or whose value cannot be read, is left as it was and
 *   reported by row id. A person decides.
 * - Never prints a number, a hash or a key, and never sends a plain number to the database.
 * Exit codes: 0 nothing left to do; 1 failed; 3 rows left (a dry run with work to do is 0). O(rows).
 */
'use strict';

const { Pool } = require('pg');
const {
  readIdentityKeys, encryptIdentityNumber, decryptIdentityNumber, identityHash, sealKeyId, IdentitySealError,
} = require('../dist/utils/identity-crypto');

const COLUMNS = ['identity_number', 'nin_number', 'bvn_number'];
const PAGE = 500;
const LOCKED_RETRIES = 5;
const LOCKED_RETRY_MS = 1_000;
const ZERO = '00000000-0000-0000-0000-000000000000';
const FIELDS = `id, user_id, identity_type, identity_verified, identity_number_hash, ${COLUMNS.map((c) => `${c}, ${c}_enc`).join(', ')}`;
const HAS_NUMBER = COLUMNS.map((c) => `${c} IS NOT NULL OR ${c}_enc IS NOT NULL`).join(' OR ');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Why a row cannot be moved. Only the reason: an error from the crypto never carries a value. */
class RowProblem extends Error {}

/** The number in one column, whichever form it is in. */
function numberIn(keys, row, column) {
  const sealed = row[`${column}_enc`];
  if (sealed === null) return row[column];
  try {
    return decryptIdentityNumber(keys, sealed, row.user_id, column);
  } catch (error) {
    throw new RowProblem(`${column}_enc does not open: ${error instanceof IdentitySealError ? error.problem : 'unexpected'}`);
  }
}

function hashOf(keys, row, number) {
  try {
    return identityHash(keys, row.identity_type ?? '', number);
  } catch {
    throw new RowProblem('identity_number holds no letter or digit');
  }
}

/** The columns to write, or null when the row is already as it should be. */
function changesFor(keys, row) {
  const changes = {};
  for (const column of COLUMNS) {
    const number = numberIn(keys, row, column);
    if (number === null) continue;
    if (column === 'identity_number') {
      const hash = hashOf(keys, row, number);
      if (hash !== row.identity_number_hash) changes.identity_number_hash = hash;
    } else if (number === '') {
      throw new RowProblem(`${column} is empty`);
    }
    const sealed = row[`${column}_enc`];
    if (sealed === null || sealKeyId(sealed) !== keys.current.id) {
      changes[column] = null;
      changes[`${column}_enc`] = encryptIdentityNumber(keys, number, row.user_id, column);
    }
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

const HELD = 'another verified account holds the same ID';

/** Says before writing what the unique index would say. The index still decides a race (moveRow). O(1). */
async function refuseIfHeld(client, id, hash) {
  const { rowCount } = await client.query('SELECT 1 FROM user_profiles WHERE identity_verified AND identity_number_hash = $1 AND id <> $2', [hash, id]);
  if (rowCount > 0) throw new RowProblem(HELD);
}

/** Moves one row: 'moved', 'fine' or 'locked'; throws RowProblem when it must stay as it is. */
async function moveRow(client, keys, id) {
  await client.query('BEGIN');
  try {
    const { rows: [row] } = await client.query(`SELECT ${FIELDS} FROM user_profiles WHERE id = $1 FOR UPDATE SKIP LOCKED`, [id]);
    if (!row) {
      const { rowCount } = await client.query('SELECT 1 FROM user_profiles WHERE id = $1', [id]);
      await client.query('ROLLBACK');
      return rowCount === 0 ? 'fine' : 'locked';
    }
    const changes = changesFor(keys, row);
    if (!changes) {
      await client.query('ROLLBACK');
      return 'fine';
    }
    const names = Object.keys(changes);
    const { rows: [written] } = await client.query(
      `UPDATE user_profiles SET ${names.map((name, i) => `${name} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING ${FIELDS}`,
      [id, ...names.map((name) => changes[name])],
    );
    const same = COLUMNS.every((column) => written[column] === null && numberIn(keys, written, column) === numberIn(keys, row, column));
    if (!same || changesFor(keys, written)) throw new RowProblem('what was written does not read back as it was');
    await client.query('COMMIT');
    return 'moved';
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505' && error.constraint === 'user_profiles_verified_identity_hash_key') {
      throw new RowProblem(HELD);
    }
    throw error;
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const keys = readIdentityKeys({ encryption: process.env.IDENTITY_ENCRYPTION_KEYS, hash: process.env.IDENTITY_HASH_KEY });
  const pool = new Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    /** One pass over every row with a number. Reads each in turn; with `write`, moves the ones that need it. */
    const pass = async (write) => {
      const result = { seen: 0, todo: 0, moved: 0, locked: 0, problems: new Map() };
      for (let after = ZERO; ;) {
        const { rows } = await client.query(`SELECT ${FIELDS} FROM user_profiles WHERE (${HAS_NUMBER}) AND id > $1 ORDER BY id LIMIT ${PAGE}`, [after]);
        if (rows.length === 0) return result;
        for (const row of rows) {
          result.seen += 1;
          try {
            const changes = changesFor(keys, row);
            if (!changes) continue;
            if (changes.identity_number_hash && row.identity_verified) await refuseIfHeld(client, row.id, changes.identity_number_hash);
            result.todo += 1;
            if (!write) continue;
            const outcome = await moveRow(client, keys, row.id);
            if (outcome !== 'fine') result[outcome] += 1;
          } catch (error) {
            if (!(error instanceof RowProblem)) throw error;
            result.problems.set(row.id, error.message);
          }
        }
        after = rows.at(-1).id;
        if (write) console.log(`[identity] ${result.seen} row(s) read, ${result.moved} moved`);
      }
    };

    if (apply) {
      let moved = 0;
      for (let attempt = 0; ; attempt++) {
        const { locked, moved: now } = await pass(true);
        moved += now;
        if (locked === 0 || attempt === LOCKED_RETRIES) break;
        console.log(`[identity] ${locked} row(s) locked by a live request; retrying in ${LOCKED_RETRY_MS}ms`);
        await sleep(LOCKED_RETRY_MS);
      }
      console.log(`[identity] ${moved} row(s) moved`);
    }
    // Both modes end with a full read: every stored value is opened and every hash made again and compared.
    const { seen, todo, problems } = await pass(false);
    console.log(`[identity] ${seen} row(s) hold an ID number; ${todo} still to move; ${problems.size} cannot be moved`);
    for (const [id, why] of problems) console.error(`[identity] user_profiles ${id}: ${why}`);
    if (!apply) console.log('[identity] dry run: nothing changed (pass --apply)');
    if (problems.size > 0 || (apply && todo > 0)) process.exitCode = 3;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  // A driver error's message names columns and constraints; its detail could quote a value, so only the message is shown.
  console.error(`[identity] failed: ${error.message}`);
  process.exitCode = 1;
});
