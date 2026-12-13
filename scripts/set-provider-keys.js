#!/usr/bin/env node
/**
 * Save provider keys into platform_settings (the "default" row), where the
 * backend reads them. Secrets are typed at a hidden prompt, so they never
 * land in .env, shell history, logs or chat.
 *
 *   DATABASE_URL=postgresql://... node scripts/set-provider-keys.js dojah
 *
 * Press Enter at a prompt to keep the current value. The script prints which
 * fields changed, never their values. Until the admin is wired to the backend
 * (D-003), this is the way to set keys.
 *
 * Yellow Card: the environment and both keys are saved together or not at all, so the keys of one environment can never
 * end up under the name of the other. The server must also have YELLOWCARD_ENVIRONMENT set to the same word.
 */
'use strict';

const crypto = require('node:crypto');
const readline = require('node:readline');
const { Client } = require('pg');

/** Fields per provider: [column, prompt, secret?]. Columns come only from this list. */
const PROVIDERS = {
  dojah: [
    ['dojah_base_url', 'Base URL (sandbox: https://sandbox.dojah.io, live: https://api.dojah.io)', false],
    ['dojah_app_id', 'App ID', false],
    ['dojah_widget_id', 'Widget ID', false],
    ['dojah_secret_key', 'Secret key', true],
    ['dojah_webhook_secret', 'Webhook secret', true],
  ],
  flutterwave: [
    ['flutterwave_base_url', 'Base URL (default https://api.flutterwave.com/v3)', false],
    ['flutterwave_secret_key', 'Secret key', true],
    ['flutterwave_webhook_secret', 'Webhook secret hash (verif-hash)', true],
  ],
  openxswitch: [
    ['openxswitch_account_id', 'Account ID', false],
    ['openxswitch_api_key', 'API key', true],
    ['openxswitch_webhook_secret', 'Webhook secret', true],
  ],
  quidax: [
    ['quidax_private_key', 'Private key', true],
    ['quidax_webhook_secret', 'Ramp webhook secret (signs X-Ramp-Signature)', true],
  ],
  coinmarketcap: [['coinmarketcap_api_key', 'Pro API key (X-CMC_PRO_API_KEY)', true]],
  yellowcard: [
    ['yellowcard_environment', 'Environment of these keys (sandbox or production)', false],
    ['yellowcard_api_key', 'API key', true],
    ['yellowcard_secret_key', 'Secret key', true],
  ],
  termii: [
    ['termii_base_url', 'Base URL', false],
    ['termii_sender_id', 'Sender ID', false],
    ['termii_api_key', 'API key', true],
  ],
};

/** Providers whose fields only make sense together: all of them are given, or none is changed. */
const SAVED_TOGETHER = new Set(['yellowcard']);
/** The only values a column takes, where there is such a list. */
const ALLOWED_VALUES = { yellowcard_environment: ['sandbox', 'production'] };

/** Why `value` cannot be saved in `column`, or null. */
function valueProblem(column, value) {
  if (/\s/.test(value)) return 'contains whitespace';
  if (column.endsWith('_base_url') && !/^https:\/\/[^/\s]+/.test(value)) return 'must be an https:// URL';
  const allowed = ALLOWED_VALUES[column];
  if (allowed && !allowed.includes(value)) return `must be ${allowed.join(' or ')}`;
  return null;
}

/** Why this set of answers ([column, value], blanks left out) cannot be saved, or null. */
function setProblem(provider, updates) {
  return SAVED_TOGETHER.has(provider) && updates.length > 0 && updates.length < PROVIDERS[provider].length
    ? `${provider}: enter every value, not only some. A key belongs to one environment, so they are saved together.`
    : null;
}

/** UUID v7 (RFC 9562): 48-bit ms timestamp, version 7, variant 10, random rest. */
function uuidV7() {
  const bytes = crypto.randomBytes(16);
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i += 1) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Ask one question; when hidden, typed characters are not echoed. */
function ask(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (text) => {
        if (text.startsWith(question)) rl.output.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function main() {
  const provider = process.argv[2];
  const fields = PROVIDERS[provider];
  if (!fields) {
    console.error(`Usage: node scripts/set-provider-keys.js <${Object.keys(PROVIDERS).join('|')}>`);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('Set DATABASE_URL to the database the backend uses.');
    process.exit(2);
  }
  if (!process.stdin.isTTY) {
    console.error('Run this in an interactive terminal; it prompts for hidden input.');
    process.exit(2);
  }

  const host = new URL(url).host;
  console.log(`Saving ${provider} keys into platform_settings on ${host}. Press Enter to keep a value.`);
  if (SAVED_TOGETHER.has(provider)) console.log('These are saved together: enter all of them, or none.');

  const updates = [];
  for (const [column, label, secret] of fields) {
    const value = await ask(`${label}: `, secret);
    if (value === '') continue;
    const problem = valueProblem(column, value);
    if (problem) {
      console.error(`${label}: ${problem}; refused.`);
      process.exit(1);
    }
    updates.push([column, value]);
  }
  const problem = setProblem(provider, updates);
  if (problem) {
    console.error(`${problem} Nothing was saved.`);
    process.exit(1);
  }
  if (updates.length === 0) {
    console.log('Nothing to change.');
    return;
  }

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO platform_settings (id, key, updated_at) VALUES ($1, 'default', now())
       ON CONFLICT (key) DO NOTHING`,
      [uuidV7()],
    );
    // Column names come from the fixed PROVIDERS list above, never from input.
    const sets = updates.map(([column], i) => `"${column}" = $${i + 1}`).join(', ');
    const result = await client.query(
      `UPDATE platform_settings SET ${sets}, updated_at = now() WHERE key = 'default'`,
      updates.map(([, value]) => value),
    );
    if (result.rowCount !== 1) throw new Error(`expected 1 row, updated ${result.rowCount}`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`Not saved: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  } finally {
    await client.end();
  }
  console.log(`Saved: ${updates.map(([column]) => column).join(', ')}. The backend picks them up within about 15 seconds.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

module.exports = { PROVIDERS, valueProblem, setProblem };
