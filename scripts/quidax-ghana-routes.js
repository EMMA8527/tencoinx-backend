#!/usr/bin/env node
/**
 * Ghana's Quidax routes (D-026, D-027): what has been confirmed, what is missing, and the only supported way to turn a
 * route on. The server checks the same confirmations on every trade, so `enabled` set by hand opens nothing.
 *
 *   DATABASE_URL=postgresql://... node scripts/quidax-ghana-routes.js status
 *   ... confirm <account|cost|licence> --evidence "<where the proof is>" --by "<who>"
 *   ... withdraw <account|cost|licence> --evidence "<why>" --by "<who>"
 *   ... limits --min 20 --max 5000 --by "<who>"          (per buy, in GHS)
 *   ... enable <buy-mobile-money|sell-mobile-money|sell-bank> --by "<who>" --state "<the sentence it asks for>"
 *   ... disable <route> --by "<who>"
 *
 * Exit code 0 when done, 1 when refused, 2 for a wrong command.
 */
'use strict';

const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { Client } = require('pg');

const CONFIRMATIONS = {
  account: ['ACCOUNT_ENABLED', 'Quidax has confirmed that GHS and the custodial API are on for our account'],
  cost: ['COST_AGREED', 'the cost is agreed'],
  licence: ['LICENCE_CONFIRMED', 'the licence for Ghana is confirmed'],
};
const ROUTES = {
  'buy-mobile-money': ['BUY', 'MOBILE_MONEY'],
  'sell-mobile-money': ['SELL', 'MOBILE_MONEY'],
  'sell-bank': ['SELL', 'BANK_TRANSFER'],
};
/** Typed in full to turn a route on, so nobody does it without saying what it rests on. */
const STATEMENT = `I confirm that ${Object.values(CONFIRMATIONS).map(([, words]) => words).join(', and that ')}.`;
const AMOUNT = /^\d{1,12}(?:\.\d{1,2})?$/;

class Refused extends Error {}
class Usage extends Error {}

async function confirmations(db) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (confirmation) confirmation, passed, evidence, recorded_by, recorded_at FROM trade_route_confirmations
     WHERE country_code = 'GH' AND provider = 'QUIDAX' ORDER BY confirmation, recorded_at DESC, id DESC`,
  );
  return new Map(rows.map((row) => [row.confirmation, row]));
}

const missing = (found) => Object.values(CONFIRMATIONS).filter(([kind]) => !found.get(kind)?.passed).map(([kind, words]) => `${kind}: not confirmed that ${words}`);

async function route(db, name, lock = false) {
  const [direction, method] = ROUTES[name];
  const { rows: [row] } = await db.query(
    `SELECT * FROM trade_routes WHERE country_code = 'GH' AND direction = $1 AND payment_method = $2 AND provider = 'QUIDAX'${lock ? ' FOR UPDATE' : ''}`,
    [direction, method],
  );
  return row;
}

async function status(db) {
  const found = await confirmations(db);
  for (const [kind, words] of Object.values(CONFIRMATIONS)) {
    const row = found.get(kind);
    console.log(`${row?.passed ? 'yes' : 'NO '}  ${kind} (${words})${row ? ` by ${row.recorded_by}, ${row.recorded_at.toISOString()}: ${row.evidence}` : ''}`);
  }
  for (const name of Object.keys(ROUTES)) {
    const row = await route(db, name);
    const limits = row?.min_amount ? `, ${row.min_amount} to ${row.max_amount} ${row.currency}` : name.startsWith('buy') ? ', NO LIMITS SET' : '';
    console.log(`${row ? (row.enabled ? 'ON ' : 'off') : 'no row'}  ${name}${limits}`);
  }
}

async function main(db, command, target, options) {
  const need = (key) => {
    const value = options[key]?.trim();
    if (!value) throw new Usage(`--${key} is required`);
    return value;
  };
  const named = (table) => {
    if (!Object.hasOwn(table, target ?? '')) throw new Usage(`Name one of: ${Object.keys(table).join(', ')}`);
    return table[target];
  };
  switch (command) {
    case 'status':
      return status(db);
    case 'confirm':
    case 'withdraw': {
      const [kind] = named(CONFIRMATIONS);
      await db.query(
        `INSERT INTO trade_route_confirmations (id, country_code, provider, confirmation, passed, evidence, recorded_by) VALUES ($1, 'GH', 'QUIDAX', $2, $3, $4, $5)`,
        [randomUUID(), kind, command === 'confirm', need('evidence'), need('by')],
      );
      console.log(`${kind}: ${command === 'confirm' ? 'confirmed' : 'withdrawn; Ghana trades stop at once'}. No route was turned on.`);
      return undefined;
    }
    case 'limits': {
      const [min, max, by] = [need('min'), need('max'), need('by')];
      if (!AMOUNT.test(min) || !AMOUNT.test(max)) throw new Usage('--min and --max are amounts in GHS with at most 2 decimals');
      const { rowCount } = await db.query(
        `UPDATE trade_routes SET min_amount = $1, max_amount = $2, currency = 'GHS', modified_by = $3, updated_at = now()
         WHERE country_code = 'GH' AND direction = 'BUY' AND payment_method = 'MOBILE_MONEY' AND provider = 'QUIDAX'`,
        [min, max, by],
      );
      if (rowCount !== 1) throw new Refused('The buy route does not exist. Run the migrations.');
      console.log(`Buys in Ghana: ${min} to ${max} GHS each. No route was turned on.`);
      return undefined;
    }
    case 'enable': {
      named(ROUTES);
      const by = need('by');
      if (options.state !== STATEMENT) throw new Refused(`Nothing was changed. To turn ${target} on, pass --state with this sentence, if it is true:\n${STATEMENT}`);
      await db.query('BEGIN');
      try {
        const row = await route(db, target, true);
        const problems = missing(await confirmations(db));
        if (!row) problems.push('the route does not exist: run the migrations');
        else if (target.startsWith('buy') && !row.min_amount) problems.push('the buy limits are not set (limits --min --max)');
        if (problems.length) throw new Refused(`Nothing was changed. ${target} cannot be turned on:\n- ${problems.join('\n- ')}`);
        await db.query('UPDATE trade_routes SET enabled = true, modified_by = $2, updated_at = now() WHERE id = $1', [row.id, by]);
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      console.log(`${target} is ON.`);
      return undefined;
    }
    case 'disable': {
      const [direction, method] = named(ROUTES);
      await db.query(`UPDATE trade_routes SET enabled = false, modified_by = $3, updated_at = now() WHERE country_code = 'GH' AND direction = $1 AND payment_method = $2 AND provider = 'QUIDAX'`, [direction, method, need('by')]);
      console.log(`${target} is off. Open trades carry on.`);
      return undefined;
    }
    default:
      throw new Usage('Commands: status, confirm, withdraw, limits, enable, disable (see the top of this file)');
  }
}

async function run() {
  const text = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: { evidence: text, by: text, state: text, min: text, max: text } });
  } catch (error) {
    throw new Usage(error.message);
  }
  if (!process.env.DATABASE_URL) throw new Usage('Set DATABASE_URL to the database the backend uses.');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    await main(db, parsed.positionals[0], parsed.positionals[1], parsed.values);
  } finally {
    await db.end();
  }
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = error instanceof Usage ? 2 : 1;
});
