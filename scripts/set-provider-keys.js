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
    ['yellowcard_base_url', 'Base URL', false],
    ['yellowcard_api_key', 'API key', true],
    ['yellowcard_secret_key', 'Secret key', true],
  ],
  termii: [
    ['termii_base_url', 'Base URL', false],
    ['termii_sender_id', 'Sender ID', false],
    ['termii_api_key', 'API key', true],
  ],
};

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

  const updates = [];
  for (const [column, label, secret] of fields) {
    const value = await ask(`${label}: `, secret);
    if (value === '') continue;
    if (/\s/.test(value)) {
      console.error(`${label}: contains whitespace; refused.`);
      process.exit(1);
    }
    if (column.endsWith('_base_url') && !/^https:\/\/[^/\s]+/.test(value)) {
      console.error(`${label}: must be an https:// URL; refused.`);
      process.exit(1);
    }
    updates.push([column, value]);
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

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
