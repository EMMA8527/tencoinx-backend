#!/usr/bin/env node
/**
 * Answers our open Yellow Card questions by experiment, in the SANDBOX only (docs-yellowcard-design.md, sections 10.3, 12).
 *
 *   node scripts/yellowcard-sandbox-probe.js [output folder] [--only name,name] [--with-expiry]
 *
 * - The host is fixed to the sandbox: no real money, and production keys are never used (Yellow Card deactivates a
 *   production key used from an address that is not whitelisted).
 * - Keys come from the macOS Keychain and are never printed or saved; `apiKey` fields are removed from saved answers.
 * - Every person, phone, address and ID below is invented. The test accounts, addresses and name markers are the ones in
 *   docs.yellowcard.engineering/docs/sandbox-testing-api.
 * - Sandbox answers describe the API's behaviour. Coverage, limits and fees may differ in production.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HOST = 'https://sandbox.api.yellowcard.io';
const KEYCHAIN = { account: 'tencoinx', apiKey: 'tencoinx-yellowcard-sandbox-api-key', secretKey: 'tencoinx-yellowcard-sandbox-secret-key' };
const TIMEOUT_MS = 30_000;
const GAP_MS = 400; // rate limits are not documented
const POLL_MS = 5_000;
const POLL_FOR_MS = 150_000;
const EXPIRY_WAIT_MS = 11 * 60_000;

/** docs/sandbox-testing-api: crypto sent here succeeds or fails. */
const TRON_OK = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TRON_FAIL = 'TFvde3D6NQrjXrjqUsdwLTCvVhdPDYEBRV';
const DIAL = { UG: '256', TZ: '255', RW: '250', ZM: '260', CM: '237', CI: '225', SN: '221', BJ: '229', TG: '228', BF: '226', BW: '267', KE: '254', GH: '233', MW: '265' };
const SETTLED = new Set(['complete', 'failed', 'expired', 'denied', 'rejected', 'cancelled', 'refunded', 'refund_failed', 'settlement_complete', 'settlement_failed']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keychain(service) {
  try {
    return execFileSync('security', ['find-generic-password', '-a', KEYCHAIN.account, '-s', service, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error(`No "${service}" in the Keychain. Add it first.`);
  }
}

/** A copy without key material, whatever depth it sits at. */
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, /^(api_?key|secret.*|authorization)$/i.test(key) ? '[removed]' : redact(inner)]));
}

function createClient(apiKey, secretKey, log) {
  let last = 0;
  return async function call(method, requestPath, body) {
    await sleep(Math.max(0, last + GAP_MS - Date.now()));
    last = Date.now();
    const timestamp = new Date().toISOString();
    const text = body === undefined ? undefined : JSON.stringify(body);
    const hmac = crypto.createHmac('sha256', secretKey).update(`${timestamp}${requestPath.split('?')[0]}${method}`);
    if (text !== undefined) hmac.update(crypto.createHash('sha256').update(text).digest('base64'));
    let status = 0;
    let answer;
    try {
      const response = await fetch(`${HOST}${requestPath}`, {
        method,
        body: text,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'X-YC-Timestamp': timestamp, Authorization: `YcHmacV1 ${apiKey}:${hmac.digest('base64')}`, Accept: 'application/json', ...(text === undefined ? {} : { 'Content-Type': 'application/json' }) },
      });
      status = response.status;
      const raw = await response.text();
      try { answer = JSON.parse(raw); } catch { answer = raw.slice(0, 2000); }
    } catch (error) {
      answer = { networkError: error instanceof Error ? error.message : String(error) };
    }
    log({ at: timestamp, method, path: requestPath, request: body, status, answer: redact(answer) });
    return { status, body: answer };
  };
}

function person(country, name = 'Amina Successful Okello') {
  return { name, country, phone: `+${DIAL[country]}700000001`, email: 'sandbox.tester@example.com', address: '1 Test Street, Test City', dob: '01/01/1990', idType: 'NATIONAL_ID', idNumber: 'TEST1234567' };
}
const momo = (country, digit) => `+${DIAL[country]}${digit.repeat(10)}`;
const listOf = (body, key) => (Array.isArray(body?.[key]) ? body[key] : []);
const isActive = (row) => row.status === 'active' && (row.apiStatus === undefined || row.apiStatus === 'active');

async function main() {
  const args = process.argv.slice(2);
  const onlyAt = args.indexOf('--only');
  const only = onlyAt === -1 ? null : new Set((args[onlyAt + 1] ?? '').split(','));
  const withExpiry = args.includes('--with-expiry');
  const folder = path.resolve(args.find((arg, i) => !arg.startsWith('--') && (onlyAt === -1 || i !== onlyAt + 1)) ?? '../yellowcard-sandbox');

  const entries = [];
  let probe = 'setup';
  const call = createClient(keychain(KEYCHAIN.apiKey), keychain(KEYCHAIN.secretKey), (entry) => {
    entries.push({ probe, ...entry });
    const brief = entry.answer?.status ?? entry.answer?.code ?? entry.answer?.message ?? '';
    console.log(`  ${entry.method} ${entry.path} -> ${entry.status} ${typeof brief === 'string' ? brief.slice(0, 120) : ''}`);
  });
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `probe-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const save = () => fs.writeFileSync(file, JSON.stringify({ host: HOST, entries }, null, 2));

  const channelsAnswer = await call('GET', '/business/channels');
  if (channelsAnswer.status !== 200) {
    save();
    throw new Error(`The sandbox answered HTTP ${channelsAnswer.status}. Check that these are SANDBOX keys. Details: ${file}`);
  }
  const channels = listOf(channelsAnswer.body, 'channels');
  const networks = listOf((await call('GET', '/business/networks')).body, 'networks');
  const find = (country, rampType, channelType = 'momo') => channels.find((c) => c.country === country && c.rampType === rampType && c.channelType === channelType && isActive(c));
  const networkFor = (channel) => networks.find((n) => n.status === 'active' && listOf(n, 'channelIds').includes(channel.id)) ?? networks.find((n) => n.status === 'active' && n.country === channel.country);

  /** The first country with working mobile money in both directions is our test country. */
  const COUNTRY = Object.keys(DIAL).find((c) => c !== 'GH' && find(c, 'deposit') && find(c, 'withdraw'));
  if (!COUNTRY) {
    save();
    throw new Error(`No country has active mobile money both ways in this sandbox. Details: ${file}`);
  }
  const buyChannel = find(COUNTRY, 'deposit');
  const sellChannel = find(COUNTRY, 'withdraw');
  const amountOn = (channel) => Math.ceil(Math.max(Number(channel.min) || 0, 1) * 2);
  console.log(`Test country: ${COUNTRY} (${buyChannel.currency})`);

  const receiveBody = (over = {}) => ({
    recipient: person(COUNTRY),
    source: { accountType: 'momo', accountNumber: momo(COUNTRY, '1'), networkId: networkFor(buyChannel)?.id },
    channelType: 'momo', sequenceId: crypto.randomUUID(), localAmount: amountOn(buyChannel), currency: buyChannel.currency, country: COUNTRY,
    customerType: 'retail', customerUID: 'sandbox-tester-1', reason: 'other', forceAccept: false, directSettlement: true,
    settlementInfo: { walletAddress: TRON_OK, cryptoCurrency: 'USDT', cryptoNetwork: 'TRC20' },
    ...over,
  });
  const sendBody = (over = {}) => ({
    sender: person(COUNTRY),
    destination: { accountName: 'Amina Okello', accountNumber: momo(COUNTRY, '1'), accountType: 'momo', networkId: networkFor(sellChannel)?.id },
    channelType: 'momo', sequenceId: crypto.randomUUID(), currency: sellChannel.currency, country: COUNTRY,
    customerType: 'retail', customerUID: 'sandbox-tester-1', reason: 'other', forceAccept: false, directSettlement: true,
    // The API refuses amount and localAmount here: a direct-settlement send is priced in crypto only.
    settlementInfo: { cryptoCurrency: 'USDT', cryptoNetwork: 'TRC20', cryptoAmount: 20, refundAddress: TRON_OK },
    ...over,
  });
  const idOf = (answer) => answer.body?.id ?? answer.body?.data?.id;
  const steps = {}; // probe -> statuses seen, in order
  async function follow(kind, id, stopAt = SETTLED) {
    const seen = [];
    const until = Date.now() + POLL_FOR_MS;
    while (Date.now() < until) {
      const { body } = await call('GET', `/business/${kind}/${id}`);
      const status = body?.status ?? body?.data?.status;
      if (status && seen.at(-1) !== status) seen.push(status);
      if (stopAt.has(status)) break;
      await sleep(POLL_MS);
    }
    (steps[probe] ??= []).push(seen.join(' -> '));
    return seen.at(-1);
  }
  /** Places an order, follows it, and returns its id; null when it was refused (the reason is in the log). */
  async function place(kind, body) {
    const id = idOf(await call('POST', `/business/${kind}`, body));
    return id ?? null;
  }
  const afterCrypto = new Set([...SETTLED].filter((s) => s !== 'complete'));

  const probes = {
    account: () => call('GET', '/business/account'),
    // B230: the 2026-12-13 run did not ask for these, so which of `buy` and `sell` is higher here is still only inferred from quotes.
    rates: () => call('GET', '/business/rates'),
    coins: async () => { await call('GET', '/business/channels/crypto'); await call('GET', '/business/vaults/config'); },
    // D-018: is there a partnerFee schedule, and for both directions?
    // The reference page says txType is collection or payment; the API refuses both and names receive and send.
    fees: async () => {
      for (const c of channels.filter((c) => isActive(c) && ['bank', 'momo'].includes(c.channelType))) {
        await call('POST', '/business/fees/get-config', { txType: c.rampType === 'deposit' ? 'receive' : 'send', country: c.country, currency: c.currency, channelType: c.channelType, directSettlement: true });
      }
    },
    quotes: async () => {
      for (const c of channels.filter(isActive)) {
        await call('POST', '/business/api/quote', { currency: c.currency, ...(c.rampType === 'deposit' ? { localAmount: amountOn(c) * 10 } : { cryptoAmount: 20 }), coin: 'USDT', network: 'TRC20', channelId: c.id, transactionType: c.rampType === 'deposit' ? 'Buy' : 'Sell' });
      }
    },
    // What each network costs the customer, both ways, for the same amount.
    networkCosts: async () => {
      for (const coin of ['USDT', 'USDC']) {
        for (const network of ['TRC20', 'ERC20', 'BASE', 'POLYGON', 'SOL', 'CELO', 'BEP20']) {
          const shared = { currency: buyChannel.currency, coin, network };
          await call('POST', '/business/api/quote', { ...shared, localAmount: 200_000, channelId: buyChannel.id, transactionType: 'Buy' });
          await call('POST', '/business/api/quote', { ...shared, cryptoAmount: 50, channelId: sellChannel.id, transactionType: 'Sell' });
        }
      }
    },
    // Kenya M-PESA, which the docs contradict themselves on.
    kenyaMomo: async () => {
      const channel = find('KE', 'deposit');
      if (!channel) return;
      for (const network of networks.filter((n) => n.country === 'KE' && n.accountNumberType === 'phone')) {
        const id = await place('receive', receiveBody({ recipient: person('KE'), source: { accountType: 'momo', accountNumber: momo('KE', '1'), networkId: network.id }, localAmount: 5_000, currency: 'KES', country: 'KE', forceAccept: true }));
        if (id) await follow('receive', id, afterCrypto);
      }
    },
    names: async () => {
      for (const c of [COUNTRY, 'GH', 'KE']) await call('POST', '/business/details/momo', { accountNumber: momo(c, '1') });
    },
    // Can a direct-settlement buy wait for our accept, and what is the real status order?
    buySucceeds: async () => {
      const id = await place('receive', receiveBody());
      if (!id) return;
      await call('GET', `/business/receive/${id}`);
      await call('POST', `/business/receive/${id}/accept`);
      await call('POST', `/business/receive/${id}/accept`); // accepting twice
      await follow('receive', id, afterCrypto);
    },
    buyForceAccept: async () => { const id = await place('receive', receiveBody({ forceAccept: true })); if (id) await follow('receive', id, afterCrypto); },
    buyDenied: async () => {
      const id = await place('receive', receiveBody());
      if (!id) return;
      await call('POST', `/business/receive/${id}/deny`);
      await call('POST', `/business/receive/${id}/accept`); // accepting after a deny must fail
      await call('GET', `/business/receive/${id}`);
    },
    buyCancelled: async () => {
      const id = await place('receive', receiveBody({ source: { accountType: 'momo', accountNumber: `+${DIAL[COUNTRY]}700000001`, networkId: networkFor(buyChannel)?.id } }));
      if (!id) return;
      await call('POST', `/business/receive/${id}/accept`);
      await call('POST', `/business/receive/${id}/cancel`);
      await follow('receive', id, afterCrypto);
    },
    buyPaymentFails: async () => {
      const id = await place('receive', receiveBody({ forceAccept: true, source: { accountType: 'momo', accountNumber: momo(COUNTRY, '0'), networkId: networkFor(buyChannel)?.id } }));
      if (id) await follow('receive', id, afterCrypto);
    },
    // The question that blocks buys: paid, but the crypto payout failed, outside Nigeria. Can it be refunded?
    buyCryptoFailsThenRefund: async () => {
      const id = await place('receive', receiveBody({ forceAccept: true, recipient: person(COUNTRY, 'Amina RefundSuccess Okello'), settlementInfo: { walletAddress: TRON_FAIL, cryptoCurrency: 'USDT', cryptoNetwork: 'TRC20' } }));
      if (!id) return;
      await follow('receive', id, afterCrypto);
      await call('POST', `/business/receive/${id}/refund`);
      await follow('receive', id, new Set(['refunded', 'refund_failed']));
    },
    // The idempotency key: same body, then a different amount.
    sameSequenceId: async () => {
      const body = receiveBody();
      await call('POST', '/business/receive', body);
      await call('GET', `/business/receive/sequence-id/${body.sequenceId}`);
      await call('POST', '/business/receive', body);
      await call('POST', '/business/receive', { ...body, localAmount: body.localAmount + 100 });
      const sell = sendBody();
      await call('POST', '/business/send', sell);
      await call('POST', '/business/send', sell);
      await call('POST', '/business/send', { ...sell, settlementInfo: { ...sell.settlementInfo, cryptoAmount: 21 } });
      await call('GET', `/business/send/sequence-id/${sell.sequenceId}`);
      await call('GET', `/business/receive/sequence-id/${crypto.randomUUID()}`); // what "not found" looks like
    },
    validation: async () => {
      const without = (key) => { const p = person(COUNTRY); delete p[key]; return p; };
      for (const key of ['address', 'dob', 'idNumber', 'phone']) await call('POST', '/business/receive', receiveBody({ recipient: without(key) }));
      for (const idType of ['PASSPORT', 'DRIVERS_LICENSE', 'NIN', 'VOTER_ID', 'NOT_AN_ID']) await call('POST', '/business/receive', receiveBody({ recipient: { ...person(COUNTRY), idType } }));
      await call('POST', '/business/receive', receiveBody({ localAmount: amountOn(buyChannel) + 0.55 })); // decimals
      await call('POST', '/business/receive', receiveBody({ localAmount: 1 })); // under the minimum
      await call('POST', '/business/receive', receiveBody({ settlementInfo: { walletAddress: 'not-an-address', cryptoCurrency: 'USDT', cryptoNetwork: 'TRC20' } }));
      await call('POST', '/business/receive', receiveBody({ settlementInfo: { walletAddress: TRON_OK, cryptoCurrency: 'USDT', cryptoNetwork: 'BEP20' } }));
    },
    sellSucceeds: async () => {
      const id = await place('send', sendBody());
      if (!id) return;
      await call('GET', `/business/send/${id}`);
      await call('POST', `/business/send/${id}/accept`);
      await follow('send', id);
    },
    sellPayoutFailsThenRefund: async () => {
      const id = await place('send', sendBody({ forceAccept: true, sender: person(COUNTRY, 'Amina Successful RefundSuccess'), destination: { accountName: 'Amina Okello', accountNumber: momo(COUNTRY, '0'), accountType: 'momo', networkId: networkFor(sellChannel)?.id } }));
      if (id) await follow('send', id, new Set([...SETTLED].filter((s) => s !== 'failed')));
    },
    sellRefundFails: async () => {
      const id = await place('send', sendBody({ forceAccept: true, sender: person(COUNTRY, 'Amina Successful RefundFailure'), destination: { accountName: 'Amina Okello', accountNumber: momo(COUNTRY, '0'), accountType: 'momo', networkId: networkFor(sellChannel)?.id } }));
      if (id) await follow('send', id, new Set([...SETTLED].filter((s) => s !== 'failed')));
    },
  };
  if (withExpiry) {
    probes.expiry = async () => {
      const buy = await place('receive', receiveBody());
      const sell = await place('send', sendBody());
      console.log('  waiting 11 minutes for the quotes to expire');
      await sleep(EXPIRY_WAIT_MS);
      for (const [kind, id] of [['receive', buy], ['send', sell]]) {
        if (!id) continue;
        await call('GET', `/business/${kind}/${id}`);
        await call('POST', `/business/${kind}/${id}/accept`);
      }
    };
  }

  for (const [name, run] of Object.entries(probes)) {
    if (only && !only.has(name)) continue;
    probe = name;
    console.log(`\n${name}`);
    await run();
    save();
  }
  console.log('\nStatuses seen:');
  for (const [name, seen] of Object.entries(steps)) console.log(`  ${name}: ${seen.join(' | ')}`);
  console.log(`\nSaved (no keys) to ${file}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

module.exports = { redact, createClient };
