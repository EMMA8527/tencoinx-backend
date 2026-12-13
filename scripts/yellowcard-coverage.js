#!/usr/bin/env node
/**
 * Ask Yellow Card which countries, directions and payment methods OUR account can use right now.
 * Read-only: it sends two GET requests (channels, networks) and moves no money.
 *
 *   node scripts/yellowcard-coverage.js [sandbox|production] [output.json]
 *
 * DANGER in production: Yellow Card DEACTIVATES a key used from an IP address that is not whitelisted on its dashboard
 * (/docs/go-live-api). The default is therefore sandbox, and production asks for a typed confirmation before any request.
 *
 * Keys are typed at a hidden prompt and used only to sign these requests; they are never stored or printed. Docs: /reference/get-channels,
 * /reference/get-networks, /docs/authentication-api on docs.yellowcard.engineering.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const readline = require('node:readline');

/** Fixed hosts, so the keys can never be used against another server. */
const HOSTS = {
  sandbox: 'https://sandbox.api.yellowcard.io',
  production: 'https://api.yellowcard.io',
};
const TIMEOUT_MS = 20_000;

/** YcHmacV1 for a GET: base64 HMAC-SHA256 of timestamp + path (no query string) + method. */
function authHeaders(apiKey, secretKey, path, timestamp = new Date().toISOString()) {
  const signature = crypto
    .createHmac('sha256', secretKey)
    .update(`${timestamp}${path.split('?')[0]}GET`)
    .digest('base64');
  return { 'X-YC-Timestamp': timestamp, Authorization: `YcHmacV1 ${apiKey}:${signature}` };
}

async function get(host, path, apiKey, secretKey) {
  const response = await fetch(`${host}${path}`, {
    headers: { ...authHeaders(apiKey, secretKey, path), Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? ' (wrong keys or environment, or this IP address is not whitelisted)' : '';
    throw new Error(`GET ${path} answered HTTP ${response.status}${hint}`);
  }
  return response.json();
}

/** Rows "country currency direction method min max active", sorted; deposit = customer pays in (buy). O(n log n). */
function summarise(channels) {
  return channels
    .map((c) => ({
      country: c.country,
      currency: c.currency,
      direction: c.rampType === 'deposit' ? 'buy (pays in)' : c.rampType === 'withdraw' ? 'sell (paid out)' : String(c.rampType),
      method: c.channelType,
      min: c.min,
      max: c.max,
      active: c.status === 'active' && (c.apiStatus === undefined || c.apiStatus === 'active'),
    }))
    .sort((a, b) => `${a.country}${a.direction}${a.method}`.localeCompare(`${b.country}${b.direction}${b.method}`));
}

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
  const [environment = 'sandbox', output] = process.argv.slice(2);
  const host = Object.hasOwn(HOSTS, environment) ? HOSTS[environment] : undefined;
  if (!host) throw new Error('Usage: node scripts/yellowcard-coverage.js [sandbox|production] [output.json]');
  if (!process.stdin.isTTY) throw new Error('Run this in your own terminal; it prompts for hidden input.');

  if (environment === 'production') {
    console.log('Yellow Card deactivates a production key used from an IP address that is not whitelisted on its dashboard.');
    console.log('Whitelist the address this computer uses first, both IPv4 and IPv6. Nothing has been sent yet.');
    const answer = await ask('Type WHITELISTED to continue: ', false);
    if (answer !== 'WHITELISTED') throw new Error('Stopped. Nothing was sent.');
  }

  const apiKey = await ask(`Yellow Card ${environment} API key: `, true);
  const secretKey = await ask(`Yellow Card ${environment} secret key: `, true);
  if (!apiKey || !secretKey) throw new Error('Both keys are needed.');

  const { channels } = await get(host, '/business/channels', apiKey, secretKey);
  const { networks } = await get(host, '/business/networks', apiKey, secretKey);
  if (!Array.isArray(channels) || !Array.isArray(networks)) throw new Error('Unexpected answer: no channels or networks list.');

  console.table(summarise(channels));
  for (const country of ['GH', 'KE']) {
    const active = summarise(channels).filter((row) => row.country === country && row.active);
    console.log(`${country}: ${active.length ? active.map((row) => `${row.direction} by ${row.method}`).join(', ') : 'nothing active'}`);
  }
  if (output) {
    fs.writeFileSync(output, JSON.stringify({ environment, fetchedAt: new Date().toISOString(), channels, networks }, null, 2));
    console.log(`Saved channels and networks (no keys) to ${output}`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

module.exports = { authHeaders, summarise };
