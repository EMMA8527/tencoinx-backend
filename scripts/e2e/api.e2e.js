#!/usr/bin/env node
/**
 * End-to-end check of the built API (dist/) over real HTTP, against a throwaway local Postgres.
 *
 *   npm run build
 *   DATABASE_URL=postgresql://tcx@127.0.0.1:55432/tencoinx node scripts/e2e/api.e2e.js
 *
 * - Refuses to run against any other database: it TRUNCATES every table first.
 * - Blocks all outbound network. Flutterwave is stubbed at fetch level (so the real error classification runs);
 *   OpenXSwitch, Quidax, Dojah, mail and Termii are stubbed on their Nest instances.
 * - Captures every log line and every stored row, and fails if a PIN, password or key shows up in them.
 *
 * Plain Node, no test dependency. Exit code 0 only when every check passes.
 */
'use strict';

/** The throwaway databases, one per worktree that runs this at the same time as another. */
const ALLOWED_DATABASE_URLS = ['tencoinx', 'tencoinx_admin', 'tencoinx_wallet'].map((name) => `postgresql://tcx@127.0.0.1:55432/${name}`);
if (!ALLOWED_DATABASE_URLS.includes(process.env.DATABASE_URL)) {
  console.error(`Refusing to run: DATABASE_URL must be exactly ${ALLOWED_DATABASE_URLS.join(' or ')}`);
  process.exit(2);
}

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const dns = require('node:dns');
const util = require('node:util');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');

// ---------------------------------------------------------------------------------------------------------------------
// Network: only loopback is reachable.
// ---------------------------------------------------------------------------------------------------------------------
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
const blockedAttempts = [];

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  let host;
  if (first && typeof first === 'object') {
    if (first.path) return originalConnect.apply(this, args); // unix socket
    host = first.host ?? 'localhost';
  } else if (typeof first === 'number' || /^\d+$/.test(String(first))) {
    host = typeof args[1] === 'string' ? args[1] : 'localhost';
  } else {
    return originalConnect.apply(this, args); // unix socket path
  }
  if (!LOOPBACK.has(host)) {
    blockedAttempts.push(`socket ${host}`);
    process.nextTick(() => this.destroy(new Error(`e2e: outbound connection to ${host} blocked`)));
    return this;
  }
  return originalConnect.apply(this, args);
};

const originalLookup = dns.lookup;
dns.lookup = function lookup(hostname, ...rest) {
  const callback = rest[rest.length - 1];
  if (!LOOPBACK.has(hostname)) {
    blockedAttempts.push(`dns ${hostname}`);
    return process.nextTick(() => callback(new Error(`e2e: DNS lookup of ${hostname} blocked`)));
  }
  return originalLookup.call(this, hostname, ...rest);
};

// ---------------------------------------------------------------------------------------------------------------------
// Log capture: Nest logger, console, stdout and stderr.
// ---------------------------------------------------------------------------------------------------------------------
const VERBOSE = process.env.E2E_VERBOSE === '1';
const capturedLogs = [];
const capture = (line) => {
  capturedLogs.push(line);
  if (VERBOSE) originalStdoutWrite(`  [log] ${line.slice(0, 300)}\n`);
};
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  capture(String(chunk));
  return VERBOSE ? originalStderrWrite(chunk, ...rest) : true;
};
const print = (text) => originalStdoutWrite(`${text}\n`);

class CaptureLogger {
  record(level, message, params) {
    capture(`${level} ${[message, ...params].map((part) => (typeof part === 'string' ? part : util.inspect(part, { depth: 6 }))).join(' ')}`);
  }
  log(message, ...params) { this.record('LOG', message, params); }
  error(message, ...params) { this.record('ERROR', message, params); }
  warn(message, ...params) { this.record('WARN', message, params); }
  debug(message, ...params) { this.record('DEBUG', message, params); }
  verbose(message, ...params) { this.record('VERBOSE', message, params); }
  fatal(message, ...params) { this.record('FATAL', message, params); }
}
for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
  console[method] = (...parts) => capture(`console.${method} ${util.format(...parts)}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures. Values chosen to be findable in logs and rows.
// ---------------------------------------------------------------------------------------------------------------------
const SECRETS = {
  flutterWaveSecretKey: 'FLWSECK_TEST-e2eSecretKey-91d7',
  flutterWaveWebhookSecret: 'flw-webhook-hash-e2e-55aa',
  openxswitchApiKey: 'oxs-api-key-e2e-7f3c',
  openxswitchWebhookSecret: 'oxs-webhook-secret-e2e-1b2c',
  dojahSecretKey: 'dojah-secret-key-e2e-4d5e',
  dojahWebhookSecret: 'dojah-webhook-secret-e2e-8a9b',
  quidaxPrivateKey: 'qdx-private-key-e2e-6c6c',
  quidaxWebhookSecret: 'qdx-webhook-secret-e2e-9e9e',
  termiiApiKey: 'termii-api-key-e2e-2e2e',
  yellowcardSecretKey: 'yc-secret-key-e2e-3f3f',
  identityEncryptionKey: randomBytes(32).toString('base64'),
  identityHashKey: randomBytes(32).toString('base64'),
  adminServerKey: randomBytes(32).toString('base64'),
};
const PASSWORD = 'Sup3rSecretPw9x';
const PIN = '7391';
const USER_AGENT = 'TencoinX/2.1 (iPhone; iOS 18.1) e2e-shared-agent';
const FLW_HOST = 'api.flutterwave.test';

// ---------------------------------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------------------------------
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  print(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== undefined ? `\n      ${util.inspect(detail, { depth: 4, breakLength: 160 }).slice(0, 1500)}` : ''}`);
}
/** E2E_ONLY=<regex>: run only the sections whose name matches (a development aid; sections that rely on earlier ones fail). */
const ONLY = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY) : null;
async function section(name, run) {
  if (ONLY && !ONLY.test(name)) return;
  print(`\n== ${name}`);
  try {
    await run();
  } catch (error) {
    check(`${name}: ran without throwing`, false, error?.stack ?? error);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Provider stubs
// ---------------------------------------------------------------------------------------------------------------------
const originalFetch = globalThis.fetch;
const flw = {
  charges: new Map(), // id -> verify data
  transfers: new Map(), // id -> transfer data
  payoutMode: 'accept', // accept | timeout | reject | gateway | status
  payoutStatus: 0, // the HTTP status answered in 'status' mode, with Flutterwave's own { status: 'error' } body
  payoutCalls: [],
  directTransferCalls: [],
  nextTransferId: 70_000,
  listCalls: [], // { reference, from, to } of each GET /transfers?reference=&from=&to=
  listMode: 'normal', // normal | error | ignore-filter
  onReject: null, // runs before a refusal is answered
  verifyDown: false, // verify answers 503 (B78)
  accountNames: new Map(), // B110: account number -> the name POST /accounts/resolve answers
  resolveCalls: [],
  virtualAccountCalls: [], // D-019: bodies of POST /virtual-account-numbers
};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function flutterwaveFetch(url, init) {
  const auth = init?.headers?.Authorization;
  if (auth !== `Bearer ${SECRETS.flutterWaveSecretKey}`) return jsonResponse(401, { status: 'error', message: 'Invalid authorization key' });
  const route = url.pathname.replace(/^\/v3/, '');
  let match;
  if ((match = route.match(/^\/transactions\/(\d+)\/verify$/))) {
    if (flw.verifyDown) return new Response('<html>503 Service Unavailable</html>', { status: 503 });
    const data = flw.charges.get(match[1]);
    return data ? jsonResponse(200, { status: 'success', data }) : jsonResponse(404, { status: 'error', message: 'No transaction was found' });
  }
  if ((match = route.match(/^\/transfers\/(\d+)$/)) && (init?.method ?? 'GET') === 'GET') {
    const data = flw.transfers.get(match[1]);
    return data ? jsonResponse(200, { status: 'success', data }) : jsonResponse(404, { status: 'error', message: 'Transfer not found' });
  }
  if (route === '/transfers' && (init?.method ?? 'GET') === 'GET') {
    flw.listCalls.push({ reference: url.searchParams.get('reference'), from: url.searchParams.get('from'), to: url.searchParams.get('to') });
    if (flw.listMode === 'error') return new Response('<html>503</html>', { status: 503 });
    const all = [...flw.transfers.values()];
    // 'ignore-filter': Flutterwave answers with other transfers, as if the reference filter were not applied.
    const data = flw.listMode === 'ignore-filter'
      ? all.filter((t) => !String(t.reference).startsWith(url.searchParams.get('reference')))
      : all.filter((t) => String(t.reference).startsWith(url.searchParams.get('reference')));
    return jsonResponse(200, { status: 'success', message: 'Transfers fetched', meta: { page_info: { total: data.length, current_page: 1, total_pages: 1 } }, data });
  }
  if (route === '/transfers' && init?.method === 'POST') {
    const body = JSON.parse(init.body);
    flw.payoutCalls.push(body);
    if (flw.payoutMode === 'timeout') {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    if (flw.payoutMode === 'reject') {
      if (flw.onReject) await flw.onReject();
      return jsonResponse(400, { status: 'error', message: 'Insufficient funds in your payout balance', data: null });
    }
    if (flw.payoutMode === 'gateway') {
      return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    }
    if (flw.payoutMode === 'status') {
      return jsonResponse(flw.payoutStatus, { status: 'error', message: `Flutterwave answered ${flw.payoutStatus}`, data: null });
    }
    const id = flw.nextTransferId++;
    const transfer = { id, reference: body.reference, amount: body.amount, currency: body.currency, status: 'NEW', complete_message: '', narration: body.narration, requires_approval: 0, is_approved: 1 };
    flw.transfers.set(String(id), transfer);
    return jsonResponse(200, { status: 'success', message: 'Transfer Queued Successfully', data: { ...transfer, fee: 10.75 } });
  }
  if (route === '/accounts/resolve' && init?.method === 'POST') {
    // B26.1 B110: the name the bank holds for an account (flw.accountNames: number -> name; default 'E2E Tester').
    const body = JSON.parse(init.body);
    flw.resolveCalls.push(body);
    return jsonResponse(200, { status: 'success', message: 'Account details fetched', data: { account_number: body.account_number, account_name: flw.accountNames.get(body.account_number) ?? 'E2E Tester' } });
  }
  if (route === '/virtual-account-numbers' && init?.method === 'POST') {
    const body = JSON.parse(init.body);
    flw.virtualAccountCalls.push(body);
    const accountNumber = String(9_000_000_000 + flw.virtualAccountCalls.length);
    return jsonResponse(200, { status: 'success', message: 'Virtual account created', data: { account_number: accountNumber, bank_name: 'E2E Bank', order_ref: body.tx_ref, flw_ref: `FLW-${body.tx_ref}`, note: `Please make a bank transfer to ${body.firstname} ${body.lastname}` } });
  }
  if (route === '/direct-transfers' && init?.method === 'POST') {
    const body = JSON.parse(init.body);
    flw.directTransferCalls.push(body);
    const id = flw.nextTransferId++;
    const amount = body.payment_instruction?.amount?.value;
    flw.transfers.set(String(id), { id, reference: body.reference, amount, currency: body.payment_instruction?.destination_currency, status: 'NEW' });
    return jsonResponse(200, { status: 'success', message: 'Transfer queued', data: { id, reference: body.reference, status: 'NEW' } });
  }
  return jsonResponse(404, { status: 'error', message: `e2e stub has no route for ${route}` });
}

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (LOOPBACK.has(url.hostname)) return originalFetch(input, init);
  if (url.hostname === FLW_HOST) return flutterwaveFetch(url, init);
  blockedAttempts.push(`fetch ${url.hostname}`);
  throw new TypeError(`fetch failed: e2e blocks ${url.hostname}`);
};

// ---------------------------------------------------------------------------------------------------------------------
// Boot the built app
// ---------------------------------------------------------------------------------------------------------------------
const ROOT = path.resolve(__dirname, '../..');
const dist = (file) => require(path.join(ROOT, 'dist', file));
/** A dist module that may not exist in the build under test (an older export): its exports, or {} when it is missing. */
const optionalDist = (file) => { try { return dist(file); } catch (error) { if (error?.code === 'MODULE_NOT_FOUND') return {}; throw error; } };
/**
 * B26.2 (N1): the stored KYC name is the display string plus Dojah's parts (utils/name-match.util.ts; the CHECK
 * user_profiles_verified_name_parts_check keeps them together). kycNameColsOf is a fixture shorthand only ("A B C" is
 * first A, middle B, last C); the server itself never splits a display string.
 */
const kycNameCols = (first, middle, last) => ({ identityVerifiedName: [first, middle, last].filter(Boolean).join(' '), identityVerifiedFirstName: first, identityVerifiedMiddleName: middle ?? null, identityVerifiedLastName: last });
const kycNameColsOf = (full) => { const w = full.split(' '); return kycNameCols(w[0], w.length > 2 ? w.slice(1, -1).join(' ') : null, w[w.length - 1]); };
const NO_KYC_NAME = { identityVerifiedName: null, identityVerifiedFirstName: null, identityVerifiedMiddleName: null, identityVerifiedLastName: null };

// Redis: the dev server on 56379 (NOTES.md), a database and a prefix of our own, flushed at the start of each run. The
// wallet worktree has its own, so a run there cannot flush one from another worktree.
const [E2E_REDIS_DB, E2E_REDIS_PREFIX] = process.env.DATABASE_URL.endsWith('/tencoinx_wallet') ? [13, 'tcx-e2e-wallet:'] : [15, 'tcx-e2e:'];
const E2E_REDIS_URL = `redis://127.0.0.1:56379/${E2E_REDIS_DB}`;
Object.assign(process.env, {
  REDIS_URL: E2E_REDIS_URL,
  REDIS_KEY_PREFIX: E2E_REDIS_PREFIX,
  QUEUE_PROCESSORS_ENABLED: '1',
  QUEUE_BACKOFF_MS: '200',
  // Wide budgets for the run; the throttle checks tighten them for their own requests.
  THROTTLE_DEFAULT_PER_MINUTE: '100000',
  THROTTLE_AUTH_PER_IP_PER_MINUTE: '100000',
  PIN_MAX_CONCURRENT_CHECKS: '1000',
  // The repeatable job must not fire on its own mid-run: the checks call the reconciler directly.
  RECONCILE_INTERVAL_MINUTES: '1440',
  WALLET_DEPOSIT_CHECK_INTERVAL_MINUTES: '1440',
  RECONCILE_STALE_MINUTES: '15',
  RECONCILE_NOT_FOUND_AFTER_HOURS: '24',
  // B92: required to start. Made for this run; in SECRETS too, so the leak checks look for them.
  IDENTITY_ENCRYPTION_KEYS: `e2e1:${SECRETS.identityEncryptionKey}`,
  IDENTITY_HASH_KEY: SECRETS.identityHashKey,
  // One trusted proxy hop: requests without X-Forwarded-For still key on the socket address; the B49/B61 checks send one.
  TRUST_PROXY: '1',
  // D-034: the admin API is on only with a key.
  ADMIN_SERVER_KEY: SECRETS.adminServerKey,
  ADMIN_APP_URL: 'https://admin.e2e.test',
  ADMIN_ALLOWED_IPS: '',
  MAIL_FROM: 'TenCoinX <no-reply@e2e.tencoinx.test>',
});
for (const name of ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY', 'FIREBASE_IOS_BUNDLE_ID']) delete process.env[name];
const IORedis = require('ioredis');
const redis = new IORedis(E2E_REDIS_URL, { maxRetriesPerRequest: 1 });

/** Deletes this run's keys matching `pattern` (after the prefix). SCAN, so it never blocks the server. */
async function deleteRedisKeys(pattern) {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${E2E_REDIS_PREFIX}${pattern}`, 'COUNT', 500);
    if (keys.length) await redis.del(...keys);
    cursor = next;
  } while (cursor !== '0');
}

/** Clears the 2-minute withdrawal limits, PIN lockouts and rate-limit counters (what the old WithdrawalRateLimit table reset did, and more). */
async function resetLimits() {
  await Promise.all([deleteRedisKeys('withdraw-limit:*'), deleteRedisKeys('pin:*'), deleteRedisKeys('throttle:*')]);
}

// Counts the password, PIN and code hashes: what makes a sign-in answer slow or fast (B258). Before the app is loaded,
// because it keeps the function it finds.
const hashing = { count: 0 };
{
  const nodeCrypto = require('node:crypto');
  const realScrypt = nodeCrypto.scrypt;
  nodeCrypto.scrypt = (...args) => { hashing.count += 1; return realScrypt(...args); };
}

const { NestFactory } = require('@nestjs/core');
const { getQueueToken } = require('@nestjs/bull');
const { Prisma } = require('@prisma/client');
const { AppModule } = dist('app.module');
const { configureApp } = dist('app.setup');
const { PrismaService } = dist('prisma/prisma.service');
const { MailService } = dist('services/mail/mail.service');
const { TermiiService } = dist('services/termii/termii.service');
const { DojahService } = dist('services/dojah/dojah.service');
const { QuidaxService, QuidaxRequestError } = dist('services/quidax/quidax.service');
const { OpenXSwitchClient } = dist('modules/crypto/wallets/openxswitch/openxswitch-client');
const { OpenXSwitchChains } = dist('modules/crypto/wallets/openxswitch/openxswitch-chains');
const { OpenXSwitchProvider } = dist('modules/crypto/wallets/openxswitch/openxswitch.provider');
const { PRICE_FEED } = dist('modules/crypto/wallets/price-feed');
const { handleWalletWebhook } = dist('modules/crypto/lib/wallet-events');
const { FlutterWaveService } = dist('services/flutterwave/flutterwave.service');
const { NotificationService } = dist('services/notification/notification.service');
const { CountryPaymentConfigService } = dist('services/country-payment/country-payment-config.service');
const { PlatformSettingsService } = dist('services/platform-settings/platform-settings.service');
const { UserPinGuard } = dist('common/guards/pin.guard');
const { WithdrawalRateLimitService } = dist('common/interceptor/withdrawal-rate-limit.service');
const { PushService } = dist('services/notification/push.service');
const { WithdrawalReconcilerService, reconcileBackoffMs } = dist('modules/reconciliation/withdrawal-reconciler.service');
const { NotificationListener } = dist('services/notification/notification.listener');
const { ReconcileConsumer } = dist('queue/reconcile.consumer');
const { CryptoBalanceConsumer } = dist('queue/crypto-balance.consumer');
const Bull = require('bull');
const { recordQuidaxTrading } = require('./quidax-recording');
const { recordWallets } = require('./wallet-recording');
const { walletLogicChecks, walletChecks } = require('./wallet-checks');
const { walletProviderLogicChecks, walletProviderChecks } = require('./wallet-provider-checks');
const { depositListChecks, depositCheckChecks, walletFaultChecks } = require('./wallet-deposit-checks');
const { limitLogicChecks, sendLimitChecks, accountPrivacyChecks } = require('./crypto-limit-checks');
const { nothingDoneChecks } = require('./nothing-done-checks');
const { yellowCardChecks } = require('./yellowcard-checks');
const { yellowCardCatalogChecks } = require('./yellowcard-catalog-checks');
const { yellowCardReplayChecks } = require('./yellowcard-replay-checks');
const { yellowCardCustomerChecks } = require('./yellowcard-customer-checks');
const { quidaxGhanaChecks } = require('./quidax-ghana-checks');
const { adminLogicChecks, adminChecks } = require('./admin-checks');
const { recoverPaymentChecks } = require('./recover-payment-checks');
const { adminOperationsLogicChecks, adminOperationsChecks } = require('./admin-operations-checks');
const { supportLogicChecks, supportChecks, complianceChecks } = require('./admin-support-checks');
const { supportSessionChecks } = require('./support-session-checks');
const { identityChecks, holdChecks, pushChecks, pushReachChecks, pinAlertChecks } = require('./identity-hold-push-checks');
const { unlockChecks, replacedSessionChecks } = require('./unlock-checks');

let app;
let prisma;
let baseUrl;

const signInCodes = new Map(); // email -> code
const smsCodes = new Map(); // phone -> code
const oxs = { withdrawCalls: [], withdrawMode: 'accept', withdrawDelayMs: 0, ledger: [], balances: [], listCalls: [], listMode: 'normal', apiKey: null, getFails: new Map(), getAnswers: new Map() };
const quidax = { initiateCalls: 0, confirmedRefs: [], buyCurrencies: [], buyCurrencyOverride: null, orders: new Map(), getCalls: [], getFails: null,
  // B26 sales: every initiateSell input, every bank-account attach, the name Quidax resolves per account number (default
  // 'E2E Tester'), the deposit address answer, and Quidax's sell orders (merchant reference -> GET off_ramp_transaction).
  sellInits: [], bankAttaches: [], accountNames: new Map(), sellConfirm: null, sellOrders: new Map(),
  // B26.1: every merchant reference an off-ramp order was initiated with (a reused one is refused, as a real provider
  // would: F2), every GET purchase_quotes/sell query (B109), and an override for its answer.
  sellRefs: new Set(), sellQuoteCalls: [], sellQuoteAnswer: null,
  // B27 (B97): every initiateBuy input, so a check can see which address an order was placed for.
  buyInits: [] };
const notifyEvents = []; // every NotificationService.notify event, in order
const fcm = { sent: [], deadTokens: new Set(), failAll: false }; // the FCM stub (PushService.messaging)
const smtp = { sent: [], failAll: false, tries: 0 }; // the SMTP stub (MailService's transporter); the code emails are stubbed before it
let dojahEntity = null;

/**
 * Replaces obj[key] while run() executes, then puts the original back. Test-only seams on prototypes or instances,
 * never on src: e.g. the withdrawal rate limiter, which would otherwise hide a missing balance hold.
 */
async function withPatched(obj, key, replacement, run) {
  const original = obj[key];
  obj[key] = replacement;
  try {
    return await run();
  } finally {
    obj[key] = original;
  }
}
const allowEveryWithdrawal = async () => ({ allowed: true, lease: { key: 'e2e', token: 'e2e', release: async () => undefined, extend: async () => true } });

/** A promise gate: the first `parties` callers wait until all of them have arrived (or timeoutMs passes). */
function barrier(parties, timeoutMs = 3_000) {
  let arrived = 0;
  let release;
  const open = new Promise((resolve) => { release = resolve; });
  const timer = setTimeout(() => release(), timeoutMs);
  return {
    get arrived() { return arrived; },
    async wait() {
      arrived += 1;
      if (arrived >= parties) { clearTimeout(timer); release(); }
      await open;
    },
  };
}

/** Polls until check() is truthy (returns its value) or timeoutMs passes (returns the last value). */
async function waitFor(checkFn, timeoutMs = 8_000, everyMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await checkFn();
    if (value) return value;
    await sleep(everyMs);
  }
  return value;
}

/** B92: the one way ID numbers are stored and read. */
const vaultOf = () => app.get(dist('services/identity-vault/identity-vault.service').IdentityVault, { strict: false });

/** Waits until the notification queue has nothing waiting, running or scheduled for retry. */
async function notificationQueueIdle(timeoutMs = 8_000) {
  const queue = app.get(getQueueToken('notification-queue'), { strict: false });
  return waitFor(async () => {
    const counts = await queue.getJobCounts();
    return counts.waiting + counts.active + counts.delayed === 0;
  }, timeoutMs);
}

/** Test-only database seam: every insert into fiat_balance_histories fails, so a transaction that posts to the ledger rolls back. */
async function createFailingLedgerTrigger() {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_fail_ledger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'e2e: ledger insert refused'; END $$`);
  await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_fail_ledger_insert BEFORE INSERT ON fiat_balance_histories FOR EACH ROW EXECUTE FUNCTION e2e_fail_ledger()');
}
async function dropFailingLedgerTrigger() {
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_fail_ledger_insert ON fiat_balance_histories');
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_fail_ledger()');
}

/**
 * Test-only database seam: a transaction that inserts a fiat row described `e2e-commit-fails` fails at COMMIT (a deferred
 * constraint trigger), after every statement in it has run. Proves nothing is announced from inside a transaction.
 */
async function createFailingCommitTrigger() {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'e2e: commit refused'; END $$`);
  await prisma.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER e2e_fail_commit AFTER INSERT ON fiat_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.description = 'e2e-commit-fails') EXECUTE FUNCTION e2e_fail_commit()`);
}
async function dropFailingCommitTrigger() {
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_fail_commit ON fiat_transactions');
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_fail_commit()');
}

async function boot() {
  app = await NestFactory.create(AppModule, { rawBody: true, logger: new CaptureLogger(), abortOnError: false });
  configureApp(app);

  prisma = app.get(PrismaService);
  // The syncs must not fire on their own mid-run (their interval is capped at 20 minutes): YC3 runs them itself.
  await app.get(getQueueToken('yellowcard-queue'), { strict: false }).pause();

  // MailService is provided by two modules, so it has two instances: stub the class.
  const mail = MailService.prototype;
  const remember = (email, code) => { signInCodes.set(email, code); };
  mail.sendSignInCode = async (email, code) => remember(email, code);
  mail.sendPasswordResetCode = async (email, code) => remember(email, code);
  mail.sendPinResetCode = async (email, code) => remember(email, code);
  mail.getSmtpTransporter = () => ({
    sendMail: async (message) => {
      smtp.tries += 1;
      if (smtp.failAll) throw new Error(`451 try again later <${message.to}>`);
      smtp.sent.push(message);
    },
  });

  app.get(TermiiService).sendVerificationCode = async (phone, code) => { smsCodes.set(phone, code); };

  // Recorded, then emitted as usual. Patched on the class: the seam every producer goes through.
  const realNotify = NotificationService.prototype.notify;
  NotificationService.prototype.notify = function notify(event) {
    notifyEvents.push(event);
    return realNotify.call(this, event);
  };

  // FCM stubbed at the messaging instance (no credentials in the run, so push starts disabled).
  app.get(PushService).messaging = {
    send: async (message) => {
      if (fcm.deadTokens.has(message.token)) throw Object.assign(new Error('Requested entity was not found.'), { code: 'messaging/registration-token-not-registered' });
      if (fcm.failAll) throw Object.assign(new Error('internal'), { code: 'messaging/internal-error' });
      fcm.sent.push(message);
      return `projects/e2e/messages/${fcm.sent.length}`;
    },
  };

  const dojah = app.get(DojahService);
  dojah.getVerification = async () => {
    if (!dojahEntity) throw new Error('no Dojah record stubbed');
    return dojahEntity;
  };

  const openx = app.get(PRICE_FEED, { strict: false });
  openx.getFiatPrices = async () => ({ success: true, baseCurrency: 'USD', data: { USDT: '1', BTC: '90000' } });
  const lib = app.get(OpenXSwitchClient, { strict: false });
  // As OpenXSwitch's idempotency would (B74): the same key answers the same wallet. Every call is recorded.
  oxs.walletCreates = [];
  oxs.walletsByKey = new Map();
  oxs.walletCreateDelayMs = 0;
  lib.createWallet = async ({ blockchain, idempotencyKey }) => {
    oxs.walletCreates.push({ blockchain, idempotencyKey });
    if (oxs.walletCreateDelayMs) await sleep(oxs.walletCreateDelayMs);
    const key = idempotencyKey ?? randomUUID();
    if (!oxs.walletsByKey.has(key)) {
      oxs.walletsByKey.set(key, { id: `oxs-wallet-${randomUUID()}`, name: blockchain, isEvmCompatible: false, protocol: 'TRC20', address: `T${randomUUID().replace(/-/g, '')}` });
    }
    return oxs.walletsByKey.get(key);
  };
  // The supported token list (chain filter, chain identity): answered at the HTTP seam, so the app's own paging and
  // parsing run. Like OpenXSwitch, it pages (here 2 tokens a page, whatever pageLimit asks) and echoes pageNo (B85).
  // `tokenPageMode`: 'normal' | 'ignore-page' (always answers page 1) | 'endless' (claims 999 pages) | 'no-total' (no
  // totalPage, pages as usual: L-2) | 'no-total-endless' (no totalPage, every page full).
  oxs.tokenListCalls = []; // the pageNo of every request, in order
  oxs.tokenListTimeouts = []; // the axios timeout each request carried (L-1)
  oxs.tokenPageMode = 'normal';
  oxs.tokenList = [
    { name: 'Tether', symbol: 'USDT', decimals: 6, isNative: false, standards: [], media: {}, features: [], blockchains: [{ slug: 'tron', name: 'Tron', symbol: 'TRX' }, { slug: 'bsc', name: 'BNB Smart Chain', symbol: 'BNB' }] },
    { name: 'Bitcoin', symbol: 'BTC', decimals: 8, isNative: true, standards: [], media: {}, features: [], blockchains: [{ slug: 'bitcoin', name: 'Bitcoin', symbol: 'BTC' }] },
    // Only on page 2: a chain is known only if every page was read. Its name carries "(" and "/" (L4).
    { name: 'USD Coin', symbol: 'USDC', decimals: 6, isNative: false, standards: [], media: {}, features: [], blockchains: [{ slug: 'eth', name: 'Ethereum', symbol: 'ETH' }, { slug: 'bsc', name: 'BNB Smart Chain', symbol: 'BNB' }, { slug: 'bsc-bep20', name: 'BNB Chain (BEP20)/BSC', symbol: 'BNB' }] },
  ];
  const TOKEN_PAGE_SIZE = 2;
  const realHttpGet = lib.http.get.bind(lib.http);
  lib.http.get = async (urlPath, config) => {
    if (urlPath !== '/v2/chains/tokens-with-chains') return realHttpGet(urlPath, config);
    const asked = Number(config?.params?.pageNo ?? 1);
    oxs.tokenListCalls.push(asked);
    oxs.tokenListTimeouts.push(config?.timeout);
    const mode = oxs.tokenPageMode;
    const pageNo = mode === 'ignore-page' ? 1 : asked;
    const endless = mode === 'endless' || mode === 'no-total-endless';
    const totalPage = mode === 'endless' ? 999 : Math.ceil(oxs.tokenList.length / TOKEN_PAGE_SIZE);
    const data = endless
      ? oxs.tokenList.slice(0, TOKEN_PAGE_SIZE)
      : oxs.tokenList.slice((pageNo - 1) * TOKEN_PAGE_SIZE, pageNo * TOKEN_PAGE_SIZE);
    if (mode === 'no-total' || mode === 'no-total-endless') return { success: true, pageNo, pageLimit: TOKEN_PAGE_SIZE, data };
    return { success: true, totalPage, pageNo, pageLimit: TOKEN_PAGE_SIZE, data };
  };
  lib.getFiatPrices = openx.getFiatPrices;
  lib.estimateWithdrawFee = async () => ({ fee: '1', token: 'USDT', feeInUSD: '1' });
  // The real methods run (config check and account fingerprint included); only the credentials and HTTP are replaced.
  // Credentials are read per call (L7), so changing oxs.apiKey between two calls is a key rotation.
  oxs.apiKey = SECRETS.openxswitchApiKey;
  lib.resolveConfig = async () => {
    if (oxs.withdrawMode === 'config-fails') throw new Error('settings table unreachable');
    return { API_KEY: oxs.apiKey, ACCOUNT_ID: 'e2e-account' };
  };
  lib.http.post = async (urlPath, body, config) => {
    oxs.withdrawCalls.push({ ...body, authorization: config?.headers?.Authorization });
    if (oxs.withdrawDelayMs) await sleep(oxs.withdrawDelayMs);
    if (oxs.withdrawMode === 'reject') throw { status: 400, message: { message: 'Insufficient balance on wallet', success: false } };
    if (oxs.withdrawMode === 'timeout') throw { status: undefined, message: 'timeout of 30000ms exceeded' };
    return {
      data: {
        id: `oxs-tx-${randomUUID()}`, txHash: null, environment: 'test', network: 'testnet',
        totalFee: { formatted: '0.000001', raw: '1' }, idempotencyKey: body.idempotencyKey,
      },
    };
  };

  // GET /v2/transactions, for the webhook (B36) and the reconciler. Returns the response's `data` unchecked, as the real
  // one does; the parsing is the app's. getFails: id -> the error to throw; getAnswers: id -> what to answer instead.
  lib.getTransaction = async (transactionId) => {
    if (oxs.getFails.has(transactionId)) throw oxs.getFails.get(transactionId);
    if (oxs.getAnswers.has(transactionId)) return oxs.getAnswers.get(transactionId);
    const found = oxs.ledger.find((t) => t.id === transactionId);
    if (!found) throw { status: 404, message: { message: 'Transaction not found', success: false } };
    return found;
  };
  lib.listOutgoingTransactionsByRef = async ({ walletId, refId }) => {
    oxs.listCalls.push(refId);
    if (oxs.listMode === 'error') throw { status: undefined, message: 'timeout of 30000ms exceeded' };
    return oxs.ledger.filter((t) => t.walletId === walletId && t.refId === refId && t.txType === 'outgoing');
  };
  lib.getWalletTokenBalances = async ({ walletId }) => oxs.balances.filter((b) => b.walletId === walletId);

  const qdx = app.get(QuidaxService);
  const rampTransaction = ({ amount, currency, token, merchantReference }, side) => ({
    public_id: `qdx-${randomUUID()}`,
    reference: `QDX-${randomUUID()}`,
    merchant_reference: merchantReference,
    from_currency: side === 'buy' ? (quidax.buyCurrencyOverride ?? currency).toLowerCase() : token.toLowerCase(),
    to_currency: side === 'buy' ? token.toLowerCase() : currency.toLowerCase(),
    from_amount: String(amount),
    to_amount: side === 'buy' ? String((amount / 1600).toFixed(6)) : String(amount * 1550),
    status: 'pending',
    blockchain_fee: '0.000000000000000001',
  });
  qdx.initiateBuy = async (input) => { quidax.initiateCalls++; quidax.buyCurrencies.push(input.currency); quidax.buyInits.push(input); return { status: 'ok', message: 'ok', data: rampTransaction(input, 'buy') }; };
  qdx.initiateSell = async (input) => {
    quidax.initiateCalls++;
    quidax.sellInits.push(input);
    // B26.1 F2: stricter than the docs promise. Quidax says a merchant_reference must never be reused; this fake refuses it.
    if (quidax.sellRefs.has(input.merchantReference)) throw new QuidaxRequestError('Merchant reference has already been used', 400);
    quidax.sellRefs.add(input.merchantReference);
    return { status: 'ok', message: 'ok', data: rampTransaction(input, 'sell') };
  };
  qdx.confirmBuy = async (ref) => (quidax.confirmedRefs.push(ref), { status: 'ok', message: 'ok', data: { public_id: ref, account_name: 'Quidax Collections', account_number: '9900112233', bank_name: 'Test Bank', reference: `PAY-${ref.slice(-8)}`, amount: '16000', amount_expected: '16050', processor_fee: '50' } });
  qdx.resolveBankCode = async () => '058';
  // B70 requery: GET /api/v1/merchants/on_ramp_transaction/{merchant_reference}, at the HTTP client, so the app's parsing
  // and checks run. quidax.orders: merchant reference -> Quidax's record; quidax.getFails: the error to throw instead.
  qdx.client.get = async (urlPath, config) => {
    // B26.1 B109: GET /api/v1/merchants/purchase_quotes/sell?token&currency&token_amount&token_network, the documented
    // non-binding price: the order's own price (amount x 1550) less Quidax's 50 fee, unless overridden.
    if (urlPath.startsWith('/api/v1/merchants/purchase_quotes/sell?')) {
      const query = new URL(urlPath, 'https://ramp-be.quidax.io').searchParams;
      quidax.sellQuoteCalls.push({ ...Object.fromEntries(query), privateKey: config?.headers?.['x-private-key'] });
      if (quidax.sellQuoteAnswer) return quidax.sellQuoteAnswer;
      const toAmount = new Prisma.Decimal(query.get('token_amount')).times(1550).minus(50);
      return { status: 'ok', message: 'Fiat currency amount retrieved', data: { fee: '50.0', to_amount: toAmount.toFixed(2) } };
    }
    // B26: GET /api/v1/merchants/off_ramp_transaction/{merchant_reference} answers from quidax.sellOrders.
    const match = /^\/api\/v1\/merchants\/(on|off)_ramp_transaction\/(.+)$/.exec(urlPath);
    if (!match) throw { status: 404, message: { status: 'not_found', message: 'Not found', data: null } };
    const ref = decodeURIComponent(match[2]);
    quidax.getCalls.push({ ref, side: match[1] === 'on' ? 'buy' : 'sell', privateKey: config?.headers?.['x-private-key'] });
    if (quidax.getFails) throw quidax.getFails;
    const order = (match[1] === 'on' ? quidax.orders : quidax.sellOrders).get(ref);
    if (!order) throw { status: 404, message: { status: 'not_found', message: 'Transaction not found', data: null } };
    return { status: 'ok', message: 'Transaction found', data: order };
  };
  qdx.addOffRampBankAccount = async (ref, bankCode, accountNumber, currency) => {
    quidax.bankAttaches.push({ ref, bankCode, accountNumber, currency });
    return { status: 'ok', message: 'ok', data: { public_id: `acct-${ref}`, metadata: { account_number: accountNumber, bank_code: bankCode, account_name: quidax.accountNames.get(accountNumber) ?? 'E2E Tester' }, status: 'active' } };
  };
  qdx.confirmSell = async (ref) => ({ status: 'ok', message: 'ok', data: { id: ref, address: 'TQuidaxSettlementAddr', tag: null, network: 'trc20', currency: 'usdt', status: 'assigned', ...(quidax.sellConfirm ?? {}) } });

  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
}

// ---------------------------------------------------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(method, route, { token, body, rawBody, headers = {}, userAgent = USER_AGENT } = {}) {
  const response = await originalFetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'user-agent': userAgent,
      ...(body !== undefined || rawBody !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, body: json };
}

const hmacHex = (secret, raw) => createHmac('sha256', secret).update(raw).digest('hex');

function flutterwaveWebhook(payload, hash = SECRETS.flutterWaveWebhookSecret) {
  return api('POST', '/webhooks/flutterWave', { rawBody: JSON.stringify(payload), headers: hash === null ? {} : { 'verif-hash': hash } });
}
function openxswitchWebhook(payload, { secret = SECRETS.openxswitchWebhookSecret, tamper } = {}) {
  const raw = JSON.stringify(payload);
  const signature = secret === null ? undefined : hmacHex(secret, raw);
  return api('POST', '/webhooks/crypto', { rawBody: tamper ? tamper(raw) : raw, headers: signature ? { 'x-webhook-signature': signature } : {} });
}
function quidaxWebhook(payload, { secret = SECRETS.quidaxWebhookSecret, tamper } = {}) {
  const raw = JSON.stringify(payload);
  const signature = secret === null ? undefined : hmacHex(secret, raw);
  return api('POST', '/webhooks/quidax', { rawBody: tamper ? tamper(raw) : raw, headers: signature ? { 'x-ramp-signature': signature } : {} });
}
function dojahWebhook(payload, headers) {
  const raw = JSON.stringify(payload);
  return api('POST', '/webhooks/dojah', { rawBody: raw, headers: headers ?? { 'x-dojah-signature': hmacHex(SECRETS.dojahWebhookSecret, raw) } });
}

// ---------------------------------------------------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------------------------------------------------
async function resetDatabase() {
  const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const list = tables.map(({ tablename }) => `"public"."${tablename}"`).join(', ');
  // The admin audit log refuses TRUNCATE (D-034). Only its owner can lift that, here for this one statement.
  await prisma.$transaction([
    prisma.$executeRawUnsafe('ALTER TABLE admin_audit_logs DISABLE TRIGGER admin_audit_logs_no_truncate'),
    prisma.$executeRawUnsafe(`TRUNCATE ${list} CASCADE`),
    prisma.$executeRawUnsafe('ALTER TABLE admin_audit_logs ENABLE TRIGGER admin_audit_logs_no_truncate'),
  ]);
  await insertTradeRoutes();
}

/** YC1: puts back the trade routes a migrated database starts with, by running the migrations' own INSERTs. */
async function insertTradeRoutes() {
  const migrations = path.join(ROOT, 'prisma/migrations');
  const sql = fs.readdirSync(migrations, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .map(({ name }) => fs.readFileSync(path.join(migrations, name, 'migration.sql'), 'utf8')).join('\n');
  const inserts = sql.match(/^INSERT INTO "trade_routes"[^;]*;/gm) ?? [];
  if (!inserts.length) throw new Error('the migrations insert no trade_routes: no customer could trade');
  for (const insert of inserts) await prisma.$executeRawUnsafe(insert);
}

async function seed() {
  const country = (id, countryName, countryCode, currencyCode, symbol, limits) => ({
    id, country: countryName, countryCode, currencyName: currencyCode, currencyCode, symbol, lang: 'en', phonePrefix: '+1',
    paymentMethods: ['bank_transfer', 'mobile_money'], minDeposit: 100, maxDeposit: 5_000_000, ...limits,
  });
  await prisma.fiatCurrencyConfig.createMany({
    data: [
      country('ng_ngn', 'Nigeria', 'NG', 'NGN', '₦', { minWithdraw: 1000, maxWithdraw: 2_000_000 }),
      country('gh_ghs', 'Ghana', 'GH', 'GHS', 'GH₵', { minWithdraw: 50, maxWithdraw: 50_000 }),
      // Two countries share XOF with different limits: a lookup by currency would mix them up.
      country('sn_xof', 'Senegal', 'SN', 'XOF', 'CFA', { minWithdraw: 100, maxWithdraw: 1_000_000 }),
      country('ci_xof', "Côte d'Ivoire", 'CI', 'XOF', 'CFA', { minWithdraw: 7_500, maxWithdraw: 900_000 }),
    ],
  });
  for (const id of ['ng_ngn', 'gh_ghs', 'sn_xof', 'ci_xof']) {
    await prisma.kycTierRule.createMany({
      data: [1, 2].map((level) => ({ fiatCurrencyConfigId: id, level, title: `Tier ${level}`, dailyLimitLocal: level * 100_000, monthlyLimitLocal: level * 1_000_000, requirements: ['phone'], documentTypes: [] })),
    });
  }
  await prisma.platformSetting.create({
    data: {
      key: 'default',
      flutterWaveBaseUrl: `https://${FLW_HOST}/v3`,
      flutterWaveSecretKey: SECRETS.flutterWaveSecretKey,
      flutterWaveWebhookSecret: SECRETS.flutterWaveWebhookSecret,
      openxswitchApiKey: SECRETS.openxswitchApiKey,
      openxswitchAccountId: 'oxs-account-e2e',
      openxswitchWebhookSecret: SECRETS.openxswitchWebhookSecret,
      dojahAppId: 'dojah-app-e2e',
      dojahSecretKey: SECRETS.dojahSecretKey,
      dojahWebhookSecret: SECRETS.dojahWebhookSecret,
      dojahBaseUrl: 'https://api.dojah.test',
      dojahWidgetId: 'widget-e2e',
      quidaxPrivateKey: SECRETS.quidaxPrivateKey,
      quidaxWebhookSecret: SECRETS.quidaxWebhookSecret,
      termiiApiKey: SECRETS.termiiApiKey,
      termiiBaseUrl: 'https://termii.test',
      termiiSenderId: 'TCX',
      yellowcardApiKey: 'yc-api-e2e',
      yellowcardSecretKey: SECRETS.yellowcardSecretKey,
    },
  });
  await prisma.paymentMethod.create({ data: { methodType: 'BANK_TRANSFER', displayName: 'Bank transfer' } });
  await prisma.exchangeRate.create({ data: { currency: 'NGN', buy: '1600.5', sell: '1580.25', source: 'YELLOWCARD' } });
  // B108: selling is off by default (the schema default is false); the e2e turns it on explicitly for USDT.
  await prisma.tradeableAsset.create({
    data: { symbol: 'USDT', name: 'Tether', decimals: 6, sellEnabled: true, blockchains: { create: [{ blockchain: 'tron', displayName: 'Tron (TRC20)' }] } },
  });
}

/** Every ledger chain: sequence 1..n, beforeBalance = previous afterBalance, after = before +/- amount, never negative. */
async function ledgerViolations() {
  const rows = await prisma.fiatBalanceHistory.findMany({ orderBy: [{ userId: 'asc' }, { currency: 'asc' }, { sequence: 'asc' }] });
  const problems = [];
  let previous = null;
  for (const row of rows) {
    const sameChain = previous && previous.userId === row.userId && previous.currency === row.currency;
    const expectedSequence = sameChain ? previous.sequence + 1 : 1;
    const expectedBefore = sameChain ? previous.afterBalance : new Prisma.Decimal(0);
    if (row.sequence !== expectedSequence) problems.push({ row: row.id, issue: 'sequence gap', got: row.sequence, expectedSequence });
    if (!row.beforeBalance.equals(expectedBefore)) problems.push({ row: row.id, issue: 'before != previous after', before: String(row.beforeBalance), expectedBefore: String(expectedBefore) });
    const delta = row.afterBalance.minus(row.beforeBalance).abs();
    if (!delta.equals(row.amount)) problems.push({ row: row.id, issue: 'after - before != amount' });
    if (row.afterBalance.isNegative()) problems.push({ row: row.id, issue: 'negative balance' });
    previous = row;
  }
  return { rows: rows.length, problems };
}

/**
 * Test-only database seam: every insert into crypto_transactions sleeps first. Requests that read the pending sum before
 * any of them has committed then overlap for certain, so only the wallet row lock (FOR UPDATE) keeps them in line.
 */
async function createSlowInsertTrigger(seconds) {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_slow_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${Number(seconds)}); RETURN NEW; END $$`);
  await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_slow_crypto_insert BEFORE INSERT ON crypto_transactions FOR EACH ROW EXECUTE FUNCTION e2e_slow_insert()');
}
async function dropSlowInsertTrigger() {
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_slow_crypto_insert ON crypto_transactions');
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_slow_insert()');
}

/** The same seam for fiat_transactions: requests that read a limit sum before any of them commits overlap for certain. */
async function createSlowFiatInsertTrigger(seconds) {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_slow_fiat_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${Number(seconds)}); RETURN NEW; END $$`);
  await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_slow_fiat_insert BEFORE INSERT ON fiat_transactions FOR EACH ROW EXECUTE FUNCTION e2e_slow_fiat_insert()');
}
async function dropSlowFiatInsertTrigger() {
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_slow_fiat_insert ON fiat_transactions');
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_slow_fiat_insert()');
}

/** The same seam for crypto_trade_transactions: buys that read the limit sum before any of them commits overlap for certain. */
async function createSlowTradeInsertTrigger(seconds) {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_slow_trade_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${Number(seconds)}); RETURN NEW; END $$`);
  await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_slow_trade_insert BEFORE INSERT ON crypto_trade_transactions FOR EACH ROW EXECUTE FUNCTION e2e_slow_trade_insert()');
}
async function dropSlowTradeInsertTrigger() {
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_slow_trade_insert ON crypto_trade_transactions');
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_slow_trade_insert()');
}

async function balanceOf(userId, currency = 'NGN') {
  const latest = await prisma.fiatBalanceHistory.findFirst({ where: { userId, currency }, orderBy: { sequence: 'desc' } });
  return latest ? latest.afterBalance : new Prisma.Decimal(0);
}

// ---------------------------------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------------------------------
let phoneCounter = 0;
/** The agreement versions the seed leaves in force (platform_settings defaults, B28.1 F6). */
const CURRENT_AGREEMENTS = { termsVersion: '2026-12-01', privacyVersion: '2026-12-01' };
/**
 * A real legacy first name for an e2e username (B28.1 F1: a legacy name part is held to the name rule, so "kycgood_e2e"
 * is no longer a name): its runs of two or more letters, capitalised and space-separated ("kycgood_e2e" -> "Kycgood",
 * "b261_lee" -> "Lee", "alicexe2e" -> "Alicexe"); the first run when every run is a single letter ("l322_e2e" -> "L").
 * Dojah's name tokens (letter runs, single letters dropped) are the same as the username's, so every KYC check that
 * leans on the username keeps its meaning.
 */
function legacyFirstName(username) {
  const runs = username.match(/[a-z]+/gi) ?? [];
  const words = runs.some((run) => run.length > 1) ? runs.filter((run) => run.length > 1) : runs.slice(0, 1);
  if (words.length === 0) throw new Error(`no letters in e2e username ${username}`);
  return words.map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase()).join(' ');
}
/**
 * Signs a customer up, in and (by default) verifies the phone. `username` names the e2e account (email); the sign-up is
 * the legacy payload (firstName = legacyFirstName(username), lastName 'Tester', the username chosen), or with `fullName`
 * the D-013 one (fullName and the current agreement versions: the server generates the username, returned as `username`;
 * `extra` adds or overrides fields). `legacyName` replaces the legacy firstName/lastName. `verifiedAs` (a full name)
 * marks the identity verified with that KYC name, the minimum D-019 requires before a buy, a buy quote, a virtual
 * account or a mobile money link or payout; the KYC tier and level are left alone, so limit checks keep their meaning.
 */
async function signUpAndIn(username, countryId, { userAgent = USER_AGENT, verifyPhone = true, fullName, legacyName, extra = {}, verifiedAs } = {}) {
  phoneCounter += 1;
  const email = `${username}@e2e.tencoinx.test`;
  const phone = `23480${String(10_000_000 + phoneCounter)}`;
  const name = fullName === undefined
    ? { firstName: legacyFirstName(username), lastName: 'Tester', ...legacyName, username }
    : { fullName, ...CURRENT_AGREEMENTS };
  const signup = await api('POST', '/auth/signup', {
    userAgent,
    body: { country_id: countryId, ...name, email, phone, password: PASSWORD, confirmPassword: PASSWORD, pin: PIN, confirmPin: PIN, ...extra },
  });
  if (signup.status !== 201) throw new Error(`signup ${username} failed: ${util.inspect(signup.body)}`);
  const session = await signIn(email, userAgent);
  if (!session.token) throw new Error(`sign-in ${username} failed: ${util.inspect(session)}`);
  if (verifyPhone) {
    const request = await api('POST', '/profile/phone-number/otp', { token: session.token, userAgent, body: { phoneNumber: phone } });
    if (request.status >= 300) throw new Error(`phone otp ${username}: ${util.inspect(request.body)}`);
    const verify = await api('POST', '/profile/phone-number/verify', { token: session.token, userAgent, body: { code: smsCodes.get(phone) } });
    if (verify.status >= 300) throw new Error(`phone verify ${username}: ${util.inspect(verify.body)}`);
  }
  if (verifiedAs !== undefined) {
    await prisma.userProfile.update({ where: { userId: session.userId }, data: { identityVerified: true, ...kycNameColsOf(verifiedAs) } });
  }
  return { ...session, email, phone, username: signup.body.user.username, signupUser: signup.body.user };
}

async function signIn(email, userAgent = USER_AGENT) {
  const signin = await api('POST', '/auth/signin', { userAgent, body: { email, password: PASSWORD } });
  if (signin.status !== 200) return { status: signin.status, body: signin.body };
  const verify = await api('POST', '/auth/signin/verify', { userAgent, body: { userId: signin.body.userId, code: signInCodes.get(email) } });
  if (verify.status !== 200) return { status: verify.status, body: verify.body };
  if (process.env.E2E_DEBUG) print(util.inspect(verify.body));
  return { status: 200, token: verify.body.accessToken, userId: signin.body.userId };
}

/** Asks for a password reset and waits for the code, which is mailed after the answer (B258). */
async function forgotPassword(email) {
  signInCodes.delete(email);
  const answer = await api('POST', '/auth/forgot-password', { body: { email } });
  await waitFor(() => signInCodes.has(email));
  return answer;
}

async function addPayoutAccount(userId, currency = 'NGN') {
  const method = await prisma.paymentMethod.findFirstOrThrow();
  // B110: a bank withdrawal pays only an account in the customer's verified (KYC) name. A fixture account is
  // 'E2E Tester', so a customer with no verified name gets that one; one who has a verified name keeps it. B28.2: bank
  // payouts read the verified identity by the one rule (the flag and the parts, requireVerifiedIdentity), so the
  // fixture marks the identity verified with it.
  await prisma.userProfile.updateMany({ where: { userId, identityVerifiedName: null }, data: { identityVerified: true, ...kycNameColsOf('E2E Tester') } });
  return prisma.payoutAccount.create({
    data: { userId, paymentMethodId: method.id, accountName: 'E2E Tester', accountNumber: '0123456789', bankName: 'Test Bank', bankCode: '058', currencyCode: currency, countryCode: 'NG', isVerified: true, isDefault: true },
  });
}

// Seven digits: a six-digit id in a log line reads as a one-time code to the privacy checks.
let chargeCounter = 9_000_000;
/** `settled`: Flutterwave's amount_settled (default: the whole amount, no fee); 'omit' leaves it out. */
/** Puts a charge in the Flutterwave stub, as verify will answer it; returns its id. */
function stubCharge(email, amount, { status = 'successful', currency = 'NGN', settled = amount, paymentType = 'bank_transfer' } = {}) {
  const id = chargeCounter++;
  flw.charges.set(String(id), {
    id, tx_ref: `va-${id}`, flw_ref: `FLW-MOCK-${id}`, amount, currency, status, payment_type: paymentType,
    customer: { email }, processor_response: 'Approved', narration: 'Deposit\u0000 with NUL',
    ...(settled === 'omit' ? {} : { amount_settled: settled }),
  });
  return id;
}
/** A signed charge.completed webhook naming `id`; the body's other facts are deliberately wrong. */
function deliverCharge(id) {
  return flutterwaveWebhook({ event: 'charge.completed', 'event.type': 'BANK_TRANSFER_TRANSACTION', data: { id, amount: 99_999_999, customer: { email: 'attacker@evil.test' } }, meta_data: { originatorname: 'Payer\u0000 Name' } });
}
async function deposit(email, amount, options = {}) {
  const id = stubCharge(email, amount, options);
  const response = await deliverCharge(id);
  return { id, reference: `FLW-MOCK-${id}`, response };
}

// ---------------------------------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The OpenXSwitch deposit harness the B2.3 and B2.4 sections share: chain lists, provider views per scenario (transactions
 * by id, balance lines, what our side did), customers with wallets sharing one EVM wallet id, and row readers.
 */
function oxsDepositHarness() {
  const { refreshDepositBalance, BalanceNotListedYet } = dist('modules/crypto/lib/crypto-balance-refresh');
  const { buildChainIndex } = dist('modules/crypto/wallets/openxswitch/openxswitch-chains');
  const { compareChains } = dist('modules/crypto/wallets/chain-index');
  const quiet = { log() {}, warn() {}, error() {} };
  // The L-3 shape: chain "bsc" is named "BNB Smart Chain", chain "bep20" is named "BSC" (the reviewer's probes).
  const L3_LIST = [{ symbol: 'USDT', blockchains: [{ slug: 'bsc', name: 'BNB Smart Chain' }, { slug: 'bep20', name: 'BSC' }] }];
  // OpenXSwitch's own docs shape: a testnet sharing the mainnet's display name.
  const ETH_LIST = [{ symbol: 'ETH', blockchains: [{ slug: 'ethereum', name: 'Ethereum' }, { slug: 'ethereum-sepolia', name: 'Ethereum' }] }];
  const TRON_LIST = [{ symbol: 'USDT', blockchains: [{ slug: 'tron', name: 'Tron' }, { slug: 'bitcoin', name: 'Bitcoin' }] }];
  const EVM_LIST = [{ symbol: 'USDT', blockchains: [{ slug: 'probe-eth', name: 'Ethereum' }, { slug: 'probe-bsc', name: 'BNB Smart Chain' }] }];
  const chainsOf = (list) => {
    const chains = new OpenXSwitchChains({ getSupportTokensWithBlockchain: async () => list });
    chains.logger = quiet;
    return chains;
  };
  const tag = () => randomUUID().slice(0, 8);
  const incoming = (walletId, blockchain, overrides = {}) => ({
    id: `oxs-b23-${randomUUID()}`, refId: 'ref-b23', idempotencyKey: null, walletId, txType: 'incoming', status: 'success',
    tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain,
    amount: { formatted: '77', raw: '77000000' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID().replace(/-/g, '')}`,
    confirmation: '12', confirmed: true, confirmedAt: '2026-07-02T10:00:00.000Z', ...overrides,
  });
  const balanceLine = (walletId, blockchain, formatted, updatedAt, symbol = 'USDT') => ({ walletId, token: { symbol, blockchain, decimals: 6 }, amount: { formatted, raw: '1' }, environment: 'test', createdAt: updatedAt, updatedAt });
  // One provider view per scenario: OpenXSwitch's transactions by id and its balance lines, with what our side did.
  const scenario = (list) => {
    const s = { chains: chainsOf(list), txs: new Map(), lines: [], notes: [], refreshes: [], logs: [] };
    s.deps = (db = prisma) => ({
      prisma: db,
      logger: { log() {}, warn: (m) => s.logs.push(String(m)), error: (m) => s.logs.push(String(m)) },
      notifications: { notify: async (event) => { s.notes.push(event); } },
      balanceRefresh: { request: async (id) => { s.refreshes.push(id); } },
      provider: new OpenXSwitchProvider({ getTransaction: async (id) => s.txs.get(id), getWalletTokenBalances: async () => s.lines }, s.chains),
    });
    s.deliver = (tx, db = prisma, method = 'wallets:deposit.success') => {
      s.txs.set(tx.id, { ...tx });
      return handleWalletWebhook(s.deps(db), { method, params: { id: tx.id } }).then((ok) => ({ status: 200, message: ok.message }), (error) => ({ status: error?.status ?? 500, message: error?.message }));
    };
    return s;
  };
  const customer = async (name) => {
    const user = await signUpAndIn(name, 'ng_ngn');
    return { ...user, walletId: `oxs-wallet-b23-${tag()}` };
  };
  const walletOn = (user, chain, protocol = 'EVM') => prisma.cryptoWallet.create({ data: { userId: user.userId, refId: `ref-${user.walletId}`, walletId: user.walletId, chain, protocol, address: `0x${user.walletId}` } });
  const rowsOf = (tx) => prisma.cryptoTransaction.findMany({ where: { providerTransactionId: tx.id } });
  const parkedOf = (tx) => prisma.unmatchedDeposit.findMany({ where: { providerTransactionId: tx.id } });
  const linesOf = (user) => prisma.cryptoWalletAsset.findMany({ where: { userId: user.userId } });
  return { refreshDepositBalance, BalanceNotListedYet, buildChainIndex, compareChains, quiet, L3_LIST, ETH_LIST, TRON_LIST, EVM_LIST, chainsOf, tag, incoming, balanceLine, scenario, customer, walletOn, rowsOf, parkedOf, linesOf };
}

async function main() {
  await redis.flushdb();
  await boot();
  await dropSlowInsertTrigger(); // in case an earlier run died inside the wallet-lock check
  await dropSlowFiatInsertTrigger();
  await dropSlowTradeInsertTrigger();
  await dropFailingLedgerTrigger();
  await dropFailingCommitTrigger();
  await resetDatabase();
  await seed();
  // The cache is filled at startup, before the seed: without this it holds the previous run's countries, or none.
  await app.get(CountryPaymentConfigService).refreshCache();

  let alice; let bob; let carol; let dave; let erin;

  await section('Sign-up, sign-in, and two customers with the same user agent', async () => {
    alice = await signUpAndIn('alice_e2e', 'ng_ngn');
    check('alice signs up, signs in and verifies her phone', alice.token);
    bob = await signUpAndIn('bob_e2e', 'ng_ngn');
    check('bob, on the same user agent as alice, signs in (UserDevice unique per user)', bob.token, bob);
    const devices = await prisma.userDevice.findMany({ where: { userId: { in: [alice.userId, bob.userId] } } });
    check('each user has their own device row for the shared agent', devices.length === 2 && devices[0].deviceId === devices[1].deviceId, devices.map((d) => d.userId));
    const again = await signIn(alice.email);
    check('alice signs in again on the same device', again.status === 200 && (await prisma.userDevice.count({ where: { userId: alice.userId } })) === 1);
    carol = await signUpAndIn('carol_e2e', 'gh_ghs', { verifiedAs: 'E2E Tester' });
    dave = await signUpAndIn('dave_e2e', 'ci_xof');
    erin = await signUpAndIn('alicexe2e', 'ng_ngn');
    const wrong = await api('POST', '/auth/signin', { body: { email: alice.email, password: 'Wrong-password-1' } });
    check('a wrong password is refused', wrong.status === 401 || wrong.status === 400, wrong);
  });

  await section('Recipient lookup treats "_" and "%" literally', async () => {
    const find = (query, searchBy = 'username') => api('POST', '/pay/send/find-recipient', { token: bob.token, body: { searchBy, query } });
    const exact = await find('alice_e2e');
    check('exact username finds alice', exact.status === 200 && exact.body.data.id === alice.userId, exact);
    const percent = await find('alice%e2e');
    check('"%" is not a wildcard', percent.status === 404, percent);
    const onlyPercent = await find('%%');
    check('"%%" matches nobody', onlyPercent.status === 404, onlyPercent);
    const underscore = await api('POST', '/pay/send/find-recipient', { token: alice.token, body: { searchBy: 'username', query: 'alice_e2e' } });
    check('"_" does not match "alicexe2e" for alice (self excluded, no wildcard match)', underscore.status === 404, underscore);
    const emailLookup = await find('ALICE_E2E@e2e.tencoinx.test', 'email');
    check('email lookup is case-insensitive and exact', emailLookup.status === 200 && emailLookup.body.data.id === alice.userId, emailLookup);

    // M1 (B39): the send screen gets what it shows, never the recipient's contact details, whatever the search was by.
    const byPhone = await find(alice.phone, 'phone');
    const shown = [exact, emailLookup, byPhone].map((r) => r.body?.data ?? {});
    const leaked = shown.filter((d) => 'email' in d || 'phone' in d || JSON.stringify(d).includes(alice.phone) || /@e2e\.tencoinx\.test/i.test(JSON.stringify(d)));
    check('M1: find-recipient returns no email or phone, even when searched by them', byPhone.status === 200 && leaked.length === 0, { leaked, byPhone: byPhone.status });
    const keys = Object.keys(exact.body.data).sort().join(',');
    check('M1: find-recipient keeps every field the app reads (id, uid, username, names, avatar, country, flag, verified, accountType), plus B28.1 F5 verifiedName and B28.3 displayName',
      keys === 'accountType,avatar,countryCode,countryName,currencyCode,currencySymbol,displayName,firstName,flag,id,isVerified,lastName,otherName,uid,username,verifiedName', keys);
  });

  await section('Flutterwave webhook authentication', async () => {
    const payload = { event: 'charge.completed', data: { id: 1 } };
    const missing = await flutterwaveWebhook(payload, null);
    check('missing verif-hash is rejected (401)', missing.status === 401, missing);
    const wrong = await flutterwaveWebhook(payload, 'not-the-hash');
    check('wrong verif-hash is rejected (401)', wrong.status === 401, wrong);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { flutterWaveWebhookSecret: null } });
    const noSecret = await flutterwaveWebhook(payload);
    check('no configured secret fails closed (503)', noSecret.status === 503, noSecret);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { flutterWaveWebhookSecret: SECRETS.flutterWaveWebhookSecret } });
    const ignored = await flutterwaveWebhook({ event: 'subscription.cancelled', data: {} });
    check('an event we do not handle is acknowledged without a data.id (200)', ignored.status === 200, ignored);
    const extraKeys = await flutterwaveWebhook({ event: 'charge.completed', 'event.type': 'X', unknownTopLevel: true, data: { id: 'abc' } });
    check('unknown top-level keys are not refused by validation; a bad id is (400)', extraKeys.status === 400 && !/should not exist/.test(JSON.stringify(extraKeys.body)), extraKeys);
  });

  let firstDeposit;
  await section('Deposits: credited from the verified charge, once', async () => {
    firstDeposit = await deposit(alice.email, 50_000);
    check('signed deposit webhook is accepted', firstDeposit.response.status === 200, firstDeposit.response);
    const row = await prisma.fiatTransaction.findUnique({ where: { reference: firstDeposit.reference } });
    check('amount and owner come from the verified charge, not the body', row && row.userId === alice.userId && row.amount.equals(50_000), row && { userId: row.userId, amount: String(row.amount) });
    check('NULs in provider text are stripped before saving', row && !JSON.stringify(row.metaData).includes('\\u0000') && row.narration === 'Deposit with NUL', row?.narration);
    const replay = await flutterwaveWebhook({ event: 'charge.completed', data: { id: firstDeposit.id } });
    check('a replayed deposit is acknowledged as already processed', replay.status === 200 && replay.body.alreadyProcessed === true, replay);
    const parallel = await Promise.all(Array.from({ length: 5 }, () => flutterwaveWebhook({ event: 'charge.completed', data: { id: firstDeposit.id } })));
    check('parallel replays all answer 200', parallel.every((r) => r.status === 200), parallel.map((r) => r.status));
    check('balance credited exactly once', (await balanceOf(alice.userId)).equals(50_000), String(await balanceOf(alice.userId)));
    const failed = await deposit(bob.email, 7_000, { status: 'failed' });
    check('a non-successful charge is acknowledged but not credited', failed.response.status === 200 && !(await prisma.fiatTransaction.findUnique({ where: { reference: failed.reference } })), failed.response);
    const pending = await deposit(bob.email, 7_000, { status: 'pending' });
    const pendingRecord = await prisma.pendingCharge.findFirst({ where: { providerTransactionId: String(pending.id) } });
    check('M5/B73: a charge that verifies as pending is not credited or parked; it is recorded for the requery and answered 200', pending.response.status === 200 && (await balanceOf(bob.userId)).isZero() && !(await prisma.fiatTransaction.findUnique({ where: { reference: pending.reference } })) && !(await prisma.unmatchedDeposit.findFirst({ where: { providerTransactionId: String(pending.id) } })) && pendingRecord?.status === 'OPEN' && pendingRecord.lastProviderStatus === 'pending', { response: pending.response, pendingRecord });
    const wrongCurrency = await deposit(bob.email, 7_000, { currency: 'GHS' });
    const parkedCurrency = await prisma.unmatchedDeposit.findFirst({ where: { providerTransactionId: String(wrongCurrency.id) } });
    check('B37: a charge in another currency than the wallet is not credited: parked for review, answered 200', wrongCurrency.response.status === 200 && (await balanceOf(bob.userId)).isZero() && parkedCurrency?.reason === 'CURRENCY_MISMATCH' && parkedCurrency.userId === bob.userId && parkedCurrency.customerEmail === null && parkedCurrency.status === 'NEEDS_REVIEW', { response: wrongCurrency.response, parkedCurrency });
  });

  await section('Send money', async () => {
    const send = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '1000.00', pin: PIN, note: 'Lunch split' } });
    check('alice sends 1,000 NGN to bob', send.status === 201, send);
    check('bob receives 1,000', (await balanceOf(bob.userId)).equals(1000));
    const received = await prisma.fiatTransaction.findFirst({ where: { userId: bob.userId, type: 'RECEIVE' } });
    check('the stored recipient transaction holds no PIN or request body', received && received.metaData === null, received?.metaData);
    const wrongPin = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '10', pin: '0000' } });
    check('a wrong PIN is refused', wrongPin.status === 401, wrongPin);
    const numericPin = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '10', pin: 7391 } });
    check('a non-string PIN is refused without a 500', numericPin.status === 400 || numericPin.status === 422, numericPin);
    const threeDecimals = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '10.005', pin: PIN } });
    check('an amount with more than two decimals is refused, not rounded', threeDecimals.status === 400, threeDecimals);
    const crossCurrency = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: carol.userId, amount: '100', pin: PIN } });
    check('a send to a GHS wallet is refused with a clear message', crossCurrency.status === 400 && /GHS/.test(crossCurrency.body.message), crossCurrency);
    const self = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: alice.userId, amount: '100', pin: PIN } });
    check('a send to yourself is refused', self.status === 400, self);
    const tooMuch = await api('POST', '/pay/send', { token: bob.token, body: { receiverId: alice.userId, amount: '5000', pin: PIN } });
    check('a send above the balance is refused and changes nothing', tooMuch.status === 400 && (await balanceOf(bob.userId)).equals(1000), tooMuch);
  });

  await section('20 parallel sends, in both directions, never overdraw', async () => {
    // bob has 1,000. 20 sends of 100 from bob to alice and 20 of 50 from alice to bob at once.
    const bobBefore = await balanceOf(bob.userId);
    const aliceBefore = await balanceOf(alice.userId);
    const sends = [
      ...Array.from({ length: 20 }, () => api('POST', '/pay/send', { token: bob.token, body: { receiverId: alice.userId, amount: '100', pin: PIN } })),
      ...Array.from({ length: 20 }, () => api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '50', pin: PIN } })),
    ];
    const outcomes = await Promise.all(sends);
    const statuses = outcomes.map((r) => r.status);
    check('every request answers 201 or a clean 400 (no 500, no deadlock)', statuses.every((s) => s === 201 || s === 400), statuses);
    const bobSent = outcomes.slice(0, 20).filter((r) => r.status === 201).length;
    const aliceSent = outcomes.slice(20).filter((r) => r.status === 201).length;
    const bobAfter = await balanceOf(bob.userId);
    const aliceAfter = await balanceOf(alice.userId);
    check('balances equal the sum of the successful sends', bobAfter.equals(bobBefore.minus(bobSent * 100).plus(aliceSent * 50)) && aliceAfter.equals(aliceBefore.plus(bobSent * 100).minus(aliceSent * 50)), { bobSent, aliceSent, bob: String(bobAfter), alice: String(aliceAfter) });
    const ledger = await ledgerViolations();
    check('every ledger row: beforeBalance = previous afterBalance, no gaps, never negative', ledger.problems.length === 0, ledger.problems.slice(0, 5));
  });

  let payout;
  await section('Fiat withdrawals: debit first, then pay out', async () => {
    payout = await addPayoutAccount(alice.userId);
    await resetLimits();
    flw.payoutMode = 'accept';
    const before = await balanceOf(alice.userId);
    const ok = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '2000', payoutAccountId: payout.id, pin: PIN } });
    check('a withdrawal is accepted', ok.status === 201, ok);
    const withdrawal = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('it is PROCESSING with amount and 1.5% fee held', withdrawal?.status === 'PROCESSING' && (await balanceOf(alice.userId)).equals(before.minus(2030)), { status: withdrawal?.status, balance: String(await balanceOf(alice.userId)) });
    check('the payout used the withdrawal reference', flw.payoutCalls.at(-1)?.reference === withdrawal?.reference);
    const transferId = withdrawal?.providerTransactionId;

    const pending = flw.transfers.get(transferId);
    pending.status = 'PENDING';
    const pendingHook = await flutterwaveWebhook({ event: 'transfer.completed', data: { id: Number(transferId), status: 'SUCCESSFUL' } });
    const afterPending = await prisma.fiatTransaction.findUnique({ where: { id: withdrawal.id } });
    check('a PENDING transfer (whatever the body says) changes nothing', pendingHook.status === 200 && afterPending.status === 'PROCESSING', { pendingHook, status: afterPending.status });

    pending.amount = 1999;
    const mismatch = await flutterwaveWebhook({ event: 'transfer.completed', data: { id: Number(transferId) } });
    check('a transfer whose amount differs from the withdrawal is rejected', mismatch.status === 400, mismatch);
    pending.amount = 2000;

    pending.status = 'SUCCESSFUL';
    const done = await flutterwaveWebhook({ event: 'transfer.completed', data: { id: Number(transferId) } });
    const completed = await prisma.fiatTransaction.findUnique({ where: { id: withdrawal.id } });
    check('a SUCCESSFUL transfer completes the withdrawal', done.status === 200 && completed.status === 'COMPLETED', { done, status: completed.status });
    pending.status = 'FAILED';
    const lateFail = await flutterwaveWebhook({ event: 'transfer.completed', data: { id: Number(transferId) } });
    check('a later FAILED for a completed withdrawal refunds nothing', lateFail.status === 200 && (await prisma.fiatBalanceHistory.count({ where: { transactionId: withdrawal.id } })) === 1, lateFail);
  });

  await section('Fiat withdrawal: rejection refunds once, timeout stays PROCESSING', async () => {
    await resetLimits();
    flw.payoutMode = 'reject';
    const before = await balanceOf(alice.userId);
    const rejected = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1500', payoutAccountId: payout.id, pin: PIN } });
    const rejectedRow = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('a definite refusal is reported to the customer (400)', rejected.status === 400, rejected);
    check('the refused withdrawal is FAILED and refunded exactly once', rejectedRow.status === 'FAILED' && (await prisma.fiatBalanceHistory.count({ where: { transactionId: rejectedRow.id } })) === 2 && (await balanceOf(alice.userId)).equals(before), { status: rejectedRow.status, balance: String(await balanceOf(alice.userId)) });

    await resetLimits();
    flw.payoutMode = 'timeout';
    const timedOut = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1500', payoutAccountId: payout.id, pin: PIN } });
    const timedOutRow = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('a provider timeout answers 201 and stays PROCESSING with the money held', timedOut.status === 201 && timedOutRow.status === 'PROCESSING' && (await balanceOf(alice.userId)).equals(before.minus('1522.50')), { timedOut, status: timedOutRow.status });

    await resetLimits();
    flw.payoutMode = 'gateway';
    const gateway = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1000', payoutAccountId: payout.id, pin: PIN } });
    const gatewayRow = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('a 502 from a proxy is unclear: stays PROCESSING', gateway.status === 201 && gatewayRow.status === 'PROCESSING', { gateway, status: gatewayRow.status });

    // 408, 409 and 425 do not prove Flutterwave refused the payout, even with its own { status: 'error' } body.
    flw.payoutMode = 'status';
    for (const httpStatus of [408, 409, 425]) {
      await resetLimits();
      flw.payoutStatus = httpStatus;
      const heldBefore = await balanceOf(alice.userId);
      const unclear = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1000', payoutAccountId: payout.id, pin: PIN } });
      const unclearRow = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
      const entries = await prisma.fiatBalanceHistory.count({ where: { transactionId: unclearRow.id } });
      const heldAfter = await balanceOf(alice.userId);
      check(`a Flutterwave ${httpStatus} is unclear: 201, PROCESSING, 1,015 held, no refund`, unclear.status === 201 && unclearRow.status === 'PROCESSING' && entries === 1 && heldAfter.equals(heldBefore.minus(1015)), { unclear, status: unclearRow.status, entries, before: String(heldBefore), after: String(heldAfter) });
    }

    // The provider later reports the timed-out payout as failed: refund once, even when delivered several times at once.
    flw.transfers.set('88001', { id: 88001, reference: timedOutRow.reference, amount: 1500, currency: 'NGN', status: 'FAILED', complete_message: 'DISBURSE FAILED: Insufficient funds' });
    const hooks = await Promise.all(Array.from({ length: 5 }, () => flutterwaveWebhook({ event: 'transfer.completed', data: { id: 88001 } })));
    const refunds = await prisma.fiatBalanceHistory.count({ where: { transactionId: timedOutRow.id, transactionSource: 'WITHDRAW' } });
    check('five parallel FAILED webhooks refund exactly once', hooks.every((h) => h.status === 200) && refunds === 2, { statuses: hooks.map((h) => h.status), refunds });
    flw.payoutMode = 'accept';
  });

  await section('20 parallel withdrawals never overdraw', async () => {
    await resetLimits();
    flw.payoutMode = 'accept';
    const balance = await balanceOf(alice.userId);
    const each = new Prisma.Decimal(balance).dividedBy(8).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => api('POST', '/pay/withdraw', { token: alice.token, body: { amount: each.toFixed(2), payoutAccountId: payout.id, pin: PIN } })));
    const statuses = outcomes.map((r) => r.status);
    const accepted = statuses.filter((s) => s === 201).length;
    check('no 500s', statuses.every((s) => s < 500), statuses);
    check('the balance never goes negative', !(await balanceOf(alice.userId)).isNegative(), String(await balanceOf(alice.userId)));
    check('at most what the balance covers was accepted (fee included)', accepted <= 7, { accepted, each: String(each) });
    check('the 2-minute limit is atomic: exactly 1 of 20 parallel withdrawals passes, 19 get 429', accepted === 1 && statuses.filter((st) => st === 429).length === 19, statuses);
    const ledger = await ledgerViolations();
    check('ledger chains are intact after parallel withdrawals', ledger.problems.length === 0, ledger.problems.slice(0, 5));
  });

  await section('Fiat history search and summary', async () => {
    const all = await api('GET', '/pay/transactions?limit=100', { token: alice.token });
    check('history loads', all.status === 200 && all.body.data.items.length > 0, all.status);
    const search = await api('GET', '/pay/transactions?search=FLW-MOCK', { token: alice.token });
    check('search on reference works', search.status === 200 && search.body.data.items.length === 1, search.body?.data?.items?.length);
    const byLabel = await api('GET', '/pay/transactions?search=bob_e2e', { token: alice.token });
    check('search on counterparty label works', byLabel.status === 200 && byLabel.body.data.items.length > 0, byLabel.status);
    const percent = await api('GET', `/pay/transactions?search=${encodeURIComponent('%')}`, { token: alice.token });
    check('"%" in search is literal', percent.status === 200 && percent.body.data.items.length === 0, percent.body?.data?.items?.length);
    const underscore = await api('GET', `/pay/transactions?search=${encodeURIComponent('FLW_MOCK')}`, { token: alice.token });
    check('"_" in search is literal (does not match "FLW-MOCK")', underscore.status === 200 && underscore.body.data.items.length === 0, underscore.body?.data?.items?.length);
    const nul = await api('GET', `/pay/transactions?search=${encodeURIComponent('a\u0000b')}`, { token: alice.token });
    check('a NUL in the search box is a 422, not a 500', nul.status === 422, nul);
    const summary = all.body.data.analytics;
    const outgoing = await prisma.fiatTransaction.aggregate({ where: { userId: alice.userId, type: { in: ['WITHDRAW', 'SEND'] }, status: { notIn: ['FAILED', 'CANCELLED'] } }, _sum: { totalAmount: true } });
    check('summary totalSent is a number equal to the exact sum, failed withdrawals excluded', typeof summary.totalSent === 'number' && summary.totalSent === outgoing._sum.totalAmount.toNumber(), { summary, expected: String(outgoing._sum.totalAmount) });
  });

  await section('Limits come from the customer\'s own country config', async () => {
    const payoutD = await addPayoutAccount(dave.userId, 'XOF');
    const tooSmall = await api('POST', '/pay/withdraw', { token: dave.token, body: { amount: '1000', payoutAccountId: payoutD.id, pin: PIN } });
    check('an Ivorian XOF customer gets the CI minimum (7,500), not Senegal\'s', tooSmall.status === 400 && /7,500/.test(tooSmall.body.message), tooSmall);
    const country = await api('GET', '/kyc/country', { token: dave.token });
    check('KYC country is Côte d\'Ivoire', country.status === 200 && country.body.data.code === 'CI', country.body);
  });

  await section('Mobile money withdrawals pay whole units only', async () => {
    // B46: the payout amount is the Decimal debited, sent exactly or refused (unsent, refunded); never rounded or floated.
    const flwService = app.get(FlutterWaveService);
    const refusedWith = (amount, type) => { try { flwService.toTransferAmount(new Prisma.Decimal(amount), type); return null; } catch (error) { return error.message; } };
    check('B46: toTransferAmount refuses a fractional mobile money amount instead of rounding it (100.5)', /whole amount/.test(refusedWith('100.5', 'mobile_money') ?? ''), refusedWith('100.5', 'mobile_money'));
    check('B46: toTransferAmount refuses more than 2 decimals instead of rounding (100.555)', /Invalid payout amount/.test(refusedWith('100.555', 'bank_transfer') ?? ''));
    check('B46: toTransferAmount sends a bank amount exactly (100.5, 0.1, 12345678901.23)', flwService.toTransferAmount(new Prisma.Decimal('100.5'), 'bank_transfer') === 100.5 && flwService.toTransferAmount(new Prisma.Decimal('0.1'), 'bank_transfer') === 0.1 && flwService.toTransferAmount(new Prisma.Decimal('12345678901.23'), 'bank_transfer') === 12345678901.23);

    const ghsDeposit = await deposit(carol.email, 1_000, { currency: 'GHS' });
    check('carol has a 1,000 GHS balance', ghsDeposit.response.status === 200 && (await balanceOf(carol.userId, 'GHS')).equals(1000), ghsDeposit.response);
    const method = await prisma.paymentMethod.findFirstOrThrow();
    const momo = await prisma.payoutAccount.create({
      data: { userId: carol.userId, paymentMethodId: method.id, methodType: 'MOBILE_MONEY', accountName: 'Carol Tester', accountNumber: '233241234567', bankName: 'MTN', currencyCode: 'GHS', countryCode: 'GH', isVerified: true, isDefault: true },
    });
    flw.payoutMode = 'accept';
    const callsBefore = flw.directTransferCalls.length;

    await resetLimits();
    const fractional = await api('POST', '/pay/withdraw', { token: carol.token, body: { amount: '100.50', payoutAccountId: momo.id, pin: PIN } });
    const fractionalRows = await prisma.fiatTransaction.count({ where: { userId: carol.userId, type: 'WITHDRAW' } });
    check('a fractional mobile money withdrawal is refused (400), nothing debited or sent', fractional.status === 400 && /whole amount/i.test(fractional.body.message) && fractionalRows === 0 && (await balanceOf(carol.userId, 'GHS')).equals(1000) && flw.directTransferCalls.length === callsBefore, { fractional, fractionalRows, calls: flw.directTransferCalls.length - callsBefore });

    await resetLimits();
    const whole = await api('POST', '/pay/withdraw', { token: carol.token, body: { amount: '100', payoutAccountId: momo.id, pin: PIN } });
    const wholeRow = await prisma.fiatTransaction.findFirst({ where: { userId: carol.userId, type: 'WITHDRAW' } });
    const paid = flw.directTransferCalls.at(-1)?.payment_instruction?.amount?.value;
    check('a whole mobile money withdrawal pays exactly the amount debited (100, fee 1.50)', whole.status === 201 && wholeRow?.amount.equals(100) && paid === 100 && (await balanceOf(carol.userId, 'GHS')).equals('898.5'), { whole, paid, balance: String(await balanceOf(carol.userId, 'GHS')) });
  });

  await section('Platform settings, KYC tiers, rates', async () => {
    const settings = await api('GET', '/platform/settings');
    const text = JSON.stringify(settings.body);
    check('platform settings load', settings.status === 200 && settings.body.data.fiatWithdrawalsEnabled === true, settings.status);
    check('platform settings expose no key or secret', !Object.values(SECRETS).some((secret) => text.includes(secret)) && !/secret|privateKey|apiKey/i.test(text), text.slice(0, 300));
    const tiers = await api('GET', '/platform/kyc-tier-rules/ng_ngn');
    check('KYC tiers for Nigeria load', tiers.status === 200 && JSON.stringify(tiers.body).includes('Tier 1'), tiers.status);
    const rate = await api('GET', '/rates/NGN');
    check('NGN rate loads from the stored rate', rate.status === 200 && Number(rate.body.data.sell) === 1580.25, rate.body);
    const me = await api('GET', '/user/me', { token: alice.token });
    check('/user/me exposes no key', me.status === 200 && !Object.values(SECRETS).some((secret) => JSON.stringify(me.body).includes(secret)), me.status);
  });

  await section('Timestamps round-trip in UTC', async () => {
    const [{ TimeZone }] = await prisma.$queryRaw`SHOW TimeZone`;
    check('app database sessions run in UTC', TimeZone === 'UTC' || TimeZone === 'Etc/UTC', TimeZone);
    const instant = new Date('2027-03-28T00:30:00.123Z'); // newest notification; a DST change in Europe
    const note = await prisma.notification.create({ data: { userId: alice.userId, type: 'GENERAL', title: 'utc', body: 'utc', createdAt: instant } });
    const [{ epoch }] = await prisma.$queryRaw`SELECT extract(epoch from created_at)::text AS epoch FROM notifications WHERE id = ${note.id}::uuid`;
    check('a stored instant is the same instant in SQL', Math.round(Number(epoch) * 1000) === instant.getTime(), { epoch, expected: instant.getTime() / 1000 });
    const list = await api('GET', '/profile/notifications', { token: alice.token });
    const fromApi = JSON.stringify(list.body).match(/2027-03-28T00:30:00\.123Z/);
    check('the API returns it as the same ISO instant with Z', list.status === 200 && fromApi, list.status);
  });

  let wallet;
  await section('Crypto withdrawals: amounts, balance holds, idempotency', async () => {
    wallet = await prisma.cryptoWallet.create({ data: { userId: alice.userId, refId: 'ref', walletId: 'oxs-wallet-alice', chain: 'tron', protocol: 'TRC20', address: 'TAliceAddress' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: alice.userId, cryptoWalletId: wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '100', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
    const withdraw = (amount, idempotencyKey = randomUUID()) => api('POST', '/crypto/withdraw', { token: alice.token, body: { idempotencyKey, token: 'USDT', chain: 'tron', address: 'TDestination', amount, pin: PIN } });
    for (const bad of ['-1', '0', 'abc', '', '1e400', 'NaN', '0.0000001', '101']) {
      await resetLimits();
      const response = await withdraw(bad);
      check(`crypto amount "${bad}" is refused cleanly`, response.status === 400 || response.status === 422, response);
    }
    check('no bad amount reached the provider', oxs.withdrawCalls.length === 0, oxs.withdrawCalls.length);

    await resetLimits();
    oxs.withdrawDelayMs = 100;
    const key = randomUUID();
    const same = await Promise.all(Array.from({ length: 10 }, () => withdraw('10', key)));
    oxs.withdrawDelayMs = 0;
    const rowsForKey = await prisma.cryptoTransaction.count({ where: { userId: alice.userId, idempotencyKey: key } });
    check('the same idempotency key sent 10 times at once pays out once', oxs.withdrawCalls.length === 1 && rowsForKey === 1, { calls: oxs.withdrawCalls.length, rowsForKey, statuses: same.map((r) => r.status) });
    // B66: a duplicate replays the first answer (201) once the first is recorded; before that the slot answers 429. Never a 500.
    check('B66: the duplicates replay the first answer or wait their turn, never a 500', same.every((r) => r.status === 201 || r.status === 429) && same.some((r) => r.status === 201), same.map((r) => r.status));
    const sentKey = oxs.withdrawCalls[0]?.idempotencyKey;
    const row = await prisma.cryptoTransaction.findFirst({ where: { idempotencyKey: key } });
    check('our own row id, not the app\'s key, is sent to OpenXSwitch', sentKey === row?.id && sentKey !== key, { sentKey, rowId: row?.id });

    const pendingHeld = async () => (await prisma.cryptoTransaction.aggregate({ where: { cryptoWalletId: wallet.id, type: 'WITHDRAW', status: 'pending' }, _sum: { amount: true } }))._sum.amount ?? new Prisma.Decimal(0);
    const accepted = (responses) => responses.filter((r) => r.status === 201 || r.status === 200).length;

    // The 2-minute rate limiter is bypassed: it would let one request through and hide a missing pending-withdrawal hold.
    const heldBefore = await pendingHeld();
    const parallel = await withPatched(WithdrawalRateLimitService.prototype, 'claim', allowEveryWithdrawal, () => Promise.all(Array.from({ length: 20 }, () => withdraw('20'))));
    const heldAfter = await pendingHeld();
    check('with 100 available and 10 already held, 20 parallel withdrawals of 20: exactly 4 accepted, 90 held', heldBefore.equals(10) && accepted(parallel) === 4 && heldAfter.equals(90) && parallel.every((r) => r.status < 500), { heldBefore: String(heldBefore), accepted: accepted(parallel), held: String(heldAfter), statuses: parallel.map((r) => r.status) });

    // Make the requests meet inside the balance check. The PIN hash is skipped so they arrive together, and each insert
    // sleeps 100ms so every unlocked reader would see the same pending sum. Only FOR UPDATE on the wallet row stops that.
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '190' } }); // 100 available
    await createSlowInsertTrigger(0.1);
    let simultaneous;
    try {
      simultaneous = await withPatched(WithdrawalRateLimitService.prototype, 'claim', allowEveryWithdrawal, () =>
        withPatched(UserPinGuard.prototype, 'canActivate', async () => true, () => Promise.all(Array.from({ length: 20 }, () => withdraw('20')))));
    } finally {
      await dropSlowInsertTrigger();
    }
    const heldLocked = await pendingHeld();
    check('20 withdrawals meeting at the balance check: the wallet lock lets exactly 5 through, 190 held, no 500', accepted(simultaneous) === 5 && heldLocked.equals(190) && simultaneous.every((r) => r.status < 500), { accepted: accepted(simultaneous), held: String(heldLocked), statuses: simultaneous.map((r) => r.status) });

    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '1000' } });
    await resetLimits();
    oxs.withdrawMode = 'reject';
    const refusedKey = randomUUID();
    const refused = await withdraw('5', refusedKey);
    const refusedRow = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId }, orderBy: { createdAt: 'desc' } });
    check('a provider refusal is shown, recorded as failed, and frees the key', refused.status === 400 && refusedRow.status === 'failed' && refusedRow.idempotencyKey === null, { refused, status: refusedRow.status });
    await resetLimits();
    oxs.withdrawMode = 'accept';
    const retried = await withdraw('5', refusedKey);
    check('the customer can retry with the same key after a refusal', retried.status === 201 || retried.status === 200, retried);

    await resetLimits();
    oxs.withdrawMode = 'timeout';
    const unclear = await withdraw('5');
    const unclearRow = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId }, orderBy: { createdAt: 'desc' } });
    check('an unclear provider answer leaves the withdrawal pending, amount held', (unclear.status === 201 || unclear.status === 200) && unclearRow.status === 'pending', { unclear, status: unclearRow.status });

    await resetLimits();
    oxs.withdrawMode = 'config-fails';
    const rowsBeforeConfig = await prisma.cryptoTransaction.count({ where: { userId: alice.userId } });
    const notSent = await withdraw('5');
    check('B62: when the OpenXSwitch keys cannot be read, the withdrawal is refused (503) before anything is held or sent', notSent.status === 503 && (await prisma.cryptoTransaction.count({ where: { userId: alice.userId } })) === rowsBeforeConfig, { notSent });
    oxs.withdrawMode = 'accept';

    // B62: the account is recorded before sending, and a key changed in between stops the send.
    await resetLimits();
    const accountRow = await withdraw('5');
    const recorded = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId }, orderBy: { createdAt: 'desc' } });
    check('B62: a crypto withdrawal records the OpenXSwitch account fingerprint (unknown:<16 hex>) and sends with that key', (accountRow.status === 201 || accountRow.status === 200) && /^unknown:[0-9a-f]{16}$/.test(recorded.providerAccount ?? '') && oxs.withdrawCalls.at(-1)?.authorization === `Bearer ${SECRETS.openxswitchApiKey}`, { provider: recorded.providerAccount });
    await resetLimits();
    const callsBeforeRotation = oxs.withdrawCalls.length;
    const heldBeforeRotation = await pendingHeld();
    const oxsLib = app.get(OpenXSwitchClient, { strict: false });
    const realLibWithdraw = oxsLib.withdrawCrypto;
    const rotated = await withPatched(oxsLib, 'withdrawCrypto', async (payload) => { oxs.apiKey = 'e2e-rotated-openxswitch-key'; return realLibWithdraw.call(oxsLib, payload); }, () => withdraw('5'));
    oxs.apiKey = SECRETS.openxswitchApiKey;
    const rotatedRow = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId }, orderBy: { createdAt: 'desc' } });
    check('B62: keys changed between recording and sending: nothing is sent, the row fails, the hold is released, the key freed', rotated.status === 400 && oxs.withdrawCalls.length === callsBeforeRotation && rotatedRow.status === 'failed' && rotatedRow.idempotencyKey === null && (await pendingHeld()).equals(heldBeforeRotation), { rotated, calls: oxs.withdrawCalls.length - callsBeforeRotation, status: rotatedRow.status });

    // B42: the amount is a plain decimal; Decimal would read 0x10 as 16 and 0b101 as 5.
    await resetLimits();
    const rowsBeforeOdd = await prisma.cryptoTransaction.count({ where: { userId: alice.userId } });
    const odd = await withPatched(WithdrawalRateLimitService.prototype, 'claim', allowEveryWithdrawal, () => Promise.all(['0x10', '0b101', '0o7', '1e1', '-5', ' 5', '5.', '.5', 'Infinity'].map((amount) => withdraw(amount))));
    check('B42: hex, binary, octal, exponent, signed, padded and partial amounts are refused at the boundary (422), nothing recorded', odd.every((r) => r.status === 422) && (await prisma.cryptoTransaction.count({ where: { userId: alice.userId } })) === rowsBeforeOdd, odd.map((r) => r.status));
    const { parsePlainCryptoAmount } = dist('modules/crypto/crypto.service');
    check('B42: the service refuses them too, should the DTO check ever be bypassed', ['0x10', '0b101', '1e1', '-5', 'Infinity', '5.'].every((v) => parsePlainCryptoAmount(v) === null) && parsePlainCryptoAmount('12.5').equals('12.5'));

    // A sign-in from a second device (another user agent) may not move money for 12 hours; the first device still can.
    const secondDevice = await signIn(alice.email, 'TencoinX/2.1 (Android 15; Pixel 9) e2e-second-device');
    check('alice signs in on a second device', secondDevice.status === 200 && (await prisma.userDevice.count({ where: { userId: alice.userId } })) === 2, secondDevice);
    const rowsBefore = await prisma.cryptoTransaction.count({ where: { userId: alice.userId } });
    const callsBefore = oxs.withdrawCalls.length;
    await resetLimits();
    const newDeviceCrypto = await api('POST', '/crypto/withdraw', { token: secondDevice.token, userAgent: 'TencoinX/2.1 (Android 15; Pixel 9) e2e-second-device', body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5', pin: PIN } });
    const newDeviceSend = await api('POST', '/pay/send', { token: secondDevice.token, userAgent: 'TencoinX/2.1 (Android 15; Pixel 9) e2e-second-device', body: { receiverId: bob.userId, amount: '10', pin: PIN } });
    check('the new device is refused a crypto withdrawal and a send (403), nothing recorded or sent', newDeviceCrypto.status === 403 && newDeviceSend.status === 403 && (await prisma.cryptoTransaction.count({ where: { userId: alice.userId } })) === rowsBefore && oxs.withdrawCalls.length === callsBefore, { newDeviceCrypto, newDeviceSend });
    await resetLimits();
    const firstDevice = await withdraw('5');
    check('the first device can still withdraw', firstDevice.status === 201 || firstDevice.status === 200, firstDevice);
  });

  await section('OpenXSwitch webhook: signature, facts from the API only (B36), statuses (B41), deposits once, withdrawals', async () => {
    // The signed body only names the transaction. Every fact comes from the stubbed API (oxs.ledger, oxs.balances); the
    // body below deliberately carries other numbers, so a fact taken from it would show up.
    const event = (id, method = 'wallets:deposit.success', extra = {}) => ({
      requestId: '', method,
      params: {
        id, refId: randomUUID(), txType: 'incoming', status: 'success', amount: { value: '25.5', rawValue: '25500000' },
        wallet: { id: 'oxs-wallet-alice', token: { symbol: 'USDT', blockchain: 'tron', decimals: 6, balance: { value: '999999', rawValue: '1' } } },
        extraFieldFromProvider: { nested: true }, ...extra,
      },
    });
    const apiTx = (overrides = {}) => ({
      id: 'oxs-dep-1', refId: `dep-${randomUUID()}`, idempotencyKey: null, walletId: 'oxs-wallet-alice', txType: 'incoming', status: 'success',
      tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron',
      amount: { formatted: '25.5', raw: '25500000' }, totalAmount: null, totalFee: null, txHash: '0xdeposit1',
      confirmation: '1', confirmed: true, confirmedAt: '2026-06-21T18:24:28.849Z', ...overrides,
    });
    const putTx = (tx) => { const at = oxs.ledger.findIndex((t) => t.id === tx.id); if (at >= 0) oxs.ledger.splice(at, 1); oxs.ledger.push(tx); return tx; };
    const putBalance = (walletId, formatted, updatedAt) => {
      for (let i = oxs.balances.length - 1; i >= 0; i--) if (oxs.balances[i].walletId === walletId) oxs.balances.splice(i, 1);
      oxs.balances.push({ walletId, token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted, raw: '1' }, environment: 'test', createdAt: updatedAt, updatedAt });
    };

    const unsigned = await openxswitchWebhook(event('oxs-dep-1'), { secret: null });
    check('unsigned crypto webhook is rejected (401)', unsigned.status === 401, unsigned);
    const wrong = await openxswitchWebhook(event('oxs-dep-1'), { secret: 'wrong-secret' });
    check('wrongly signed crypto webhook is rejected (401)', wrong.status === 401, wrong);
    const tampered = await openxswitchWebhook(event('oxs-dep-1'), { tamper: (raw) => raw.replace('"25.5"', '"2550"') });
    check('a tampered body is rejected (401)', tampered.status === 401, tampered);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { openxswitchWebhookSecret: null } });
    const noSecret = await openxswitchWebhook(event('oxs-dep-1'));
    check('no configured secret fails closed (503)', noSecret.status === 503, noSecret);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { openxswitchWebhookSecret: SECRETS.openxswitchWebhookSecret } });

    // B36: an unclear re-fetch is never acted on, and is answered non-2xx so OpenXSwitch delivers it again.
    oxs.getFails.set('oxs-dep-timeout', { status: undefined, message: 'timeout of 30000ms exceeded' });
    oxs.getFails.set('oxs-dep-5xx', { status: 503, message: 'upstream unavailable' });
    oxs.getAnswers.set('oxs-dep-garbled', { id: 'oxs-dep-garbled', status: 'success', txType: 'incoming' });
    oxs.getAnswers.set('oxs-dep-swapped', apiTx({ id: 'oxs-dep-someone-else' }));
    const unclear = await Promise.all(['oxs-dep-timeout', 'oxs-dep-5xx', 'oxs-dep-garbled', 'oxs-dep-swapped', 'oxs-dep-unknown-to-api'].map((id) => openxswitchWebhook(event(id))));
    const unclearRows = await prisma.cryptoTransaction.count({ where: { providerTransactionId: { in: ['oxs-dep-timeout', 'oxs-dep-5xx', 'oxs-dep-garbled', 'oxs-dep-swapped', 'oxs-dep-someone-else', 'oxs-dep-unknown-to-api'] } } });
    check('B36: re-fetch timeout, 5xx, unreadable answer, another transaction, or 404: answered 502, nothing recorded', unclear.every((r) => r.status === 502) && unclearRows === 0, unclear.map((r) => r.status));
    const noId = await openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { amount: { value: '1' } } });
    check('B36: a body without a transaction id is refused (400)', noId.status === 400, noId);

    const T0 = '2026-06-20T10:00:00.000Z'; const T1 = '2026-06-21T18:24:29.478Z'; const T2 = '2026-06-23T09:00:00.000Z';
    putTx(apiTx({ status: 'pending', txHash: null, confirmedAt: null }));
    const first = await openxswitchWebhook(event('oxs-dep-1', 'wallets:deposit.pending'));
    const pendingRow = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: 'oxs-dep-1' } });
    check('a pending deposit without txHash is recorded as pending', first.status === 200 && pendingRow?.status === 'pending', first);

    // M4: a successful deposit with no balance line yet is final: recorded (200), the stored balance left alone, and the
    // balance refreshed by a queued job once OpenXSwitch lists it.
    putTx(apiTx());
    const assetBefore = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    const noBalance = await openxswitchWebhook(event('oxs-dep-1'));
    const recordedNoBalance = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: 'oxs-dep-1' } });
    const assetNoBalance = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    check('M4: a successful deposit with no balance line yet is recorded as success (200), the stored balance untouched', noBalance.status === 200 && recordedNoBalance?.status === 'success' && assetNoBalance.balance.equals(assetBefore.balance) && String(assetNoBalance.balanceAsOf?.toISOString()) === String(assetBefore.balanceAsOf?.toISOString()), { noBalance, status: recordedNoBalance?.status, before: String(assetBefore.balance), after: String(assetNoBalance.balance) });

    putBalance('oxs-wallet-alice', '1025.5', T1);
    const refreshed = await waitFor(async () => (await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } })).balance.equals('1025.5'), 15_000);
    check('M4: the queued refresh stores OpenXSwitch\'s balance once it lists the token, with no new event', refreshed === true, String((await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } })).balance));
    const success = await openxswitchWebhook(event('oxs-dep-1', 'wallets:deposit.success', { amount: { value: '99999', rawValue: '1' } }));
    check('the success event is accepted', success.status === 200, success);
    const replays = await Promise.all([openxswitchWebhook(event('oxs-dep-1')), openxswitchWebhook(event('oxs-dep-1')), openxswitchWebhook(event('oxs-dep-1', 'wallets:deposit.pending'))]);
    check('replays, and a late "pending" event (re-fetched as success), answer 200', replays.every((r) => r.status === 200), replays);
    const deposits = await prisma.cryptoTransaction.findMany({ where: { providerTransactionId: 'oxs-dep-1' } });
    check('B36: the deposit is recorded once, as success, with the API amount (25.5), not the body\'s (99999)', deposits.length === 1 && deposits[0].status === 'success' && deposits[0].amount.equals('25.5') && deposits[0].hash === '0xdeposit1', deposits.map((d) => ({ status: d.status, amount: String(d.amount) })));
    const sequentialReplay = await openxswitchWebhook(event('oxs-dep-1'));
    const depositReference = deposits[0]?.reference;
    const auditRows = await prisma.userAuditLog.count({ where: { userId: alice.userId, action: 'CRYPTO_DEPOSIT_RECEIVED', meta: { path: ['reference'], equals: depositReference } } });
    const notices = notifyEvents.filter((n) => n.kind === 'crypto.deposit.credited' && n.cryptoTransactionId === deposits[0]?.id).length;
    check('a success replayed 4 times writes one audit row and sends one notification', sequentialReplay.status === 200 && sequentialReplay.body.message === 'Webhook already processed' && auditRows === 1 && notices === 1, { sequentialReplay: sequentialReplay.body, auditRows, notices });
    const asset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    check('B36: the balance is OpenXSwitch\'s (1025.5), not the body\'s (999999)', asset.balance.equals('1025.5'), String(asset.balance));
    // With a balance line present, a re-fetch that answers with another transaction is still refused.
    oxs.getAnswers.set('oxs-dep-swapped-2', apiTx({ id: 'oxs-dep-other-2', txHash: '0xother2' }));
    const swapped = await openxswitchWebhook(event('oxs-dep-swapped-2'));
    check('B36: an API answer for another transaction than the one named is refused (502), nothing recorded', swapped.status === 502 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: { in: ['oxs-dep-swapped-2', 'oxs-dep-other-2'] } } })) === 0, swapped);
    putTx(apiTx({ id: 'oxs-dep-0', txHash: '0xolder' }));
    putBalance('oxs-wallet-alice', '900', T0);
    await openxswitchWebhook(event('oxs-dep-0'));
    const afterOlder = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    check('an older balance snapshot records its transaction but does not overwrite a newer balance', afterOlder.balance.equals('1025.5') && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-0' } })) === 1, String(afterOlder.balance));

    const foreign = putTx(apiTx({ id: 'oxs-dep-foreign', walletId: 'oxs-wallet-not-ours' }));
    const ignored = await openxswitchWebhook(event(foreign.id));
    check('a transaction on a wallet that is not a customer\'s is acknowledged and ignored (200)', ignored.status === 200 && ignored.body.message === 'Event ignored' && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: foreign.id } })) === 0, ignored);

    // A second customer with a wallet on the same chain: each deposit lands on the wallet OpenXSwitch's API names.
    const bobWallet = await prisma.cryptoWallet.create({ data: { userId: bob.userId, refId: 'ref-bob', walletId: 'oxs-wallet-bob', chain: 'tron', protocol: 'TRC20', address: 'TBobAddress' } });
    putTx(apiTx({ id: 'oxs-dep-bob', walletId: 'oxs-wallet-bob', txHash: '0xdepositbob' }));
    putBalance('oxs-wallet-bob', '40', T2);
    putTx(apiTx({ id: 'oxs-dep-alice-2', txHash: '0xdepositalice2' }));
    putBalance('oxs-wallet-alice', '1030.5', T2);
    // The bob deposit's body names alice's wallet: only the API's wallet counts.
    const toBob = await openxswitchWebhook(event('oxs-dep-bob'));
    const toAlice = await openxswitchWebhook(event('oxs-dep-alice-2'));
    const bobRow = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: 'oxs-dep-bob' } });
    const aliceRow = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: 'oxs-dep-alice-2' } });
    const bobAsset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bobWallet.id } });
    const aliceAsset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    check('B36: each deposit is credited to the wallet the API names, never the one in the body', toBob.status === 200 && toAlice.status === 200
      && bobRow?.userId === bob.userId && bobRow?.cryptoWalletId === bobWallet.id && bobAsset?.balance.equals(40)
      && aliceRow?.userId === alice.userId && aliceRow?.cryptoWalletId === wallet.id && aliceAsset.balance.equals('1030.5'),
    { bobRow: bobRow && { userId: bobRow.userId, wallet: bobRow.cryptoWalletId }, aliceRow: aliceRow && { userId: aliceRow.userId, wallet: aliceRow.cryptoWalletId }, bobBalance: String(bobAsset?.balance), aliceBalance: String(aliceAsset.balance) });

    // A transaction on bob's wallet whose idempotencyKey names alice's pending withdrawal must not touch alice's row.
    const victim = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW', status: 'pending' }, orderBy: { createdAt: 'asc' } });
    putTx(apiTx({ id: 'oxs-wd-cross-owner', walletId: 'oxs-wallet-bob', txType: 'outgoing', status: 'failed', idempotencyKey: victim.id, txHash: '0xcross', amount: { formatted: String(victim.amount), raw: '1' } }));
    const crossOwner = await openxswitchWebhook(event('oxs-wd-cross-owner', 'wallets:withdraw.failed'));
    const victimAfter = await prisma.cryptoTransaction.findUnique({ where: { id: victim.id } });
    const bobAssetAfter = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bobWallet.id } });
    check('an event naming another customer\'s withdrawal is refused (400) and changes nothing', crossOwner.status === 400 && victimAfter.status === 'pending' && victimAfter.providerTransactionId === victim.providerTransactionId && JSON.stringify(victimAfter.webhookMetaData) === JSON.stringify(victim.webhookMetaData) && String(victimAfter.updatedAt?.toISOString()) === String(victim.updatedAt?.toISOString()) && bobAssetAfter.balance.equals(40) && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-wd-cross-owner' } })) === 0, { crossOwner, status: victimAfter.status, bobBalance: String(bobAssetAfter.balance) });

    // The signature covers the exact bytes received: extra whitespace and reordered keys, as a provider may send them.
    putTx(apiTx({ id: 'oxs-dep-spaced', walletId: 'oxs-wallet-bob', txHash: '0xspaced' }));
    putBalance('oxs-wallet-bob', '45', '2026-06-23T11:00:00.000Z');
    const spaced = event('oxs-dep-spaced');
    const spacedRaw = `{\n  "params" :  ${JSON.stringify(spaced.params, null, 3)} ,\n\t"method":"${spaced.method}",   "requestId": ""\n}\n`;
    const reserialized = JSON.stringify(JSON.parse(spacedRaw));
    check('the test body really differs from its re-serialized JSON', spacedRaw !== reserialized && spacedRaw.indexOf('"params"') < spacedRaw.indexOf('"method"'));
    const signedParsed = await api('POST', '/webhooks/crypto', { rawBody: spacedRaw, headers: { 'x-webhook-signature': hmacHex(SECRETS.openxswitchWebhookSecret, reserialized) } });
    check('a signature over the re-serialized JSON, not the bytes sent, is refused (401)', signedParsed.status === 401 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-spaced' } })) === 0, signedParsed);
    const signedRaw = await api('POST', '/webhooks/crypto', { rawBody: spacedRaw, headers: { 'x-webhook-signature': hmacHex(SECRETS.openxswitchWebhookSecret, spacedRaw) } });
    check('a signature over the exact bytes (whitespace, reordered keys) is accepted and recorded', signedRaw.status === 200 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-spaced', userId: bob.userId } })) === 1, signedRaw);

    const openWithdrawals = () => prisma.cryptoTransaction.findMany({ where: { userId: alice.userId, type: 'WITHDRAW', status: 'pending', needsReview: false }, orderBy: { createdAt: 'asc' } });
    const withdrawalTx = (row, status, id) => putTx(apiTx({ id, txType: 'outgoing', status, idempotencyKey: row.id, refId: row.reference, txHash: `0x${status}`, amount: { formatted: String(row.amount), raw: '1' }, totalFee: { formatted: '0.000001224105803529', raw: '1224105803529' } }));
    const [ours, another, cancelled, weird] = await openWithdrawals();
    // M4: a withdrawal's success must lower the stored balance as it releases the hold; with no balance line it waits.
    for (let i = oxs.balances.length - 1; i >= 0; i--) if (oxs.balances[i].walletId === 'oxs-wallet-alice') oxs.balances.splice(i, 1);
    withdrawalTx(ours, 'success', ours.providerTransactionId ?? 'oxs-wd-1');
    const withdrawnNoBalance = await openxswitchWebhook(event(ours.providerTransactionId ?? 'oxs-wd-1', 'wallets:withdraw.success'));
    check('M4: a withdrawal success with no balance line is answered 502 and stays pending (held)', withdrawnNoBalance.status === 502 && (await prisma.cryptoTransaction.findUnique({ where: { id: ours.id } })).status === 'pending', withdrawnNoBalance);
    putBalance('oxs-wallet-alice', '1000', '2026-06-24T10:00:00.000Z');
    const withdrawn = await openxswitchWebhook(event(ours.providerTransactionId ?? 'oxs-wd-1', 'wallets:withdraw.success'));
    const settled = await prisma.cryptoTransaction.findUnique({ where: { id: ours.id } });
    check('a withdrawal success settles the row our request created, which keeps our own reference (M6)', withdrawn.status === 200 && settled.status === 'success' && settled.reference === ours.reference && settled.reference.startsWith('CWD') && (await prisma.cryptoTransaction.count({ where: { type: 'WITHDRAW', hash: '0xsuccess' } })) === 1, { withdrawn, status: settled.status, reference: settled.reference });
    withdrawalTx(another, 'failed', another.providerTransactionId ?? 'oxs-wd-2');
    // The body says success; the API says failed.
    const failed = await openxswitchWebhook(event(another.providerTransactionId ?? 'oxs-wd-2', 'wallets:withdraw.success'));
    check('B36: a withdrawal the API reports failed is recorded as failed, whatever the body says', failed.status === 200 && (await prisma.cryptoTransaction.findUnique({ where: { id: another.id } })).status === 'failed', failed);

    // B41: cancelled (and rejected, expired) is final: the hold is released. An unknown status flags the row for a person.
    withdrawalTx(cancelled, 'CANCELLED', cancelled.providerTransactionId ?? 'oxs-wd-3');
    const cancelledAnswer = await openxswitchWebhook(event(cancelled.providerTransactionId ?? 'oxs-wd-3', 'wallets:withdraw.cancelled'));
    check('B41: a cancelled withdrawal is final: recorded failed, hold released (200)', cancelledAnswer.status === 200 && (await prisma.cryptoTransaction.findUnique({ where: { id: cancelled.id } })).status === 'failed', cancelledAnswer);
    const weirdId = weird.providerTransactionId ?? 'oxs-wd-4';
    withdrawalTx(weird, 'reversal_in_review', weirdId);
    const weirdAnswers = [await openxswitchWebhook(event(weirdId, 'wallets:withdraw.updated')), await openxswitchWebhook(event(weirdId, 'wallets:withdraw.updated'))];
    const weirdAfter = await prisma.cryptoTransaction.findUnique({ where: { id: weird.id } });
    check('B41: an unknown status is answered 200 (not a permanent 400), the withdrawal stays held and is flagged for review once', weirdAnswers.every((r) => r.status === 200) && weirdAfter.status === 'pending' && weirdAfter.needsReview === true && weirdAfter.reviewReason === 'unknown-provider-status' && capturedLogs.filter((l) => l.includes(`crypto withdrawal=${weird.id}`) && l.includes('flagged for review')).length === 1, { statuses: weirdAnswers.map((r) => r.status), status: weirdAfter.status, reason: weirdAfter.reviewReason });
    putTx(apiTx({ id: 'oxs-dep-unknown-status', status: 'on_hold_aml' }));
    const unknownDeposit = await openxswitchWebhook(event('oxs-dep-unknown-status'));
    check('B41: an unknown status on a deposit we have no row for is acknowledged and records nothing', unknownDeposit.status === 200 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-unknown-status' } })) === 0, unknownDeposit);
    // Back in the reconciler's scan for later sections, and the API stub emptied.
    await prisma.cryptoTransaction.update({ where: { id: weird.id }, data: { needsReview: false, reviewReason: null } });
    oxs.ledger.length = 0; oxs.balances.length = 0; oxs.getFails.clear(); oxs.getAnswers.clear();
  });

  /**
   * A finished EasyOnboard record as Dojah's verification lookup answers it, with a selfie match, liveness and a BVN record
   * for `user`. `name` is the name on the government record; `selfie`, `government` and `top` override parts of it.
   */
  /** Each customer's own BVN, so approving one never collides with another's (B86 sends a BVN already in use to review). */
  const kycIds = new Map();
  const kycIdFor = (user) => {
    if (!kycIds.has(user.userId)) kycIds.set(user.userId, String(22_200_000_001 + kycIds.size));
    return kycIds.get(user.userId);
  };
  const kycRecord = (user, { name = ['Tester', 'Ade', legacyFirstName(user.username)], selfie, governmentEntity = {}, top = {}, idNumber = kycIdFor(user) } = {}) => ({
    reference_id: user.userId,
    status: true,
    verification_status: 'Completed',
    verification_mode: 'LIVENESS',
    id_type: 'BVN',
    value: idNumber,
    verification_type: 'BVN',
    verification_value: idNumber,
    message: 'Successfully completed the verification.',
    selfie_url: 'https://files.dojah.test/selfie.jpg',
    data: {
      selfie: selfie === undefined
        ? { status: true, message: 'Successfully validated your liveness', data: { selfie_url: 'https://files.dojah.test/selfie.jpg', liveness_score: 97, match_score: 96 } }
        : selfie,
      government_data: {
        status: true,
        data: { bvn: { entity: { bvn: idNumber, first_name: name[0], middle_name: name[1], last_name: name[2], date_of_birth: '1990-01-01', ...governmentEntity } } },
      },
      // What the app pre-fills into the widget: never trusted for the name check.
      user_data: { status: true, data: { first_name: user.username, last_name: 'Tester' } },
    },
    ...top,
  });
  const kycWebhook = (user) => dojahWebhook({ reference_id: user.userId, verification_status: 'Completed' });
  const kycProfile = (user) => prisma.userProfile.findUnique({ where: { userId: user.userId } });
  const kycHistory = (user) => prisma.kycHistory.findMany({ where: { userId: user.userId, provider: 'DOJAH' }, orderBy: { createdAt: 'asc' } });
  const heldForReview = (profile) => profile.kycStatus === 'PENDING' && profile.isUnderReview === true && profile.identityVerified === false && profile.kycLevel < 2 && profile.bvnVerified === false && profile.identityNumber === null && profile.identityNumberEnc === null;

  await section('Dojah webhook: signature, refetched record', async () => {
    // addPayoutAccount marks the fixture identity verified (B28.2); alice's real verification is what this section tests.
    await prisma.userProfile.update({ where: { userId: alice.userId }, data: { identityVerified: false } });
    dojahEntity = kycRecord(alice, { name: ['Alice', null, 'Tester'] });
    const payload = { reference_id: alice.userId, verification_status: 'Completed', extra: { x: 1 } };
    const v2Only = await dojahWebhook(payload, { 'x-dojah-signature-v2': require('node:crypto').createHash('sha256').update(SECRETS.dojahSecretKey).digest('hex') });
    check('x-dojah-signature-v2 alone is not accepted (401)', v2Only.status === 401, v2Only);
    const raw = JSON.stringify(payload);
    const tampered = await api('POST', '/webhooks/dojah', { rawBody: raw.replace('Completed', 'Complete'), headers: { 'x-dojah-signature': hmacHex(SECRETS.dojahWebhookSecret, raw) } });
    check('a tampered Dojah body is rejected (401)', tampered.status === 401, tampered);
    const ok = await dojahWebhook(payload);
    const profile = await prisma.userProfile.findUnique({ where: { userId: alice.userId } });
    check('a signed Dojah webhook verifies the customer from the refetched record', ok.status === 200 && profile.kycStatus === 'VERIFIED' && profile.kycLevel === 2, { ok, kycStatus: profile.kycStatus });
    const again = await dojahWebhook(payload);
    const histories = await prisma.kycHistory.findMany({ where: { userId: alice.userId, provider: 'DOJAH' } });
    check('a replay adds no second history row', again.status === 200 && histories.length === 1, histories.length);
    check('the history row keeps identifiers only, no ID number', histories.length === 1 && !JSON.stringify(histories[0]?.metaData).includes(kycIdFor(alice)), histories[0]?.metaData);

    const spacedRaw = `{ "extra" : { "x" : 1 },\n  "verification_status":"Completed",\n  "reference_id" : "${alice.userId}" }`;
    const reserialized = JSON.stringify(JSON.parse(spacedRaw));
    const signedParsed = await api('POST', '/webhooks/dojah', { rawBody: spacedRaw, headers: { 'x-dojah-signature': hmacHex(SECRETS.dojahWebhookSecret, reserialized) } });
    check('Dojah: a signature over the re-serialized JSON, not the bytes sent, is refused (401)', spacedRaw !== reserialized && signedParsed.status === 401, signedParsed);
    const signedRaw = await api('POST', '/webhooks/dojah', { rawBody: spacedRaw, headers: { 'x-dojah-signature': hmacHex(SECRETS.dojahWebhookSecret, spacedRaw) } });
    check('Dojah: a signature over the exact bytes (whitespace, reordered keys) is accepted', signedRaw.status === 200 && (await prisma.kycHistory.count({ where: { userId: alice.userId, provider: 'DOJAH' } })) === 1, signedRaw);
  });

  await section('Dojah KYC: approval needs selfie match, liveness, ID and a matching name (B72, D-009); no downgrade (B29)', async () => {
    const { extractVerificationRecord, namesCompatible } = dist('services/dojah/dojah-verification');
    const { getSelfieMatchThreshold, getLivenessThreshold } = dist('modules/kyc/constants/kyc.constants');

    // Low selfie confidence: Dojah says Completed and status true, but the face match is below the threshold.
    const low = await signUpAndIn('kyclow_e2e', 'ng_ngn');
    dojahEntity = kycRecord(low, { selfie: { status: true, message: 'ok', data: { liveness_score: 97, match_score: 60 } } });
    const lowRes = await kycWebhook(low);
    const lowProfile = await kycProfile(low);
    const lowHistory = await kycHistory(low);
    check('B72: a Completed result with a selfie match below the threshold is held for review, not approved', lowRes.status === 200 && heldForReview(lowProfile) && lowHistory.length === 1 && lowHistory[0].status === 'PENDING' && lowHistory[0].metaData?.outcome === 'review' && lowHistory[0].metaData?.reviewReasons?.includes('selfie_match_below_threshold'), { lowRes, profile: lowProfile && { kycStatus: lowProfile.kycStatus, isUnderReview: lowProfile.isUnderReview, level: lowProfile.kycLevel }, history: lowHistory.map((h) => h.metaData) });
    check('B72: the customer is told it is under review, never which check failed', lowProfile.idVerificationIsProcessing === true && /reviewing/i.test(lowProfile.reviewMessage ?? '') && !/selfie|match|liveness|threshold/i.test(lowProfile.reviewMessage ?? ''), lowProfile.reviewMessage);
    const lowNotes = await prisma.notification.findMany({ where: { userId: low.userId, title: 'Identity Verification Under Review' } });
    await kycWebhook(low);
    check('B72: a replay of the same review result adds no history row and no notification', (await kycHistory(low)).length === 1 && lowNotes.length === 1 && (await prisma.notification.count({ where: { userId: low.userId, title: 'Identity Verification Under Review' } })) === 1, { notes: lowNotes.length });

    // Variants on the same customer: none of them may approve (each would show as VERIFIED if its check were missing).
    const notApproved = async (label, record) => {
      dojahEntity = record;
      const res = await kycWebhook(low);
      const profile = await kycProfile(low);
      check(`B72: ${label} is not approved`, res.status === 200 && heldForReview(profile), { res: res.body, kycStatus: profile.kycStatus, level: profile.kycLevel });
    };
    await notApproved('a liveness score below the threshold', kycRecord(low, { selfie: { status: true, data: { liveness_score: 12, match_score: 99 } } }));
    await notApproved('a selfie block with no match score at all', kycRecord(low, { selfie: { status: true, message: 'ok', data: { selfie_url: 'https://files.dojah.test/s.jpg', liveness_score: null, match_score: null } } }));
    await notApproved('an unreadable match score ("high")', kycRecord(low, { selfie: { status: true, data: { match_score: 'high' } } }));
    await notApproved('a high score with an explicit "no match" on the government record', kycRecord(low, { governmentEntity: { selfie_verification: { match: false, confidence_value: 97 } } }));
    await notApproved('a government record for a different person', kycRecord(low, { name: ['Chinedu', null, 'Okafor'] }));
    await notApproved('a record that only shares the surname', kycRecord(low, { name: ['Bola', null, 'Tester'] }));
    await notApproved('a record with no ID number', kycRecord(low, { top: { value: null, verification_value: null } }));
    await notApproved('status true with a verification_status other than Completed', kycRecord(low, { top: { verification_status: 'Approved?' } }));
    await notApproved('a record for another reference', kycRecord(low, { top: { reference_id: 'some-other-reference-00' } }));
    await notApproved('a failed ID document step', kycRecord(low, { top: { data: { ...kycRecord(low).data, id: { status: false, message: 'Document could not be verified' } } } }));

    // Liveness failed: the selfie (liveness) step itself did not pass.
    const dead = await signUpAndIn('kycdead_e2e', 'ng_ngn');
    dojahEntity = kycRecord(dead, { selfie: { status: false, message: 'Liveness check failed', data: { liveness_score: null, match_score: 98 } } });
    const deadRes = await kycWebhook(dead);
    const deadProfile = await kycProfile(dead);
    const deadHistory = await kycHistory(dead);
    check('B72: liveness failed (selfie step status false) is held for review, not approved', deadRes.status === 200 && heldForReview(deadProfile) && deadHistory[0]?.metaData?.reviewReasons?.includes('selfie_step_failed'), { deadRes, reasons: deadHistory[0]?.metaData });

    // M1: approval needs a positive liveness signal (liveness_check true, or a score at or above the threshold). Each case
    // is a fresh customer with a strong selfie match, so only liveness decides.
    const livenessCase = async (label, data) => {
      const u = await signUpAndIn(label, 'ng_ngn');
      dojahEntity = kycRecord(u, { selfie: { status: true, message: 'ok', data: { selfie_url: 'https://files.dojah.test/s.jpg', match_score: 96, ...data } } });
      const res = await kycWebhook(u);
      const profile = await kycProfile(u);
      const history = await kycHistory(u);
      return { res: res.status, profile, reasons: history.at(-1)?.metaData?.reviewReasons ?? [], outcome: history.at(-1)?.metaData?.outcome };
    };
    const reviewedForMissingLiveness = (r) => r.res === 200 && heldForReview(r.profile) && r.profile.kycStatus !== 'FAILED' && r.outcome === 'review' && r.reasons.includes('liveness_missing');
    const noField = await livenessCase('lvnone_e2e', {});
    check('M1: a selfie with no liveness field at all is held for review (liveness_missing), never approved or failed', reviewedForMissingLiveness(noField), { kycStatus: noField.profile.kycStatus, reasons: noField.reasons });
    const nullScore = await livenessCase('lvnull_e2e', { liveness_score: null, liveness_probability: null });
    check('M1: a null liveness score is held for review (liveness_missing), never approved', reviewedForMissingLiveness(nullScore), { kycStatus: nullScore.profile.kycStatus, reasons: nullScore.reasons });
    const noCheck = await livenessCase('lvnochk_e2e', { liveness: true, liveness_check: 'true' });
    check('M1: liveness_check missing (only an undocumented liveness: true, or a non-boolean "true") is held for review (liveness_missing)', reviewedForMissingLiveness(noCheck), { kycStatus: noCheck.profile.kycStatus, reasons: noCheck.reasons });
    const positive = await livenessCase('lvcheck_e2e', { liveness_check: true });
    check('M1: liveness_check true with no score is a positive signal: approved', positive.res === 200 && positive.profile.kycStatus === 'VERIFIED' && positive.profile.identityVerified === true && positive.outcome === 'approved', { kycStatus: positive.profile.kycStatus, reasons: positive.reasons });
    const scored = await livenessCase('lvscore_e2e', { liveness_probability: 95 });
    check('M1: a liveness score above the threshold is a positive signal: approved', scored.res === 200 && scored.profile.kycStatus === 'VERIFIED' && scored.outcome === 'approved', { kycStatus: scored.profile.kycStatus, reasons: scored.reasons });
    const checkButLow = await livenessCase('lvchklow_e2e', { liveness_check: true, liveness_score: 20 });
    check('M1: liveness_check true does not excuse a score below the threshold (review)', checkButLow.res === 200 && heldForReview(checkButLow.profile) && checkButLow.reasons.includes('liveness_below_threshold'), { kycStatus: checkButLow.profile.kycStatus, reasons: checkButLow.reasons });
    const checkFalse = await livenessCase('lvchkno_e2e', { liveness_check: false, liveness_score: 99 });
    check('M1: liveness_check false is a failure signal even with a high score (review, liveness_failed)', checkFalse.res === 200 && heldForReview(checkFalse.profile) && checkFalse.reasons.includes('liveness_failed') && !checkFalse.reasons.includes('liveness_missing'), { kycStatus: checkFalse.profile.kycStatus, reasons: checkFalse.reasons });

    // No selfie block at all.
    const bare = await signUpAndIn('kycbare_e2e', 'ng_ngn');
    const bareRecord = kycRecord(bare);
    delete bareRecord.data.selfie;
    dojahEntity = bareRecord;
    const bareRes = await kycWebhook(bare);
    const bareProfile = await kycProfile(bare);
    const bareHistory = await kycHistory(bare);
    check('B72: a record with no selfie block is held for review, not approved', bareRes.status === 200 && heldForReview(bareProfile) && bareHistory[0]?.metaData?.reviewReasons?.includes('selfie_step_missing'), { bareRes, reasons: bareHistory[0]?.metaData });

    // A good result: approved, with the name order, accents and a middle name tolerated.
    const good = await signUpAndIn('kycgood_e2e', 'ng_ngn');
    dojahEntity = kycRecord(good, { name: ['TÉSTER', 'Chukwuemeka', 'KYCGOOD'] });
    const goodRes = await kycWebhook(good);
    const goodProfile = await kycProfile(good);
    const tier2 = await prisma.kycTierRule.findFirst({ where: { fiatCurrencyConfigId: 'ng_ngn', level: 2 } });
    const goodUser = await prisma.user.findUnique({ where: { id: good.userId } });
    check('B72: a good result (match and liveness above thresholds, BVN, compatible name) is approved', goodRes.status === 200 && goodProfile.kycStatus === 'VERIFIED' && goodProfile.identityVerified === true && goodProfile.kycLevel === 2 && goodProfile.kycTierId === tier2.id && goodProfile.bvnVerified === true && goodProfile.bvnNumber === null && vaultOf().readNumber(goodProfile) === kycIdFor(good) && goodProfile.isUnderReview === false, { goodRes, kycStatus: goodProfile.kycStatus, level: goodProfile.kycLevel });
    check('B72: the verified name comes from the government record, not the app-filled user_data', goodProfile.identityVerifiedName?.startsWith('TÉSTER') && goodProfile.identityVerifiedName.endsWith('KYCGOOD'), { name: goodProfile.identityVerifiedName });
    check('D-013: approval leaves the customer\'s own (display) name as they typed it; the record\'s name lives only in the verified parts',
      goodUser.fullName === 'Kycgood Tester' && goodUser.firstName === 'Kycgood' && goodUser.lastName === 'Tester', { full: goodUser.fullName, first: goodUser.firstName, last: goodUser.lastName });
    check('B26.2 N1 (B117): the verified name keeps the record\'s middle name: the display name is first, middle, last ("TÉSTER Chukwuemeka KYCGOOD") and the parts are stored as Dojah returned them',
      goodProfile.identityVerifiedName === 'TÉSTER Chukwuemeka KYCGOOD' && goodProfile.identityVerifiedFirstName === 'TÉSTER' && goodProfile.identityVerifiedMiddleName === 'Chukwuemeka' && goodProfile.identityVerifiedLastName === 'KYCGOOD',
      { name: goodProfile.identityVerifiedName, parts: [goodProfile.identityVerifiedFirstName, goodProfile.identityVerifiedMiddleName, goodProfile.identityVerifiedLastName] });

    // B29: later results never touch a verified customer.
    const goodHistoryCount = (await kycHistory(good)).length;
    dojahEntity = kycRecord(good, { top: { verification_status: 'Failed', status: false, message: 'Verification failed' } });
    const failLater = await kycWebhook(good);
    dojahEntity = kycRecord(good, { selfie: { status: true, data: { match_score: 10 } } });
    const reviewLater = await kycWebhook(good);
    const afterLater = await kycProfile(good);
    const failNotes = await prisma.notification.count({ where: { userId: good.userId, title: { in: ['Identity Verification Failed', 'Identity Verification Under Review'] } } });
    check('B29: a later failed (or weaker) verification does not downgrade a verified customer', failLater.status === 200 && reviewLater.status === 200 && afterLater.kycStatus === 'VERIFIED' && afterLater.identityVerified === true && afterLater.kycLevel === 2 && afterLater.isUnderReview === false && (await kycHistory(good)).length === goodHistoryCount && failNotes === 0, { kycStatus: afterLater.kycStatus, level: afterLater.kycLevel, failNotes });

    // A terminal failure before verification is still FAILED (the customer can try again), and a later good attempt approves.
    const fail = await signUpAndIn('kycfail_e2e', 'ng_ngn');
    dojahEntity = kycRecord(fail, { top: { verification_status: 'Failed', status: false } });
    await kycWebhook(fail);
    const failProfile = await kycProfile(fail);
    dojahEntity = kycRecord(fail);
    await kycWebhook(fail);
    const retried = await kycProfile(fail);
    check('a Dojah "Failed" result is FAILED, and a later good attempt is approved', failProfile.kycStatus === 'FAILED' && failProfile.idVerificationIsProcessing === false && retried.kycStatus === 'VERIFIED', { first: failProfile.kycStatus, then: retried.kycStatus });
    dojahEntity = kycRecord(bare);
    await kycWebhook(bare);
    check('a customer held for review is approved by a later good attempt', (await kycProfile(bare)).kycStatus === 'VERIFIED');

    // B86 (AML): one BVN or NIN verifies one account. The second account goes to review (identity_in_use), never approved,
    // and nothing about the first account reaches the second customer, the history row or the logs.
    const sharedId = '22233344455';
    const holder = await signUpAndIn('idfirst_e2e', 'ng_ngn');
    dojahEntity = kycRecord(holder, { idNumber: sharedId });
    await kycWebhook(holder);
    const copier = await signUpAndIn('idsecond_e2e', 'ng_ngn');
    dojahEntity = kycRecord(copier, { idNumber: sharedId });
    const logsBefore = capturedLogs.length;
    const copyRes = await kycWebhook(copier);
    const copyProfile = await kycProfile(copier);
    const copyHistory = await kycHistory(copier);
    const copyNotes = await prisma.notification.findMany({ where: { userId: copier.userId } });
    const copyLogs = capturedLogs.slice(logsBefore).join('\n');
    const shownToCopier = JSON.stringify({ profile: copyProfile, history: copyHistory, notes: copyNotes });
    check('B86: a BVN already verified on another account sends the second account to review (identity_in_use), never approved',
      (await kycProfile(holder)).kycStatus === 'VERIFIED' && copyRes.status === 200 && heldForReview(copyProfile) && copyHistory.at(-1)?.metaData?.outcome === 'review' && JSON.stringify(copyHistory.at(-1)?.metaData?.reviewReasons) === '["identity_in_use"]',
      { kycStatus: copyProfile.kycStatus, reasons: copyHistory.at(-1)?.metaData });
    check('B86: nothing about the other account (id, username, email) or the ID number reaches the second customer\'s profile, history, notifications or the logs',
      ![holder.userId, holder.email, 'idfirst', sharedId].some((leak) => shownToCopier.includes(leak)) && !copyLogs.includes(sharedId) && !copyLogs.includes(holder.userId) && /reviewing/i.test(copyProfile.reviewMessage ?? ''),
      { leaked: [holder.userId, holder.email, 'idfirst', sharedId].filter((leak) => shownToCopier.includes(leak) || copyLogs.includes(leak)) });
    const twinA = await signUpAndIn('idtwina_e2e', 'ng_ngn');
    const twinB = await signUpAndIn('idtwinb_e2e', 'ng_ngn');
    const twinId = '22233344466';
    const twinRecords = new Map([[twinA.userId, kycRecord(twinA, { idNumber: twinId })], [twinB.userId, kycRecord(twinB, { idNumber: twinId })]]);
    const twinRes = await withPatched(app.get(DojahService), 'getVerification', async (reference) => twinRecords.get(reference), () => Promise.all([kycWebhook(twinA), kycWebhook(twinB)]));
    const twinStatuses = [(await kycProfile(twinA)).kycStatus, (await kycProfile(twinB)).kycStatus].sort();
    check('B86: two accounts verifying the same BVN at the same moment: exactly one is approved, the other goes to review, no 500',
      twinRes.every((r) => r.status === 200) && JSON.stringify(twinStatuses) === '["PENDING","VERIFIED"]' && (await prisma.userProfile.count({ where: { identityVerified: true, identityNumberHash: vaultOf().seal(twinA.userId, 'bvn', twinId).identityNumberHash } })) === 1,
      { statuses: twinRes.map((r) => r.status), twinStatuses });
    let indexRefused = false;
    try {
      await prisma.userProfile.update({ where: { userId: copier.userId }, data: { identityVerified: true, identityType: 'bvn', ...vaultOf().seal(copier.userId, 'bvn', sharedId) } });
    } catch (error) {
      indexRefused = error?.code === 'P2002';
    }
    const unverifiedDupe = await prisma.userProfile.update({ where: { userId: copier.userId }, data: { identityVerified: false, identityType: 'bvn', ...vaultOf().seal(copier.userId, 'bvn', sharedId) } }).then(() => true, () => false);
    await prisma.userProfile.update({ where: { userId: copier.userId }, data: { identityType: null, identityNumberEnc: null, identityNumberHash: null, bvnNumberEnc: null } });
    check('B86: the partial unique index refuses a second VERIFIED row for one ID, and allows the same ID on an unverified row', indexRefused && unverifiedDupe, { indexRefused, unverifiedDupe });

    // Units: the lookup's two answer shapes, thresholds from the environment, the name rule.
    check('B72: the lookup accepts the unwrapped EasyOnboard record and the entity-wrapped one, and nothing else',
      extractVerificationRecord({ reference_id: 'r1', status: true })?.reference_id === 'r1' && extractVerificationRecord({ entity: { reference_id: 'r2' } })?.reference_id === 'r2' && extractVerificationRecord({ unrelated: 1 }) === null && extractVerificationRecord('x') === null && extractVerificationRecord(null) === null);
    const savedEnv = { s: process.env.DOJAH_SELFIE_MATCH_THRESHOLD, l: process.env.DOJAH_LIVENESS_THRESHOLD };
    const thresholdsFor = (selfie, liveness) => {
      process.env.DOJAH_SELFIE_MATCH_THRESHOLD = selfie;
      process.env.DOJAH_LIVENESS_THRESHOLD = liveness;
      return [getSelfieMatchThreshold(), getLivenessThreshold()].join('/');
    };
    const seen = [thresholdsFor('', ''), thresholdsFor('0', '0'), thresholdsFor('abc', '-5'), thresholdsFor('75', '60'), thresholdsFor('101', '100')];
    for (const [key, value] of Object.entries({ DOJAH_SELFIE_MATCH_THRESHOLD: savedEnv.s, DOJAH_LIVENESS_THRESHOLD: savedEnv.l })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    check('B72: an empty, zero or mistyped threshold falls back to the default instead of lowering the bar', seen.join(' ') === '90/50 90/50 90/50 75/60 90/100', seen);
    const profileName = (firstName, lastName, otherName = null) => ({ firstName, lastName, otherName });
    const recordName = (first, last, middle = null) => ({ first, last, middle });
    check('B72: names match on case, accents, order and extra middle names; a different first name, a shared surname or a one-word profile do not',
      namesCompatible(profileName('Ngozi', 'Eze'), recordName('EZE', 'NGOZI', 'Adaeze')) === 'match'
      && namesCompatible(profileName('Zoë', "O'Neil"), recordName('ZOE', 'O NEIL')) === 'match'
      && namesCompatible(profileName('John', 'Smith'), recordName('Jane', 'Smith')) === 'mismatch'
      && namesCompatible(profileName('J', 'Smith'), recordName('John', 'Smith')) === 'profile_too_short');
  });

  await section('Quotes, buy and sell', async () => {
    const quote = () => api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=16000&currency=NGN', { token: alice.token });
    const q1 = await quote();
    const q2 = await quote();
    check('a quote is reused for the same request within its lifetime', q1.status === 200 && q2.status === 200 && q1.body.data.merchantReference === q2.body.data.merchantReference && quidax.initiateCalls === 1, { q1: q1.body, calls: quidax.initiateCalls });
    const buyKey = randomUUID();
    const buy = () => api('POST', '/crypto/buy', { token: alice.token, body: { idempotencyKey: buyKey, amount: 16000, token: 'USDT', network: 'tron', pin: PIN } });
    const [b1, b2] = await Promise.all([buy(), buy()]);
    const buys = await prisma.cryptoTradeTransaction.count({ where: { userId: alice.userId, type: 'BUY_CRYPTO' } });
    check('the same buy sent twice at once places one order', [b1, b2].every((r) => r.status === 201 || r.status === 200) && buys === 1, { statuses: [b1.status, b2.status], buys, b1: b1.body });
    const quoteRow = await prisma.quidaxRampQuote.findFirst({ where: { merchantReference: q1.body.data.merchantReference } });
    check('the order used the stored quote and marked it used', quoteRow?.usedAt instanceof Date, quoteRow);
    const otherBuy = await api('POST', '/crypto/buy', { token: alice.token, body: { idempotencyKey: randomUUID(), amount: 16000, token: 'USDT', network: 'tron', pin: PIN } });
    check('another order does not reuse the claimed quote', (otherBuy.status === 201 || otherBuy.status === 200) && quidax.initiateCalls >= 2, { status: otherBuy.status, calls: quidax.initiateCalls });

    // Two buys with different keys race for one stored quote. The barrier holds each lookup until both have found the
    // same unused quote, so both reach the claim. Only one may place an order on it; the other needs a fresh quote.
    const fresh = await quote();
    const raceQuote = await prisma.quidaxRampQuote.findFirst({ where: { merchantReference: fresh.body?.data?.merchantReference } });
    check('a fresh, unused quote is stored for the race', fresh.status === 200 && raceQuote && raceQuote.usedAt === null, fresh.body);
    const initiateBefore = quidax.initiateCalls;
    const confirmedBefore = quidax.confirmedRefs.length;
    const tradesBefore = await prisma.cryptoTradeTransaction.count({ where: { userId: alice.userId, type: 'BUY_CRYPTO' } });
    const gate = barrier(2);
    const realFindFirst = prisma.quidaxRampQuote.findFirst;
    const racing = await withPatched(prisma.quidaxRampQuote, 'findFirst', async (...args) => {
      const found = await realFindFirst.apply(prisma.quidaxRampQuote, args);
      await gate.wait();
      return found;
    }, () => Promise.all([1, 2].map(() => api('POST', '/crypto/buy', { token: alice.token, body: { idempotencyKey: randomUUID(), amount: 16000, token: 'USDT', network: 'tron', pin: PIN } }))));
    const confirmed = quidax.confirmedRefs.slice(confirmedBefore);
    const raceTrades = await prisma.cryptoTradeTransaction.findMany({ where: { userId: alice.userId, type: 'BUY_CRYPTO' }, orderBy: { createdAt: 'desc' }, take: 2 });
    const onRaceQuote = confirmed.filter((ref) => ref === raceQuote?.merchantReference).length;
    check('both racing buys looked the quote up together (barrier reached)', gate.arrived >= 2, gate.arrived);
    check('two buys racing for one quote: one order on it, the other on a fresh quote, both placed', racing.every((r) => r.status === 201 || r.status === 200)
      && onRaceQuote === 1 && new Set(confirmed).size === confirmed.length && confirmed.length === 2
      && quidax.initiateCalls === initiateBefore + 1
      && (await prisma.cryptoTradeTransaction.count({ where: { userId: alice.userId, type: 'BUY_CRYPTO' } })) === tradesBefore + 2
      && new Set(raceTrades.map((t) => t.sequenceId)).size === 2,
    { statuses: racing.map((r) => r.status), confirmed, raceQuote: raceQuote?.merchantReference, initiated: quidax.initiateCalls - initiateBefore });

    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '30' } });
    // B26: a sale needs a verified identity whose name the payout account carries (addPayoutAccount: 'E2E Tester'), and
    // takes the crypto withdrawal slot like any withdrawal.
    await prisma.userProfile.update({ where: { userId: alice.userId }, data: { identityVerified: true, ...kycNameColsOf('E2E Tester') } });
    await addPayoutAccount(alice.userId);
    await resetLimits();
    const pendingHeld = await prisma.cryptoTransaction.aggregate({ where: { cryptoWalletId: wallet.id, type: 'WITHDRAW', status: 'pending' }, _sum: { amount: true } });
    const sellTooMuch = await api('POST', '/crypto/sell', { token: alice.token, body: { idempotencyKey: randomUUID(), amount: 30, token: 'USDT', network: 'tron', pin: PIN } });
    check('a sell counts pending withdrawals against the balance', pendingHeld._sum.amount?.greaterThan(0) && sellTooMuch.status === 400 && /Insufficient balance/.test(sellTooMuch.body.message), { held: String(pendingHeld._sum.amount), sellTooMuch });
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '500' } });
    await resetLimits();
    const sell = await api('POST', '/crypto/sell', { token: alice.token, body: { idempotencyKey: randomUUID(), amount: 15, token: 'USDT', network: 'tron', pin: PIN } });
    check('a sell order is placed', sell.status === 201 || sell.status === 200, sell);
    const history = await api('GET', '/crypto/trade-transactions?limit=abc', { token: alice.token });
    check('trade history with a bad limit does not 500', history.status === 200, history.status);
    const cryptoPercent = await api('GET', `/crypto/transactions?search=${encodeURIComponent('%')}`, { token: alice.token });
    check('"%" in crypto history search is literal', cryptoPercent.status === 200 && cryptoPercent.body.data.items.length === 0, cryptoPercent.body?.data?.items?.length);
    const cryptoSearch = await api('GET', '/crypto/transactions?search=0xdeposit1', { token: alice.token });
    check('crypto history search finds a deposit by hash', cryptoSearch.status === 200 && cryptoSearch.body.data.items.length === 1, cryptoSearch.body?.data?.items?.length);
    const badType = await api('GET', '/crypto/transactions?type=BOGUS', { token: alice.token });
    check('crypto history with an unknown type is a 400, not a 500', badType.status === 400, badType);
  });

  await section('Notifications: queued after commit, in-app row and FCM push (D-005)', async () => {
    const deviceOf = async (userId) => prisma.userDevice.findFirst({ where: { userId, sessions: { some: { status: 'ACTIVE' } } }, orderBy: { createdAt: 'asc' } });
    const aliceDevice = await deviceOf(alice.userId);
    const tokenA = 'e2e-fcm-token-a';

    const posted = await api('POST', '/profile/push-notification-token', { token: alice.token, body: { token: tokenA } });
    const afterPost = await prisma.userDevice.findUnique({ where: { id: aliceDevice.id } });
    const aliceProfile = await prisma.userProfile.findUnique({ where: { userId: alice.userId } });
    check('POST push-notification-token stores the token on the caller\'s session device (and the profile copy)', posted.status === 200 && afterPost.pushToken === tokenA && afterPost.pushTokenUpdatedAt && aliceProfile.pushNotificationToken === tokenA, { posted, device: afterPost.pushToken });
    const bobPut = await api('PUT', '/profile/push-notification-token', { token: bob.token, body: { token: tokenA } });
    const aliceLost = await prisma.userDevice.findUnique({ where: { id: aliceDevice.id } });
    const bobDevice = await deviceOf(bob.userId);
    const aliceProfileLost = await prisma.userProfile.findUnique({ where: { userId: alice.userId } });
    check('PUT still works, and a token registered by another account moves off the old device', bobPut.status === 200 && bobDevice.pushToken === tokenA && aliceLost.pushToken === null && aliceProfileLost.pushNotificationToken === null, { bobPut, alice: aliceLost.pushToken, bob: bobDevice.pushToken });
    await api('POST', '/profile/push-notification-token', { token: alice.token, body: { token: tokenA } });
    const empty = await api('POST', '/profile/push-notification-token', { token: alice.token, body: { token: '' } });
    check('an empty token is refused', empty.status === 400 || empty.status === 422, empty);
    check('one startup warning says push is disabled without Firebase credentials', capturedLogs.filter((l) => l.includes('Push notifications are disabled')).length === 1);

    await prisma.userProfile.update({ where: { userId: alice.userId }, data: { pushNotificationEnable: true, transactionNotificationEnable: true } });

    // A send whose ledger write fails rolls back, and nothing is announced.
    const eventsBefore = notifyEvents.length;
    const queue = app.get(getQueueToken('notification-queue'), { strict: false });
    const countsBefore = await queue.getJobCounts();
    await createFailingLedgerTrigger();
    let rolledBack;
    try {
      rolledBack = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '10', pin: PIN, note: 'e2e-rolled-back' } });
    } finally {
      await dropFailingLedgerTrigger();
    }
    await sleep(300);
    const countsAfter = await queue.getJobCounts();
    const rolledRows = await prisma.fiatTransaction.count({ where: { description: 'e2e-rolled-back' } });
    check('a rolled-back send writes nothing and enqueues no notification', rolledBack.status >= 400 && rolledRows === 0 && notifyEvents.length === eventsBefore && countsAfter.waiting + countsAfter.active + countsAfter.completed + countsAfter.failed === countsBefore.waiting + countsBefore.active + countsBefore.completed + countsBefore.failed, { status: rolledBack.status, rolledRows, events: notifyEvents.length - eventsBefore });

    // m8: the same, but the send's transaction fails only at COMMIT, after every statement in it ran. An announcement made
    // from inside the transaction would already be out; one made after the commit never happens.
    const eventsBeforeCommit = notifyEvents.length;
    const countsBeforeCommit = await queue.getJobCounts();
    await createFailingCommitTrigger();
    let commitFailed;
    try {
      commitFailed = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '10', pin: PIN, note: 'e2e-commit-fails' } });
    } finally {
      await dropFailingCommitTrigger();
    }
    await sleep(300);
    const countsAfterCommit = await queue.getJobCounts();
    const jobsOf = (c) => c.waiting + c.active + c.completed + c.failed + c.delayed;
    const commitRows = await prisma.fiatTransaction.count({ where: { description: 'e2e-commit-fails' } });
    check('a send whose COMMIT fails announces nothing: no event, no job (nothing is emitted inside the transaction)', commitFailed.status >= 400 && commitRows === 0 && notifyEvents.length === eventsBeforeCommit && jobsOf(countsAfterCommit) === jobsOf(countsBeforeCommit), { status: commitFailed.status, commitRows, events: notifyEvents.slice(eventsBeforeCommit) });

    // A deposit: one in-app row with the same text as before, one push to the registered device.
    const sentBefore = fcm.sent.length;
    const dep = await deposit(alice.email, 1_234);
    const depTx = await prisma.fiatTransaction.findUnique({ where: { reference: dep.reference } });
    const dedupeKey = `deposit.credited:${depTx.id}`;
    const inApp = await waitFor(() => prisma.notification.findUnique({ where: { dedupeKey } }));
    await notificationQueueIdle();
    const pushes = fcm.sent.slice(sentBefore).filter((m) => m.token === tokenA);
    check('a deposit writes one in-app row with the existing title and body', inApp && inApp.userId === alice.userId && inApp.type === 'DEPOSIT_BANK_TRANSFER' && inApp.title === 'Deposit received' && /^Your bank deposit of 1,?234(\.00)? NGN has been credited\.$/.test(inApp.body), inApp && { type: inApp.type, title: inApp.title, body: inApp.body });
    check('and one FCM push to the device, with no balance or name in it', pushes.length === 1 && pushes[0].notification.title === 'Deposit received' && !/balance|alice/i.test(JSON.stringify(pushes[0])) && Object.keys(pushes[0].data).sort().join() === 'event,reference', pushes);
    const depEvent = notifyEvents.find((e) => e.fiatTransactionId === depTx.id);
    check('the event (and so the job payload) holds ids only', depEvent && Object.keys(depEvent).sort().join() === 'fiatTransactionId,kind,userId', depEvent);
    const replayed = await flutterwaveWebhook({ event: 'charge.completed', data: { id: dep.id } });
    await notificationQueueIdle();
    check('a replayed deposit webhook adds no second notification', replayed.status === 200 && (await prisma.notification.count({ where: { userId: alice.userId, title: 'Deposit received', body: inApp.body } })) === 1);

    // Sends notify both sides.
    const send = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '25', pin: PIN } });
    await notificationQueueIdle();
    const sentNote = await prisma.notification.findFirst({ where: { userId: alice.userId, title: 'Transfer sent' }, orderBy: { createdAt: 'desc' } });
    const receivedNote = await prisma.notification.findFirst({ where: { userId: bob.userId, title: 'Money received' }, orderBy: { createdAt: 'desc' } });
    check('a send gives the sender and the recipient one in-app row each', send.status === 201 && sentNote?.body === 'You sent 25.00 NGN to @bob_e2e.' && receivedNote?.body === 'You received 25.00 NGN from @alice_e2e.', { send: send.status, sentNote: sentNote?.body, receivedNote: receivedNote?.body });

    // FCM down: the job retries with backoff; the in-app row is written once.
    fcm.failAll = true;
    const flaky = await deposit(alice.email, 111);
    const flakyTx = await prisma.fiatTransaction.findUnique({ where: { reference: flaky.reference } });
    const flakyKey = `deposit.credited:${flakyTx.id}`;
    const retrying = await waitFor(async () => (await queue.getJob(flakyKey))?.attemptsMade >= 1);
    const job = await queue.getJob(flakyKey);
    check('the queued job carries ids only', job && Object.keys(job.data).sort().join() === 'fiatTransactionId,kind,userId', job?.data);
    fcm.failAll = false;
    await notificationQueueIdle(15_000);
    const flakyPushes = fcm.sent.filter((m) => m.token === tokenA && m.data.reference === flaky.reference).length;
    check('an FCM outage is retried: one push in the end, one in-app row', retrying && flakyPushes === 1 && (await prisma.notification.count({ where: { dedupeKey: flakyKey } })) === 1, { retrying, flakyPushes });

    // A token FCM no longer knows is cleared from the device (and the profile copy).
    fcm.deadTokens.add(tokenA);
    await deposit(alice.email, 222);
    const cleared = await waitFor(async () => (await prisma.userDevice.findUnique({ where: { id: aliceDevice.id } })).pushToken === null);
    await notificationQueueIdle();
    const profileCleared = (await prisma.userProfile.findUnique({ where: { userId: alice.userId } })).pushNotificationToken === null;
    check('an invalid FCM token is cleared from the device and the profile', cleared && profileCleared, { cleared, profileCleared });

    // The customer's transaction-notification switch still applies.
    await prisma.userProfile.update({ where: { userId: alice.userId }, data: { transactionNotificationEnable: false } });
    const muted = await deposit(alice.email, 333);
    const mutedTx = await prisma.fiatTransaction.findUnique({ where: { reference: muted.reference } });
    await sleep(200);
    await notificationQueueIdle();
    check('with transaction notifications off, no row and no push', (await prisma.notification.count({ where: { dedupeKey: `deposit.credited:${mutedTx.id}` } })) === 0 && !fcm.sent.some((m) => m.data.reference === muted.reference));
    await prisma.userProfile.update({ where: { userId: alice.userId }, data: { transactionNotificationEnable: true } });

    // m11: signing out ends pushes to the phone. Bob signs in on a second phone, registers it, then signs out there.
    const tokenLive = 'e2e-fcm-token-bob-live';
    const tokenSignedOut = 'e2e-fcm-token-bob-signed-out';
    await api('POST', '/profile/push-notification-token', { token: bob.token, body: { token: tokenLive } });
    const secondPhone = await signIn(bob.email, 'TencoinX/2.1 (Android 15; Pixel 9) e2e-bob-second-phone');
    const registered = await api('POST', '/profile/push-notification-token', { token: secondPhone.token, userAgent: 'TencoinX/2.1 (Android 15; Pixel 9) e2e-bob-second-phone', body: { token: tokenSignedOut } });
    const signedOut = await api('POST', '/user/logout', { token: secondPhone.token, userAgent: 'TencoinX/2.1 (Android 15; Pixel 9) e2e-bob-second-phone' });
    const tokenCleared = (await prisma.userDevice.count({ where: { pushToken: tokenSignedOut } })) === 0;
    await prisma.userProfile.update({ where: { userId: bob.userId }, data: { pushNotificationEnable: true, transactionNotificationEnable: true } });
    const sentBeforeBob = fcm.sent.length;
    const toBob = await api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '5', pin: PIN } });
    await notificationQueueIdle();
    const bobPushes = fcm.sent.slice(sentBeforeBob).filter((m) => m.data.event === 'receive.completed');
    check('push reaches the signed-in phone and never the signed-out one, whose token is cleared', registered.status === 200 && signedOut.status < 300 && tokenCleared && toBob.status === 201 && bobPushes.some((m) => m.token === tokenLive) && !bobPushes.some((m) => m.token === tokenSignedOut), { registered: registered.status, signedOut: signedOut.status, tokenCleared, tokens: bobPushes.map((m) => m.token) });
  });

  await section('Reconciliation of stuck withdrawals (B35)', async () => {
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    const frank = await signUpAndIn('frank_e2e', 'ng_ngn');
    await deposit(frank.email, 100_000);
    const frankPayout = await addPayoutAccount(frank.userId);
    const entries = (row) => prisma.fiatBalanceHistory.count({ where: { transactionId: row.id } });
    // Ages a row and makes it due now (nextReconcileAt defaults to the creation time).
    const age = (row, ms) => prisma.fiatTransaction.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - ms), nextReconcileAt: new Date(Date.now() - ms) } });
    const due = (row) => prisma.fiatTransaction.update({ where: { id: row.id }, data: { nextReconcileAt: new Date(Date.now() - 1000) } });
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const stuck = async (amount) => {
      await resetLimits();
      flw.payoutMode = 'timeout';
      const response = await api('POST', '/pay/withdraw', { token: frank.token, body: { amount: String(amount), payoutAccountId: frankPayout.id, pin: PIN } });
      flw.payoutMode = 'accept';
      const row = await prisma.fiatTransaction.findFirst({ where: { userId: frank.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
      if (response.status !== 201 || row.status !== 'PROCESSING' || row.providerTransactionId) throw new Error(`could not make a stuck withdrawal: ${util.inspect(response.body)}`);
      return row;
    };

    const paid = await stuck(1000);
    const refused = await stuck(2000);
    await age(paid, 20 * MIN);
    await age(refused, 20 * MIN);
    flw.transfers.set('91001', { id: 91001, reference: `${paid.reference}_PMCKDU_1`, amount: 1000, currency: 'NGN', status: 'SUCCESSFUL', complete_message: 'Approved', requires_approval: 0, is_approved: 1 });
    flw.transfers.set('91002', { id: 91002, reference: refused.reference, amount: 2000, currency: 'NGN', status: 'FAILED', complete_message: 'DISBURSE FAILED: Account not found', requires_approval: 0, is_approved: 1 });
    const balanceBefore = await balanceOf(frank.userId);
    const first = await reconciler.runOnce();
    const paidAfter = await prisma.fiatTransaction.findUnique({ where: { id: paid.id } });
    const refusedAfter = await prisma.fiatTransaction.findUnique({ where: { id: refused.id } });
    check('a stuck PROCESSING withdrawal the provider paid is completed (by reference, sandbox suffix allowed)', first.ran && paidAfter.status === 'COMPLETED' && paidAfter.providerTransactionId === '91001' && (await entries(paid)) === 1, { first, status: paidAfter.status });
    check('a stuck PROCESSING withdrawal the provider failed is FAILED and refunded once', refusedAfter.status === 'FAILED' && (await entries(refused)) === 2 && (await balanceOf(frank.userId)).equals(balanceBefore.plus(2030)), { status: refusedAfter.status, entries: await entries(refused) });
    await notificationQueueIdle();
    check('the customer is told: completed and failed events after the commit', notifyEvents.some((e) => e.kind === 'withdraw.completed' && e.fiatTransactionId === paid.id) && notifyEvents.some((e) => e.kind === 'withdraw.failed' && e.fiatTransactionId === refused.id) && (await prisma.notification.count({ where: { dedupeKey: { in: [`withdraw.completed:${paid.id}`, `withdraw.failed:${refused.id}`] } } })) === 2);
    check('reconcile logs carry the withdrawal id and the action', capturedLogs.some((l) => l.includes(`withdrawal=${refused.id} action=refunded`)));

    const again = await reconciler.runOnce();
    check('a second run changes nothing (no second refund)', (await entries(refused)) === 2 && (await entries(paid)) === 1, again);

    // Unclear answers: the row is left exactly as it was, however old.
    const unclear = await stuck(1500);
    await age(unclear, 30 * HOUR);
    flw.listMode = 'error';
    await reconciler.runOnce();
    const afterError = await prisma.fiatTransaction.findUnique({ where: { id: unclear.id } });
    flw.listMode = 'ignore-filter';
    await due(unclear);
    await reconciler.runOnce();
    const afterIgnored = await prisma.fiatTransaction.findUnique({ where: { id: unclear.id } });
    flw.listMode = 'normal';
    check('a lookup error leaves the row alone', afterError.status === 'PROCESSING' && afterError.confirmedAt === null && (await entries(unclear)) === 1, afterError.status);
    check('a list that ignores the reference filter is unclear, not "never received"', afterIgnored.status === 'PROCESSING' && (await entries(unclear)) === 1, afterIgnored.status);

    // Not found: only refunded once it is old enough to be sure Flutterwave never received it.
    const young = unclear;
    await age(young, 2 * HOUR);
    await reconciler.runOnce();
    const youngAfter = await prisma.fiatTransaction.findUnique({ where: { id: young.id } });
    check('"no such transfer" for a 2-hour-old withdrawal leaves it PROCESSING', youngAfter.status === 'PROCESSING' && (await entries(young)) === 1, youngAfter.status);

    // A definite refusal, then a database error while refunding it: the request fails, the money stays held.
    flw.payoutMode = 'reject';
    flw.onReject = createFailingLedgerTrigger;
    await resetLimits();
    let refusedThenBroken;
    try {
      refusedThenBroken = await api('POST', '/pay/withdraw', { token: frank.token, body: { amount: '3000', payoutAccountId: frankPayout.id, pin: PIN } });
    } finally {
      flw.onReject = null;
      flw.payoutMode = 'accept';
      await dropFailingLedgerTrigger();
    }
    const brokenRow = await prisma.fiatTransaction.findFirst({ where: { userId: frank.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('a refusal followed by a DB error leaves the withdrawal PROCESSING with the money held', refusedThenBroken.status >= 500 && brokenRow.status === 'PROCESSING' && (await entries(brokenRow)) === 1, { status: refusedThenBroken.status, row: brokenRow.status });
    await age(brokenRow, 25 * HOUR);
    await age(young, 10 * MIN); // out of the way: not stale
    // RECONCILE_REFUND_ON_NOT_FOUND is off by default: "no record" goes to a person, and the row leaves the scan.
    delete process.env.RECONCILE_REFUND_ON_NOT_FOUND;
    await reconciler.runOnce();
    const flaggedOff = await prisma.fiatTransaction.findUnique({ where: { id: brokenRow.id } });
    check('refund-on-none OFF (the default): a day-old bank payout with no record is flagged for a person, not refunded', flaggedOff.status === 'PROCESSING' && flaggedOff.needsReview === true && flaggedOff.reviewReason === 'no-record-refund-disabled' && (await entries(brokenRow)) === 1, { status: flaggedOff.status, needsReview: flaggedOff.needsReview, reason: flaggedOff.reviewReason });
    // A person (or the flag) clears it; with the flag ON the same row is refunded.
    await prisma.fiatTransaction.update({ where: { id: brokenRow.id }, data: { needsReview: false, reviewReason: null } });
    process.env.RECONCILE_REFUND_ON_NOT_FOUND = 'true';
    const beforeRefund = await balanceOf(frank.userId);
    // Two overlapping unlocked runs (and two locked ones) still refund once.
    const [runA, runB] = await Promise.all([reconciler.runOnce(), reconciler.runOnce()]);
    const [unlockedA, unlockedB] = await Promise.all([reconciler.reconcileAll(new Date()), reconciler.reconcileAll(new Date())]);
    const brokenAfter = await prisma.fiatTransaction.findUnique({ where: { id: brokenRow.id } });
    check('the run lock lets one of two overlapping runs through', [runA, runB].filter((r) => r.ran).length === 1, [runA, runB]);
    delete process.env.RECONCILE_REFUND_ON_NOT_FOUND;
    check('refund-on-none ON: after 24h with no transfer on record, the refused withdrawal is refunded exactly once, even by overlapping runs', brokenAfter.status === 'FAILED' && (await entries(brokenRow)) === 2 && (await balanceOf(frank.userId)).equals(beforeRefund.plus(3045)), { status: brokenAfter.status, entries: await entries(brokenRow), unlockedA, unlockedB });
    const ledger = await ledgerViolations();
    check('ledger chains are intact after reconciliation', ledger.problems.length === 0, ledger.problems.slice(0, 5));

    // Crypto: a pending OpenXSwitch withdrawal whose answer was lost.
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '1000', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
    const cryptoStuck = async () => {
      await resetLimits();
      oxs.withdrawMode = 'timeout';
      const response = await api('POST', '/crypto/withdraw', { token: alice.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5', pin: PIN } });
      oxs.withdrawMode = 'accept';
      const row = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
      if (response.status >= 300 || row.status !== 'pending') throw new Error(`could not make a stuck crypto withdrawal: ${util.inspect(response.body)}`);
      return row;
    };
    const sentRow = await cryptoStuck();
    check('the withdrawal request carries our reference as refId', oxs.withdrawCalls.at(-1)?.refId === sentRow.reference, oxs.withdrawCalls.at(-1));
    const lostRow = await cryptoStuck();
    await prisma.cryptoTransaction.update({ where: { id: sentRow.id }, data: { createdAt: new Date(Date.now() - 20 * MIN) } });
    await prisma.cryptoTransaction.update({ where: { id: lostRow.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR) } });
    const balanceTime = new Date().toISOString();
    oxs.ledger.push({ id: 'oxs-tx-reconciled', refId: sentRow.reference, idempotencyKey: sentRow.id, walletId: 'oxs-wallet-alice', txType: 'outgoing', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '5', raw: '5000000' }, totalAmount: { formatted: '5', raw: '5000000' }, totalFee: { formatted: '1', raw: '1000000' }, txHash: '0xreconciled', confirmation: '20', confirmed: true, confirmedAt: balanceTime });
    oxs.balances.push({ walletId: 'oxs-wallet-alice', token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: '995', raw: '995000000' }, environment: 'test', createdAt: balanceTime, updatedAt: balanceTime });
    oxs.listMode = 'normal';
    await reconciler.runOnce();
    const sentAfter = await prisma.cryptoTransaction.findUnique({ where: { id: sentRow.id } });
    const lostAfter = await prisma.cryptoTransaction.findUnique({ where: { id: lostRow.id } });
    const asset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id, tokenSymbol: 'USDT' } });
    check('a pending crypto withdrawal OpenXSwitch completed is reconciled: success, its id and hash, the fresh balance', sentAfter.status === 'success' && sentAfter.providerTransactionId === 'oxs-tx-reconciled' && sentAfter.hash === '0xreconciled' && asset.balance.equals(995), { status: sentAfter.status, provider: sentAfter.providerTransactionId, balance: String(asset.balance) });
    check('a day-old pending crypto withdrawal OpenXSwitch never received is failed, its key released', lostAfter.status === 'failed' && lostAfter.idempotencyKey === null, { status: lostAfter.status });
    check('the customer hears about both', notifyEvents.some((e) => e.kind === 'crypto.withdraw.completed' && e.cryptoTransactionId === sentRow.id) && notifyEvents.some((e) => e.kind === 'crypto.withdraw.failed' && e.cryptoTransactionId === lostRow.id));
  });

  await section('Reconciliation safety: review flags, account fingerprint, backoff, slot release (B35 review)', async () => {
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    const henry = await signUpAndIn('henry_e2e', 'ng_ngn');
    await deposit(henry.email, 200_000);
    const henryPayout = await addPayoutAccount(henry.userId);
    const entries = (row) => prisma.fiatBalanceHistory.count({ where: { transactionId: row.id } });
    const reload = (row) => prisma.fiatTransaction.findUnique({ where: { id: row.id } });
    const age = (row, ms) => prisma.fiatTransaction.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - ms), nextReconcileAt: new Date(Date.now() - ms) } });
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const stuck = async (amount) => {
      await resetLimits();
      flw.payoutMode = 'timeout';
      const response = await api('POST', '/pay/withdraw', { token: henry.token, body: { amount: String(amount), payoutAccountId: henryPayout.id, pin: PIN } });
      flw.payoutMode = 'accept';
      const row = await prisma.fiatTransaction.findFirst({ where: { userId: henry.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
      if (response.status !== 201 || row.status !== 'PROCESSING' || row.providerTransactionId) throw new Error(`could not make a stuck withdrawal: ${util.inspect(response.body)}`);
      return row;
    };
    const transfer = (id, reference, amount, status) => flw.transfers.set(String(id), { id, reference, amount, currency: 'NGN', status, complete_message: status, requires_approval: 0, is_approved: 1 });

    // m12: a withdrawal the handler refuses gives its 2-minute slot back.
    await resetLimits();
    const refusedByHandler = await api('POST', '/pay/withdraw', { token: henry.token, body: { amount: '1000', payoutAccountId: randomUUID(), pin: PIN } });
    flw.payoutMode = 'accept';
    const nextWithdrawal = await api('POST', '/pay/withdraw', { token: henry.token, body: { amount: '1000', payoutAccountId: henryPayout.id, pin: PIN } });
    check('a withdrawal the handler refuses gives its 2-minute slot back: the next one is accepted, not 429', refusedByHandler.status >= 400 && refusedByHandler.status < 500 && refusedByHandler.status !== 429 && nextWithdrawal.status === 201, { refused: refusedByHandler.status, next: nextWithdrawal.status });

    // Every payout row records the Flutterwave account it was sent with.
    const onRow = await stuck(1200);
    check('a payout records the Flutterwave key mode and account fingerprint it was sent with', /^test:[0-9a-f]{16}$/.test(onRow.providerAccount ?? ''), onRow.providerAccount);

    // Refund-on-none ON: refunded once; the lookup sends an explicit window.
    process.env.RECONCILE_REFUND_ON_NOT_FOUND = 'true';
    await age(onRow, 25 * HOUR);
    const balanceBeforeOn = await balanceOf(henry.userId);
    flw.listCalls.length = 0;
    await reconciler.runOnce();
    const onAfter = await reload(onRow);
    check('refund-on-none ON: a day-old bank payout Flutterwave has no record of is refunded once', onAfter.status === 'FAILED' && (await entries(onRow)) === 2 && (await balanceOf(henry.userId)).equals(balanceBeforeOn.plus(onRow.totalAmount)), { status: onAfter.status });
    const call = flw.listCalls.find((c) => c.reference === onRow.reference);
    const dayOf = (d) => d.toISOString().slice(0, 10);
    check('the reference lookup always sends an explicit from/to window, a day either side', call && call.from === dayOf(new Date(onAfter.createdAt.getTime() - 24 * HOUR)) && call.to === dayOf(new Date(Date.now() + 24 * HOUR)), call);

    // Fingerprint mismatch: today's keys point somewhere else, so "none" is not final.
    const moved = await stuck(1300);
    await prisma.fiatTransaction.update({ where: { id: moved.id }, data: { providerAccount: 'live:00000000deadbeef' } });
    await age(moved, 25 * HOUR);
    await reconciler.runOnce();
    const movedAfter = await reload(moved);
    check('refund-on-none ON but the payout was sent with other keys: flagged provider-account-changed, not refunded', movedAfter.status === 'PROCESSING' && movedAfter.needsReview && movedAfter.reviewReason === 'provider-account-changed' && (await entries(moved)) === 1, { status: movedAfter.status, reason: movedAfter.reviewReason });

    // m1: mobile money "no record" is never taken as final, even with the flag on.
    const momo = await stuck(1400);
    await prisma.fiatTransaction.update({ where: { id: momo.id }, data: { method: 'MOBILE_MONEY' } });
    await age(momo, 25 * HOUR);
    await reconciler.runOnce();
    const momoAfter = await reload(momo);
    check('mobile money with no record (flag ON) is flagged for a person, never refunded', momoAfter.status === 'PROCESSING' && momoAfter.needsReview && momoAfter.reviewReason === 'no-record-not-a-bank-transfer' && (await entries(momo)) === 1, { status: momoAfter.status, reason: momoAfter.reviewReason });
    check('a flagged row is logged once and then left out of the scan', capturedLogs.filter((l) => l.includes(`withdrawal=${momo.id} action=needs-review`)).length === 1 && (await reconciler.runOnce(), capturedLogs.filter((l) => l.includes(`withdrawal=${momo.id} action=`)).length === 1));
    delete process.env.RECONCILE_REFUND_ON_NOT_FOUND;

    // m9: on the transfer-id path the transfer's reference must be ours, by the same rule as everywhere else.
    const foreign = await stuck(1500);
    await prisma.fiatTransaction.update({ where: { id: foreign.id }, data: { providerTransactionId: '92001' } });
    transfer(92001, 'WDR-SOMEONE-ELSE-0001', 1500, 'FAILED');
    const loose = await stuck(1600);
    await prisma.fiatTransaction.update({ where: { id: loose.id }, data: { providerTransactionId: '92002' } });
    transfer(92002, `${loose.reference}_PMCKDU_x1`, 1600, 'FAILED');
    await age(foreign, 20 * MIN);
    await age(loose, 20 * MIN);
    await reconciler.runOnce();
    const foreignAfter = await reload(foreign);
    const looseAfter = await reload(loose);
    check('a transfer id naming another reference never settles the row: flagged for a person', foreignAfter.status === 'PROCESSING' && (await entries(foreign)) === 1 && foreignAfter.reviewReason === 'transfer-id-points-at-another-reference', { status: foreignAfter.status, reason: foreignAfter.reviewReason });
    check('a sandbox suffix without digits (<ref>_PMCKDU_x1) is not ours on the transfer-id path either', looseAfter.status === 'PROCESSING' && (await entries(loose)) === 1 && looseAfter.needsReview, { status: looseAfter.status, reason: looseAfter.reviewReason });

    // Backoff: an inconclusive row is not looked at again before nextReconcileAt.
    const slow = await stuck(1700);
    await age(slow, 20 * MIN);
    flw.listMode = 'error';
    const lookups = () => flw.listCalls.filter((c) => c.reference === slow.reference).length;
    await reconciler.runOnce();
    flw.listMode = 'normal';
    const slowAfter = await reload(slow);
    const looksAfterFirst = lookups();
    await reconciler.runOnce();
    const slowAgain = await reload(slow);
    check('an unclear row backs off: attempts=1 and nextReconcileAt about 5 minutes out', slowAfter.reconcileAttempts === 1 && slowAfter.nextReconcileAt.getTime() > Date.now() + 4 * MIN && slowAfter.nextReconcileAt.getTime() <= Date.now() + 5 * MIN, { attempts: slowAfter.reconcileAttempts, next: slowAfter.nextReconcileAt });
    check('and a run before nextReconcileAt does not look at it again', looksAfterFirst === 1 && lookups() === 1 && slowAgain.reconcileAttempts === 1, { looksAfterFirst, looks: lookups(), attempts: slowAgain.reconcileAttempts });
    await prisma.fiatTransaction.update({ where: { id: slow.id }, data: { nextReconcileAt: new Date(Date.now() - 1000) } });
    await reconciler.runOnce();
    const slowYoung = await reload(slow);
    check('once due it is looked at again; a young "no record" is next due by its 24h mark at the latest', lookups() === 2 && slowYoung.reconcileAttempts === 2 && slowYoung.nextReconcileAt.getTime() <= slowYoung.createdAt.getTime() + 24 * HOUR, { looks: lookups(), attempts: slowYoung.reconcileAttempts });
    const schedule = Array.from({ length: 10 }, (_, i) => reconcileBackoffMs(i + 1, 5 * MIN, 6 * HOUR) / MIN);
    check('backoff doubles from 5 minutes and is capped at 6 hours, even for absurd attempt counts', schedule.join() === '5,10,20,40,80,160,320,360,360,360' && reconcileBackoffMs(1e9, 5 * MIN, 6 * HOUR) === 6 * HOUR, schedule);
    await age(slow, 5 * MIN); // out of the way for later runs

    // Crypto: "none" only counts after 24h, and a list holding only someone else's transaction is never "none".
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '1000', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
    const cryptoStuck = async () => {
      await resetLimits();
      oxs.withdrawMode = 'timeout';
      const response = await api('POST', '/crypto/withdraw', { token: alice.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5', pin: PIN } });
      oxs.withdrawMode = 'accept';
      const row = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
      if (response.status >= 300 || row.status !== 'pending') throw new Error(`could not make a stuck crypto withdrawal: ${util.inspect(response.body)}`);
      return row;
    };
    const ageCrypto = (row, ms) => prisma.cryptoTransaction.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - ms), nextReconcileAt: new Date(Date.now() - ms) } });
    const youngCrypto = await cryptoStuck();
    const notOurs = await cryptoStuck();
    await ageCrypto(youngCrypto, 2 * HOUR);
    await ageCrypto(notOurs, 25 * HOUR);
    oxs.ledger.push({ id: 'oxs-tx-foreign', refId: notOurs.reference, idempotencyKey: randomUUID(), walletId: 'oxs-wallet-alice', txType: 'outgoing', status: 'failed', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '5', raw: '5000000' }, totalAmount: { formatted: '5', raw: '5000000' }, totalFee: { formatted: '1', raw: '1000000' }, txHash: null, confirmation: '0', confirmed: false, confirmedAt: null });
    await reconciler.runOnce();
    const youngCryptoAfter = await prisma.cryptoTransaction.findUnique({ where: { id: youngCrypto.id } });
    const notOursAfter = await prisma.cryptoTransaction.findUnique({ where: { id: notOurs.id } });
    check('a 2-hour-old pending crypto withdrawal OpenXSwitch has no record of stays pending (24h rule)', youngCryptoAfter.status === 'pending' && youngCryptoAfter.idempotencyKey !== null, youngCryptoAfter.status);
    check('a day-old one whose list holds only a transaction with another idempotencyKey stays pending (not ours, not "none")', notOursAfter.status === 'pending' && notOursAfter.providerTransactionId === null && notOursAfter.idempotencyKey !== null && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-tx-foreign' } })) === 0, { status: notOursAfter.status, provider: notOursAfter.providerTransactionId });
    check('that list is read as unclear (only ours counts, by idempotencyKey): backed off, never taken as settled', notOursAfter.reconcileAttempts === 1 && notOursAfter.nextReconcileAt.getTime() > Date.now() && capturedLogs.some((l) => l.includes(`crypto withdrawal=${notOurs.id} action=left-unclear reason=1-listed-0-ours`)) && !capturedLogs.some((l) => l.includes(`crypto withdrawal=${notOurs.id} action=already-closed`)), { attempts: notOursAfter.reconcileAttempts, logs: capturedLogs.filter((l) => l.includes(notOurs.id)).slice(0, 3) });
    // Out of the way for later runs.
    await prisma.cryptoTransaction.updateMany({ where: { id: { in: [youngCrypto.id, notOurs.id] } }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await prisma.fiatTransaction.updateMany({ where: { userId: henry.userId, type: 'WITHDRAW', status: 'PROCESSING' }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    const ledger = await ledgerViolations();
    check('ledger chains are intact after the safety checks', ledger.problems.length === 0, ledger.problems.slice(0, 5));
  });

  await section('A dead queue Redis never hangs money requests or boot (MEDIUM 5)', async () => {
    const listener = app.get(NotificationListener, { strict: false });
    const consumer = app.get(ReconcileConsumer, { strict: false });
    const liveQueue = listener.queue;
    const liveReconcileQueue = consumer.queue;
    // Bull queues on a port nothing listens on: their calls wait for a connection that never comes, as in an outage.
    const deadQueue = new Bull('notification-queue', 'redis://127.0.0.1:1', { prefix: 'tcx-e2e:dead' });
    const deadReconcileQueue = new Bull('reconcile-queue', 'redis://127.0.0.1:1', { prefix: 'tcx-e2e:dead' });
    for (const q of [deadQueue, deadReconcileQueue]) q.on('error', () => undefined);
    listener.queue = deadQueue;
    consumer.queue = deadReconcileQueue;
    const timed = async (run) => { const t0 = Date.now(); const result = await run(); return { result, ms: Date.now() - t0 }; };
    try {
      const bootStart = Date.now();
      const booted = consumer.onApplicationBootstrap();
      const bootMs = Date.now() - bootStart;
      check('reconcile scheduling never blocks boot: onApplicationBootstrap returns at once, even with Redis down', booted === undefined && bootMs < 100, { bootMs });

      await resetLimits();
      flw.payoutMode = 'accept';
      const dep = await timed(() => deposit(alice.email, 700));
      const snd = await timed(() => api('POST', '/pay/send', { token: alice.token, body: { receiverId: bob.userId, amount: '3', pin: PIN } }));
      const wdr = await timed(() => api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1000', payoutAccountId: payout.id, pin: PIN } }));
      check('with the queue Redis down, a deposit webhook, a send and a withdrawal each answer within 4s', dep.result.response.status === 200 && snd.result.status === 201 && wdr.result.status === 201 && [dep, snd, wdr].every((r) => r.ms < 4_000), { deposit: [dep.result.response.status, dep.ms], send: [snd.result.status, snd.ms], withdraw: [wdr.result.status, wdr.ms] });
      const timeouts = capturedLogs.filter((l) => l.includes('notification enqueue timed out'));
      check('each stalled enqueue is logged with its kind and record id, and no personal data', timeouts.length >= 3 && timeouts.every((l) => /kind=[\w.]+ record=[0-9a-f-]{36}/.test(l) && !/@e2e\.tencoinx\.test/.test(l)), timeouts.slice(0, 4));
    } finally {
      listener.queue = liveQueue;
      consumer.queue = liveReconcileQueue;
      await Promise.race([Promise.all([deadQueue.close(), deadReconcileQueue.close()]).catch(() => undefined), sleep(1_000)]);
    }
  });

  await section('Rate limits: per IP, per identity, PIN lockout (B20, B27)', async () => {
    await resetLimits();
    const grace = await signUpAndIn('grace_e2e', 'ng_ngn');
    await resetLimits();

    const logins = [];
    for (let i = 0; i < 11; i += 1) logins.push((await api('POST', '/auth/signin', { body: { email: grace.email, password: 'Wrong-password-1' } })).status);
    check('the 11th sign-in for one account from one address within 15 minutes is 429', logins.slice(0, 10).every((st) => st === 401 || st === 400) && logins[10] === 429, logins);
    const otherAccount = await api('POST', '/auth/signin', { body: { email: alice.email, password: 'Wrong-password-1' } });
    check('another account from the same address is not blocked by it', otherAccount.status !== 429, otherAccount.status);

    const otps = [];
    for (let i = 0; i < 6; i += 1) otps.push((await api('POST', '/auth/forgot-password', { body: { email: grace.email.toUpperCase() } })).status);
    check('the 6th code request for one account is 429 (case does not make a new account)', otps.slice(0, 5).every((st) => st < 300) && otps[5] === 429, otps);

    const pins = [];
    for (let i = 0; i < 6; i += 1) pins.push((await api('POST', '/pay/send', { token: grace.token, body: { receiverId: bob.userId, amount: '1', pin: '0000' } })).status);
    const rightPinLocked = await api('POST', '/pay/send', { token: grace.token, body: { receiverId: bob.userId, amount: '1', pin: PIN } });
    check('after 5 wrong PINs the PIN is locked: 429, even with the right PIN', pins.slice(0, 5).every((st) => st === 401) && pins[5] === 429 && rightPinLocked.status === 429 && /incorrect PIN/i.test(rightPinLocked.body.message), { pins, right: rightPinLocked.status });
    const pinSignins = [];
    for (let i = 0; i < 11; i += 1) pinSignins.push((await api('POST', '/auth/signin/pin', { body: { userId: grace.userId, pin: '0000' } })).status);
    check('PIN sign-in for one account is throttled (429)', pinSignins.includes(429) && pinSignins.every((st) => st < 500), pinSignins);

    process.env.PIN_MAX_CONCURRENT_CHECKS = '3';
    await resetLimits();
    const burst = await Promise.all(Array.from({ length: 30 }, () => api('POST', '/pay/send', { token: grace.token, body: { receiverId: bob.userId, amount: '1', pin: '0000' } })));
    process.env.PIN_MAX_CONCURRENT_CHECKS = '1000';
    const checked = burst.filter((r) => r.status === 401).length;
    check('30 parallel wrong PINs: at most 5 - 1 + 3 are checked, the rest 429, no 500', checked <= 7 && burst.every((r) => r.status === 401 || r.status === 429), { checked, statuses: burst.map((r) => r.status) });

    await resetLimits();
    process.env.THROTTLE_DEFAULT_PER_MINUTE = '5';
    const health = [];
    for (let i = 0; i < 6; i += 1) health.push((await api('GET', '/status-check')).status);
    process.env.THROTTLE_DEFAULT_PER_MINUTE = '100000';
    check('the global per-IP budget answers 429 past its limit', health.slice(0, 5).every((st) => st === 200) && health[5] === 429, health);
    const throttleKeys = await redis.keys(`${E2E_REDIS_PREFIX}throttle:*`);
    check('throttle counters live in Redis', throttleKeys.length > 0, throttleKeys.length);
    await resetLimits();
  });

  await section('PIN sign-in lockout: separate from the money PIN, hard lock in Postgres; OTP attempts (B20)', async () => {
    await resetLimits();
    const ivy = await signUpAndIn('ivy_e2e', 'ng_ngn');
    await deposit(ivy.email, 5_000);
    await resetLimits();
    const pinSignIn = (pin) => api('POST', '/auth/signin/pin', { body: { userId: ivy.userId, pin } });
    const lockOf = async () => (await prisma.user.findUnique({ where: { id: ivy.userId }, select: { pinSignInLockedAt: true } })).pinSignInLockedAt;

    // m6: PIN sign-in goes through its lockout.
    const firstFive = [];
    for (let i = 0; i < 5; i += 1) firstFive.push((await pinSignIn('0000')).status);
    const rightPinLocked = await pinSignIn(PIN);
    check('after 5 wrong PIN sign-ins the right PIN is refused for the window (429): sign-in goes through the lockout', firstFive.every((st) => st === 401) && rightPinLocked.status === 429, { firstFive, right: rightPinLocked.status });
    const moneyPin = await api('POST', '/pay/send', { token: ivy.token, body: { receiverId: bob.userId, amount: '1', pin: PIN } });
    check('PIN sign-in failures (anyone with the userId can cause them) never freeze the money-PIN check', moneyPin.status === 201, { status: moneyPin.status, body: moneyPin.body });

    // The short window passes (its key goes, as after 15 minutes); 5 more wrong PINs the same day hard-lock sign-in.
    await deleteRedisKeys('pin:signin:fail:*');
    await deleteRedisKeys('throttle:*');
    const nextFive = [];
    for (let i = 0; i < 5; i += 1) nextFive.push((await pinSignIn('1111')).status);
    check('the 10th wrong PIN sign-in within 24h hard-locks PIN sign-in, recorded in Postgres (403)', nextFive.slice(0, 4).every((st) => st === 401) && nextFive[4] === 403 && (await lockOf()) !== null, { nextFive });

    await redis.flushdb();
    const afterFlush = await pinSignIn(PIN);
    check('the hard lock survives a Redis flush: the right PIN is still refused (403), with how to unlock it', afterFlush.status === 403 && /password/i.test(afterFlush.body?.message ?? ''), afterFlush);

    const relog = await signIn(ivy.email);
    const clearedBySignIn = (await lockOf()) === null;
    const pinWorks = await pinSignIn(PIN);
    check('a password + email-code sign-in lifts the hard lock; the right PIN then signs in', relog.status === 200 && clearedBySignIn && pinWorks.status === 200 && Boolean(pinWorks.body.accessToken), { relog: relog.status, clearedBySignIn, pin: pinWorks.status });

    await prisma.user.update({ where: { id: ivy.userId }, data: { pinSignInLockedAt: new Date() } });
    const forgot = await api('POST', '/user/forgot-pin', { token: relog.token, body: { email: ivy.email } });
    const reset = await api('POST', '/user/reset-pin', { token: relog.token, body: { email: ivy.email, code: signInCodes.get(ivy.email), pin: PIN, confirmPin: PIN } });
    const clearedByReset = (await lockOf()) === null;
    const pinAfterReset = await pinSignIn(PIN);
    check('a PIN reset lifts the hard lock too', forgot.status === 200 && reset.status === 200 && clearedByReset && pinAfterReset.status === 200, { forgot: forgot.status, reset: reset.status, clearedByReset, pin: pinAfterReset.status });

    // One-time codes die after 5 misses, whatever addresses the guesses come from.
    await resetLimits();
    const started = await api('POST', '/auth/signin', { body: { email: ivy.email, password: PASSWORD } });
    const code = signInCodes.get(ivy.email);
    const wrongCode = code === '000000' ? '111111' : '000000';
    const misses = [];
    for (let i = 0; i < 5; i += 1) misses.push((await api('POST', '/auth/signin/verify', { body: { userId: started.body.userId, code: wrongCode } })).status);
    const rightButDead = await api('POST', '/auth/signin/verify', { body: { userId: started.body.userId, code } });
    const otpRow = await prisma.otp.findFirst({ where: { userId: ivy.userId, purpose: 'SIGN_IN', verifiedAt: null }, orderBy: { createdAt: 'desc' } });
    check('after 5 wrong codes the sign-in code is dead: the right code is refused', misses.every((st) => st === 400) && rightButDead.status === 400 && otpRow?.attempts === 5, { misses, right: rightButDead.status, attempts: otpRow?.attempts });
    const fresh = await signIn(ivy.email);
    check('a newly requested code works', fresh.status === 200, fresh);
    await resetLimits();
  });

  await section('Deposits credit what Flutterwave settled; deposits we cannot credit are parked (B28, B37, B42)', async () => {
    await resetLimits();
    const kate = await signUpAndIn('kate_e2e', 'ng_ngn');
    const redeliver = (id) => flutterwaveWebhook({ event: 'charge.completed', data: { id, amount: 99_999_999 } });
    const parkedFor = (id) => prisma.unmatchedDeposit.findMany({ where: { provider: 'flutterWave', providerTransactionId: String(id) } });

    const net = await deposit(kate.email, 10_000, { settled: 9_860 });
    const row = await prisma.fiatTransaction.findUnique({ where: { reference: net.reference } });
    await notificationQueueIdle();
    check('B28/L4: a 10,000 charge with 9,860 settled credits 9,860 and records amount 9,860 + fee 140 = totalAmount 10,000; the customer is told 9,860', net.response.status === 200 && (await balanceOf(kate.userId)).equals(9860) && row.amount.equals(9860) && row.totalAmount.equals(10_000) && row.fee.equals(140) && row.amount.plus(row.fee).equals(row.totalAmount) && notifyEvents.some((e) => e.kind === 'deposit.credited' && e.fiatTransactionId === row.id), { response: net.response.body, amount: String(row?.amount), fee: String(row?.fee), totalAmount: String(row?.totalAmount) });
    const history = await api('GET', '/pay/transactions', { token: kate.token });
    const shown = history.body?.data?.items?.find?.((t) => t.reference === net.reference);
    check('B28/L4: the history shows the credited 9,860 (formattedAmount, amountLocal), the charged 10,000 only as totalAmount, and the summary counts 9,860 received', history.status === 200 && shown?.formattedAmount === '+₦9,860.00' && shown?.amountLocal === '9860.00' && shown?.fee === '140.00' && shown?.totalAmount === '10000.00' && history.body.data.analytics.totalReceived === 9860, { shown, analytics: history.body?.data?.analytics });
    const constraintRefused = await prisma.fiatTransaction.update({ where: { id: row.id }, data: { totalAmount: 9_860 } }).then(() => null, (error) => error.message);
    check('L4: the database refuses a fiat row whose amount + fee is not its totalAmount', /fiat_transactions_amounts_add_up_check/.test(constraintRefused ?? ''), constraintRefused);

    const cases = [
      ['no amount_settled', { settled: 'omit' }, 'SETTLED_AMOUNT_MISSING', 5_000],
      ['amount_settled above the amount', { settled: 5_001 }, 'SETTLED_AMOUNT_INVALID', 5_000],
      ['amount_settled of 0', { settled: 0 }, 'SETTLED_AMOUNT_INVALID', 5_000],
      ['amount_settled with 3 decimals', { settled: 4_999.999 }, 'SETTLED_AMOUNT_INVALID', 5_000],
      ['amount_settled as hex text', { settled: '0x1388' }, 'SETTLED_AMOUNT_INVALID', 5_000],
      ['an amount with 3 decimals (never rounded)', { settled: 100 }, 'AMOUNT_PRECISION', 100.555],
      ['a card payment', { paymentType: 'card' }, 'UNSUPPORTED_PAYMENT_TYPE', 5_000],
    ];
    for (const [label, options, reason, amount] of cases) {
      const before = await balanceOf(kate.userId);
      const sent = await deposit(kate.email, amount, options);
      const parked = await parkedFor(sent.id);
      check(`B28/B37: ${label} is not credited; parked as ${reason}, answered 200`, sent.response.status === 200 && (await balanceOf(kate.userId)).equals(before) && !(await prisma.fiatTransaction.findUnique({ where: { reference: sent.reference } })) && parked.length === 1 && parked[0].reason === reason && parked[0].userId === kate.userId && parked[0].customerEmail === null, { response: sent.response.body, parked });
    }

    const stranger = await deposit('Nobody.Here@Example.TEST', 3_000);
    const replays = await Promise.all(Array.from({ length: 5 }, () => redeliver(stranger.id)));
    const strangerRows = await parkedFor(stranger.id);
    check('B37: a charge for an unknown email is parked once, with only what resolving needs; 5 parallel redeliveries answer 200', stranger.response.status === 200 && replays.every((r) => r.status === 200) && strangerRows.length === 1 && strangerRows[0].reason === 'UNKNOWN_CUSTOMER' && strangerRows[0].userId === null && strangerRows[0].customerEmail === 'nobody.here@example.test' && strangerRows[0].amount.equals(3000) && strangerRows[0].amountSettled.equals(3000) && strangerRows[0].providerReference === stranger.reference && strangerRows[0].status === 'NEEDS_REVIEW', { replays: replays.map((r) => r.status), strangerRows });
    // The customer appears later: a redelivery still never re-decides a parked deposit.
    flw.charges.get(String(stranger.id)).customer.email = kate.email;
    const later = await redeliver(stranger.id);
    check('B37: a parked deposit is never re-evaluated by a redelivery (a person decides)', later.status === 200 && later.body.alreadyProcessed === true && !(await prisma.fiatTransaction.findUnique({ where: { reference: stranger.reference } })) && (await parkedFor(stranger.id)).length === 1, later.body);
    check('B37: the provider body never reaches the stored row (its amount 99,999,999 is ignored)', !(await prisma.unmatchedDeposit.findFirst({ where: { amount: 99_999_999 } })));
    const ledger = await ledgerViolations();
    check('ledger chains are intact after the deposit checks', ledger.problems.length === 0, ledger.problems.slice(0, 5));
  });

  await section('Sends: idempotency key, per-send maximum (B39)', async () => {
    await resetLimits();
    const leo = await signUpAndIn('leo_e2e', 'ng_ngn');
    const mia = await signUpAndIn('mia_e2e', 'ng_ngn');
    await deposit(leo.email, 50_000);
    const send = (body) => api('POST', '/pay/send', { token: leo.token, body: { receiverId: mia.userId, pin: PIN, ...body } });
    const sendRows = (key) => prisma.fiatTransaction.count({ where: { userId: leo.userId, type: 'SEND', ...(key ? { idempotencyKey: key } : {}) } });

    const key = `send-${randomUUID()}`;
    const first = await send({ amount: '1000', idempotencyKey: key });
    const again = await send({ amount: '1000', idempotencyKey: key });
    check('B39: a repeated send with the same key returns the first result (same reference) and moves money once', first.status === 201 && again.status === 201 && again.body.data.reference === first.body.data.reference && again.body.data.amount === first.body.data.amount && (await sendRows(key)) === 1 && (await balanceOf(mia.userId)).equals(1000), { first: first.body, again: again.body });

    const parallelKey = `send-${randomUUID()}`;
    const leoBefore = await balanceOf(leo.userId);
    const parallel = await Promise.all(Array.from({ length: 10 }, () => send({ amount: '500', idempotencyKey: parallelKey })));
    const references = new Set(parallel.map((r) => r.body?.data?.reference));
    check('B39: 10 parallel sends with one key: one transfer, every answer 201 with the same reference', parallel.every((r) => r.status === 201) && references.size === 1 && (await sendRows(parallelKey)) === 1 && (await balanceOf(mia.userId)).equals(1500) && (await balanceOf(leo.userId)).equals(leoBefore.minus((await prisma.fiatTransaction.findFirst({ where: { idempotencyKey: parallelKey } })).totalAmount)), { statuses: parallel.map((r) => r.status), references: [...references] });

    const otherAmount = await send({ amount: '999', idempotencyKey: key });
    const otherReceiver = await api('POST', '/pay/send', { token: leo.token, body: { receiverId: alice.userId, amount: '1000', pin: PIN, idempotencyKey: key } });
    check('B39: the same key for another amount or recipient is refused (409), nothing moves', otherAmount.status === 409 && otherReceiver.status === 409 && (await sendRows()) === 2, { otherAmount, otherReceiver });
    const badKey = await send({ amount: '10', idempotencyKey: 'short' });
    check('B39: a malformed key is refused at the boundary (422)', badKey.status === 422, badKey);
    const noKey = [await send({ amount: '10' }), await send({ amount: '10' })];
    check('B39: without a key, every send is its own transfer (old app builds unchanged)', noKey.every((r) => r.status === 201) && noKey[0].body.data.reference !== noKey[1].body.data.reference, noKey.map((r) => r.status));

    const ng = await prisma.fiatCurrencyConfig.findFirstOrThrow({ where: { countryCode: 'NG' } });
    await prisma.fiatCurrencyConfig.update({ where: { id: ng.id }, data: { maxSend: 2_000 } });
    const over = await send({ amount: '2000.01' });
    const atMax = await send({ amount: '2000' });
    await prisma.fiatCurrencyConfig.update({ where: { id: ng.id }, data: { maxSend: null } });
    const overWithdrawMax = await send({ amount: '2000000.01' });
    check('B39: a send above the country\'s maxSend is refused (400); at the max it goes; with none set, maxWithdraw applies', over.status === 400 && /at most/.test(over.body.message) && atMax.status === 201 && overWithdrawMax.status === 400 && /at most/.test(overWithdrawMax.body.message), { over: over.body, atMax: atMax.status, overWithdrawMax: overWithdrawMax.body });
    const settings = app.get(PlatformSettingsService);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { fiatSendMax: 1_500 } });
    settings.cache = null;
    const overPlatform = await send({ amount: '1600' });
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { fiatSendMax: 5_000_000 } });
    settings.cache = null;
    check('B39: the platform fiatSendMax the app shows also caps a send (400)', overPlatform.status === 400 && /at most/.test(overPlatform.body.message), overPlatform.body);
    const crossCurrency = await api('POST', '/pay/send', { token: leo.token, body: { receiverId: carol.userId, amount: '10', pin: PIN, idempotencyKey: `send-${randomUUID()}` } });
    check('sending to another currency is still refused (400)', crossCurrency.status === 400, crossCurrency.body);
  });

  await section('Withdrawals: idempotency key (B32); Flutterwave keys changed before submit (n2); paid after refund (B42)', async () => {
    await resetLimits();
    const nina = await signUpAndIn('nina_e2e', 'ng_ngn');
    await deposit(nina.email, 60_000);
    const payout = await addPayoutAccount(nina.userId);
    flw.payoutMode = 'accept';
    const withdraw = (amount, idempotencyKey) => api('POST', '/pay/withdraw', { token: nina.token, body: { amount, payoutAccountId: payout.id, pin: PIN, ...(idempotencyKey ? { idempotencyKey } : {}) } });
    const withdrawRows = () => prisma.fiatTransaction.findMany({ where: { userId: nina.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'asc' } });
    const payoutsFor = async () => { const refs = new Set((await withdrawRows()).map((r) => r.reference)); return flw.payoutCalls.filter((c) => refs.has(c.reference)).length; };

    const key = `wd-${randomUUID()}`;
    const first = await withdraw('2000', key);
    const repeat = await withdraw('2000', key); // inside the 2-minute window: a replay, not a 429
    check('B32: a repeated withdrawal with the same key (inside the 2-minute window) answers as the first and pays out once', first.status === 201 && repeat.status === 201 && JSON.stringify(repeat.body) === JSON.stringify(first.body) && (await withdrawRows()).length === 1 && (await payoutsFor()) === 1, { first, repeat });
    const mismatch = await withdraw('2500', key);
    check('B32: the same key for another amount is refused (409)', mismatch.status === 409 && (await withdrawRows()).length === 1, mismatch);
    const noKeyInWindow = await withdraw('1000');
    check('the 2-minute limit still holds for a new withdrawal (429)', noKeyInWindow.status === 429, noKeyInWindow);

    // L1: Flutterwave later reports the first payout FAILED (refunded). A replay of its key must not say "initiated".
    const firstRow = (await withdrawRows())[0];
    flw.transfers.get(String(firstRow.providerTransactionId)).status = 'FAILED';
    const failedHook = await flutterwaveWebhook({ event: 'transfer.completed', data: { id: Number(firstRow.providerTransactionId) } });
    const failedReplay = await withdraw('2000', key);
    check('L1: a replay of a fiat withdrawal that later failed answers 409 "did not go through", never "initiated"; nothing new is paid out', failedHook.status === 200 && (await prisma.fiatTransaction.findUnique({ where: { id: firstRow.id } })).status === 'FAILED' && failedReplay.status === 409 && /did not go through/.test(failedReplay.body?.message ?? '') && (await withdrawRows()).length === 1 && (await payoutsFor()) === 1, { failedHook: failedHook.status, failedReplay });

    await resetLimits();
    const parallelKey = `wd-${randomUUID()}`;
    const balanceBefore = await balanceOf(nina.userId);
    const parallel = await Promise.all(Array.from({ length: 8 }, () => withdraw('3000', parallelKey)));
    const parallelRows = (await withdrawRows()).filter((r) => r.idempotencyKey === parallelKey);
    check('B32: 8 parallel withdrawals with one key: one row, one payout, one debit, no 500', parallelRows.length === 1 && (await payoutsFor()) === 2 && (await balanceOf(nina.userId)).equals(balanceBefore.minus(parallelRows[0].totalAmount)) && parallel.some((r) => r.status === 201) && parallel.every((r) => r.status === 201 || r.status === 429), parallel.map((r) => r.status));

    await resetLimits();
    flw.payoutMode = 'reject';
    const refusedKey = `wd-${randomUUID()}`;
    const refused = await withdraw('1500', refusedKey);
    const refusedRow = (await withdrawRows()).at(-1);
    flw.payoutMode = 'accept';
    await resetLimits();
    const retried = await withdraw('1500', refusedKey);
    check('B32: a refused withdrawal frees its key; a retry with it is a new withdrawal', refused.status === 400 && refusedRow.status === 'FAILED' && refusedRow.idempotencyKey === null && retried.status === 201 && (await withdrawRows()).at(-1).idempotencyKey === refusedKey, { refused: refused.status, retried: retried.status });

    // n2: the keys change after the withdrawal is recorded (debited) and before it is submitted.
    await resetLimits();
    const flwService = app.get(FlutterWaveService);
    const realInitiate = flwService.initiateTransfer;
    const callsBefore = flw.payoutCalls.length;
    const beforeN2 = await balanceOf(nina.userId);
    const rotated = await withPatched(flwService, 'initiateTransfer', async (input) => {
      await prisma.platformSetting.update({ where: { key: 'default' }, data: { flutterWaveSecretKey: 'FLWSECK_TEST-rotated-key-0000' } });
      return realInitiate.call(flwService, input);
    }, () => withdraw('2000', `wd-${randomUUID()}`));
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { flutterWaveSecretKey: SECRETS.flutterWaveSecretKey } });
    const n2Row = (await withdrawRows()).at(-1);
    const n2Entries = await prisma.fiatBalanceHistory.findMany({ where: { transactionId: n2Row.id } });
    check('n2: keys changed between recording and submitting: nothing is sent, the withdrawal fails and is refunded exactly once', rotated.status === 400 && flw.payoutCalls.length === callsBefore && n2Row.status === 'FAILED' && n2Entries.length === 2 && (await balanceOf(nina.userId)).equals(beforeN2), { rotated, calls: flw.payoutCalls.length - callsBefore, status: n2Row.status, entries: n2Entries.length, balance: String(await balanceOf(nina.userId)) });

    // B42: Flutterwave reports SUCCESSFUL for a withdrawal we already refunded: flagged for a person, once.
    const refundedRow = refusedRow;
    const transferId = 88_555;
    flw.transfers.set(String(transferId), { id: transferId, reference: refundedRow.reference, amount: Number(refundedRow.amount), currency: 'NGN', status: 'SUCCESSFUL', complete_message: 'Transaction was successful' });
    const paid = await Promise.all(Array.from({ length: 3 }, () => flutterwaveWebhook({ event: 'transfer.completed', data: { id: transferId } })));
    const paidRow = await prisma.fiatTransaction.findUnique({ where: { id: refundedRow.id } });
    const paidLogs = capturedLogs.filter((l) => l.includes(`withdrawal=${refundedRow.id} paid after refund`));
    check('B42/L2: a SUCCESSFUL transfer after a refund flags the withdrawal for review once and logs every delivery at error, answered 200, no money moved', paid.every((r) => r.status === 200) && paidRow.status === 'FAILED' && paidRow.needsReview === true && paidRow.reviewReason === 'paid-after-refund' && paidLogs.length === 3 && paidLogs.every((l) => l.startsWith('ERROR')) && paidLogs.filter((l) => l.includes('flagged for review')).length === 1 && (await prisma.fiatBalanceHistory.count({ where: { transactionId: refundedRow.id } })) === 2, { statuses: paid.map((r) => r.status), needsReview: paidRow.needsReview, reason: paidRow.reviewReason, paidLogs });
    // L2: a row already flagged for a lesser reason is re-flagged paid-after-refund, and the log says so.
    await prisma.fiatTransaction.update({ where: { id: n2Row.id }, data: { needsReview: true, reviewReason: 'no-record-refund-disabled' } });
    flw.transfers.set('88556', { id: 88_556, reference: n2Row.reference, amount: Number(n2Row.amount), currency: 'NGN', status: 'SUCCESSFUL', complete_message: 'Transaction was successful' });
    const paidFlagged = await flutterwaveWebhook({ event: 'transfer.completed', data: { id: 88_556 } });
    const n2After = await prisma.fiatTransaction.findUnique({ where: { id: n2Row.id } });
    check('L2: paid after refund on a row already flagged for another reason overwrites the reason to paid-after-refund and logs it', paidFlagged.status === 200 && n2After.needsReview === true && n2After.reviewReason === 'paid-after-refund' && capturedLogs.some((l) => l.startsWith('ERROR') && l.includes(`withdrawal=${n2Row.id} paid after refund: flagged for review`)) && (await prisma.fiatBalanceHistory.count({ where: { transactionId: n2Row.id } })) === 2, { paidFlagged, reason: n2After.reviewReason });

    // Reviewer note 4: the rescan script puts no-record-refund-disabled rows back in the scan once refunds are on.
    await resetLimits();
    flw.payoutMode = 'timeout';
    await withdraw('1000', `wd-${randomUUID()}`);
    flw.payoutMode = 'accept';
    const stuck = (await withdrawRows()).at(-1);
    await prisma.fiatTransaction.update({ where: { id: stuck.id }, data: { needsReview: true, reviewReason: 'no-record-refund-disabled' } });
    const script = path.join(ROOT, 'scripts/reconcile-rescan-refund-disabled.js');
    const run = (args, env) => require('node:child_process').spawnSync(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, ...env }, encoding: 'utf8' });
    const dry = run([], {});
    const refusedApply = run(['--apply'], {});
    const stillFlagged = (await prisma.fiatTransaction.findUnique({ where: { id: stuck.id } })).needsReview;
    const applied = run(['--apply'], { RECONCILE_REFUND_ON_NOT_FOUND: 'true' });
    const cleared = await prisma.fiatTransaction.findUnique({ where: { id: stuck.id } });
    const second = run(['--apply'], { RECONCILE_REFUND_ON_NOT_FOUND: 'true' });
    check('rescan script: dry run changes nothing, --apply needs the flag on, then clears exactly the flagged open rows and reports 0 remaining; a rerun changes 0', dry.status === 0 && /1 open withdrawal/.test(dry.stdout) && refusedApply.status === 1 && stillFlagged === true && applied.status === 0 && cleared.needsReview === false && cleared.reviewReason === null && cleared.status === 'PROCESSING' && /done: 1 .*remaining flagged: 0/.test(applied.stdout) && second.status === 0 && /done: 0 .*remaining flagged: 0/.test(second.stdout), { dry: dry.stdout, refusedApply: refusedApply.stderr, applied: applied.stdout, second: second.stdout });

    // L8: a flagged row locked by another transaction is retried, not dropped, and the remaining count is printed.
    await resetLimits();
    flw.payoutMode = 'timeout';
    await withdraw('1000', `wd-${randomUUID()}`);
    flw.payoutMode = 'accept';
    const lockedRow = (await withdrawRows()).at(-1);
    await prisma.fiatTransaction.updateMany({ where: { id: { in: [stuck.id, lockedRow.id] } }, data: { needsReview: true, reviewReason: 'no-record-refund-disabled' } });
    const { Client } = require('pg');
    const locker = new Client({ connectionString: process.env.DATABASE_URL });
    await locker.connect();
    let lockedRun;
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM fiat_transactions WHERE id = $1 FOR UPDATE', [lockedRow.id]);
      const running = util.promisify(require('node:child_process').execFile)(process.execPath, [script, '--apply'], { env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, RECONCILE_REFUND_ON_NOT_FOUND: 'true' }, encoding: 'utf8' }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
      await sleep(1_500);
      await locker.query('ROLLBACK');
      lockedRun = await running;
    } finally {
      await locker.end();
    }
    const [stuckAfter, lockedAfter] = await Promise.all([prisma.fiatTransaction.findUnique({ where: { id: stuck.id } }), prisma.fiatTransaction.findUnique({ where: { id: lockedRow.id } })]);
    check('L8: rescan with one flagged row locked: clears the other, retries the locked one once released, prints remaining 0, exit 0', lockedRun.code === 0 && /locked by another transaction; retrying/.test(lockedRun.stdout) && /done: 2 .*remaining flagged: 0/.test(lockedRun.stdout) && !stuckAfter.needsReview && !lockedAfter.needsReview, lockedRun);
    await prisma.fiatTransaction.updateMany({ where: { id: { in: [stuck.id, lockedRow.id] } }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
  });

  await section('KYC tier limits on sends, withdrawals and crypto buys (B38)', async () => {
    await resetLimits();
    const oscar = await signUpAndIn('oscar_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const pia = await signUpAndIn('pia_e2e', 'ng_ngn');
    await deposit(oscar.email, 200_000);
    const payout = await addPayoutAccount(oscar.userId);
    const ng = await prisma.fiatCurrencyConfig.findFirstOrThrow({ where: { countryCode: 'NG' } });
    const tier = await prisma.kycTierRule.create({ data: { level: 9, title: 'e2e limits', dailyLimitLocal: 10_000, monthlyLimitLocal: 25_000, requirements: [], documentTypes: [], fiatCurrencyConfigId: ng.id } });
    await prisma.userProfile.update({ where: { userId: oscar.userId }, data: { kycTierId: tier.id } });
    const send = (amount) => api('POST', '/pay/send', { token: oscar.token, body: { receiverId: pia.userId, amount, pin: PIN } });
    const counted = async () => (await prisma.fiatTransaction.aggregate({ where: { userId: oscar.userId, type: { in: ['SEND', 'WITHDRAW'] }, status: { in: ['PENDING', 'PROCESSING', 'COMPLETED'] } }, _sum: { amount: true } }))._sum.amount ?? new Prisma.Decimal(0);

    // 20 sends of 600 meet at the limit check (PIN hash skipped, each insert slowed): 16 fit under 10,000, never more.
    await createSlowFiatInsertTrigger(0.05);
    let parallel;
    try {
      parallel = await withPatched(UserPinGuard.prototype, 'canActivate', async () => true, () => Promise.all(Array.from({ length: 20 }, () => send('600'))));
    } finally {
      await dropSlowFiatInsertTrigger();
    }
    const accepted = parallel.filter((r) => r.status === 201).length;
    check('B38: 20 parallel sends of 600 against a 10,000 daily limit: exactly 16 go, the rest are refused (400), never past the limit', accepted === 16 && (await counted()).equals(9600) && parallel.filter((r) => r.status === 400).every((r) => /daily limit/.test(r.body.message)) && parallel.every((r) => r.status < 500), { accepted, counted: String(await counted()), statuses: parallel.map((r) => r.status) });
    const overByOne = await send('400.01');
    const exact = await send('400');
    check('B38: the limit is exact: 400.01 more is refused, 400 more (to exactly 10,000) goes', overByOne.status === 400 && exact.status === 201 && (await counted()).equals(10_000), { overByOne: overByOne.body, exact: exact.status });

    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: 12_000 } });
    const balanceBefore = await balanceOf(oscar.userId);
    const overWithdraw = await api('POST', '/pay/withdraw', { token: oscar.token, body: { amount: '2000.01', payoutAccountId: payout.id, pin: PIN } });
    check('B38: withdrawals count against the same limit: 2,000.01 more is refused before anything is debited or sent', overWithdraw.status === 400 && /daily limit/.test(overWithdraw.body.message) && (await balanceOf(oscar.userId)).equals(balanceBefore), overWithdraw.body);
    await resetLimits();
    const okWithdraw = await api('POST', '/pay/withdraw', { token: oscar.token, body: { amount: '2000', payoutAccountId: payout.id, pin: PIN } });
    check('B38: a withdrawal that fits is accepted', okWithdraw.status === 201, okWithdraw.body);

    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: 100_000 } });
    const toMonth = await send('13000');
    const overMonth = await send('0.01');
    check('B38: the monthly limit holds too (25,000: 25,000 used, 0.01 more refused)', toMonth.status === 201 && overMonth.status === 400 && /monthly limit/.test(overMonth.body.message), { toMonth: toMonth.status, overMonth: overMonth.body });

    // Crypto buys count; a buy over the limit is refused before a Quidax order is placed.
    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: 40_000, monthlyLimitLocal: 1_000_000 } });
    const buy = () => api('POST', '/crypto/buy', { token: oscar.token, body: { idempotencyKey: randomUUID(), amount: 16000, token: 'USDT', network: 'tron', pin: PIN } });
    const initiateBefore = quidax.initiateCalls;
    const overBuy = await buy(); // 25,000 + 16,000 > 40,000
    check('B38: a crypto buy past the daily limit is refused (400) before any Quidax order', overBuy.status === 400 && /daily limit/.test(overBuy.body.message) && quidax.initiateCalls === initiateBefore, { overBuy: overBuy.body, calls: quidax.initiateCalls - initiateBefore });
    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: 50_000 } });
    const okBuy = await buy();
    const afterBuy = await send('9000.01'); // 25,000 + 16,000 + 9,000.01 > 50,000
    check('B38: a placed buy counts toward the limit for later sends', okBuy.status === 201 && afterBuy.status === 400 && /daily limit/.test(afterBuy.body.message), { okBuy: okBuy.status, afterBuy: afterBuy.body });
    // A failed withdrawal moved nothing and stops counting.
    await prisma.fiatTransaction.updateMany({ where: { userId: oscar.userId, type: 'WITHDRAW' }, data: { status: 'FAILED' } });
    const afterRefund = await send('9000.01');
    check('B38: failed and refunded withdrawals do not count', afterRefund.status === 201, afterRefund.body);
    await prisma.userProfile.update({ where: { userId: oscar.userId }, data: { kycTierId: null } });
    await prisma.kycTierRule.delete({ where: { id: tier.id } });
    const ledger = await ledgerViolations();
    check('ledger chains are intact after the limit checks', ledger.problems.length === 0, ledger.problems.slice(0, 5));
  });

  await section('Crypto reconciler: account fingerprint (B62) and unknown statuses (B41)', async () => {
    const HOUR = 60 * 60_000;
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '1000', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
    // Everything already open stays out of this section's runs.
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    const stuck = async () => {
      await resetLimits();
      oxs.withdrawMode = 'timeout';
      const response = await api('POST', '/crypto/withdraw', { token: alice.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5', pin: PIN } });
      oxs.withdrawMode = 'accept';
      const row = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
      if (response.status >= 300 || row.status !== 'pending') throw new Error(`could not make a stuck crypto withdrawal: ${util.inspect(response.body)}`);
      await prisma.cryptoTransaction.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR), nextReconcileAt: new Date(Date.now() - 25 * HOUR) } });
      return row;
    };
    const noAccount = await stuck();
    const otherAccount = await stuck();
    const sameAccount = await stuck();
    const weird = await stuck();
    await prisma.cryptoTransaction.update({ where: { id: noAccount.id }, data: { providerAccount: null } });
    await prisma.cryptoTransaction.update({ where: { id: otherAccount.id }, data: { providerAccount: 'unknown:00000000deadbeef' } });
    oxs.ledger.push({ id: 'oxs-tx-weird', refId: weird.reference, idempotencyKey: weird.id, walletId: 'oxs-wallet-alice', txType: 'outgoing', status: 'SUSPENDED_BY_COMPLIANCE', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '5', raw: '5000000' }, totalAmount: null, totalFee: null, txHash: null, confirmation: '0', confirmed: false, confirmedAt: null });
    oxs.listMode = 'normal';
    await reconciler.runOnce();
    const after = async (row) => prisma.cryptoTransaction.findUnique({ where: { id: row.id } });
    const [a, b, c, d] = await Promise.all([after(noAccount), after(otherAccount), after(sameAccount), after(weird)]);
    check('B62: a day-old "no record" withdrawal with no account recorded is flagged (provider-account-unknown), never failed', a.status === 'pending' && a.needsReview && a.reviewReason === 'provider-account-unknown' && a.idempotencyKey !== null, { status: a.status, reason: a.reviewReason });
    check('B62: one sent with other keys than today\'s is flagged (provider-account-changed), never failed', b.status === 'pending' && b.needsReview && b.reviewReason === 'provider-account-changed', { status: b.status, reason: b.reviewReason });
    check('B62: one sent with today\'s keys is failed and its hold released, as before', c.status === 'failed' && !c.needsReview, { status: c.status });
    check('B41: the reconciler flags a withdrawal OpenXSwitch reports with an unknown status, never settles it', d.status === 'pending' && d.needsReview && d.reviewReason === 'unknown-provider-status', { status: d.status, reason: d.reviewReason });
    oxs.ledger.length = 0;
  });

  await section('PIN sign-in: a correct PIN between wrong ones does not refill the day budget (n1)', async () => {
    await resetLimits();
    const quinn = await signUpAndIn('quinn_e2e', 'ng_ngn');
    const pinSignIn = (pin) => api('POST', '/auth/signin/pin', { body: { userId: quinn.userId, pin } });
    const wrong = [];
    for (let i = 0; i < 9; i += 1) {
      if (i === 5) { await deleteRedisKeys('pin:signin:fail:*'); await deleteRedisKeys('throttle:*'); } // the short window passes after 5
      wrong.push((await pinSignIn('0000')).status);
    }
    // The per-account request throttle is a separate guard (B27): cleared so only the lockout decides.
    await deleteRedisKeys('pin:signin:fail:*');
    await deleteRedisKeys('throttle:*');
    const right = await pinSignIn(PIN);
    const tenth = await pinSignIn('0000');
    const locked = (await prisma.user.findUnique({ where: { id: quinn.userId }, select: { pinSignInLockedAt: true } })).pinSignInLockedAt;
    check('n1: 9 wrong PINs, the right one (signs in), then 1 wrong: the 10th wrong in 24h hard-locks (403, recorded in Postgres)', wrong.every((st) => st === 401) && right.status === 200 && tenth.status === 403 && locked !== null, { wrong, right: right.status, tenth: tenth.status });
    await resetLimits();
  });

  await section('Auth hardening: one code, one use (B63); code budgets per destination (B61); audit IPs (B49); first device (B30)', async () => {
    await resetLimits();
    const NEW_PASSWORD = 'An0ther-Secret-Pw7';
    const ip = (n) => ({ 'x-forwarded-for': `203.0.113.${n}` });

    // B63: one password reset code, four parallel resets.
    const rita = await signUpAndIn('otprace_e2e', 'ng_ngn');
    await resetLimits();
    const forgot = await forgotPassword(rita.email);
    const resetCode = signInCodes.get(rita.email);
    const resets = await Promise.all(Array.from({ length: 4 }, (_, i) => api('POST', '/auth/reset-password', { body: { email: rita.email, code: resetCode, newPassword: `${NEW_PASSWORD}${i}`, confirmNewPassword: `${NEW_PASSWORD}${i}` } })));
    const resetOk = resets.filter((r) => r.status === 200);
    const winner = resets.findIndex((r) => r.status === 200);
    const audits = await prisma.userAuditLog.count({ where: { userId: rita.userId, action: 'PASSWORD_RESET_COMPLETED' } });
    const signinWithWinner = await api('POST', '/auth/signin', { body: { email: rita.email, password: `${NEW_PASSWORD}${winner}` } });
    check('B63: four parallel password resets with one code: exactly one succeeds, the rest are refused (400)', forgot.status === 200 && resetOk.length === 1 && resets.filter((r) => r.status === 400).length === 3 && audits === 1 && signinWithWinner.status === 200, { statuses: resets.map((r) => r.status), audits, signin: signinWithWinner.status });
    const reuse = await api('POST', '/auth/reset-password', { body: { email: rita.email, code: resetCode, newPassword: NEW_PASSWORD, confirmNewPassword: NEW_PASSWORD } });
    check('B63: the spent reset code is refused afterwards', reuse.status === 400, reuse.status);

    // B63: one sign-in code, four parallel verifications: one session.
    await resetLimits();
    const sam = await signUpAndIn('otpsam_e2e', 'ng_ngn');
    await resetLimits();
    const started = await api('POST', '/auth/signin', { body: { email: sam.email, password: PASSWORD } });
    const signInCode = signInCodes.get(sam.email);
    const sessionsBefore = await prisma.userSession.count({ where: { userId: sam.userId } });
    const verifies = await Promise.all(Array.from({ length: 4 }, () => api('POST', '/auth/signin/verify', { body: { userId: started.body.userId, code: signInCode } })));
    const sessionsAfter = await prisma.userSession.count({ where: { userId: sam.userId } });
    check('B63: four parallel sign-in verifications with one code: exactly one session', verifies.filter((r) => r.status === 200).length === 1 && verifies.filter((r) => r.status === 400).length === 3 && sessionsAfter === sessionsBefore + 1, { statuses: verifies.map((r) => r.status), sessionsBefore, sessionsAfter });

    // B63: one PIN reset code, four parallel resets.
    await resetLimits();
    const forgotPin = await api('POST', '/user/forgot-pin', { token: sam.token, body: { email: sam.email } });
    const pinCode = signInCodes.get(sam.email);
    const pinResets = await Promise.all(['1357', '2468', '1470', '2580'].map((pin) => api('POST', '/user/reset-pin', { token: sam.token, body: { email: sam.email, code: pinCode, pin, confirmPin: pin } })));
    const pinAudits = await prisma.userAuditLog.count({ where: { userId: sam.userId, action: 'PIN_RESET_COMPLETED' } });
    check('B63: four parallel PIN resets with one code: exactly one succeeds', forgotPin.status === 200 && pinResets.filter((r) => r.status === 200).length === 1 && pinResets.filter((r) => r.status === 400).length === 3 && pinAudits === 1, { statuses: pinResets.map((r) => r.status), pinAudits });

    // B63: phone verification takes the same path.
    await resetLimits();
    const phoneRequest = await api('POST', '/profile/phone-number/otp', { token: sam.token, body: { phoneNumber: sam.phone } });
    const phoneCode = smsCodes.get(sam.phone);
    const phoneHistoryBefore = await prisma.kycHistory.count({ where: { userId: sam.userId, verificationType: 'PHONE' } });
    const phoneVerifies = await Promise.all(Array.from({ length: 4 }, () => api('POST', '/profile/phone-number/verify', { token: sam.token, body: { code: phoneCode } })));
    const phoneHistoryAfter = await prisma.kycHistory.count({ where: { userId: sam.userId, verificationType: 'PHONE' } });
    check('B63: four parallel phone verifications with one code: exactly one is recorded', phoneRequest.status < 300 && phoneVerifies.filter((r) => r.status < 300).length === 1 && phoneHistoryAfter === phoneHistoryBefore + 1, { statuses: phoneVerifies.map((r) => r.status), phoneHistoryBefore, phoneHistoryAfter });

    // B61: codes for one destination are capped however many addresses ask.
    await resetLimits();
    const spread = [];
    for (let n = 1; n <= 11; n += 1) spread.push((await api('POST', '/auth/forgot-password', { headers: ip(n), body: { email: rita.email } })).status);
    check('B61: 11 password-reset code requests for one email from 11 addresses: the 11th is 429', spread.slice(0, 10).every((st) => st === 200) && spread[10] === 429, spread);
    const otherEmail = await api('POST', '/auth/forgot-password', { headers: ip(99), body: { email: sam.email } });
    check('B61: another customer is not blocked by it', otherEmail.status === 200, otherEmail.status);
    await resetLimits();
    const sameIp = [];
    for (let i = 0; i < 6; i += 1) sameIp.push((await api('POST', '/auth/forgot-password', { headers: ip(50), body: { email: rita.email } })).status);
    check('B61: the per-address budget still applies first (6th from one address is 429)', sameIp.slice(0, 5).every((st) => st === 200) && sameIp[5] === 429, sameIp);
    await resetLimits();
    const smsSpread = [];
    for (let n = 1; n <= 11; n += 1) smsSpread.push((await api('POST', '/profile/phone-number/otp', { token: sam.token, headers: ip(n), body: { phoneNumber: sam.phone } })).status);
    check('B61: 11 SMS codes to one phone number from 11 addresses: the 11th is 429', smsSpread.slice(0, 10).every((st) => st < 300) && smsSpread[10] === 429, smsSpread);
    const spacedPhone = await api('POST', '/profile/phone-number/otp', { token: sam.token, headers: ip(77), body: { phoneNumber: ` +${sam.phone.slice(0, 3)} ${sam.phone.slice(3)}` } });
    check('B61: the same number written with + and spaces counts against the same budget', spacedPhone.status === 429, spacedPhone.status);
    const localPhone = await api('POST', '/profile/phone-number/otp', { token: sam.token, headers: ip(78), body: { phoneNumber: `0${sam.phone.slice(3)}` } });
    check('L5: the same number in local form ("0803...") shares the budget of "+234803..." (keyed on the normalised number): 429', localPhone.status === 429, { local: `0${sam.phone.slice(3, 6)}...`, status: localPhone.status });
    await resetLimits();

    // B49: audit IPs come from req.ip (TRUST_PROXY hops), not the first X-Forwarded-For entry a client can write.
    const forged = await api('POST', '/auth/forgot-password', { headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.23' }, body: { email: sam.email } });
    // Written after the answer (B258); the requests from 203.0.113.* above were this customer's too.
    const audit = await waitFor(() => prisma.userAuditLog.findFirst({ where: { userId: sam.userId, action: 'PASSWORD_RESET_REQUESTED', ipAddress: { notIn: ['203.0.113.99'] } }, orderBy: { createdAt: 'desc' } }));
    check('B49: the audit log records the address the trusted proxy saw, not a forged X-Forwarded-For entry', forged.status === 200 && audit?.ipAddress === '198.51.100.23', audit?.ipAddress);
    await resetLimits();

    // B30: two first sign-ins at once (PIN sign-in, two devices): exactly one is the first device.
    process.env.PIN_MAX_CONCURRENT_CHECKS = '1000';
    const results30 = [];
    for (const name of ['devone_e2e', 'devtwo_e2e', 'devsix_e2e']) {
      phoneCounter += 1;
      const email = `${name}@e2e.tencoinx.test`;
      const signup = await api('POST', '/auth/signup', { body: { country_id: 'ng_ngn', firstName: legacyFirstName(name), lastName: 'Tester', username: name, email, phone: `23481${String(10_000_000 + phoneCounter)}`, password: PASSWORD, confirmPassword: PASSWORD, pin: PIN, confirmPin: PIN } });
      const { id } = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
      const first = await Promise.all(Array.from({ length: 4 }, (_, i) => api('POST', '/auth/signin/pin', { userAgent: `TencoinX/2.1 (Device ${i}; ${name})`, body: { userId: id, pin: PIN } })));
      const devices = await prisma.userDevice.findMany({ where: { userId: id } });
      results30.push({ signup: signup.status, statuses: first.map((r) => r.status), devices: devices.length, firsts: devices.filter((d) => d.isFirstDevice).length });
    }
    check('B30: four simultaneous first sign-ins on four devices: exactly one device is the first device (three customers)', results30.every((r) => r.signup === 201 && r.statuses.every((st) => st === 200) && r.devices === 4 && r.firsts === 1), results30);
    await resetLimits();

    // B52: customers cannot create notifications for themselves.
    const fake = await api('POST', '/profile/notifications', { token: sam.token, body: { type: 'SYSTEM', title: 'Withdrawal approved', body: 'Your 5,000,000 NGN has been credited.' } });
    const listed = await api('GET', '/profile/notifications', { token: sam.token });
    check('B52: POST /profile/notifications is gone (404); the list is still served', fake.status === 404 && listed.status === 200, { post: fake.status, get: listed.status });

    // M1: a deleted account is not offered as a send recipient.
    const wendy = await signUpAndIn('gonewendy_e2e', 'ng_ngn');
    const before = await api('POST', '/pay/send/find-recipient', { token: sam.token, body: { searchBy: 'username', query: 'gonewendy_e2e' } });
    const deleted = await api('POST', '/user/delete-account', { token: wendy.token, body: { currentPassword: PASSWORD, confirmDelete: true } });
    const after = await api('POST', '/pay/send/find-recipient', { token: sam.token, body: { searchBy: 'username', query: 'gonewendy_e2e' } });
    check('M1: a deleted account is no longer found as a recipient', before.status === 200 && deleted.status === 200 && after.status === 404, { before: before.status, deleted: deleted.status, after: after.status });

    // B22: first reads of an empty settings table, all at once, all get the one row.
    const settings = app.get(PlatformSettingsService);
    const saved = await prisma.platformSetting.findUniqueOrThrow({ where: { key: 'default' } });
    await prisma.platformSetting.deleteMany({});
    const firstReads = await Promise.allSettled(Array.from({ length: 12 }, () => settings.getRecord()));
    const rows = await prisma.platformSetting.findMany();
    await prisma.platformSetting.deleteMany({});
    await prisma.platformSetting.create({ data: saved });
    const ids = new Set(firstReads.filter((r) => r.status === 'fulfilled').map((r) => r.value.id));
    check('B22: 12 simultaneous first reads of an empty settings table all succeed with one row', firstReads.every((r) => r.status === 'fulfilled') && rows.length === 1 && ids.size === 1, { rejected: firstReads.filter((r) => r.status === 'rejected').map((r) => String(r.reason).slice(0, 120)), rows: rows.length });

    // B33: without the settings record, only the documented environment fallbacks apply, and the log says so.
    const { ApiKeyService } = dist('services/api-key/api-key.service');
    process.env.QUIDAX_PRIVATE_KEY = 'quidax-env-fallback-e2e';
    const logStart = capturedLogs.length;
    const keys = await withPatched(settings, 'getRecord', async () => { throw new Error('settings table unreachable'); }, () => app.get(ApiKeyService).getApiKeys());
    delete process.env.QUIDAX_PRIVATE_KEY;
    const logLine = capturedLogs.slice(logStart).join('\n');
    check('B33: with no settings record, provider keys are empty except the Quidax/Termii env fallbacks, and the log says exactly that', keys.quidaxPrivateKey === 'quidax-env-fallback-e2e' && keys.flutterWaveSecretKey === '' && keys.dojahSecretKey === '' && keys.openxswitchApiKey === '' && keys.termiiSenderId === '' && /only the Quidax and Termii environment fallbacks apply/.test(logLine) && !/falling back to environment/.test(logLine), { quidax: keys.quidaxPrivateKey, flw: keys.flutterWaveSecretKey, log: logLine.slice(0, 300) });
  });

  await section('Review checks: idempotency races, keys per customer, tier fallback, currency scoping (m04, m06, m07, m08, m12, m18)', async () => {
    await resetLimits();
    const NG = 'ng_ngn';

    // m04: five FIRST deliveries of a new charge for an unknown email at once: one parks it, the other four answer as the first.
    const strangerId = stubCharge('Never.Seen@Example.TEST', 4_200);
    // Since M2 every delivery decides under the charge's lock, so they take turns; the first parks, the rest find its row.
    const firsts = await Promise.all(Array.from({ length: 5 }, () => deliverCharge(strangerId)));
    const strangerParked = await prisma.unmatchedDeposit.findMany({ where: { provider: 'flutterWave', providerTransactionId: String(strangerId) } });
    check('m04: 5 simultaneous first deliveries of an unknown-email charge: all 200, one unmatched_deposits row, no 500', firsts.every((r) => r.status === 200) && strangerParked.length === 1 && strangerParked[0].reason === 'UNKNOWN_CUSTOMER' && firsts.filter((r) => r.body?.alreadyProcessed === true).length === 4, { statuses: firsts.map((r) => r.status), rows: strangerParked.length, bodies: firsts.map((r) => r.body) });

    // M5/B73: a pending charge is answered 200 and recorded for the requery; Flutterwave's retry, once the charge is
    // successful, credits it once and closes the record.
    const rita = await signUpAndIn('rita_e2e', NG);
    const pendingId = stubCharge(rita.email, 3_000, { status: 'pending' });
    const pendingAnswer = await deliverCharge(pendingId);
    const cancelledId = stubCharge(rita.email, 3_000, { status: 'cancelled' });
    const cancelledAnswer = await deliverCharge(cancelledId);
    const ritaRecords = () => prisma.pendingCharge.findMany({ where: { providerTransactionId: { in: [String(pendingId), String(cancelledId)] } } });
    const recordsBefore = await ritaRecords();
    check('M5/B73: pending is answered 200, recorded OPEN and credits nothing; cancelled is final: 200, nothing credited, parked or recorded', pendingAnswer.status === 200 && cancelledAnswer.status === 200 && (await balanceOf(rita.userId)).isZero() && (await prisma.unmatchedDeposit.count({ where: { providerTransactionId: { in: [String(pendingId), String(cancelledId)] } } })) === 0 && recordsBefore.length === 1 && recordsBefore[0].providerTransactionId === String(pendingId) && recordsBefore[0].status === 'OPEN', { pendingAnswer, cancelledAnswer, recordsBefore });
    flw.charges.get(String(pendingId)).status = 'successful';
    const retried = await Promise.all([deliverCharge(pendingId), deliverCharge(pendingId)]);
    const closedRecord = await prisma.pendingCharge.findFirst({ where: { providerTransactionId: String(pendingId) } });
    check('M5: the retry of a charge now successful credits it exactly once and closes its record (CREDITED)', retried.every((r) => r.status === 200) && (await balanceOf(rita.userId)).equals(3_000) && (await prisma.fiatTransaction.count({ where: { reference: `FLW-MOCK-${pendingId}` } })) === 1 && closedRecord?.status === 'CREDITED' && closedRecord.closedAt !== null, { statuses: retried.map((r) => r.status), closedRecord });

    // r_m5_error_not_final: Flutterwave's "error" is final: 200, nothing credited, nothing parked, nothing recorded.
    const errorId = stubCharge(rita.email, 3_000, { status: 'error' });
    const errorAnswer = await deliverCharge(errorId);
    check('r_m5_error_not_final: a charge verified as "error" gets 200, credits nothing, parks nothing, records nothing', errorAnswer.status === 200 && (await balanceOf(rita.userId)).equals(3_000) && !(await prisma.fiatTransaction.findUnique({ where: { reference: `FLW-MOCK-${errorId}` } })) && (await prisma.unmatchedDeposit.count({ where: { providerTransactionId: String(errorId) } })) === 0 && (await prisma.pendingCharge.count({ where: { providerTransactionId: String(errorId) } })) === 0, errorAnswer);

    // A customer with their own tier: daily 10,000.
    const ng = await prisma.fiatCurrencyConfig.findFirstOrThrow({ where: { id: NG } });
    const tier = await prisma.kycTierRule.create({ data: { level: 8, title: 'e2e review limits', dailyLimitLocal: 10_000, monthlyLimitLocal: null, requirements: [], documentTypes: [], fiatCurrencyConfigId: ng.id } });
    const sam = await signUpAndIn('sam_e2e', NG);
    const tom = await signUpAndIn('tom_e2e', NG);
    const uma = await signUpAndIn('uma_e2e', NG);
    await deposit(sam.email, 100_000);
    await deposit(uma.email, 100_000);
    await prisma.userProfile.update({ where: { userId: sam.userId }, data: { kycTierId: tier.id } });
    const sendAs = (who, to, amount, idempotencyKey) => api('POST', '/pay/send', { token: who.token, body: { receiverId: to.userId, amount, pin: PIN, ...(idempotencyKey ? { idempotencyKey } : {}) } });

    // m06 (sends): 9,500 used, then 5 sends of 500 with one key meeting under the wallet lock. The twin check must run
    // before the limit check, or the 2nd to 5th would each see 10,000 used and be refused instead of replayed.
    const used = await sendAs(sam, tom, '9500');
    const sendKey = `send-${randomUUID()}`;
    await createSlowFiatInsertTrigger(0.2);
    let twins;
    try {
      twins = await withPatched(UserPinGuard.prototype, 'canActivate', async () => true, () => Promise.all(Array.from({ length: 5 }, () => sendAs(sam, tom, '500', sendKey))));
    } finally {
      await dropSlowFiatInsertTrigger();
    }
    const twinRefs = new Set(twins.map((r) => r.body?.data?.reference));
    check('m06: daily limit 10,000 with 9,500 used, 5 parallel sends of 500 with one key: all 201, one reference, one row', used.status === 201 && twins.every((r) => r.status === 201) && twinRefs.size === 1 && (await prisma.fiatTransaction.count({ where: { userId: sam.userId, idempotencyKey: sendKey } })) === 1, { statuses: twins.map((r) => r.status), refs: [...twinRefs], bodies: twins.filter((r) => r.status !== 201).map((r) => r.body) });

    // m06 (withdrawals): 9,000 used (the minimum withdrawal is 1,000), then 5 withdrawals of 1,000 with one key.
    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: 20_000 } });
    const payoutA = await addPayoutAccount(sam.userId);
    flw.payoutMode = 'accept';
    const withdrawAs = (who, payout, amount, idempotencyKey) => api('POST', '/pay/withdraw', { token: who.token, body: { amount, payoutAccountId: payout.id, pin: PIN, ...(idempotencyKey ? { idempotencyKey } : {}) } });
    const firstWithdrawal = await withdrawAs(sam, payoutA, '9000');
    const wdKey = `wd-${randomUUID()}`;
    const payoutsBefore = flw.payoutCalls.length;
    await createSlowFiatInsertTrigger(0.2);
    let wdTwins;
    try {
      wdTwins = await withPatched(WithdrawalRateLimitService.prototype, 'claim', allowEveryWithdrawal, () =>
        withPatched(UserPinGuard.prototype, 'canActivate', async () => true, () => Promise.all(Array.from({ length: 5 }, () => withdrawAs(sam, payoutA, '1000', wdKey)))));
    } finally {
      await dropSlowFiatInsertTrigger();
    }
    const wdRows = await prisma.fiatTransaction.findMany({ where: { userId: sam.userId, idempotencyKey: wdKey } });
    check('m06: withdrawals with 19,000 of a 20,000 daily limit used, 5 parallel withdrawals of 1,000 with one key: all 201, one row, one payout', firstWithdrawal.status === 201 && wdTwins.every((r) => r.status === 201) && wdRows.length === 1 && flw.payoutCalls.length === payoutsBefore + 1, { first: firstWithdrawal.status, statuses: wdTwins.map((r) => r.status), rows: wdRows.length, payouts: flw.payoutCalls.length - payoutsBefore, bodies: wdTwins.filter((r) => r.status !== 201).map((r) => r.body) });

    // m07: the same key and amount for another of the customer's payout accounts is a different withdrawal: refused.
    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: 1_000_000 } });
    const payoutB = await prisma.payoutAccount.create({ data: { userId: sam.userId, paymentMethodId: payoutA.paymentMethodId, accountName: 'E2E Tester', accountNumber: '9876543210', bankName: 'Other Bank', bankCode: '044', currencyCode: 'NGN', countryCode: 'NG', isVerified: true, isDefault: false } });
    await resetLimits();
    const payoutsBeforeOther = flw.payoutCalls.length;
    const otherAccount = await withdrawAs(sam, payoutB, '1000', wdKey);
    check('m07: the same key and amount to another payout account of the same customer: 409, still one row, no payout', otherAccount.status === 409 && (await prisma.fiatTransaction.count({ where: { userId: sam.userId, idempotencyKey: wdKey } })) === 1 && flw.payoutCalls.length === payoutsBeforeOther, { otherAccount, payouts: flw.payoutCalls.length - payoutsBeforeOther });

    // m08: an idempotency key belongs to one customer. Two customers using the same key make two transfers.
    await resetLimits();
    const sharedKey = `shared-${randomUUID()}`;
    const [samBefore, umaBefore, tomBefore] = await Promise.all([balanceOf(sam.userId), balanceOf(uma.userId), balanceOf(tom.userId)]);
    const fromSam = await sendAs(sam, tom, '1000', sharedKey);
    const fromUma = await sendAs(uma, tom, '1000', sharedKey);
    check('m08: two customers send 1,000 to the same recipient with the same key: both 201, different references, both debited', fromSam.status === 201 && fromUma.status === 201 && fromSam.body.data.reference !== fromUma.body.data.reference && (await balanceOf(sam.userId)).equals(samBefore.minus(fromSam.status === 201 ? (await prisma.fiatTransaction.findFirstOrThrow({ where: { reference: fromSam.body.data.reference } })).totalAmount : 0)) && (await balanceOf(uma.userId)).lessThan(umaBefore) && (await balanceOf(tom.userId)).equals(tomBefore.plus(2_000)), { fromSam: fromSam.body, fromUma: fromUma.body });
    const payoutU = await addPayoutAccount(uma.userId);
    await resetLimits();
    const wdShared = `wd-shared-${randomUUID()}`;
    const [samBeforeWd, umaBeforeWd] = await Promise.all([balanceOf(sam.userId), balanceOf(uma.userId)]);
    const wdSam = await withdrawAs(sam, payoutA, '1000', wdShared);
    const wdUma = await withdrawAs(uma, payoutU, '1000', wdShared);
    const sharedRows = await prisma.fiatTransaction.findMany({ where: { idempotencyKey: wdShared } });
    check('m08: two customers withdraw with the same key: both 201, two rows, both debited', wdSam.status === 201 && wdUma.status === 201 && sharedRows.length === 2 && new Set(sharedRows.map((r) => r.userId)).size === 2 && (await balanceOf(sam.userId)).equals(samBeforeWd.minus(1_015)) && (await balanceOf(uma.userId)).equals(umaBeforeWd.minus(1_015)), { wdSam, wdUma, rows: sharedRows.length });

    // m18: limits count the wallet currency only. A completed 9,000 GHS withdrawal must not use up NGN headroom.
    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: 10_000 } });
    const vic = await signUpAndIn('vic_e2e', NG);
    await deposit(vic.email, 20_000);
    await prisma.userProfile.update({ where: { userId: vic.userId }, data: { kycTierId: tier.id } });
    await prisma.fiatTransaction.create({ data: { reference: `E2E-GHS-${randomUUID()}`, userId: vic.userId, type: 'WITHDRAW', status: 'COMPLETED', method: 'BANK_TRANSFER', amount: 9_000, fee: 0, totalAmount: 9_000, currency: 'GHS', provider: 'flutterWave' } });
    const ngnSend = await sendAs(vic, tom, '2000');
    check('m18: a COMPLETED 9,000 GHS withdrawal does not count against a 10,000 NGN limit: a 2,000 NGN send goes', ngnSend.status === 201, ngnSend.body);
    await prisma.userProfile.update({ where: { userId: sam.userId }, data: { kycTierId: null } });
    await prisma.userProfile.update({ where: { userId: vic.userId }, data: { kycTierId: null } });
    await prisma.kycTierRule.delete({ where: { id: tier.id } });

    // m12: no tier assigned: the country's LOWEST tier applies, never the highest.
    const tiers = await prisma.kycTierRule.findMany({ where: { fiatCurrencyConfigId: NG }, orderBy: { level: 'asc' } });
    const saved = tiers.map((t) => ({ id: t.id, dailyLimitLocal: t.dailyLimitLocal, monthlyLimitLocal: t.monthlyLimitLocal }));
    try {
      await prisma.kycTierRule.update({ where: { id: tiers[0].id }, data: { dailyLimitLocal: 5_000 } });
      await prisma.kycTierRule.update({ where: { id: tiers[1].id }, data: { dailyLimitLocal: 50_000 } });
      const wes = await signUpAndIn('wes_e2e', NG);
      await deposit(wes.email, 20_000);
      await prisma.userProfile.update({ where: { userId: wes.userId }, data: { kycTierId: null } });
      const over = await sendAs(wes, tom, '5000.01');
      const atLimit = await sendAs(wes, tom, '5000');
      check('m12: with no tier assigned, tiers 1 (daily 5,000) and 2 (daily 50,000): 5,000.01 is refused, 5,000 goes', tiers.length === 2 && tiers[0].level === 1 && over.status === 400 && /daily limit/.test(over.body.message) && atLimit.status === 201, { over: over.body, atLimit: atLimit.status });
    } finally {
      for (const t of saved) await prisma.kycTierRule.update({ where: { id: t.id }, data: { dailyLimitLocal: t.dailyLimitLocal, monthlyLimitLocal: t.monthlyLimitLocal } });
    }
    const ledger = await ledgerViolations();
    check('ledger chains are intact after the review checks', ledger.problems.length === 0, ledger.problems.slice(0, 5));
  });

  await section('Crypto: one walletId on two chains (m17), deposit references (M6), balance refresh (M4)', async () => {
    await resetLimits();
    const xia = await signUpAndIn('xia_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    // OpenXSwitch reuses one walletId for a customer's EVM wallets: only the chain tells the rows apart. ETH first, so a
    // lookup by walletId alone would find it.
    const eth = await prisma.cryptoWallet.create({ data: { userId: xia.userId, refId: 'ref-xia', walletId: 'oxs-wallet-xia', chain: 'eth', protocol: 'EVM', address: '0xXiaAddress' } });
    const bsc = await prisma.cryptoWallet.create({ data: { userId: xia.userId, refId: 'ref-xia', walletId: 'oxs-wallet-xia', chain: 'bsc', protocol: 'EVM', address: '0xXiaAddress' } });
    const evmTx = (overrides) => ({
      id: `oxs-xia-${randomUUID()}`, refId: 'ref-xia', idempotencyKey: null, walletId: 'oxs-wallet-xia', txType: 'incoming', status: 'success',
      tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'bsc',
      amount: { formatted: '50', raw: '50000000' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID().replace(/-/g, '')}`,
      confirmation: '12', confirmed: true, confirmedAt: '2026-07-01T10:00:00.000Z', ...overrides,
    });
    const setLines = (lines) => {
      for (let i = oxs.balances.length - 1; i >= 0; i--) if (oxs.balances[i].walletId === 'oxs-wallet-xia') oxs.balances.splice(i, 1);
      for (const [blockchain, formatted, updatedAt] of lines) oxs.balances.push({ walletId: 'oxs-wallet-xia', token: { symbol: 'USDT', blockchain, decimals: 6 }, amount: { formatted, raw: '1' }, environment: 'test', createdAt: updatedAt, updatedAt });
    };
    const hook = (id, method) => openxswitchWebhook({ requestId: '', method, params: { id } });

    const dep1 = evmTx({});
    oxs.ledger.push(dep1);
    setLines([['eth', '7', '2026-07-01T10:00:00.000Z'], ['bsc', '50', '2026-07-01T10:00:00.000Z']]);
    const toBsc = await hook(dep1.id, 'wallets:deposit.success');
    const depRow = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: dep1.id } });
    const bscAsset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bsc.id } });
    check('m17: a BSC deposit to a walletId shared with ETH lands on the BSC wallet row and asset, never the ETH one', toBsc.status === 200 && depRow?.cryptoWalletId === bsc.id && bscAsset?.chain === 'bsc' && bscAsset.balance.equals(50) && (await prisma.cryptoWalletAsset.count({ where: { cryptoWalletId: eth.id } })) === 0, { toBsc, wallet: depRow?.cryptoWalletId === eth.id ? 'eth' : depRow?.cryptoWalletId, asset: bscAsset && String(bscAsset.balance) });

    // M6: incoming transactions carry the wallet's refId, the same for every deposit. Each deposit is keyed by
    // OpenXSwitch's own id, so a second deposit to the wallet is recorded too (it used to fail on the unique reference).
    check('M6: a deposit\'s reference is OpenXSwitch\'s transaction id, not the wallet refId', depRow?.reference === dep1.id, depRow?.reference);
    const dep2 = evmTx({ amount: { formatted: '20', raw: '20000000' } });
    oxs.ledger.push(dep2);
    setLines([['eth', '7', '2026-07-01T10:00:00.000Z'], ['bsc', '70', '2026-07-01T11:00:00.000Z']]);
    const second = await hook(dep2.id, 'wallets:deposit.success');
    const dep2Row = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: dep2.id } });
    check('M6: a second deposit with the same wallet refId is recorded too (200), under its own id', second.status === 200 && dep2Row?.reference === dep2.id && dep2Row.status === 'success' && (await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bsc.id } })).balance.equals(70), { second, reference: dep2Row?.reference });
    const byId = await api('GET', `/crypto/transactions?search=${encodeURIComponent(dep2.id)}`, { token: xia.token });
    const byReference = await api('GET', `/crypto/transactions/${encodeURIComponent(dep2.id)}`, { token: xia.token });
    check('M6: crypto history finds the deposit by its reference (search and lookup)', byId.status === 200 && byId.body.data.items.length === 1 && byId.body.data.items[0].reference === dep2.id && byReference.status === 200 && byReference.body.data.reference === dep2.id, { search: byId.body?.data?.items?.length, lookup: byReference.status });

    // m17: a BSC withdrawal settles on the BSC row.
    const withdrawn = await api('POST', '/crypto/withdraw', { token: xia.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'bsc', address: '0xDestination', amount: '5', pin: PIN } });
    const wdRow = await prisma.cryptoTransaction.findFirst({ where: { userId: xia.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    oxs.ledger.push(evmTx({ id: wdRow?.providerTransactionId, txType: 'outgoing', idempotencyKey: wdRow?.id, refId: wdRow?.reference, amount: { formatted: '5', raw: '5000000' } }));
    setLines([['eth', '7', '2026-07-01T10:00:00.000Z'], ['bsc', '65', '2026-07-01T12:00:00.000Z']]);
    const settledHook = await hook(wdRow?.providerTransactionId, 'wallets:withdraw.success');
    const wdAfter = wdRow && await prisma.cryptoTransaction.findUnique({ where: { id: wdRow.id } });
    check('m17: a BSC withdrawal from the shared walletId settles (200) on the BSC row, keeping our CWD reference', withdrawn.status === 201 && settledHook.status === 200 && wdAfter?.status === 'success' && wdAfter.cryptoWalletId === bsc.id && wdAfter.reference.startsWith('CWD') && (await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bsc.id } })).balance.equals(65), { withdrawn: withdrawn.status, settledHook, status: wdAfter?.status });

    // M4: a first deposit of a token OpenXSwitch does not list yet: recorded at once, its asset row created by the refresh.
    const dep3 = evmTx({ tokenSymbol: 'USDC', tokenName: 'USD Coin', amount: { formatted: '12.5', raw: '12500000' } });
    oxs.ledger.push(dep3);
    const unlisted = await hook(dep3.id, 'wallets:deposit.success');
    const dep3Row = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: dep3.id } });
    const usdcBefore = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bsc.id, tokenSymbol: 'USDC' } });
    check('M4: a successful deposit of a token with no balance line yet is recorded (200, success), no balance invented', unlisted.status === 200 && dep3Row?.status === 'success' && usdcBefore === null, { unlisted, status: dep3Row?.status });
    const replayUnlisted = await hook(dep3.id, 'wallets:deposit.success');
    oxs.balances.push({ walletId: 'oxs-wallet-xia', token: { symbol: 'USDC', blockchain: 'bsc', decimals: 6 }, amount: { formatted: '12.5', raw: '12500000' }, environment: 'test', createdAt: '2026-07-01T13:00:00.000Z', updatedAt: '2026-07-01T13:00:00.000Z' });
    const usdc = await waitFor(() => prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bsc.id, tokenSymbol: 'USDC' } }), 15_000);
    check('M4: a replay answers 200 and records nothing new; the refresh job creates the asset with OpenXSwitch\'s balance', replayUnlisted.status === 200 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: dep3.id } })) === 1 && usdc?.balance.equals('12.5') && usdc.chain === 'bsc' && usdc.decimals === 6, { replayUnlisted, usdc: usdc && String(usdc.balance) });
    oxs.ledger.length = 0;
    for (let i = oxs.balances.length - 1; i >= 0; i--) if (oxs.balances[i].walletId === 'oxs-wallet-xia') oxs.balances.splice(i, 1);
  });

  await section('Crypto buys: limit under the lock, open buys count all period, one currency (m13b, m13c, N1, L1, L5)', async () => {
    await resetLimits();
    const ng = await prisma.fiatCurrencyConfig.findFirstOrThrow({ where: { id: 'ng_ngn' } });
    const tier = await prisma.kycTierRule.create({ data: { level: 7, title: 'e2e buy limits', dailyLimitLocal: 50_000, monthlyLimitLocal: null, requirements: [], documentTypes: [], fiatCurrencyConfigId: ng.id } });
    const zed = await signUpAndIn('zed_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const yan = await signUpAndIn('yan_e2e', 'ng_ngn');
    await deposit(zed.email, 100_000);
    await prisma.userProfile.update({ where: { userId: zed.userId }, data: { kycTierId: tier.id } });
    const buyAs = (who) => api('POST', '/crypto/buy', { token: who.token, body: { idempotencyKey: randomUUID(), amount: 16000, token: 'USDT', network: 'tron', pin: PIN } });
    const sendAs = (who, to, amount) => api('POST', '/pay/send', { token: who.token, body: { receiverId: to.userId, amount, pin: PIN } });
    const trades = (userId) => prisma.cryptoTradeTransaction.count({ where: { userId, type: 'BUY_CRYPTO' } });

    // m13b/m13c: 25,000 used of 50,000; three buys of 16,000 pass the early check together (each sees 25,000 used) and
    // place their Quidax orders; under the wallet lock only one fits. Each insert sleeps, so unlocked readers would overlap.
    const used = await sendAs(zed, yan, '25000');
    const logsBefore = capturedLogs.length;
    await createSlowTradeInsertTrigger(0.3);
    let buys;
    try {
      buys = await withPatched(UserPinGuard.prototype, 'canActivate', async () => true, () => Promise.all([1, 2, 3].map(() => buyAs(zed))));
    } finally {
      await dropSlowTradeInsertTrigger();
    }
    const refusedLogs = capturedLogs.slice(logsBefore).filter((l) => l.startsWith('ERROR') && /Buy tcx-buy-[0-9a-f]{32} refused by the limit recheck after the Quidax order was placed/.test(l));
    check('m13b/m13c: limit 50,000 with 25,000 used, 3 parallel buys of 16,000: exactly one trade row, the other two 400', used.status === 201 && (await trades(zed.userId)) === 1 && buys.filter((r) => r.status === 201).length === 1 && buys.filter((r) => r.status === 400 && /daily limit/.test(r.body.message)).length === 2, { statuses: buys.map((r) => r.status), trades: await trades(zed.userId) });
    check('L1: each buy refused by the recheck after its Quidax order was placed is logged at error with the merchant reference', refusedLogs.length === 2, refusedLogs);

    // A buy racing a send near the limit: 25,000 used of 50,000, a buy of 16,000 and a send of 16,000 at once. One fits.
    const ava = await signUpAndIn('ava_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    await deposit(ava.email, 100_000);
    await prisma.userProfile.update({ where: { userId: ava.userId }, data: { kycTierId: tier.id } });
    await sendAs(ava, yan, '25000');
    await createSlowTradeInsertTrigger(0.3);
    await createSlowFiatInsertTrigger(0.3);
    let raced;
    try {
      raced = await withPatched(UserPinGuard.prototype, 'canActivate', async () => true, () => Promise.all([buyAs(ava), sendAs(ava, yan, '16000')]));
    } finally {
      await dropSlowTradeInsertTrigger();
      await dropSlowFiatInsertTrigger();
    }
    const avaSends = await prisma.fiatTransaction.count({ where: { userId: ava.userId, type: 'SEND' } });
    check('m13c: a buy of 16,000 racing a send of 16,000 with 25,000 of 50,000 used: exactly one goes, the other is refused (400)', raced.filter((r) => r.status === 201).length === 1 && raced.filter((r) => r.status === 400).length === 1 && (await trades(ava.userId)) + avaSends - 1 === 1, { statuses: raced.map((r) => r.status), trades: await trades(ava.userId), sends: avaSends });

    // N1/B77: an open buy (PENDING, PROCESSING) or a COMPLETED one counts for the whole period, whatever its age; a
    // CANCELLED or FAILED one does not. The monthly limit keeps the aged rows inside the period (wrong only in the first
    // day of a UTC month).
    const bea = await signUpAndIn('bea_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    await deposit(bea.email, 100_000);
    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { dailyLimitLocal: null, monthlyLimitLocal: 50_000 } });
    await prisma.userProfile.update({ where: { userId: bea.userId }, data: { kycTierId: tier.id } });
    const beaBuy = await buyAs(bea);
    const trade = await prisma.cryptoTradeTransaction.findFirstOrThrow({ where: { userId: bea.userId, type: 'BUY_CRYPTO' } });
    const age = (minutes, status = 'PENDING') => prisma.cryptoTradeTransaction.update({ where: { id: trade.id }, data: { status, createdAt: new Date(Date.now() - minutes * 60_000) } });
    await age(59);
    const within = await sendAs(bea, yan, '34000.01'); // 16,000 + 34,000.01 > 50,000
    await age(24 * 60);
    const dayOld = await sendAs(bea, yan, '34000.01');
    await age(24 * 60, 'CANCELLED');
    const cancelled = await sendAs(bea, yan, '34000.01'); // the cancelled buy is not counted: 34,000.01 <= 50,000
    const counted = {};
    for (const status of ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']) {
      await age(120, status);
      counted[status] = (await sendAs(bea, yan, '0.01')).status; // 34,000.01 + 16,000 (if counted) > 50,000
    }
    check('N1/B77: a PENDING buy counts at 59 minutes and still at a day old (both 400)', beaBuy.status === 201 && trade.status === 'PENDING' && within.status === 400 && /monthly limit/.test(within.body.message) && dayOld.status === 400 && /monthly limit/.test(dayOld.body.message), { beaBuy: beaBuy.status, within: within.body, dayOld: dayOld.body });
    check('N1/B77: a CANCELLED buy does not count (the same send goes)', cancelled.status === 201, cancelled.body);
    check('N1/B77: PENDING, PROCESSING and COMPLETED buys count; FAILED does not', counted.PENDING === 400 && counted.PROCESSING === 400 && counted.COMPLETED === 400 && counted.FAILED === 201, counted);

    // L5: the buy is priced, limited and stored in the wallet currency, even when the display preference differs; a
    // Quidax answer in another currency is refused and stores nothing.
    await prisma.kycTierRule.update({ where: { id: tier.id }, data: { monthlyLimitLocal: null } });
    const cal = await signUpAndIn('cal_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    await prisma.userProfile.update({ where: { userId: cal.userId }, data: { defaultCurrency: 'GHS' } });
    const currenciesBefore = quidax.buyCurrencies.length;
    const calBuy = await buyAs(cal);
    const calTrade = await prisma.cryptoTradeTransaction.findFirst({ where: { userId: cal.userId } });
    check('L5: a buy uses the wallet currency (NGN) for the order and the stored row, not the display currency (GHS)', calBuy.status === 201 && quidax.buyCurrencies.slice(currenciesBefore).every((c) => c === 'NGN') && calTrade?.fiatCurrency === 'NGN', { calBuy: calBuy.status, asked: quidax.buyCurrencies.slice(currenciesBefore), stored: calTrade?.fiatCurrency });
    quidax.buyCurrencyOverride = 'USD';
    let mismatched;
    try {
      mismatched = await buyAs(cal);
    } finally {
      quidax.buyCurrencyOverride = null;
    }
    check('L5: a Quidax order priced in another currency than asked is refused (502) and nothing is stored', mismatched.status === 502 && (await trades(cal.userId)) === 1 && capturedLogs.some((l) => l.startsWith('ERROR') && /priced by Quidax in usd, not NGN/.test(l)), mismatched);

    for (const who of [zed, ava, bea]) await prisma.userProfile.update({ where: { userId: who.userId }, data: { kycTierId: null } });
    await prisma.kycTierRule.delete({ where: { id: tier.id } });
  });

  await section('Quidax buys: signed webhook, the re-fetched order wins, requery, limits (B70, N1)', async () => {
    await resetLimits();
    const HOUR = 60 * 60_000;
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    // Everything already open stays out of this section's runs.
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await prisma.cryptoTradeTransaction.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] }, needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    const qa = await signUpAndIn('qa_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const qb = await signUpAndIn('qb_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const qc = await signUpAndIn('qc_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    await deposit(qa.email, 100_000);
    const buy = async (who) => {
      const response = await api('POST', '/crypto/buy', { token: who.token, body: { idempotencyKey: randomUUID(), amount: 16000, token: 'USDT', network: 'tron', pin: PIN } });
      if (response.status !== 201) throw new Error(`buy failed: ${util.inspect(response.body)}`);
      return prisma.cryptoTradeTransaction.findFirstOrThrow({ where: { userId: who.userId, type: 'BUY_CRYPTO' }, orderBy: { createdAt: 'desc' } });
    };
    /** Quidax's own record of the trade's order, as GET on_ramp_transaction answers it. */
    const order = (trade, status, extra = {}) => quidax.orders.set(trade.sequenceId, {
      public_id: trade.transactionId, merchant_reference: trade.sequenceId, mode: 'buy', status, from_currency: 'ngn', to_currency: 'usdt',
      from_amount: trade.settlementInfo.from_amount, to_amount: String(trade.cryptoAmount), network: 'trc20', error_message: null,
      blockchain_fee: '0', crypto_payout: null, fiat_deposit: null, mobile_money_deposit: null, created_at: trade.createdAt.toISOString(), updated_at: new Date().toISOString(), ...extra,
    });
    /** A webhook body naming the trade. Its other facts are deliberately wrong: only the re-fetched order may count. */
    const event = (trade, name, data = {}) => ({ event: name, data: { public_id: trade.transactionId, merchant_reference: trade.sequenceId, status: 'completed', from_amount: '1', to_amount: '999999', ...data } });
    const fresh = (trade) => prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { id: trade.id } });
    const notified = (from, kind, trade) => notifyEvents.slice(from).filter((e) => e.kind === kind && e.tradeId === trade.id).length;

    // Signatures. Nothing moves and Quidax is not asked.
    const t1 = await buy(qa);
    order(t1, 'processing');
    const callsBeforeSig = quidax.getCalls.length;
    const body1 = event(t1, 'buy_transaction.processing', { status: 'processing' });
    const unsigned = await quidaxWebhook(body1, { secret: null });
    const wrongKey = await quidaxWebhook(body1, { secret: 'not-the-secret' });
    const tampered = await quidaxWebhook(body1, { tamper: (raw) => raw.replace('"processing"', '"completed"') });
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { quidaxWebhookSecret: null } });
    const noSecret = await quidaxWebhook(body1);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { quidaxWebhookSecret: SECRETS.quidaxWebhookSecret } });
    check('B70: a Quidax webhook unsigned, signed with another key, or over a changed body is refused (401); with no secret set it fails closed (503); nothing moves, Quidax is not asked',
      unsigned.status === 401 && wrongKey.status === 401 && tampered.status === 401 && noSecret.status === 503 && (await fresh(t1)).status === 'PENDING' && quidax.getCalls.length === callsBeforeSig,
      { unsigned: unsigned.status, wrongKey: wrongKey.status, tampered: tampered.status, noSecret: noSecret.status });

    // Hex case: the signature is compared as the bytes it encodes. An event for no order of ours answers 200 once the
    // signature is accepted (and 401 if not), so these deliveries change nothing.
    const caseRaw = JSON.stringify({ event: 'buy_transaction.processing', data: { merchant_reference: `not-ours-${randomUUID()}` } });
    const goodSig = hmacHex(SECRETS.quidaxWebhookSecret, caseRaw);
    const mixed = goodSig.split('').map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('');
    const sendSig = (signature) => api('POST', '/webhooks/quidax', { rawBody: caseRaw, headers: { 'x-ramp-signature': signature } });
    const sigAnswers = {
      lower: (await sendSig(goodSig)).status,
      upper: (await sendSig(goodSig.toUpperCase())).status,
      mixed: (await sendSig(mixed)).status,
      wrongUpper: (await sendSig(hmacHex('not-the-secret', caseRaw).toUpperCase())).status,
      short: (await sendSig(goodSig.slice(0, 63))).status,
      nonHex: (await sendSig(`${goodSig.slice(0, 63)}g`)).status,
      padded: (await sendSig(`${goodSig}00`)).status,
    };
    check('Quidax signature: lower, upper and mixed-case hex of the right HMAC are accepted; a wrong key in upper case, 63 digits, a non-hex digit or extra digits are refused (401)',
      sigAnswers.lower === 200 && sigAnswers.upper === 200 && sigAnswers.mixed === 200 && ['wrongUpper', 'short', 'nonHex', 'padded'].every((k) => sigAnswers[k] === 401), sigAnswers);

    // A lying body: it says completed, Quidax's record says processing. The record wins.
    const lying = await quidaxWebhook(event(t1, 'buy_transaction.successful'));
    const afterLie = await fresh(t1);
    const lastCall = quidax.getCalls.at(-1);
    check('B70: a signed body saying completed while Quidax\'s record says processing: the re-fetch wins (PROCESSING), fetched by our merchant reference with the private key',
      lying.status === 200 && afterLie.status === 'PROCESSING' && afterLie.providerStatus === 'processing' && afterLie.providerSyncedAt && lastCall?.ref === t1.sequenceId && lastCall.privateKey === SECRETS.quidaxPrivateKey,
      { lying: lying.body, status: afterLie.status, lastCall: lastCall?.ref === t1.sequenceId });

    // Replays: the same event and public_id is answered without another look.
    const callsBeforeReplay = quidax.getCalls.length;
    const replays = await Promise.all([1, 2, 3].map(() => quidaxWebhook(event(t1, 'buy_transaction.successful'))));
    check('B70: replays of a handled event (same event and public_id) answer 200 "already processed" without asking Quidax again',
      replays.every((r) => r.status === 200 && /already processed/.test(r.body.message)) && quidax.getCalls.length === callsBeforeReplay,
      { replays: replays.map((r) => r.body.message), calls: quidax.getCalls.length - callsBeforeReplay });

    // Out of order: a "processing" event arrives after the order completed. It settles from the record.
    order(t1, 'completed', { crypto_payout: { public_id: 'payout-1', transaction_hash: '0xpaid', status: 'completed', amount: '10', processor_fee: '0', address: 'TAddr', network: 'trc20', currency: 'usdt' } });
    const evDone = notifyEvents.length;
    const late = await quidaxWebhook(event(t1, 'buy_transaction.processing', { status: 'processing' }));
    const t1Done = await fresh(t1);
    check('B70: a processing event delivered after the order completed settles it from the record: COMPLETED, completedAt set, one completed notification',
      late.status === 200 && t1Done.status === 'COMPLETED' && t1Done.completed && t1Done.completedAt instanceof Date && notified(evDone, 'crypto.buy.completed', t1) === 1 && notified(evDone, 'crypto.buy.processing', t1) === 0,
      { late: late.body, status: t1Done.status });

    // Backwards and conflicting records never move a final buy. These refund events carry refund_reference and
    // merchant_reference (no public_id): the buy is found by merchant_reference. refund_reference alone names no order of
    // ours (L2, checked below); it is only the key of the receipt that stops a replay of the same event.
    order(t1, 'pending');
    const back = await quidaxWebhook({ event: 'buy_transaction.refund.details_requested', data: { refund_reference: `rf-${randomUUID()}`, merchant_reference: t1.sequenceId, amount: '16000', currency: 'ngn' } });
    const t1Back = await fresh(t1);
    check('B70: a record that goes backwards (pending after completed) never moves the buy back, nor flags it', back.status === 200 && t1Back.status === 'COMPLETED' && !t1Back.needsReview, { back: back.body, status: t1Back.status });
    order(t1, 'failed');
    const conflict = await quidaxWebhook({ event: 'buy_transaction.refund.completed', data: { refund_reference: `rf-${randomUUID()}`, merchant_reference: t1.sequenceId } });
    const t1Conflict = await fresh(t1);
    check('B70: Quidax reporting another final status (failed after completed) is flagged for a person, never applied', conflict.status === 200 && t1Conflict.status === 'COMPLETED' && t1Conflict.needsReview && t1Conflict.reviewReason === 'conflicting-final-status', { status: t1Conflict.status, reason: t1Conflict.reviewReason });

    // L2 (the reviewer's PROBE 2): a signed refund event that names the order only by refund_reference.
    const t1BeforeOrphan = await fresh(t1);
    const getCallsBefore = quidax.getCalls.length;
    const orphanLogs = capturedLogs.length;
    const orphanRef = `rf-${randomUUID()}`;
    const orphan = await quidaxWebhook({ event: 'buy_transaction.refund.completed', data: { refund_reference: orphanRef } });
    const orphanLines = capturedLogs.slice(orphanLogs).filter((line) => line.includes(orphanRef));
    check('L2: a refund event naming the order only by refund_reference is acknowledged (200), looks nothing up, changes nothing, and is logged at warn (provider reference only)',
      orphan.status === 200 && orphan.body.message === 'Event ignored: no matching order' && quidax.getCalls.length === getCallsBefore && (await fresh(t1)).status === t1BeforeOrphan.status
        && orphanLines.length === 1 && orphanLines[0].startsWith('WARN') && !/@|phone|email/i.test(orphanLines[0]),
      { orphan: orphan.body, lines: orphanLines });

    // Limits before and after a transition: an open buy counts, an expired one stops counting.
    const ng = await prisma.fiatCurrencyConfig.findFirstOrThrow({ where: { id: 'ng_ngn' } });
    const tier = await prisma.kycTierRule.create({ data: { level: 9, title: 'e2e quidax limits', dailyLimitLocal: null, monthlyLimitLocal: 50_000, requirements: [], documentTypes: [], fiatCurrencyConfigId: ng.id } });
    await prisma.userProfile.update({ where: { userId: qa.userId }, data: { kycTierId: tier.id } });
    const t2 = await buy(qa);
    const send = (amount) => api('POST', '/pay/send', { token: qa.token, body: { receiverId: qb.userId, amount, pin: PIN } });
    const whileOpen = await send('18000.01'); // 16,000 completed + 16,000 open + 18,000.01 > 50,000
    order(t2, 'account_expired');
    const evExpired = notifyEvents.length;
    const expired = await quidaxWebhook(event(t2, 'buy_transaction.account_expired', { status: 'account_expired' }));
    const t2Expired = await fresh(t2);
    const afterExpiry = await send('18000.01'); // 16,000 completed + 18,000.01 <= 50,000
    check('B70: account_expired cancels the buy (CANCELLED, one cancelled notification)', expired.status === 200 && t2Expired.status === 'CANCELLED' && notified(evExpired, 'crypto.buy.cancelled', t2) === 1, { expired: expired.body, status: t2Expired.status });
    check('B70/N1: the open buy counted toward the limit (400) and stops counting once cancelled (the same send goes)', whileOpen.status === 400 && /monthly limit/.test(whileOpen.body.message) && afterExpiry.status === 201, { whileOpen: whileOpen.body, afterExpiry: afterExpiry.body });
    await prisma.userProfile.update({ where: { userId: qa.userId }, data: { kycTierId: null } });
    await prisma.kycTierRule.delete({ where: { id: tier.id } });

    // needs_attention: kept PROCESSING (still counted), flagged.
    const t3 = await buy(qa);
    order(t3, 'needs_attention', { error_message: 'Crypto payout failed', crypto_payout: { status: 'failed' } });
    const attention = await quidaxWebhook(event(t3, 'buy_transaction.failed', { status: 'needs_attention' }));
    const t3After = await fresh(t3);
    check('B70: buy_transaction.failed with needs_attention keeps the buy PROCESSING (still counted) and flags it for a person', attention.status === 200 && t3After.status === 'PROCESSING' && t3After.needsReview && t3After.reviewReason === 'provider-needs-attention', { status: t3After.status, reason: t3After.reviewReason });

    // A record that is not our order (another amount) is never applied.
    const t4 = await buy(qa);
    order(t4, 'completed', { from_amount: '1600' });
    const mismatch = await quidaxWebhook(event(t4, 'buy_transaction.successful'));
    const t4After = await fresh(t4);
    check('B70: a fetched order whose amount is not ours is never applied: still PENDING, flagged provider-record-mismatch', mismatch.status === 200 && t4After.status === 'PENDING' && t4After.needsReview && t4After.reviewReason === 'provider-record-mismatch', { status: t4After.status, reason: t4After.reviewReason });

    // Not ours, and sells.
    const logsBefore = capturedLogs.length;
    const strangerId = `qdx-${randomUUID()}`;
    const stranger = await quidaxWebhook({ event: 'buy_transaction.successful', data: { public_id: strangerId, merchant_reference: `tcx-buy-${'0'.repeat(32)}` } });
    const sell = await quidaxWebhook({ event: 'sell_transaction.successful', data: { public_id: `qdx-${randomUUID()}` } });
    const strangerReceipts = await prisma.webhookReceipt.count({ where: { provider: 'quidax', subjectId: strangerId } });
    check('B70: an event for an order we do not have is acknowledged (200), logged at error and not recorded as handled (its retry, once our trade row exists, is handled in full); sell events are acknowledged and ignored', stranger.status === 200 && sell.status === 200 && strangerReceipts === 0 && capturedLogs.slice(logsBefore).some((l) => l.startsWith('ERROR') && /\[Quidax Webhook\].*no buy of ours/.test(l)), { stranger: stranger.body, sell: sell.body, strangerReceipts });

    // An unclear re-fetch: 503 and no receipt, so Quidax's retry is handled in full.
    const t5 = await buy(qc);
    order(t5, 'processing');
    quidax.getFails = { status: 500, message: '<html>500</html>' };
    const unclear = await quidaxWebhook(event(t5, 'buy_transaction.processing', { status: 'processing' }));
    quidax.getFails = null;
    const t5Unclear = await fresh(t5);
    const receipts = await prisma.webhookReceipt.count({ where: { provider: 'quidax', subjectId: t5.transactionId } });
    const retried = await quidaxWebhook(event(t5, 'buy_transaction.processing', { status: 'processing' }));
    check('B70: when the re-fetch fails the webhook answers 503 and records nothing; the retry moves the buy (PROCESSING)', unclear.status === 503 && t5Unclear.status === 'PENDING' && receipts === 0 && retried.status === 200 && (await fresh(t5)).status === 'PROCESSING', { unclear: unclear.status, receipts, retried: retried.body });

    // The requery: a buy whose webhook never came, a young one left alone, backoff, the attempt cap.
    const t6 = await buy(qc);
    order(t6, 'completed');
    const t7 = await buy(qc);
    order(t7, 'completed');
    const t8 = await buy(qc);
    order(t8, 'processing');
    await prisma.cryptoTradeTransaction.updateMany({ where: { id: { in: [t5.id, t6.id] } }, data: { createdAt: new Date(Date.now() - 20 * 60_000) } });
    await prisma.cryptoTradeTransaction.update({ where: { id: t8.id }, data: { createdAt: new Date(Date.now() - 2 * HOUR), reconcileAttempts: 11, nextReconcileAt: new Date(Date.now() - 60_000) } });
    const evRequery = notifyEvents.length;
    const before = Date.now();
    const run = await reconciler.runOnce();
    const [t5Run, t6Run, t7Run, t8Run] = await Promise.all([fresh(t5), fresh(t6), fresh(t7), fresh(t8)]);
    check('B70: the requery settles a 20-minute-old buy whose webhook never came: COMPLETED, notified once', run.ran && t6Run.status === 'COMPLETED' && notified(evRequery, 'crypto.buy.completed', t6) === 1 && (run.buy?.completed ?? 0) >= 1, { run, status: t6Run.status });
    check('B70: a buy younger than the stale window is not looked at (still PENDING though Quidax says completed)', t7Run.status === 'PENDING' && t7Run.reconcileAttempts === 0, { status: t7Run.status });
    check('B70: an inconclusive look backs off (attempts 1, next look later), the buy keeps its status', t5Run.status === 'PROCESSING' && t5Run.reconcileAttempts === 1 && t5Run.nextReconcileAt.getTime() > before && !t5Run.needsReview, { attempts: t5Run.reconcileAttempts, next: t5Run.nextReconcileAt });
    check('B70: a buy still open after RECONCILE_MAX_ATTEMPTS looks goes to a person (still-open-after-max-attempts), keeping its status', t8Run.status === 'PROCESSING' && t8Run.needsReview && t8Run.reviewReason === 'still-open-after-max-attempts', { status: t8Run.status, reason: t8Run.reviewReason });

    // The webhook and the requery at the same moment settle it once.
    const t9 = await buy(qc);
    order(t9, 'completed');
    await prisma.cryptoTradeTransaction.update({ where: { id: t9.id }, data: { createdAt: new Date(Date.now() - 20 * 60_000) } });
    const evRace = notifyEvents.length;
    const [raceHook] = await Promise.all([quidaxWebhook(event(t9, 'buy_transaction.successful')), reconciler.reconcileAll(new Date()), quidaxWebhook(event(t9, 'buy_transaction.successful'))]);
    check('B70: the webhook (twice) and the requery racing on one buy: COMPLETED once, one completed notification', raceHook.status === 200 && (await fresh(t9)).status === 'COMPLETED' && notified(evRace, 'crypto.buy.completed', t9) === 1, { notified: notified(evRace, 'crypto.buy.completed', t9) });
    quidax.orders.clear();
  });

  await section('Charges seen but not final: recorded, requeried, credited once (B73, B78); deleted accounts (sendMoney, deposits)', async () => {
    await resetLimits();
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    const pc = await signUpAndIn('pc_e2e', 'ng_ngn');
    const record = (id) => prisma.pendingCharge.findFirst({ where: { providerTransactionId: String(id) } });
    const credits = (id) => prisma.fiatTransaction.count({ where: { reference: `FLW-MOCK-${id}` } });

    // pending, then successful: the requery credits it through the claim-once path and closes the record.
    const id1 = stubCharge(pc.email, 4_000, { status: 'pending' });
    const first = await deliverCharge(id1);
    flw.charges.get(String(id1)).status = 'successful';
    const evCredit = notifyEvents.length;
    await reconciler.runOnce();
    const rec1 = await record(id1);
    check('B73: a pending charge then successful is credited once by the requery, its record CREDITED, one deposit notification', first.status === 200 && (await balanceOf(pc.userId)).equals(4_000) && (await credits(id1)) === 1 && rec1?.status === 'CREDITED' && notifyEvents.slice(evCredit).filter((e) => e.kind === 'deposit.credited' && e.userId === pc.userId).length === 1, { rec1, balance: String(await balanceOf(pc.userId)) });
    const redelivered = await deliverCharge(id1);
    await reconciler.runOnce();
    check('B73: the same charge delivered again after the requery credited it: 200 already processed, still credited once', redelivered.status === 200 && redelivered.body.alreadyProcessed === true && (await balanceOf(pc.userId)).equals(4_000) && (await credits(id1)) === 1, redelivered.body);

    // The webhook (twice) and the requery at the same moment.
    const id2 = stubCharge(pc.email, 5_000, { status: 'pending' });
    await deliverCharge(id2);
    flw.charges.get(String(id2)).status = 'successful';
    const raced = await Promise.all([deliverCharge(id2), reconciler.reconcileAll(new Date()), deliverCharge(id2)]);
    check('B73: the webhook (twice) and the requery racing on one charge credit it once', raced[0].status === 200 && raced[2].status === 200 && (await credits(id2)) === 1 && (await balanceOf(pc.userId)).equals(9_000) && (await record(id2))?.status === 'CREDITED', { balance: String(await balanceOf(pc.userId)) });

    // pending, then failed: closed, nothing credited.
    const id3 = stubCharge(pc.email, 6_000, { status: 'pending' });
    await deliverCharge(id3);
    flw.charges.get(String(id3)).status = 'failed';
    await reconciler.runOnce();
    const rec3 = await record(id3);
    check('B73: a pending charge then failed: the requery closes its record (FAILED), nothing credited', rec3?.status === 'FAILED' && rec3.closedAt && (await credits(id3)) === 0 && (await balanceOf(pc.userId)).equals(9_000), rec3);

    // Verify unavailable (5xx): recorded and answered 200; the requery credits it later.
    const id4 = stubCharge(pc.email, 1_000);
    flw.verifyDown = true;
    let down;
    try {
      down = await deliverCharge(id4);
    } finally {
      flw.verifyDown = false;
    }
    const rec4Open = await record(id4);
    await reconciler.runOnce();
    check('B78: a charge whose verify fails (5xx) is recorded (verify-unavailable) and answered 200; the requery credits it once later', down.status === 200 && rec4Open?.status === 'OPEN' && rec4Open.lastProviderStatus === 'verify-unavailable' && (await credits(id4)) === 1 && (await record(id4))?.status === 'CREDITED', { down: down.body, rec4Open });

    // Backoff, then the attempt cap.
    const id5 = stubCharge(pc.email, 2_000, { status: 'pending' });
    await deliverCharge(id5);
    const beforeLook = Date.now();
    await reconciler.runOnce();
    const rec5 = await record(id5);
    check('B73: a charge still pending backs off: attempts 1, next look later, still OPEN', rec5?.status === 'OPEN' && rec5.reconcileAttempts === 1 && rec5.nextReconcileAt.getTime() > beforeLook, rec5);
    await prisma.pendingCharge.update({ where: { id: rec5.id }, data: { reconcileAttempts: 11, nextReconcileAt: new Date(Date.now() - 60_000) } });
    await reconciler.runOnce();
    const rec5Capped = await record(id5);
    check('B73: a charge still pending after RECONCILE_MAX_ATTEMPTS looks goes to a person (NEEDS_REVIEW), nothing credited', rec5Capped?.status === 'NEEDS_REVIEW' && rec5Capped.reviewReason === 'still-open-after-max-attempts' && (await credits(id5)) === 0, rec5Capped);
    flw.charges.get(String(id5)).status = 'successful';
    const lateSuccess = await deliverCharge(id5);
    const rec5Late = await record(id5);
    check('B73: Flutterwave\'s own later delivery still credits a charge sent for review, once, and settles its record (CREDITED)', lateSuccess.status === 200 && (await credits(id5)) === 1 && rec5Late?.status === 'CREDITED' && rec5Late.closedAt instanceof Date, { body: lateSuccess.body, rec5Late });

    // A deposit for a deleted account is parked, never credited.
    const gone = await signUpAndIn('gone_e2e', 'ng_ngn');
    await prisma.user.update({ where: { id: gone.userId }, data: { deletedAt: new Date() } });
    const goneDeposit = await deposit(gone.email, 3_000);
    const parked = await prisma.unmatchedDeposit.findFirst({ where: { providerTransactionId: String(goneDeposit.id) } });
    check('a deposit for a deleted account is parked (ACCOUNT_CLOSED), never credited', goneDeposit.response.status === 200 && parked?.reason === 'ACCOUNT_CLOSED' && parked.userId === gone.userId && (await balanceOf(gone.userId)).isZero(), { response: goneDeposit.response.body, parked });

    // sendMoney refuses a deleted recipient, and rechecks under lock: the read is made to miss the delete.
    const refusedSend = await api('POST', '/pay/send', { token: pc.token, body: { receiverId: gone.userId, amount: '100', pin: PIN } });
    const realFindUnique = prisma.user.findUnique;
    const raceSend = await withPatched(prisma.user, 'findUnique', async (args) => {
      if (args?.where?.id === gone.userId && 'deletedAt' in args.where) {
        const { deletedAt, ...where } = args.where;
        return realFindUnique.call(prisma.user, { ...args, where });
      }
      return realFindUnique.call(prisma.user, args);
    }, () => api('POST', '/pay/send', { token: pc.token, body: { receiverId: gone.userId, amount: '100', pin: PIN } }));
    check('sendMoney refuses a deleted recipient (404), and the recheck under lock catches one the first read missed (404), nothing moved', refusedSend.status === 404 && raceSend.status === 404 && (await balanceOf(gone.userId)).isZero() && (await balanceOf(pc.userId)).equals(12_000) && (await prisma.fiatTransaction.count({ where: { userId: pc.userId, type: 'SEND' } })) === 0, { refusedSend: refusedSend.body, raceSend: raceSend.body });
  });

  await section('M2: one charge is never both credited and parked, whatever happens to the account between two deliveries', async () => {
    // Delivery B has found no deposit and no parked row for the charge. Right before B looks the customer up by email,
    // delivery A runs (given up to 1.5 s) and then the account changes. Without a per-charge lock, A credits and B parks
    // the same money (the reviewer's PROBE 1: credited 1, parked ACCOUNT_CLOSED). The pause sits in the pg driver, so it
    // holds wherever the lookup runs (a transaction client or not).
    const pg = require('pg');
    const raceCharge = async (label, changeAccount) => {
      const u = await signUpAndIn(label, 'ng_ngn');
      const id = stubCharge(u.email, 7_000);
      let armed = true;
      let deliveryA;
      const realQuery = pg.Client.prototype.query;
      pg.Client.prototype.query = function query(config, ...rest) {
        const text = typeof config === 'string' ? config : config?.text;
        const values = (typeof config === 'object' && config?.values) || rest[0];
        if (armed && /"users"/.test(text ?? '') && /"email"/.test(text ?? '') && Array.isArray(values) && values.includes(u.email)) {
          armed = false;
          const client = this;
          return (async () => {
            deliveryA = deliverCharge(id);
            await Promise.race([deliveryA, sleep(1_500)]);
            await changeAccount(u);
            return realQuery.call(client, config, ...rest);
          })();
        }
        return realQuery.call(this, config, ...rest);
      };
      let second;
      try {
        second = await deliverCharge(id);
      } finally {
        pg.Client.prototype.query = realQuery;
      }
      const first = await deliveryA;
      const credited = await prisma.fiatTransaction.count({ where: { reference: `FLW-MOCK-${id}` } });
      const parked = await prisma.unmatchedDeposit.findMany({ where: { providerTransactionId: String(id) } });
      const balance = await balanceOf(u.userId);
      return { paused: !armed, statuses: [first?.status, second.status], credited, parked: parked.map((p) => p.reason), balance };
    };
    const closed = await raceCharge('m2closed_e2e', (u) => prisma.user.update({ where: { id: u.userId }, data: { deletedAt: new Date() } }));
    check('M2 (PROBE 1): a charge credited by one delivery is never also parked ACCOUNT_CLOSED by a concurrent one',
      closed.paused && closed.statuses.every((s) => s === 200) && !(closed.credited === 1 && closed.parked.length === 1) && closed.credited + closed.parked.length === 1 && (closed.credited === 1 ? closed.balance.equals(7_000) : closed.balance.isZero()),
      { ...closed, balance: String(closed.balance) });
    const renamed = await raceCharge('m2email_e2e', (u) => prisma.user.update({ where: { id: u.userId }, data: { email: `moved-${u.email}` } }));
    check('M2: a charge credited by one delivery is never also parked UNKNOWN_CUSTOMER by a concurrent one (email changed in between)',
      renamed.paused && renamed.statuses.every((s) => s === 200) && !(renamed.credited === 1 && renamed.parked.length === 1) && renamed.credited + renamed.parked.length === 1 && (renamed.credited === 1 ? renamed.balance.equals(7_000) : renamed.balance.isZero()),
      { ...renamed, balance: String(renamed.balance) });
  });

  await section('Crypto: wallets once (B74), chain filter, assets (B24, B31), withdrawal replays (B66, B69), no-balance looks (B79), balance refresh races', async () => {
    await resetLimits();
    const HOUR = 60 * 60_000;
    const lib = app.get(OpenXSwitchClient, { strict: false });
    const wz = await signUpAndIn('wz_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });

    // B74: 5 parallel first requests for a wallet, in two spellings of the chain.
    const createsBefore = oxs.walletCreates.length;
    oxs.walletCreateDelayMs = 200;
    let made;
    try {
      made = await Promise.all(['tron', 'tron', 'TRON', 'Tron', 'tron'].map((chain) => api('GET', `/crypto/wallets?chain=${chain}`, { token: wz.token })));
    } finally {
      oxs.walletCreateDelayMs = 0;
    }
    const wzWallets = await prisma.cryptoWallet.findMany({ where: { userId: wz.userId } });
    const creates = oxs.walletCreates.slice(createsBefore);
    check('B74: 5 parallel first wallet requests (any case): one row (chain stored lower-case), one OpenXSwitch call, every answer the same wallet', made.every((r) => r.status === 201) && wzWallets.length === 1 && wzWallets[0].chain === 'tron' && creates.length === 1 && new Set(made.map((r) => r.body.data.id)).size === 1, { statuses: made.map((r) => r.status), rows: wzWallets.length, creates: creates.length });
    check('B74: the OpenXSwitch idempotency key is derived from customer and chain (UUID-shaped, not random)', /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(creates[0]?.idempotencyKey ?? ''), creates[0]);
    let duplicateRefused = false;
    try {
      await prisma.cryptoWallet.create({ data: { userId: wz.userId, refId: 'x', walletId: 'oxs-dup', chain: 'tron', protocol: 'TRC20', address: 'TDup' } });
    } catch (error) {
      duplicateRefused = error?.code === 'P2002';
    }
    check('B74: the database refuses a second active wallet for the same customer and chain', duplicateRefused);
    // B83/L3: OpenXSwitch is asked with the chain's slug from its own list, whatever the client sent ("Tron").
    const wn = await signUpAndIn('wn_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const namedBefore = oxs.walletCreates.length;
    const named = await api('GET', '/crypto/wallets?chain=Tron', { token: wn.token });
    const namedCall = oxs.walletCreates.slice(namedBefore);
    const namedRow = await prisma.cryptoWallet.findFirst({ where: { userId: wn.userId } });
    check('B83: OpenXSwitch is asked for the chain\'s slug ("tron") when the client names it "Tron"; our row stores "tron"', named.status === 201 && namedCall.length === 1 && namedCall[0].blockchain === 'tron' && namedRow?.chain === 'tron', { status: named.status, sent: namedCall.map((c) => c.blockchain), stored: namedRow?.chain });

    // Chain filter on tokens-with-chains: honoured by the server, validated against the chains OpenXSwitch lists.
    app.get(OpenXSwitchChains, { strict: false }).cache = null; // a cold cache, so this block's own fetches are counted
    const listCallsBefore = oxs.tokenListCalls.length;
    const all = await api('GET', '/crypto/tokens-with-chains', { token: wz.token });
    const tron = await api('GET', '/crypto/tokens-with-chains?chain=Tron', { token: wz.token });
    const unknown = await api('GET', '/crypto/tokens-with-chains?chain=solana', { token: wz.token });
    const malformed = await api('GET', `/crypto/tokens-with-chains?chain=${encodeURIComponent("tron'; --")}`, { token: wz.token });
    const listCalls = oxs.tokenListCalls.slice(listCallsBefore);
    check('chain filter: no chain lists every token; chain=Tron lists only tokens on Tron, each with only that chain', all.status === 200 && all.body.data.length === 3 && tron.status === 200 && tron.body.data.length === 1 && tron.body.data[0].symbol === 'USDT' && tron.body.data[0].blockchains.length === 1 && tron.body.data[0].blockchains[0].slug === 'tron', { all: all.body?.data?.length, tron: tron.body?.data });
    check('chain filter: an unknown chain (400) and a malformed one (422, the app-wide validation status) are refused; the list is fetched once (both pages) and cached', unknown.status === 400 && malformed.status === 422 && JSON.stringify(listCalls) === '[1,2]', { unknown: unknown.status, malformed: malformed.status, calls: listCalls });

    // B24/B31: exact USD values, plain decimals; filters by query string.
    const wzTron = wzWallets[0];
    const btcWallet = await prisma.cryptoWallet.create({ data: { userId: wz.userId, refId: 'ref-wz', walletId: 'oxs-wallet-wz-btc', chain: 'bitcoin', protocol: 'UTXO', address: 'bc1wz' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: wz.userId, cryptoWalletId: wzTron.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '0.00000001', balanceAsOf: new Date() } });
    await prisma.cryptoWalletAsset.create({ data: { userId: wz.userId, cryptoWalletId: btcWallet.id, ticker: 'BTC-bitcoin', tokenName: 'Bitcoin', tokenSymbol: 'BTC', chain: 'bitcoin', decimals: 8, balance: '0.5', balanceAsOf: new Date() } });
    const assets = await api('GET', '/crypto/assets', { token: wz.token });
    const byChain = await api('GET', '/crypto/assets?chain=tron', { token: wz.token });
    const byToken = await api('GET', '/crypto/assets?token=btc', { token: wz.token });
    const usdt = assets.body?.data?.assets?.find((a) => a.tokenSymbol === 'USDT');
    const btc = assets.body?.data?.assets?.find((a) => a.tokenSymbol === 'BTC');
    check('B24: a 0.00000001 USDT balance is worth "0.00000001" USD, never "1e-8"', usdt?.balanceInUsd === '0.00000001', usdt);
    check('B31: values are exact (0.5 BTC at 90,000 = "45000"); totalInUsd stays a number (cents), totalInUsdExact is exact', btc?.balanceInUsd === '45000' && assets.body.data.totalInUsd === 45000 && assets.body.data.totalInUsdExact === '45000.00000001', assets.body?.data);
    check('assets: chain and token filters are read from the query string (201, the endpoint\'s existing status)', byChain.status === 201 && byChain.body.data.assets.length === 1 && byChain.body.data.assets[0].tokenSymbol === 'USDT' && byToken.status === 201 && byToken.body.data.assets.length === 1 && byToken.body.data.assets[0].tokenSymbol === 'BTC', { byChain: byChain.body?.data, byToken: byToken.body?.data });

    // B66: the same key again inside the 2-minute window replays the first answer; another withdrawal on it is a 409.
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wzTron.id }, data: { balance: '100' } });
    const withdraw = (key, amount = '5', address = 'TDestination') => api('POST', '/crypto/withdraw', { token: wz.token, body: { idempotencyKey: key, token: 'USDT', chain: 'tron', address, amount, pin: PIN } });
    const callsBefore = oxs.withdrawCalls.length;
    const key = randomUUID();
    const w1 = await withdraw(key);
    const w2 = await withdraw(key);
    const otherAmount = await withdraw(key, '6');
    const otherAddress = await withdraw(key, '5', 'TElsewhere');
    const newKey = await withdraw(randomUUID());
    check('B66: a repeated crypto withdrawal key inside the window replays the first answer (201), sending nothing more', w1.status === 201 && w2.status === 201 && JSON.stringify(w2.body.data) === JSON.stringify(w1.body.data) && oxs.withdrawCalls.length - callsBefore === 1 && (await prisma.cryptoTransaction.count({ where: { userId: wz.userId, idempotencyKey: key } })) === 1, { w1: w1.status, w2: w2.status, calls: oxs.withdrawCalls.length - callsBefore });
    check('B66: the same key for another amount or address is a 409; a new key inside the window is still limited (429)', otherAmount.status === 409 && otherAddress.status === 409 && newKey.status === 429, { otherAmount: otherAmount.status, otherAddress: otherAddress.status, newKey: newKey.status });

    // B69: let through as a replay (the key was found), but the first withdrawal is gone by the time the handler looks.
    await resetLimits();
    const ghostKey = randomUUID();
    const realFind = prisma.cryptoTransaction.findUnique;
    let seenByInterceptor = false;
    const ghost = await withPatched(prisma.cryptoTransaction, 'findUnique', async (args) => {
      if (!seenByInterceptor && args?.where?.userId_idempotencyKey?.idempotencyKey === ghostKey) {
        seenByInterceptor = true;
        return { id: 'released-in-between' };
      }
      return realFind.call(prisma.cryptoTransaction, args);
    }, () => withdraw(ghostKey));
    const limiterAfter = await redis.keys(`${E2E_REDIS_PREFIX}withdraw-limit:*`);
    check('B69: a replay whose first withdrawal was released in between is refused (409), makes no withdrawal and claims no slot', ghost.status === 409 && (await prisma.cryptoTransaction.count({ where: { idempotencyKey: ghostKey } })) === 0 && oxs.withdrawCalls.length - callsBefore === 1 && limiterAfter.length === 0, { ghost: ghost.body, slots: limiterAfter.length });
    const ghostRetry = await withdraw(ghostKey);
    check('B69: the next try with that key is a new withdrawal and claims the slot like any other (201)', ghostRetry.status === 201 && (await prisma.cryptoTransaction.count({ where: { idempotencyKey: ghostKey } })) === 1, ghostRetry.body);

    // B79: OpenXSwitch says the withdrawal is final but lists no balance line to settle it with.
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await resetLimits();
    oxs.withdrawMode = 'timeout';
    await withdraw(randomUUID(), '3');
    oxs.withdrawMode = 'accept';
    const stuck = await prisma.cryptoTransaction.findFirstOrThrow({ where: { userId: wz.userId, type: 'WITHDRAW', status: 'pending', needsReview: false }, orderBy: { createdAt: 'desc' } });
    await prisma.cryptoTransaction.update({ where: { id: stuck.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR), nextReconcileAt: new Date(Date.now() - 25 * HOUR) } });
    oxs.ledger.push({ id: `oxs-tx-${randomUUID()}`, refId: stuck.reference, idempotencyKey: stuck.id, walletId: wzTron.walletId, txType: 'outgoing', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '3', raw: '3000000' }, totalAmount: null, totalFee: null, txHash: '0xb79', confirmation: '20', confirmed: true, confirmedAt: new Date().toISOString() });
    await reconciler.runOnce();
    const look1 = await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: stuck.id } });
    await prisma.cryptoTransaction.update({ where: { id: stuck.id }, data: { reconcileNoBalanceLooks: 5, nextReconcileAt: new Date(Date.now() - 60_000) } });
    await reconciler.runOnce();
    const look6 = await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: stuck.id } });
    check('B79: a final withdrawal with no balance line is looked at again (1 no-balance look, not flagged), then flagged after RECONCILE_NO_BALANCE_MAX_LOOKS', look1.status === 'pending' && look1.reconcileNoBalanceLooks === 1 && !look1.needsReview && look6.status === 'pending' && look6.needsReview && look6.reviewReason === 'no-balance-after-max-looks', { look1: [look1.reconcileNoBalanceLooks, look1.needsReview], look6: [look6.reconcileNoBalanceLooks, look6.reviewReason] });
    oxs.ledger.length = 0;

    // r_refresh_no_lock: the balance refresh waits on OpenXSwitch without the wallet lock; a newer balance committed
    // meanwhile by a withdrawal webhook stays.
    const rr = await signUpAndIn('rr_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const rrWallet = await prisma.cryptoWallet.create({ data: { userId: rr.userId, refId: 'ref-rr', walletId: 'oxs-wallet-rr', chain: 'tron', protocol: 'TRC20', address: 'TRrAddress' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: rr.userId, cryptoWalletId: rrWallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '100', balanceAsOf: new Date('2026-07-01T09:00:00.000Z') } });
    await resetLimits();
    const rrWithdraw = await api('POST', '/crypto/withdraw', { token: rr.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount: '10', pin: PIN } });
    const rrRow = await prisma.cryptoTransaction.findFirstOrThrow({ where: { userId: rr.userId, type: 'WITHDRAW' } });
    const rrTx = (overrides) => ({ id: `oxs-rr-${randomUUID()}`, refId: 'ref-rr', idempotencyKey: null, walletId: 'oxs-wallet-rr', txType: 'incoming', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '50', raw: '50000000' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID().replace(/-/g, '')}`, confirmation: '20', confirmed: true, confirmedAt: '2026-07-01T10:00:00.000Z', ...overrides });
    const line = (formatted, at) => ({ walletId: 'oxs-wallet-rr', token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted, raw: '1' }, environment: 'test', createdAt: at, updatedAt: at });
    const hook = (id, method) => openxswitchWebhook({ requestId: '', method, params: { id } });
    const dep = rrTx({});
    oxs.ledger.push(dep);
    const realBalances = lib.getWalletTokenBalances;
    let rrCalls = 0;
    let refreshWaiting = false;
    let releaseRefresh;
    const refreshHeld = new Promise((resolve) => { releaseRefresh = resolve; });
    const OLDER = '2026-07-01T10:00:00.000Z';
    const NEWER = '2026-07-01T11:00:00.000Z';
    const crypto = { rrWithdraw: rrWithdraw.status };
    await withPatched(lib, 'getWalletTokenBalances', async (args) => {
      if (args.walletId !== 'oxs-wallet-rr') return realBalances.call(lib, args);
      rrCalls += 1;
      if (rrCalls === 1) return []; // the deposit webhook: no line yet, a refresh is queued
      if (rrCalls === 2) { // the refresh: it read an older balance, and waits here
        refreshWaiting = true;
        await refreshHeld;
        crypto.refreshReturned = true;
        return [line('150', OLDER)];
      }
      return [line('140', NEWER)]; // the withdrawal webhook
    }, async () => {
      crypto.depositHook = (await hook(dep.id, 'wallets:deposit.success')).status;
      crypto.refreshReached = await waitFor(() => refreshWaiting, 15_000);
      oxs.ledger.push(rrTx({ id: rrRow.providerTransactionId, txType: 'outgoing', idempotencyKey: rrRow.id, refId: rrRow.reference, amount: { formatted: '10', raw: '10000000' } }));
      const started = Date.now();
      crypto.withdrawHook = (await hook(rrRow.providerTransactionId, 'wallets:withdraw.success')).status;
      crypto.withdrawHookMs = Date.now() - started;
      crypto.whileHeld = String((await prisma.cryptoWalletAsset.findFirstOrThrow({ where: { cryptoWalletId: rrWallet.id } })).balance);
      releaseRefresh();
      const balanceQueue = app.get(getQueueToken('crypto-balance-queue'), { strict: false });
      const depRow = await prisma.cryptoTransaction.findFirstOrThrow({ where: { providerTransactionId: dep.id } });
      // removeOnComplete: a completed job is deleted, while a failed or retrying one is kept. So "returned, then gone" is
      // "completed".
      crypto.job = await waitFor(async () => crypto.refreshReturned === true && (await balanceQueue.getJob(`crypto-balance:${depRow.id}`)) === null, 15_000);
    });
    const rrAsset = await prisma.cryptoWalletAsset.findFirstOrThrow({ where: { cryptoWalletId: rrWallet.id } });
    check('r_refresh_no_lock: while the refresh waits on OpenXSwitch, a withdrawal webhook commits a newer balance at once (no lock held)', crypto.rrWithdraw === 201 && crypto.depositHook === 200 && crypto.refreshReached && crypto.withdrawHook === 200 && crypto.withdrawHookMs < 5_000 && crypto.whileHeld === '140', crypto);
    check('r_refresh_no_lock: released, the refresh\'s older balance does not overwrite the newer one (140 as of 11:00 stays)', crypto.job && rrAsset.balance.equals(140) && rrAsset.balanceAsOf.toISOString() === NEWER, { job: crypto.job, balance: String(rrAsset.balance), asOf: rrAsset.balanceAsOf });

    // r_replay_no_reask: the enqueue is lost on the first delivery; the redelivery asks again and the balance refreshes.
    const rq = await signUpAndIn('rq_e2e', 'ng_ngn');
    const rqWallet = await prisma.cryptoWallet.create({ data: { userId: rq.userId, refId: 'ref-rq', walletId: 'oxs-wallet-rq', chain: 'tron', protocol: 'TRC20', address: 'TRqAddress' } });
    const rqDep = rrTx({ id: `oxs-rq-${randomUUID()}`, walletId: 'oxs-wallet-rq', refId: 'ref-rq', amount: { formatted: '25', raw: '25000000' } });
    oxs.ledger.push(rqDep);
    const balanceQueue = app.get(getQueueToken('crypto-balance-queue'), { strict: false });
    const lost = await withPatched(balanceQueue, 'add', async () => { throw new Error('e2e: queue Redis refused the job'); }, () => hook(rqDep.id, 'wallets:deposit.success'));
    const rqRow = await prisma.cryptoTransaction.findFirstOrThrow({ where: { providerTransactionId: rqDep.id } });
    const noJob = (await balanceQueue.getJob(`crypto-balance:${rqRow.id}`)) === null;
    // The redelivery's own look still finds no line (OpenXSwitch lags), so it must ask for the job again; the job's look,
    // after it, finds the line.
    let rqCalls = 0;
    const replay = await withPatched(lib, 'getWalletTokenBalances', async (args) => {
      if (args.walletId !== 'oxs-wallet-rq') return realBalances.call(lib, args);
      rqCalls += 1;
      return rqCalls === 1 ? [] : [{ walletId: 'oxs-wallet-rq', token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: '25', raw: '25000000' }, environment: 'test', createdAt: NEWER, updatedAt: NEWER }];
    }, async () => {
      const answer = await hook(rqDep.id, 'wallets:deposit.success');
      const job = await waitFor(() => balanceQueue.getJob(`crypto-balance:${rqRow.id}`), 10_000);
      const asset = await waitFor(() => prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: rqWallet.id, tokenSymbol: 'USDT' } }), 15_000);
      return { answer: answer.status, job: Boolean(job), asset: asset && String(asset.balance) };
    });
    check('r_replay_no_reask: a deposit recorded while the refresh enqueue failed (200, no job); the redelivery queues crypto-balance:<id> and the balance refreshes (25)', lost.status === 200 && noJob && replay.answer === 200 && replay.job && replay.asset === '25', { lost: lost.status, noJob, replay });
    oxs.ledger.length = 0;
  });

  await section('Chains: one canonical identity (B83, L3, L4), every page of the list (B85), deposits matched by wallet id and chain (B81), failed replays (L1)', async () => {
    await resetLimits();
    const { walletIdempotencyKey } = dist('modules/crypto/lib/wallet-provider-keys');
    const chains = app.get(OpenXSwitchChains, { strict: false });
    const wallets = (user, chain) => api('GET', `/crypto/wallets?chain=${encodeURIComponent(chain)}`, { token: user.token });

    // B83/L3: every spelling of one chain is one wallet, one key, one body.
    const cw = await signUpAndIn('cw_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const createsBefore = oxs.walletCreates.length;
    const tronAnswers = [];
    for (const spelling of ['Tron', 'TRON', 'tron', ' tron ']) tronAnswers.push(await wallets(cw, spelling));
    const bscAnswers = [await wallets(cw, 'BNB Smart Chain'), await wallets(cw, 'bsc')];
    const cwRows = await prisma.cryptoWallet.findMany({ where: { userId: cw.userId }, orderBy: { chain: 'asc' } });
    const cwCalls = oxs.walletCreates.slice(createsBefore);
    check('B83: "Tron", "TRON", "tron" and " tron " are one wallet, and "BNB Smart Chain" and "bsc" one more: two rows stored by slug, two OpenXSwitch calls',
      [...tronAnswers, ...bscAnswers].every((r) => r.status === 201) && cwRows.map((r) => r.chain).join(',') === 'bsc,tron' && cwCalls.length === 2 && new Set(tronAnswers.map((r) => r.body.data.id)).size === 1 && bscAnswers[0].body.data.id === bscAnswers[1].body.data.id,
      { statuses: [...tronAnswers, ...bscAnswers].map((r) => r.status), rows: cwRows.map((r) => r.chain), calls: cwCalls });
    check('B83: each chain gets one body (its slug) and one key, derived from the slug',
      cwCalls.map((c) => c.blockchain).sort().join(',') === 'bsc,tron' && cwCalls.every((c) => c.idempotencyKey === walletIdempotencyKey('OPENXSWITCH', cw.userId, c.blockchain)) && walletIdempotencyKey('OPENXSWITCH', cw.userId, 'tron') !== walletIdempotencyKey('OPENXSWITCH', cw.userId, 'bsc'),
      cwCalls);
    // The app's contract, written out: the row has more (its company and status), which the app is not told.
    const rowKeys = 'address,chain,createdAt,id,isEvmCompatible,memo,name,protocol,refId,updatedAt,userId,walletId';
    check('B83: the wallet response keeps its shape (the stored wallet row, chain = the slug)', Object.keys(tronAnswers[0].body.data).sort().join(',') === rowKeys && tronAnswers[0].body.data.chain === 'tron', { got: Object.keys(tronAnswers[0].body.data), rowKeys });
    const unknownBefore = oxs.walletCreates.length;
    const unknownChain = await wallets(cw, 'Solana');
    check('B83: a chain OpenXSwitch does not list is a 400, and nothing is created', unknownChain.status === 400 && oxs.walletCreates.length === unknownBefore, unknownChain);

    // L4: real chain names carry punctuation; validation is membership in the list, with a length cap and a safe class.
    const punctuated = await wallets(cw, 'BNB Chain (BEP20)/BSC');
    const punctRow = await prisma.cryptoWallet.findFirst({ where: { userId: cw.userId, chain: 'bsc-bep20' } });
    const unsafe = await Promise.all(['tron%', 'tron\\x', 'a'.repeat(65), '"tron"', ' '].map((c) => wallets(cw, c)));
    check('L4: a listed chain whose name has "(" and "/" (and is only on page 2 of the list) is accepted and stored by its slug', punctuated.status === 201 && punctRow?.chain === 'bsc-bep20' && oxs.walletCreates.at(-1)?.blockchain === 'bsc-bep20', { punctuated: punctuated.status, stored: punctRow?.chain });
    check('L4: "%", a backslash, quotes, a blank or more than 64 characters are refused at validation (422)', unsafe.every((r) => r.status === 422), unsafe.map((r) => r.status));

    // B85: the list is read to its last page, with a bound; a broken pager never yields a partial list.
    const tokensAnswer = () => api('GET', '/crypto/tokens-with-chains', { token: cw.token });
    // Each failed cold fetch starts a backoff (L-1); `retryAt = 0` ends it, so every mode here gets its own fetch.
    chains.cache = null;
    chains.retryAt = 0;
    let callsBefore = oxs.tokenListCalls.length;
    oxs.tokenPageMode = 'ignore-page';
    const ignored = await tokensAnswer();
    const ignoredCalls = oxs.tokenListCalls.slice(callsBefore);
    callsBefore = oxs.tokenListCalls.length;
    oxs.tokenPageMode = 'endless';
    chains.retryAt = 0;
    const endless = await tokensAnswer();
    const endlessCalls = oxs.tokenListCalls.slice(callsBefore);
    oxs.tokenPageMode = 'normal';
    chains.retryAt = 0;
    const whole = await tokensAnswer();
    check('B85: a pager that ignores pageNo (page 1 again) or claims 999 pages gives no partial list: 503 with nothing cached, and at most 50 requests',
      ignored.status === 503 && JSON.stringify(ignoredCalls) === '[1,2]' && endless.status === 503 && endlessCalls.length === 50 && endlessCalls.at(-1) === 50,
      { ignored: ignored.status, ignoredCalls, endless: endless.status, endlessCalls: endlessCalls.length });
    chains.cache.loadedAt = Date.now() - 6 * 60_000; // expired (5 min TTL), well inside the maximum staleness (L-1)
    oxs.tokenPageMode = 'endless';
    const stale = await tokensAnswer();
    oxs.tokenPageMode = 'normal';
    check('B85: every page is read (3 tokens over 2 pages); when a refresh fails, the last good list is served', whole.status === 200 && whole.body.data.length === 3 && stale.status === 200 && stale.body.data.length === 3, { whole: whole.body?.data?.length, stale: stale.status });

    // B81: OpenXSwitch events find the wallet by its wallet id alone, then the chain must agree under the canonical identity.
    const tronWallet = cwRows.find((r) => r.chain === 'tron');
    const bscWallet = cwRows.find((r) => r.chain === 'bsc');
    const lg = await signUpAndIn('lg_e2e', 'ng_ngn');
    // B2.5 N-2: a row stored by display name. No code path writes one (ensureWallet stores the listed slug, and nothing
    // was carried over), so it is written by hand here only to prove such a text is never read as a name.
    const legacy = await prisma.cryptoWallet.create({ data: { userId: lg.userId, refId: 'ref-lg', walletId: 'oxs-wallet-lg', chain: 'bnb smart chain', protocol: 'EVM', address: '0xLgAddress' } });
    const deposit81 = (wallet, blockchain, balance = '10') => {
      const tx = {
        id: `oxs-b81-${randomUUID()}`, refId: 'ref', idempotencyKey: null, walletId: wallet.walletId, txType: 'incoming', status: 'success',
        tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain,
        amount: { formatted: balance, raw: '1' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID().replace(/-/g, '')}`,
        confirmation: '12', confirmed: true, confirmedAt: '2026-07-01T10:00:00.000Z',
      };
      oxs.ledger.push(tx);
      oxs.balances.push({ walletId: wallet.walletId, token: { symbol: 'USDT', blockchain, decimals: 6 }, amount: { formatted: balance, raw: '1' }, environment: 'test', createdAt: '2026-07-01T10:00:00.000Z', updatedAt: '2026-07-01T10:00:00.000Z' });
      return tx;
    };
    const hook81 = (tx) => openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: tx.id } });
    const rowFor = (tx) => prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: tx.id } });

    const byName = deposit81(bscWallet, 'BNB Smart Chain', '11');
    const byNameRes = await hook81(byName);
    const byNameRow = await rowFor(byName);
    check('B81: a deposit whose chain is the display name ("BNB Smart Chain") lands on the wallet stored by slug ("bsc"): recorded, not flagged',
      byNameRes.status === 200 && byNameRow?.cryptoWalletId === bscWallet.id && !byNameRow.needsReview,
      { byNameRes: byNameRes.body, byNameRow: byNameRow && byNameRow.cryptoWalletId });
    const bySlug = deposit81(legacy, 'bsc', '12');
    const bySlugRes = await hook81(bySlug);
    const bySlugRow = await rowFor(bySlug);
    const bySlugParked = await prisma.unmatchedDeposit.findMany({ where: { providerTransactionId: bySlug.id } });
    check('B2.5 N-2: a wallet chain stored as a display name ("bnb smart chain", which no path writes) is no listed slug, so it is never read as a name: a "bsc" deposit is not settled on it but parked (CHAIN_MISMATCH), no balance line',
      bySlugRes.status === 200 && bySlugRes.body?.message === 'Event flagged for review' && !bySlugRow && bySlugParked.length === 1 && bySlugParked[0].reason === 'CHAIN_MISMATCH'
        && (await prisma.cryptoWalletAsset.count({ where: { cryptoWalletId: legacy.id } })) === 0,
      { bySlugRes: bySlugRes.body, bySlugRow: bySlugRow && bySlugRow.cryptoWalletId, parked: bySlugParked.map((p) => p.reason) });
    const upper = deposit81(tronWallet, 'TRON', '13');
    const upperRes = await hook81(upper);
    const upperRow = await rowFor(upper);
    const upperAsset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: tronWallet.id } });
    check('B81: a case difference ("TRON" on a "tron" wallet) is the same chain: recorded, balance saved', upperRes.status === 200 && upperRow?.cryptoWalletId === tronWallet.id && !upperRow.needsReview && upperAsset?.balance.equals(13), { upperRes: upperRes.body, asset: upperAsset && String(upperAsset.balance) });

    const notesBefore = notifyEvents.length;
    const wrong = deposit81(tronWallet, 'bitcoin', '99');
    const wrongRes = await hook81(wrong);
    const wrongAgain = await hook81(wrong);
    const wrongRows = await prisma.cryptoTransaction.findMany({ where: { providerTransactionId: wrong.id } });
    const wrongParked = await prisma.unmatchedDeposit.findMany({ where: { providerTransactionId: wrong.id } });
    const tronAssetAfter = await prisma.cryptoWalletAsset.findMany({ where: { cryptoWalletId: tronWallet.id } });
    check('B81 / M-1: a true mismatch (a "bitcoin" transaction on a Tron wallet id) is parked once in suspense (CHAIN_MISMATCH), never attached to a wallet, never applied: no crypto transaction, no balance change, no notification',
      wrongRes.status === 200 && wrongRes.body.message === 'Event flagged for review' && wrongAgain.status === 200 && wrongRows.length === 0
        && wrongParked.length === 1 && wrongParked[0].reason === 'CHAIN_MISMATCH' && wrongParked[0].status === 'NEEDS_REVIEW' && wrongParked[0].provider === 'openXSwitch' && wrongParked[0].userId === cw.userId && wrongParked[0].amount.equals(99) && wrongParked[0].currency === 'USDT'
        && tronAssetAfter.length === 1 && tronAssetAfter[0].balance.equals(13) && !notifyEvents.slice(notesBefore).some((e) => e.userId === cw.userId)
        && capturedLogs.some((line) => line.includes(wrong.id) && line.includes('CHAIN_MISMATCH')),
      { wrongRes: wrongRes.body, rows: wrongRows.map((r) => ({ needsReview: r.needsReview, reason: r.reviewReason, chain: r.blockchain })), parked: wrongParked.map((p) => ({ reason: p.reason, status: p.status })), assets: tronAssetAfter.map((a) => String(a.balance)) });

    // B81 on the reconciler's path (it shares applyWalletEvent): a final answer on another chain is sent to a person.
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    oxs.withdrawMode = 'timeout';
    const stuckRes = await api('POST', '/crypto/withdraw', { token: cw.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'Tron', address: 'TDestination81', amount: '3', pin: PIN } });
    oxs.withdrawMode = 'accept';
    const stuckRow = await prisma.cryptoTransaction.findFirst({ where: { userId: cw.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    await prisma.cryptoTransaction.update({ where: { id: stuckRow.id }, data: { createdAt: new Date(Date.now() - 2 * 60 * 60_000), nextReconcileAt: new Date(Date.now() - 60_000) } });
    oxs.ledger.push({ id: `oxs-b81-out-${randomUUID()}`, refId: stuckRow.reference, idempotencyKey: stuckRow.id, walletId: tronWallet.walletId, txType: 'outgoing', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'bitcoin', amount: { formatted: '3', raw: '3000000' }, totalAmount: null, totalFee: null, txHash: '0xb81', confirmation: '1', confirmed: true, confirmedAt: '2026-07-01T11:00:00.000Z' });
    await reconciler.runOnce();
    const stuckAfter = await prisma.cryptoTransaction.findUnique({ where: { id: stuckRow.id } });
    check('B81: the reconciler never settles a withdrawal OpenXSwitch reports on another chain: flagged (chain-mismatch), hold kept',
      stuckRes.status === 201 && stuckAfter.status === 'pending' && stuckAfter.needsReview && stuckAfter.reviewReason === 'chain-mismatch',
      { stuckRes: stuckRes.status, status: stuckAfter.status, reason: stuckAfter.reviewReason });

    // L1: a crypto withdrawal that OpenXSwitch later reports failed: its replay says so (409), never "accepted".
    await resetLimits();
    const l1Key = randomUUID();
    const l1Body = { idempotencyKey: l1Key, token: 'USDT', chain: 'tron', address: 'TDestinationL1', amount: '2', pin: PIN };
    const l1First = await api('POST', '/crypto/withdraw', { token: cw.token, body: l1Body });
    const l1Row = await prisma.cryptoTransaction.findFirst({ where: { userId: cw.userId, idempotencyKey: l1Key } });
    oxs.ledger.push({ id: l1Row.providerTransactionId, refId: l1Row.reference, idempotencyKey: l1Row.id, walletId: tronWallet.walletId, txType: 'outgoing', status: 'failed', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '2', raw: '2000000' }, totalAmount: null, totalFee: null, txHash: null, confirmation: '0', confirmed: false, confirmedAt: null });
    const l1Failed = await openxswitchWebhook({ requestId: '', method: 'wallets:withdraw.failed', params: { id: l1Row.providerTransactionId } });
    const sendsBefore = oxs.withdrawCalls.length;
    const l1Replay = await api('POST', '/crypto/withdraw', { token: cw.token, body: l1Body });
    check('L1: a replay of a crypto withdrawal that later failed answers 409 "did not go through", never "accepted"; nothing is sent again',
      l1First.status === 201 && l1Failed.status === 200 && (await prisma.cryptoTransaction.findUnique({ where: { id: l1Row.id } })).status === 'failed' && l1Replay.status === 409 && /did not go through/.test(l1Replay.body?.message ?? '') && oxs.withdrawCalls.length === sendsBefore,
      { first: l1First.status, failed: l1Failed.body, replay: l1Replay });
    oxs.ledger.length = 0;
  });

  await section('B2.2: chain matching parks what it cannot match (M-1), one balance line per token and chain (M-2, B88), chain list backoff (L-1), paging (L-2), ambiguous names (L-3)', async () => {
    await resetLimits();
    const chains = app.get(OpenXSwitchChains, { strict: false });
    // A healthy, fresh app list for this section, whatever earlier sections left (they fail fetches on purpose).
    chains.cache = null;
    chains.retryAt = 0;
    chains.failures = 0;
    chains.lastForcedRefreshAt = 0;
    oxs.tokenPageMode = 'normal';
    await chains.supportedTokens();
    const quiet = { log() {}, warn() {}, error() {} };
    const outcome = (promise) => promise.then((ok) => ({ ok }), (error) => ({ status: error?.status, message: error?.message }));
    const incoming = (walletId, blockchain, overrides = {}) => ({
      id: `oxs-b22-${randomUUID()}`, refId: 'ref-b22', idempotencyKey: null, walletId, txType: 'incoming', status: 'success',
      tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain,
      amount: { formatted: '250', raw: '250000000' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID().replace(/-/g, '')}`,
      confirmation: '12', confirmed: true, confirmedAt: '2026-07-01T10:00:00.000Z', ...overrides,
    });
    const balanceLine = (walletId, blockchain, formatted, updatedAt, symbol = 'USDT') => ({ walletId, token: { symbol, blockchain, decimals: 6 }, amount: { formatted, raw: '1' }, environment: 'test', createdAt: updatedAt, updatedAt });
    const hook = (id, method = 'wallets:deposit.success') => openxswitchWebhook({ requestId: '', method, params: { id } });
    const history = (user) => api('GET', '/crypto/transactions?limit=100', { token: user.token });

    // ---- M-1, the reviewer's chainmismatch probe: one EVM wallet id on two chains, and a chain text the list does not know.
    const cm = await signUpAndIn('cm22_e2e', 'ng_ngn');
    const evmId = `oxs-wallet-cm22-${randomUUID()}`;
    const cmEth = await prisma.cryptoWallet.create({ data: { userId: cm.userId, refId: 'ref-cm22', walletId: evmId, chain: 'probe-eth', protocol: 'EVM', address: '0xCm22' } });
    await sleep(20); // ETH first, so "the first wallet with the id" is the wrong one
    const cmBsc = await prisma.cryptoWallet.create({ data: { userId: cm.userId, refId: 'ref-cm22', walletId: evmId, chain: 'probe-bsc', protocol: 'EVM', address: '0xCm22' } });
    let cmList = [{ symbol: 'USDT', blockchains: [{ slug: 'probe-eth', name: 'Ethereum' }, { slug: 'probe-bsc', name: 'BNB Smart Chain' }] }];
    let cmFetches = 0;
    const cmChains = new OpenXSwitchChains({ getSupportTokensWithBlockchain: async () => { cmFetches += 1; return cmList; } });
    cmChains.logger = quiet;
    await cmChains.supportedTokens();
    const cmTx = incoming(evmId, 'BNB Smart Chain (BEP20)');
    const cmNotes = [];
    const cmDeps = {
      prisma, logger: quiet, notifications: { notify: async (event) => { cmNotes.push(event); } }, balanceRefresh: { request: async () => {} },
      provider: new OpenXSwitchProvider({ getTransaction: async () => cmTx, getWalletTokenBalances: async () => [balanceLine(evmId, 'BNB Smart Chain (BEP20)', '250', '2026-07-01T10:00:00.000Z')] }, cmChains),
    };
    const cmDeliver = () => outcome(handleWalletWebhook(cmDeps, { method: 'wallets:deposit.success', params: { id: cmTx.id } }));
    const fetchesBefore = cmFetches;
    const cm1 = await cmDeliver();
    const cm1Again = await cmDeliver();
    await sleep(50); // the requested background refresh
    const cmRows = () => prisma.cryptoTransaction.findMany({ where: { providerTransactionId: cmTx.id } });
    const cmParked = () => prisma.unmatchedDeposit.findMany({ where: { providerTransactionId: cmTx.id } });
    const cm1Rows = await cmRows();
    const cm1Parked = await cmParked();
    const cm1Assets = await prisma.cryptoWalletAsset.count({ where: { cryptoWalletId: { in: [cmEth.id, cmBsc.id] } } });
    check('M-1(a): a deposit whose chain text the list does not know ("BNB Smart Chain (BEP20)") is unknown, not a mismatch: retry-later (502) on every delivery, and one fresh list is asked for',
      cm1.status === 502 && cm1Again.status === 502 && cmFetches - fetchesBefore === 1, { cm1, cm1Again, fetches: cmFetches - fetchesBefore });
    check('M-1(b): meanwhile it is in suspense only: parked once (CHAIN_UNRESOLVED, the customer, 250 USDT), no crypto transaction on either wallet, no balance line, no notification',
      cm1Rows.length === 0 && cm1Assets === 0 && cmNotes.length === 0 && cm1Parked.length === 1 && cm1Parked[0].reason === 'CHAIN_UNRESOLVED' && cm1Parked[0].status === 'NEEDS_REVIEW' && cm1Parked[0].userId === cm.userId && cm1Parked[0].amount.equals(250) && cm1Parked[0].currency === 'USDT' && cm1Parked[0].provider === 'openXSwitch',
      { rows: cm1Rows.map((r) => ({ wallet: r.cryptoWalletId === cmEth.id ? 'eth' : 'bsc', status: r.status })), parked: cm1Parked.map((p) => p.reason), assets: cm1Assets, notes: cmNotes.length });
    const cmHistory1 = await history(cm);
    check('M-1(b): the customer sees none of it: history empty, totals zero', cmHistory1.status === 200 && cmHistory1.body.data.total === 0 && cmHistory1.body.data.items.length === 0 && cmHistory1.body.data.analytics.txCount === 0, cmHistory1.body?.data);
    // OpenXSwitch's list now spells the chain the way its transaction API does; the cache has picked it up.
    cmList = [{ symbol: 'USDT', blockchains: [{ slug: 'probe-eth', name: 'Ethereum' }, { slug: 'probe-bsc', name: 'BNB Smart Chain (BEP20)' }] }];
    cmChains.cache = null;
    const cm2 = await cmDeliver();
    const cm2Rows = await cmRows();
    const cm2Parked = await cmParked();
    const cmBscAssets = await prisma.cryptoWalletAsset.findMany({ where: { cryptoWalletId: cmBsc.id } });
    check('M-1(b): the next delivery after the list knows the chain settles on the BSC wallet (200, success, balance 250 under "probe-bsc"), not the ETH one, and never a 400',
      cm2.ok?.message === 'Webhook processed successfully' && cm2Rows.length === 1 && cm2Rows[0].cryptoWalletId === cmBsc.id && cm2Rows[0].status === 'success' && !cm2Rows[0].needsReview && cm2Rows[0].blockchain === 'probe-bsc'
        && cmBscAssets.length === 1 && cmBscAssets[0].chain === 'probe-bsc' && cmBscAssets[0].balance.equals(250) && cmNotes.length === 1,
      { cm2, rows: cm2Rows.map((r) => ({ wallet: r.cryptoWalletId === cmEth.id ? 'eth' : 'bsc', status: r.status, chain: r.blockchain })), assets: cmBscAssets.map((a) => `${a.chain}=${a.balance}`) });
    check('M-1(b): the suspense row is resolved by that settlement (RESOLVED by "system"), so nothing is left for a person',
      cm2Parked.length === 1 && cm2Parked[0].status === 'RESOLVED' && cm2Parked[0].resolvedBy === 'system' && cm2Parked[0].resolvedAt instanceof Date, cm2Parked.map((p) => ({ status: p.status, by: p.resolvedBy })));

    // ---- M-1(b): history never shows a deposit under review; a withdrawal under review stays (its amount is still held).
    const hv = await signUpAndIn('hv22_e2e', 'ng_ngn');
    const hvWallet = await prisma.cryptoWallet.create({ data: { userId: hv.userId, refId: 'ref-hv22', walletId: `oxs-wallet-hv22-${randomUUID()}`, chain: 'tron', protocol: 'TRC20', address: 'THv22' } });
    const hvRow = (type, needsReview, amount) => prisma.cryptoTransaction.create({ data: { reference: `HV22-${randomUUID()}`, tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'USDT_tron', blockchain: 'tron', protocol: 'TRC20', amount, type, status: type === 'DEPOSIT' ? 'success' : 'pending', needsReview, reviewReason: needsReview ? 'chain-mismatch' : null, userId: hv.userId, cryptoWalletId: hvWallet.id } });
    const shown = await hvRow('DEPOSIT', false, '5');
    const hidden = await hvRow('DEPOSIT', true, '700');
    const heldWithdrawal = await hvRow('WITHDRAW', true, '2');
    const hvHistory = await history(hv);
    const hvLookup = await api('GET', `/crypto/transactions/${encodeURIComponent(hidden.reference)}`, { token: hv.token });
    const hvByToken = hvHistory.body?.data?.analytics?.byToken ?? {};
    const hvRefs = (hvHistory.body?.data?.items ?? []).map((i) => i.reference);
    check('M-1(b): a deposit flagged for review is left out of the customer\'s history: list, count, totals and the lookup by reference (404); a withdrawal under review is still shown',
      hvHistory.status === 200 && hvRefs.includes(shown.reference) && hvRefs.includes(heldWithdrawal.reference) && !hvRefs.includes(hidden.reference) && hvHistory.body.data.total === 2 && hvHistory.body.data.analytics.txCount === 2
        && hvByToken.USDT?.received === '5' && hvByToken.USDT?.sent === '2' && hvByToken.USDT?.count === 2 && hvLookup.status === 404,
      { refs: hvRefs.length, total: hvHistory.body?.data?.total, byToken: hvByToken, lookup: hvLookup.status });

    // ---- M-1(b): a deposit recorded while pending, then delivered on another chain, then on its own chain again.
    const pf = await signUpAndIn('pf22_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    await api('GET', '/crypto/wallets?chain=tron', { token: pf.token });
    const pfWallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: pf.userId } });
    const pfTx = incoming(pfWallet.walletId, 'tron', { status: 'pending', amount: { formatted: '8', raw: '8000000' } });
    oxs.ledger.push(pfTx);
    oxs.balances.push(balanceLine(pfWallet.walletId, 'tron', '8', '2026-07-01T10:30:00.000Z'));
    const pfPending = await hook(pfTx.id, 'wallets:deposit.pending');
    Object.assign(pfTx, { status: 'success', blockchain: 'bitcoin' });
    const pfWrong = await hook(pfTx.id);
    const pfRowWrong = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: pfTx.id } });
    const pfHidden = await history(pf);
    pfTx.blockchain = 'tron';
    const pfRight = await hook(pfTx.id);
    const pfRowRight = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: pfTx.id } });
    const pfParked = await prisma.unmatchedDeposit.findMany({ where: { providerTransactionId: pfTx.id } });
    const pfShown = await history(pf);
    check('M-1(b): a pending deposit whose success arrives on another chain is flagged (hidden, still pending, no balance) and parked; the delivery on its own chain settles it, lifts that flag, resolves the suspense row and shows it',
      pfPending.status === 200 && pfWrong.status === 200 && pfRowWrong?.status === 'pending' && pfRowWrong.needsReview && pfRowWrong.reviewReason === 'chain-mismatch' && pfHidden.body?.data?.total === 0
        && pfRight.status === 200 && pfRowRight?.status === 'success' && !pfRowRight.needsReview && pfRowRight.reviewReason === null && pfParked.length === 1 && pfParked[0].reason === 'CHAIN_MISMATCH' && pfParked[0].status === 'RESOLVED'
        && pfShown.body?.data?.total === 1 && (await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: pfWallet.id } }))?.balance.equals(8),
      { pending: pfPending.status, wrong: pfWrong.body, rowWrong: pfRowWrong && { status: pfRowWrong.status, reason: pfRowWrong.reviewReason }, hidden: pfHidden.body?.data?.total, right: pfRight.body, rowRight: pfRowRight && { status: pfRowRight.status, reason: pfRowRight.reviewReason }, parked: pfParked.map((p) => `${p.reason}/${p.status}`), shown: pfShown.body?.data?.total });

    // ---- M-1(c): the reconciler (it shares applyWalletEvent): a chain the list does not know is looked at again later,
    // with a fresh list asked for; it is not sent to a person as a mismatch, and settles once the chain matches.
    const rc = await signUpAndIn('rc22_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const rcWalletRes = await api('GET', '/crypto/wallets?chain=tron', { token: rc.token });
    const rcWallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: rc.userId, chain: 'tron' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: rc.userId, cryptoWalletId: rcWallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '40', balanceAsOf: new Date('2026-07-01T09:00:00.000Z') } });
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    oxs.withdrawMode = 'timeout';
    const rcRes = await api('POST', '/crypto/withdraw', { token: rc.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestinationRc22', amount: '4', pin: PIN } });
    oxs.withdrawMode = 'accept';
    const rcRow = await prisma.cryptoTransaction.findFirstOrThrow({ where: { userId: rc.userId, type: 'WITHDRAW' } });
    const due = () => prisma.cryptoTransaction.update({ where: { id: rcRow.id }, data: { createdAt: new Date(Date.now() - 2 * 60 * 60_000), nextReconcileAt: new Date(Date.now() - 60_000) } });
    await due();
    const rcOut = { id: `oxs-b22-out-${randomUUID()}`, refId: rcRow.reference, idempotencyKey: rcRow.id, walletId: rcWallet.walletId, txType: 'outgoing', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'Tron Mainnet (TRC20)', amount: { formatted: '4', raw: '4000000' }, totalAmount: null, totalFee: null, txHash: '0xrc22', confirmation: '1', confirmed: true, confirmedAt: '2026-07-01T11:00:00.000Z' };
    oxs.ledger.push(rcOut);
    oxs.balances.push(balanceLine(rcWallet.walletId, 'Tron', '36', '2026-07-01T11:00:00.000Z'));
    const listCallsBefore = oxs.tokenListCalls.length;
    await reconciler.runOnce();
    await sleep(50);
    const rcAfterUnknown = await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: rcRow.id } });
    check('M-1(c): the reconciler leaves a withdrawal OpenXSwitch reports on an unlisted chain text open for another look (pending, hold kept, not flagged) and asks for a fresh list',
      rcWalletRes.status === 201 && rcRes.status === 201 && rcAfterUnknown.status === 'pending' && !rcAfterUnknown.needsReview && rcAfterUnknown.reconcileAttempts >= 1 && oxs.tokenListCalls.length > listCallsBefore,
      { rcRes: rcRes.status, status: rcAfterUnknown.status, needsReview: rcAfterUnknown.needsReview, reason: rcAfterUnknown.reviewReason, attempts: rcAfterUnknown.reconcileAttempts, listCalls: oxs.tokenListCalls.length - listCallsBefore });
    rcOut.blockchain = 'tron';
    await due();
    await reconciler.runOnce();
    const rcSettled = await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: rcRow.id } });
    const rcAsset = await prisma.cryptoWalletAsset.findMany({ where: { cryptoWalletId: rcWallet.id } });
    check('M-1(c) / B88: once the chain matches it settles (success), and the balance line spelled "Tron" updates the one "tron" line (36)',
      rcSettled.status === 'success' && !rcSettled.needsReview && rcAsset.length === 1 && rcAsset[0].balance.equals(36),
      { status: rcSettled.status, reason: rcSettled.reviewReason, assets: rcAsset.map((a) => `${a.chain}=${a.balance}`) });

    // ---- M-2, the reviewer's splitasset probe: one wallet, deposits naming its chain by display name and by slug.
    const sa = await signUpAndIn('sa22_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const saWalletRes = await api('GET', '/crypto/wallets?chain=bsc', { token: sa.token });
    const saWallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: sa.userId } });
    const openxLib = app.get(OpenXSwitchClient, { strict: false });
    // As in the probe, OpenXSwitch answers balance lines spelled the way it was asked.
    const saLines = new Map(); // blockchain text -> [formatted, updatedAt]
    const echoLines = async ({ walletId, blockchain }) => (walletId === saWallet.walletId && saLines.has(blockchain) ? [balanceLine(walletId, blockchain, ...saLines.get(blockchain))] : []);
    const saDeposit = async (blockchain, amount, balance, updatedAt) => {
      const tx = incoming(saWallet.walletId, blockchain, { amount: { formatted: amount, raw: '1' } });
      oxs.ledger.push(tx);
      saLines.set(blockchain, [balance, updatedAt]);
      return withPatched(openxLib, 'getWalletTokenBalances', echoLines, () => hook(tx.id));
    };
    const sa1 = await saDeposit('BNB Smart Chain', '60', '60', '2026-07-01T10:00:00.000Z');
    const sa2 = await saDeposit('bsc', '40', '100', '2026-07-01T11:00:00.000Z');
    const saAssets = await prisma.cryptoWalletAsset.findMany({ where: { cryptoWalletId: saWallet.id } });
    const saPortfolio = await api('GET', '/crypto/assets', { token: sa.token });
    const saUsdt = saPortfolio.body?.data?.assets?.find((a) => a.tokenSymbol === 'USDT');
    check('M-2: deposits naming the chain "BNB Smart Chain" and "bsc" keep one balance line (USDT on "bsc", 100, OpenXSwitch\'s figure), and the portfolio shows 100, not 160',
      saWalletRes.status === 201 && sa1.status === 200 && sa2.status === 200 && saAssets.length === 1 && saAssets[0].chain === 'bsc' && saAssets[0].tokenSymbol === 'USDT' && saAssets[0].balance.equals(100) && saUsdt?.balance === '100',
      { sa1: sa1.status, sa2: sa2.status, assets: saAssets.map((a) => `${a.tokenSymbol}/${a.chain}=${a.balance}`), portfolio: saUsdt });
    const saDepositRows = await prisma.cryptoTransaction.findMany({ where: { userId: sa.userId, type: 'DEPOSIT' } });
    check('M-2: both deposits are stored under the wallet\'s slug ("bsc"), whatever text the event carried', saDepositRows.length === 2 && saDepositRows.every((r) => r.blockchain === 'bsc'), saDepositRows.map((r) => r.blockchain));
    // B88: the balance line spelled by display name while the event says the slug.
    const sa3 = incoming(saWallet.walletId, 'bsc', { amount: { formatted: '30', raw: '1' } });
    oxs.ledger.push(sa3);
    const sa3Res = await withPatched(openxLib, 'getWalletTokenBalances', async () => [balanceLine(saWallet.walletId, 'BNB Smart Chain', '130', '2026-07-01T12:00:00.000Z')], () => hook(sa3.id));
    const saAfter3 = await prisma.cryptoWalletAsset.findMany({ where: { cryptoWalletId: saWallet.id } });
    check('B88: a balance line spelled "BNB Smart Chain" settles a "bsc" deposit (130 on the one line), instead of being missed as a different text',
      sa3Res.status === 200 && saAfter3.length === 1 && saAfter3[0].balance.equals(130), { sa3: sa3Res.status, assets: saAfter3.map((a) => `${a.chain}=${a.balance}`) });

    // M-2: withdrawals resolve the chain before every lookup and compare.
    await resetLimits();
    const saKey = randomUUID();
    const saBody = { idempotencyKey: saKey, token: 'usdt', chain: 'BNB Smart Chain', address: '0xSaDestination', amount: '30', pin: PIN };
    const saW1 = await api('POST', '/crypto/withdraw', { token: sa.token, body: saBody });
    const saW1Row = await prisma.cryptoTransaction.findFirst({ where: { userId: sa.userId, idempotencyKey: saKey } });
    check('M-2: a withdrawal naming the chain by display name finds the "bsc" balance line (201) and stores the slug, not "BNB SMART CHAIN"',
      saW1.status === 201 && saW1Row?.blockchain === 'bsc' && saW1Row.tokenSymbol === 'USDT' && saW1Row.tokenTicker === 'Tether_bsc', { saW1: saW1.body, stored: saW1Row && { chain: saW1Row.blockchain, symbol: saW1Row.tokenSymbol, ticker: saW1Row.tokenTicker } });
    const sendsBefore = oxs.withdrawCalls.length;
    const saReplay = await api('POST', '/crypto/withdraw', { token: sa.token, body: { ...saBody, chain: 'bsc', token: 'USDT' } });
    check('M-2: replaying that key with the chain named by slug ("bsc") is the same withdrawal: replayed (201), not a 409, nothing sent again',
      saReplay.status === 201 && oxs.withdrawCalls.length === sendsBefore && (await prisma.cryptoTransaction.count({ where: { userId: sa.userId, idempotencyKey: saKey } })) === 1, { saReplay: saReplay.status, sends: oxs.withdrawCalls.length - sendsBefore });
    await resetLimits();
    const saOver = await api('POST', '/crypto/withdraw', { token: sa.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'bsc', address: '0xSaDestination', amount: '100.000001', pin: PIN } });
    await resetLimits();
    const saFits = await api('POST', '/crypto/withdraw', { token: sa.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'BNB SMART CHAIN', address: '0xSaDestination', amount: '100', pin: PIN } });
    check('M-2: the 30 held under the display name counts against a withdrawal naming the slug: 100.000001 of the 100 left is refused (400), exactly 100 is accepted',
      saOver.status === 400 && /Insufficient/.test(saOver.body?.message ?? '') && saFits.status === 201, { saOver: saOver.body, saFits: saFits.status });
    const saHistory = await history(sa);
    const saItem = saHistory.body?.data?.items?.find((i) => i.reference === saW1Row?.reference);
    check('M-2: history keeps "blockchain" (the slug, for the explorer link: bscscan) and adds "blockchainName" ("BNB Smart Chain") for display',
      saItem?.blockchain === 'bsc' && saItem.blockchainName === 'BNB Smart Chain' && /bscscan/.test(saItem.explorerUrl ?? 'bscscan') && saItem.sub.length > 0, saItem && { blockchain: saItem.blockchain, name: saItem.blockchainName, sub: saItem.sub });

    // M-2: the database itself refuses a second line for one wallet, token and chain, in any case.
    const dupe = async (tokenSymbol, chain) => {
      try {
        await prisma.cryptoWalletAsset.create({ data: { userId: sa.userId, cryptoWalletId: saWallet.id, ticker: `${tokenSymbol}-${chain}`, tokenName: 'Tether', tokenSymbol, chain, decimals: 6, balance: '1' } });
        return 'created';
      } catch (error) {
        return error?.code === 'P2002' ? 'unique' : /crypto_wallet_balances_canonical_check/.test(String(error?.message)) ? 'check' : `other: ${String(error?.message).slice(0, 120)}`;
      }
    };
    const dupes = { same: await dupe('USDT', 'bsc'), lowerToken: await dupe('usdt', 'bsc'), upperChain: await dupe('USDT', 'BSC'), spaced: await dupe('USDT', ' bsc') };
    check('M-2: the database refuses a duplicate balance line: the same (wallet, USDT, bsc) by the unique index, "usdt", "BSC" and " bsc" by the canonical-form check',
      dupes.same === 'unique' && dupes.lowerToken === 'check' && dupes.upperChain === 'check' && dupes.spaced === 'check', dupes);
    let walletCheck = 'created';
    try {
      await prisma.cryptoWallet.create({ data: { userId: sa.userId, refId: 'x', walletId: 'oxs-b22-x', chain: 'Tron', protocol: 'TRC20', address: 'TX' } });
    } catch (error) {
      walletCheck = /crypto_wallets_chain_canonical_check/.test(String(error?.message)) ? 'check' : `other: ${String(error?.message).slice(0, 120)}`;
    }
    check('M-2 / B74: the database refuses a wallet whose chain is not in canonical form ("Tron")', walletCheck === 'check', walletCheck);

    // ---- L-1, the reviewer's chaincache probe: a provider that fails slowly.
    let down = false;
    let fetches = 0;
    const slowLib = { getSupportTokensWithBlockchain: async () => { fetches += 1; if (down) { await sleep(300); throw new Error('provider timeout'); } return [{ blockchains: [{ slug: 'tron', name: 'Tron' }] }]; } };
    const slugOf = (found) => found?.chain?.slug ?? found?.slug;
    const cc = new OpenXSwitchChains(slowLib);
    cc.logger = quiet;
    await cc.resolve('tron');
    down = true;
    cc.cache.loadedAt = Date.now() - 6 * 60_000; // expired, well inside the maximum staleness
    const timed = async () => { const started = Date.now(); const found = await cc.resolve('Tron'); return { ms: Date.now() - started, slug: slugOf(found) }; };
    const firstFail = await timed();
    const fetchesAfterFirst = fetches;
    const during = [await timed(), await timed(), await timed()];
    check('L-1: after a failed refresh the stale copy answers at once for the backoff window: 3 more lookups under 50 ms each, with no provider call',
      firstFail.slug === 'tron' && during.every((d) => d.ms < 50 && d.slug === 'tron') && fetches === fetchesAfterFirst, { firstFail, during, fetches: fetches - fetchesAfterFirst });
    cc.retryAt = 0; // the backoff window has passed
    const burst = await Promise.all([timed(), timed(), timed(), timed()]);
    const fetchesDuringBurst = fetches - fetchesAfterFirst;
    await sleep(400);
    check('L-1: once the window passes, lookups still answer at once from the stale copy while exactly one refresh runs in the background (single flight)',
      burst.every((b) => b.ms < 50 && b.slug === 'tron') && fetchesDuringBurst === 1, { burst, fetchesDuringBurst });
    down = false;
    cc.retryAt = 0;
    await timed();
    await sleep(20);
    const recovered = Date.now() - cc.cache.loadedAt < 5_000;
    down = true;
    cc.cache.loadedAt = Date.now() - 7 * 60 * 60_000; // older than the 6 h maximum
    cc.retryAt = 0;
    const tooOld = await outcome(cc.resolve('tron'));
    check('L-1: the provider recovering refreshes the copy; a copy older than the maximum staleness (6 h) is never served: 503', recovered && tooOld.status === 503, { recovered, tooOld });
    const cold = new OpenXSwitchChains(slowLib);
    cold.logger = quiet;
    const coldStart = Date.now();
    const coldRes = await outcome(cold.resolve('tron'));
    const coldAgain = await outcome(cold.resolve('tron'));
    check('L-1: a cold start with the provider down is a clean 503, and the next request inside the backoff is a 503 at once, without another provider call',
      coldRes.status === 503 && coldAgain.status === 503 && Date.now() - coldStart < 600, { coldRes, coldAgain, ms: Date.now() - coldStart });
    const timeouts = oxs.tokenListTimeouts.filter((t) => t !== undefined);
    check('L-1: every page of the token list is requested with its own short timeout (at most 5 s), not the client\'s 30 s',
      oxs.tokenListTimeouts.length > 0 && timeouts.length === oxs.tokenListTimeouts.length && timeouts.every((t) => t > 0 && t <= 5_000), { requests: oxs.tokenListTimeouts.length, distinct: [...new Set(oxs.tokenListTimeouts)] });

    // ---- L-2: no totalPage in the answer.
    const tokensAnswer = () => api('GET', '/crypto/tokens-with-chains', { token: sa.token });
    chains.cache = null;
    chains.retryAt = 0;
    oxs.tokenPageMode = 'no-total';
    let pagesBefore = oxs.tokenListCalls.length;
    const noTotal = await tokensAnswer();
    const noTotalCalls = oxs.tokenListCalls.slice(pagesBefore);
    chains.cache = null;
    chains.retryAt = 0;
    oxs.tokenPageMode = 'no-total-endless';
    pagesBefore = oxs.tokenListCalls.length;
    const noTotalEndless = await tokensAnswer();
    const noTotalEndlessCalls = oxs.tokenListCalls.slice(pagesBefore);
    oxs.tokenPageMode = 'normal';
    chains.cache = null;
    chains.retryAt = 0;
    check('L-2: with no totalPage, a full page means read on: every token (3 over 2 pages) is listed, never just the first page',
      noTotal.status === 200 && noTotal.body.data.length === 3 && JSON.stringify(noTotalCalls) === '[1,2]', { status: noTotal.status, tokens: noTotal.body?.data?.length, calls: noTotalCalls });
    check('L-2: with no totalPage and pages that never end, the bound stops it (50 requests) and nothing partial is served (503 with nothing cached)',
      noTotalEndless.status === 503 && noTotalEndlessCalls.length === 50, { status: noTotalEndless.status, calls: noTotalEndlessCalls.length });

    // ---- L-3: a display name that equals another chain's slug.
    const savedList = oxs.tokenList;
    oxs.tokenList = [...savedList, { name: 'Tether', symbol: 'USDT', decimals: 6, isNative: false, standards: [], media: {}, features: [], blockchains: [{ slug: 'bep20', name: 'BSC', symbol: 'BNB' }] }];
    chains.cache = null;
    chains.retryAt = 0;
    const l3 = await signUpAndIn('l322_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const l3Creates = oxs.walletCreates.length;
    const byCollidingName = await api('GET', '/crypto/wallets?chain=BSC', { token: l3.token });
    const byExactSlug = await api('GET', '/crypto/wallets?chain=bsc', { token: l3.token });
    const byOwnSlug = await api('GET', '/crypto/wallets?chain=bep20', { token: l3.token });
    const l3Rows = await prisma.cryptoWallet.findMany({ where: { userId: l3.userId }, orderBy: { chain: 'asc' } });
    oxs.tokenList = savedList;
    chains.cache = null;
    chains.retryAt = 0;
    check('L-3: "BSC" (the display name of chain "bep20" and, in another case, the slug of chain "bsc") is refused as ambiguous (400, asking for the slug); nothing is created for it',
      byCollidingName.status === 400 && /more than one network/.test(byCollidingName.body?.message ?? ''),
      { status: byCollidingName.status, message: byCollidingName.body?.message });
    const l3Calls = oxs.walletCreates.slice(l3Creates).map((c) => c.blockchain).sort();
    check('L-3: each exact slug still names its own chain: "bsc" and "bep20" are two wallets, stored by slug, one OpenXSwitch call each',
      byExactSlug.status === 201 && byOwnSlug.status === 201 && l3Rows.map((r) => r.chain).join(',') === 'bep20,bsc' && l3Calls.join(',') === 'bep20,bsc', { bsc: byExactSlug.status, bep20: byOwnSlug.status, rows: l3Rows.map((r) => r.chain), calls: l3Calls });
    await chains.supportedTokens();

    // Leave the provider stubs as this section found them.
    oxs.ledger.length = 0;
    const ownWallets = new Set([rcWallet.walletId, saWallet.walletId, pfWallet.walletId]);
    for (let i = oxs.balances.length - 1; i >= 0; i--) if (ownWallets.has(oxs.balances[i].walletId)) oxs.balances.splice(i, 1);
  });

  await section('B2.3: chain texts are looked up before they are compared (F1), precise classes (I2), mismatch flags under the deposit lock (F2), record conflicts parked (F3), settled deposits not retried (I1), review decisions stand (I6), chain names for withdrawals (F4)', async () => {
    await resetLimits();
    const { refreshDepositBalance, BalanceNotListedYet, buildChainIndex, compareChains, quiet, L3_LIST, ETH_LIST, TRON_LIST, EVM_LIST, chainsOf, tag, incoming, balanceLine, scenario, customer, walletOn, rowsOf, parkedOf, linesOf } = oxsDepositHarness();

    // ---- F1, the reviewer's l3-shortcut probe: the comparison itself.
    const l3Index = buildChainIndex(L3_LIST);
    const pure = {
      bscVsBSC: compareChains(l3Index, 'bsc', 'BSC'),
      bep20VsBSC: compareChains(l3Index, 'bep20', 'BSC'),
      bscVsName: compareChains(l3Index, 'bsc', 'BNB Smart Chain'),
      bscVsBep20: compareChains(l3Index, 'bsc', 'bep20'),
    };
    check('F1: where "BSC" is chain bsc\'s slug in another case AND chain bep20\'s display name, compareChains answers ambiguous for both wallets, never same; the exact slug and the display name of bsc are still same, bep20 different',
      pure.bscVsBSC === 'ambiguous' && pure.bep20VsBSC === 'ambiguous' && pure.bscVsName === 'same' && pure.bscVsBep20 === 'different', pure);
    const classes = {
      unlistedWalletListedEvent: compareChains(l3Index, 'gone-chain', 'bsc'),
      listedWalletUnlistedEvent: compareChains(l3Index, 'bsc', 'BNB Smart Chain (BEP20)'),
      sameUnlistedText: compareChains(l3Index, 'gone-chain', ' GONE-CHAIN '),
      twoUnlistedTexts: compareChains(l3Index, 'gone-chain', 'other-chain'),
      ambiguousBeatsUnlisted: compareChains(l3Index, 'gone-chain', 'BSC'),
    };
    check('I2: classification is precise: a listed event chain against a wallet whose chain left the list is different (not unknown); an unlisted event chain is unknown; the same unlisted text is same; an ambiguous text is ambiguous whatever the other side',
      classes.unlistedWalletListedEvent === 'different' && classes.listedWalletUnlistedEvent === 'unknown' && classes.sameUnlistedText === 'same' && classes.twoUnlistedTexts === 'unknown' && classes.ambiguousBeatsUnlisted === 'ambiguous', classes);

    // ---- F1, the reviewer's wrong-chain-settle probe: wallets on bsc and bep20 under one EVM wallet id, a deposit on "BSC".
    const wc = scenario(L3_LIST);
    const wcUser = await customer('wc23_e2e');
    await walletOn(wcUser, 'bsc');
    await walletOn(wcUser, 'bep20');
    const wcTx = incoming(wcUser.walletId, 'BSC');
    wc.lines = [balanceLine(wcUser.walletId, 'BSC', '77', '2026-07-02T10:00:00.000Z')];
    const wcRes = await wc.deliver(wcTx);
    const wcRows = await rowsOf(wcTx);
    const wcParked = await parkedOf(wcTx);
    const wcLines = await linesOf(wcUser);
    check('F1: a deposit reported on "BSC" with wallets on bsc and bep20 is parked once (CHAIN_AMBIGUOUS, 200): no crypto transaction on either wallet, no balance line, no notification',
      wcRes.status === 200 && wcRes.message === 'Event flagged for review' && wcRows.length === 0 && wcLines.length === 0 && wc.notes.length === 0
        && wcParked.length === 1 && wcParked[0].reason === 'CHAIN_AMBIGUOUS' && wcParked[0].status === 'NEEDS_REVIEW' && wcParked[0].userId === wcUser.userId && wcParked[0].amount.equals(77),
      { wcRes, rows: wcRows.map((r) => r.blockchain), parked: wcParked.map((p) => p.reason), lines: wcLines.map((l) => `${l.chain}=${l.balance}`) });
    const wo = scenario(L3_LIST);
    const woUser = await customer('wo23_e2e');
    await walletOn(woUser, 'bsc');
    const woTx = incoming(woUser.walletId, 'BSC');
    wo.lines = [balanceLine(woUser.walletId, 'BSC', '77', '2026-07-02T10:00:00.000Z')];
    const woRes = await wo.deliver(woTx);
    const woRows = await rowsOf(woTx);
    const woParked = await parkedOf(woTx);
    check('F1: with only a bsc wallet, a deposit on "BSC" is still parked CHAIN_AMBIGUOUS, never settled on bsc by a text match',
      woRes.status === 200 && woRows.length === 0 && woParked.length === 1 && woParked[0].reason === 'CHAIN_AMBIGUOUS' && (await linesOf(woUser)).length === 0,
      { woRes, rows: woRows.map((r) => r.blockchain), parked: woParked.map((p) => p.reason) });

    // F1: the Ethereum / ethereum-sepolia shape.
    const et = scenario(ETH_LIST);
    const etUser = await customer('et23_e2e');
    await walletOn(etUser, 'ethereum');
    const etByName = incoming(etUser.walletId, 'Ethereum', { tokenSymbol: 'ETH', tokenName: 'Ether', isNative: true, decimals: 18 });
    const etBySlug = incoming(etUser.walletId, 'ethereum', { tokenSymbol: 'ETH', tokenName: 'Ether', isNative: true, decimals: 18 });
    et.lines = [balanceLine(etUser.walletId, 'ethereum', '77', '2026-07-02T10:00:00.000Z', 'ETH')];
    const etNameRes = await et.deliver(etByName);
    const etSlugRes = await et.deliver(etBySlug);
    const etNameRows = await rowsOf(etByName);
    const etNameParked = await parkedOf(etByName);
    const etSlugRows = await rowsOf(etBySlug);
    check('F1: the Ethereum / ethereum-sepolia shape: a deposit on "Ethereum" (both chains\' display name) is parked CHAIN_AMBIGUOUS on an ethereum wallet; one on the exact slug "ethereum" settles',
      etNameRes.status === 200 && etNameRows.length === 0 && etNameParked.length === 1 && etNameParked[0].reason === 'CHAIN_AMBIGUOUS'
        && etSlugRes.message === 'Webhook processed successfully' && etSlugRows.length === 1 && etSlugRows[0].status === 'success' && etSlugRows[0].blockchain === 'ethereum',
      { etNameRes, etSlugRes, nameParked: etNameParked.map((p) => p.reason), slugRows: etSlugRows.map((r) => r.status) });

    // F1: balance-line selection. A deposit on the exact slug "bsc" settles, but a balance line spelled "BSC" is not bsc's.
    const bl = scenario(L3_LIST);
    const blUser = await customer('bl23_e2e');
    const blWallet = await walletOn(blUser, 'bsc');
    await prisma.cryptoWalletAsset.create({ data: { userId: blUser.userId, cryptoWalletId: blWallet.id, ticker: 'USDT-bsc', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'bsc', decimals: 6, balance: '5', balanceAsOf: new Date('2026-07-01T00:00:00.000Z') } });
    const blTx = incoming(blUser.walletId, 'bsc', { amount: { formatted: '10', raw: '10000000' } });
    bl.lines = [balanceLine(blUser.walletId, 'BSC', '999', '2026-07-02T12:00:00.000Z')];
    const blRes = await bl.deliver(blTx);
    const blRows = await rowsOf(blTx);
    const blLines = await linesOf(blUser);
    check('F1: a balance line spelled "BSC" never settles a bsc wallet: the deposit on "bsc" is recorded (success), its balance line stays 5 (not 999), and a balance refresh is queued for it',
      blRes.status === 200 && blRows.length === 1 && blRows[0].status === 'success' && blRows[0].cryptoWalletId === blWallet.id
        && blLines.length === 1 && blLines[0].balance.equals(5) && bl.refreshes.length === 1 && bl.refreshes[0] === blRows[0]?.id,
      { blRes, rows: blRows.map((r) => r.status), lines: blLines.map((l) => `${l.chain}=${l.balance}`), refreshes: bl.refreshes.length });
    let refreshOutcome;
    try {
      refreshOutcome = await refreshDepositBalance({ prisma, providers: { require: () => new OpenXSwitchProvider({ getWalletTokenBalances: async () => bl.lines }, bl.chains) } }, blRows[0].id);
    } catch (error) {
      refreshOutcome = error instanceof BalanceNotListedYet ? 'not-listed-yet' : `error: ${error?.message}`;
    }
    const blLinesAfter = await linesOf(blUser);
    check('F1: the balance refresh job refuses the "BSC" line for a bsc wallet too (not listed yet, retried), and the line stays 5',
      refreshOutcome === 'not-listed-yet' && blLinesAfter.length === 1 && blLinesAfter[0].balance.equals(5), { refreshOutcome, lines: blLinesAfter.map((l) => `${l.chain}=${l.balance}`) });

    // ---- I2: a wallet whose chain has left OpenXSwitch's list, and a deposit on a chain the list has.
    const gn = scenario(TRON_LIST);
    const gnUser = await customer('gn23_e2e');
    await walletOn(gnUser, 'gone-chain');
    const gnTx = incoming(gnUser.walletId, 'tron');
    const gnRes = await gn.deliver(gnTx);
    const gnParked = await parkedOf(gnTx);
    check('I2: a wallet whose chain left the list and a deposit on a listed chain ("tron") are different: parked CHAIN_MISMATCH and answered 200, not retried for 12 hours as unknown',
      gnRes.status === 200 && gnRes.message === 'Event flagged for review' && gnParked.length === 1 && gnParked[0].reason === 'CHAIN_MISMATCH' && (await rowsOf(gnTx)).length === 0,
      { gnRes, parked: gnParked.map((p) => p.reason) });

    // ---- F2, the reviewer's flag-race probe: a mismatch delivery pauses right after reading the deposit (pending), and a
    // delivery on the right chain settles it meanwhile.
    const fr = scenario(TRON_LIST);
    const frUser = await customer('fr23_e2e');
    await walletOn(frUser, 'tron', 'TRC20');
    const frTx = incoming(frUser.walletId, 'tron', { status: 'pending', amount: { formatted: '9', raw: '9000000' } });
    fr.lines = [balanceLine(frUser.walletId, 'tron', '9', '2026-07-02T10:00:00.000Z')];
    const frPending = await fr.deliver(frTx, prisma, 'wallets:deposit.pending');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reached;
    const atGate = new Promise((resolve) => { reached = resolve; });
    let pausedOnce = false;
    // Pauses the first crypto transaction read, wherever it runs: on the client or inside a transaction.
    const pausing = (db) => new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === 'cryptoTransaction') {
          return new Proxy(value, {
            get(model, name) {
              const fn = Reflect.get(model, name);
              if (name !== 'findFirst') return typeof fn === 'function' ? fn.bind(model) : fn;
              return async (...args) => {
                const found = await fn.apply(model, args);
                if (!pausedOnce) { pausedOnce = true; reached(); await gate; }
                return found;
              };
            },
          });
        }
        if (prop === '$transaction') return (run, ...rest) => value.call(target, (inner) => run(pausing(inner)), ...rest);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const frWrong = fr.deliver({ ...frTx, status: 'success', blockchain: 'bitcoin' }, pausing(prisma));
    await atGate;
    const frRight = fr.deliver({ ...frTx, status: 'success', blockchain: 'tron' });
    // Without the deposit lock the right delivery settles at once; with it, it waits for the paused one.
    const settledWhilePaused = await Promise.race([frRight.then(() => true), sleep(500).then(() => false)]);
    release();
    const [frWrongRes, frRightRes] = await Promise.all([frWrong, frRight]);
    const frRow = (await rowsOf(frTx))[0];
    const frParked = await parkedOf(frTx);
    const frHistory = await api('GET', '/crypto/transactions?limit=100', { token: frUser.token });
    check('F2: a mismatch delivery that read the deposit while pending cannot flag it after another delivery settled it (that delivery waits on the deposit lock): the deposit ends success, not flagged, in the customer\'s history, with its balance, and no open suspense row',
      !settledWhilePaused && frPending.status === 200 && frWrongRes.status === 200 && frRightRes.status === 200 && frRow?.status === 'success' && !frRow.needsReview && frRow.reviewReason === null
        && frHistory.body?.data?.total === 1 && frParked.every((p) => p.status === 'RESOLVED') && (await linesOf(frUser))[0]?.balance.equals(9),
      { settledWhilePaused, frWrongRes, frRightRes, row: frRow && { status: frRow.status, needsReview: frRow.needsReview, reason: frRow.reviewReason }, parked: frParked.map((p) => `${p.reason}/${p.status}`), history: frHistory.body?.data?.total });
    const sw = scenario(TRON_LIST);
    const swUser = await customer('sw23_e2e');
    const swWallet = await walletOn(swUser, 'tron', 'TRC20');
    const swOut = { ...incoming(swUser.walletId, 'bitcoin'), txType: 'outgoing' };
    const swRow = await prisma.cryptoTransaction.create({ data: { reference: `B23-SW-${tag()}`, providerTransactionId: swOut.id, tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'Tether_tron', blockchain: 'tron', protocol: 'TRC20', amount: '3', totalAmount: '3', type: 'WITHDRAW', status: 'success', confirmed: true, userId: swUser.userId, cryptoWalletId: swWallet.id } });
    const swRes = await sw.deliver({ ...swOut, idempotencyKey: swRow.id }, prisma, 'wallets:withdraw.success');
    const swAfter = await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: swRow.id } });
    check('F2: a settled withdrawal is never flagged by a later delivery on another chain; it is logged for a person instead',
      swRes.status === 200 && swAfter.status === 'success' && !swAfter.needsReview && sw.logs.some((m) => m.includes(swOut.id) && m.includes('already settled')),
      { swRes, needsReview: swAfter.needsReview, reason: swAfter.reviewReason });

    // ---- F3: the transaction we hold for a deposit is on another wallet, or in another token.
    const rc = scenario(EVM_LIST);
    const rcUser = await customer('rx23_e2e');
    const rcEth = await walletOn(rcUser, 'probe-eth');
    const rcBsc = await walletOn(rcUser, 'probe-bsc');
    const rcTx = incoming(rcUser.walletId, 'probe-eth', { status: 'pending', amount: { formatted: '40', raw: '40000000' } });
    rc.lines = [balanceLine(rcUser.walletId, 'probe-bsc', '40', '2026-07-02T10:00:00.000Z')];
    const rcPending = await rc.deliver(rcTx, prisma, 'wallets:deposit.pending');
    const rcOther = await rc.deliver({ ...rcTx, status: 'success', blockchain: 'probe-bsc' });
    const rcAgain = await rc.deliver({ ...rcTx, status: 'success', blockchain: 'probe-bsc' });
    const rcRows = await rowsOf(rcTx);
    const rcParked = await parkedOf(rcTx);
    check('F3: a successful deposit that matches the bsc wallet while we hold it (pending) on the eth wallet is answered 200 (not 400, which lost it after 12 hours): parked once (RECORD_CONFLICT, the customer, 40 USDT), the eth row flagged record-conflict and left pending, nothing applied',
      rcPending.status === 200 && rcOther.status === 200 && rcOther.message === 'Event flagged for review' && rcAgain.status === 200
        && rcRows.length === 1 && rcRows[0].cryptoWalletId === rcEth.id && rcRows[0].status === 'pending' && rcRows[0].needsReview && rcRows[0].reviewReason === 'record-conflict'
        && rcParked.length === 1 && rcParked[0].reason === 'RECORD_CONFLICT' && rcParked[0].status === 'NEEDS_REVIEW' && rcParked[0].userId === rcUser.userId && rcParked[0].amount.equals(40)
        && (await prisma.cryptoWalletAsset.count({ where: { cryptoWalletId: { in: [rcEth.id, rcBsc.id] } } })) === 0 && rc.notes.length === 0,
      { rcOther, rcAgain, rows: rcRows.map((r) => ({ wallet: r.cryptoWalletId === rcEth.id ? 'eth' : 'bsc', status: r.status, reason: r.reviewReason })), parked: rcParked.map((p) => `${p.reason}/${p.status}`) });
    const tk = scenario(TRON_LIST);
    const tkUser = await customer('tk23_e2e');
    await walletOn(tkUser, 'tron', 'TRC20');
    const tkTx = incoming(tkUser.walletId, 'tron', { status: 'pending' });
    const tkPending = await tk.deliver(tkTx, prisma, 'wallets:deposit.pending');
    const tkOther = await tk.deliver({ ...tkTx, status: 'success', tokenSymbol: 'USDC', tokenName: 'USD Coin' });
    const tkRows = await rowsOf(tkTx);
    const tkParked = await parkedOf(tkTx);
    check('F3: a successful deposit reported in another token (USDC) than the row we hold (USDT, pending) is answered 200, parked RECORD_CONFLICT in USDC, the row flagged record-conflict; nothing applied',
      tkPending.status === 200 && tkOther.status === 200 && tkRows.length === 1 && tkRows[0].tokenSymbol === 'USDT' && tkRows[0].status === 'pending' && tkRows[0].reviewReason === 'record-conflict'
        && tkParked.length === 1 && tkParked[0].reason === 'RECORD_CONFLICT' && tkParked[0].currency === 'USDC' && (await linesOf(tkUser)).length === 0,
      { tkOther, rows: tkRows.map((r) => `${r.tokenSymbol}/${r.status}/${r.reviewReason}`), parked: tkParked.map((p) => `${p.reason}/${p.currency}`) });
    const rs = scenario(EVM_LIST);
    const rsUser = await customer('rs23_e2e');
    const rsEth = await walletOn(rsUser, 'probe-eth');
    await walletOn(rsUser, 'probe-bsc');
    const rsTx = incoming(rsUser.walletId, 'probe-eth');
    rs.lines = [balanceLine(rsUser.walletId, 'probe-eth', '77', '2026-07-02T10:00:00.000Z')];
    const rsSettled = await rs.deliver(rsTx);
    const rsOther = await rs.deliver({ ...rsTx, blockchain: 'probe-bsc' });
    const rsRows = await rowsOf(rsTx);
    const rsHistory = await api('GET', '/crypto/transactions?limit=100', { token: rsUser.token });
    const rsParked = await parkedOf(rsTx);
    check('F3 / B2.4 F-D: when the row we hold is already settled, a conflicting delivery is answered 200 and logged for a person: the row is not flagged (it stays in the customer\'s history), and the conflict is on record only as one review-only SETTLED_CONFLICT row (never a creditable reason)',
      rsSettled.message === 'Webhook processed successfully' && rsOther.status === 200 && rsRows.length === 1 && rsRows[0].cryptoWalletId === rsEth.id && rsRows[0].status === 'success' && !rsRows[0].needsReview
        && rsParked.length === 1 && rsParked[0].reason === 'SETTLED_CONFLICT' && rsParked[0].status === 'NEEDS_REVIEW' && rsParked[0].amount.equals(77)
        && rsHistory.body?.data?.total === 1 && rs.logs.some((m) => m.includes(rsTx.id) && m.includes('another wallet or token')),
      { rsSettled, rsOther, rows: rsRows.map((r) => `${r.status}/${r.needsReview}`), parked: rsParked.map((p) => `${p.reason}/${p.status}`), history: rsHistory.body?.data?.total });

    // ---- I1: a deposit already settled, delivered again on a chain text the list does not know.
    const st = scenario(TRON_LIST);
    const stUser = await customer('st23_e2e');
    await walletOn(stUser, 'tron', 'TRC20');
    const stTx = incoming(stUser.walletId, 'tron');
    st.lines = [balanceLine(stUser.walletId, 'tron', '77', '2026-07-02T10:00:00.000Z')];
    const stFirst = await st.deliver(stTx);
    const stLate = await st.deliver({ ...stTx, blockchain: 'Tron Mainnet (TRC20)' });
    check('I1: a settled deposit redelivered on a chain text the list does not know is answered 200 (already processed), not 502 and 12 hours of retries; nothing is parked',
      stFirst.message === 'Webhook processed successfully' && stLate.status === 200 && stLate.message === 'Webhook already processed' && (await parkedOf(stTx)).length === 0 && (await rowsOf(stTx))[0]?.status === 'success',
      { stFirst, stLate });

    // ---- I6: a person resolved the suspense row; a later delivery on the right chain must not settle it as well.
    const pr = scenario(TRON_LIST);
    const prUser = await customer('pr23_e2e');
    await walletOn(prUser, 'tron', 'TRC20');
    const prTx = incoming(prUser.walletId, 'bitcoin');
    pr.lines = [balanceLine(prUser.walletId, 'tron', '77', '2026-07-02T10:00:00.000Z')];
    const prParkRes = await pr.deliver(prTx);
    await prisma.unmatchedDeposit.updateMany({ where: { providerTransactionId: prTx.id, status: 'NEEDS_REVIEW' }, data: { status: 'RESOLVED', resolvedBy: 'ops-e2e', resolvedAt: new Date(), resolutionNote: 'credited by hand' } });
    const prRight = await pr.deliver({ ...prTx, blockchain: 'tron' });
    const prParked = await parkedOf(prTx);
    check('I6: once a person has resolved a parked deposit, a later delivery on the right chain is not settled automatically (no crypto transaction, no balance, no notification), and the person\'s resolution stands',
      prParkRes.status === 200 && prRight.status === 200 && prRight.message === 'Event flagged for review' && (await rowsOf(prTx)).length === 0 && (await linesOf(prUser)).length === 0 && pr.notes.length === 0
        && prParked.length === 1 && prParked[0].status === 'RESOLVED' && prParked[0].resolvedBy === 'ops-e2e',
      { prParkRes, prRight, parked: prParked.map((p) => `${p.status}/${p.resolvedBy}`) });

    // ---- F4: the withdrawable assets list names each chain for display, next to the slug it already returned.
    const fn = await signUpAndIn('fn23_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const fnWalletRes = await api('GET', '/crypto/wallets?chain=bsc', { token: fn.token });
    const fnWallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: fn.userId } });
    await prisma.cryptoWalletAsset.create({ data: { userId: fn.userId, cryptoWalletId: fnWallet.id, ticker: 'USDT-bsc', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'bsc', decimals: 6, balance: '12.5', balanceAsOf: new Date() } });
    const fnAssets = await api('GET', '/crypto/withdraw/assets', { token: fn.token });
    const fnUsdt = fnAssets.body?.data?.find((t) => t.symbol === 'USDT');
    check('F4: withdrawable assets keep each chain\'s "name" (the slug, "bsc") and "balance", and add "chainName" ("BNB Smart Chain") for display and "available" to send',
      fnWalletRes.status === 201 && fnAssets.status === 201 && fnUsdt?.blockchains?.length === 1 && fnUsdt.blockchains[0].name === 'bsc' && fnUsdt.blockchains[0].balance === '12.5' && fnUsdt.blockchains[0].chainName === 'BNB Smart Chain'
        && Object.keys(fnUsdt.blockchains[0]).sort().join(',') === 'available,balance,chainName,name' && fnUsdt.blockchains[0].available === '12.5',
      { status: fnAssets.status, usdt: fnUsdt });
  });

  await section('B2.4: stored chains are slugs (F-A), one chain list per delivery (F-B), the settlement wins its parked row (F-C), settled conflicts on record (F-D), conflicts never auto-resolved (F-E)', async () => {
    await resetLimits();
    const { buildChainIndex, compareChains, refreshDepositBalance, TRON_LIST, EVM_LIST, scenario, customer, walletOn, incoming, balanceLine, rowsOf, parkedOf, linesOf } = oxsDepositHarness();
    const { walletForChain } = dist('modules/crypto/lib/wallet-chain');
    const { parseApiTransaction } = dist('modules/crypto/wallets/openxswitch/openxswitch-transaction');
    const attempt = async (run) => { try { return await run(); } catch (error) { return { threw: error?.message ?? String(error) }; } };

    // ---- F-A, the reviewer's probe P1: a listed slug with capitals ("BSC") whose lower-case form is ANOTHER chain's
    // display name ("bsc"). Wallets store lower(slug), so the stored "bsc" is the BSC wallet.
    const FA_LIST = [{ symbol: 'USDT', blockchains: [{ slug: 'BSC', name: 'BNB Smart Chain' }, { slug: 'bep20', name: 'bsc' }, { slug: 'eth', name: 'Ethereum' }] }];
    const faIndex = buildChainIndex(FA_LIST);
    const faPure = {
      storedVsExactSlug: compareChains(faIndex, 'bsc', 'BSC'),
      storedVsOwnName: compareChains(faIndex, 'bsc', 'BNB Smart Chain'),
      reportedLowerCase: compareChains(faIndex, 'bsc', 'bsc'),
      ethWithBscSibling: walletForChain(faIndex, [{ id: 'w-bsc', chain: 'bsc' }, { id: 'w-eth', chain: 'eth' }], 'eth'),
      bep20ByName: walletForChain(faIndex, [{ id: 'w-bsc', chain: 'bsc' }, { id: 'w-bep20', chain: 'bep20' }], 'bep20'),
    };
    check('F-A: a stored chain is read as a slug: the stored "bsc" is the listed slug "BSC" (same) even though chain bep20 is NAMED "bsc"; a REPORTED "bsc" keeps the full rules (ambiguous); an eth deposit beside a bsc sibling matches the eth wallet',
      faPure.storedVsExactSlug === 'same' && faPure.storedVsOwnName === 'same' && faPure.reportedLowerCase === 'ambiguous'
        && faPure.ethWithBscSibling.kind === 'matched' && faPure.ethWithBscSibling.wallet?.id === 'w-eth' && faPure.bep20ByName.kind === 'matched' && faPure.bep20ByName.wallet?.id === 'w-bep20',
      { ...faPure, ethWithBscSibling: faPure.ethWithBscSibling.kind, bep20ByName: faPure.bep20ByName.kind });

    const fa = scenario(FA_LIST);
    const faUser = await customer('fa24_e2e');
    const faBsc = await walletOn(faUser, 'bsc');
    const faEth = await walletOn(faUser, 'eth');
    fa.lines = [balanceLine(faUser.walletId, 'BSC', '77', '2026-07-02T10:00:00.000Z'), balanceLine(faUser.walletId, 'eth', '5', '2026-07-02T10:00:00.000Z')];
    const faBscTx = incoming(faUser.walletId, 'BSC');
    const faBscRes = await fa.deliver(faBscTx);
    const faBscRows = await rowsOf(faBscTx);
    const faBscParked = await parkedOf(faBscTx);
    check('F-A: a deposit on the capitalised slug "BSC" (another chain is named "bsc") settles on the bsc wallet: success, its balance line 77, one notification, nothing parked',
      faBscRes.message === 'Webhook processed successfully' && faBscRows.length === 1 && faBscRows[0].cryptoWalletId === faBsc.id && faBscRows[0].status === 'success' && faBscRows[0].blockchain === 'bsc'
        && faBscParked.length === 0 && (await linesOf(faUser)).some((l) => l.chain === 'bsc' && l.balance.equals(77)) && fa.notes.length === 1,
      { faBscRes, rows: faBscRows.map((r) => `${r.blockchain}/${r.status}`), parked: faBscParked.map((p) => p.reason) });
    const faEthTx = incoming(faUser.walletId, 'eth', { amount: { formatted: '5', raw: '5000000' } });
    const faEthRes = await fa.deliver(faEthTx);
    const faEthRows = await rowsOf(faEthTx);
    const faEthParked = await parkedOf(faEthTx);
    check('F-A: the sibling eth wallet sharing the OpenXSwitch wallet id is unaffected: a deposit on "eth" settles on it, nothing parked',
      faEthRes.message === 'Webhook processed successfully' && faEthRows.length === 1 && faEthRows[0].cryptoWalletId === faEth.id && faEthRows[0].status === 'success' && faEthParked.length === 0
        && (await linesOf(faUser)).some((l) => l.chain === 'eth' && l.balance.equals(5)),
      { faEthRes, rows: faEthRows.map((r) => `${r.blockchain}/${r.status}`), parked: faEthParked.map((p) => p.reason) });
    const faAsked = [];
    const faRefresh = faBscRows[0]
      ? await attempt(() => refreshDepositBalance({ prisma, providers: { require: () => new OpenXSwitchProvider({ getWalletTokenBalances: async (args) => { faAsked.push(args.blockchain); return fa.lines; } }, fa.chains) } }, faBscRows[0].id))
      : 'no deposit recorded';
    check('F-A: the balance refresh job asks OpenXSwitch for the bsc wallet with the listed slug "BSC" (as its list spells it), not the stored "bsc"',
      faAsked.length === 1 && faAsked[0] === 'BSC' && (faRefresh === 'saved' || faRefresh === 'newer-kept'), { faAsked, faRefresh });
    // A real slug clash still parks: "BSC" and "bsc" listed as two chains would be one wallet.
    const CLASH_LIST = [{ symbol: 'USDT', blockchains: [{ slug: 'BSC', name: 'BNB Smart Chain' }, { slug: 'bsc', name: 'BNB Smart Chain Legacy' }, { slug: 'eth', name: 'Ethereum' }] }];
    const cl = scenario(CLASH_LIST);
    const clUser = await customer('cl24_e2e');
    await walletOn(clUser, 'bsc');
    await walletOn(clUser, 'eth');
    cl.lines = [balanceLine(clUser.walletId, 'eth', '5', '2026-07-02T10:00:00.000Z')];
    const clEthTx = incoming(clUser.walletId, 'eth');
    const clBscTx = incoming(clUser.walletId, 'BSC');
    const clEthRes = await cl.deliver(clEthTx);
    const clBscRes = await cl.deliver(clBscTx);
    const clParked = [...(await parkedOf(clEthTx)), ...(await parkedOf(clBscTx))];
    check('F-A (guard): a true slug clash ("BSC" and "bsc" both listed) still parks: deposits on "eth" (a sibling of the clashing bsc wallet) and on "BSC" are CHAIN_AMBIGUOUS, nothing recorded',
      clEthRes.status === 200 && clBscRes.status === 200 && clParked.length === 2 && clParked.every((p) => p.reason === 'CHAIN_AMBIGUOUS' && p.status === 'NEEDS_REVIEW')
        && (await rowsOf(clEthTx)).length === 0 && (await rowsOf(clBscTx)).length === 0 && (await linesOf(clUser)).length === 0,
      { clEthRes, clBscRes, parked: clParked.map((p) => p.reason) });

    // ---- F-B, the reviewer's probe P2: the list changes between two reads. List A has only bsc; list B adds chain bep20
    // named "BSC", which makes a "BSC" balance line ambiguous. One delivery must judge the match and the line under one list.
    const LIST_A = [{ symbol: 'USDT', blockchains: [{ slug: 'bsc', name: 'BNB Smart Chain' }] }];
    const LIST_B = [{ symbol: 'USDT', blockchains: [{ slug: 'bsc', name: 'BNB Smart Chain' }, { slug: 'bep20', name: 'BSC' }] }];
    const flipping = () => {
      const reads = { count: 0 };
      const read = () => buildChainIndex(reads.count++ === 0 ? LIST_A : LIST_B);
      return { reads, chains: { snapshot: async () => read(), compare: async (stored, reported) => compareChains(read(), stored, reported), resolve: async () => { throw new Error('e2e: resolve is not expected here'); }, requestRefresh() {} } };
    };
    const fb = scenario(LIST_A);
    const fbFlip = flipping();
    fb.chains = fbFlip.chains;
    const fbUser = await customer('fb24_e2e');
    await walletOn(fbUser, 'bsc');
    fb.lines = [balanceLine(fbUser.walletId, 'BSC', '99', '2026-07-02T10:00:00.000Z')];
    const fbTx = incoming(fbUser.walletId, 'BSC');
    const fbRes = await fb.deliver(fbTx);
    const fbLines = await linesOf(fbUser);
    check('F-B: one webhook delivery reads the chain list once (snapshot() exactly 1): matched under list A, its "BSC" balance line is judged under list A too (99 saved, no refresh queued)',
      fbFlip.reads.count === 1 && fbRes.message === 'Webhook processed successfully' && fbLines.length === 1 && fbLines[0].balance.equals(99) && fb.refreshes.length === 0,
      { reads: fbFlip.reads.count, fbRes, lines: fbLines.map((l) => `${l.chain}=${l.balance}`), refreshes: fb.refreshes.length });
    // The reconciler: one list read per item (compare and the balance line on one snapshot).
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    const rbUser = await customer('rb24_e2e');
    const rbWallet = await walletOn(rbUser, 'bsc');
    const rbRow = await prisma.cryptoTransaction.create({ data: { reference: `B24-RB-${randomUUID().slice(0, 8)}`, tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'USDT_bsc', blockchain: 'bsc', protocol: 'EVM', amount: '4', totalAmount: '4', type: 'WITHDRAW', status: 'pending', userId: rbUser.userId, cryptoWalletId: rbWallet.id } });
    const rbTx = parseApiTransaction({ ...incoming(rbUser.walletId, 'BSC'), txType: 'outgoing', idempotencyKey: rbRow.id, refId: rbRow.reference, amount: { formatted: '4', raw: '4000000' } });
    oxs.balances.push(balanceLine(rbUser.walletId, 'BSC', '6', '2026-07-02T10:00:00.000Z'));
    const rbFlip = flipping();
    const rbRowFull = await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: rbRow.id }, include: { cryptoWallet: true } });
    const rbVerdict = await attempt(() => reconciler.applyCryptoOutcome(new OpenXSwitchProvider(app.get(OpenXSwitchClient, { strict: false }), rbFlip.chains), rbRowFull, rbTx));
    const rbAfter = await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: rbRow.id } });
    const rbLine = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: rbWallet.id } });
    check('F-B: one reconciler item reads the chain list once: the chain comparison and the balance line share one snapshot, so the withdrawal completes with balance 6',
      rbFlip.reads.count === 1 && rbVerdict?.kind === 'closed' && rbVerdict.action === 'completed' && rbAfter.status === 'success' && rbLine?.balance.equals(6),
      { reads: rbFlip.reads.count, rbVerdict, status: rbAfter.status, line: rbLine && String(rbLine.balance) });
    for (let i = oxs.balances.length - 1; i >= 0; i--) if (oxs.balances[i].walletId === rbUser.walletId) oxs.balances.splice(i, 1);

    // ---- F-C: a resolver that skips the deposit lock flips the parked row to RESOLVED between the settlement's read of
    // the row and its resolving update. The settlement must not credit beside that decision.
    const fc = scenario(TRON_LIST);
    const fcUser = await customer('fc24_e2e');
    await walletOn(fcUser, 'tron', 'TRC20');
    fc.lines = [balanceLine(fcUser.walletId, 'tron', '31', '2026-07-02T10:00:00.000Z')];
    const fcTx = incoming(fcUser.walletId, 'bitcoin', { amount: { formatted: '31', raw: '31000000' } });
    const fcPark = await fc.deliver(fcTx);
    let fcPaused = false;
    let fcFlipped = null;
    // Runs the rogue resolver right after the first unmatched-deposit read inside a transaction, then lets it go on.
    const rogue = (db, inTx = false) => new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === 'unmatchedDeposit' && inTx) {
          return new Proxy(value, {
            get(model, name) {
              const fn = Reflect.get(model, name);
              if (name !== 'findUnique') return typeof fn === 'function' ? fn.bind(model) : fn;
              return async (...args) => {
                const found = await fn.apply(model, args);
                if (!fcPaused) {
                  fcPaused = true;
                  fcFlipped = await prisma.unmatchedDeposit.updateMany({ where: { providerTransactionId: fcTx.id, status: 'NEEDS_REVIEW' }, data: { status: 'RESOLVED', resolvedBy: 'ops-e2e-nolock', resolvedAt: new Date(), resolutionNote: 'credited by hand' } });
                }
                return found;
              };
            },
          });
        }
        if (prop === '$transaction') return (run, ...rest) => value.call(target, (inner) => run(rogue(inner, true)), ...rest);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const fcRace = await fc.deliver({ ...fcTx, blockchain: 'tron' }, rogue(prisma));
    const fcLater = await fc.deliver({ ...fcTx, blockchain: 'tron' });
    const fcParked = await parkedOf(fcTx);
    check('F-C: when the parked row is flipped to RESOLVED between the settlement\'s read and its update, the settlement rolls back: answered 502, no crypto transaction, no balance, no notification; the next delivery is held for review and the person\'s decision stands',
      fcPark.status === 200 && fcPaused && fcFlipped?.count === 1 && fcRace.status === 502 && fcLater.status === 200 && fcLater.message === 'Event flagged for review'
        && (await rowsOf(fcTx)).length === 0 && (await linesOf(fcUser)).length === 0 && fc.notes.length === 0
        && fcParked.length === 1 && fcParked[0].status === 'RESOLVED' && fcParked[0].resolvedBy === 'ops-e2e-nolock',
      { fcPark, fcPaused, flipped: fcFlipped?.count, fcRace, fcLater, rows: (await rowsOf(fcTx)).map((r) => r.status), parked: fcParked.map((p) => `${p.status}/${p.resolvedBy}`) });

    // ---- F-D: a settled deposit that a verified answer now places on another chain.
    const fd = scenario(TRON_LIST);
    const fdUser = await customer('fd24_e2e');
    await walletOn(fdUser, 'tron', 'TRC20');
    fd.lines = [balanceLine(fdUser.walletId, 'tron', '21', '2026-07-02T10:00:00.000Z')];
    const fdTx = incoming(fdUser.walletId, 'tron', { amount: { formatted: '21', raw: '21000000' } });
    const fdSettled = await fd.deliver(fdTx);
    const fdOther = await fd.deliver({ ...fdTx, blockchain: 'bitcoin' });
    const fdReplay = await fd.deliver({ ...fdTx, blockchain: 'bitcoin' });
    const fdRight = await fd.deliver(fdTx);
    const fdRows = await rowsOf(fdTx);
    const fdParked = await parkedOf(fdTx);
    const fdHistory = await api('GET', '/crypto/transactions?limit=100', { token: fdUser.token });
    check('F-D: a settled deposit redelivered on another listed chain leaves a durable review-only record (one SETTLED_CONFLICT row, NEEDS_REVIEW, 21 USDT, the customer), replays add none, a matching delivery does not resolve it; the deposit stays success, unflagged, in the history',
      fdSettled.message === 'Webhook processed successfully' && fdOther.status === 200 && fdReplay.status === 200 && fdRight.status === 200
        && fdRows.length === 1 && fdRows[0].status === 'success' && !fdRows[0].needsReview && fdHistory.body?.data?.total === 1
        && fdParked.length === 1 && fdParked[0].reason === 'SETTLED_CONFLICT' && fdParked[0].status === 'NEEDS_REVIEW' && fdParked[0].amount.equals(21) && fdParked[0].userId === fdUser.userId && fd.notes.length === 1,
      { fdOther, fdReplay, fdRight, rows: fdRows.map((r) => `${r.status}/${r.needsReview}`), parked: fdParked.map((p) => `${p.reason}/${p.status}`), history: fdHistory.body?.data?.total });
    // A row parked before the deposit settled (resolved by that settlement) is reopened as SETTLED_CONFLICT, history kept.
    const fo = scenario(TRON_LIST);
    const foUser = await customer('fo24_e2e');
    await walletOn(foUser, 'tron', 'TRC20');
    fo.lines = [balanceLine(foUser.walletId, 'tron', '13', '2026-07-02T10:00:00.000Z')];
    const foTx = incoming(foUser.walletId, 'Tron Mainnet (TRC20)', { amount: { formatted: '13', raw: '13000000' } });
    const foUnknown = await fo.deliver(foTx);
    const foSettled = await fo.deliver({ ...foTx, blockchain: 'tron' });
    const foBetween = (await parkedOf(foTx))[0];
    const foOther = await fo.deliver({ ...foTx, blockchain: 'bitcoin' });
    const foParked = await parkedOf(foTx);
    check('F-D: a deposit parked CHAIN_UNRESOLVED, then settled (row resolved by system), then placed on another chain: the one suspense row is reopened as SETTLED_CONFLICT (NEEDS_REVIEW) and its note keeps the earlier resolution',
      foUnknown.status === 502 && foSettled.message === 'Webhook processed successfully' && foBetween?.status === 'RESOLVED' && foOther.status === 200
        && foParked.length === 1 && foParked[0].reason === 'SETTLED_CONFLICT' && foParked[0].status === 'NEEDS_REVIEW' && foParked[0].resolvedBy === null
        && /CHAIN_UNRESOLVED, RESOLVED by system/.test(foParked[0].resolutionNote ?? '') && (await rowsOf(foTx))[0]?.status === 'success',
      { foUnknown: foUnknown.status, foSettled, between: foBetween && `${foBetween.reason}/${foBetween.status}`, parked: foParked.map((p) => `${p.reason}/${p.status}/${p.resolutionNote}`) });

    // ---- F-E: an open RECORD_CONFLICT row is never resolved by a delivery, and holds the deposit for a person.
    const fe = scenario(EVM_LIST);
    const feUser = await customer('fe24_e2e');
    const feEth = await walletOn(feUser, 'probe-eth');
    await walletOn(feUser, 'probe-bsc');
    fe.lines = [balanceLine(feUser.walletId, 'probe-eth', '40', '2026-07-02T10:00:00.000Z')];
    const feTx = incoming(feUser.walletId, 'probe-eth', { status: 'pending', amount: { formatted: '40', raw: '40000000' } });
    await fe.deliver(feTx, prisma, 'wallets:deposit.pending');
    const feConflict = await fe.deliver({ ...feTx, status: 'success', blockchain: 'probe-bsc' });
    const feBack = await fe.deliver({ ...feTx, status: 'success', blockchain: 'probe-eth' });
    const feRows = await rowsOf(feTx);
    const feParked = await parkedOf(feTx);
    check('F-E: after a RECORD_CONFLICT, a delivery that matches the wallet we hold the deposit on does not settle it or resolve the row: held for review (200), the eth row stays pending and flagged, the row stays NEEDS_REVIEW, no balance, no notification',
      feConflict.status === 200 && feBack.status === 200 && feBack.message === 'Event flagged for review'
        && feRows.length === 1 && feRows[0].cryptoWalletId === feEth.id && feRows[0].status === 'pending' && feRows[0].reviewReason === 'record-conflict'
        && feParked.length === 1 && feParked[0].reason === 'RECORD_CONFLICT' && feParked[0].status === 'NEEDS_REVIEW' && (await linesOf(feUser)).length === 0 && fe.notes.length === 0,
      { feConflict, feBack, rows: feRows.map((r) => `${r.status}/${r.reviewReason}`), parked: feParked.map((p) => `${p.reason}/${p.status}/${p.resolvedBy}`) });
  });

  await section('B2.5: a stored chain is a listed slug or unknown (N-2), a record conflict is never settled by a delivery (N-1), stored chains named for display (N-3)', async () => {
    await resetLimits();
    const { buildChainIndex, compareChains, chainsOf, scenario, customer, walletOn, incoming, balanceLine, rowsOf, parkedOf, linesOf } = oxsDepositHarness();
    const { walletForChain } = dist('modules/crypto/lib/wallet-chain');
    const { lookupStoredChain } = dist('modules/crypto/wallets/chain-index');
    const at = '2026-07-02T10:00:00.000Z';
    const historyTotal = async (user) => (await api('GET', '/crypto/transactions?limit=100', { token: user.token })).body?.data?.total;

    // ---- N-2, the reviewer's scenario: a bsc-only customer; chain "bsc" has left the list and chain "bep20" is NAMED "bsc".
    // Read as a display name, the stored "bsc" would be bep20, and bep20's deposits would settle on the bsc wallet.
    const N2_LIST = [{ symbol: 'USDT', blockchains: [{ slug: 'bep20', name: 'bsc' }, { slug: 'eth', name: 'Ethereum' }] }];
    const n2Index = buildChainIndex(N2_LIST);
    const n2Pure = {
      stored: lookupStoredChain(n2Index, 'bsc').kind,
      bySlug: compareChains(n2Index, 'bsc', 'bep20'),
      byName: compareChains(n2Index, 'bsc', 'bsc'),
      match: walletForChain(n2Index, [{ id: 'w-bsc', chain: 'bsc' }], 'bep20').kind,
    };
    const n2 = scenario(N2_LIST);
    const n2User = await customer('n2a25_e2e');
    await walletOn(n2User, 'bsc');
    n2.lines = [balanceLine(n2User.walletId, 'bep20', '77', at), balanceLine(n2User.walletId, 'bsc', '77', at)];
    const n2Tx = incoming(n2User.walletId, 'bep20');
    const n2Res = await n2.deliver(n2Tx);
    const n2Replay = await n2.deliver(n2Tx);
    const n2NameTx = incoming(n2User.walletId, 'bsc');
    const n2NameRes = await n2.deliver(n2NameTx);
    const n2Rows = [...(await rowsOf(n2Tx)), ...(await rowsOf(n2NameTx))];
    const n2Parked = [...(await parkedOf(n2Tx)), ...(await parkedOf(n2NameTx))];
    check('B2.5 N-2: with "bsc" delisted and chain bep20 NAMED "bsc", the stored "bsc" is unknown (never bep20): deposits on "bep20" and on "bsc" (bep20\'s name) are not settled on the bsc wallet but parked once each as CHAIN_MISMATCH (200), no crypto transaction, no balance, no notification',
      n2Pure.stored === 'unknown' && n2Pure.bySlug === 'different' && n2Pure.byName === 'different' && n2Pure.match === 'different'
        && n2Res.status === 200 && n2Res.message === 'Event flagged for review' && n2Replay.status === 200 && n2NameRes.status === 200
        && n2Rows.length === 0 && n2Parked.length === 2 && n2Parked.every((p) => p.reason === 'CHAIN_MISMATCH' && p.status === 'NEEDS_REVIEW' && p.userId === n2User.userId)
        && (await linesOf(n2User)).length === 0 && n2.notes.length === 0,
      { n2Pure, n2Res, n2Replay, n2NameRes, rows: n2Rows.map((r) => `${r.blockchain}/${r.status}`), parked: n2Parked.map((p) => `${p.reason}/${p.status}`) });
    // Control: nothing is named "bsc" and bep20 is not listed: the deposit is unknown, so it is retried (502) and parked.
    const n2c = scenario([{ symbol: 'USDT', blockchains: [{ slug: 'eth', name: 'Ethereum' }] }]);
    const n2cUser = await customer('n2c25_e2e');
    await walletOn(n2cUser, 'bsc');
    n2c.lines = [balanceLine(n2cUser.walletId, 'bep20', '77', at)];
    const n2cTx = incoming(n2cUser.walletId, 'bep20');
    const n2cRes = await n2c.deliver(n2cTx);
    const n2cAgain = await n2c.deliver(n2cTx);
    const n2cParked = await parkedOf(n2cTx);
    check('B2.5 N-2 (control): with no chain named "bsc" and bep20 not listed, a bep20 deposit to the bsc-only customer is retried (502 each time) and parked once as CHAIN_UNRESOLVED, never settled',
      n2cRes.status === 502 && n2cAgain.status === 502 && (await rowsOf(n2cTx)).length === 0 && n2cParked.length === 1 && n2cParked[0].reason === 'CHAIN_UNRESOLVED' && n2cParked[0].status === 'NEEDS_REVIEW'
        && (await linesOf(n2cUser)).length === 0 && n2c.notes.length === 0,
      { n2cRes, n2cAgain, parked: n2cParked.map((p) => `${p.reason}/${p.status}`) });

    // ---- N-1, the reviewer's probe P3: a record conflict met while the suspense row already holds a chain reason.
    // Wallets X (n1-alpha) and W (n1-beta) share one OpenXSwitch wallet id; the list changes between deliveries.
    const chain = (slug, name) => ({ slug, name });
    const listOf = (...blockchains) => [{ symbol: 'USDT', blockchains }];
    const n1 = scenario(listOf(chain('n1-alpha', 'Alpha'), chain('n1-beta', 'Beta')));
    const n1User = await customer('n1a25_e2e');
    const n1X = await walletOn(n1User, 'n1-alpha');
    await walletOn(n1User, 'n1-beta');
    n1.lines = [balanceLine(n1User.walletId, 'Gamma', '88', at)];
    const n1Tx = incoming(n1User.walletId, 'Alpha', { status: 'pending', amount: { formatted: '88', raw: '88000000' } });
    const n1State = async () => {
      const [row] = await rowsOf(n1Tx);
      const [parked] = await parkedOf(n1Tx);
      return { row: row && { onX: row.cryptoWalletId === n1X.id, status: row.status, reviewReason: row.reviewReason }, parked: parked && { reason: parked.reason, status: parked.status, resolvedBy: parked.resolvedBy } };
    };
    const n1Step1 = await n1.deliver(n1Tx, prisma, 'wallets:deposit.pending');
    const n1After1 = await n1State();
    n1.chains = chainsOf(listOf(chain('n1-alpha', 'Alpha'), chain('n1-beta', 'Beta'), chain('n1-gamma', 'Gamma'), chain('n1-delta', 'Gamma')));
    const n1Step2 = await n1.deliver({ ...n1Tx, status: 'success', blockchain: 'Gamma' });
    const n1After2 = await n1State();
    n1.chains = chainsOf(listOf(chain('n1-alpha', 'Alpha'), chain('n1-beta', 'Gamma')));
    const n1Step3 = await n1.deliver({ ...n1Tx, status: 'success', blockchain: 'Gamma' });
    const n1After3 = await n1State();
    check('B2.5 N-1(a): a record conflict replaces an open chain reason: pending on X, then success on an ambiguous "Gamma" (CHAIN_AMBIGUOUS), then "Gamma" names W: the suspense row becomes RECORD_CONFLICT (NEEDS_REVIEW) and the row on X is flagged record-conflict',
      n1Step1.status === 200 && n1After1.row?.onX && n1After1.row.status === 'pending'
        && n1Step2.status === 200 && n1After2.parked?.reason === 'CHAIN_AMBIGUOUS' && n1After2.row?.reviewReason === 'chain-mismatch'
        && n1Step3.status === 200 && n1Step3.message === 'Event flagged for review' && n1After3.parked?.reason === 'RECORD_CONFLICT' && n1After3.parked.status === 'NEEDS_REVIEW'
        && n1After3.row?.onX && n1After3.row.status === 'pending' && n1After3.row.reviewReason === 'record-conflict',
      { n1Step1, n1After1, n1Step2, n1After2, n1Step3, n1After3 });
    n1.chains = chainsOf(listOf(chain('n1-alpha', 'Gamma'), chain('n1-beta', 'Beta')));
    const n1Step4 = await n1.deliver({ ...n1Tx, status: 'success', blockchain: 'Gamma' });
    const n1Replay = await n1.deliver({ ...n1Tx, status: 'success', blockchain: 'Gamma' });
    const n1After4 = await n1State();
    const n1History = await historyTotal(n1User);
    check('B2.5 N-1: after the record conflict, "Gamma" naming X does NOT settle the deposit: held for review (200, twice), the row on X stays pending and flagged record-conflict, the row stays RECORD_CONFLICT/NEEDS_REVIEW; never credited (no balance, no notification), and never in the history',
      n1Step4.status === 200 && n1Step4.message === 'Event flagged for review' && n1Replay.status === 200 && n1Replay.message === 'Event flagged for review'
        && n1After4.row?.onX && n1After4.row.status === 'pending' && n1After4.row.reviewReason === 'record-conflict'
        && n1After4.parked?.reason === 'RECORD_CONFLICT' && n1After4.parked.status === 'NEEDS_REVIEW' && n1After4.parked.resolvedBy === null
        && (await linesOf(n1User)).length === 0 && n1.notes.length === 0 && n1History === 0 && (await parkedOf(n1Tx)).length === 1,
      { n1Step4, n1Replay, n1After4, n1History, lines: (await linesOf(n1User)).map((l) => `${l.chain}=${l.balance}`) });

    // ---- N-1(b): the conflict is met while the deposit is pending, so there is no suspense row; then a success matches
    // the wallet the row is on. The record-conflict flag alone must hold it.
    const { EVM_LIST } = oxsDepositHarness();
    const nb = scenario(EVM_LIST);
    const nbUser = await customer('nb25_e2e');
    const nbEth = await walletOn(nbUser, 'probe-eth');
    await walletOn(nbUser, 'probe-bsc');
    nb.lines = [balanceLine(nbUser.walletId, 'probe-eth', '40', at)];
    const nbTx = incoming(nbUser.walletId, 'probe-eth', { status: 'pending', amount: { formatted: '40', raw: '40000000' } });
    const nbPending = await nb.deliver(nbTx, prisma, 'wallets:deposit.pending');
    const nbConflict = await nb.deliver({ ...nbTx, blockchain: 'probe-bsc' }, prisma, 'wallets:deposit.pending');
    const nbParkedBefore = await parkedOf(nbTx);
    const nbSuccess = await nb.deliver({ ...nbTx, status: 'success' });
    const nbReplay = await nb.deliver({ ...nbTx, status: 'success' });
    const nbRows = await rowsOf(nbTx);
    const nbParked = await parkedOf(nbTx);
    const nbHistory = await historyTotal(nbUser);
    check('B2.5 N-1(b): a deposit flagged record-conflict while pending (no suspense row) is held when a success matches its own wallet: 200 "flagged for review", the row stays pending and flagged, the success is parked once (RECORD_CONFLICT, 40 USDT, the customer); never credited, never in the history',
      nbPending.status === 200 && nbConflict.status === 200 && nbParkedBefore.length === 0
        && nbSuccess.status === 200 && nbSuccess.message === 'Event flagged for review' && nbReplay.status === 200 && nbReplay.message === 'Event flagged for review'
        && nbRows.length === 1 && nbRows[0].cryptoWalletId === nbEth.id && nbRows[0].status === 'pending' && nbRows[0].needsReview && nbRows[0].reviewReason === 'record-conflict'
        && nbParked.length === 1 && nbParked[0].reason === 'RECORD_CONFLICT' && nbParked[0].status === 'NEEDS_REVIEW' && nbParked[0].amount.equals(40) && nbParked[0].userId === nbUser.userId
        && (await linesOf(nbUser)).length === 0 && nb.notes.length === 0 && nbHistory === 0,
      { nbConflict, nbParkedBefore: nbParkedBefore.length, nbSuccess, nbReplay, rows: nbRows.map((r) => `${r.status}/${r.reviewReason}`), parked: nbParked.map((p) => `${p.reason}/${p.status}`), nbHistory });

    // ---- N-3: stored chains are named for display as stored slugs. In the F-A list shape ("BSC" named "BNB Smart Chain",
    // chain bep20 NAMED "bsc"), the stored "bsc" is "BNB Smart Chain", not shown as the bare slug.
    const FA_LIST = [{ symbol: 'USDT', blockchains: [{ slug: 'BSC', name: 'BNB Smart Chain' }, { slug: 'bep20', name: 'bsc' }, { slug: 'eth', name: 'Ethereum' }] }];
    const { CryptoService } = dist('modules/crypto/crypto.service');
    const cryptoService = app.get(CryptoService, { strict: false });
    const n3User = await customer('n3a25_e2e');
    const n3Wallet = await walletOn(n3User, 'bsc');
    await prisma.cryptoWalletAsset.create({ data: { userId: n3User.userId, cryptoWalletId: n3Wallet.id, ticker: 'USDT-bsc', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'bsc', decimals: 6, balance: '9.5', balanceAsOf: new Date(at) } });
    await prisma.cryptoTransaction.create({ data: { reference: `B25-N3-${randomUUID().slice(0, 8)}`, providerTransactionId: `oxs-b25-n3-${randomUUID()}`, tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'USDT_bsc', blockchain: 'bsc', protocol: 'EVM', amount: '9.5', totalAmount: '9.5', type: 'DEPOSIT', status: 'success', confirmed: true, userId: n3User.userId, cryptoWalletId: n3Wallet.id } });
    const n3 = await withPatched(cryptoService, 'chains', chainsOf(FA_LIST), async () => ({
      assets: await api('GET', '/crypto/withdraw/assets', { token: n3User.token }),
      history: await api('GET', '/crypto/transactions?limit=100', { token: n3User.token }),
    }));
    const n3Line = n3.assets.body?.data?.find((t) => t.symbol === 'USDT')?.blockchains?.[0];
    const n3Item = n3.history.body?.data?.items?.[0];
    check('B2.5 N-3: in the F-A list shape, the withdrawable assets list shows chainName "BNB Smart Chain" for the stored "bsc" (name stays "bsc"), and the history shows blockchainName "BNB Smart Chain"',
      n3.assets.status === 201 && n3Line?.name === 'bsc' && n3Line.chainName === 'BNB Smart Chain' && n3Line.balance === '9.5'
        && n3.history.status === 200 && n3Item?.blockchain === 'bsc' && n3Item.blockchainName === 'BNB Smart Chain',
      { assets: n3.assets.status, line: n3Line, history: n3.history.status, item: n3Item && { blockchain: n3Item.blockchain, name: n3Item.blockchainName } });
  });

  await section('Settings and integrations: push opt-in, country config refresh (B44), CoinMarketCap keyed (B21), exact trade limits and currencies (B68, B75, B31)', async () => {
    await resetLimits();
    // Push opt-in: registering a token turns push on until the customer chooses for themselves.
    const po = await signUpAndIn('po_e2e', 'ng_ngn');
    await prisma.userProfile.update({ where: { userId: po.userId }, data: { pushNotificationEnable: false, pushPreferenceSetAt: null } });
    const reg1 = await api('POST', '/profile/push-notification-token', { token: po.token, body: { token: `fcm-po-${randomUUID()}` } });
    const on = await prisma.userProfile.findUniqueOrThrow({ where: { userId: po.userId } });
    const off = await api('PUT', '/profile/notification', { token: po.token, body: { pushNotificationEnable: false } });
    const reg2 = await api('POST', '/profile/push-notification-token', { token: po.token, body: { token: `fcm-po-${randomUUID()}` } });
    const stillOff = await prisma.userProfile.findUniqueOrThrow({ where: { userId: po.userId } });
    check('push opt-in: registering a push token turns push on for a customer who never chose', reg1.status === 200 && on.pushNotificationEnable === true && on.pushPreferenceSetAt === null, { reg1: reg1.status, on: on.pushNotificationEnable });
    check('push opt-in: once the customer turns push off in settings, registering a token again leaves it off', off.status < 300 && reg2.status === 200 && stillOff.pushNotificationEnable === false && stillOff.pushPreferenceSetAt instanceof Date, { off: off.status, enabled: stillOff.pushNotificationEnable });

    // B44: the country config is re-read (on a timer); method names in any case are understood.
    const countries = app.get(CountryPaymentConfigService);
    await prisma.fiatCurrencyConfig.update({ where: { id: 'gh_ghs' }, data: { paymentMethods: ['BANK_TRANSFER'] } });
    await countries.refreshCache();
    const afterChange = { bank: countries.supportsMethod('GH', 'bank_transfer'), momo: countries.supportsMethod('GH', 'mobile_money') };
    await prisma.fiatCurrencyConfig.update({ where: { id: 'gh_ghs' }, data: { paymentMethods: ['bank_transfer', 'mobile_money'] } });
    await countries.refreshCache();
    check('B44: a config change is picked up on refresh, and "BANK_TRANSFER" counts as bank_transfer (it used to match nothing)', afterChange.bank === true && afterChange.momo === false && countries.supportsMethod('GH', 'mobile_money') === true, afterChange);
    check('B44: the refresh timer is running (unref\'d, so it never holds the process open)', countries.timer && typeof countries.timer.hasRef === 'function' && countries.timer.hasRef() === false);

    // B21: CoinMarketCap with a key uses the Pro endpoint and header; falls back to keyless when it fails.
    const axios = require('axios');
    const cmcCalls = [];
    const coin = (symbol, price) => ({ id: symbol === 'BTC' ? 1 : 825, name: symbol, symbol, cmc_rank: symbol === 'BTC' ? 1 : 3, circulating_supply: 1, total_supply: 2, max_supply: null, quote: [{ symbol: 'USD', price, volume_24h: 5, percent_change_1h: 0.1, percent_change_24h: 1.5, percent_change_7d: -2, market_cap: 9 }] });
    let cmcMode = 'ok';
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { coinmarketcapApiKey: 'cmc-key-e2e-0d0d' } });
    const tickers = await withPatched(axios, 'get', async (url, config) => {
      cmcCalls.push({ url, key: config?.headers?.['X-CMC_PRO_API_KEY'], timeout: config?.timeout, params: config?.params });
      if (cmcMode === 'pro-down' && url.includes('/v3/cryptocurrency/listings/latest') && !url.includes('public-api')) throw Object.assign(new Error('Request failed with status code 401'), { isAxiosError: true, response: { status: 401 } });
      // The Pro guide shows quote keyed by currency; the keyless endpoint an array. Both are read.
      if (!url.includes('public-api')) return { data: { data: [{ ...coin('BTC', 90000), quote: { USD: coin('BTC', 90000).quote[0] } }] } };
      return { data: { data: [coin('ETH', 3000)] } };
    }, async () => {
      const keyed = await api('GET', '/market/tickers?limit=7', {});
      cmcMode = 'pro-down';
      const fallback = await api('GET', '/market/tickers?limit=8', {});
      return { keyed, fallback };
    });
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { coinmarketcapApiKey: null } });
    const keyedItems = tickers.keyed.body?.data ?? [];
    const fallbackItems = tickers.fallback.body?.data ?? [];
    check('B21: with a key, the Pro listings endpoint is called with X-CMC_PRO_API_KEY and a timeout; its quote object is read (BTC 90000)', tickers.keyed.status === 200 && cmcCalls[0]?.url === 'https://pro-api.coinmarketcap.com/v3/cryptocurrency/listings/latest' && cmcCalls[0].key === 'cmc-key-e2e-0d0d' && cmcCalls[0].timeout > 0 && keyedItems[0]?.symbol === 'BTC' && keyedItems[0].price === 90000 && keyedItems[0].change24h === 1.5, { calls: cmcCalls.slice(0, 1).map((c) => ({ ...c, key: c.key ? 'set' : 'none' })), keyedItems });
    check('B21: when the Pro call fails the keyless endpoint answers (no key sent), and the key never reaches a log', tickers.fallback.status === 200 && fallbackItems[0]?.symbol === 'ETH' && cmcCalls.some((c) => c.url.includes('public-api') && c.key === undefined) && !capturedLogs.some((l) => l.includes('cmc-key-e2e-0d0d')), { fallbackItems, calls: cmcCalls.length });

    // B68: limits compare the exact amount; fiat buys take at most 2 decimals.
    const settings = app.get(PlatformSettingsService);
    const lim = await signUpAndIn('lim_e2e', 'ng_ngn', { verifiedAs: 'Tester E2E' });
    const buyAmount = (amount) => api('POST', '/crypto/buy', { token: lim.token, body: { idempotencyKey: randomUUID(), amount, token: 'USDT', network: 'tron', pin: PIN } });
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { cryptoBuyMax: 16_000 } });
    settings.cache = null;
    const overMax = await buyAmount(16000.4);
    const underMin = await buyAmount(2499.6);
    const threeDecimals = await buyAmount(16000.001);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { cryptoBuyMax: 5_000_000 } });
    settings.cache = null;
    check('B68: buys of 16,000.40 over a 16,000 maximum and 2,499.60 under a 2,500 minimum are refused (rounding let both through)', overMax.status === 400 && /between/.test(overMax.body.message) && underMin.status === 400 && /between/.test(underMin.body.message), { overMax: overMax.body, underMin: underMin.body });
    check('B68: a fiat buy amount with 3 decimals is refused (400), never rounded', threeDecimals.status === 400 && /2 decimal/.test(threeDecimals.body.message), threeDecimals.body);

    // B75: quotes and sells use the wallet currency, never the display preference; a quote in another currency is refused.
    await prisma.userProfile.update({ where: { userId: lim.userId }, data: { defaultCurrency: 'GHS' } });
    const quoteDefault = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=16000', { token: lim.token });
    const quoteOther = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=16000&currency=GHS', { token: lim.token });
    check('B75: a quote with no currency is priced in the wallet currency (NGN), not the display one (GHS), with exact strings added', quoteDefault.status === 200 && quoteDefault.body.data.fiatCurrency === 'NGN' && quoteDefault.body.data.fiatAmountExact === '16000' && typeof quoteDefault.body.data.fiatAmount === 'number', quoteDefault.body);
    check('B75: a quote asked in another currency than the wallet\'s is refused (400)', quoteOther.status === 400 && /wallet currency/.test(quoteOther.body.message), quoteOther.body);
    const limWallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: lim.userId, chain: 'tron' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: lim.userId, cryptoWalletId: limWallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '100', balanceAsOf: new Date() } });
    await addPayoutAccount(lim.userId);
    await prisma.userProfile.update({ where: { userId: lim.userId }, data: { identityVerified: true, ...kycNameColsOf('Tester E2E') } });
    await resetLimits();
    const sold = await api('POST', '/crypto/sell', { token: lim.token, body: { idempotencyKey: randomUUID(), amount: 15, token: 'USDT', network: 'tron', pin: PIN } });
    const soldTrade = await prisma.cryptoTradeTransaction.findFirst({ where: { userId: lim.userId, type: 'SELL_CRYPTO' } });
    check('B75: a sell is placed in the wallet currency (NGN) though the display currency is GHS', sold.status === 201 && soldTrade?.fiatCurrency === 'NGN', { sold: sold.body, fiatCurrency: soldTrade?.fiatCurrency });

    // B31: the trade summary never adds two currencies: legacy totals are the wallet currency's, byCurrency has each.
    const otherTrade = (status, fiatAmount, fiatCurrency) => prisma.cryptoTradeTransaction.create({ data: { reference: `e2e-ghs-${randomUUID()}`, provider: 'QUIDAX', type: 'BUY_CRYPTO', status, fiatAmount, fiatCurrency, cryptoAmount: '1', cryptoCurrency: 'USDT', cryptoNetwork: 'TRON', fee: '0', totalFeeUSD: '0', networkFee: '0', networkFeeUSD: '0', platformFee: '0', platformFeeUSD: '0', userId: lim.userId } });
    await otherTrade('COMPLETED', '777', 'GHS');
    // Money that never moved is not "sent": an unpaid (CANCELLED) and a FAILED buy stay out of the totals.
    await otherTrade('CANCELLED', '1000', 'NGN');
    await otherTrade('FAILED', '50', 'GHS');
    const summary = await api('GET', '/crypto/trade-transactions', { token: lim.token });
    const analytics = summary.body?.data?.analytics;
    const ngnBought = (await prisma.cryptoTradeTransaction.aggregate({ where: { userId: lim.userId, type: 'BUY_CRYPTO', fiatCurrency: 'NGN', status: { notIn: ['FAILED', 'CANCELLED'] } }, _sum: { fiatAmount: true } }))._sum.fiatAmount ?? new Prisma.Decimal(0);
    check('B31: the trade summary keeps NGN and GHS apart: totalSent is the NGN buys only, byCurrency carries each currency exactly; failed and cancelled trades are left out', summary.status === 200 && analytics.currency === 'NGN' && analytics.totalSent === ngnBought.toNumber() && analytics.byCurrency.GHS?.sent === '777' && analytics.byCurrency.NGN.received === soldTrade.fiatAmount.toString(), analytics);
    await prisma.userProfile.update({ where: { userId: lim.userId }, data: { defaultCurrency: 'NGN' } });
  });

  await section('B26: crypto sale through Quidax (D-011): gross-up, no ledger, name rule, chain rules (B95), signed sell webhooks, monotonic state, requery, failed sends, idempotency', async () => {
    const sale = dist('modules/crypto/lib/crypto-sale');
    const { buildChainIndex } = dist('modules/crypto/wallets/openxswitch/openxswitch-chains');
    const { QuidaxService: RealQuidax } = dist('services/quidax/quidax.service');
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    const chainsService = app.get(OpenXSwitchChains, { strict: false });
    const qdx = app.get(QuidaxService);
    const D = (v) => new Prisma.Decimal(v);
    // Exact reference arithmetic for the properties: Prisma.Decimal itself rounds to 20 significant digits.
    const X = Prisma.Decimal.clone({ precision: 100 });
    const finer = (value, places) => (places === 0 ? `${value.toFixed(0)}.1` : `${value.toFixed(places)}1`);

    // ---- Properties of the pure rules (seeded, so a failure reproduces) ----
    let seed = 0x2b26;
    const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const int = (n) => Math.floor(rnd() * n);
    const decimalOf = (places) => { const units = `${1 + int(1e9)}${int(1e6)}`; const raw = units.padStart(places + 1, '0'); return D(places ? `${raw.slice(0, -places)}.${raw.slice(-places)}` : raw); };
    let grossBad = []; let refusedBad = [];
    for (let i = 0; i < 4000; i++) {
      const decimals = int(19);
      const amount = decimalOf(int(decimals + 1));
      const fee = int(10) === 0 ? D(0) : decimalOf(int(decimals + 1));
      const g = sale.grossUpForNetworkFee({ amount, fee: fee.toFixed(), feeToken: int(2) ? 'usdt' : ' USDT ', token: 'USDT', decimals });
      const exactSum = new X(amount.toFixed()).plus(fee.toFixed());
      if (g.kind !== 'ok' || g.send.toFixed() !== exactSum.toFixed() || new X(g.send.toFixed()).minus(g.fee.toFixed()).toFixed() !== amount.toFixed() || g.send.decimalPlaces() > decimals || g.send.lessThan(amount) || !g.fee.equals(fee)) grossBad.push({ amount: amount.toFixed(), fee: fee.toFixed(), decimals, g });
      // Refusals: a fee finer than the token, in another token, unreadable, or an amount finer than the token.
      const fine = sale.grossUpForNetworkFee({ amount, fee: finer(fee, decimals), feeToken: 'USDT', token: 'USDT', decimals });
      const other = sale.grossUpForNetworkFee({ amount, fee: fee.toFixed(), feeToken: 'TRX', token: 'USDT', decimals });
      const junk = sale.grossUpForNetworkFee({ amount, fee: ['-1', '1e3', '0x10', 'NaN', '', ' '][int(6)], feeToken: 'USDT', token: 'USDT', decimals });
      const finerAmount = sale.grossUpForNetworkFee({ amount: D(finer(amount, decimals)), fee: fee.toFixed(), feeToken: 'USDT', token: 'USDT', decimals });
      if (fine.reason !== 'fee-not-representable' || other.reason !== 'fee-token-differs' || junk.reason !== 'fee-unreadable' || finerAmount.reason !== 'amount-precision') refusedBad.push({ fine, other, junk, finerAmount, decimals });
    }
    check('B26 property (4000 cases): gross-up sends exactly amount + fee at token precision; send - fee = amount; the fee is the quoted fee', grossBad.length === 0, grossBad.slice(0, 3));
    check('B26 property (4000 cases): gross-up refuses a fee finer than the token, a fee in another token, an unreadable fee, an amount finer than the token', refusedBad.length === 0, refusedBad.slice(0, 3));

    // B26.3 (supersedes the B26.2 N1 property; F1 dropped the L..F layout). With the KYC first name F, middle names M (a
    // multiset of words, maybe empty, maybe with a repeat) and last name L, each a run of one or more words, a bank name
    // matches exactly when its words are F X L or L F X, X any arrangement of a sub-multiset of M. The oracle ENUMERATES
    // every accepted word sequence (it shares nothing with the util's prefix/suffix scan) and namesMatch must agree with
    // membership, for candidates built from both layouts, the dropped L..F layout, mutations of them, and random 1-, 2- and
    // longer sequences of the KYC words, with the KYC words made to collide on purpose: first = last, first = a middle
    // name, last = a middle name, a middle name twice in the record. Separators, case and accents never matter.
    // A rule that throws counts as a wrong answer (a failed check), never a crashed section.
    const vn = (first, middle, last) => { try { return sale.verifiedNameFromParts(first, middle, last); } catch { return undefined; } };
    const nm = (verified, candidate) => { try { return sale.namesMatch(verified, candidate); } catch { return undefined; } };
    const WORDS = ['ada', 'obi', 'chukwuemeka', 'ngozi', 'oluwaseun', 'adebayo', 'fatima', 'bello', 'john', 'doe', 'ifeoma', 'okafor', 'tunde', 'adewale', 'emeka', 'bola', 'mary', 'jane'];
    const shuffle = (xs) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = int(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
    const ACCENTS = { a: 'á', e: 'é', o: 'ọ̀', u: 'ú', i: 'í' };
    const accent = (t) => (int(4) ? t : t.replace(/[aeiou]/, (v) => ACCENTS[v]));
    const cased = (t) => { const a = accent(t); return int(2) ? a.toUpperCase() : a[0].toUpperCase() + a.slice(1); };
    const SEPARATORS = [' ', '  ', ', ', ' , ', '. ', ' - ', '-'];
    const styled = (tokens) => tokens.map(cased).reduce((out, t, i) => (i === 0 ? t : out + SEPARATORS[int(SEPARATORS.length)] + t), '');
    const subset = (xs) => shuffle(xs).slice(0, int(xs.length + 1));
    const BUSINESS = ['ventures', 'enterprises', 'global', 'stores', 'limited'];
    // Every arrangement of every sub-multiset of `words` (as space-joined keys). O(sum of k! C(m,k)); m <= 4 here.
    const arrangements = (words) => { const out = new Set(); const walk = (left, acc) => { out.add(acc.join(' ')); left.forEach((w, i) => walk([...left.slice(0, i), ...left.slice(i + 1)], [...acc, w])); }; walk(words, []); return [...out]; };
    const acceptedBy = (F, M, L) => { const out = new Set(); for (const x of arrangements(M)) { const X = x ? x.split(' ') : []; out.add([...F, ...X, ...L].join(' ')); out.add([...L, ...F, ...X].join(' ')); } return out; };
    const COLLISIONS = ['none', 'first=last', 'first=middle', 'last=middle', 'middle-twice'];
    let nameBad = [];
    let oracleBad = [];
    const tally = { true: 0, false: 0, shortOverlap: 0 };
    for (let i = 0; i < 3000; i++) {
      const picked = shuffle(WORDS);
      const take = (n) => picked.splice(0, n);
      let F = take(1 + (int(3) === 0 ? 1 : 0)); // one or two words
      let L = take(1 + (int(3) === 0 ? 1 : 0));
      let M = [];
      for (let k = int(4); k > 0 && M.length < 4; k--) M.push(...take(M.length < 3 && int(4) === 0 ? 2 : 1)); // 0-3 middle names, some two-word
      M = M.slice(0, 4);
      const collision = COLLISIONS[int(COLLISIONS.length)];
      if (collision === 'first=last') L = [...F];
      if (collision === 'first=middle') { if (M.length) F = [M[int(M.length)]]; else M = [...F]; }
      if (collision === 'last=middle') { if (M.length) L = [M[int(M.length)]]; else M = [...L]; }
      if (collision === 'middle-twice') { if (M.length < 4) M.push(M.length ? M[int(M.length)] : take(1)[0]); if (M.length < 2) M.push(M[0]); }
      const [spare] = take(1);
      const suffix = BUSINESS[int(BUSINESS.length)];
      const verified = vn(styled(F), M.length ? styled(shuffle(M)) : (int(2) ? null : '  '), styled(L));
      const accepted = acceptedBy(F, M, L);
      const pool = [...F, ...M, ...L, spare];
      const valid = [[...F, ...subset(M), ...L], [...L, ...F, ...subset(M)], [...F, ...shuffle(M), ...L], [...L, ...F, ...shuffle(M)], [...L, ...F]];
      const built = [
        ...valid,
        [...L, ...shuffle(M), ...F], // the dropped L..F layout
        [...L, ...subset(M), ...F],
        [...F, ...M, spare, ...L], // a word that is not a KYC middle name
        [...L, ...F, ...M, spare],
        [...L, ...F, ...M, ...M], // every middle name twice
        [spare, ...L],
        [...F, ...M, ...L, suffix],
        [suffix, ...F, ...M, ...L],
        [...M, ...L], [...F, ...M], [...F], [...L], [],
      ];
      const mutate = (ws) => { const a = [...ws]; const at = int(a.length + 1); switch (int(4)) { case 0: a.splice(at, 0, pool[int(pool.length)]); break; case 1: a.splice(Math.min(at, a.length - 1), 1); break; case 2: if (a.length > 1) { const j = Math.min(at, a.length - 2); [a[j], a[j + 1]] = [a[j + 1], a[j]]; } break; default: a.reverse(); } return a; };
      const randomShort = (n) => Array.from({ length: n }, () => [...M, ...M, ...F, ...L, spare][int(2 * M.length + F.length + L.length + 1)]);
      const candidates = [...built, ...valid.map(mutate), ...valid.map(mutate).map(mutate), randomShort(1), randomShort(1), randomShort(2), randomShort(2), randomShort(2), randomShort(3 + int(4))];
      for (const ws of valid) if (!accepted.has(ws.join(' '))) oracleBad.push({ F, M, L, ws }); // the oracle accepts what we built valid
      for (const ws of candidates) {
        const want = accepted.has(ws.join(' '));
        tally[want] += 1;
        if (ws.length <= 2 && ws.some((w) => M.includes(w))) tally.shortOverlap += 1;
        const candidate = ws.length ? styled(ws) : '';
        const got = nm(verified, candidate);
        if (got !== want) nameBad.push({ collision, F, M, L, candidate, want, got });
      }
    }
    check('B26.3 N1 property (3000 KYC names: multi-word first and last names, first = last or = a middle name, a middle name repeated in the record; random case, accents and separators): namesMatch accepts exactly F X L and L F X (X any arrangement of a sub-multiset of the KYC middle names), checked against an enumerating oracle over the layouts, the dropped L..F layout, mutations, and 1-, 2- and longer candidates that overlap the middle names',
      nameBad.length === 0 && oracleBad.length === 0 && tally.true > 10000 && tally.false > 10000 && tally.shortOverlap > 1000,
      { wrong: nameBad.length, sample: nameBad.slice(0, 5), oracleBad: oracleBad.slice(0, 3), tally });

    // The reviewer's cases, by name. KYC (Dojah's parts): Tunde | Adewale | Okafor.
    const tunde = vn('Tunde', 'Adewale', 'Okafor');
    const tundeNoMiddle = vn('Tunde', null, 'Okafor');
    check('B26.2 N1: the surname-first bank names "OKAFOR TUNDE ADEWALE" and "OKAFOR, TUNDE ADEWALE" match the KYC name Tunde Adewale Okafor (so do "OKAFOR TUNDE", "TUNDE ADEWALE OKAFOR")',
      ['OKAFOR TUNDE ADEWALE', 'OKAFOR, TUNDE ADEWALE', 'OKAFOR TUNDE', 'TUNDE ADEWALE OKAFOR', 'okafor,tunde,adewale'].every((c) => nm(tunde, c)),
      ['OKAFOR TUNDE ADEWALE', 'OKAFOR, TUNDE ADEWALE', 'OKAFOR TUNDE', 'TUNDE ADEWALE OKAFOR', 'okafor,tunde,adewale'].map((c) => [c, nm(tunde, c)]));
    // B26.3 F1: father and son. Son: Tunde | Adewale | Okafor, bank "OKAFOR TUNDE ADEWALE". Father: Adewale | Tunde | Okafor,
    // bank "OKAFOR ADEWALE TUNDE" (both printed L F M). The dropped L..F layout read each one's account as the other's.
    const father = vn('Adewale', 'Tunde', 'Okafor');
    const crossed = [[tunde, 'OKAFOR ADEWALE TUNDE'], [tunde, 'OKAFOR, ADEWALE TUNDE'], [tunde, 'Okafor Adewale Tunde'], [father, 'OKAFOR TUNDE ADEWALE'], [father, 'OKAFOR, TUNDE ADEWALE']];
    check('B26.3 F1: a parent\'s account is refused in both directions (KYC Tunde | Adewale | Okafor vs the father\'s "OKAFOR ADEWALE TUNDE", and KYC Adewale | Tunde | Okafor vs the son\'s "OKAFOR TUNDE ADEWALE"), while each still matches his own account and "L F" with nothing between',
      crossed.every(([v, c]) => v && nm(v, c) === false) && nm(tunde, 'OKAFOR TUNDE ADEWALE') === true && nm(father, 'OKAFOR ADEWALE TUNDE') === true
      && nm(tunde, 'OKAFOR TUNDE') === true && nm(father, 'OKAFOR ADEWALE') === true && nm(tundeNoMiddle, 'OKAFOR TUNDE') === true,
      crossed.map(([v, c]) => [v?.full, c, nm(v, c)]));
    // B26.3 F3: a word with letters but no Latin token is a word the rule cannot read: refused, wherever it sits and
    // whatever separates it. Punctuation-only "words" and accented Latin still match.
    const unreadableWords = [[tunde, 'OKAFOR TUNDE ВЕНЧУРС'], [tunde, 'OKAFOR,TUNDE,ВЕНЧУРС'], [tunde, 'ВЕНЧУРС OKAFOR TUNDE'], [tunde, 'TUNDE ADEWALE OKAFOR 有限公司'],
      [tunde, 'OKAFOR TUNDE ADEWALE شركة'], [tunde, 'OKAFOR-TUNDE-Ω'], [vn('Tunde', 'Иван', 'Okafor'), 'OKAFOR TUNDE ИВАН']];
    check('B26.3 F3: a bank name with a non-Latin word ("OKAFOR TUNDE ВЕНЧУРС", comma-joined, leading, CJK, Arabic, Greek, even one equal to a non-Latin KYC middle name) never matches; "OKAFOR - TUNDE , ADEWALE" and accented Latin still do',
      unreadableWords.every(([v, c]) => v && nm(v, c) === false) && nm(tunde, 'OKAFOR - TUNDE , ADEWALE') === true && nm(tunde, 'Ọ̀KÀFỌ̀R, TÚNDÉ') === true,
      unreadableWords.map(([v, c]) => [v?.full, c, nm(v, c)]));
    const refusals = [
      [tunde, 'OKAFOR CHUKWUMA'], [tunde, 'CHUKWUMA OKAFOR'], [tunde, 'OKAFOR CHUKWUMA TUNDE'], // the father's account
      [tunde, 'NGOZI ADEWALE OKAFOR'], [tunde, 'OKAFOR NGOZI ADEWALE'], [tunde, 'OKAFOR NGOZI'], // the sister's
      [tunde, 'OKAFOR TUNDE BOLA'], [tunde, 'TUNDE BOLA OKAFOR'], [tunde, 'OKAFOR TUNDE ADEWALE BOLA'], // a different or extra middle name
      [tundeNoMiddle, 'OKAFOR TUNDE ADEWALE'], [tundeNoMiddle, 'OKAFOR, TUNDE ADEWALE'], // a middle name the KYC record does not have
      [tunde, 'OKAFOR TUNDE ADEWALE VENTURES'], [tunde, 'VENTURES OKAFOR TUNDE'], [tunde, 'TUNDE OKAFOR ENTERPRISES'], [tunde, 'Okafor Tunde Global Ltd'], // business words
      [vn('John', null, 'Doe'), 'DOE JOHN VENTURES'], [vn('John', null, 'Doe'), 'John Doe Ventures'],
      [tunde, ''], [tunde, '   '], [tunde, 'OKAFOR'], [tunde, 'TUNDE'], [tunde, 'ADEWALE OKAFOR'], // empty, one word, the first name dropped
      [vn('张伟', null, '李娜'), '张伟 李娜'], [vn('Tunde', null, '李娜'), 'TUNDE 李娜'], // non-Latin (fail closed)
    ];
    const wronglyMatched = refusals.filter(([v, c]) => !v || nm(v, c)).map(([v, c]) => [v?.full, c]);
    check('B26.2 N1: the reviewer\'s refusals all stand: a father\'s account, a sister\'s, a different or extra middle name, a middle name the KYC record lacks, business prefixes and suffixes, empty, one-word, a dropped first name and non-Latin names',
      wronglyMatched.length === 0, wronglyMatched);
    check('B26.2 N1: accents fold on both sides (KYC Adébáyọ̀ | Ọ̀lá | Ọ̀kàfọ̀ matches "OKAFO ADEBAYO OLA"); a KYC name with no first or last name cannot be built (null), so it can never match',
      nm(vn('Adébáyọ̀', 'Ọ̀lá', 'Ọ̀kàfọ̀'), 'OKAFO ADEBAYO OLA') && nm(vn('ADEBAYO', 'OLA', 'OKAFO'), 'Ọ̀kàfọ̀, Adébáyọ̀ Ọ̀lá')
      && vn('Madonna', null, null) === null && vn('', null, 'Doe') === null && vn('  ', 'x', '  ') === null);
    check('B26.2 N1: multi-word first and last names are kept whole from Dojah\'s parts (KYC Mary Jane | Ngozi | Okafor Bello matches "OKAFOR BELLO MARY JANE NGOZI", not "OKAFOR MARY JANE BELLO")',
      nm(vn('Mary Jane', 'Ngozi', 'Okafor Bello'), 'OKAFOR BELLO MARY JANE NGOZI') && nm(vn('Mary-Jane', null, 'Okafor'), 'OKAFOR MARY JANE')
      && !nm(vn('Mary Jane', 'Ngozi', 'Okafor Bello'), 'OKAFOR MARY JANE BELLO'));

    const STATES = ['SENDING', 'CRYPTO_SENT', 'QUIDAX_RECEIVED', 'NEEDS_ATTENTION', 'PAID_OUT', 'FAILED', 'REFUNDED'];
    let machineBad = [];
    for (let i = 0; i < 3000; i++) {
      let state = 'SENDING';
      for (let step = 0; step < 8; step++) {
        const cause = ['quidax', 'send-succeeded', 'send-failed'][int(3)];
        const target = STATES[int(STATES.length)];
        const next = sale.saleStatesMovableTo(target, cause).includes(state) ? target : state;
        if (sale.SALE_RANK[next] < sale.SALE_RANK[state] || (sale.isFinalSaleState(state) && next !== state)
          || (cause === 'send-succeeded' && next !== state && !(state === 'SENDING' && next === 'CRYPTO_SENT'))
          || (cause === 'send-failed' && next !== state && !(next === 'FAILED' && ['SENDING', 'CRYPTO_SENT'].includes(state)))) {
          machineBad.push({ state, cause, target, next });
        }
        state = next;
      }
    }
    check('B26 property (3000 random event sequences): a sale state never moves back, a final state never changes, a send outcome moves only SENDING (success) or SENDING/CRYPTO_SENT (failure)', machineBad.length === 0, machineBad.slice(0, 3));

    // ---- The API ----
    await resetLimits();
    // Everything already open stays out of this section's reconciler runs.
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await prisma.cryptoTradeTransaction.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] }, needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    const fiatRowsBefore = await prisma.fiatTransaction.count();
    const ledgerRowsBefore = await prisma.fiatBalanceHistory.count();
    const ledgerBefore = await ledgerViolations();

    let accountCounter = 0;
    // kycName: a display string (fixture shorthand, kycNameColsOf) or Dojah's parts [first, middle, last].
    const seller = async (name, { kycName = 'Ada Obi', accountName = 'OBI ADA', balance = '1000' } = {}) => {
      const who = await signUpAndIn(name, 'ng_ngn');
      await prisma.userProfile.update({ where: { userId: who.userId }, data: { identityVerified: true, ...(Array.isArray(kycName) ? kycNameCols(...kycName) : kycNameColsOf(kycName)) } });
      const walletId = `oxs-wallet-b26-${randomUUID().slice(0, 8)}`;
      const w = await prisma.cryptoWallet.create({ data: { userId: who.userId, refId: `ref-${walletId}`, walletId, chain: 'tron', protocol: 'TRC20', address: `T${walletId.replace(/-/g, '')}` } });
      await prisma.cryptoWalletAsset.create({ data: { userId: who.userId, cryptoWalletId: w.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance, balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
      const method = await prisma.paymentMethod.findFirstOrThrow();
      accountCounter += 1;
      const accountNumber = `20${String(26_000_000 + accountCounter).padStart(8, '0')}`;
      const account = await prisma.payoutAccount.create({ data: { userId: who.userId, paymentMethodId: method.id, accountName, accountNumber, bankName: 'Test Bank', bankCode: '058', currencyCode: 'NGN', countryCode: 'NG', isVerified: true, isDefault: true } });
      quidax.accountNames.set(accountNumber, accountName);
      return { ...who, wallet: w, account };
    };
    const sell = (who, body = {}) => api('POST', '/crypto/sell', { token: who.token, body: { idempotencyKey: randomUUID(), amount: 15, token: 'USDT', network: 'tron', pin: PIN, ...body } });
    const tradeOf = (response) => prisma.cryptoTradeTransaction.findFirst({ where: { reference: response.body?.data?.reference ?? '-' }, include: { cryptoTransaction: true } });
    const fresh = (trade) => prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { id: trade.id }, include: { cryptoTransaction: true } });
    const held = async (who) => (await prisma.cryptoTransaction.aggregate({ where: { cryptoWalletId: who.wallet.id, type: 'WITHDRAW', status: 'pending' }, _sum: { amount: true } }))._sum.amount ?? D(0);
    const sellOrder = (trade, status, extra = {}) => quidax.sellOrders.set(trade.sequenceId, {
      public_id: trade.transactionId, merchant_reference: trade.sequenceId, mode: 'sell', status, from_currency: 'usdt', to_currency: 'ngn',
      from_amount: trade.cryptoAmount.toFixed(), to_amount: trade.fiatAmount.toFixed(), network: 'trc20', error_message: null,
      crypto_deposit: null, fiat_payout: null, created_at: trade.createdAt.toISOString(), updated_at: new Date().toISOString(), ...extra,
    });
    /** A sell webhook body naming the trade; its other facts are deliberately wrong (only the re-fetched order counts). */
    const sellEvent = (trade, name, data = {}) => ({ event: name, data: { public_id: trade.transactionId, merchant_reference: trade.sequenceId, mode: 'sell', status: 'completed', from_amount: '0.0001', to_amount: '99999999', ...data } });
    const notified = (from, kind, trade) => notifyEvents.slice(from).filter((e) => e.kind === kind && e.tradeId === trade.id).length;
    /** OpenXSwitch's own record of a sale's send, and its signed webhook naming it. */
    const sendOutcome = async (trade, status, balance) => {
      const row = trade.cryptoTransaction;
      // A send whose answer never came back (no provider id stored) is found by our row id, its idempotencyKey (F1).
      const id = row.providerTransactionId ?? `oxs-tx-late-${row.id}`;
      const at = oxs.ledger.findIndex((t) => t.id === id); if (at >= 0) oxs.ledger.splice(at, 1);
      oxs.ledger.push({ id, refId: row.reference, idempotencyKey: row.id, walletId: (await prisma.cryptoWallet.findUnique({ where: { id: row.cryptoWalletId } })).walletId, txType: 'outgoing', status,
        tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: row.amount.toFixed(), raw: '1' }, totalAmount: null,
        totalFee: { formatted: '1', raw: '1000000' }, txHash: `0x${status}${randomUUID().slice(0, 6)}`, confirmation: '20', confirmed: status === 'success', confirmedAt: '2026-12-11T10:00:00.000Z' });
      const walletId = oxs.ledger.at(-1).walletId;
      for (let i = oxs.balances.length - 1; i >= 0; i--) if (oxs.balances[i].walletId === walletId) oxs.balances.splice(i, 1);
      oxs.balances.push({ walletId, token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: balance, raw: '1' }, environment: 'test', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      return openxswitchWebhook({ requestId: '', method: status === 'success' ? 'wallets:withdraw.success' : 'wallets:withdraw.failed', params: { id, status: 'success', amount: { value: '999', rawValue: '1' } } });
    };

    // Happy path. The network is named by its display name ("Tron"): B95 resolves it to the slug.
    const ada = await seller('b26_ada');
    const initsBefore = quidax.sellInits.length;
    const sendsBefore = oxs.withdrawCalls.length;
    const evStart = notifyEvents.length;
    const first = await sell(ada, { network: 'Tron', amount: 15 });
    const t1 = await tradeOf(first);
    const send1 = oxs.withdrawCalls.slice(sendsBefore);
    const init1 = quidax.sellInits.slice(initsBefore);
    check('B26 happy path: 201, SENDING, Quidax gets exactly 15 USDT, 16 (15 + the 1 USDT fee) leaves the wallet to Quidax\'s deposit address through the withdrawal path',
      first.status === 201 && first.body.data.saleState === 'SENDING' && first.body.data.sendAmount === '16' && first.body.data.networkFee === '1' && first.body.data.cryptoAmount === '15'
      && t1?.saleState === 'SENDING' && t1.cryptoAmount.equals(15) && t1.cryptoSendAmount.equals(16) && t1.networkFee.equals(1)
      && t1.cryptoTransaction?.type === 'WITHDRAW' && t1.cryptoTransaction.amount.equals(16) && t1.cryptoTransaction.toAddress === 'TQuidaxSettlementAddr' && t1.cryptoTransaction.status === 'pending'
      && send1.length === 1 && send1[0].amount === '16' && send1[0].withdrawalAddress === 'TQuidaxSettlementAddr' && send1[0].idempotencyKey === t1.cryptoTransaction.id
      && init1.length === 1 && init1[0].amount === '15' && typeof init1[0].amount === 'string',
      { first: first.body, send1, init1: init1.map((i) => i.amount) });
    check('B26: Quidax is given the verified (KYC) name, never the sign-up name, and the account the customer owns; the stored account number is masked',
      init1[0]?.customer.first_name === 'Ada' && init1[0].customer.last_name === 'Obi' && quidax.bankAttaches.at(-1)?.accountNumber === ada.account.accountNumber
      && t1?.bankInfo?.metadata?.account_number === `******${ada.account.accountNumber.slice(-4)}` && !JSON.stringify(t1?.tradeResponse).includes(ada.account.accountNumber) && t1.payoutAccountId === ada.account.id,
      { customer: init1[0]?.customer, bankInfo: t1?.bankInfo });
    check('B26: the 16 USDT is held like any pending withdrawal, and the sale tells the customer once (crypto.sell.initiated), not as a withdrawal',
      (await held(ada)).equals(16) && notified(evStart, 'crypto.sell.initiated', t1) === 1 && !notifyEvents.slice(evStart).some((e) => e.cryptoTransactionId === t1.cryptoTransaction.id),
      { held: String(await held(ada)) });
    const status1 = await api('GET', `/crypto/sell/${encodeURIComponent(t1.reference)}`, { token: ada.token });
    const stranger = await seller('b26_stranger');
    const statusOther = await api('GET', `/crypto/sell/${encodeURIComponent(t1.reference)}`, { token: stranger.token });
    check('B26: GET /crypto/sell/:reference answers the owner (saleState) and 404s anyone else', status1.status === 200 && status1.body.data.saleState === 'SENDING' && statusOther.status === 404, { status1: status1.status, other: statusOther.status });

    // Idempotency: the same request again replays; the same key for another amount is a 409; two at once send once.
    await resetLimits();
    const firstKey = (await prisma.cryptoTransaction.findUnique({ where: { id: t1.cryptoTransaction.id } })).idempotencyKey;
    const sendsBeforeReplay = oxs.withdrawCalls.length;
    const initsBeforeReplay = quidax.sellInits.length;
    const replay = await sell(ada, { idempotencyKey: firstKey, network: 'tron' });
    const other = await sell(ada, { idempotencyKey: firstKey, amount: 14 });
    check('B26 idempotency: the same sale again replays the first answer (201, same reference) without a new order or send; the key for another amount is a 409',
      replay.status === 201 && replay.body.data.reference === t1.reference && other.status === 409 && oxs.withdrawCalls.length === sendsBeforeReplay && quidax.sellInits.length === initsBeforeReplay,
      { replay: replay.status, other: other.body });
    await resetLimits();
    const doubleKey = randomUUID();
    const sendsBeforeDouble = oxs.withdrawCalls.length;
    const twice = await Promise.all([1, 2].map(() => sell(ada, { idempotencyKey: doubleKey, amount: 10 })));
    const after = await sell(ada, { idempotencyKey: doubleKey, amount: 10 });
    const doubleTrades = await prisma.cryptoTradeTransaction.count({ where: { userId: ada.userId, transactionGroupReference: { not: null }, cryptoAmount: 10 } });
    check('B26 idempotency: a double-submitted sale (same key, at once) places one order and one send; later replays answer with it',
      twice.every((r) => r.status === 201 || r.status === 429) && twice.some((r) => r.status === 201) && after.status === 201 && doubleTrades === 1 && oxs.withdrawCalls.length === sendsBeforeDouble + 1
      && (await prisma.cryptoTransaction.count({ where: { userId: ada.userId, idempotencyKey: doubleKey } })) === 1,
      { statuses: twice.map((r) => r.status), after: after.status, doubleTrades, sends: oxs.withdrawCalls.length - sendsBeforeDouble });

    // Insufficient balance including the fee: 15.5 covers 15 but not 15 + 1. Exactly 16 does.
    const bea = await seller('b26_bea', { balance: '15.5' });
    const sendsBeforeShort = oxs.withdrawCalls.length;
    const short = await sell(bea);
    check('B26: a balance that covers the amount but not the network fee is refused (400, names the fee); nothing is held or sent',
      short.status === 400 && /network fee/.test(short.body.message) && (await held(bea)).equals(0) && oxs.withdrawCalls.length === sendsBeforeShort
      && (await prisma.cryptoTradeTransaction.count({ where: { userId: bea.userId } })) === 0, short.body);
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: bea.wallet.id }, data: { balance: '16' } });
    await resetLimits();
    const exact = await sell(bea);
    check('B26: a balance of exactly amount + fee (16) is enough', exact.status === 201 && (await held(bea)).equals(16), exact.body);

    // The fee must be the fee for exactly what is sent: a fee that moves between the two quotes refuses the sale.
    await resetLimits();
    const lib = app.get(OpenXSwitchClient, { strict: false });
    let quotes = 0;
    const moving = await withPatched(lib, 'estimateWithdrawFee', async () => ({ fee: quotes++ === 0 ? '1' : '1.2', token: 'USDT', feeInUSD: '1' }), () => sell(ada));
    const otherToken = await withPatched(lib, 'estimateWithdrawFee', async () => ({ fee: '3', token: 'TRX', feeInUSD: '0.3' }), async () => { await resetLimits(); return sell(ada); });
    check('B26: a fee that moves between the quote for the amount and the quote for the gross amount refuses the sale (503); a fee in another token is refused (400); nothing sent',
      moving.status === 503 && otherToken.status === 400 && /another token/.test(otherToken.body.message) && oxs.withdrawCalls.length === sendsBeforeDouble + 1 + 1, { moving: moving.body, otherToken: otherToken.body });

    // The name rule. A stored account in another name is refused before Quidax is asked; Quidax's own resolution is checked
    // too; Quidax refusing the account ("Name does not match") is a clean 400.
    const cal = await seller('b26_cal', { accountName: 'John Smith' });
    const initsBeforeName = quidax.sellInits.length;
    const wrongName = await sell(cal);
    check('B26 name check: a payout account not in the verified name is refused (400) before any Quidax order or send',
      wrongName.status === 400 && /does not match your verified name/.test(wrongName.body.message) && quidax.sellInits.length === initsBeforeName && (await held(cal)).equals(0), wrongName.body);
    const dee = await seller('b26_dee');
    quidax.accountNames.set(dee.account.accountNumber, 'Someone Else Entirely');
    await resetLimits();
    const resolvedOther = await sell(dee);
    quidax.accountNames.set(dee.account.accountNumber, 'OBI ADA');
    await resetLimits();
    const quidaxRefuses = await withPatched(qdx, 'addOffRampBankAccount', RealQuidax.prototype.addOffRampBankAccount, () => withPatched(qdx.client, 'post', async () => { throw { status: 400, message: { status: 'bad_request', message: 'Name does not match', data: null } }; }, () => sell(dee)));
    check('B26 name check: Quidax resolving the account to another name, or refusing it as "Name does not match", is a 400; nothing is sent or recorded',
      resolvedOther.status === 400 && /verified name/.test(resolvedOther.body.message) && quidaxRefuses.status === 400 && /verified name/.test(quidaxRefuses.body.message)
      && (await held(dee)).equals(0) && (await prisma.cryptoTradeTransaction.count({ where: { userId: dee.userId } })) === 0, { resolvedOther: resolvedOther.body, quidaxRefuses: quidaxRefuses.body });
    const noKyc = await seller('b26_nokyc');
    await prisma.userProfile.update({ where: { userId: noKyc.userId }, data: { identityVerified: false } });
    await resetLimits();
    const unverified = await sell(noKyc);
    check('B26: a customer without a verified identity cannot sell (400)', unverified.status === 400 && /Verify your identity/.test(unverified.body.message), unverified.body);

    // B95: the network resolves by the B2.x chain rules. The L-3 list: chain "bsc" is NAMED "BNB Smart Chain" and chain
    // "bep20" is NAMED "BSC", so "BSC" names two chains. USDT is configured (only for this check) on "BSC" and "polygon".
    const usdt = await prisma.tradeableAsset.findFirstOrThrow({ where: { symbol: 'USDT' } });
    const extraChains = await Promise.all(['BSC', 'polygon'].map((blockchain) => prisma.tradeableAssetBlockchain.create({ data: { tradeableAssetId: usdt.id, blockchain, displayName: blockchain } })));
    const l3 = buildChainIndex([{ symbol: 'USDT', blockchains: [{ slug: 'tron', name: 'Tron' }, { slug: 'bsc', name: 'BNB Smart Chain' }, { slug: 'bep20', name: 'BSC' }] }]);
    const initsBeforeB95 = quidax.sellInits.length;
    const sendsBeforeB95 = oxs.withdrawCalls.length;
    const [ambiguous, unlisted, notConfigured] = await withPatched(chainsService, 'snapshot', async () => l3, async () => {
      const out = [];
      for (const network of ['BSC', 'polygon', 'bep20']) { await resetLimits(); out.push(await sell(ada, { network })); }
      return out;
    });
    await prisma.tradeableAssetBlockchain.deleteMany({ where: { id: { in: extraChains.map((c) => c.id) } } });
    check('B95: a sale on a network text that names two chains is a clean 400 asking for the slug, even when it is configured', ambiguous.status === 400 && /more than one network/.test(ambiguous.body.message), ambiguous.body);
    check('B95: a sale on a network OpenXSwitch does not list is a clean 400, even when it is configured', unlisted.status === 400 && /Unsupported network/.test(unlisted.body.message), unlisted.body);
    check('B95: a listed network the asset is not configured to sell on is a 400; none of the three reached Quidax or OpenXSwitch',
      notConfigured.status === 400 && /not available to sell/.test(notConfigured.body.message) && quidax.sellInits.length === initsBeforeB95 && oxs.withdrawCalls.length === sendsBeforeB95, notConfigured.body);
    await prisma.tradeableAsset.update({ where: { id: usdt.id }, data: { sellEnabled: false } });
    await resetLimits();
    const switchedOff = await sell(ada);
    await prisma.tradeableAsset.update({ where: { id: usdt.id }, data: { sellEnabled: true } });
    check('B26: with sellEnabled off the sale is refused (400) before any order', switchedOff.status === 400 && /not available to sell/.test(switchedOff.body.message) && quidax.sellInits.length === initsBeforeB95, switchedOff.body);

    // A send OpenXSwitch refuses: the send and the sale fail together, the hold is released, the key's replay says so.
    const eve = await seller('b26_eve', { balance: '20' });
    await resetLimits();
    oxs.withdrawMode = 'reject';
    const refusedKey = randomUUID();
    const evRefused = notifyEvents.length;
    const refused = await sell(eve, { idempotencyKey: refusedKey });
    oxs.withdrawMode = 'accept';
    const tRefused = await prisma.cryptoTradeTransaction.findFirst({ where: { userId: eve.userId }, include: { cryptoTransaction: true } });
    await resetLimits();
    const refusedReplay = await sell(eve, { idempotencyKey: refusedKey });
    await resetLimits();
    const retried = await sell(eve);
    check('B26 failed send: OpenXSwitch refusing the send fails the send and the sale together (FAILED), releases the hold, and tells the customer once',
      refused.status === 400 && tRefused?.saleState === 'FAILED' && tRefused.status === 'FAILED' && tRefused.cryptoTransaction.status === 'failed' && tRefused.cryptoTransaction.idempotencyKey === null
      && notified(evRefused, 'crypto.sell.failed', tRefused) === 1, { refused: refused.body, state: tRefused?.saleState });
    check('B26 failed send: the failed sale\'s key replays as "did not go through" (409); with the hold released the same 16 can be sold again',
      refusedReplay.status === 409 && /did not go through/.test(refusedReplay.body.message) && retried.status === 201, { refusedReplay: refusedReplay.body, retried: retried.body });

    // A send OpenXSwitch accepted and later reports failed (signed webhook, verified by re-fetch): the sale fails, hold released.
    const tEve = await tradeOf(retried);
    const evHookFail = notifyEvents.length;
    const failedHook = await sendOutcome(tEve, 'failed', '20');
    const tEveAfter = await fresh(tEve);
    check('B26 failed send: OpenXSwitch reporting the send failed moves the sale to FAILED and releases the hold; told once, as a sale',
      failedHook.status === 200 && tEveAfter.saleState === 'FAILED' && tEveAfter.cryptoTransaction.status === 'failed' && (await held(eve)).equals(0)
      && notified(evHookFail, 'crypto.sell.failed', tEve) === 1 && !notifyEvents.slice(evHookFail).some((e) => e.kind === 'crypto.withdraw.failed'), { failedHook, state: tEveAfter.saleState });

    // Signed sell webhooks. A bad signature moves nothing and asks Quidax nothing.
    sellOrder(t1, 'processing');
    const getsBeforeSig = quidax.getCalls.length;
    const unsigned = await quidaxWebhook(sellEvent(t1, 'sell_transaction.processing'), { secret: null });
    const wrongKey = await quidaxWebhook(sellEvent(t1, 'sell_transaction.processing'), { secret: 'not-the-secret' });
    const tampered = await quidaxWebhook(sellEvent(t1, 'sell_transaction.processing'), { tamper: (raw) => raw.replace('"sell"', '"sold"') });
    check('B26: a sell webhook unsigned, signed with another key or over a changed body is refused (401); nothing moves and Quidax is not asked',
      unsigned.status === 401 && wrongKey.status === 401 && tampered.status === 401 && (await fresh(t1)).saleState === 'SENDING' && quidax.getCalls.length === getsBeforeSig, { unsigned: unsigned.status, wrongKey: wrongKey.status, tampered: tampered.status });

    // OpenXSwitch confirms the send, then Quidax receives and pays: CRYPTO_SENT -> QUIDAX_RECEIVED -> PAID_OUT, from records.
    const evFlow = notifyEvents.length;
    const sent = await sendOutcome(t1, 'success', '984');
    const afterSent = await fresh(t1);
    const processing = await quidaxWebhook(sellEvent(t1, 'sell_transaction.processing'));
    const afterProcessing = await fresh(t1);
    sellOrder(t1, 'completed', { fiat_payout: { public_id: 'fp-1', amount: t1.fiatAmount.toFixed(), status: 'completed', currency: 'ngn', processor_fee: '50' } });
    const paid = await quidaxWebhook(sellEvent(t1, 'sell_transaction.successful', { status: 'failed' }));
    const afterPaid = await fresh(t1);
    const lastGet = quidax.getCalls.at(-1);
    check('B26 lifecycle: the verified send moves SENDING -> CRYPTO_SENT; the re-fetched order moves it to QUIDAX_RECEIVED (PROCESSING) then PAID_OUT (COMPLETED), whatever the body says',
      sent.status === 200 && afterSent.saleState === 'CRYPTO_SENT' && afterSent.status === 'PENDING' && afterSent.cryptoTransaction.status === 'success'
      && processing.status === 200 && afterProcessing.saleState === 'QUIDAX_RECEIVED' && afterProcessing.status === 'PROCESSING'
      && paid.status === 200 && afterPaid.saleState === 'PAID_OUT' && afterPaid.status === 'COMPLETED' && afterPaid.completed && afterPaid.providerStatus === 'completed'
      && lastGet?.side === 'sell' && lastGet.ref === t1.sequenceId && lastGet.privateKey === SECRETS.quidaxPrivateKey,
      { sent: sent.status, afterSent: afterSent.saleState, processing: afterProcessing.saleState, paid: afterPaid.saleState });
    check('B26 lifecycle: the customer hears "received" and "completed" once each, and never a withdrawal notification for the sale\'s send',
      notified(evFlow, 'crypto.sell.processing', t1) === 1 && notified(evFlow, 'crypto.sell.completed', t1) === 1 && !notifyEvents.slice(evFlow).some((e) => e.cryptoTransactionId === t1.cryptoTransaction.id));
    const getsBeforeReplay = quidax.getCalls.length;
    const replays = await Promise.all([1, 2, 3].map(() => quidaxWebhook(sellEvent(t1, 'sell_transaction.successful'))));
    check('B26: replays of a handled sell event (same event and public_id) answer "already processed" without asking Quidax again',
      replays.every((r) => r.status === 200 && /already processed/.test(r.body.message)) && quidax.getCalls.length === getsBeforeReplay, replays.map((r) => r.body.message));

    // Out of order: the payout lands first; a late "processing" (Quidax's record still says processing on a lagging read)
    // and a late send confirmation never move it back.
    await resetLimits();
    const outOfOrder = await sell(ada, { amount: 12 });
    const t2 = await tradeOf(outOfOrder);
    sellOrder(t2, 'completed');
    const early = await quidaxWebhook(sellEvent(t2, 'sell_transaction.successful'));
    sellOrder(t2, 'processing');
    const late = await quidaxWebhook(sellEvent(t2, 'sell_transaction.processing'));
    const lateSend = await sendOutcome(t2, 'success', '960');
    const t2After = await fresh(t2);
    check('B26 out of order: successful before processing and before the send confirmation: PAID_OUT stays PAID_OUT (monotonic), the withdrawal still settles',
      early.status === 200 && late.status === 200 && lateSend.status === 200 && t2After.saleState === 'PAID_OUT' && t2After.status === 'COMPLETED' && t2After.cryptoTransaction.status === 'success' && !t2After.needsReview,
      { state: t2After.saleState, review: t2After.reviewReason });
    // Quidax then reporting another final state is flagged, never applied.
    sellOrder(t2, 'failed');
    const conflicting = await quidaxWebhook(sellEvent(t2, 'sell_transaction.failed'));
    const t2Conflict = await fresh(t2);
    check('B26: Quidax reporting failed after the payout is flagged for a person (conflicting-final-status), never applied', conflicting.status === 200 && t2Conflict.saleState === 'PAID_OUT' && t2Conflict.needsReview && t2Conflict.reviewReason === 'conflicting-final-status', { state: t2Conflict.saleState, reason: t2Conflict.reviewReason });

    // needs_attention (the sell_transaction.failed sample), a send failing after Quidax has the crypto, a mismatched order.
    await resetLimits();
    const t3 = await tradeOf(await sell(ada, { amount: 11 }));
    sellOrder(t3, 'needs_attention', { error_message: 'The received crypto amount does not match the expected amount.', crypto_deposit: { public_id: 'cd', txid: '0xabc', status: 'accepted', amount: '10.9', currency: 'usdt', network: 'trc20' } });
    const attention = await quidaxWebhook(sellEvent(t3, 'sell_transaction.failed'));
    const t3After = await fresh(t3);
    check('B26: Quidax\'s needs_attention moves the sale to NEEDS_ATTENTION (PROCESSING) and flags it for a person (provider-needs-attention)',
      attention.status === 200 && t3After.saleState === 'NEEDS_ATTENTION' && t3After.status === 'PROCESSING' && t3After.needsReview && t3After.reviewReason === 'provider-needs-attention', { state: t3After.saleState, reason: t3After.reviewReason });
    await resetLimits();
    const t4 = await tradeOf(await sell(ada, { amount: 13 }));
    sellOrder(t4, 'processing');
    await quidaxWebhook(sellEvent(t4, 'sell_transaction.processing'));
    const conflictSend = await sendOutcome(t4, 'failed', '1000');
    const t4After = await fresh(t4);
    check('B26: OpenXSwitch reporting the send failed after Quidax reported the crypto received is flagged (sale-send-conflict), the sale is not failed',
      conflictSend.status === 200 && t4After.saleState === 'QUIDAX_RECEIVED' && t4After.needsReview && t4After.reviewReason === 'sale-send-conflict', { state: t4After.saleState, reason: t4After.reviewReason });
    await resetLimits();
    const t5 = await tradeOf(await sell(ada, { amount: 14 }));
    sellOrder(t5, 'completed', { from_amount: '13.5' });
    const mismatch = await quidaxWebhook(sellEvent(t5, 'sell_transaction.successful'));
    const t5After = await fresh(t5);
    check('B26: an order whose amount is not the sale\'s is never applied: flagged provider-record-mismatch, state unchanged', mismatch.status === 200 && t5After.saleState === 'SENDING' && t5After.reviewReason === 'provider-record-mismatch', { state: t5After.saleState, reason: t5After.reviewReason });

    // An unclear re-fetch: 503 and no receipt, so Quidax's retry is handled in full.
    await resetLimits();
    const t6 = await tradeOf(await sell(ada, { amount: 17 }));
    sellOrder(t6, 'processing');
    quidax.getFails = { status: 500, message: '<html>500</html>' };
    const unclear = await quidaxWebhook(sellEvent(t6, 'sell_transaction.processing'));
    quidax.getFails = null;
    const retriedHook = await quidaxWebhook(sellEvent(t6, 'sell_transaction.processing'));
    check('B26: a sell event whose re-fetch is unclear is answered 503 and not recorded; its retry is handled in full', unclear.status === 503 && retriedHook.status === 200 && (await fresh(t6)).saleState === 'QUIDAX_RECEIVED', { unclear: unclear.status, retried: retriedHook.status });

    // The requery: a sale whose webhook never came settles; one Quidax never finishes goes to a person after the cap.
    await resetLimits();
    const t7 = await tradeOf(await sell(ada, { amount: 18 }));
    await resetLimits();
    const t8 = await tradeOf(await sell(ada, { amount: 19 }));
    sellOrder(t7, 'completed');
    sellOrder(t8, 'pending');
    await prisma.cryptoTradeTransaction.update({ where: { id: t7.id }, data: { createdAt: new Date(Date.now() - 20 * 60_000) } });
    await prisma.cryptoTradeTransaction.update({ where: { id: t8.id }, data: { createdAt: new Date(Date.now() - 2 * 60 * 60_000), reconcileAttempts: 11, nextReconcileAt: new Date(Date.now() - 60_000) } });
    const evRequery = notifyEvents.length;
    const run = await reconciler.runOnce();
    const [t7Run, t8Run] = await Promise.all([fresh(t7), fresh(t8)]);
    check('B26 requery: a 20-minute-old sale whose webhook never came is settled from Quidax\'s record (PAID_OUT), notified once', run.ran && (run.sale?.completed ?? 0) >= 1 && t7Run.saleState === 'PAID_OUT' && notified(evRequery, 'crypto.sell.completed', t7) === 1, { run: run.sale, state: t7Run.saleState });
    check('B26 requery: a sale Quidax has not finished after RECONCILE_MAX_ATTEMPTS looks goes to a person (still-open-after-max-attempts), keeping its state and its hold',
      t8Run.saleState === 'SENDING' && t8Run.needsReview && t8Run.reviewReason === 'still-open-after-max-attempts' && t8Run.cryptoTransaction.status === 'pending', { state: t8Run.saleState, reason: t8Run.reviewReason });
    // Refunded: final, told once. The returned crypto arrives as an ordinary deposit (NOTES.md: not tied automatically).
    sellOrder(t6, 'refunded');
    const refundedHook = await quidaxWebhook(sellEvent(t6, 'sell_transaction.failed'));
    const t6After = await fresh(t6);
    check('B26: a refunded sale is final (REFUNDED, status FAILED); no fiat moves', refundedHook.status === 200 && t6After.saleState === 'REFUNDED' && t6After.status === 'FAILED', { state: t6After.saleState });

    // No fiat ledger, ever: a whole section of sales, payouts, failures and refunds wrote no fiat row and no ledger row.
    const sellers = [ada, bea, cal, dee, eve, noKyc, stranger];
    const sellerFiat = await prisma.fiatTransaction.count({ where: { userId: { in: sellers.map((u) => u.userId) } } });
    const sellerLedger = await prisma.fiatBalanceHistory.count({ where: { userId: { in: sellers.map((u) => u.userId) } } });
    const ledgerAfter = await ledgerViolations();
    check('B26 no ledger: every sale in this section (paid out, failed, refunded, flagged) wrote no fiat transaction and no ledger row; fiat balances unchanged',
      sellerFiat === 0 && sellerLedger === 0 && (await prisma.fiatTransaction.count()) === fiatRowsBefore && (await prisma.fiatBalanceHistory.count()) === ledgerRowsBefore
      && ledgerAfter.problems.length === 0 && ledgerAfter.rows === ledgerBefore.rows && (await balanceOf(ada.userId)).equals(0),
      { sellerFiat, sellerLedger, fiat: (await prisma.fiatTransaction.count()) - fiatRowsBefore, ledger: (await prisma.fiatBalanceHistory.count()) - ledgerRowsBefore });
    const sales = await prisma.cryptoTradeTransaction.findMany({ where: { type: 'SELL_CRYPTO', userId: { in: sellers.map((u) => u.userId) } } });
    check('B26: every sale row names its send, and sends at least what Quidax must receive (the sale_shape CHECK)', sales.length >= 10 && sales.every((t) => t.cryptoTransactionId && t.cryptoSendAmount.greaterThanOrEqualTo(t.cryptoAmount)), sales.length);
    let shapeRefused = false;
    try {
      await prisma.cryptoTradeTransaction.update({ where: { id: t1.id }, data: { cryptoSendAmount: '14' } });
    } catch { shapeRefused = true; }
    check('B26: the database refuses a sale that would send less than Quidax must receive', shapeRefused);

    // =================================================================================================================
    // B26.1: the B26 review (F1-F7) and the Lead's calls (B108, B109, B110)
    // =================================================================================================================
    const D2 = (v) => new Prisma.Decimal(v);
    const parkOpen = async () => {
      await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
      await prisma.cryptoTradeTransaction.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] }, needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    };
    const assetOf = (who) => prisma.cryptoWalletAsset.findFirstOrThrow({ where: { cryptoWalletId: who.wallet.id } });

    // ---- F1: the reviewer's sequence. The send's answer is lost; a day later OpenXSwitch has no record, so the
    // reconciler fails the send and the sale; then OpenXSwitch's verified answer says it was sent after all.
    await parkOpen();
    const fay = await seller('b261_fay', { balance: '50' });
    const lostSend = async (amount) => {
      await resetLimits();
      oxs.withdrawMode = 'timeout';
      const response = await sell(fay, { amount });
      oxs.withdrawMode = 'accept';
      const trade = await tradeOf(response);
      await prisma.cryptoTransaction.update({ where: { id: trade.cryptoTransactionId }, data: { createdAt: new Date(Date.now() - 25 * 60 * 60_000), nextReconcileAt: new Date(Date.now() - 60_000) } });
      return trade;
    };
    const tLost = await lostSend(20); // 21 held
    const tLost2 = await lostSend(10); // 11 held
    const evFail = notifyEvents.length;
    await reconciler.runOnce();
    const [tLostFailed, tLost2Failed] = await Promise.all([fresh(tLost), fresh(tLost2)]);
    check('B26.1 F1 setup: OpenXSwitch with no record of a day-old send, the reconciler fails the send and its sale (FAILED), releasing the hold',
      tLostFailed.saleState === 'FAILED' && tLostFailed.cryptoTransaction.status === 'failed' && tLost2Failed.saleState === 'FAILED' && (await held(fay)).equals(0),
      { states: [tLostFailed.saleState, tLost2Failed.saleState], sends: [tLostFailed.cryptoTransaction.status, tLost2Failed.cryptoTransaction.status] });
    const evLate = notifyEvents.length;
    const logsLate = capturedLogs.length;
    const late1 = await sendOutcome(tLostFailed, 'success', '29');
    const tReopened = await fresh(tLost);
    check('B26.1 F1: the send verified as sent after the sale failed reopens the sale (CRYPTO_SENT, status PENDING) and flags it sale-sent-after-failed; logged at error, never silent',
      late1.status === 200 && tReopened.saleState === 'CRYPTO_SENT' && tReopened.status === 'PENDING' && tReopened.needsReview && tReopened.reviewReason === 'sale-sent-after-failed'
      && capturedLogs.slice(logsLate).some((l) => l.startsWith('ERROR') && l.includes(`sale ${tLost.reference}`) && l.includes('sale-sent-after-failed')),
      { late1: late1.status, state: tReopened.saleState, reason: tReopened.reviewReason });
    check('B26.1 F1: the holds stay consistent: the send is settled (success, no hold), the balance is OpenXSwitch\'s verified one (29), and the customer gets no withdrawal notification for it',
      tReopened.cryptoTransaction.status === 'success' && (await held(fay)).equals(0) && (await assetOf(fay)).balance.equals(29)
      && !notifyEvents.slice(evLate).some((e) => e.cryptoTransactionId === tLost.cryptoTransactionId),
      { send: tReopened.cryptoTransaction.status, held: String(await held(fay)), balance: String((await assetOf(fay)).balance) });
    // B26.2 N3, reworded in B26.3 F2: the customer was told the sale failed (crypto.sell.failed, when the reconciler failed
    // it); the reopen tells them, once, that it is not over: a holding message that claims only what OpenXSwitch verified.
    let resumedContent = null;
    try { resumedContent = dist('services/notification/notification-content').tradeNotificationContent('crypto.sell.resumed', tReopened); } catch (error) { resumedContent = { error: String(error) }; }
    const kindsSince = (from, trade) => notifyEvents.slice(from).filter((e) => e.tradeId === trade.id).map((e) => e.kind);
    const failedThenLate = kindsSince(evFail, tLost);
    check('B26.3 F2 (N3): the customer hears "failed" exactly once when the reconciler fails the sale, then exactly one crypto.sell.resumed when the late verified send reopens it, and nothing else',
      JSON.stringify(failedThenLate) === JSON.stringify(['crypto.sell.failed', 'crypto.sell.resumed']) && notified(evFail, 'crypto.sell.failed', tLost) === 1 && notified(evLate, 'crypto.sell.failed', tLost) === 0,
      failedThenLate);
    const resumedBody = resumedContent?.body ?? '';
    check('B26.3 F2: the reopened-sale notice is a holding message: it says the earlier failure message is not the end, that the crypto was sent to our payout partner and that we are confirming the sale with them; it never says the crypto reached them, that the sale is going ahead, or that anything will be paid',
      resumedContent?.title === 'Update on your crypto sale' && resumedContent.push?.title === 'Update on your crypto sale' && resumedContent.metaData?.event === 'crypto.sell.resumed'
      && /told you earlier that your sale of .* failed/.test(resumedBody) && /was sent to our payout partner/.test(resumedBody) && /confirming the sale with them/.test(resumedBody) && /will update you/.test(resumedBody)
      && resumedBody.includes(`${tLost.cryptoAmount.toFixed()} USDT`) && !/reach|going ahead|ignore|paid|pay |payment|good news/i.test(`${resumedContent.title} ${resumedBody}`),
      resumedContent);
    const evLate2 = notifyEvents.length;
    await sendOutcome(tLost2Failed, 'success', '18');
    await sendOutcome(await fresh(tLost2), 'success', '18'); // the same verified answer delivered again
    check('B26.2 N3: the "going ahead" message is sent once per sale, even when the late send\'s answer is delivered twice',
      notified(evLate2, 'crypto.sell.resumed', tLost2) === 1, notifyEvents.slice(evLate2).filter((e) => e.tradeId === tLost2.id).map((e) => e.kind));
    // The requery: the flagged sale is still looked at. One Quidax has paid; one Quidax still holds past the attempt cap.
    sellOrder(tReopened, 'completed', { fiat_payout: { public_id: 'fp-f1', amount: tLost.fiatAmount.toFixed(), status: 'completed', currency: 'ngn', processor_fee: '50' } });
    sellOrder(await fresh(tLost2), 'pending');
    await prisma.cryptoTradeTransaction.update({ where: { id: tLost.id }, data: { createdAt: new Date(Date.now() - 20 * 60_000) } });
    await prisma.cryptoTradeTransaction.update({ where: { id: tLost2.id }, data: { createdAt: new Date(Date.now() - 2 * 60 * 60_000), reconcileAttempts: 11 } });
    const evF1Req = notifyEvents.length;
    const getsF1 = quidax.getCalls.length;
    const runF1 = await reconciler.runOnce();
    const [tPaidF1, tHeldF1] = await Promise.all([fresh(tLost), fresh(tLost2)]);
    check('B26.1 F1 requery: the reopened, flagged sale is re-fetched from Quidax and settled (PAID_OUT, notified once); the flag stays for the person',
      runF1.ran && tPaidF1.saleState === 'PAID_OUT' && tPaidF1.needsReview && tPaidF1.reviewReason === 'sale-sent-after-failed' && quidax.getCalls.slice(getsF1).some((c) => c.ref === tLost.sequenceId)
      && notified(evF1Req, 'crypto.sell.completed', tLost) === 1, { state: tPaidF1.saleState, reason: tPaidF1.reviewReason, run: runF1.sale });
    check('B26.1 F1 requery: one Quidax has not finished keeps being looked at with backoff, never capped (attempts 12, next look later), and keeps its reason',
      tHeldF1.saleState === 'CRYPTO_SENT' && tHeldF1.reviewReason === 'sale-sent-after-failed' && tHeldF1.reconcileAttempts === 12 && tHeldF1.nextReconcileAt.getTime() > Date.now()
      && quidax.getCalls.slice(getsF1).some((c) => c.ref === tLost2.sequenceId), { state: tHeldF1.saleState, reason: tHeldF1.reviewReason, attempts: tHeldF1.reconcileAttempts });
    // B26.3 F2: the reopened sale tLost2 (told "failed", then the holding message) is then ended by Quidax (account_expired).
    // The customer must hear it, once, through its own kind: crypto.sell.failed is already used up for this trade.
    sellOrder(await fresh(tLost2), 'account_expired');
    const evAfterResume = notifyEvents.length;
    const expiredHook = await quidaxWebhook(sellEvent(tLost2, 'sell_transaction.failed'));
    const tExpired = await fresh(tLost2);
    const afterResumeKey = `crypto.sell.failed_after_resume:${tLost2.id}`;
    const afterResumeRow = await waitFor(() => prisma.notification.findUnique({ where: { dedupeKey: afterResumeKey } }));
    check('B26.3 F2: a reopened sale that Quidax then ends (account_expired) moves to FAILED and the customer gets crypto.sell.failed_after_resume exactly once (in-app row written, "Crypto sale failed"); no second crypto.sell.failed',
      expiredHook.status === 200 && tExpired.saleState === 'FAILED' && tExpired.providerFinalStatus === 'account_expired' && tExpired.saleReopenedAt !== null && tExpired.needsReview
      && JSON.stringify(kindsSince(evAfterResume, tLost2)) === JSON.stringify(['crypto.sell.failed_after_resume'])
      // B27: worded neutrally (it can also follow OpenXSwitch contradicting itself), so it names no party.
      && afterResumeRow?.title === 'Crypto sale failed' && /^Your sale of 10 USDT could not be completed\. Our team is following up to return your USDT/.test(afterResumeRow?.body ?? '') && !/payout partner|Quidax|OpenXSwitch/i.test(afterResumeRow?.body ?? ''),
      { hook: expiredHook.status, state: tExpired.saleState, final: tExpired.providerFinalStatus, reopenedAt: tExpired.saleReopenedAt, kinds: kindsSince(evAfterResume, tLost2), row: afterResumeRow && { title: afterResumeRow.title, body: afterResumeRow.body } });
    // The same answer again: the identical webhook (a replay), then the same order re-fetched under another event name and
    // by the requery. Nothing more is sent.
    const evAgain = notifyEvents.length;
    await quidaxWebhook(sellEvent(tLost2, 'sell_transaction.failed'));
    await quidaxWebhook(sellEvent(tLost2, 'sell_transaction.processing'));
    await prisma.cryptoTradeTransaction.update({ where: { id: tLost2.id }, data: { nextReconcileAt: new Date(Date.now() - 60_000) } });
    await reconciler.runOnce();
    check('B26.3 F2: the same Quidax answer delivered again (replayed webhook, another event name, the requery) sends nothing more; one in-app row',
      kindsSince(evAgain, tLost2).length === 0 && (await prisma.notification.count({ where: { dedupeKey: afterResumeKey } })) === 1 && (await fresh(tLost2)).saleState === 'FAILED',
      kindsSince(evAgain, tLost2));
    // A sale that was never reopened still gets the plain crypto.sell.failed when Quidax fails it (the kind depends on the
    // reopen, not on the review flag).
    check('B26.3 F2: the kind is chosen from the reopen alone: FAILED after a reopen is failed_after_resume, FAILED without one is crypto.sell.failed, other moves are unchanged',
      sale.saleMoveNotificationKind?.('FAILED', new Date()) === 'crypto.sell.failed_after_resume' && sale.saleMoveNotificationKind?.('FAILED', null) === 'crypto.sell.failed'
      && sale.saleMoveNotificationKind?.('PAID_OUT', new Date()) === 'crypto.sell.completed' && sale.saleMoveNotificationKind?.('REFUNDED', new Date()) === 'crypto.sell.refunded'
      && sale.saleMoveNotificationKind?.('QUIDAX_RECEIVED', new Date()) === 'crypto.sell.processing' && sale.saleMoveNotificationKind?.('CRYPTO_SENT', new Date()) === undefined);
    // A FAILED that Quidax itself reported (cancelled) stands: the late send is flagged, not reopened.
    await resetLimits();
    const tCancel = await tradeOf(await sell(fay, { amount: 12 }));
    sellOrder(tCancel, 'cancelled');
    await quidaxWebhook(sellEvent(tCancel, 'sell_transaction.failed'));
    const cancelled = await fresh(tCancel);
    await sendOutcome(cancelled, 'success', '12');
    const tCancelAfter = await fresh(tCancel);
    check('B26.1 F1: a sale Quidax itself ended (cancelled) stays FAILED when its send is verified later; the flag becomes sale-sent-after-failed (overriding sale-failed-after-send)',
      cancelled.saleState === 'FAILED' && cancelled.reviewReason === 'sale-failed-after-send' && tCancelAfter.saleState === 'FAILED' && tCancelAfter.needsReview
      && tCancelAfter.reviewReason === 'sale-sent-after-failed' && tCancelAfter.cryptoTransaction.status === 'success', { before: cancelled.reviewReason, state: tCancelAfter.saleState, reason: tCancelAfter.reviewReason });

    // ---- B26.2 N4: whether Quidax EVER reported a final status is kept (providerFinalStatus, write-once); a later fetch that
    // answers something else (providerStatus, overwritten every time) never makes a Quidax-ended sale reopenable.
    const nan = await seller('b262_nan', { balance: '50' });
    await resetLimits();
    const tEnded = await tradeOf(await sell(nan, { amount: 12 }));
    sellOrder(tEnded, 'cancelled');
    await quidaxWebhook(sellEvent(tEnded, 'sell_transaction.failed'));
    const endedOnce = await fresh(tEnded);
    sellOrder(tEnded, 'pending'); // Quidax later answers a non-final status (undocumented, not ruled out)
    await quidaxWebhook(sellEvent(tEnded, 'sell_transaction.processing'));
    const endedThenPending = await fresh(tEnded);
    const evN4 = notifyEvents.length;
    await sendOutcome(endedThenPending, 'success', '37');
    const endedAfterSend = await fresh(tEnded);
    check('B26.2 N4: a sale Quidax ended (cancelled) and later answered "pending" for stays FAILED when its send is verified late: keyed on the first final status Quidax reported (kept), not the latest one (overwritten); flagged, and no "going ahead" message',
      endedOnce.saleState === 'FAILED' && endedOnce.providerFinalStatus === 'cancelled' && endedThenPending.providerStatus === 'pending' && endedThenPending.providerFinalStatus === 'cancelled'
      && endedAfterSend.saleState === 'FAILED' && endedAfterSend.reviewReason === 'sale-sent-after-failed' && endedAfterSend.cryptoTransaction.status === 'success'
      && notified(evN4, 'crypto.sell.resumed', tEnded) === 0,
      { first: endedOnce.providerFinalStatus, latest: endedThenPending.providerStatus, state: endedAfterSend.saleState, reason: endedAfterSend.reviewReason });
    // Another event name, so it is not a replay (receipts are per event and order); the facts come from the re-fetched order.
    check('B26.2 N4: the first final status stands (write-once): a later, different final answer does not replace it',
      await (async () => { sellOrder(tEnded, 'failed'); await quidaxWebhook(sellEvent(tEnded, 'sell_transaction.successful')); const t = await fresh(tEnded); return t.providerFinalStatus === 'cancelled' && t.providerStatus === 'failed'; })());

    // B26.3: providerFinalStatus is stored in the mapping's form (trimmed, lower case), whatever spelling reaches
    // applyQuidaxSaleRecord; and (N4) a fetched record that is not this sale's (saleOrderMismatch) never sets it.
    const saleDeps = { prisma, notifications: app.get(NotificationService), logger: new (require('@nestjs/common').Logger)('e2e-sale') };
    await resetLimits();
    const tSpelled = await tradeOf(await sell(nan, { amount: 11 }));
    const spelledRecord = { publicId: tSpelled.transactionId, merchantReference: tSpelled.sequenceId, mode: 'sell', status: '  Cancelled ', fromCurrency: 'usdt', toCurrency: 'ngn', fromAmount: tSpelled.cryptoAmount.toFixed(), toAmount: tSpelled.fiatAmount.toFixed(), errorMessage: null, cryptoDeposit: null, fiatPayout: null };
    let spelled = null;
    try { await sale.applyQuidaxSaleRecord(saleDeps, tSpelled, spelledRecord); spelled = await fresh(tSpelled); } catch (error) { spelled = { error: String(error) }; }
    check('B26.3: providerFinalStatus is stored trimmed and lower-cased, as mapQuidaxSellStatus reads it ("  Cancelled " -> "cancelled")',
      spelled?.saleState === 'FAILED' && spelled.providerFinalStatus === 'cancelled', { state: spelled?.saleState, final: spelled?.providerFinalStatus, error: spelled?.error });
    await resetLimits();
    const tOther = await tradeOf(await sell(nan, { amount: 13 }));
    const mismatches = [
      ['reference', { merchantReference: 'tcx-sell-someone-else' }], ['public-id', { publicId: 'qdx-someone-else' }], ['mode', { mode: 'buy' }],
      ['crypto-currency', { fromCurrency: 'btc' }], ['fiat-currency', { toCurrency: 'ghs' }], ['amount', { fromAmount: '13.5' }],
    ];
    const mismatchSeen = [];
    for (const [why, change] of mismatches) {
      for (const status of ['completed', 'failed', 'cancelled', 'refunded', 'account_expired']) {
        const record = { publicId: tOther.transactionId, merchantReference: tOther.sequenceId, mode: 'sell', status, fromCurrency: 'usdt', toCurrency: 'ngn', fromAmount: tOther.cryptoAmount.toFixed(), toAmount: tOther.fiatAmount.toFixed(), errorMessage: null, cryptoDeposit: null, fiatPayout: null, ...change };
        try { await sale.applyQuidaxSaleRecord(saleDeps, await fresh(tOther), record); } catch (error) { mismatchSeen.push({ why, status, error: String(error) }); }
        const row = await fresh(tOther);
        if (row.providerFinalStatus !== null || row.saleState !== 'SENDING') mismatchSeen.push({ why, status, final: row.providerFinalStatus, state: row.saleState });
      }
    }
    const tOtherAfter = await fresh(tOther);
    check('B26.3 N4: a fetched record that is not this sale\'s (each saleOrderMismatch reason, with every final status) never sets providerFinalStatus and never moves the sale; it is flagged provider-record-mismatch',
      mismatchSeen.length === 0 && tOtherAfter.providerFinalStatus === null && tOtherAfter.saleState === 'SENDING' && tOtherAfter.needsReview && tOtherAfter.reviewReason === 'provider-record-mismatch',
      { seen: mismatchSeen.slice(0, 5), final: tOtherAfter.providerFinalStatus, reason: tOtherAfter.reviewReason });

    // ---- F2 (with B114): a refusal after the Quidax order is placed never uses up the customer's key.
    let dupRefused = false;
    const dupRef = `tcx-sell-dup-${randomUUID()}`;
    await qdx.initiateSell({ amount: '1', token: 'USDT', currency: 'NGN', network: 'tron', merchantReference: dupRef, customer: { email: 'x@e2e.test', first_name: 'A', last_name: 'B' } });
    try { await qdx.initiateSell({ amount: '1', token: 'USDT', currency: 'NGN', network: 'tron', merchantReference: dupRef, customer: { email: 'x@e2e.test', first_name: 'A', last_name: 'B' } }); } catch (error) { dupRefused = error instanceof QuidaxRequestError; }
    check('B26.1 F2 (the e2e Quidax): a merchant reference used twice is refused, as a real provider would', dupRefused);
    const gus = await seller('b261_gus', { balance: '15.5' });
    const gusKey = randomUUID();
    const initsF2 = quidax.sellInits.length;
    const sendsF2 = oxs.withdrawCalls.length;
    const lib2 = app.get(OpenXSwitchClient, { strict: false });
    await resetLimits();
    const rShort = await sell(gus, { idempotencyKey: gusKey }); // 15.5 covers 15, not 15 + 1
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: gus.wallet.id }, data: { balance: '100' } });
    await resetLimits();
    let feeQuotes = 0;
    const rMoving = await withPatched(lib2, 'estimateWithdrawFee', async () => ({ fee: feeQuotes++ === 0 ? '1' : '1.2', token: 'USDT', feeInUSD: '1' }), () => sell(gus, { idempotencyKey: gusKey }));
    await resetLimits();
    const rOtherToken = await withPatched(lib2, 'estimateWithdrawFee', async () => ({ fee: '3', token: 'TRX', feeInUSD: '0.3' }), () => sell(gus, { idempotencyKey: gusKey }));
    quidax.accountNames.set(gus.account.accountNumber, 'Someone Else Entirely');
    await resetLimits();
    const rResolved = await sell(gus, { idempotencyKey: gusKey });
    quidax.accountNames.set(gus.account.accountNumber, 'OBI ADA');
    await resetLimits();
    const rQuidaxName = await withPatched(qdx, 'addOffRampBankAccount', RealQuidax.prototype.addOffRampBankAccount, () => withPatched(qdx.client, 'post', async () => { throw { status: 400, message: { status: 'bad_request', message: 'Name does not match', data: null } }; }, () => sell(gus, { idempotencyKey: gusKey })));
    await resetLimits();
    const rPrice = await sell(gus, { idempotencyKey: gusKey, minFiatAmount: '99999999' });
    const refusalsF2 = [rShort, rMoving, rOtherToken, rResolved, rQuidaxName, rPrice].map((r) => r.status);
    const nothingAfterRefusals = (await held(gus)).equals(0) && (await prisma.cryptoTradeTransaction.count({ where: { userId: gus.userId } })) === 0 && oxs.withdrawCalls.length === sendsF2;
    await resetLimits();
    const rRetry = await sell(gus, { idempotencyKey: gusKey });
    const tGus = await tradeOf(rRetry);
    const refsF2 = quidax.sellInits.slice(initsF2).map((i) => i.merchantReference);
    check('B26.1 F2: after each refusal that follows the Quidax order (fee shortfall 400, fee moving 503, fee in another token 400, Quidax name 400 twice, price floor 409), nothing is held or recorded and a retry with the SAME key goes through (201)',
      JSON.stringify(refusalsF2) === JSON.stringify([400, 503, 400, 400, 400, 409]) && nothingAfterRefusals && rRetry.status === 201 && (await held(gus)).equals(16),
      { refusals: refusalsF2, retry: rRetry.status, body: rRetry.body?.message });
    await resetLimits();
    const rReplay = await sell(gus, { idempotencyKey: gusKey });
    check('B26.1 F2: each attempt gave Quidax a fresh merchant reference (7 distinct); the sale stores its own attempt\'s as sequenceId and the key\'s hash as transactionGroupReference, and the key now replays it',
      refsF2.length === 7 && new Set(refsF2).size === 7 && refsF2.every((r) => /^tcx-sell-[0-9a-f]{32}$/.test(r)) && tGus?.sequenceId === refsF2.at(-1)
      && /^tcx-sell-[0-9a-f]{32}$/.test(tGus.transactionGroupReference ?? '') && tGus.transactionGroupReference !== tGus.sequenceId
      && rReplay.status === 201 && rReplay.body.data.reference === tGus.reference && quidax.sellInits.length === initsF2 + 7,
      { refs: refsF2.length, distinct: new Set(refsF2).size, sequenceId: tGus?.sequenceId, group: tGus?.transactionGroupReference });

    // ---- F3: price protection.
    const hal = await seller('b261_hal');
    const sendsF3 = oxs.withdrawCalls.length;
    await resetLimits();
    const tooLow = await sell(hal, { minFiatAmount: '23250.01' }); // the order pays 15 x 1550 = 23250
    const nothingF3 = (await held(hal)).equals(0) && (await prisma.cryptoTradeTransaction.count({ where: { userId: hal.userId } })) === 0 && oxs.withdrawCalls.length === sendsF3;
    check('B26.1 F3: a sale Quidax prices below the customer\'s minFiatAmount is refused (409, says the price moved) before anything is held, recorded or sent',
      tooLow.status === 409 && /price moved/.test(tooLow.body.message) && /23250\.00 NGN/.test(tooLow.body.message) && nothingF3, tooLow.body);
    await resetLimits();
    const atFloor = await sell(hal, { minFiatAmount: '23250' });
    const badMins = [];
    for (const minFiatAmount of ['1e5', '0', '12.345', '-5', ' 100', '']) { await resetLimits(); badMins.push((await sell(hal, { minFiatAmount })).status); }
    await resetLimits();
    const numericMin = await sell(hal, { minFiatAmount: 100 });
    check('B26.1 F3: a payout exactly at the minimum goes through (201); a minFiatAmount that is not a plain decimal string with at most 2 places is refused by validation (422), and zero by the service (400)',
      atFloor.status === 201 && JSON.stringify(badMins) === JSON.stringify([422, 400, 422, 422, 422, 422]) && numericMin.status === 422, { atFloor: atFloor.status, badMins, numeric: numericMin.status });

    // ---- B109: the sell quote is Quidax's non-binding price; no order is placed.
    const jo = await seller('b261_jo');
    const initsQ = quidax.sellInits.length;
    const quoteRowsQ = await prisma.quidaxRampQuote.count();
    const quoteCallsQ = quidax.sellQuoteCalls.length;
    const sq = await api('GET', '/crypto/trade-quote?action=sell&token=USDT&network=tron&amount=15', { token: jo.token });
    const qCall = quidax.sellQuoteCalls[quoteCallsQ];
    check('B26.1 B109: a sell quote places no Quidax order and stores no quote row; it asks GET purchase_quotes/sell (usdt, ngn, 15, trc20) with the private key',
      sq.status === 200 && quidax.sellInits.length === initsQ && (await prisma.quidaxRampQuote.count()) === quoteRowsQ && quidax.sellQuoteCalls.length === quoteCallsQ + 1
      && qCall?.token === 'usdt' && qCall.currency === 'ngn' && qCall.token_amount === '15' && qCall.token_network === 'trc20' && qCall.privateKey === SECRETS.quidaxPrivateKey,
      { status: sq.status, body: sq.body, call: qCall, inits: quidax.sellInits.length - initsQ });
    check('B26.1 B109: the sell quote is marked indicative, keeps every field (rateId and merchantReference null: no order), and reports the 1.5% tolerance and the floor (23200 x 0.985 = 22852.00)',
      sq.body?.data?.indicative === true && sq.body.data.priceTolerancePercent === '1.5' && sq.body.data.minFiatAmount === '22852.00' && sq.body.data.fiatAmountExact === '23200'
      && sq.body.data.fiatAmount === 23200 && sq.body.data.cryptoAmountExact === '15' && sq.body.data.netReceived === 23200 && sq.body.data.rateId === null && sq.body.data.merchantReference === null,
      sq.body?.data);
    await resetLimits();
    const fromQuote = await sell(jo, { minFiatAmount: sq.body?.data?.minFiatAmount });
    quidax.sellQuoteAnswer = { status: 'ok', message: 'ok', data: { fee: '50', to_amount: 'abc' } };
    const unreadableQuote = await api('GET', '/crypto/trade-quote?action=sell&token=USDT&network=tron&amount=15', { token: jo.token });
    quidax.sellQuoteAnswer = null;
    check('B26.1 B109 + F3: a sale sent with the quote\'s minFiatAmount goes through (201); an unreadable Quidax quote is a 502',
      fromQuote.status === 201 && unreadableQuote.status === 502, { fromQuote: fromQuote.body?.message, unreadable: unreadableQuote.status });

    // ---- F5: a fee estimate that does not name its token is unreadable, never taken as the sold token.
    const noTokenUnits = [null, undefined, '', '  ', 7].map((feeToken) => { try { return sale.grossUpForNetworkFee({ amount: D2(15), fee: '1', feeToken, token: 'USDT', decimals: 6 }).reason ?? 'ok'; } catch (error) { return `threw ${error.name}`; } });
    await resetLimits();
    const sendsF5 = oxs.withdrawCalls.length;
    const noTokenSale = await withPatched(lib2, 'estimateWithdrawFee', async () => ({ fee: '1', feeInUSD: '1' }), () => sell(hal));
    check('B26.1 F5: a fee estimate with no token (null, missing, blank, not text) is fee-unreadable; the sale is refused (400) and nothing is sent',
      noTokenUnits.every((r) => r === 'fee-unreadable') && noTokenSale.status === 400 && /cannot price the network fee/.test(noTokenSale.body.message) && oxs.withdrawCalls.length === sendsF5,
      { noTokenUnits, sale: noTokenSale.body });

    // ---- F6: the available balance is exact at Decimal(38,18), as the gross-up is.
    const { CryptoService: CryptoServiceF6 } = dist('modules/crypto/crypto.service');
    const cryptoSvc = app.get(CryptoServiceF6, { strict: false });
    const exactAvail = await cryptoSvc.availableBalance(prisma, gus.wallet.id, D2('100000000000000.000000000000000002'), 'USDT'); // gus holds 16
    const exactNone = await cryptoSvc.availableBalance(prisma, hal.wallet.id, D2('12345.123456789012345678'), 'USDT'); // hal holds 16 (atFloor)
    check('B26.1 F6: available = balance - holds exactly beyond 20 significant digits (100000000000000.000000000000000002 - 16; 12345.123456789012345678 - 16)',
      exactAvail.toFixed() === '99999999999984.000000000000000002' && exactNone.toFixed() === '12329.123456789012345678', { exactAvail: exactAvail.toFixed(), exactNone: exactNone.toFixed() });

    // ---- F7: a malformed Quidax answer (a field that is not text) is a 502, never a 500, and nothing is sent.
    const kim = await seller('b261_kim');
    const sendsF7 = oxs.withdrawCalls.length;
    const realInitiateSell = qdx.initiateSell;
    await resetLimits();
    const badInit = await withPatched(qdx, 'initiateSell', async (input) => { const answer = await realInitiateSell(input); return { ...answer, data: { ...answer.data, from_currency: 7 } }; }, () => sell(kim));
    await resetLimits();
    const badAttach = await withPatched(qdx, 'addOffRampBankAccount', async (ref, bankCode, accountNumber) => ({ status: 'ok', message: 'ok', data: { public_id: `acct-${ref}`, status: 'active', metadata: { account_number: accountNumber, bank_code: bankCode, account_name: { first: 'Ada' } } } }), () => sell(kim));
    await resetLimits();
    quidax.sellConfirm = { address: 1234567890123 };
    const badDeposit = await sell(kim);
    quidax.sellConfirm = { currency: ['usdt'] };
    await resetLimits();
    const badCurrency = await sell(kim);
    quidax.sellConfirm = null;
    const statusesF7 = [badInit, badAttach, badDeposit, badCurrency].map((r) => r.status);
    check('B26.1 F7: a Quidax answer with a non-text currency, account name, deposit address or deposit currency is a 502 (not a 500); nothing is held, recorded or sent',
      statusesF7.every((st) => st === 502) && (await held(kim)).equals(0) && (await prisma.cryptoTradeTransaction.count({ where: { userId: kim.userId } })) === 0 && oxs.withdrawCalls.length === sendsF7,
      statusesF7);

    // ---- B108: selling is off unless an admin turns it on.
    const b108 = await prisma.tradeableAsset.create({ data: { symbol: 'B108X', name: 'B108 default', blockchains: { create: [{ blockchain: 'tron', displayName: 'Tron' }] } } });
    const [rawB108] = await prisma.$queryRaw`INSERT INTO tradeable_assets (id, symbol, name) VALUES (${randomUUID()}::uuid, 'B108Y', 'B108 raw') RETURNING sell_enabled, buy_enabled`;
    await resetLimits();
    const sellB108 = await sell(hal, { token: 'B108X' });
    await prisma.tradeableAssetBlockchain.deleteMany({ where: { tradeableAssetId: b108.id } });
    await prisma.tradeableAsset.deleteMany({ where: { symbol: { in: ['B108X', 'B108Y'] } } });
    check('B26.1 B108: a tradeable asset created without the flag cannot be sold (sellEnabled false, by Prisma and by the database default; buying stays on by default); selling it is a 400',
      b108.sellEnabled === false && b108.buyEnabled === true && rawB108?.sell_enabled === false && rawB108?.buy_enabled === true && sellB108.status === 400 && /not available to sell/.test(sellB108.body.message),
      { prisma: b108.sellEnabled, raw: rawB108, sale: sellB108.body });

    // ---- B110: fiat payout accounts are in the verified (KYC) name, by the same rule as sales.
    const addBank = (who, accountNumber, accountName = 'Typed Name') => api('POST', '/profile/bank-account', { token: who.token, body: { bankCode: '058', bankName: 'Test Bank', accountNumber, accountName, currency: 'NGN' } });
    const lee = await signUpAndIn('b261_lee', 'ng_ngn');
    flw.accountNames.set('3100000001', 'ADE LEE');
    const leeUnverified = await addBank(lee, '3100000001', 'ADE LEE');
    await prisma.userProfile.update({ where: { userId: lee.userId }, data: { identityVerified: true, ...kycNameColsOf('Lee Ade') } });
    const leeOwn = await addBank(lee, '3100000001', 'anything typed');
    flw.accountNames.set('3100000002', 'Someone Else');
    const leeOther = await addBank(lee, '3100000002', 'Someone Else');
    flw.accountNames.set('3100000003', 'Lee Ade Ventures');
    const leeBusiness = await addBank(lee, '3100000003', 'Lee Ade Ventures');
    check('B26.1 B110: adding a bank account needs a verified identity (400); one the bank names in the KYC name (any order) is added under the bank\'s name, whatever was typed (201)',
      leeUnverified.status === 400 && /Verify your identity/.test(leeUnverified.body.message) && leeOwn.status === 201 && leeOwn.body.data?.accountName === 'ADE LEE',
      { unverified: leeUnverified.body, own: leeOwn.body });
    check('B26.1 B110: an account the bank names otherwise, or a business name around the KYC name, is refused (400) even when the typed name matches the bank\'s, and the bank\'s name is not echoed back',
      leeOther.status === 400 && /does not match your verified name/.test(leeOther.body.message) && !JSON.stringify(leeOther.body).includes('Someone')
      && leeBusiness.status === 400 && !JSON.stringify(leeBusiness.body).includes('Ventures') && (await prisma.payoutAccount.count({ where: { userId: lee.userId } })) === 1,
      { other: leeOther.body, business: leeBusiness.body });
    const leeActivity = await prisma.userAuditLog.findFirst({ where: { userId: lee.userId, action: 'PAYOUT_ACCOUNT_ADDED' }, orderBy: { createdAt: 'desc' } });
    check('B26.1 B110: the activity log names the added account masked, never the full number', leeActivity && !leeActivity.description.includes('3100000001') && leeActivity.description.includes('0001'), leeActivity?.description);
    const nia = await signUpAndIn('b261_nia', 'ng_ngn');
    await prisma.userProfile.update({ where: { userId: nia.userId }, data: { identityVerified: true, ...kycNameColsOf('张伟 李娜') } });
    flw.accountNames.set('3100000004', '张伟 李娜');
    const niaNonLatin = await addBank(nia, '3100000004', '张伟 李娜');
    check('B26.1 B110: a non-Latin verified name never matches (fail closed), even against the identical bank name', niaNonLatin.status === 400 && /does not match your verified name/.test(niaNonLatin.body.message), niaNonLatin.body);
    // Withdrawals: an account added before the rule, in another name, is not paid; the customer's own one is.
    const ola = await signUpAndIn('b261_ola', 'ng_ngn');
    const olaOwn = await addPayoutAccount(ola.userId); // 'E2E Tester', and the verified name 'E2E Tester'
    const methodB110 = await prisma.paymentMethod.findFirstOrThrow();
    const olaLegacy = await prisma.payoutAccount.create({ data: { userId: ola.userId, paymentMethodId: methodB110.id, accountName: 'Somebody Else', accountNumber: '3100000005', bankName: 'Test Bank', bankCode: '058', currencyCode: 'NGN', countryCode: 'NG', isVerified: true, isDefault: false } });
    await deposit(ola.email, 5000);
    const olaBalance = await balanceOf(ola.userId);
    flw.payoutMode = 'accept';
    const payoutsB110 = flw.payoutCalls.length;
    await resetLimits();
    const toLegacy = await api('POST', '/pay/withdraw', { token: ola.token, body: { amount: '1000', payoutAccountId: olaLegacy.id, pin: PIN } });
    const legacyNothing = (await balanceOf(ola.userId)).equals(olaBalance) && flw.payoutCalls.length === payoutsB110 && (await prisma.fiatTransaction.count({ where: { userId: ola.userId, type: 'WITHDRAW' } })) === 0;
    await resetLimits();
    const toOwn = await api('POST', '/pay/withdraw', { token: ola.token, body: { amount: '1000', payoutAccountId: olaOwn.id, pin: PIN } });
    await prisma.userProfile.update({ where: { userId: ola.userId }, data: NO_KYC_NAME });
    await resetLimits();
    const noName = await api('POST', '/pay/withdraw', { token: ola.token, body: { amount: '1000', payoutAccountId: olaOwn.id, pin: PIN } });
    check('B26.1 B110: a bank withdrawal to an account not in the verified name (added before the rule) is refused (400) before any debit or payout; to the customer\'s own account it goes through; with no verified name it is refused',
      toLegacy.status === 400 && /does not match your verified name/.test(toLegacy.body.message) && legacyNothing && (toOwn.status === 201 || toOwn.status === 200)
      && noName.status === 400 && /Verify your identity/.test(noName.body.message), { legacy: toLegacy.body, own: toOwn.status, noName: noName.body });
    await prisma.fiatTransaction.updateMany({ where: { userId: ola.userId, type: 'WITHDRAW', status: { in: ['PENDING', 'PROCESSING'] } }, data: { needsReview: true, reviewReason: 'e2e-parked' } });

    // ---- B26.2 N1, end to end: Dojah's record TUNDE | ADEWALE | OKAFOR is stored whole, so the common surname-first bank
    // layout ("OKAFOR, TUNDE ADEWALE") is accepted for a new account and a bank withdrawal; other names stay refused.
    const tun = await signUpAndIn('b262_tun', 'ng_ngn');
    await prisma.user.update({ where: { id: tun.userId }, data: { fullName: 'Tunde Okafor', firstName: 'Tunde', lastName: 'Okafor' } });
    dojahEntity = kycRecord(tun, { name: ['TUNDE', 'ADEWALE', 'OKAFOR'] });
    const tunKyc = await kycWebhook(tun);
    const tunProfile = await kycProfile(tun);
    flw.accountNames.set('3100000021', 'OKAFOR, TUNDE ADEWALE');
    const tunOwn = await addBank(tun, '3100000021', 'Tunde Okafor');
    flw.accountNames.set('3100000022', 'OKAFOR TUNDE BOLA');
    const tunOtherMiddle = await addBank(tun, '3100000022', 'OKAFOR TUNDE BOLA');
    flw.accountNames.set('3100000023', 'OKAFOR CHUKWUMA');
    const tunFather = await addBank(tun, '3100000023', 'OKAFOR CHUKWUMA');
    flw.accountNames.set('3100000024', 'NGOZI ADEWALE OKAFOR');
    const tunSister = await addBank(tun, '3100000024', 'NGOZI ADEWALE OKAFOR');
    check('B26.2 N1: after Dojah verifies TUNDE | ADEWALE | OKAFOR, the bank account "OKAFOR, TUNDE ADEWALE" is added (201); a different middle name, the father\'s and the sister\'s accounts are refused (400)',
      tunKyc.status === 200 && tunProfile.identityVerified && tunProfile.identityVerifiedName === 'TUNDE ADEWALE OKAFOR' && tunOwn.status === 201
      && [tunOtherMiddle, tunFather, tunSister].every((r) => r.status === 400 && /does not match your verified name/.test(r.body.message))
      && (await prisma.payoutAccount.count({ where: { userId: tun.userId } })) === 1,
      { kyc: tunKyc.status, name: tunProfile.identityVerifiedName, own: tunOwn.body, refused: [tunOtherMiddle, tunFather, tunSister].map((r) => r.status) });
    // B26.3 F1 and F3 over HTTP: the father's surname-first account, and the own name plus a non-Latin word, are refused.
    flw.accountNames.set('3100000025', 'OKAFOR ADEWALE TUNDE');
    const tunFatherReversed = await addBank(tun, '3100000025', 'OKAFOR ADEWALE TUNDE');
    flw.accountNames.set('3100000026', 'OKAFOR, TUNDE ADEWALE ВЕНЧУРС');
    const tunNonLatin = await addBank(tun, '3100000026', 'Tunde Okafor');
    check('B26.3 F1 + F3: adding the father\'s account "OKAFOR ADEWALE TUNDE" and the account "OKAFOR, TUNDE ADEWALE ВЕНЧУРС" is refused (400) for KYC TUNDE | ADEWALE | OKAFOR; nothing is stored',
      [tunFatherReversed, tunNonLatin].every((r) => r.status === 400 && /does not match your verified name/.test(r.body.message)) && (await prisma.payoutAccount.count({ where: { userId: tun.userId } })) === 1,
      [tunFatherReversed, tunNonLatin].map((r) => [r.status, r.body?.message]));
    await deposit(tun.email, 5000);
    flw.payoutMode = 'accept';
    await resetLimits();
    const tunPayouts = flw.payoutCalls.length;
    const tunWithdraw = await api('POST', '/pay/withdraw', { token: tun.token, body: { amount: '1000', payoutAccountId: tunOwn.body.data?.id ?? '-', pin: PIN } });
    check('B26.2 N1: a bank withdrawal to the surname-first account "OKAFOR, TUNDE ADEWALE" goes through (the B26.1 regression refused it)',
      (tunWithdraw.status === 201 || tunWithdraw.status === 200) && flw.payoutCalls.length === tunPayouts + 1, tunWithdraw.body);
    await prisma.fiatTransaction.updateMany({ where: { userId: tun.userId, type: 'WITHDRAW', status: { in: ['PENDING', 'PROCESSING'] } }, data: { needsReview: true, reviewReason: 'e2e-parked' } });

    // ---- B26.2 N1 (d): Quidax gets the first and last names from Dojah's parts, never from splitting the display name.
    await parkOpen();
    const mjo = await seller('b262_mjo', { kycName: ['Mary Jane', 'Ngozi', 'Okafor Bello'], accountName: 'OKAFOR BELLO, MARY JANE NGOZI', balance: '50' });
    await resetLimits();
    const initsMjo = quidax.sellInits.length;
    const mjoSale = await sell(mjo, { amount: 12 });
    const mjoInit = quidax.sellInits.slice(initsMjo);
    check('B26.2 N1: a sale to the surname-first account "OKAFOR BELLO, MARY JANE NGOZI" goes through, and Quidax is given first name "Mary Jane" and last name "Okafor Bello" (the parts), not a split of "Mary Jane Ngozi Okafor Bello"',
      mjoSale.status === 201 && mjoInit.length === 1 && mjoInit[0].customer.first_name === 'Mary Jane' && mjoInit[0].customer.last_name === 'Okafor Bello',
      { sale: mjoSale.status, body: mjoSale.status === 201 ? undefined : mjoSale.body, customer: mjoInit[0]?.customer });

    // ---- B26.2 N1 (c): a display name without parts cannot be stored, and if one were read it fails closed.
    const nameUtil = dist('utils/name-match.util');
    // Refused BY THE CHECK: SQLSTATE 23514 naming user_profiles_verified_name_parts_check (the pg adapter's error cause).
    // Any other error (a bad column, a type error) or no error at all is not a refusal by the constraint.
    const dbWrite = async (data) => {
      try { await prisma.userProfile.update({ where: { userId: tun.userId }, data }); return 'ok'; } catch (error) {
        const cause = error?.cause;
        return cause?.code === '23514' && String(cause?.message ?? '').includes('"user_profiles_verified_name_parts_check"') ? 'check' : 'other';
      }
    };
    const dbRefuses = async (data) => (await dbWrite(data)) === 'check';
    const refusedNoParts = await dbRefuses({ ...NO_KYC_NAME, identityVerifiedName: 'Tunde Okafor' });
    const refusedDrift = await dbRefuses({ ...kycNameCols('TUNDE', 'ADEWALE', 'OKAFOR'), identityVerifiedName: 'TUNDE OKAFOR' });
    const refusedNoLast = await dbRefuses({ ...kycNameCols('TUNDE', null, 'OKAFOR'), identityVerifiedLastName: null });
    const refusedBlankMiddle = await dbRefuses({ ...kycNameCols('TUNDE', null, 'OKAFOR'), identityVerifiedMiddleName: ' ', identityVerifiedName: 'TUNDE   OKAFOR' });
    const readNoParts = nameUtil.readStoredVerifiedName?.({ ...NO_KYC_NAME, identityVerifiedName: 'Tunde Okafor' });
    const readDrift = nameUtil.readStoredVerifiedName?.({ ...kycNameCols('TUNDE', 'ADEWALE', 'OKAFOR'), identityVerifiedName: 'TUNDE OKAFOR' });
    const readNone = nameUtil.readStoredVerifiedName?.(NO_KYC_NAME);
    const allowsValid = [await dbWrite(kycNameCols('TUNDE', 'ADEWALE', 'OKAFOR')), await dbWrite(NO_KYC_NAME), await dbWrite(kycNameCols('TUNDE', 'ADEWALE', 'OKAFOR'))].every((r) => r === 'ok');
    const otherErrorIsNotARefusal = (await dbWrite({ identityVerifiedName: 12 })) === 'other';
    check('B26.3 F4: the refusal checks count only the CHECK itself (SQLSTATE 23514 naming user_profiles_verified_name_parts_check): valid writes pass, and another kind of error is not counted as a refusal',
      allowsValid && otherErrorIsNotARefusal, { allowsValid, otherErrorIsNotARefusal });
    check('B26.2 N1: the database refuses a verified name without its parts, one that differs from its parts, a missing last name and a blank middle name (user_profiles_verified_name_parts_check); the reader fails closed on both shapes (unreadable, never split)',
      refusedNoParts && refusedDrift && refusedNoLast && refusedBlankMiddle && readNoParts?.kind === 'unreadable' && readDrift?.kind === 'unreadable' && readNone?.kind === 'none',
      { refusedNoParts, refusedDrift, refusedNoLast, refusedBlankMiddle, readNoParts, readDrift, readNone });
    quidax.sellOrders.clear();
  });

  await section('B27: buys deliver only to the buyer\'s own wallet (B97, D-014)', async () => {
    await resetLimits();
    const kim = await signUpAndIn('kim_b27e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const victim = await signUpAndIn('vic_b27e2e', 'ng_ngn');
    const victimWallet = await prisma.cryptoWallet.create({ data: { userId: victim.userId, refId: 'ref-vic', walletId: `oxs-wallet-vic-${randomUUID()}`, chain: 'tron', protocol: 'TRC20', address: 'TVictimOwnTronAddressB27e2e000001' } });
    const buy = (extra = {}, idempotencyKey = randomUUID()) => api('POST', '/crypto/buy', { token: kim.token, body: { idempotencyKey, amount: 5000, token: 'USDT', network: 'tron', pin: PIN, ...extra } });
    const kimTrades = () => prisma.cryptoTradeTransaction.findMany({ where: { userId: kim.userId, type: 'BUY_CRYPTO' }, orderBy: { createdAt: 'asc' } });

    const initsBefore = quidax.buyInits.length;
    const plain = await buy();
    const kimWallet = await prisma.cryptoWallet.findFirst({ where: { userId: kim.userId, chain: 'tron' } });
    const placed = quidax.buyInits.slice(initsBefore);
    const [firstTrade] = await kimTrades();
    check('B97: a buy with no destination is placed for the buyer\'s own wallet on that chain, found by user id (created on first use); the order and the stored trade carry its address',
      plain.status === 201 && kimWallet && kimWallet.address && placed.length === 1 && placed[0].walletAddress === kimWallet.address && firstTrade?.walletAddress === kimWallet.address,
      { status: plain.status, body: plain.body, wallet: kimWallet?.address, placed: placed.map((i) => i.walletAddress), stored: firstTrade?.walletAddress });

    const refusals = [
      ['another customer\'s wallet address', { walletAddress: victimWallet.address }],
      ['an outside address', { walletAddress: 'TOutsideAddressNobodyOwnsB27e2e00' }],
      ['the buyer\'s own address in another case (Tron is case-sensitive)', { walletAddress: kimWallet.address.toLowerCase() }],
    ];
    for (const [label, extra] of refusals) {
      const initiateBefore = quidax.initiateCalls;
      const tradesBefore = (await kimTrades()).length;
      const refused = await buy(extra);
      check(`B97: a buy naming ${label} is refused (400) before any Quidax order is placed, and nothing is stored`,
        refused.status === 400 && /delivered to your own TenCoinX wallet/.test(refused.body.message) && quidax.initiateCalls === initiateBefore && (await kimTrades()).length === tradesBefore,
        { status: refused.status, body: refused.body, initiated: quidax.initiateCalls - initiateBefore });
    }
    const initiateBeforeId = quidax.initiateCalls;
    const byWalletId = await buy({ walletId: victimWallet.id });
    check('B97: a buy naming another customer\'s wallet id is refused (422, an unknown field) and no order is placed',
      byWalletId.status === 422 && /walletId should not exist/.test(JSON.stringify(byWalletId.body)) && quidax.initiateCalls === initiateBeforeId, { status: byWalletId.status, body: byWalletId.body });
    const victimAddressUsed = quidax.buyInits.some((i) => i.walletAddress === victimWallet.address)
      || (await prisma.cryptoTradeTransaction.count({ where: { walletAddress: victimWallet.address, type: 'BUY_CRYPTO' } })) > 0
      || (await prisma.quidaxRampQuote.count({ where: { walletAddress: victimWallet.address } })) > 0;
    check('B97: the other customer\'s address never reached Quidax, a trade or a stored quote', !victimAddressUsed);

    // B27.1: each request's own orders, counted, so a check never reads an order some other request placed.
    const ordersOf = async (request) => {
      const before = quidax.buyInits.length;
      const response = await request();
      return { response, orders: quidax.buyInits.slice(before) };
    };
    const own = await ordersOf(() => buy({ walletAddress: `  ${kimWallet.address} ` }));
    const empty = await ordersOf(() => buy({ walletAddress: '' }));
    check('B97: an old client that sends the buyer\'s own address (spaces ignored), or an empty one, still buys: exactly one order each, delivered to that wallet',
      own.response.status === 201 && own.orders.length === 1 && own.orders[0].walletAddress === kimWallet.address
      && empty.response.status === 201 && empty.orders.length === 1 && empty.orders[0].walletAddress === kimWallet.address,
      { own: own.response.status, empty: empty.response.status, ownOrders: own.orders.length, emptyOrders: empty.orders.length, ownBody: own.response.body, emptyBody: empty.response.body });

    const quoted = await ordersOf(() => api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=7000&currency=NGN', { token: kim.token }));
    check('B97: a buy quote places exactly one order, priced for the buyer\'s own wallet', quoted.response.status === 200 && quoted.orders.length === 1 && quoted.orders[0].walletAddress === kimWallet.address, { status: quoted.response.status, orders: quoted.orders.length });

    const evm = '0x52908400098527886E0F7030069857D2E4169EE7';
    const { isOwnWalletAddress = () => null } = optionalDist('modules/crypto/lib/buy-destination');
    check('B97: isOwnWalletAddress: EVM hex ignores case (checksum), other formats match exactly, blanks never match',
      isOwnWalletAddress(evm.toLowerCase(), evm) && isOwnWalletAddress(` ${evm} `, evm) && !isOwnWalletAddress(evm.replace('7030', '7031'), evm)
      && isOwnWalletAddress('TAbcDEF', 'TAbcDEF') && !isOwnWalletAddress('tabcdef', 'TAbcDEF') && !isOwnWalletAddress('', '') && !isOwnWalletAddress('  ', 'TAbc'));
  });

  await section('B27: no crypto sell fee (B111, D-014); network fee and price floor unchanged', async () => {
    const settings = app.get(PlatformSettingsService);
    // B27.1: put back exactly what the row held before this section, whatever that was.
    const savedFees = await prisma.platformSetting.findUniqueOrThrow({ where: { key: 'default' }, select: { cryptoSellFeePercent: true, cryptoBuyFeePercent: true } });
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { cryptoSellFeePercent: 5, cryptoBuyFeePercent: 1 } });
    settings.cache = null;
    try {
      const stored = (await api('GET', '/rates/NGN')).body?.data;
      const rates = await api('GET', '/crypto/trade-rates', { token: alice.token });
      check('B111: with a 5% sell fee in the settings row, the trade sell rate is the market rate as is (the buy fee still applies)',
        rates.status === 200 && Number(stored?.sell) === 1580.25 && rates.body.data.sell === 1580.25 && Math.abs(rates.body.data.buy - 1600.5 * 1.01) < 1e-9,
        { stored, rates: rates.body });
      const overview = await api('GET', '/user/overview', { token: alice.token });
      check('B111: the home overview sell rate carries no sell fee', overview.status === 200 && overview.body.data.exchangeRate?.sell === 1580.25, overview.body?.data?.exchangeRate);
      const platform = await api('GET', '/platform/settings');
      check('B111: the public settings report cryptoSellFeePercent 0 whatever the row holds (field kept for shipped apps); the buy fee is unchanged',
        platform.status === 200 && platform.body.data.cryptoSellFeePercent === 0 && platform.body.data.cryptoBuyFeePercent === 1, platform.body?.data);
      const quote = await api('GET', '/crypto/trade-quote?action=sell&token=USDT&network=tron&amount=10', { token: alice.token });
      check('B111: the sell quote is Quidax\'s payout as is (10 x 1550 - 50), and minFiatAmount is that less exactly 1.5%, rounded down',
        quote.status === 200 && quote.body.data.fiatAmountExact === '15450' && quote.body.data.minFiatAmount === '15218.25' && quote.body.data.priceTolerancePercent === '1.5',
        quote.body);
      // B27.1: the sell fee in effect in the row the app reads (getRecord, uncached), and the rate the client gets is the
      // market sell rate, exactly. On a build that still applied the fee (1a1e521) the rate is 7.5% lower.
      await prisma.platformSetting.update({ where: { key: 'default' }, data: { cryptoSellFeePercent: 7.5 } });
      settings.cache = null;
      const rowFee = (await settings.getRecord()).cryptoSellFeePercent;
      const marketSell = Number((await api('GET', '/rates/NGN')).body?.data?.sell);
      settings.cache = null;
      const clientRates = await api('GET', '/crypto/trade-rates', { token: alice.token });
      const clientOverview = await api('GET', '/user/overview', { token: alice.token });
      check('B111 (B27.1): with crypto_sell_fee_percent 7.5 in the settings row the app reads, the sell rate the client gets (trade rates and home overview) equals the market sell rate exactly',
        String(rowFee) === '7.5' && Number.isFinite(marketSell) && marketSell > 0
        && clientRates.status === 200 && clientRates.body.data.sell === marketSell && clientOverview.status === 200 && clientOverview.body.data.exchangeRate?.sell === marketSell,
        { rowFee: String(rowFee), market: marketSell, rates: clientRates.body?.data?.sell, overview: clientOverview.body?.data?.exchangeRate?.sell });
    } finally {
      await prisma.platformSetting.update({ where: { key: 'default' }, data: savedFees });
      settings.cache = null;
    }
    const restoredFees = await prisma.platformSetting.findUniqueOrThrow({ where: { key: 'default' }, select: { cryptoSellFeePercent: true, cryptoBuyFeePercent: true } });
    check('B111 (B27.1): the fees the row held before this section are restored exactly',
      restoredFees.cryptoSellFeePercent.equals(savedFees.cryptoSellFeePercent) && restoredFees.cryptoBuyFeePercent.equals(savedFees.cryptoBuyFeePercent),
      { before: { sell: String(savedFees.cryptoSellFeePercent), buy: String(savedFees.cryptoBuyFeePercent) }, after: { sell: String(restoredFees.cryptoSellFeePercent), buy: String(restoredFees.cryptoBuyFeePercent) } });
    const sales = await prisma.cryptoTradeTransaction.findMany({ where: { type: 'SELL_CRYPTO' }, select: { fee: true, platformFee: true, platformFeeUSD: true, networkFee: true } });
    check('B111: every recorded sale stores 0 platform fee and 0 fee; the network fee is still recorded',
      sales.length > 0 && sales.every((t) => t.fee.isZero() && t.platformFee.isZero() && t.platformFeeUSD.isZero()) && sales.some((t) => t.networkFee.greaterThan(0)),
      sales.slice(0, 5).map((t) => ({ fee: String(t.fee), platformFee: String(t.platformFee), networkFee: String(t.networkFee) })));
    const column = await prisma.$queryRaw`SELECT column_default FROM information_schema.columns WHERE table_name = 'platform_settings' AND column_name = 'crypto_sell_fee_percent'`;
    check('B111: the crypto_sell_fee_percent column is kept, defaulting to 0', column.length === 1 && /^0(\.0+)?$/.test(String(column[0].column_default)), column);
  });

  await section('B27: Quidax\'s own text never reaches the client (B130)', async () => {
    const { QuidaxService: RealQuidax, QUIDAX_CLIENT_ERROR_MESSAGE } = dist('services/quidax/quidax.service');
    const qdx = app.get(QuidaxService);
    await resetLimits();
    const buyer = await signUpAndIn('qtx_b27e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const buy = () => api('POST', '/crypto/buy', { token: buyer.token, body: { idempotencyKey: randomUUID(), amount: 5000, token: 'USDT', network: 'tron', pin: PIN } });
    const providerText = 'Provider internal note for ops@quidax.example 08031234567';
    const logsBefore = capturedLogs.length;
    const refused = await withPatched(qdx, 'initiateBuy', RealQuidax.prototype.initiateBuy, () => withPatched(qdx.client, 'post', async () => { throw { status: 400, message: { status: 'bad_request', message: providerText, data: null } }; }, buy));
    const refusedLogs = capturedLogs.slice(logsBefore).join('\n');
    check('B130: a Quidax refusal is a 502 with the generic message; Quidax\'s text is not in the answer',
      refused.status === 502 && refused.body.message === QUIDAX_CLIENT_ERROR_MESSAGE && !/Provider internal note|quidax\.example|08031234567/.test(JSON.stringify(refused.body)), refused);
    check('B130: the provider text is kept in the log, masked by redactForLog', /Quidax POST request failed \(400\): Provider internal note for \[email\] \[number\]/.test(refusedLogs) && !refusedLogs.includes('08031234567'), refusedLogs.slice(-600));
    const invalid = await withPatched(qdx, 'initiateBuy', RealQuidax.prototype.initiateBuy, () => withPatched(qdx.client, 'post', async () => ({ status: 'error', message: providerText, data: null }), buy));
    check('B130: an answer that is not "ok" (assertSuccess) is a 502 with the generic message, not Quidax\'s',
      invalid.status === 502 && invalid.body.message === QUIDAX_CLIENT_ERROR_MESSAGE && !/Provider internal note/.test(JSON.stringify(invalid.body)), invalid);
  });

  await section('B27: error reports carry no personal data or Postgres row quotes (B134)', async () => {
    const Sentry = require('@sentry/node');
    const scrub = optionalDist('common/observability/sentry-scrub');
    // A real CHECK violation through the app's own Prisma client: the pg adapter's cause.detail quotes the failing row.
    const victim = await signUpAndIn('row_b27e2e', 'ng_ngn');
    // A fresh error each time: Sentry never reports the same exception object twice.
    const checkViolation = async () => {
      try {
        await prisma.userProfile.update({ where: { userId: victim.userId }, data: { identityVerifiedFirstName: 'Sentryleakname', identityVerifiedLastName: null, identityVerifiedName: null, address: '12 Leak Street 08031234567' } });
        return null;
      } catch (error) {
        return error;
      }
    };
    const dbError = await checkViolation();
    check('B134 (harness): a CHECK violation\'s cause.detail quotes the whole failing row', /Failing row contains \(.*Sentryleakname/.test(String(dbError?.cause?.detail)), dbError && { name: dbError.name, cause: dbError.cause && Object.keys(dbError.cause) });

    // Sentry's own pipeline (client, integrations, normalisation, envelope), with a transport that only records.
    const report = async (error, options) => {
      const bodies = [];
      const transport = (transportOptions) => Sentry.createTransport(transportOptions, async (request) => {
        bodies.push(typeof request.body === 'string' ? request.body : Buffer.from(request.body).toString('utf8'));
        return { statusCode: 200 };
      });
      const client = new Sentry.NodeClient({ dsn: 'https://public@sentry.e2e.invalid/1', transport, stackParser: Sentry.defaultStackParser, integrations: [Sentry.linkedErrorsIntegration(), Sentry.extraErrorDataIntegration({ depth: 6 })], normalizeDepth: 8, sendClientReports: false, ...options });
      const scope = new Sentry.Scope();
      scope.setClient(client);
      client.init();
      scope.setUser({ id: victim.userId, email: victim.email, ip_address: '10.9.8.7' });
      scope.setExtra('profile', { phoneNumber: '+2348031234567', firstName: 'Sentryleakname', note: `call 08031234567 or ${victim.email}` });
      scope.addBreadcrumb({ category: 'http', message: `GET /api/pay/search?email=${victim.email}`, data: { url: `https://api.e2e/x?phone=08031234567`, detail: 'Failing row contains (Sentryleakname)' } });
      scope.captureException(error);
      await client.flush(2_000);
      await client.close(0);
      return bodies.join('\n');
    };
    const leaks = /Failing row contains \([^[]|Sentryleakname|08031234567|2348031234567|10\.9\.8\.7|@e2e\.tencoinx\.test/;
    const unscrubbed = await report(await checkViolation(), {});
    check('B134 (control): without the scrubber, Sentry\'s report carries the failing row and the personal extras', unscrubbed.length > 0 && /Failing row contains \(/.test(unscrubbed) && /Sentryleakname/.test(unscrubbed), unscrubbed.slice(0, 400));
    const scrubbed = scrub.SENTRY_PRIVACY_OPTIONS ? await report(await checkViolation(), { ...scrub.SENTRY_PRIVACY_OPTIONS }) : '';
    check('B134: with SENTRY_PRIVACY_OPTIONS the same report is sent, still naming the constraint, without the row, names, phone, email or IP',
      scrubbed.length > 0 && /violates check constraint/.test(scrubbed) && scrubbed.includes(victim.userId) && !leaks.test(scrubbed) && !/"detail"/.test(scrubbed),
      (scrubbed.match(leaks) ?? []).concat(scrubbed.slice(0, 300)));

    const event = {
      event_id: 'e', type: undefined,
      exception: { values: [{ type: 'Error', value: 'duplicate key value violates unique constraint "users_phone_key"\nKey (phone)=(+2348031234567) already exists.', stacktrace: { frames: [{ function: 'f', vars: { pin: '1234', phone: '0803' } }] } }] },
      request: { method: 'POST', url: 'https://api.e2e/api/auth/signin?email=a%40b.co', data: { password: 'x', pin: '1234' }, query_string: 'email=a@b.co', cookies: { s: 'c' }, headers: { authorization: 'Bearer abc', 'x-ramp-signature': 'sig', 'user-agent': 'UA', cookie: 'c=1' } },
      contexts: { os: { name: 'Darwin' }, Error: { cause: { detail: 'Failing row contains (x)', where: 'PL/pgSQL', code: '23514', nested: { deep: { phone_number: '+234' } } } } },
      extra: { list: [{ email: 'a@b.co' }, 'ring 08031234567'] },
      user: { id: 'u1', email: 'a@b.co', ip_address: '1.2.3.4' },
    };
    const before = JSON.stringify(event);
    const out = scrub.scrubSentryEvent?.(event) ?? {};
    const text = JSON.stringify(out);
    check('B134: scrubSentryEvent is pure and drops detail/where, masks personal keys and values, cuts "Key (…)=(…)" values, strips the request body, cookies, query and auth headers, keeps the user id only and frame vars',
      JSON.stringify(event) === before
      && !/2348031234567|08031234567|a@b\.co|a%40b|1\.2\.3\.4|Bearer|"sig"|"password"|"1234"|Failing row|PL\/pgSQL|"\+234"/.test(text)
      && out.exception?.values?.[0]?.value?.endsWith('Key (phone)=([redacted])') && out.request?.url === 'https://api.e2e/api/auth/signin' && out.request?.headers?.['user-agent'] === 'UA'
      && out.request?.data === undefined && out.request?.cookies === undefined && JSON.stringify(out.user) === '{"id":"u1"}' && out.contexts?.os?.name === 'Darwin' && out.contexts?.Error?.cause?.code === '23514'
      && out.exception?.values?.[0]?.stacktrace?.frames?.[0]?.vars === undefined && out.exception?.values?.[0]?.stacktrace?.frames?.[0]?.function === 'f',
      out);
    let deep = { leaf: 'deepestleafvalue' };
    for (let i = 0; i < 40; i++) deep = { next: deep };
    const crumb = scrub.scrubSentryBreadcrumb?.({ message: 'sent to a@b.co', data: { url: 'https://x/y?phone=08031234567#f', detail: 'Failing row contains (z)', deep } });
    check('B134: scrubSentryBreadcrumb masks the message, drops detail, strips the URL query, and bounds depth',
      crumb?.message === 'sent to [email]' && crumb?.data?.url === 'https://x/y' && !('detail' in (crumb?.data ?? { detail: 1 })) && !JSON.stringify(crumb).includes('deepestleafvalue') && JSON.stringify(crumb).includes('[redacted]'), crumb);
  });

  await section('B27.1: masking is linear and bounded (log redaction, error reports)', async () => {
    const { Worker } = require('node:worker_threads');
    /**
     * Times `fn(input)` from a dist module in a worker thread, so a build whose masking is quadratic cannot hang the run:
     * the worker is stopped after `limitMs`. The input is built in the worker (`repeat` copies of `unit`).
     */
    const timeInWorker = (file, fn, unit, repeat, limitMs = 5_000) => new Promise((resolve) => {
      const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        let mod; try { mod = require(workerData.file); } catch { mod = {}; }
        const fn = mod[workerData.fn];
        if (typeof fn !== 'function') parentPort.postMessage({ missing: true });
        else {
          const input = workerData.unit.repeat(workerData.repeat);
          const started = process.hrtime.bigint();
          const out = fn(input);
          parentPort.postMessage({ ms: Number(process.hrtime.bigint() - started) / 1e6, outLength: String(out).length, inLength: input.length });
        }`, { eval: true, workerData: { file: path.join(ROOT, 'dist', file), fn, unit, repeat } });
      const timer = setTimeout(() => { worker.terminate(); resolve({ timedOut: true }); }, limitMs);
      worker.once('message', (message) => { clearTimeout(timer); worker.terminate(); resolve(message); });
      worker.once('error', (error) => { clearTimeout(timer); resolve({ error: String(error) }); });
    });
    const MB = 1_000_000;
    const fast = (r) => typeof r.ms === 'number' && r.ms < 100;
    // The best of three: a busy machine slows one run, a pattern that is not linear slows them all.
    const best = async (...args) => { const runs = [await timeInWorker(...args), await timeInWorker(...args), await timeInWorker(...args)]; return runs.find((r) => typeof r.ms !== 'number') ?? runs.reduce((a, b) => (b.ms < a.ms ? b : a)); };
    const masked = await best('utils/text.util', 'maskPersonalText', 'a', MB);
    check('B27.1: maskPersonalText of 1 MB with no whitespace and no "@" finishes in under 100 ms (it was O(n²): 2.5 s at 40 KB)', fast(masked) && masked.outLength === MB, masked);
    const maskedDigits = await best('utils/text.util', 'maskPersonalText', 'ab1@', MB / 4);
    check('B27.1: maskPersonalText of 1 MB of "ab1@" runs finishes in under 100 ms', fast(maskedDigits), maskedDigits);
    // 10 MB of "a@a " is ~400 ms to mask even with linear patterns, so these two only pass if the input is bounded first.
    const redacted = await timeInWorker('utils/text.util', 'redactForLog', 'a', MB);
    const redactedLarge = await timeInWorker('utils/text.util', 'redactForLog', 'a@a ', (10 * MB) / 4);
    check('B27.1: redactForLog of 1 MB, and of 10 MB of short emails, finishes in under 100 ms (bounded before masking) and returns at most 200 characters',
      fast(redacted) && redacted.outLength <= 200 && fast(redactedLarge) && redactedLarge.outLength <= 200, { redacted, redactedLarge });
    const scrubbed = await timeInWorker('common/observability/sentry-scrub', 'scrubText', 'a@a ', (10 * MB) / 4);
    const scrubbedKeys = await timeInWorker('common/observability/sentry-scrub', 'scrubText', 'Key (', MB / 5);
    check('B27.1: the error-report scrub of a 10 MB string of short emails, and of 1 MB of "Key (", finishes in under 100 ms and keeps at most ~10 KB',
      // Bounded at 4,096 before masking; the shortest email (3 characters) becomes "[email]" (7), so at most ~2.4x that.
      fast(scrubbed) && scrubbed.outLength <= 10_000 && fast(scrubbedKeys) && scrubbedKeys.outLength <= 10_000, { scrubbed, scrubbedKeys });

    const { maskPersonalText = () => null, redactForLog } = optionalDist('utils/text.util');
    // The B27 pattern, as a reference: the linear one must mask exactly what it masked.
    const reference = (text) => text.replace(/[^\s@"'<>]+@[^\s@"'<>]+/g, '[email]').replace(/\d{6,}/g, '[number]');
    const alphabet = ['a', 'Z', '1', '9', '@', '@', ' ', '\n', '\t', '"', "'", '<', '>', '.', '-', 'é', '😀'];
    let seed = 20261211;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let differing = null;
    for (let i = 0; i < 20_000 && !differing; i++) {
      let text = '';
      for (let j = Math.floor(random() * 30); j > 0; j--) text += alphabet[Math.floor(random() * alphabet.length)];
      if (maskPersonalText(text) !== reference(text)) differing = { text, got: maskPersonalText(text), want: reference(text) };
    }
    check('B27.1: the linear email mask masks exactly what the B27 pattern did (20,000 random strings over an adversarial alphabet)', !differing, differing);
    const cutEmail = redactForLog?.(`${'x'.repeat(790)} ada.obi@mail.example`);
    const cutPhone = redactForLog?.(`${' '.repeat(796)}08031234567`);
    check('B27.1: redactForLog never shows half an email or half a phone number cut at its bound',
      typeof cutEmail === 'string' && !/ada|obi/.test(cutEmail) && typeof cutPhone === 'string' && !/0803/.test(cutPhone), { cutEmail, cutPhone });
  });

  await section('B27.1: error reports: key fragments, HTTP exchanges, every part of an event, fail closed (B134)', async () => {
    const scrub = optionalDist('common/observability/sentry-scrub');
    const options = scrub.SENTRY_PRIVACY_OPTIONS ?? {};
    const PERSONAL = ['x-private-key', 'x-api-key', 'accessToken', 'refreshToken', 'fcmToken', 'newPassword', 'confirmPassword', 'transactionPin', 'newPin', 'otpCode', 'address', 'walletAddress', 'refundAddress', 'name', 'msisdn', 'mobile', 'to'];
    const marked = Object.fromEntries(PERSONAL.map((key, i) => [key, `leakvalue${i}`]));
    const safe = { chain: 'tron', network: 'trc20', status: 'failed', kind: 'buy', modelName: 'UserProfile' };
    const event = { event_id: 'k1', extra: { ...marked, ...safe }, contexts: { custom: { nested: { ...marked } } }, breadcrumbs: [{ category: 'custom', data: { ...marked } }] };
    const out = scrub.scrubSentryEvent?.(event) ?? {};
    const notMasked = PERSONAL.filter((key) => out.extra?.[key] !== '[redacted]' || out.contexts?.custom?.nested?.[key] !== '[redacted]' || out.breadcrumbs?.[0]?.data?.[key] !== '[redacted]');
    check('B27.1: personal keys are matched by fragment wherever they appear (extra, nested contexts, breadcrumb data): x-private-key, x-api-key, accessToken, refreshToken, fcmToken, newPassword, confirmPassword, transactionPin, newPin, otpCode, address, walletAddress, refundAddress, name, msisdn, mobile, to',
      notMasked.length === 0 && !/leakvalue/.test(JSON.stringify(out)), { notMasked });
    check('B27.1: safe keys are kept as they are (chain, network, status, kind, and the schema name modelName)',
      Object.entries(safe).every(([key, value]) => out.extra?.[key] === value), out.extra);

    const axiosError = {
      message: 'Request failed with status code 400', name: 'AxiosError', code: 'ERR_BAD_REQUEST',
      config: { url: 'https://ramp.example/api/v1/initiate', method: 'post', data: JSON.stringify({ customer: { first_name: 'Adaezeleak', last_name: 'Okonkwoleak', email: 'ada@mail.example' } }), headers: { 'x-private-key': 'sk_live_leak' } },
      response: { status: 400, data: { message: 'bad', echo: { first_name: 'Adaezeleak' } } },
    };
    const axiosOut = scrub.scrubSentryEvent?.({ event_id: 'ax', contexts: { AxiosError: axiosError }, extra: { error: axiosError, raw: JSON.stringify({ first_name: 'Adaezeleak', last_name: 'Okonkwoleak', amount: 5000 }), form: 'first_name=Adaezeleak&last_name=Okonkwoleak&amount=5000' } }) ?? {};
    const axiosText = JSON.stringify(axiosOut);
    check('B27.1: an axios-shaped error loses its config (data with first_name/last_name, the x-private-key header) and response under contexts and extra; JSON and form text keeps only non-personal pairs',
      !/Adaezeleak|Okonkwoleak|sk_live_leak|ada@mail/.test(axiosText) && axiosOut.contexts?.AxiosError?.code === 'ERR_BAD_REQUEST' && axiosOut.contexts?.AxiosError?.config === undefined
      && axiosOut.extra?.error?.response === undefined && /"amount":5000/.test(axiosOut.extra?.raw ?? '') && /amount=5000/.test(axiosOut.extra?.form ?? ''),
      axiosOut);

    const full = scrub.scrubSentryEvent?.({
      event_id: 'p3',
      transaction: 'GET /api/pay/search?email=ada@mail.example',
      tags: { email: 'ada@mail.example', route: '/api/x?phone=08031234567', release: 'r1', walletAddress: 'TLeakTagWallet' },
      logentry: { message: 'signin for ada@mail.example', params: ['08031234567', { phone: 'p' }] },
      exception: { values: [{ type: 'Error', value: 'x', mechanism: { type: 'generic', handled: true, data: { email: 'ada@mail.example', note: 'call 08031234567', handler: 'onRequest' } } }] },
      breadcrumbs: [{ category: 'http', data: { url: 'https://x.example/y?a=1', 'http.query': 'phone=08031234567', 'http.fragment': 'frag-leak', method: 'GET', status_code: 200 } }],
    }) ?? {};
    const fullText = JSON.stringify(full);
    const crumb = full.breadcrumbs?.[0]?.data ?? {};
    check('B27.1: tags, logentry, transaction and exception mechanism data are scrubbed; breadcrumb http.query and http.fragment are dropped',
      !/ada@mail|08031234567|TLeakTagWallet|frag-leak/.test(fullText) && full.tags?.email === '[redacted]' && full.tags?.release === 'r1' && full.transaction === 'GET /api/pay/search'
      && full.logentry?.message === 'signin for [email]' && full.exception?.values?.[0]?.mechanism?.handled === true && full.exception?.values?.[0]?.mechanism?.data?.handler === 'onRequest'
      && !('http.query' in crumb) && !('http.fragment' in crumb) && crumb.url === 'https://x.example/y' && crumb.status_code === 200,
      full);

    const transaction = options.beforeSendTransaction?.({
      type: 'transaction', event_id: 't1', transaction: 'GET /api/x?email=ada@mail.example',
      contexts: { trace: { trace_id: 'tr', span_id: 'sp', op: 'http.server', data: { 'url.full': 'https://api.example/x?phone=08031234567', 'http.query': 'phone=08031234567', 'http.target': '/x?email=ada@mail.example', 'http.route': '/x', 'http.request.header.authorization': 'Bearer leak' } } },
      spans: [{ span_id: 's2', trace_id: 'tr', start_timestamp: 1, op: 'db.query', description: "SELECT * FROM users WHERE first_name = 'Sentryleakname'", data: { 'db.statement': "UPDATE users SET last_name = 'Sentryleakname'", 'db.system': 'postgresql' } }],
      user: { id: 'u1', email: 'ada@mail.example' },
    }, {});
    const span = options.beforeSendSpan?.({ span_id: 's3', trace_id: 'tr', start_timestamp: 1, op: 'http.client', description: 'GET https://ramp.example/x?email=ada@mail.example', data: { 'url.full': 'https://ramp.example/x?email=ada@mail.example#f', 'url.query': 'email=ada@mail.example', 'http.response.status_code': 400 } });
    const log = options.beforeSendLog?.({ level: 'info', message: 'signin ada@mail.example 08031234567', attributes: { 'user.email': 'ada@mail.example', 'user.id': 'u1', 'http.request.body': 'pin=1234' } });
    const hooksText = JSON.stringify({ transaction, span, log });
    check('B27.1: beforeSendTransaction, beforeSendSpan and beforeSendLog scrub span, transaction and log attributes (url.full without query, http.query dropped, SQL literals removed, header and body attributes dropped)',
      transaction && span && log && !/ada@mail|08031234567|Sentryleakname|Bearer leak|pin=1234/.test(hooksText)
      && transaction.contexts?.trace?.data?.['url.full'] === 'https://api.example/x' && transaction.contexts?.trace?.data?.['http.route'] === '/x' && !('http.query' in (transaction.contexts?.trace?.data ?? { 'http.query': 1 }))
      && transaction.contexts?.trace?.span_id === 'sp' && transaction.spans?.[0]?.data?.['db.system'] === 'postgresql' && /first_name = '\?'/.test(transaction.spans?.[0]?.description ?? '')
      && JSON.stringify(transaction.user) === '{"id":"u1"}' && span.description === 'GET https://ramp.example/x' && span.data?.['http.response.status_code'] === 400
      && log.attributes?.['user.id'] === 'u1' && log.attributes?.['user.email'] === '[redacted]',
      { transaction, span, log });

    const rowCut = scrub.scrubText?.('new row violates check constraint "c"\nFailing row contains (id, Ada, Obi\nleaksurname 0803, x).\nmore');
    const keyCut = scrub.scrubText?.('duplicate key value violates unique constraint "users_email_idx"\nKey (lower(email::text))=(ada@x.co\nleaktail) already exists.');
    check('B27.1: the Postgres value cuts run to the end of the text (a value with a newline leaks nothing) and handle an expression index',
      rowCut?.endsWith('Failing row contains ([redacted])') && !/leaksurname|0803|Obi/.test(rowCut ?? '') && keyCut?.endsWith('Key (lower(email::text))=([redacted])') && !/leaktail|ada@/.test(keyCut ?? ''),
      { rowCut, keyCut });

    const throwing = () => { const record = {}; Object.defineProperty(record, 'boom', { enumerable: true, get() { throw new Error('getter'); } }); return record; };
    const logsBefore = capturedLogs.length;
    const droppedEvent = options.beforeSend?.({ event_id: 'f1', extra: throwing() }, {});
    const droppedTransaction = options.beforeSendTransaction?.({ type: 'transaction', event_id: 'f2', extra: throwing() }, {});
    const droppedCrumb = options.beforeBreadcrumb?.({ message: 'm', data: throwing() });
    const droppedLog = options.beforeSendLog?.({ level: 'info', message: 'm', attributes: throwing() });
    const bareSpan = options.beforeSendSpan?.({ span_id: 'f5', trace_id: 'tr', start_timestamp: 1, description: 'GET https://x/?leak=1', data: throwing() });
    const failLogs = capturedLogs.slice(logsBefore).join('\n');
    check('B27.1: every hook fails closed: an event, transaction, breadcrumb or log whose scrub throws is dropped (null); a span keeps only its ids and timing; the failure is logged',
      droppedEvent === null && droppedTransaction === null && droppedCrumb === null && droppedLog === null
      && bareSpan?.span_id === 'f5' && bareSpan?.description === undefined && JSON.stringify(bareSpan?.data) === '{}' && /Sentry event dropped: the privacy scrub failed/.test(failLogs),
      { droppedEvent, droppedTransaction, droppedCrumb, droppedLog, bareSpan, failLogs: failLogs.slice(0, 300) });

  });

  await section('B27.1: buys are placed on the wallet\'s own network, never with a memo; bounded fields; clean errors and logs', async () => {
    const { QuidaxService: RealQuidax, QUIDAX_CLIENT_ERROR_MESSAGE } = dist('services/quidax/quidax.service');
    const { BUY_NETWORK_UNAVAILABLE = 'missing', BUY_MEMO_WALLET_UNSUPPORTED = 'missing' } = optionalDist('modules/crypto/lib/buy-destination');
    const { ServiceUnavailableException } = require('@nestjs/common');
    const qdx = app.get(QuidaxService);
    await resetLimits();
    const nia = await signUpAndIn('nia_b271e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const buy = (extra = {}) => api('POST', '/crypto/buy', { token: nia.token, body: { idempotencyKey: randomUUID(), amount: 5000, token: 'USDT', network: 'tron', pin: PIN, ...extra } });
    const quote = (network) => api('GET', `/crypto/trade-quote?action=buy&token=USDT&network=${encodeURIComponent(network)}&amount=7000&currency=NGN`, { token: nia.token });
    const niaTrades = () => prisma.cryptoTradeTransaction.count({ where: { userId: nia.userId, type: 'BUY_CRYPTO' } });
    const ordersOfBuy = async (request) => {
      const before = quidax.buyInits.length;
      const response = await request();
      return { response, orders: quidax.buyInits.slice(before) };
    };

    // The order Quidax would receive, through the real initiateBuy (its HTTP post captured, then refused so nothing is kept).
    const posted = [];
    const capturePost = async (route, body) => { posted.push(body); throw { status: 400, message: { status: 'bad_request', message: 'stop here', data: null } }; };
    const first = await buy();
    const niaWallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: nia.userId, chain: 'tron' } });
    await prisma.cryptoWallet.update({ where: { id: niaWallet.id }, data: { address: `  ${niaWallet.address}\t` } });
    const padded = await withPatched(qdx, 'initiateBuy', RealQuidax.prototype.initiateBuy, () => withPatched(qdx.client, 'post', capturePost, () => buy()));
    await prisma.cryptoWallet.update({ where: { id: niaWallet.id }, data: { address: niaWallet.address } });
    check('B97 (B27.1): Quidax receives the wallet address trimmed, on the Quidax network derived from the wallet\'s own chain slug (tron -> trc20)',
      first.status === 201 && padded.status === 502 && posted.length === 1 && posted[0]?.wallet_address?.address === niaWallet.address && posted[0]?.wallet_address?.network === 'trc20',
      { first: first.status, padded: padded.status, posted: posted.map((b) => b?.wallet_address) });

    // A memo-tagged wallet: Quidax's order carries no memo, so neither a buy nor a buy quote is placed.
    await prisma.cryptoWallet.update({ where: { id: niaWallet.id }, data: { memo: 'memo-b271' } });
    const callsBeforeMemo = quidax.initiateCalls;
    const tradesBeforeMemo = await niaTrades();
    const memoBuy = await buy();
    const memoQuote = await quote('tron');
    await prisma.cryptoWallet.update({ where: { id: niaWallet.id }, data: { memo: null } });
    check('B97 (B27.1): a buy or buy quote for a wallet that needs a memo is refused (503, a clear message) before any Quidax order; nothing is stored',
      memoBuy.status === 503 && memoBuy.body.message === BUY_MEMO_WALLET_UNSUPPORTED && memoQuote.status === 503 && memoQuote.body.message === BUY_MEMO_WALLET_UNSUPPORTED
      && quidax.initiateCalls === callsBeforeMemo && (await niaTrades()) === tradesBeforeMemo,
      { buy: memoBuy.status, buyBody: memoBuy.body, quote: memoQuote.status, initiated: quidax.initiateCalls - callsBeforeMemo });

    // An OpenXSwitch chain whose display name ("base") is one Quidax network and whose slug ("polygon") is another.
    const chains = app.get(OpenXSwitchChains, { strict: false });
    const usdt = await prisma.tradeableAsset.findFirstOrThrow({ where: { symbol: 'USDT' } });
    const baseRow = await prisma.tradeableAssetBlockchain.create({ data: { tradeableAssetId: usdt.id, blockchain: 'base', displayName: 'Base' } });
    const savedList = oxs.tokenList;
    oxs.tokenList = [...savedList, { name: 'Tether', symbol: 'USDT', decimals: 6, isNative: false, standards: [], media: {}, features: [], blockchains: [{ slug: 'polygon', name: 'base', symbol: 'POL' }] }];
    chains.cache = null;
    chains.retryAt = 0;
    const callsBeforeSplit = quidax.initiateCalls;
    const tradesBeforeSplit = await niaTrades();
    const logsBefore = capturedLogs.length;
    let splitBuy;
    let splitQuote;
    try {
      splitBuy = await buy({ network: 'base' });
      splitQuote = await quote('base');
    } finally {
      oxs.tokenList = savedList;
      chains.cache = null;
      chains.retryAt = 0;
      await prisma.tradeableAssetBlockchain.delete({ where: { id: baseRow.id } });
    }
    const splitLogs = capturedLogs.slice(logsBefore).join('\n');
    check('B97 (B27.1): when the wallet\'s chain slug (polygon) and the network asked for (base) map to different Quidax networks, the buy and the quote are refused (503) before any order, and the log says why',
      splitBuy.status === 503 && splitBuy.body.message === BUY_NETWORK_UNAVAILABLE && splitQuote.status === 503 && splitQuote.body.message === BUY_NETWORK_UNAVAILABLE
      && quidax.initiateCalls === callsBeforeSplit && (await niaTrades()) === tradesBeforeSplit && /is on chain polygon \(Quidax polygon\), but the request's network base is Quidax base/.test(splitLogs),
      { buy: splitBuy.status, buyBody: splitBuy.body, quote: splitQuote.status, quoteBody: splitQuote.body, initiated: quidax.initiateCalls - callsBeforeSplit, logs: splitLogs.slice(-400) });

    // A network the app names differently from its slug ("polygon" is the display name of slug "matic"), both Quidax's
    // polygon: the buy goes ahead, and the order carries the wallet's own slug, not the name the app sent.
    const polygonRow = await prisma.tradeableAssetBlockchain.create({ data: { tradeableAssetId: usdt.id, blockchain: 'polygon', displayName: 'Polygon' } });
    oxs.tokenList = [...savedList, { name: 'Tether', symbol: 'USDT', decimals: 6, isNative: false, standards: [], media: {}, features: [], blockchains: [{ slug: 'matic', name: 'polygon', symbol: 'POL' }] }];
    chains.cache = null;
    chains.retryAt = 0;
    let renamed;
    try {
      renamed = await ordersOfBuy(() => buy({ network: 'polygon' }));
    } finally {
      oxs.tokenList = savedList;
      chains.cache = null;
      chains.retryAt = 0;
      await prisma.tradeableAssetBlockchain.delete({ where: { id: polygonRow.id } });
    }
    const maticWallet = await prisma.cryptoWallet.findFirst({ where: { userId: nia.userId, chain: 'matic' } });
    check('B97 (B27.1): a network named differently from its slug but on the same Quidax network (polygon / matic) buys; the order is placed with the wallet\'s slug and address',
      renamed.response.status === 201 && renamed.orders.length === 1 && maticWallet && renamed.orders[0].network === 'matic' && renamed.orders[0].walletAddress === maticWallet.address,
      { status: renamed.response.status, body: renamed.response.body, orders: renamed.orders.map((o) => ({ network: o.network, walletAddress: o.walletAddress })), wallet: maticWallet?.address });

    // B27.1: BuyCryptoDto bounds, as SellCryptoDto has them.
    const callsBeforeBounds = quidax.initiateCalls;
    const longKey = await buy({ idempotencyKey: 'k'.repeat(129) });
    const longToken = await buy({ token: 'U'.repeat(65) });
    const longNetwork = await buy({ network: 'n'.repeat(101) });
    const atBounds = await buy({ idempotencyKey: `${randomUUID()}${'k'.repeat(92)}` });
    check('BuyCryptoDto (B27.1): an idempotencyKey over 128, a token over 64 or a network over 100 characters is refused (422) before any order; 128 still buys',
      longKey.status === 422 && longToken.status === 422 && longNetwork.status === 422 && quidax.initiateCalls === callsBeforeBounds + 1 && atBounds.status === 201,
      { key: longKey.status, token: longToken.status, network: longNetwork.status, atBounds: atBounds.status, atBoundsBody: atBounds.body });

    // B136: an HttpException's message is masked in the log; a 4xx is one line, a 5xx keeps masked stack frames.
    const leak = 'leak.person@mail.example 08031234567';
    const logs4xx = capturedLogs.length;
    const refused = await quote(leak);
    const lines4xx = capturedLogs.slice(logs4xx).join('\n');
    const logs5xx = capturedLogs.length;
    const failed = await withPatched(qdx, 'initiateBuy', async () => { throw new ServiceUnavailableException(`upstream said ${leak}`); }, () => buy());
    const lines5xx = capturedLogs.slice(logs5xx).join('\n');
    check('B136: a 4xx HttpException built from user input is logged as one masked line: no email, no phone, no stack',
      refused.status === 400 && lines4xx.includes('[email] [number]') && !/leak\.person|08031234567/.test(lines4xx) && !/\bat \S+ \(|\.js:\d+:\d+/.test(lines4xx),
      lines4xx.slice(-600));
    check('B136: a 5xx HttpException is logged masked, with its stack frames (masked too)',
      failed.status === 503 && lines5xx.includes('upstream said [email] [number]') && !/leak\.person|08031234567/.test(lines5xx) && /\.js:\d+:\d+/.test(lines5xx),
      lines5xx.slice(-800));

    // getConfig: a missing (or blank) Quidax key is a generic 503 to the client; the detail is in the log only.
    const logsConfig = capturedLogs.length;
    const unconfigured = await withPatched(qdx, 'initiateBuy', RealQuidax.prototype.initiateBuy, () => withPatched(qdx.apiKeyService, 'getQuidaxConfig', async () => ({ privateKey: '  ' }), () => buy()));
    const configLogs = capturedLogs.slice(logsConfig).join('\n');
    check('Quidax getConfig (B27.1): with no Quidax key the client gets a 503 with the generic message, never "not configured"; the log names the cause',
      unconfigured.status === 503 && unconfigured.body.message === QUIDAX_CLIENT_ERROR_MESSAGE && !/not configured|private key/i.test(JSON.stringify(unconfigured.body)) && /Quidax private key is not configured/.test(configLogs),
      { status: unconfigured.status, body: unconfigured.body });
  });

  // ---- D-013 (batch B28) helpers, shared by the D-013 and B127 sections below.
  let signupSeq = 0;
  /**
   * A raw sign-up (no sign-in): the shared fields plus `name`, each call with its own email and (unless given) phone. A
   * payload with fullName also carries the current agreement versions (B28.1 F6 makes them required there); `name` can
   * override them, and setting one to undefined leaves it out of the JSON.
   */
  const rawSignup = (label, name, { phone } = {}) => {
    signupSeq += 1;
    phoneCounter += 1;
    const email = `${label}-${signupSeq}@b28.e2e.tencoinx.test`;
    const versions = 'fullName' in name ? CURRENT_AGREEMENTS : {};
    return api('POST', '/auth/signup', { body: { country_id: 'ng_ngn', email, phone: phone ?? `23482${String(10_000_000 + phoneCounter)}`, password: PASSWORD, confirmPassword: PASSWORD, pin: PIN, confirmPin: PIN, ...versions, ...name } })
      .then((res) => ({ ...res, email }));
  };
  const usersByEmail = (email) => prisma.user.count({ where: { email } });
  const asList = (message) => (Array.isArray(message) ? message : [message]);
  const NAME_CHARACTERS = 'Full name can only contain letters, spaces, hyphens, apostrophes and full stops';
  const NAME_PLACEMENT = 'Full name: hyphens and apostrophes must sit between letters, and a full stop can only follow an initial';
  const NAME_MARKS = 'Full name has too many accent marks on one letter';
  const NAME_SCRIPT = 'Full name: write each name in one alphabet';
  const NAME_TWO_WORDS = 'Enter your first and last name: at least two names are required';
  const AGREEMENTS_OUT_OF_DATE = 'The Terms and Conditions or Privacy Policy have been updated. Refresh to load the current versions, then accept them to continue.';
  /** Sign-ups whose results are only 422s with `message`, and nothing stored. */
  const refusedWith = async (label, cases) => {
    const results = [];
    for (const [what, name, message] of cases) {
      const res = await rawSignup(label, name);
      results.push({ what, status: res.status, message: res.body?.message, expected: message, stored: await usersByEmail(res.email) });
    }
    return { ok: results.every((r) => r.status === 422 && asList(r.message).includes(r.expected) && r.stored === 0), bad: results.filter((r) => !(r.status === 422 && asList(r.message).includes(r.expected) && r.stored === 0)) };
  };

  /**
   * Scripted username suffixes: while `queue` has values, the sign-up's randomInt(2^40) draws (B28.2 N3: "user" + 8
   * base-32 symbols, one draw) come from it (node:crypto is read at each call in dist, so the app sees this); every other
   * randomInt call (OTP codes, two-argument calls) and an empty queue use the real one. Restored in finally.
   */
  const nodeCrypto = require('node:crypto');
  const realRandomInt = nodeCrypto.randomInt;
  const withScriptedSuffixes = async (queue, run) => {
    const draws = [];
    nodeCrypto.randomInt = (...args) => {
      if (args.length === 1 && args[0] === GENERATED_SUFFIX_RANGE && queue.length) {
        const value = queue.shift();
        draws.push(value);
        return value;
      }
      return realRandomInt(...args);
    };
    try {
      return { result: await run(), draws };
    } finally {
      nodeCrypto.randomInt = realRandomInt;
    }
  };

  /**
   * B28.1 F8: proof that two sign-ups really overlapped in the database. A test-only trigger holds every users insert
   * whose email matches `emailLike` open for `seconds` after the row is written (AFTER INSERT, so its unique-index entries
   * exist and are uncommitted). A second insert with the same key then has to wait for the first transaction: Postgres
   * shows it as an ungranted lock (transactionid, or the username's advisory lock since B28.2 N5), which is polled for
   * while the requests are in flight. `waiters` > 0 is
   * the overlap; the race outcome is then decided by the unique index, not by timing luck.
   */
  const withHeldUserInserts = async (emailLike, seconds, run) => {
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_hold_user_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${Number(seconds)}); RETURN NEW; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER e2e_hold_user_insert AFTER INSERT ON users FOR EACH ROW WHEN (NEW.email LIKE '${emailLike.replace(/'/g, "''")}') EXECUTE FUNCTION e2e_hold_user_insert()`);
    let waiters = 0;
    let done = false;
    const watch = (async () => {
      while (!done) {
        // Any ungranted lock: the second insert waits on the first's uncommitted row (transactionid) or, since B28.2 N5,
        // on the username's advisory lock first.
        const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
        waiters = Math.max(waiters, n);
        await sleep(20);
      }
    })();
    try {
      const result = await run();
      return { result, waiters };
    } finally {
      done = true;
      await watch;
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_hold_user_insert ON users');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_hold_user_insert()');
    }
  };
  /** B28.1 F8: the sign-up pre-check (prisma.user.findFirst) finds nothing, so only the unique index can stop a duplicate. */
  const withoutSignupPrecheck = (run) => withPatched(prisma.user, 'findFirst', async () => null, run);

  /** B28.2 N3: the generated form, "user" + 8 symbols of a-z without l and o, and 2-9 (no 0, 1, l, o). */
  const GENERATED_USERNAME_RE = /^user[a-kmnp-z2-9]{8}$/;
  const GENERATED_SUFFIX_RANGE = 2 ** 40;
  /** The username a scripted draw yields: base 32, most significant symbol first, over the B28.2 alphabet. */
  const generatedFor = (draw) => {
    const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
    let rest = draw;
    let suffix = '';
    for (let i = 0; i < 8; i += 1) { suffix = alphabet[rest % 32] + suffix; rest = Math.floor(rest / 32); }
    return `user${suffix}`;
  };
  await section('D-013: a fullName sign-up: username generated, names derived, versions stored, fullName returned', async () => {
    await resetLimits();
    const before = Date.now();
    const emma = await signUpAndIn('emma_b28', 'ng_ngn', { fullName: '  Emma \t Paul-Okoro  ' });
    const emmaRow = await prisma.user.findUnique({ where: { id: emma.userId } });
    check('D-013: a fullName-only sign-up stores the name trimmed and single-spaced, first = the first word and last = the rest',
      emmaRow.fullName === 'Emma Paul-Okoro' && emmaRow.firstName === 'Emma' && emmaRow.lastName === 'Paul-Okoro' && emmaRow.otherName === null,
      { full: emmaRow.fullName, first: emmaRow.firstName, last: emmaRow.lastName });
    check('D-019 D, B28.2 N3: the generated username is "user" and 8 random base-32 symbols, with no part of the name, and is stored and returned',
      GENERATED_USERNAME_RE.test(emmaRow.username ?? '') && !/emma|paul|okoro/i.test(emmaRow.username ?? '') && emma.signupUser.username === emmaRow.username && emma.signupUser.fullName === 'Emma Paul-Okoro'
      && emma.signupUser.firstName === 'Emma' && emma.signupUser.lastName === 'Paul-Okoro',
      { stored: emmaRow.username, returned: emma.signupUser });
    check('D-013: the accepted Terms and Privacy versions are stored, each with the sign-up time',
      emmaRow.termsVersion === CURRENT_AGREEMENTS.termsVersion && emmaRow.privacyVersion === CURRENT_AGREEMENTS.privacyVersion && emmaRow.termsAcceptedAt instanceof Date
      && emmaRow.termsAcceptedAt.getTime() >= before - 1000 && emmaRow.termsAcceptedAt.getTime() <= Date.now() && emmaRow.privacyAcceptedAt?.getTime() === emmaRow.termsAcceptedAt.getTime(),
      { terms: [emmaRow.termsVersion, emmaRow.termsAcceptedAt], privacy: [emmaRow.privacyVersion, emmaRow.privacyAcceptedAt] });
    const emmaMe = await api('GET', '/user/me', { token: emma.token });
    const emmaOverview = await api('GET', '/user/overview', { token: emma.token });
    check('D-013: GET /user/me and the home overview give the Home greeting its fullName and @username',
      emmaMe.status === 200 && emmaMe.body.fullName === 'Emma Paul-Okoro' && emmaMe.body.username === emmaRow.username
      && emmaOverview.status === 200 && emmaOverview.body.data.user?.fullName === 'Emma Paul-Okoro' && emmaOverview.body.data.user?.username === emmaRow.username,
      { me: { fullName: emmaMe.body?.fullName, username: emmaMe.body?.username }, overview: emmaOverview.body?.data?.user, status: [emmaMe.status, emmaOverview.status] });
    const accented = await rawSignup('accent', { fullName: 'Adébáyọ̀ D’Angelo O\'Neil' });
    const accentedRow = await prisma.user.findUnique({ where: { email: accented.email } });
    check('D-013: accents, curly and straight apostrophes are accepted; the name is stored NFC; the username is still the generated form',
      accented.status === 201 && accentedRow?.fullName === 'Adébáyọ̀ D’Angelo O\'Neil'.normalize('NFC') && GENERATED_USERNAME_RE.test(accentedRow?.username ?? ''),
      { status: accented.status, body: accented.body, row: accentedRow && { full: accentedRow.fullName, username: accentedRow.username } });
  });

  let legacyB28 = null;
  await section('D-013: the legacy sign-up payload is unchanged', async () => {
    const legacy = await signUpAndIn('legacy_b28', 'ng_ngn', { legacyName: { firstName: ' Lola  Mary ', lastName: 'Tester' } });
    legacyB28 = legacy;
    const legacyRow = await prisma.user.findUnique({ where: { id: legacy.userId } });
    check('D-013: the legacy payload (firstName, lastName, username) still works: its names (whitespace-normalised) and chosen username are stored as sent, fullName = "first last", no versions',
      legacyRow.firstName === 'Lola Mary' && legacyRow.lastName === 'Tester' && legacyRow.username === 'legacy_b28' && legacyRow.fullName === 'Lola Mary Tester'
      && legacyRow.termsVersion === null && legacyRow.termsAcceptedAt === null && legacyRow.privacyVersion === null && legacyRow.privacyAcceptedAt === null
      && legacy.signupUser.firstName === 'Lola Mary' && legacy.signupUser.lastName === 'Tester' && legacy.signupUser.username === 'legacy_b28' && legacy.signupUser.fullName === 'Lola Mary Tester',
      { row: legacyRow && [legacyRow.fullName, legacyRow.firstName, legacyRow.lastName, legacyRow.username], returned: legacy.signupUser });
    const legacyKeys = Object.keys(legacy.signupUser).sort().join(',');
    check('D-013: the sign-up response keeps every field it had and only adds fullName',
      legacyKeys === 'createdAt,email,firstName,fullName,id,lastName,otherName,phone,uid,userType,username', legacyKeys);
    const takenChosen = await rawSignup('taken', { firstName: 'Some', lastName: 'One', username: 'legacy_b28' });
    check('D-013: a legacy sign-up with a taken username is still a 409 "username already taken", nothing stored',
      takenChosen.status === 409 && takenChosen.body.message === 'username already taken' && (await usersByEmail(takenChosen.email)) === 0, takenChosen);
  });

  // Every request-validation failure in this API is a 422 with a message list (the global filter); the ambiguous payload
  // is refused there with one clear message, never guessed at.
  await section('D-013: sign-up name refusals at the boundary: both forms, invalid full names, missing names, bad versions', async () => {
    const ambiguity = 'Send either fullName or firstName and lastName, not both';
    const ambiguous = [
      ['fullName with firstName and lastName', { fullName: 'Emma Paul', firstName: 'Emma', lastName: 'Paul' }],
      ['fullName with firstName only', { fullName: 'Emma Paul', firstName: 'Emma' }],
      ['fullName with lastName only', { fullName: 'Emma Paul', lastName: 'Paul' }],
    ];
    const ambiguousResults = [];
    for (const [label, name] of ambiguous) {
      const res = await rawSignup('ambiguous', name);
      ambiguousResults.push({ label, status: res.status, message: res.body?.message, stored: await usersByEmail(res.email) });
    }
    check('D-013: both name forms together are refused at validation (422, "Send either fullName or firstName and lastName, not both"), nothing stored',
      ambiguousResults.every((r) => r.status === 422 && asList(r.message).includes(ambiguity) && r.stored === 0), ambiguousResults);

    const invalid = await refusedWith('invalid', [
      ['one word', { fullName: 'Emma' }, NAME_TWO_WORDS],
      ['a digit', { fullName: 'Emma P4ul' }, NAME_CHARACTERS],
      ['an underscore', { fullName: 'Emma_Paul Okoro' }, NAME_CHARACTERS],
      ['a full stop after a whole word', { fullName: 'Emma Paul Jr.' }, NAME_PLACEMENT],
      ['a leading hyphen', { fullName: 'Emma -Paul' }, NAME_PLACEMENT],
      ['a doubled hyphen', { fullName: 'Emma Paul--Okoro' }, NAME_PLACEMENT],
      ['blank', { fullName: '   ' }, NAME_TWO_WORDS],
      ['a single letter', { fullName: 'E' }, NAME_TWO_WORDS],
      ['an emoji', { fullName: 'Emma 😀 Paul' }, NAME_CHARACTERS],
      ['a zero-width space inside', { fullName: 'Emma Pa​ul' }, NAME_CHARACTERS],
      ['over 100 characters', { fullName: `Emma ${'a'.repeat(96)}` }, 'Full name must be at most 100 characters'],
      ['not a string', { fullName: 12345 }, 'fullName is required'],
    ]);
    check('D-013, B28.1 F3: invalid full names are refused (422) with the reason in plain words, nothing stored: one word, digits, symbols, a misplaced full stop or hyphen, blank, emoji, zero-width, over 100, non-string',
      invalid.ok, invalid.bad);
    const longest = await rawSignup('longest', { fullName: `Emma ${'a'.repeat(95)}` });
    check('D-013: a full name of exactly 100 characters is accepted', longest.status === 201, { status: longest.status, body: longest.body });
    const noName = await rawSignup('noname', {});
    const legacyHalf = await rawSignup('half', { firstName: 'Emma' });
    check('D-013: no name at all is refused ("fullName is required"), and so is a legacy firstName without lastName; nothing stored',
      noName.status === 422 && asList(noName.body.message).includes('fullName is required') && (await usersByEmail(noName.email)) === 0
      && legacyHalf.status === 422 && asList(legacyHalf.body.message).includes('lastName is required with firstName') && (await usersByEmail(legacyHalf.email)) === 0,
      { noName: noName.body, legacyHalf: legacyHalf.body });
    const badVersions = [];
    for (const extra of [{ termsVersion: 'has space' }, { privacyVersion: 'x'.repeat(33) }, { termsVersion: '' }, { privacyVersion: '-v1' }]) {
      const res = await rawSignup('version', { fullName: 'Vera Version', ...extra });
      badVersions.push({ extra, status: res.status, message: res.body?.message, stored: await usersByEmail(res.email) });
    }
    check('D-013: an agreement version must be 1 to 32 characters of letters, digits or . _ : + -, starting with a letter or digit (422 at validation)',
      badVersions.every((r) => r.status === 422 && asList(r.message).some((m) => /Version must be 1 to 32/.test(m)) && r.stored === 0), badVersions);
  });

  await section('B28.1 F1: legacy name parts are held to the full-name rule', async () => {
    const legacy = (firstName, lastName) => ({ firstName, lastName });
    const refused = await refusedWith('legacyrule', [
      ['an underscore and digits (an old e2e username)', legacy('kycgood_e2e', 'Tester'), 'First name can only contain letters, spaces, hyphens, apostrophes and full stops'],
      ['digits in the last name', legacy('Emma', 'Paul2'), 'Last name can only contain letters, spaces, hyphens, apostrophes and full stops'],
      ['a leading hyphen', legacy('-Emma', 'Paul'), 'First name: hyphens and apostrophes must sit between letters, and a full stop can only follow an initial'],
      ['a Cyrillic letter in a Latin word', legacy('Emma', 'Pаul'), 'Last name: write each name in one alphabet'],
      ['an invisible character', legacy('Em‍ma', 'Paul'), 'First name can only contain letters, spaces, hyphens, apostrophes and full stops'],
      ['a Hangul filler as the last name', legacy('Emma', 'ㅤ'), 'Last name can only contain letters, spaces, hyphens, apostrophes and full stops'],
      ['first and last name over 100 together', legacy(`Emma${'a'.repeat(56)}`, `Paul${'o'.repeat(40)}`), 'First and last name together must be at most 100 characters'],
      ['a blank first name', legacy('   ', 'Paul'), 'firstName must not be blank'],
    ]);
    check('B28.1 F1: a legacy firstName or lastName that breaks the name rule (characters, placement, script, invisible), or a pair over 100 characters, is a 422 naming the field and the reason; nothing stored',
      refused.ok, refused.bad);
    const multi = await rawSignup('legacymulti', { firstName: 'Mary  Jane', lastName: "O'Neil-Adé", username: 'legacy_multi_b281' });
    const multiRow = await prisma.user.findUnique({ where: { email: multi.email } });
    const edge = await rawSignup('legacyedge', { firstName: `Emma${'a'.repeat(55)}`, lastName: `Paul${'o'.repeat(36)}` });
    check('B28.1 F1: legacy parts of several valid words are accepted and stored normalised; exactly 100 characters together is accepted',
      multi.status === 201 && multiRow?.firstName === 'Mary Jane' && multiRow?.lastName === "O'Neil-Adé" && multiRow?.fullName === "Mary Jane O'Neil-Adé" && edge.status === 201,
      { multi: [multi.status, multi.body?.message], row: multiRow && [multiRow.firstName, multiRow.lastName, multiRow.fullName], edge: [edge.status, edge.body?.message] });
  });

  await section('B28.1 F2: invisible and abusive characters are refused; real names with tone marks pass', async () => {
    const table = await refusedWith('abuse', [
      ['a Hangul filler (U+3164) as a word', { fullName: 'Emma ㅤ' }, NAME_CHARACTERS],
      ['a Hangul filler (U+3164) inside a word', { fullName: 'Emㅤma Paul' }, NAME_CHARACTERS],
      ['a Hangul choseong filler (U+115F)', { fullName: 'Emma ᅟPaul' }, NAME_CHARACTERS],
      ['a Hangul jungseong filler (U+1160)', { fullName: 'Emma Paᅠul' }, NAME_CHARACTERS],
      ['a halfwidth Hangul filler (U+FFA0)', { fullName: 'Emma ﾠ' }, NAME_CHARACTERS],
      ['a variation selector (U+FE0F)', { fullName: 'Emma Pa️ul' }, NAME_CHARACTERS],
      ['a combining grapheme joiner (U+034F)', { fullName: 'Emma Pa͏ul' }, NAME_CHARACTERS],
      ['Zalgo: three combining marks on one letter', { fullName: 'Emma Pa̴̵̡ul' }, NAME_MARKS],
      ['a Cyrillic "а" mixed into a Latin word', { fullName: 'Emma Pаul' }, NAME_SCRIPT],
      ['a right-to-left override (U+202E)', { fullName: 'Emma ‮luaP' }, NAME_CHARACTERS],
      ['a zero-width joiner (U+200D)', { fullName: 'Emma Pa‍ul' }, NAME_CHARACTERS],
      ['a soft hyphen (U+00AD)', { fullName: 'Emma Pa­ul' }, NAME_CHARACTERS],
      ['a letter of a script names are not taken in (Runic)', { fullName: 'Emma ᚠᚢ' }, NAME_CHARACTERS],
    ]);
    check('B28.1 F2: Hangul fillers, variation selectors, the CGJ, Zalgo, a mixed-script word, bidi controls, ZWJ, soft hyphens and unsupported scripts are each refused (422) with their reason; nothing stored',
      table.ok, table.bad);

    const nbsp = await rawSignup('nbsp', { fullName: 'Emma Paul' });
    const nbspRow = await prisma.user.findUnique({ where: { email: nbsp.email } });
    check('B28.1 F2: a no-break space is whitespace: it becomes one plain space, so the stored name has no invisible separator',
      nbsp.status === 201 && nbspRow?.fullName === 'Emma Paul' && !/ /.test(nbspRow.fullName), { status: nbsp.status, body: nbsp.body, stored: nbspRow?.fullName });

    const positives = ['Ọlásùnkànmí Adéyẹmí', 'Chiamaka Nwachukwu-Okafor', "D'Angelo Okoro", 'Иван Петров', '山田 さくら子', 'Kwabena Ɔsɛi'];
    const positiveResults = [];
    for (const fullName of positives) {
      const res = await rawSignup('realname', { fullName });
      const row = await prisma.user.findUnique({ where: { email: res.email } });
      positiveResults.push({ fullName, status: res.status, message: res.body?.message, stored: row?.fullName });
    }
    check('B28.1 F2: real names pass: Yoruba tone marks with underdots, a double-barrelled surname, an apostrophe, one-script Cyrillic, Japanese (Han with kana), Akan "Ɔ" and "ɛ"',
      positiveResults.every((r) => r.status === 201 && r.stored === r.fullName.normalize('NFC')), positiveResults);

    const toneName = 'Ọ̀ṣun Ẹ́bùn Ńlá';
    const nfc = await rawSignup('tonenfc', { fullName: toneName.normalize('NFC') });
    const nfd = await rawSignup('tonenfd', { fullName: toneName.normalize('NFD') });
    const nfcRow = await prisma.user.findUnique({ where: { email: nfc.email } });
    const nfdRow = await prisma.user.findUnique({ where: { email: nfd.email } });
    check('B28.1 F2: "Ọ̀", "Ẹ́", "ṣ" and "Ń" pass typed NFC or NFD ("Ọ̀" is two marks on one letter in NFD) and are stored as the same NFC string',
      nfc.status === 201 && nfd.status === 201 && nfcRow?.fullName === toneName.normalize('NFC') && nfdRow?.fullName === nfcRow?.fullName
      && toneName.normalize('NFD').includes('Ọ̀'),
      { nfc: [nfc.status, nfc.body?.message], nfd: [nfd.status, nfd.body?.message], stored: [nfcRow?.fullName, nfdRow?.fullName] });
  });

  await section('B28.1 F3: initials with a full stop at sign-up; KYC name tokens counted as a multiset', async () => {
    const initials = [];
    for (const fullName of ['Chukwuemeka O.', 'Muhammad S. Abubakar', 'Chukwuemeka O']) {
      const res = await rawSignup('initial', { fullName });
      const row = await prisma.user.findUnique({ where: { email: res.email } });
      initials.push({ fullName, status: res.status, message: res.body?.message, stored: row?.fullName });
    }
    check('B28.1 F3: initials are accepted with or without a trailing full stop, and the full stop is stored as typed',
      initials.every((r) => r.status === 201 && r.stored === r.fullName), initials);

    // KYC: the tokeniser drops single letters, with or without the full stop.
    await resetLimits();
    const muhammad = await signUpAndIn('muhammad_b281', 'ng_ngn', { fullName: 'Muhammad S. Abubakar' });
    dojahEntity = kycRecord(muhammad, { name: ['MUHAMMAD', 'SANI', 'ABUBAKAR'] });
    const muhammadKyc = await kycWebhook(muhammad);
    const muhammadProfile = await kycProfile(muhammad);
    const chukwu = await signUpAndIn('chukwu_b281', 'ng_ngn', { fullName: 'Chukwuemeka O.' });
    dojahEntity = kycRecord(chukwu, { name: ['CHUKWUEMEKA', null, 'OKAFOR'] });
    const chukwuKyc = await kycWebhook(chukwu);
    const chukwuProfile = await kycProfile(chukwu);
    const chukwuHistory = await kycHistory(chukwu);
    check('B28.1 F3: "Muhammad S. Abubakar" is approved against MUHAMMAD SANI ABUBAKAR (the initial is dropped); "Chukwuemeka O." goes to review as one usable name, never refused or approved',
      muhammadKyc.status === 200 && muhammadProfile.identityVerified === true
      && chukwuKyc.status === 200 && heldForReview(chukwuProfile) && JSON.stringify(chukwuHistory.at(-1)?.metaData ?? {}).includes('profile_name_too_short'),
      { muhammad: [muhammadKyc.status, muhammadProfile.kycStatus], chukwu: [chukwuKyc.status, chukwuProfile.kycStatus, chukwuProfile.isUnderReview], history: chukwuHistory.at(-1)?.metaData });

    const musa = await signUpAndIn('musa_b281', 'ng_ngn', { fullName: 'Musa Musa' });
    dojahEntity = kycRecord(musa, { name: ['MUSA', null, 'MUSA'] });
    const musaKyc = await kycWebhook(musa);
    const musaProfile = await kycProfile(musa);
    check('B28.1 F3: "Musa Musa" is approved against a record "MUSA MUSA" (a repeated name counts twice)',
      musaKyc.status === 200 && musaProfile.identityVerified === true, { status: musaKyc.status, kyc: musaProfile.kycStatus, review: musaProfile.isUnderReview });

    const { namesCompatible } = dist('services/dojah/dojah-verification');
    const profileName = (firstName, lastName, otherName = null) => ({ firstName, lastName, otherName });
    const recordName = (first, last, middle = null) => ({ first, last, middle });
    const unit = {
      musaVsMusaIbrahim: namesCompatible(profileName('Musa', 'Musa'), recordName('MUSA', 'IBRAHIM')),
      musaTwiceVsOnce: namesCompatible(profileName('Musa', 'Musa Ibrahim'), recordName('MUSA', 'ALI', 'IBRAHIM')),
      musaIbrahimVsTwice: namesCompatible(profileName('Musa', 'Ibrahim'), recordName('MUSA', 'IBRAHIM', 'MUSA')),
      initialsOnly: namesCompatible(profileName('S.', 'O.'), recordName('SANI', 'OKAFOR')),
    };
    check('B28.1 F3: a repeated name never stands in for a missing one ("Musa Musa" vs MUSA IBRAHIM, "Musa Musa Ibrahim" vs MUSA ALI IBRAHIM: mismatch); extra record names still pass; initials alone are too short',
      unit.musaVsMusaIbrahim === 'mismatch' && unit.musaTwiceVsOnce === 'mismatch' && unit.musaIbrahimVsTwice === 'match' && unit.initialsOnly === 'profile_too_short', unit);

    // Property: random profile and record token multisets against a counting oracle written independently of the util.
    // mulberry32: a 32-bit PRNG in integer arithmetic (Math.imul), fixed seed, so a failure reproduces.
    let seed = 0x2811;
    const rand = (n) => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const pool = ['ade', 'bola', 'musa', 'ngozi', 'eze', 'ibrahim', 'kemi'];
    const decorate = (token) => [token, token.toUpperCase(), token[0].toUpperCase() + token.slice(1), token.replace('e', 'é')][rand(4)];
    const words = (count) => Array.from({ length: count }, () => decorate(pool[rand(pool.length)]));
    const counts = (list) => list.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map());
    const oracle = (profileWords, recordWords) => {
      const norm = (w) => w.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
      const p = profileWords.map(norm);
      if (p.length < 2) return 'profile_too_short';
      const r = counts(recordWords.map(norm));
      for (const [t, c] of counts(p)) if ((r.get(t) ?? 0) < c) return 'mismatch';
      return 'match';
    };
    const propertyBad = [];
    let matches = 0;
    for (let i = 0; i < 3000; i++) {
      const p = words(1 + rand(4));
      // Half the records are built around the profile (its names, shuffled, plus extras), so matches are common.
      const r = rand(2) === 0 ? words(2 + rand(4)) : [...p.map(decorate), ...words(rand(3))].sort(() => rand(3) - 1);
      if (r.length < 2) r.push(...words(1)); // a record has a first and a last name
      const got = namesCompatible(profileName(p[0], p.slice(1).join(' ')), recordName(r[0], r[r.length - 1], r.slice(1, -1).join(' ') || null));
      const want = oracle(p, r);
      if (got === 'match') matches += 1;
      if (got !== want) propertyBad.push({ p, r, got, want });
    }
    check('B28.1 F3 property (3000 random cases, repeated names, case and accents): namesCompatible agrees with a counting oracle (profile multiset within the record multiset, at least two names)',
      propertyBad.length === 0 && matches > 100, { bad: propertyBad.slice(0, 3), matches });
  });

  await section('B28.1 F5: the verified name beside the typed one (find-recipient, beneficiaries, /user/me)', async () => {
    await resetLimits();
    const tolu = await signUpAndIn('tolu_b281', 'ng_ngn', { fullName: 'Tolu Bee' });
    const findTolu = () => api('POST', '/pay/send/find-recipient', { token: bob.token, body: { searchBy: 'username', query: tolu.username } });
    const before = await findTolu();
    const meBefore = await api('GET', '/user/me', { token: tolu.token });
    dojahEntity = kycRecord(tolu, { name: ['TOLU', 'ADUKE', 'BEE'] });
    const toluKyc = await kycWebhook(tolu);
    const after = await findTolu();
    const meAfter = await api('GET', '/user/me', { token: tolu.token });
    check('B28.1 F5, B28.2 N3: find-recipient and /user/me add verifiedName: null before identity verification; after it, find-recipient shows it MASKED (first name, then initials: "TOLU A*** B***") and /user/me (the caller\'s own) in full; D-020: the typed name is masked on the lookup ("Tolu", "B***") and whole on /user/me',
      before.status === 200 && before.body.data.verifiedName === null && meBefore.status === 200 && meBefore.body.verifiedName === null
      && toluKyc.status === 200 && after.status === 200 && after.body.data.verifiedName === 'TOLU A*** B***' && meAfter.body.verifiedName === 'TOLU ADUKE BEE'
      && after.body.data.firstName === 'Tolu' && after.body.data.lastName === 'B***' && meAfter.body.fullName === 'Tolu Bee',
      { before: before.body?.data?.verifiedName, after: after.body?.data, me: [meBefore.body?.verifiedName, meAfter.body?.verifiedName], kyc: toluKyc.status });

    const uly = await signUpAndIn('uly_b281', 'ng_ngn', { fullName: 'Uly Unverified' });
    await prisma.beneficiary.createMany({
      data: [
        { userId: bob.userId, beneficiaryType: 'TCX_USER', tcxUserId: tolu.userId, tcxUsername: tolu.username, nickname: 'Tolu Bee', isVerified: true },
        { userId: bob.userId, beneficiaryType: 'TCX_USER', tcxUserId: uly.userId, tcxUsername: uly.username, nickname: 'Uly Unverified', isVerified: true },
        { userId: bob.userId, beneficiaryType: 'BANK', bankName: 'Test Bank', accountNumber: '0123456781', accountName: 'Some One' },
      ],
    });
    const list = await api('GET', '/pay/beneficiaries', { token: bob.token });
    const rows = list.body?.data ?? [];
    const toluRow = rows.find((r) => r.tcxUserId === tolu.userId);
    const ulyRow = rows.find((r) => r.tcxUserId === uly.userId);
    const bankRow = rows.find((r) => r.accountNumber === '0123456781');
    check('B28.1 F5, D-020: beneficiaries add verifiedName: the TCX user\'s verified name MASKED ("TOLU A*** B***"), null for one not yet verified and for a bank beneficiary; nickname stays the typed name',
      list.status === 200 && toluRow?.verifiedName === 'TOLU A*** B***' && toluRow?.nickname === 'Tolu Bee' && ulyRow?.verifiedName === null && bankRow?.verifiedName === null
      && rows.every((r) => 'verifiedName' in r && 'nickname' in r && 'tcxUsername' in r),
      { status: list.status, tolu: toluRow, uly: ulyRow, bank: bankRow });
  });

  await section('B28.1 F6: agreement versions are the server\'s, required with fullName, optional for legacy sign-ups', async () => {
    const settings = await api('GET', '/platform/settings');
    check('B28.1 F6: GET /platform/settings shows the versions in force (termsVersion, privacyVersion)',
      settings.status === 200 && settings.body.data.termsVersion === CURRENT_AGREEMENTS.termsVersion && settings.body.data.privacyVersion === CURRENT_AGREEMENTS.privacyVersion,
      { status: settings.status, terms: settings.body?.data?.termsVersion, privacy: settings.body?.data?.privacyVersion });

    const missing = await refusedWith('agreemissing', [
      ['fullName without termsVersion', { fullName: 'Fola Fine', termsVersion: undefined }, 'termsVersion is required with fullName'],
      ['fullName without privacyVersion', { fullName: 'Fola Fine', privacyVersion: undefined }, 'privacyVersion is required with fullName'],
    ]);
    check('B28.1 F6: a fullName (D-013) sign-up must send both versions (422 naming the missing one), nothing stored', missing.ok, missing.bad);

    const stale = [];
    for (const name of [
      { fullName: 'Fola Fine', termsVersion: '2025-01-01' },
      { fullName: 'Fola Fine', privacyVersion: 'v0' },
      { firstName: 'Fola', lastName: 'Fine', termsVersion: '2025-01-01' },
      { firstName: 'Fola', lastName: 'Fine', privacyVersion: 'v0' },
    ]) {
      const res = await rawSignup('agreestale', name);
      stale.push({ name, status: res.status, message: res.body?.message, stored: await usersByEmail(res.email) });
    }
    check('B28.1 F6: a version that is not the one in force is a 422 telling the app to refresh, for fullName and legacy sign-ups alike; nothing stored',
      stale.every((r) => r.status === 422 && r.message === AGREEMENTS_OUT_OF_DATE && r.stored === 0), stale);

    const legacyNone = await rawSignup('agreelegacy', { firstName: 'Fola', lastName: 'Fine' });
    const legacyTerms = await rawSignup('agreelegacy', { firstName: 'Fola', lastName: 'Fine', termsVersion: CURRENT_AGREEMENTS.termsVersion });
    const [noneRow, termsRow] = await Promise.all([legacyNone.email, legacyTerms.email].map((email) => prisma.user.findUnique({ where: { email } })));
    check('B28.1 F6: a legacy sign-up may send no version (shipped apps: nothing stored) or one (that one stored with its time, the other null)',
      legacyNone.status === 201 && noneRow?.termsVersion === null && noneRow?.privacyVersion === null && noneRow?.termsAcceptedAt === null
      && legacyTerms.status === 201 && termsRow?.termsVersion === CURRENT_AGREEMENTS.termsVersion && termsRow?.termsAcceptedAt instanceof Date && termsRow?.privacyVersion === null && termsRow?.privacyAcceptedAt === null,
      { none: [legacyNone.status, noneRow?.termsVersion, noneRow?.privacyVersion], terms: [legacyTerms.status, termsRow?.termsVersion, termsRow?.privacyVersion] });

    // The admin publishes new documents: the old versions are refused at once (fresh read, not the 15s cache).
    const newTerms = `T${'x'.repeat(31)}`;
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { termsVersion: newTerms, privacyVersion: 'p-2027.1' } });
    try {
      const old = await rawSignup('agreenew', { fullName: 'Nora New' });
      const fresh = await rawSignup('agreenew', { fullName: 'Nora New', termsVersion: newTerms, privacyVersion: 'p-2027.1' });
      const freshRow = await prisma.user.findUnique({ where: { email: fresh.email } });
      check('B28.1 F6: after the admin changes the versions the old ones are refused (422) and the new ones (32 characters is accepted) are stored as the server holds them',
        old.status === 422 && old.body.message === AGREEMENTS_OUT_OF_DATE && (await usersByEmail(old.email)) === 0
        && fresh.status === 201 && freshRow?.termsVersion === newTerms && freshRow?.privacyVersion === 'p-2027.1',
        { old: [old.status, old.body?.message], fresh: [fresh.status, fresh.body?.message], row: freshRow && [freshRow.termsVersion, freshRow.privacyVersion] });
      let badVersion = null;
      try { await prisma.platformSetting.update({ where: { key: 'default' }, data: { termsVersion: 'has space' } }); } catch (error) { badVersion = error; }
      check('B28.1 F6: the database refuses a version no sign-up could send (platform_settings_agreement_versions_check)',
        badVersion !== null && /platform_settings_agreement_versions_check|23514|check constraint/i.test(`${badVersion?.message} ${JSON.stringify(badVersion?.meta ?? {})}`), String(badVersion?.message).slice(0, 300));
    } finally {
      await prisma.platformSetting.update({ where: { key: 'default' }, data: CURRENT_AGREEMENTS });
    }
  });

  await section('D-013: generated usernames under collision and concurrency; sign-up races are 409, never 500', async () => {
    const zedName = { fullName: 'Zed Collide' };
    const zed1 = await withScriptedSuffixes([1234], () => rawSignup('zed', zedName));
    const zed2 = await withScriptedSuffixes([1234, 1234, 5678], () => rawSignup('zed', zedName));
    const zedRows = await prisma.user.findMany({ where: { email: { in: [zed1.result.email, zed2.result.email] } }, select: { email: true, username: true } });
    const zedOf = (email) => zedRows.find((r) => r.email === email)?.username;
    check('D-013, D-019 D: a generated username that is taken is retried with a new draw (draw 1234 taken twice, then 5678); both accounts stored',
      zed1.result.status === 201 && zed2.result.status === 201 && zedOf(zed1.result.email) === generatedFor(1234) && zedOf(zed2.result.email) === generatedFor(5678)
      && zed2.draws.join(',') === '1234,1234,5678' && zed2.result.body.user.username === generatedFor(5678),
      { zed1: zed1.result.body, zed2: zed2.result.body, draws: zed2.draws, rows: zedRows });
    const exhausted = await withScriptedSuffixes([1234, 1234, 1234, 1234, 1234, 1234, 999], () => rawSignup('zed', zedName));
    check('D-013: after 6 taken candidates the sign-up stops: 503 "try again", nothing stored, no 7th draw',
      exhausted.result.status === 503 && /try again/i.test(exhausted.result.body.message) && exhausted.draws.length === 6 && (await usersByEmail(exhausted.result.email)) === 0,
      { status: exhausted.result.status, body: exhausted.result.body, draws: exhausted.draws });

    const nameFree = [];
    for (const fullName of ['Tencoinx Support', 'Иван Петров', 'Kwabena Ɔsɛi', '张伟 李娜']) {
      const res = await rawSignup('base', { fullName });
      const row = await prisma.user.findUnique({ where: { email: res.email } });
      nameFree.push({ fullName, status: res.status, username: row?.username, ok: res.status === 201 && GENERATED_USERNAME_RE.test(row?.username ?? '') });
    }
    check('D-019 D: every generated username is the generated form whatever the name (a reserved word, Cyrillic, Ɔ/ɛ, Han): nothing of the name leaks into it',
      nameFree.every((r) => r.ok), nameFree);

    // Two simultaneous sign-ups with one name, both drawing the same first number; the first insert is held open, so the
    // second must wait on it (the overlap is observed, not assumed) and then lose to the unique index.
    const race = await withScriptedSuffixes([4321, 4321, 8765], () => withHeldUserInserts('race-%', 1.5, () => Promise.all([rawSignup('race', { fullName: 'Rae Race' }), rawSignup('race', { fullName: 'Rae Race' })])));
    const raceRows = await prisma.user.findMany({ where: { email: { in: race.result.result.map((r) => r.email) } }, select: { username: true } });
    const raceNames = raceRows.map((r) => r.username).sort();
    check('D-013, B28.1 F8: two simultaneous sign-ups with the same name and the same first draw, proved to overlap in the database (one insert waited on the other\'s), both succeed with different usernames (draws 4321, 8765)',
      race.result.waiters >= 1 && race.result.result.every((r) => r.status === 201) && raceNames.join(',') === [generatedFor(4321), generatedFor(8765)].sort().join(','),
      { waiters: race.result.waiters, statuses: race.result.result.map((r) => r.status), bodies: race.result.result.map((r) => r.body?.message), names: raceNames, draws: race.draws });

    // Chosen username and email races, with the pre-check stubbed out: a 409 can only come from the unique index's P2002
    // mapped in signup, and the held insert proves the two really overlapped.
    const chosenRace = await withoutSignupPrecheck(() => withHeldUserInserts('chosenrace-%', 1, () => Promise.all([1, 2].map(() => rawSignup('chosenrace', { firstName: 'Cho', lastName: 'Sen', username: 'chosen_race_b28' })))));
    const emailRaceEmail = 'emailrace@b28.e2e.tencoinx.test';
    phoneCounter += 2;
    const emailRace = await withoutSignupPrecheck(() => withHeldUserInserts('emailrace@%', 1, () => Promise.all([1, 2].map((i) => api('POST', '/auth/signup', { body: { country_id: 'ng_ngn', fullName: 'Ema Race', ...CURRENT_AGREEMENTS, email: emailRaceEmail, phone: `23483${String(10_000_000 + phoneCounter - i)}`, password: PASSWORD, confirmPassword: PASSWORD, pin: PIN, confirmPin: PIN } })))));
    check('D-013, B28.1 F8: two overlapping sign-ups racing for one chosen username, or one email, past a stubbed pre-check give one 201 and one 409 from the unique index (P2002 mapped), never a 500',
      chosenRace.waiters >= 1 && chosenRace.result.map((r) => r.status).sort().join(',') === '201,409' && chosenRace.result.some((r) => r.body.message === 'username already taken')
      && emailRace.waiters >= 1 && emailRace.result.map((r) => r.status).sort().join(',') === '201,409' && emailRace.result.some((r) => r.body.message === 'email already registered')
      && (await usersByEmail(emailRaceEmail)) === 1,
      { chosen: [chosenRace.waiters, chosenRace.result.map((r) => [r.status, r.body.message])], email: [emailRace.waiters, emailRace.result.map((r) => [r.status, r.body.message])] });
  });

  await section('B166: one account per VERIFIED phone number, stored as E.164 digits', async () => {
    const canonical = await rawSignup('phone', { fullName: 'Pam Phone' }, { phone: '+234 0803 166 0001' });
    const canonicalRow = await prisma.user.findUnique({ where: { email: canonical.email } });
    check('B166: a phone typed with "+", spaces and a Nigerian trunk 0 after +234 is stored as E.164 digits (2348031660001), unverified',
      canonical.status === 201 && canonicalRow?.phone === '2348031660001' && canonical.body.user.phone === '2348031660001' && canonicalRow?.phoneVerified === false,
      { status: canonical.status, body: canonical.body?.message, stored: canonicalRow?.phone, verified: canonicalRow?.phoneVerified });
    // Pam proves the number (the real flow: sign in, SMS code), so it is hers from now on.
    const pam = await signIn(canonical.email);
    await resetLimits();
    const pamOtp = await api('POST', '/profile/phone-number/otp', { token: pam.token, body: { phoneNumber: '+2348031660001' } });
    const pamVerify = await api('POST', '/profile/phone-number/verify', { token: pam.token, body: { code: smsCodes.get('2348031660001') } });
    const sameNumbers = [];
    for (const phone of ['2348031660001', '23408031660001']) {
      const res = await rawSignup('phone', { fullName: 'Pam Phone' }, { phone });
      sameNumbers.push({ phone, status: res.status, message: res.body?.message, ok: res.status === 409 && res.body.message === 'phone number already registered' && (await usersByEmail(res.email)) === 0 });
    }
    check('B166, B28.2 N2: once verified, the same number in another form (bare digits, and bare digits with the trunk 0 after 234) is "phone number already registered" (409), nothing stored',
      pamOtp.status === 201 && pamVerify.status === 201 && sameNumbers.every((r) => r.ok), { pam: [pamOtp.status, pamVerify.status, pamVerify.body?.message], sameNumbers });
    const badPhones = [];
    for (const phone of ['08031660002', '+234008031660002', '123456', `+${'9'.repeat(16)}`, '+234-803-166-0002']) {
      const res = await rawSignup('badphone', { fullName: 'Pam Phone' }, { phone });
      badPhones.push({ phone, status: res.status, message: res.body?.message, stored: await usersByEmail(res.email) });
    }
    check('B166: a phone that is not international (a local 0 number, a second trunk 0, too short, over 15 digits, punctuation) is a 422 asking for the country code; nothing stored',
      badPhones.every((r) => r.status === 422 && asList(r.message).includes('Enter your phone number with its country code, for example +2348031234567') && r.stored === 0), badPhones);
    const ivorian = await rawSignup('phone', { fullName: 'Ivo Phone' }, { phone: '+225 07 07 16 60 03' });
    const ivorianRow = await prisma.user.findUnique({ where: { email: ivorian.email } });
    check('B166: a Côte d\'Ivoire number keeps its leading 0 after +225 (it is part of the number there)',
      ivorian.status === 201 && ivorianRow?.phone === '2250707166003', { status: ivorian.status, stored: ivorianRow?.phone });

    await resetLimits();
    const otherForm = await api('POST', '/profile/phone-number/otp', { token: bob.token, body: { phoneNumber: '234 0803 166 0001' } });
    const bobRow = await prisma.user.findUnique({ where: { id: bob.userId } });
    check('B166, B28.2 N2: asking to verify a number another account has verified, in any form, is a 409 "This phone number is already linked to another account"; nothing moves',
      otherForm.status === 409 && otherForm.body.message === 'This phone number is already linked to another account' && bobRow.phone === bob.phone,
      { otherForm: [otherForm.status, otherForm.body?.message], bobPhone: bobRow.phone });
    let badWrite = null;
    try { await prisma.user.update({ where: { id: bob.userId }, data: { phone: '+2348031660099' } }); } catch (error) { badWrite = error; }
    check('B166: the database refuses a phone that is not E.164 digits (users_phone_e164_check)',
      badWrite !== null && /users_phone_e164_check|23514|check constraint/i.test(`${badWrite?.message} ${JSON.stringify(badWrite?.meta ?? {})}`), String(badWrite?.message).slice(0, 300));
  });

  await section('B28.1: a buy quote needs a verified phone, like a buy (it places a Quidax order)', async () => {
    await resetLimits();
    const unverified = await signUpAndIn('nophone_b281', 'ng_ngn', { fullName: 'Nofo Phone', verifyPhone: false });
    const initsBefore = quidax.buyInits.length;
    const quotesBefore = await prisma.quidaxRampQuote.count({ where: { userId: unverified.userId } });
    const refused = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=7300', { token: unverified.token });
    check('B28.1: GET /crypto/trade-quote (buy) without a verified phone is refused (400, the /crypto/buy message) before any Quidax order or stored quote',
      refused.status === 400 && refused.body.message === 'Phone number verification is required before proceeding' && quidax.buyInits.length === initsBefore
      && (await prisma.quidaxRampQuote.count({ where: { userId: unverified.userId } })) === quotesBefore,
      { status: refused.status, message: refused.body?.message, inits: quidax.buyInits.length - initsBefore });
  });

  // Legacy sign-ups here, so these checks also run (and show what changed) on a build from before D-013.
  await section('B127: providers get the verified (KYC) name once there is one: Quidax buys and quotes, mobile money payouts', async () => {
    await resetLimits();
    const kemi = await signUpAndIn('kemi_b28', 'ng_ngn', { legacyName: { firstName: 'Kemi', lastName: 'Bello' } });
    const buy = () => api('POST', '/crypto/buy', { token: kemi.token, body: { idempotencyKey: randomUUID(), amount: 5000, token: 'USDT', network: 'tron', pin: PIN } });
    const initsBeforePre = quidax.buyInits.length;
    const tradesBeforePre = await prisma.cryptoTradeTransaction.count({ where: { userId: kemi.userId } });
    const preKyc = await buy();
    const preQuote = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=7300', { token: kemi.token });
    check('D-019 A: before identity verification a buy and a buy quote are refused (400 "Verify your identity before buying crypto"), no Quidax order placed, no trade stored; the typed name is never sent',
      preKyc.status === 400 && preKyc.body.message === 'Verify your identity before buying crypto'
      && preQuote.status === 400 && preQuote.body.message === 'Verify your identity before buying crypto'
      && quidax.buyInits.length === initsBeforePre && (await prisma.cryptoTradeTransaction.count({ where: { userId: kemi.userId } })) === tradesBeforePre,
      { buy: [preKyc.status, preKyc.body?.message], quote: [preQuote.status, preQuote.body?.message], inits: quidax.buyInits.length - initsBeforePre });
    dojahEntity = kycRecord(kemi, { name: ['KEMI', 'ADUNNI', 'BELLO-JONES'] });
    const kemiKyc = await kycWebhook(kemi);
    const kemiProfile = await kycProfile(kemi);
    await resetLimits();
    const postKyc = await buy();
    const postCustomer = quidax.buyInits.at(-1)?.customer;
    const initsBeforeQuote = quidax.buyInits.length;
    const quote = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=7300', { token: kemi.token });
    const quoteInits = quidax.buyInits.slice(initsBeforeQuote);
    const quoteCustomer = quoteInits[0]?.customer;
    const kemiRow = await prisma.user.findUnique({ where: { id: kemi.userId } });
    check('B127, B28.1 F8: once verified, a buy (and a buy quote, which placed exactly one new Quidax order) names the customer by the verified first and last name, not the sign-up name; the display name is unchanged',
      kemiKyc.status === 200 && kemiProfile.identityVerified === true && postKyc.status === 201
      && postCustomer?.first_name === 'KEMI' && postCustomer?.last_name === 'BELLO-JONES'
      && quote.status === 200 && quoteInits.length === 1 && quoteCustomer?.first_name === 'KEMI' && quoteCustomer?.last_name === 'BELLO-JONES'
      && kemiRow.fullName === 'Kemi Bello' && kemiRow.firstName === 'Kemi' && kemiRow.lastName === 'Bello',
      { kyc: kemiKyc.status, verified: kemiProfile.identityVerified, buy: [postKyc.status, postKyc.body?.message], customer: postCustomer, quote: [quote.status, quote.body?.message], quoteInits: quoteInits.length, quoteCustomer, display: kemiRow.fullName });

    // ---- B127: a mobile money payout names the recipient (the customer) by the verified parts too.
    const ama = await signUpAndIn('ama_b28', 'gh_ghs', { legacyName: { firstName: 'Ama', lastName: 'Mensah' } });
    const amaDeposit = await deposit(ama.email, 1_000, { currency: 'GHS' });
    const method = await prisma.paymentMethod.findFirstOrThrow();
    const amaMomo = await prisma.payoutAccount.create({
      data: { userId: ama.userId, paymentMethodId: method.id, methodType: 'MOBILE_MONEY', accountName: 'Ama Mensah', accountNumber: '233241230028', bankName: 'MTN', currencyCode: 'GHS', countryCode: 'GH', isVerified: true, isDefault: true },
    });
    flw.payoutMode = 'accept';
    await resetLimits();
    // D-019 A: before verification, the payout is refused before anything is debited or sent.
    const directBeforePre = flw.directTransferCalls.length;
    const amaPre = await api('POST', '/pay/withdraw', { token: ama.token, body: { amount: '100', payoutAccountId: amaMomo.id, pin: PIN } });
    check('D-019 A: before identity verification a mobile money withdrawal is refused (400 "Verify your identity before withdrawing to mobile money"): nothing debited, no withdrawal row, nothing sent',
      amaDeposit.response.status === 200 && amaPre.status === 400 && amaPre.body.message === 'Verify your identity before withdrawing to mobile money'
      && (await balanceOf(ama.userId, 'GHS')).equals(1000) && flw.directTransferCalls.length === directBeforePre
      && (await prisma.fiatTransaction.count({ where: { userId: ama.userId, type: 'WITHDRAW' } })) === 0,
      { status: amaPre.status, body: amaPre.body, balance: String(await balanceOf(ama.userId, 'GHS')) });
    dojahEntity = kycRecord(ama, { name: ['AMA', 'SERWAA', 'MENSAH'] });
    const amaKyc = await kycWebhook(ama);
    await resetLimits();
    const directBefore = flw.directTransferCalls.length;
    const amaWithdraw = await api('POST', '/pay/withdraw', { token: ama.token, body: { amount: '100', payoutAccountId: amaMomo.id, pin: PIN } });
    const amaCall = flw.directTransferCalls.slice(directBefore).at(-1);
    check('B127: once verified, a mobile money withdrawal names the recipient by the verified parts (first; middle and last), not the sign-up name',
      amaKyc.status === 200 && amaDeposit.response.status === 200 && amaWithdraw.status === 201
      && amaCall?.payment_instruction?.recipient?.name?.first === 'AMA' && amaCall?.payment_instruction?.recipient?.name?.last === 'SERWAA MENSAH',
      { kyc: amaKyc.status, deposit: amaDeposit.response.status, withdraw: [amaWithdraw.status, amaWithdraw.body?.message], name: amaCall?.payment_instruction?.recipient?.name });
    await prisma.fiatTransaction.updateMany({ where: { userId: ama.userId, type: 'WITHDRAW', status: { in: ['PENDING', 'PROCESSING'] } }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
  });

  await section('D-019 A: a verified identity is required for virtual accounts and mobile money accounts (fail closed, B118)', async () => {
    await resetLimits();
    // ---- Naira virtual account (POST /profile/virtual-account and payment-setup).
    const vee = await signUpAndIn('vee_d019', 'ng_ngn', { fullName: 'Vee Ade' });
    const vaBefore = flw.virtualAccountCalls.length;
    const veeBvn = String(nodeCrypto.randomInt(10_000_000_000, 100_000_000_000));
    const vaUnverified = await api('POST', '/profile/virtual-account', { token: vee.token });
    const setupUnverified = await api('POST', '/profile/payment-setup', { token: vee.token });
    // B118: kycStatus VERIFIED alone (no verified flag, no verified name) used to pass UserIdVerificationGuard.
    await prisma.userProfile.update({ where: { userId: vee.userId }, data: { kycStatus: 'VERIFIED', identityType: 'bvn', ...vaultOf().seal(vee.userId, 'bvn', veeBvn) } });
    const vaStatusOnly = await api('POST', '/profile/virtual-account', { token: vee.token });
    // The flag without readable name parts is refused too (never named by the typed name).
    await prisma.userProfile.update({ where: { userId: vee.userId }, data: { identityVerified: true } });
    const vaFlagOnly = await api('POST', '/profile/virtual-account', { token: vee.token });
    check('D-019 A, B118: an unverified customer cannot create a virtual account (400 "Verify your identity before creating a virtual account", also via payment-setup), nor one with only kycStatus VERIFIED or only the verified flag (no KYC name); Flutterwave is never called, nothing stored',
      vaUnverified.status === 400 && vaUnverified.body.message === 'Verify your identity before creating a virtual account'
      && setupUnverified.status === 400 && setupUnverified.body.message === 'Verify your identity before creating a virtual account'
      && vaStatusOnly.status === 400 && vaStatusOnly.body.message === 'Verify your identity before creating a virtual account'
      && vaFlagOnly.status === 400 && vaFlagOnly.body.message !== undefined
      && flw.virtualAccountCalls.length === vaBefore && (await prisma.virtualAccount.count({ where: { userId: vee.userId } })) === 0,
      { unverified: [vaUnverified.status, vaUnverified.body?.message], setup: [setupUnverified.status, setupUnverified.body?.message], statusOnly: [vaStatusOnly.status, vaStatusOnly.body?.message], flagOnly: [vaFlagOnly.status, vaFlagOnly.body?.message] });
    await prisma.userProfile.update({ where: { userId: vee.userId }, data: kycNameCols('VEE', 'OLA', 'ADEBAYO') });
    const vaVerified = await api('POST', '/profile/virtual-account', { token: vee.token });
    const vaCall = flw.virtualAccountCalls.at(-1);
    check('D-019 A: once verified, the virtual account is created in the verified (KYC) name: first, then middle and last; never the typed name',
      vaVerified.status === 201 && flw.virtualAccountCalls.length === vaBefore + 1 && vaCall?.firstname === 'VEE' && vaCall?.lastname === 'OLA ADEBAYO' && vaCall?.bvn === veeBvn
      && (await prisma.virtualAccount.count({ where: { userId: vee.userId } })) === 1,
      { status: vaVerified.status, body: vaVerified.body, call: vaCall && { firstname: vaCall.firstname, lastname: vaCall.lastname } });

    // ---- Mobile money accounts (POST /profile/mobile-money/account and POST /profile/mobile-money).
    const mo = await signUpAndIn('mo_d019', 'gh_ghs', { fullName: 'Mo Typed' });
    const provision = () => api('POST', '/profile/mobile-money/account', { token: mo.token });
    const link = () => api('POST', '/profile/mobile-money', { token: mo.token, body: { network: 'MTN', phoneNumber: '233241239901' } });
    const provisionUnverified = await provision();
    const linkUnverified = await link();
    await prisma.userProfile.update({ where: { userId: mo.userId }, data: { kycStatus: 'VERIFIED' } });
    const linkStatusOnly = await link();
    check('D-019 A, B118: an unverified customer cannot link a mobile money account by either route (400 "Verify your identity before linking a mobile money account"), nor with only kycStatus VERIFIED; nothing stored',
      [provisionUnverified, linkUnverified, linkStatusOnly].every((r) => r.status === 400 && r.body.message === 'Verify your identity before linking a mobile money account')
      && (await prisma.payoutAccount.count({ where: { userId: mo.userId } })) === 0,
      { provision: [provisionUnverified.status, provisionUnverified.body?.message], link: [linkUnverified.status, linkUnverified.body?.message], statusOnly: [linkStatusOnly.status, linkStatusOnly.body?.message] });
    // A stored KYC name whose verified flag was cleared (a revoked verification) is not a verified identity either.
    await prisma.userProfile.update({ where: { userId: mo.userId }, data: kycNameCols('MO', 'KWAME', 'MENSAH') });
    const linkRevoked = await link();
    check('D-019 A: a stored KYC name without the verified flag (a revoked verification) is refused too: both the flag and the name are required',
      linkRevoked.status === 400 && linkRevoked.body.message === 'Verify your identity before linking a mobile money account'
      && (await prisma.payoutAccount.count({ where: { userId: mo.userId } })) === 0,
      [linkRevoked.status, linkRevoked.body?.message]);
    await prisma.userProfile.update({ where: { userId: mo.userId }, data: { identityVerified: true } });
    await resetLimits();
    // Provision first: provisioning answers "already exists" once any mobile money account is linked (existing rule).
    const provisionVerified = await provision();
    const linkVerified = await link();
    const moAccounts = await prisma.payoutAccount.findMany({ where: { userId: mo.userId, methodType: 'MOBILE_MONEY' }, select: { accountName: true } });
    check('D-019 A: once verified, both routes link the mobile money account in the verified (KYC) name, never the typed one',
      linkVerified.status < 300 && provisionVerified.status < 300 && moAccounts.length === 2 && moAccounts.every((a) => a.accountName === 'MO KWAME MENSAH'),
      { link: [linkVerified.status, linkVerified.body?.message], provision: [provisionVerified.status, provisionVerified.body?.message], accounts: moAccounts });
  });

  await section('D-019 C: PATCH /user/me/name corrects the name before identity verification only', async () => {
    await resetLimits();
    const ned = await signUpAndIn('ned_d019', 'ng_ngn', { fullName: 'Ned Typo' });
    const rename = (body, token = ned.token) => api('PATCH', '/user/me/name', { token, body });
    const nameAudits = () => prisma.userAuditLog.count({ where: { userId: ned.userId, action: 'NAME_CHANGED' } });
    const meBefore = await api('GET', '/user/me', { token: ned.token });
    const renamed = await rename({ fullName: '  Nedu   Okafor-Obi ' });
    const nedRow = await prisma.user.findUnique({ where: { id: ned.userId } });
    check('D-019 C: before verification the name is changed (200 { message, user }): fullName normalised, first = the first word, last = the rest, in one write; /user/me said nameEditable true; one NAME_CHANGED audit row with no name in it',
      meBefore.body.nameEditable === true && renamed.status === 200 && renamed.body.message === 'Your name has been updated'
      && renamed.body.user?.fullName === 'Nedu Okafor-Obi' && renamed.body.user?.firstName === 'Nedu' && renamed.body.user?.lastName === 'Okafor-Obi'
      && nedRow.fullName === 'Nedu Okafor-Obi' && nedRow.firstName === 'Nedu' && nedRow.lastName === 'Okafor-Obi' && (await nameAudits()) === 1
      && !(await prisma.userAuditLog.findFirst({ where: { userId: ned.userId, action: 'NAME_CHANGED' } })).description.includes('Nedu'),
      { me: meBefore.body?.nameEditable, status: renamed.status, body: renamed.body, row: [nedRow.fullName, nedRow.firstName, nedRow.lastName] });
    const again = await rename({ fullName: 'Nedu Okafor-Obi' });
    check('D-019 C: the same name again is a 200 that changes and records nothing (idempotent)',
      again.status === 200 && again.body.user?.fullName === 'Nedu Okafor-Obi' && (await nameAudits()) === 1, { status: again.status, audits: await nameAudits() });

    const invalid = [];
    for (const [label, body, message] of [
      ['one name', { fullName: 'Nedu' }, NAME_TWO_WORDS],
      ['digits', { fullName: 'Nedu 0kafor' }, 'Full name can only contain letters, spaces, hyphens, apostrophes and full stops'],
      ['a zero-width joiner', { fullName: 'Ne‍du Okafor' }, 'Full name can only contain letters, spaces, hyphens, apostrophes and full stops'],
      ['missing', {}, 'fullName is required'],
      ['an extra field', { fullName: 'Nedu Okafor', firstName: 'X' }, 'property firstName should not exist'],
    ]) {
      const res = await rename(body);
      const messages = Array.isArray(res.body.message) ? res.body.message : [res.body.message];
      invalid.push({ label, status: res.status, messages, ok: res.status === 422 && messages.includes(message) });
    }
    const unchanged = await prisma.user.findUnique({ where: { id: ned.userId } });
    check('D-019 C: an invalid name is a 422 with the sign-up rule\'s reason (one name, digits, invisible characters, missing, unknown fields); nothing changed',
      invalid.every((r) => r.ok) && unchanged.fullName === 'Nedu Okafor-Obi', invalid);
    const noSession = await api('PATCH', '/user/me/name', { body: { fullName: 'Nedu Okafor' } });
    check('D-019 C: without a session it is a 401', noSession.status === 401, noSession.status);

    await resetLimits();
    const locked = [];
    for (const [label, data, message] of [
      ['verification in progress', { idVerificationIsProcessing: true }, 'Your name cannot be changed while your identity verification is in progress.'],
      ['under review', { idVerificationIsProcessing: false, isUnderReview: true }, 'Your name cannot be changed while your identity verification is in progress.'],
      ['verified', { isUnderReview: false, identityVerified: true, ...kycNameCols('NEDU', null, 'OKAFOR-OBI') }, 'Your name can no longer be changed because your identity has been verified.'],
      ['a verified name without the flag', { identityVerified: false }, 'Your name can no longer be changed because your identity has been verified.'],
    ]) {
      await prisma.userProfile.update({ where: { userId: ned.userId }, data });
      const me = await api('GET', '/user/me', { token: ned.token });
      const res = await rename({ fullName: 'Nedu Changed' });
      locked.push({ label, status: res.status, message: res.body.message, editable: me.body.nameEditable, ok: res.status === 409 && res.body.message === message && me.body.nameEditable === false });
    }
    const after = await prisma.user.findUnique({ where: { id: ned.userId } });
    check('D-019 C: while a verification is in progress or under review, and once there is a verified identity (the flag or a stored KYC name), the name is refused (409) and nameEditable is false; nothing changed',
      locked.every((r) => r.ok) && after.fullName === 'Nedu Okafor-Obi' && (await nameAudits()) === 1, locked);

    // A verification decided while a rename waits on the profile lock is seen by the rename (refused), never overwritten.
    const pat = await signUpAndIn('pat_d019', 'ng_ngn', { fullName: 'Pat Early' });
    let racedRename;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT user_id FROM user_profiles WHERE user_id = ${pat.userId}::uuid FOR UPDATE`;
      const pending = api('PATCH', '/user/me/name', { token: pat.token, body: { fullName: 'Pat Late' } });
      let waiting = 0;
      for (let i = 0; i < 100 && waiting === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
        waiting = Number((await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0].n);
      }
      await tx.userProfile.update({ where: { userId: pat.userId }, data: { identityVerified: true, ...kycNameCols('PAT', null, 'EARLY') } });
      racedRename = { pending, waiting };
    }, { timeout: 10_000 });
    const racedResult = await racedRename.pending;
    check('D-019 C: a rename that waited on the profile lock while the verification was written (overlap observed in pg_locks) is refused (409), the verified name kept',
      racedRename.waiting >= 1 && racedResult.status === 409 && (await prisma.user.findUnique({ where: { id: pat.userId } })).fullName === 'Pat Early',
      { waiting: racedRename.waiting, status: racedResult.status, body: racedResult.body });
  });

  await section('B190: Dojah judges the typed name as it stands under the profile lock', async () => {
    await resetLimits();
    const zara = await signUpAndIn('zara_b190', 'ng_ngn', { fullName: 'Zara Smith' });
    dojahEntity = kycRecord(zara, { name: ['ZARA', 'OKE', 'SMITH'] });
    const dojahSvc = app.get(DojahService);
    const fetchRecord = dojahSvc.getVerification;
    // The name changes after the webhook read the customer and before it takes the lock (an edit that committed then).
    const res = await withPatched(dojahSvc, 'getVerification', async (reference) => {
      const record = await fetchRecord.call(dojahSvc, reference);
      await prisma.user.update({ where: { id: zara.userId }, data: { fullName: 'Bola Ade', firstName: 'Bola', lastName: 'Ade' } });
      return record;
    }, () => kycWebhook(zara));
    const profile = await kycProfile(zara);
    check('B190: a name edit that lands while Dojah is asked is what gets judged: "Bola Ade" against ZARA OKE SMITH is not approved (it was, against the stale "Zara Smith")',
      res.status === 200 && profile.identityVerified === false, { status: res.status, verified: profile.identityVerified, kycStatus: profile.kycStatus });
  });

  await section('D-019 D: one username change, legacy rule plus reserved words, 409 on a taken name or a second change', async () => {
    await resetLimits();
    const una = await signUpAndIn('una_d019', 'ng_ngn', { fullName: 'Una Name' });
    const ben = await signUpAndIn('ben_d019', 'ng_ngn', { fullName: 'Ben Name' });
    const change = (who, username) => api('PATCH', '/user/me/username', { token: who.token, body: { username } });
    const rowOf = (who) => prisma.user.findUnique({ where: { id: who.userId }, select: { username: true, usernameChangedAt: true } });
    const unaBefore = await rowOf(una);
    const meBefore = await api('GET', '/user/me', { token: una.token });

    const invalid = [];
    for (const [username, message] of [
      ['ab', 'username must be longer than or equal to 3 characters'],
      ['a'.repeat(21), 'username must be shorter than or equal to 20 characters'],
      ['has space', 'username can only contain letters, numbers, and underscores'],
      ['émile', 'username can only contain letters, numbers, and underscores'],
      ['TenCoinX_Help', 'This username is reserved. Please choose another one.'],
      ['ad_min7', 'This username is reserved. Please choose another one.'],
      ['the_tcx_guy', 'This username is reserved. Please choose another one.'],
      ['official1', 'This username is reserved. Please choose another one.'],
    ]) {
      const res = await change(una, username);
      const messages = Array.isArray(res.body.message) ? res.body.message : [res.body.message];
      invalid.push({ username, status: res.status, messages, ok: res.status === 422 && messages.includes(message) });
    }
    await resetLimits();
    const taken = await change(una, ben.username.toUpperCase());
    const afterRefusals = await rowOf(una);
    check('D-019 D: a username that breaks the legacy rule or contains a reserved word (tencoinx, admin split by "_", tcx, official) is a 422; another customer\'s username (any case) is a 409 "username already taken" from the unique index; none of them uses the change',
      invalid.every((r) => r.ok) && taken.status === 409 && taken.body.message === 'username already taken'
      && afterRefusals.username === unaBefore.username && afterRefusals.usernameChangedAt === null,
      { invalid, taken: [taken.status, taken.body?.message], row: afterRefusals });

    const first = await change(una, '  Una_Writes ');
    const unaAfter = await rowOf(una);
    const meAfter = await api('GET', '/user/me', { token: una.token });
    check('D-019 D: the first change is a 200 { message, user }: stored trimmed and lower case, username_changed_at set; /user/me usernameChangeAvailable goes from true to false; one USERNAME_CHANGED audit row',
      meBefore.body.usernameChangeAvailable === true && first.status === 200 && first.body.message === 'Your username has been updated' && first.body.user?.username === 'una_writes'
      && unaAfter.username === 'una_writes' && unaAfter.usernameChangedAt instanceof Date && meAfter.body.usernameChangeAvailable === false
      && (await prisma.userAuditLog.count({ where: { userId: una.userId, action: 'USERNAME_CHANGED' } })) === 1,
      { status: first.status, body: first.body, row: unaAfter, before: meBefore.body?.usernameChangeAvailable, after: meAfter.body?.usernameChangeAvailable });
    const same = await change(una, 'UNA_WRITES');
    const second = await change(una, 'una_again');
    check('D-019 D: asking again for the username already held is a 200 that changes nothing; a second change is a 409 "You have already changed your username once; it cannot be changed again."',
      same.status === 200 && second.status === 409 && second.body.message === 'You have already changed your username once; it cannot be changed again.'
      && (await rowOf(una)).username === 'una_writes' && (await rowOf(una)).usernameChangedAt.getTime() === unaAfter.usernameChangedAt.getTime(),
      { same: [same.status, same.body?.message], second: [second.status, second.body?.message] });

    // Two customers claiming one free username at once: one 200, one 409 from the unique index, never a 500.
    await resetLimits();
    const cy = await signUpAndIn('cy_d019', 'ng_ngn', { fullName: 'Cy Name' });
    const both = await Promise.all([change(ben, 'wanted_name'), change(cy, 'wanted_name')]);
    const claimed = await prisma.user.findMany({ where: { id: { in: [ben.userId, cy.userId] } }, select: { username: true, usernameChangedAt: true } });
    check('D-019 D: two customers racing for one username: exactly one 200 and one 409 "username already taken"; the loser keeps the change unused',
      both.map((r) => r.status).sort().join(',') === '200,409' && both.some((r) => r.body.message === 'username already taken')
      && claimed.filter((c) => c.username === 'wanted_name').length === 1 && claimed.filter((c) => c.usernameChangedAt === null).length === 1,
      { statuses: both.map((r) => [r.status, r.body?.message]), claimed });
    // One customer sending two different changes at once: the user row lock lets exactly one through.
    const dee = await signUpAndIn('dee_d019', 'ng_ngn', { fullName: 'Dee Name' });
    const twice = await Promise.all([change(dee, 'dee_one'), change(dee, 'dee_two')]);
    const deeRow = await rowOf(dee);
    check('D-019 D: two different changes by one customer at once: exactly one applies (200), the other is the 409 "already changed"',
      twice.map((r) => r.status).sort().join(',') === '200,409' && ['dee_one', 'dee_two'].includes(deeRow.username) && deeRow.usernameChangedAt !== null,
      { statuses: twice.map((r) => [r.status, r.body?.message]), row: deeRow });

    // A legacy sign-up chose its username, and still has its one change (documented in NOTES, D-019).
    await resetLimits();
    const leg = await signUpAndIn('leg_d019', 'ng_ngn');
    const legChange = await change(leg, 'leg_renamed');
    check('D-019 D: a legacy sign-up that chose its username still has its one change (username_changed_at starts null)',
      legChange.status === 200 && (await rowOf(leg)).username === 'leg_renamed', { status: legChange.status, body: legChange.body });

    // Rate limited like the other profile writes: 10 per session in 15 minutes.
    await resetLimits();
    const burst = [];
    for (let i = 0; i < 11; i += 1) burst.push((await change(leg, 'x')).status);
    await resetLimits();
    check('D-019 C/D: profile edits are rate limited per session (the 11th within 15 minutes is a 429)', burst.slice(0, 10).every((st) => st === 422) && burst[10] === 429, burst);
  });

  // ------------------------------------------------------------------------------------------------------------------
  // B28.2
  // ------------------------------------------------------------------------------------------------------------------
  const PHONE_TAKEN_MSG = 'This phone number is already linked to another account';
  const otpFor = async (session, phone, extra = {}) => {
    const request = await api('POST', '/profile/phone-number/otp', { token: session.token, body: { phoneNumber: phone }, ...extra });
    return request;
  };
  const verifyOtp = (session, digits) => api('POST', '/profile/phone-number/verify', { token: session.token, body: { code: smsCodes.get(digits) } });
  const phoneRow = (userId) => prisma.user.findUnique({ where: { id: userId }, select: { phone: true, phoneVerified: true, deletedAt: true, profile: { select: { phoneVerified: true } } } });
  /**
   * B28.2: holds any UPDATE of users that verifies `phone` open for `seconds`, so a concurrent confirmation of the same
   * number must wait on the first one's advisory lock (seen as an ungranted advisory lock in pg_locks). Returns the most
   * advisory waiters observed while `run` was in flight.
   */
  const withHeldPhoneVerification = async (phone, seconds, run) => {
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_hold_phone_verify() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${Number(seconds)}); RETURN NEW; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER e2e_hold_phone_verify AFTER UPDATE ON users FOR EACH ROW WHEN (NEW.phone = '${phone.replace(/\D/g, '')}' AND NEW.phone_verified) EXECUTE FUNCTION e2e_hold_phone_verify()`);
    let waiters = 0;
    let done = false;
    const watch = (async () => {
      while (!done) {
        const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        waiters = Math.max(waiters, n);
        await sleep(20);
      }
    })();
    try {
      return { result: await run(), waiters };
    } finally {
      done = true;
      await watch;
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_hold_phone_verify ON users');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_hold_phone_verify()');
    }
  };

  await section('B28.2 N1: one trunk 0 after every served calling code, national number lengths per country', async () => {
    const phoneUtil = dist('utils/phone.util');
    const trunkCountries = [['234', '8031234567'], ['233', '241234567'], ['254', '712345678'], ['255', '712345678'], ['256', '772123456'], ['250', '788123456'], ['260', '971234567'], ['265', '991234567'], ['251', '911234567']];
    const trunk = trunkCountries.map(([cc, n]) => ({
      cc,
      plain: phoneUtil.e164Digits(`+${cc}${n}`),
      typedWithZero: phoneUtil.e164Digits(`+${cc}0${n}`),
      spaced: phoneUtil.e164Digits(` +${cc} 0${n.slice(0, 3)} ${n.slice(3)} `),
      twoZeros: phoneUtil.e164Digits(`+${cc}00${n}`),
      short: phoneUtil.e164Digits(`+${cc}${n.slice(1)}`),
      long: phoneUtil.e164Digits(`+${cc}${n}1`),
      want: `${cc}${n}`,
    }));
    check('B28.2 N1: after +234, +233, +254, +255, +256, +250, +260, +265 and +251 exactly one trunk 0 is dropped ("+254 0712..." is 254712...), a second is refused, and a national number one digit short or long is refused',
      trunk.every((r) => r.plain === r.want && r.typedWithZero === r.want && r.spaced === r.want && r.twoZeros === null && r.short === null && r.long === null), trunk.filter((r) => !(r.plain === r.want && r.typedWithZero === r.want && r.spaced === r.want && r.twoZeros === null && r.short === null && r.long === null)));
    const other = {
      cm: phoneUtil.e164Digits('+237 671 23 45 67'), cmZero: phoneUtil.e164Digits('+237 0671234567'),
      sn: phoneUtil.e164Digits('+221 77 123 45 67'), snZero: phoneUtil.e164Digits('+221 0771234567'),
      ci: phoneUtil.e164Digits('+225 07 07 12 34 56'), ciNoZero: phoneUtil.e164Digits('+225 707 12 34 56'),
      za: phoneUtil.e164Digits('+27 82 123 4567'), gb: phoneUtil.e164Digits('+44 7911 123456'),
    };
    check('B28.2 N1: Cameroon (+237) and Senegal (+221) have no trunk prefix (a 0 makes the number too long: refused); Côte d\'Ivoire (+225) keeps its 0 and refuses a number without it (9 digits); other calling codes keep the plain E.164 rule',
      other.cm === '237671234567' && other.cmZero === null && other.sn === '221771234567' && other.snZero === null && other.ci === '2250707123456' && other.ciNoZero === null
      && other.za === '27821234567' && other.gb === '447911123456', other);
    // Property: e164Digits is idempotent and its output always matches the stored CHECK, over random inputs.
    const pattern = /^[1-9][0-9]{6,14}$/;
    const codes = ['234', '233', '254', '255', '256', '250', '260', '265', '251', '237', '221', '225', '27', '44', '1'];
    let idempotent = 0; let accepted = 0; const broken = [];
    for (let i = 0; i < 3000; i += 1) {
      const cc = codes[i % codes.length];
      const len = 5 + (i * 7) % 11;
      let digits = '';
      for (let j = 0; j < len; j += 1) digits += String(nodeCrypto.randomInt(10));
      const input = `${i % 2 ? '+' : ''}${cc}${i % 3 ? '' : '0'}${digits}`;
      const out = phoneUtil.e164Digits(input);
      if (out === null) continue;
      accepted += 1;
      if (phoneUtil.e164Digits(out) === out && pattern.test(out)) idempotent += 1; else broken.push({ input, out });
    }
    check('B28.2 N1 (property, 3000 random inputs): every accepted number is a fixed point of e164Digits and passes users_phone_e164_check',
      accepted > 300 && idempotent === accepted, { accepted, idempotent, broken: broken.slice(0, 5) });

    // Over HTTP: the shipped app sends the country prefix plus what was typed ("+254" + "0712345678").
    await resetLimits();
    const ke = await rawSignup('kephone', { fullName: 'Wanjiru Kamau' }, { phone: '+2540712345678' });
    const keRow = await prisma.user.findUnique({ where: { email: ke.email } });
    const keSession = await signIn(ke.email);
    const keOtp = await otpFor(keSession, '+254 0712 345 678');
    const keVerify = await verifyOtp(keSession, '254712345678');
    const keDuplicate = await rawSignup('kephone', { fullName: 'Wanjiru Kamau' }, { phone: '254712345678' });
    check('B28.2 N1: Kenya "+254" + "0712345678" is stored as 254712345678; once verified, a sign-up with 254712345678 is "phone number already registered" (409), nothing stored',
      ke.status === 201 && keRow?.phone === '254712345678' && keOtp.status === 201 && keVerify.status === 201
      && keDuplicate.status === 409 && keDuplicate.body.message === 'phone number already registered' && (await usersByEmail(keDuplicate.email)) === 0,
      { ke: [ke.status, keRow?.phone], otp: keOtp.status, verify: [keVerify.status, keVerify.body?.message], dup: [keDuplicate.status, keDuplicate.body?.message] });
    const ug = await rawSignup('ugphone', { fullName: 'Okello Mugisha' }, { phone: '+2560772123456' });
    const ugRow = await prisma.user.findUnique({ where: { email: ug.email } });
    const ugSession = await signIn(ug.email);
    const ugOtp = await otpFor(ugSession, '+2560772123456');
    const ugVerify = await verifyOtp(ugSession, '256772123456');
    const ugDuplicate = await rawSignup('ugphone', { fullName: 'Okello Mugisha' }, { phone: '+256 772 123 456' });
    check('B28.2 N1: Uganda "+256" + "0772123456" is stored as 256772123456; once verified, "+256 772 123 456" is the same number (409)',
      ug.status === 201 && ugRow?.phone === '256772123456' && ugOtp.status === 201 && ugVerify.status === 201 && ugDuplicate.status === 409 && ugDuplicate.body.message === 'phone number already registered',
      { ug: [ug.status, ugRow?.phone], verify: ugVerify.status, dup: [ugDuplicate.status, ugDuplicate.body?.message] });
    const ci = await rawSignup('ciphone', { fullName: 'Kouassi Yao' }, { phone: '+2250707123457' });
    const ciRow = await prisma.user.findUnique({ where: { email: ci.email } });
    check('B28.2 N1: Côte d\'Ivoire keeps its 0 (+225 0707123457 is 2250707123457)', ci.status === 201 && ciRow?.phone === '2250707123457', { status: ci.status, stored: ciRow?.phone });
    const wrongLength = [];
    for (const [phone, message] of [
      ['+254 71234567', 'This phone number should have 9 digits after +254'],
      ['+2540712345', 'This phone number should have 9 digits after +254'],
      ['+234 803 123 456', 'This phone number should have 10 digits after +234'],
      ['+225 707 12 34 56', 'This phone number should have 10 digits after +225'],
      ['+237 0671234567', 'This phone number should have 9 digits after +237'],
    ]) {
      const res = await rawSignup('lenphone', { fullName: 'Len Phone' }, { phone });
      wrongLength.push({ phone, status: res.status, message: res.body?.message, expected: message, stored: await usersByEmail(res.email), ok: res.status === 422 && asList(res.body?.message).includes(message) && (await usersByEmail(res.email)) === 0 });
    }
    const otpWrongLength = await otpFor(keSession, '+254 7123 4567');
    check('B28.2 N1: a number with the wrong length for its country is a 422 that says how many digits it needs ("This phone number should have 9 digits after +254"), at sign-up and on the phone-code route; nothing stored',
      wrongLength.every((r) => r.ok) && otpWrongLength.status === 422 && asList(otpWrongLength.body?.message).includes('This phone number should have 9 digits after +254'),
      { wrongLength: wrongLength.filter((r) => !r.ok), otp: [otpWrongLength.status, otpWrongLength.body?.message] });
    // The SMS budget per destination reads the stored form too, so a trunk 0 does not buy a fresh budget.
    await resetLimits();
    const ip = (n) => ({ 'x-forwarded-for': `203.0.113.${n}` });
    const sends = [];
    for (let n = 1; n <= 10; n += 1) sends.push((await otpFor(keSession, '254712345670', { headers: ip(n) })).status);
    const trunkForm = await otpFor(keSession, '+254 0712 345 670', { headers: ip(40) });
    await resetLimits();
    check('B28.2 N1: 10 SMS codes to 254712345670, then "+254 0712 345 670" from another address shares that budget (429)',
      sends.every((st) => st === 201) && trunkForm.status === 429, { sends, trunk: trunkForm.status });
  });

  await section('B28.2 N2, B174: a phone number belongs to the account that verifies it (squatters, takeover, races, deleted accounts)', async () => {
    await resetLimits();
    const profileSvc = app.get(dist('modules/profile/profile.service').ProfileService);
    const P = '2348091000001';
    const squat = await rawSignup('squat', { fullName: 'Sam Squat' }, { phone: `+${P}` });
    const owner = await rawSignup('owner', { fullName: 'Ola Owner' }, { phone: P });
    const holders = await prisma.user.findMany({ where: { phone: P }, select: { phoneVerified: true } });
    check('B28.2 N2: an unverified holder does not block the real owner\'s sign-up: both 201, both hold the number unverified',
      squat.status === 201 && owner.status === 201 && holders.length === 2 && holders.every((h) => h.phoneVerified === false),
      { squat: [squat.status, squat.body?.message], owner: [owner.status, owner.body?.message], holders });
    const ownerS = await signIn(owner.email);
    const squatS = await signIn(squat.email);
    const findByPhone = (query) => api('POST', '/pay/send/find-recipient', { token: bob.token, body: { searchBy: 'phone', query } });
    const lookupBefore = await findByPhone(`+${P}`);
    const ownerOtp = await otpFor(ownerS, `+${P.slice(0, 3)} 0${P.slice(3)}`);
    const ownerVerify = await verifyOtp(ownerS, P);
    const ownerRow = await phoneRow(ownerS.userId);
    const squatRow = await phoneRow(squatS.userId);
    const released = await prisma.userAuditLog.findMany({ where: { userId: squatS.userId, action: 'PHONE_RELEASED' } });
    check('B28.2 N2: the real owner\'s verification takes the number from the squatter: owner phone verified (user row and profile), the squatter\'s copy cleared with one PHONE_RELEASED audit row that does not quote the number',
      ownerOtp.status === 201 && ownerVerify.status === 201 && ownerRow.phone === P && ownerRow.phoneVerified === true && ownerRow.profile.phoneVerified === true
      && squatRow.phone === null && squatRow.phoneVerified === false && released.length === 1 && !released[0].description.includes(P.slice(3)),
      { otp: ownerOtp.status, verify: [ownerVerify.status, ownerVerify.body?.message], owner: ownerRow, squat: squatRow, released: released.length });
    const lookupAfter = await findByPhone(`+${P.slice(0, 3)} 0${P.slice(3, 6)} ${P.slice(6)}`);
    check('B28.2 N2, B180: find-recipient by phone finds only a VERIFIED holder (404 while only unverified accounts had it), and reads the query in the stored form ("+234 0809 ...")',
      lookupBefore.status === 404 && lookupAfter.status === 200 && lookupAfter.body.data.id === ownerS.userId,
      { before: lookupBefore.status, after: [lookupAfter.status, lookupAfter.body?.data?.id === ownerS.userId] });
    await resetLimits();
    const squatAgain = await otpFor(squatS, P);
    const lateSignup = await rawSignup('late', { fullName: 'Lee Late' }, { phone: P });
    check('B28.2 N2: once verified, the number is refused to everyone else: a code request is 409 "This phone number is already linked to another account", a sign-up 409 "phone number already registered"',
      squatAgain.status === 409 && squatAgain.body.message === PHONE_TAKEN_MSG && lateSignup.status === 409 && lateSignup.body.message === 'phone number already registered',
      { squat: [squatAgain.status, squatAgain.body?.message], signup: [lateSignup.status, lateSignup.body?.message] });

    // B174: asking for a code changes nothing until the code is confirmed.
    await resetLimits();
    const vic = await signUpAndIn('vic_b282', 'ng_ngn', { fullName: 'Vic Moves' });
    const vicBefore = await phoneRow(vic.userId);
    const newNumber = '2348091000002';
    const vicOtp = await otpFor(vic, `+${newNumber}`);
    const vicPending = await phoneRow(vic.userId);
    const pendingOtp = await prisma.otp.findFirst({ where: { userId: vic.userId, purpose: 'PHONE_VERIFICATION', verifiedAt: null } });
    const other = await rawSignup('pending', { fullName: 'Pen Ding' }, { phone: newNumber });
    const guardStill = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=7300', { token: vic.token });
    check('B174: a code request alone leaves users.phone and both verified flags as they were; the pending number waits on the code\'s row; it reserves nothing (another sign-up with it is 201); the old verified number still passes the phone guard',
      vicOtp.status === 201 && vicPending.phone === vicBefore.phone && vicPending.phoneVerified === true && vicPending.profile.phoneVerified === true
      && pendingOtp?.phone === newNumber && other.status === 201 && guardStill.body?.message !== 'Phone number verification is required before proceeding',
      { before: vicBefore, pending: vicPending, otpPhone: pendingOtp?.phone, other: other.status, guard: [guardStill.status, guardStill.body?.message] });
    const vicVerify = await verifyOtp(vic, newNumber);
    const vicAfter = await phoneRow(vic.userId);
    check('B174: confirming the code moves the verified number (users.phone and phone_verified, with the profile flag)',
      vicVerify.status === 201 && vicAfter.phone === newNumber && vicAfter.phoneVerified === true && vicAfter.profile.phoneVerified === true, { status: vicVerify.status, after: vicAfter });

    // Two accounts that both typed one number at sign-up confirm it at once. Each clears the other's unverified copy, so
    // without the number's lock they would lock each other's rows (a deadlock, a 500). The first holds its transaction
    // open, the second waits on the lock (observed), then finds the number verified: one success, one 409.
    await resetLimits();
    const Q = '2348091000003';
    const xenUp = await rawSignup('xen', { fullName: 'Xen Race' }, { phone: Q });
    const yulUp = await rawSignup('yul', { fullName: 'Yul Race' }, { phone: Q });
    const xen = await signIn(xenUp.email);
    const yul = await signIn(yulUp.email);
    const xenOtp = await otpFor(xen, Q);
    const xenCode = smsCodes.get(Q);
    const yulOtp = await otpFor(yul, Q);
    const yulCode = smsCodes.get(Q);
    const raced = await withHeldPhoneVerification(Q, 1, () => Promise.all([
      api('POST', '/profile/phone-number/verify', { token: xen.token, body: { code: xenCode } }),
      api('POST', '/profile/phone-number/verify', { token: yul.token, body: { code: yulCode } }),
    ]));
    const qHolders = await prisma.user.findMany({ where: { phone: Q, phoneVerified: true }, select: { id: true } });
    const loser = raced.result[0].status === 409 ? xen : yul;
    const loserRow = await phoneRow(loser.userId);
    check('B28.2 N2: two accounts that both typed one number confirm it at once (proved to overlap: one waited on the number\'s lock): one success (201, as the route answers) and one 409 "This phone number is already linked to another account", never a deadlock; one account holds it; the loser\'s unverified copy is cleared',
      xenUp.status === 201 && yulUp.status === 201 && xenOtp.status === 201 && yulOtp.status === 201 && raced.waiters >= 1 && raced.result.map((r) => r.status).sort().join(',') === '201,409'
      && raced.result.some((r) => r.body.message === PHONE_TAKEN_MSG) && qHolders.length === 1 && loserRow.phone === null && loserRow.phoneVerified === false,
      { waiters: raced.waiters, results: raced.result.map((r) => [r.status, r.body?.message]), holders: qHolders.length, loser: loserRow });

    // The partial unique index is the backstop: with both pre-checks bypassed, the write itself is refused (P2002 -> 409).
    await resetLimits();
    const zed = await signUpAndIn('zed_b282', 'ng_ngn', { fullName: 'Zed Backstop' });
    const zedBefore = await phoneRow(zed.userId);
    const backstop = await withPatched(profileSvc, 'verifiedPhoneHolder', async () => false, async () => {
      const request = await otpFor(zed, Q);
      const verify = await verifyOtp(zed, Q);
      return { request, verify };
    });
    const zedAfter = await phoneRow(zed.userId);
    check('B28.2 N2: with the pre-checks bypassed, verifying a number another account verified is refused by the partial unique index users_verified_phone_key: 409 "This phone number is already linked to another account", never a 500; nothing changed',
      backstop.request.status === 201 && backstop.verify.status === 409 && backstop.verify.body.message === PHONE_TAKEN_MSG
      && zedAfter.phone === zedBefore.phone && zedAfter.phoneVerified === true && (await prisma.user.count({ where: { phone: Q, phoneVerified: true } })) === 1,
      { request: backstop.request.status, verify: [backstop.verify.status, backstop.verify.body?.message], zed: zedAfter });
    const [index] = await prisma.$queryRaw`SELECT indexdef FROM pg_indexes WHERE indexname = 'users_verified_phone_key'`;
    check('B28.2 N2: the unique index on users.phone is partial, verified phones only (no full unique index on phone remains)',
      /UNIQUE INDEX users_verified_phone_key ON public\.users USING btree \(phone\) WHERE phone_verified/.test(index?.indexdef ?? '')
      && (await prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE tablename = 'users' AND indexdef LIKE 'CREATE UNIQUE INDEX%(phone)' `).length === 0,
      index?.indexdef);
    let verifiedWithoutPhone = null;
    try { await prisma.user.update({ where: { id: zed.userId }, data: { phone: null } }); } catch (error) { verifiedWithoutPhone = error; }
    check('B28.2 N2: the database refuses a verified phone flag without a phone (users_phone_verified_check)',
      verifiedWithoutPhone !== null && /users_phone_verified_check|23514|check constraint/i.test(`${verifiedWithoutPhone?.message} ${JSON.stringify(verifiedWithoutPhone?.meta ?? {})}`), String(verifiedWithoutPhone?.message).slice(0, 200));

    // A deleted account releases its number.
    await resetLimits();
    const del = await signUpAndIn('del_b282', 'ng_ngn', { fullName: 'Del Gone' });
    const deleted = await api('POST', '/user/delete-account', { token: del.token, body: { currentPassword: PASSWORD, confirmDelete: true } });
    const delRow = await phoneRow(del.userId);
    const heir = await rawSignup('heir', { fullName: 'Hal Heir' }, { phone: del.phone });
    const heirS = await signIn(heir.email);
    const heirOtp = await otpFor(heirS, del.phone);
    const heirVerify = await verifyOtp(heirS, del.phone);
    check('B28.2 N2: deleting an account releases its number (phone kept on the row, no longer verified): a new account signs up with it and verifies it',
      deleted.status === 200 && delRow.deletedAt !== null && delRow.phone === del.phone && delRow.phoneVerified === false && delRow.profile.phoneVerified === false
      && heir.status === 201 && heirOtp.status === 201 && heirVerify.status === 201 && (await phoneRow(heirS.userId)).phoneVerified === true,
      { deleted: deleted.status, row: delRow, heir: [heir.status, heirOtp.status, heirVerify.status, heirVerify.body?.message] });

    // The phone guard reads both flags; if they ever disagree it fails closed.
    await prisma.user.update({ where: { id: zed.userId }, data: { phoneVerified: false } });
    const guarded = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=7300', { token: zed.token });
    check('B28.2 N2: a profile marked phone-verified whose user row is not (the flags disagree) is refused by the phone guard (400)',
      guarded.status === 400 && guarded.body.message === 'Phone number verification is required before proceeding', { status: guarded.status, message: guarded.body?.message });
  });

  await section('B28.2 N3: masked verified names on lookups, a lookup budget, generated usernames that cannot be walked', async () => {
    const nm = dist('utils/name-match.util');
    const masked = [
      [['Tunde', null, 'Okafor'], 'Tunde O***'],
      [['Tunde', 'Adewale', 'Okafor'], 'Tunde A*** O***'],
      [['Tunde', 'Adewale Oluwaseun', 'Okafor'], 'Tunde A*** O*** O***'],
      [['Mary-Jane', null, 'O\'Neil Ade'], 'Mary-Jane O*** A***'],
      [['Ọlá', 'Ẹni', 'Ọ̀ṣun'.normalize('NFC')], 'Ọlá Ẹ*** Ọ***'],
      [['Ann', null, '𐐀ward'], 'Ann 𐐀***'],
      [['Mary Ann', 'Grace', 'Okafor'], 'Mary A*** G*** O***'],
    ].map(([parts, want]) => ({ parts, want, got: nm.maskVerifiedName(nm.verifiedNameFromParts(...parts)) }));
    check('B28.2 N3: maskVerifiedName keeps the first word and turns every other word into its initial plus "***" (middle names too; accented and non-BMP initials whole)',
      masked.every((r) => r.got === r.want), masked.filter((r) => r.got !== r.want));
    check('B28.2 N3: masking is on (MASK_RECIPIENT_VERIFIED_NAME), and a missing verified name stays null',
      nm.MASK_RECIPIENT_VERIFIED_NAME === true && nm.recipientVerifiedName(null) === null
      && nm.recipientVerifiedName(kycNameCols('TUNDE', 'ADE', 'OKAFOR')) === 'TUNDE A*** O***', nm.MASK_RECIPIENT_VERIFIED_NAME);

    await resetLimits();
    const luke = await signUpAndIn('luke_b282', 'ng_ngn', { fullName: 'Luke Looks' });
    const lookups = [];
    for (let i = 0; i < 31; i += 1) lookups.push((await api('POST', '/pay/send/find-recipient', { token: luke.token, headers: { 'x-forwarded-for': `198.51.100.${i + 1}` }, body: { searchBy: 'username', query: 'alice_e2e' } })).status);
    const otherSession = await api('POST', '/pay/send/find-recipient', { token: bob.token, body: { searchBy: 'username', query: 'alice_e2e' } });
    await resetLimits();
    check('B28.2 N3: find-recipient allows 30 lookups per 15 minutes per session, from any number of addresses; the 31st is a 429; another customer is unaffected',
      lookups.slice(0, 30).every((st) => st === 200) && lookups[30] === 429 && otherSession.status === 200, { lookups, other: otherSession.status });

    const un = dist('utils/username.util');
    let outOfRange = 0;
    for (const bad of [2 ** 40, -1, 1.5]) { try { un.generatedUsername(() => bad); } catch { outOfRange += 1; } }
    check('B28.2 N3: the generated suffix spans the whole space: draw 0 is "useraaaaaaaa", 2^40-1 is "user99999999"; a draw outside [0, 2^40) throws',
      un.generatedUsername(() => 0) === 'useraaaaaaaa' && un.generatedUsername(() => 2 ** 40 - 1) === 'user99999999' && outOfRange === 3 && un.GENERATED_SUFFIX_RANGE === 2 ** 40,
      { zero: un.generatedUsername(() => 0), max: un.generatedUsername(() => 2 ** 40 - 1), outOfRange });
    const drawn = Array.from({ length: 2000 }, () => un.generatedUsername(nodeCrypto.randomInt));
    const badDrawn = drawn.filter((u) => !GENERATED_USERNAME_RE.test(u) || !un.USERNAME_PATTERN.test(u) || u.length > un.USERNAME_MAX_LENGTH || /[01lo]/.test(u.slice(4)));
    check('B28.2 N3 (property, 2000 draws): every generated username is "user" + 8 of a-z and 2-9 without 0, 1, l or o, fits the username rule (3-20 of [a-zA-Z0-9_]), and no two are alike',
      badDrawn.length === 0 && new Set(drawn).size === drawn.length, { bad: badDrawn.slice(0, 5), distinct: new Set(drawn).size });
    // A draw that spells a reserved word ("user" + "teamaaaa") is redrawn rather than given out.
    const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
    const drawFor = (suffix) => [...suffix].reduce((acc, ch) => acc * 32 + alphabet.indexOf(ch), 0);
    const reservedDraw = await withScriptedSuffixes([drawFor('teamaaaa'), 987_654_321], () => rawSignup('redraw', { fullName: 'Ray Draw' }));
    const redrawRow = await prisma.user.findUnique({ where: { email: reservedDraw.result.email } });
    check('B28.2 N3: a generated candidate that contains a reserved word ("userteamaaaa") is never given out; the next draw is used',
      reservedDraw.result.status === 201 && redrawRow?.username === generatedFor(987_654_321) && reservedDraw.draws.length === 2, { status: reservedDraw.result.status, username: redrawRow?.username, draws: reservedDraw.draws });
  });

  await section('B28.2 N4: a KYC review held only for the name can be corrected, then verified', async () => {
    await resetLimits();
    const rename = (who, fullName) => api('PATCH', '/user/me/name', { token: who.token, body: { fullName } });
    const editable = async (who) => (await api('GET', '/user/me', { token: who.token })).body?.nameEditable;
    const ada = await signUpAndIn('ada_b282', 'ng_ngn', { fullName: 'Ada Obi' });
    dojahEntity = kycRecord(ada, { name: ['ADAEZE', null, 'NWOSU'] });
    const held = await kycWebhook(ada);
    const heldProfile = await kycProfile(ada);
    const reasons = (await kycHistory(ada)).at(-1)?.metaData?.reviewReasons;
    const adaEditable = await editable(ada);
    const fixed = await rename(ada, 'Adaeze Nwosu');
    const cleared = await kycProfile(ada);
    const clearedAudit = await prisma.userAuditLog.findFirst({ where: { userId: ada.userId, action: 'KYC_REVIEW_CLEARED' } });
    const retried = await kycWebhook(ada);
    const verified = await kycProfile(ada);
    check('B28.2 N4: a review held only for name_mismatch: nameEditable is true, the edit is a 200 that clears the review (processing and review off, one KYC_REVIEW_CLEARED row with the reason code), and the re-verification against the corrected name is approved',
      held.status === 200 && heldForReview(heldProfile) && JSON.stringify(reasons) === '["name_mismatch"]' && adaEditable === true
      && fixed.status === 200 && cleared.isUnderReview === false && cleared.idVerificationIsProcessing === false && cleared.identityVerified === false
      && JSON.stringify(clearedAudit?.meta) === '{"reasons":["name_mismatch"]}' && retried.status === 200 && verified.identityVerified === true,
      { reasons, editable: adaEditable, fixed: [fixed.status, fixed.body?.message], cleared: [cleared.isUnderReview, cleared.idVerificationIsProcessing], audit: clearedAudit?.meta, verified: verified.identityVerified });
    const afterVerified = await rename(ada, 'Ada Changed');
    check('B28.2 N4: once verified the name is locked again (409 "...identity has been verified.")',
      afterVerified.status === 409 && afterVerified.body.message === 'Your name can no longer be changed because your identity has been verified.', [afterVerified.status, afterVerified.body?.message]);

    const chu = await signUpAndIn('chu_b282', 'ng_ngn', { fullName: 'Chukwuemeka O.' });
    dojahEntity = kycRecord(chu, { name: ['CHUKWUEMEKA', null, 'OKAFOR'] });
    await kycWebhook(chu);
    const chuReasons = (await kycHistory(chu)).at(-1)?.metaData?.reviewReasons;
    const chuFix = await rename(chu, 'Chukwuemeka Okafor');
    const chuRetry = await kycWebhook(chu);
    check('B28.2 N4: a review held for profile_name_too_short (an initial for a surname) is cleared by the full name, and re-verification passes',
      JSON.stringify(chuReasons) === '["profile_name_too_short"]' && chuFix.status === 200 && chuRetry.status === 200 && (await kycProfile(chu)).identityVerified === true,
      { reasons: chuReasons, fix: [chuFix.status, chuFix.body?.message] });

    const ben = await signUpAndIn('ben_b282', 'ng_ngn', { fullName: 'Ben Ade' });
    dojahEntity = kycRecord(ben, { name: ['BENSON', null, 'ADEYEMI'], selfie: { status: true, message: 'ok', data: { liveness_score: 97, match_score: 60 } } });
    await kycWebhook(ben);
    const benReasons = (await kycHistory(ben)).at(-1)?.metaData?.reviewReasons ?? [];
    const benEditable = await editable(ben);
    const benFix = await rename(ben, 'Benson Adeyemi');
    check('B28.2 N4: a review with any reason that is not the name (here a low selfie match beside name_mismatch) still refuses the edit (409 "...in progress."), nameEditable false, the review kept',
      benReasons.includes('name_mismatch') && benReasons.includes('selfie_match_below_threshold') && benEditable === false
      && benFix.status === 409 && benFix.body.message === 'Your name cannot be changed while your identity verification is in progress.' && (await kycProfile(ben)).isUnderReview === true,
      { reasons: benReasons, editable: benEditable, fix: [benFix.status, benFix.body?.message] });

    // An attempt in progress: refused; still refused after a name review when a new attempt has started.
    const ifi = await signUpAndIn('ifi_b282', 'ng_ngn', { fullName: 'Ifi Wait' });
    dojahEntity = kycRecord(ifi, { name: ['IFEOMA', null, 'WAITE'] });
    await kycWebhook(ifi);
    dojahEntity = kycRecord(ifi, { name: ['IFEOMA', null, 'WAITE'], top: { verification_status: 'Pending' } });
    await kycWebhook(ifi);
    const ifiLatest = (await kycHistory(ifi)).at(-1)?.metaData?.outcome;
    const ifiFresh = await rename(ifi, 'Ifeoma Waite');
    check('B28.2 N4: while an attempt is in progress (even one started after a name review) the edit is refused (409), nothing cleared',
      ifiLatest === 'in_progress' && ifiFresh.status === 409 && ifiFresh.body.message === 'Your name cannot be changed while your identity verification is in progress.'
      && (await kycProfile(ifi)).idVerificationIsProcessing === true, { latest: ifiLatest, fresh: [ifiFresh.status, ifiFresh.body?.message] });

    // KYC stuck in progress with no final webhook: editable after 30 minutes.
    const old = new Date(Date.now() - 31 * 60 * 1000);
    const latestRow = await prisma.kycHistory.findFirst({ where: { userId: ifi.userId, provider: 'DOJAH' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    // The earlier review row moves back too, so the in-progress report stays the latest.
    await prisma.kycHistory.updateMany({ where: { userId: ifi.userId, provider: 'DOJAH', id: { not: latestRow.id } }, data: { createdAt: new Date(Date.now() - 60 * 60 * 1000) } });
    await prisma.kycHistory.update({ where: { id: latestRow.id }, data: { createdAt: new Date(Date.now() - 29 * 60 * 1000) } });
    const ifiAt29 = await rename(ifi, 'Ifeoma Waite');
    await prisma.kycHistory.update({ where: { id: latestRow.id }, data: { createdAt: old } });
    const ifiEditable = await editable(ifi);
    const ifiStale = await rename(ifi, 'Ifeoma Waite');
    const ifiProfile = await kycProfile(ifi);
    const staleAudit = await prisma.userAuditLog.findFirst({ where: { userId: ifi.userId, action: 'KYC_REVIEW_CLEARED' } });
    dojahEntity = kycRecord(ifi, { name: ['IFEOMA', null, 'WAITE'] });
    const ifiRetry = await kycWebhook(ifi);
    check('B28.2 N4: an attempt reported in progress with no result for 30 minutes (29 is still too soon) can be corrected: nameEditable true, 200, processing cleared, audited with its start; a later verification passes',
      ifiAt29.status === 409 && ifiEditable === true && ifiStale.status === 200 && ifiProfile.idVerificationIsProcessing === false && ifiProfile.isUnderReview === false
      && staleAudit?.meta?.inProgressSince === old.toISOString() && ifiRetry.status === 200 && (await kycProfile(ifi)).identityVerified === true,
      { at29: ifiAt29.status, editable: ifiEditable, stale: [ifiStale.status, ifiStale.body?.message], audit: staleAudit?.meta });

    const pol = dist('modules/user/name-edit.policy');
    const base = { identityVerified: false, ...NO_KYC_NAME, idVerificationIsProcessing: true, isUnderReview: true };
    const now = new Date();
    const decisions = {
      noHistory: pol.decideNameEdit(base, null, now).kind,
      emptyReasons: pol.decideNameEdit(base, pol.readLatestKycAttempt({ metaData: { outcome: 'review', reviewReasons: [] }, createdAt: now }), now).kind,
      malformed: pol.decideNameEdit(base, pol.readLatestKycAttempt({ metaData: { outcome: 'review', reviewReasons: 'name_mismatch' }, createdAt: now }), now).kind,
      identityInUse: pol.decideNameEdit(base, pol.readLatestKycAttempt({ metaData: { outcome: 'review', reviewReasons: ['identity_in_use'] }, createdAt: now }), now).kind,
      failed: pol.decideNameEdit(base, pol.readLatestKycAttempt({ metaData: { outcome: 'failed' }, createdAt: now }), now).kind,
    };
    check('B28.2 N4: the rule fails closed: open flags with no Dojah history, a review with no or unreadable reasons, a review for identity_in_use, or another outcome are all refused',
      Object.values(decisions).every((kind) => kind === 'refused_pending'), decisions);
  });

  await section('B28.2 N5: reserved words read through leet digits; released usernames held 30 days; legacy sign-ups unchanged (B181 off)', async () => {
    const un = dist('utils/username.util');
    const reserved = ['4dm1n', 'supp0rt', 'he1p', 't3nc01nx', '0ff1c1a1', 's3cur1ty', 'qu1dax', 'st4ff', '5upport', 'ad_min7', 'v3r1f13d', 'b1ll1ng', 'TCX'];
    const allowed = ['alice_e2e', 'jane_doe', 'bob99', 'tolu_bee', 'kemi2024', 'user4521', 'emeka_01'];
    const missed = reserved.filter((u) => !un.isReservedUsername(u));
    const falsePositives = allowed.filter((u) => un.isReservedUsername(u));
    check('B28.2 N5: leet digits are read as letters before the reserved check (0 o, 1 i or l, 3 e, 4 a, 5 s, 7 t, 8 b): "4dm1n", "supp0rt", "he1p", "t3nc01nx", "0ff1c1a1" are reserved; ordinary names are not',
      missed.length === 0 && falsePositives.length === 0, { missed, falsePositives });
    await resetLimits();
    const kim = await signUpAndIn('kim_b282', 'ng_ngn');
    const leetChange = await api('PATCH', '/user/me/username', { token: kim.token, body: { username: '4dm1n_k1m' } });
    check('B28.2 N5: PATCH /user/me/username refuses a leet-spelled reserved word (422 "This username is reserved. Please choose another one.")',
      leetChange.status === 422 && asList(leetChange.body.message).includes('This username is reserved. Please choose another one.'), [leetChange.status, leetChange.body?.message]);

    const change = (who, username) => api('PATCH', '/user/me/username', { token: who.token, body: { username } });
    const released = await change(kim, 'kim_new_b282');
    const hold = await prisma.usernameHold.findUnique({ where: { username: 'kim_b282' } });
    const lee = await signUpAndIn('lee_b282', 'ng_ngn', { fullName: 'Lee Claim' });
    const claim = await change(lee, 'kim_b282');
    const legacyClaim = await rawSignup('legacyclaim', { firstName: 'Kim', lastName: 'Again', username: 'kim_b282' });
    const days = hold ? (hold.heldUntil.getTime() - hold.releasedAt.getTime()) / 86_400_000 : null;
    check('B28.2 N5: a released username is held for 30 days for its old owner: another customer\'s change and a legacy sign-up claiming it are both 409 "username already taken"; the claimant keeps its change',
      released.status === 200 && hold?.userId === kim.userId && days === 30 && claim.status === 409 && claim.body.message === 'username already taken'
      && legacyClaim.status === 409 && legacyClaim.body.message === 'username already taken' && (await usersByEmail(legacyClaim.email)) === 0
      && (await prisma.user.findUnique({ where: { id: lee.userId } })).usernameChangedAt === null,
      { released: released.status, hold, days, claim: [claim.status, claim.body?.message], legacy: [legacyClaim.status, legacyClaim.body?.message] });
    await prisma.usernameHold.update({ where: { username: 'kim_b282' }, data: { heldUntil: new Date(Date.now() - 1000) } });
    const afterHold = await change(lee, 'kim_b282');
    const leeOldHeld = await prisma.usernameHold.findUnique({ where: { username: lee.username } });
    check('B28.2 N5: once the hold has passed the name can be claimed (200), and the claimant\'s own old username is held in turn',
      afterHold.status === 200 && (await prisma.user.findUnique({ where: { id: lee.userId } })).username === 'kim_b282' && leeOldHeld?.userId === lee.userId,
      { status: afterHold.status, body: afterHold.body?.message, leeOld: leeOldHeld });

    // A change and a sign-up racing for the name it releases: the sign-up waits on the name's lock (observed) and then
    // sees the hold. Without the lock it would check before the release committed and take the name once it was free.
    await resetLimits();
    const mo = await signUpAndIn('mo_b282x', 'ng_ngn');
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_hold_username() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER e2e_hold_username AFTER UPDATE ON users FOR EACH ROW WHEN (NEW.username = 'mo_moved_b282') EXECUTE FUNCTION e2e_hold_username()`);
    let waiters = 0; let done = false;
    const watch = (async () => {
      while (!done) {
        const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
        waiters = Math.max(waiters, n);
        await sleep(20);
      }
    })();
    let raced;
    try {
      const moving = change(mo, 'mo_moved_b282');
      await sleep(300);
      // The pre-check is stubbed (it would see the old name still committed and answer 409 itself).
      const grabbing = withoutSignupPrecheck(() => rawSignup('grab', { firstName: 'Grab', lastName: 'Ber', username: 'mo_b282x' }));
      raced = await Promise.all([moving, grabbing]);
    } finally {
      done = true;
      await watch;
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_hold_username ON users');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_hold_username()');
    }
    check('B28.2 N5: a sign-up claiming a username while its owner\'s change is still committing (overlap observed) waits, then gets 409 "username already taken"; nobody else holds the name',
      waiters >= 1 && raced[0].status === 200 && raced[1].status === 409 && raced[1].body.message === 'username already taken'
      && (await prisma.user.count({ where: { username: 'mo_b282x' } })) === 0,
      { waiters, results: raced.map((r) => [r.status, r.body?.message]) });

    const legacyReserved = await rawSignup('legacyadmin', { firstName: 'Ade', lastName: 'Min', username: 'admin_b282' });
    check('B181 (CTO call, RESERVED_USERNAMES_AT_LEGACY_SIGNUP off): a legacy sign-up may still choose a reserved username (201), as shipped apps expect',
      un.RESERVED_USERNAMES_AT_LEGACY_SIGNUP === false && legacyReserved.status === 201 && (await prisma.user.findUnique({ where: { email: legacyReserved.email } }))?.username === 'admin_b282',
      { constant: un.RESERVED_USERNAMES_AT_LEGACY_SIGNUP, status: legacyReserved.status, body: legacyReserved.body?.message });
  });

  await section('B28.2: bank payouts read the verified identity by the one rule (flag and parts)', async () => {
    await resetLimits();
    const nia = await signUpAndIn('nia_b282', 'ng_ngn', { fullName: 'Nia Bank' });
    const account = await addPayoutAccount(nia.userId);
    await prisma.userProfile.update({ where: { userId: nia.userId }, data: { identityVerified: false } });
    const refused = await api('POST', '/pay/withdraw', { token: nia.token, body: { payoutAccountId: account.id, amount: '2000', pin: PIN } });
    check('B28.2: a stored KYC name without the verified flag no longer opens bank payouts (400 "Verify your identity before withdrawing to a bank account"), like every other identity-bound action',
      refused.status === 400 && refused.body.message === 'Verify your identity before withdrawing to a bank account', { status: refused.status, message: refused.body?.message });
  });

  // ---- B28.3 (re-review follow-up): the global lock order, the per-user lookup budget, typed-name masking, audit texts.
  /**
   * B28.3, B28.4: holds every write that fires `event` (e.g. 'AFTER UPDATE ON users') and matches `when` (SQL over OLD/NEW)
   * open for `seconds`, while `run` executes, and returns the most ungranted locks seen in pg_locks meanwhile (proof that
   * the requests overlapped and one waited).
   */
  const withHeldWrites = async (event, when, seconds, run) => {
    const table = event.split(' ').at(-1);
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_hold_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${Number(seconds)}); RETURN NEW; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER e2e_hold_write ${event} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION e2e_hold_write()`);
    let waiters = 0;
    let done = false;
    const watch = (async () => {
      while (!done) {
        const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
        waiters = Math.max(waiters, n);
        await sleep(20);
      }
    })();
    try {
      return { result: await run(), waiters };
    } finally {
      done = true;
      await watch;
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS e2e_hold_write ON ${table}`);
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_hold_write()');
    }
  };
  const withHeldUserUpdates = (when, seconds, run) => withHeldWrites('AFTER UPDATE ON users', when, seconds, run);
  /** B28.3: resolves once some backend is inside a held trigger's pg_sleep (so the next request starts mid-transaction). */
  const untilSleeping = () => waitFor(async () => Number((await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep'`)[0].n) > 0, 5_000, 10);

  await section('B28.3 R2, R3: phone verification, the name edit and account deletion follow one lock order; leftover lock conflicts are a 503', async () => {
    await resetLimits();
    // R2: Ada typed N2 at sign-up and verifies N1; Ben typed N1 and verifies N2. Each clears the other's row. Every release
    // is held for a second, so without the ordered lock each would hold the other's row and wait for its own (40P01).
    const N1 = '2348093000001';
    const N2 = '2348093000002';
    const adaUp = await rawSignup('crossada', { fullName: 'Ada Cross' }, { phone: N2 });
    const benUp = await rawSignup('crossben', { fullName: 'Ben Cross' }, { phone: N1 });
    const ada = await signIn(adaUp.email);
    const ben = await signIn(benUp.email);
    const adaOtp = await otpFor(ada, N1);
    const adaCode = smsCodes.get(N1);
    const benOtp = await otpFor(ben, N2);
    const benCode = smsCodes.get(N2);
    const cross = await withHeldUserUpdates(`NEW.phone IS NULL AND OLD.phone IN ('${N1}', '${N2}')`, 1, () => Promise.all([
      api('POST', '/profile/phone-number/verify', { token: ada.token, body: { code: adaCode } }),
      api('POST', '/profile/phone-number/verify', { token: ben.token, body: { code: benCode } }),
    ]));
    const adaRow = await phoneRow(ada.userId);
    const benRow = await phoneRow(ben.userId);
    const crossReleased = await prisma.userAuditLog.count({ where: { userId: { in: [ada.userId, ben.userId] }, action: 'PHONE_RELEASED' } });
    check('B28.3 R2: two customers who each typed the other\'s number confirm at once (overlap observed in pg_locks): both 201, never a deadlock 500 or a 503; each holds the number they verified; one unverified copy was released',
      adaUp.status === 201 && benUp.status === 201 && adaOtp.status === 201 && benOtp.status === 201 && cross.waiters >= 1
      && cross.result.every((r) => r.status === 201)
      && adaRow.phone === N1 && adaRow.phoneVerified === true && adaRow.profile.phoneVerified === true
      && benRow.phone === N2 && benRow.phoneVerified === true && benRow.profile.phoneVerified === true && crossReleased === 1,
      { waiters: cross.waiters, results: cross.result.map((r) => [r.status, r.body?.message]), ada: adaRow, ben: benRow, released: crossReleased });

    // R3: one customer's name edit lands while their phone confirmation is mid-transaction (held after its user row write).
    // The edit locks the profile first; the confirmation must too, or each holds what the other needs.
    await resetLimits();
    const cy = await signUpAndIn('cy_b283', 'ng_ngn', { fullName: 'Cy Order', verifyPhone: false });
    const P3 = '2348093000003';
    const cyOtp = await otpFor(cy, P3);
    const cyCode = smsCodes.get(P3);
    const pair = await withHeldUserUpdates(`NEW.phone = '${P3}' AND NEW.phone_verified`, 1.5, async () => {
      const verify = api('POST', '/profile/phone-number/verify', { token: cy.token, body: { code: cyCode } });
      await untilSleeping();
      const rename = api('PATCH', '/user/me/name', { token: cy.token, body: { fullName: 'Cyrus Order' } });
      return Promise.all([verify, rename]);
    });
    const cyRow = await prisma.user.findUnique({ where: { id: cy.userId }, select: { fullName: true, phone: true, phoneVerified: true } });
    check('B28.3 R3: a name edit sent while the same customer\'s phone confirmation is mid-transaction (overlap observed) waits its turn: verify 201, rename 200, never a deadlock; both changes stand',
      cyOtp.status === 201 && pair.waiters >= 1 && pair.result[0].status === 201 && pair.result[1].status === 200
      && cyRow.fullName === 'Cyrus Order' && cyRow.phone === P3 && cyRow.phoneVerified === true,
      { waiters: pair.waiters, results: pair.result.map((r) => [r.status, r.body?.message]), row: cyRow });

    // R3: account deletion took the user row before the profile row (the reverse of the name edit).
    await resetLimits();
    const dee = await signUpAndIn('dee_b283', 'ng_ngn', { fullName: 'Dee Leaving' });
    const gone = await withHeldUserUpdates(`NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND NEW.email = '${dee.email}'`, 1.5, async () => {
      const remove = api('POST', '/user/delete-account', { token: dee.token, body: { currentPassword: PASSWORD, confirmDelete: true } });
      await untilSleeping();
      const rename = api('PATCH', '/user/me/name', { token: dee.token, body: { fullName: 'Dee Stayed' } });
      return Promise.all([remove, rename]);
    });
    const deeRow = await prisma.user.findUnique({ where: { id: dee.userId }, select: { deletedAt: true, fullName: true } });
    // B207 (B28.4): what AuthGuard answers the deleted customer's own token; a request that was past it must get the same.
    const afterDelete = await api('GET', '/user/me', { token: dee.token });
    check('B28.3 R3, B207: a name edit sent while the same customer\'s account deletion is mid-transaction (overlap observed) waits its turn, then gets the 401 AuthGuard gives a deleted account; the name is unchanged and the account is deleted',
      gone.waiters >= 1 && gone.result[0].status === 200 && gone.result[1].status === 401 && afterDelete.status === 401
      && gone.result[1].body.message === afterDelete.body.message && deeRow.deletedAt !== null && deeRow.fullName === 'Dee Leaving',
      { waiters: gone.waiters, results: gone.result.map((r) => [r.status, r.body?.message]), guard: [afterDelete.status, afterDelete.body?.message], row: deeRow });

    // B207: the same overlap with a phone confirmation: the number must stay free for someone else.
    await resetLimits();
    const P6 = '2348093000006';
    const una = await signUpAndIn('una_b284', 'ng_ngn', { fullName: 'Una Leaving', verifyPhone: false });
    const next = await signUpAndIn('next_b284', 'ng_ngn', { fullName: 'Next Holder', verifyPhone: false });
    await otpFor(una, P6);
    const unaCode = smsCodes.get(P6);
    const late = await withHeldUserUpdates(`NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND NEW.email = '${una.email}'`, 1.5, async () => {
      const remove = api('POST', '/user/delete-account', { token: una.token, body: { currentPassword: PASSWORD, confirmDelete: true } });
      await untilSleeping();
      const verify = api('POST', '/profile/phone-number/verify', { token: una.token, body: { code: unaCode } });
      return Promise.all([remove, verify]);
    });
    const unaRow = await phoneRow(una.userId);
    const unaAudits = await prisma.userAuditLog.count({ where: { userId: una.userId, action: 'PHONE_VERIFIED' } });
    await resetLimits();
    await otpFor(next, P6);
    const nextVerify = await verifyOtp(next, P6);
    const nextRow = await phoneRow(next.userId);
    check('B207: a phone confirmation sent while the same customer\'s account deletion is mid-transaction (overlap observed) gets AuthGuard\'s 401 and writes nothing; another customer then verifies that number (201)',
      late.waiters >= 1 && late.result[0].status === 200 && late.result[1].status === 401 && late.result[1].body.message === afterDelete.body.message
      && unaRow.deletedAt !== null && unaRow.phoneVerified === false && unaRow.profile.phoneVerified === false && unaRow.phone !== P6 && unaAudits === 0
      && nextVerify.status === 201 && nextRow.phone === P6 && nextRow.phoneVerified === true,
      { waiters: late.waiters, results: late.result.map((r) => [r.status, r.body?.message]), una: unaRow, next: [nextVerify.status, nextVerify.body?.message, nextRow] });

    // Real Postgres deadlocks, both shapes Prisma 7 gives them: a raw query (P2010) and a model query (adapter error). The
    // transaction that starts waiting first detects the cycle and is the one rolled back.
    const pe = dist('utils/prisma-error.util');
    const [lockA, lockB] = [ada.userId, ben.userId].sort();
    const deadlockOf = async (secondIsRaw) => {
      const first = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${lockA}::uuid FOR UPDATE`;
        await sleep(150);
        if (secondIsRaw) await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${lockB}::uuid FOR UPDATE`;
        else await tx.user.update({ where: { id: lockB }, data: { lastActiveAt: new Date() } });
      }, { timeout: 15_000 });
      const second = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${lockB}::uuid FOR UPDATE`;
        await sleep(450);
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${lockA}::uuid FOR UPDATE`;
      }, { timeout: 15_000 });
      const settled = await Promise.allSettled([first, second]);
      return settled[0].status === 'rejected' && settled[1].status === 'fulfilled' ? settled[0].reason : null;
    };
    const rawDeadlock = await deadlockOf(true);
    const modelDeadlock = await deadlockOf(false);
    const p2034 = new Prisma.PrismaClientKnownRequestError('write conflict', { code: 'P2034', clientVersion: 'e2e' });
    const p2002 = new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'e2e' });
    check('B28.3 R2: isTransientTransactionConflict recognises a real deadlock from a raw query and from a model query, and P2034 (serialization); not a unique violation or a plain error',
      rawDeadlock !== null && modelDeadlock !== null && pe.isTransientTransactionConflict(rawDeadlock) && pe.isTransientTransactionConflict(modelDeadlock)
      && pe.isTransientTransactionConflict(p2034) && !pe.isTransientTransactionConflict(p2002) && !pe.isTransientTransactionConflict(new Error('40P01')),
      { raw: rawDeadlock && [rawDeadlock.constructor?.name, rawDeadlock.code, String(rawDeadlock.message).slice(0, 120)], model: modelDeadlock && [modelDeadlock.constructor?.name, modelDeadlock.code, String(modelDeadlock.message).slice(0, 120)] });

    // A leftover conflict inside the confirmation is a 503 asking to try again; everything rolled back, the code included.
    await resetLimits();
    const ivy = await signUpAndIn('ivy_b283', 'ng_ngn', { fullName: 'Ivy Retry', verifyPhone: false });
    const P4 = '2348093000004';
    await otpFor(ivy, P4);
    const ivyCode = smsCodes.get(P4);
    const profileSvc = app.get(dist('modules/profile/profile.service').ProfileService);
    const conflicted = await withPatched(profileSvc, 'releaseUnverifiedHolders', async () => { throw modelDeadlock ?? p2034; },
      () => api('POST', '/profile/phone-number/verify', { token: ivy.token, body: { code: ivyCode } }));
    const ivyMid = await phoneRow(ivy.userId);
    const retried = await api('POST', '/profile/phone-number/verify', { token: ivy.token, body: { code: ivyCode } });
    const ivyAfter = await phoneRow(ivy.userId);
    check('B28.3 R2: a deadlock inside the confirmation is a 503 "We could not confirm your phone number just now. Please try again.", nothing written; the same code then verifies (201)',
      conflicted.status === 503 && conflicted.body.message === 'We could not confirm your phone number just now. Please try again.'
      && ivyMid.phoneVerified === false && ivyMid.profile.phoneVerified === false && retried.status === 201 && ivyAfter.phone === P4 && ivyAfter.phoneVerified === true,
      { conflicted: [conflicted.status, conflicted.body?.message], mid: ivyMid, retried: [retried.status, retried.body?.message] });

    // A phone confirmation never lowers a verified identity's tier (level 2) to the phone's (level 1).
    const ivyL1 = await prisma.userProfile.findUnique({ where: { userId: ivy.userId }, select: { kycTierId: true, fiatCurrencyConfigId: true } });
    const tier2 = await prisma.kycTierRule.findFirst({ where: { fiatCurrencyConfigId: ivyL1.fiatCurrencyConfigId, level: 2 }, select: { id: true } });
    await prisma.userProfile.update({ where: { userId: ivy.userId }, data: { kycLevel: 2, kycTierId: tier2.id } });
    const P5 = '2348093000005';
    await resetLimits();
    await otpFor(ivy, P5);
    const moved = await verifyOtp(ivy, P5);
    const ivyL2 = await prisma.userProfile.findUnique({ where: { userId: ivy.userId }, select: { kycLevel: true, kycTierId: true } });
    check('B28.3: a level 2 customer who verifies a new phone number keeps level 2 and the level 2 tier (the phone used to set the level 1 tier, lowering their limits)',
      tier2 !== null && ivyL1.kycTierId !== tier2.id && moved.status === 201 && ivyL2.kycLevel === 2 && ivyL2.kycTierId === tier2.id,
      { moved: moved.status, before: ivyL1.kycTierId, after: ivyL2, tier2: tier2?.id });
  });

  await section('B28.3 B196: find-recipient has a per-user budget (60 an hour) beside the per-session one', async () => {
    await resetLimits();
    const ula = await signUpAndIn('ula_b283', 'ng_ngn', { fullName: 'Ula Budget' });
    const s2 = await signIn(ula.email);
    const s3 = await signIn(ula.email);
    let ip = 0;
    const lookup = (session) => {
      ip += 1;
      return api('POST', '/pay/send/find-recipient', { token: session.token, headers: { 'x-forwarded-for': `203.0.113.${(ip % 250) + 1}` }, body: { searchBy: 'username', query: 'alice_e2e' } });
    };
    const statuses = [];
    for (const session of [ula, s2]) for (let i = 0; i < 30; i += 1) statuses.push((await lookup(session)).status);
    const third = await lookup(s3);
    const other = await api('POST', '/pay/send/find-recipient', { token: bob.token, body: { searchBy: 'username', query: 'alice_e2e' } });
    const keys = [];
    let cursor = '0';
    do { const [next, found] = await redis.scan(cursor, 'MATCH', `${E2E_REDIS_PREFIX}throttle:user-recipientLookup:*`, 'COUNT', 500); keys.push(...found); cursor = next; } while (cursor !== '0');
    await resetLimits();
    check('B28.3 B196: three fresh sessions of one customer share one budget: 30 + 30 lookups pass (each session under its own 30), the 61st, from a third session that has made none, is a 429 "Too many requests. Please wait a moment and try again."; another customer is unaffected; the Redis key holds no user id',
      [ula, s2, s3].every((s) => typeof s.token === 'string') && new Set([ula.token, s2.token, s3.token]).size === 3
      && statuses.length === 60 && statuses.every((st) => st === 200) && third.status === 429 && third.body.message === 'Too many requests. Please wait a moment and try again.'
      && other.status === 200 && keys.length > 0 && keys.every((k) => !k.includes(ula.userId)),
      { failed: statuses.filter((st) => st !== 200).length, third: [third.status, third.body?.message], other: other.status, keys });
  });

  await section('D-020 (B192, B183, B210): names are masked before paying and shown in full after', async () => {
    await resetLimits();
    const nm = dist('utils/name-match.util');
    const pat = await signUpAndIn('pat_b284', 'ng_ngn', { fullName: 'Patience Sender Eze' });
    // A legacy sign-up may hold several words in firstName.
    const tam = await signUpAndIn('tam_b284', 'ng_ngn', { legacyName: { firstName: 'Tamuno Grace', lastName: 'Ibim Briggs' }, verifiedAs: 'TAMUNO GRACIOUS BRIGGSON' });
    await prisma.user.update({ where: { id: tam.userId }, data: { otherName: 'Ada' } });
    const FULL = 'Tamuno Grace Ada Ibim Briggs';
    const SECRET_WORDS = /Grace|Ada\b|Ibim|Briggs|GRACIOUS/;
    const as = (session) => (method, route, body) => api(method, route, { token: session.token, body });
    const patApi = as(pat);
    const find = async (searchBy, query) => (await patApi('POST', '/pay/send/find-recipient', { searchBy, query })).body;
    const beneficiaryOf = async () => ((await patApi('GET', '/pay/beneficiaries')).body?.data ?? []).find((r) => r.tcxUserId === tam.userId);
    const send = (body) => patApi('POST', '/pay/send', { receiverId: tam.userId, amount: '100', pin: PIN, ...body });

    const uid = (await prisma.user.findUnique({ where: { id: tam.userId }, select: { uid: true } })).uid;
    const found = [await find('username', tam.username), await find('email', tam.email), await find('phone', `+${tam.phone}`), await find('uid', uid)];
    check('D-020 B192: find-recipient, by username, email, phone or uid, shows only the first word of the typed name whole: "Tamuno G***", "A***", "I*** B***", displayName "Tamuno G*** A*** I*** B***"; the verified name is masked too',
      nm.MASK_RECIPIENT_TYPED_NAME === true && nm.MASK_RECIPIENT_VERIFIED_NAME === true
      && found.every((r) => r?.data?.firstName === 'Tamuno G***' && r.data.otherName === 'A***' && r.data.lastName === 'I*** B***' && r.data.displayName === 'Tamuno G*** A*** I*** B***' && r.data.verifiedName === 'TAMUNO G*** B***' && !SECRET_WORDS.test(JSON.stringify(r))), found);
    const blank = [nm.recipientTypedName({ firstName: 'Kemi', lastName: null, otherName: null }), nm.recipientTypedName({ firstName: null, lastName: null, otherName: null }), nm.recipientTypedName({ firstName: ' Ada  Grace ', lastName: '𐐀ward', otherName: '' })];
    check('D-020 B192: missing parts stay null and are left out of displayName (null with no name); extra spaces and non-BMP initials are handled',
      blank[0].displayName === 'Kemi' && blank[0].lastName === null && blank[1].displayName === null && blank[1].firstName === null && blank[2].displayName === 'Ada G*** 𐐀***', blank);

    // The bypass: no name before money moves. Nothing a customer can call adds a member as a contact, and a refused or
    // failed send names nobody and saves nothing.
    const adds = await Promise.all([
      patApi('POST', '/pay/beneficiaries', { tcxUserId: tam.userId, beneficiaryType: 'TCX_USER', nickname: 'x' }),
      patApi('PUT', '/pay/beneficiaries', { tcxUserId: tam.userId }),
      patApi('POST', '/profile/beneficiaries', { tcxUserId: tam.userId }),
    ]);
    const refusals = [['no balance', await send({})]];
    await deposit(pat.email, 5000);
    refusals.push(['wrong PIN', await send({ pin: '0000' })], ['zero', await send({ amount: '0' })], ['over the maximum', await send({ amount: '999999999' })]);
    await createFailingLedgerTrigger();
    try { refusals.push(['rolled back', await send({ idempotencyKey: randomUUID() })]); } finally { await dropFailingLedgerTrigger(); }
    await prisma.user.update({ where: { id: tam.userId }, data: { accountStatus: 'SUSPENDED' } });
    refusals.push(['suspended recipient', await send({})]);
    await prisma.user.update({ where: { id: tam.userId }, data: { accountStatus: 'ACTIVE' } });
    const overviewBefore = await patApi('GET', '/user/overview');
    const historyBefore = await patApi('GET', '/pay/transactions');
    const notesBefore = await patApi('GET', '/profile/notifications');
    check('D-020 bypass: no route adds a member as a beneficiary (404), and six refused or rolled-back sends (balance, PIN, zero, maximum, database failure, suspended recipient) answer without any of the hidden names and leave no beneficiary, quick-send contact, history row or notification naming the recipient',
      adds.every((r) => r.status === 404) && refusals.length === 6 && refusals.every(([, r]) => r.status >= 400 && !SECRET_WORDS.test(JSON.stringify(r.body)))
      && (await beneficiaryOf()) === undefined && (await prisma.beneficiary.count({ where: { userId: pat.userId } })) === 0
      && overviewBefore.status === 200 && overviewBefore.body.data.quickSend.length === 0
      && historyBefore.status === 200 && notesBefore.status === 200 && [overviewBefore, historyBefore, notesBefore].every((r) => !/tam_b284/.test(JSON.stringify(r.body)) && !SECRET_WORDS.test(JSON.stringify(r.body))),
      { adds: adds.map((r) => r.status), refusals: refusals.map(([why, r]) => [why, r.status, r.body?.message]), quickSend: overviewBefore.body?.data?.quickSend });

    // After a completed send: the full typed name. The member has no username here, so history and notifications use the name.
    const username = tam.username;
    await prisma.user.update({ where: { id: tam.userId }, data: { username: null } });
    await resetLimits();
    const idempotencyKey = randomUUID();
    const sent = await send({ idempotencyKey });
    const replay = await send({ idempotencyKey });
    const named = (r) => [200, 201].includes(r.status) && r.body.data.recipient.firstName === 'Tamuno Grace' && r.body.data.recipient.otherName === 'Ada' && r.body.data.recipient.lastName === 'Ibim Briggs';
    check('D-020 B210: the result of a completed send and its idempotent replay name the recipient in full (typed name), for one payment',
      named(sent) && named(replay) && sent.body.data.reference === replay.body.data.reference && (await prisma.fiatTransaction.count({ where: { userId: pat.userId, type: 'SEND' } })) === 1,
      { sent, replay });
    await notificationQueueIdle();
    const history = (await patApi('GET', '/pay/transactions')).body?.data?.items ?? [];
    const receipt = await patApi('GET', `/pay/transactions/${sent.body?.data?.reference}`);
    const tamHistory = (await as(tam)('GET', '/pay/transactions')).body?.data?.items ?? [];
    const note = await waitFor(() => prisma.notification.findFirst({ where: { userId: pat.userId, title: 'Transfer sent' } }));
    check('D-020 B210: after the send, history, the receipt and the notification name a member without a username in full',
      history.some((t) => t.title === `Sent to @${FULL}`) && receipt.body?.data?.title === `Sent to @${FULL}` && tamHistory.some((t) => t.title === `Received from @${pat.username}`)
      && note?.body === `You sent 100.00 NGN to ${FULL}.`,
      { history: history.map((t) => t.title), receipt: receipt.body?.data?.title, received: tamHistory.map((t) => t.title), note: note?.body });
    const saved = await beneficiaryOf();
    check('D-020 B183: the beneficiary a completed send saves has the full typed name as nickname and the verified name masked ("TAMUNO G*** B***")',
      saved?.nickname === FULL && saved?.verifiedName === 'TAMUNO G*** B***', saved);
    await prisma.user.update({ where: { id: tam.userId }, data: { username } });
    const again = await find('username', username);
    const me = await as(tam)('GET', '/user/me');
    check('D-020: a later lookup of someone already paid is still masked; the customer\'s own /user/me keeps their typed and verified names in full',
      again?.data?.displayName === 'Tamuno G*** A*** I*** B***' && me.body?.firstName === 'Tamuno Grace' && me.body?.lastName === 'Ibim Briggs' && me.body?.verifiedName === 'TAMUNO GRACIOUS BRIGGSON',
      { again: again?.data, me: [me.body?.firstName, me.body?.lastName, me.body?.verifiedName] });
  });

  await section('B28.3 B197: audit texts carry no full phone number or full name', async () => {
    const phoneAudits = await prisma.userAuditLog.findMany({ where: { action: 'PHONE_VERIFIED' }, select: { description: true } });
    const badPhone = phoneAudits.filter((a) => !/^Phone number ending \d{4} verified$/.test(a.description ?? ''));
    const cyUser = await prisma.user.findUnique({ where: { email: 'cy_b283@e2e.tencoinx.test' }, select: { id: true } });
    const cyAudit = cyUser && await prisma.userAuditLog.findFirst({ where: { action: 'PHONE_VERIFIED', userId: cyUser.id }, orderBy: { createdAt: 'desc' } });
    check('B28.3 B197: every PHONE_VERIFIED audit row reads "Phone number ending dddd verified" (the last 4 digits only)',
      phoneAudits.length > 0 && badPhone.length === 0 && cyAudit?.description === 'Phone number ending 0003 verified',
      { rows: phoneAudits.length, bad: badPhone.slice(0, 3), cy: cyAudit?.description });
    const mobileAudits = await prisma.userAuditLog.findMany({ where: { description: { startsWith: 'Mobile money added' } }, select: { description: true } });
    check('B28.3 B197: a mobile money audit row names the network and the last 4 digits of the number, never the number',
      mobileAudits.length > 0 && mobileAudits.every((a) => /number ending \d{4}$/.test(a.description) && !/\d{5,}/.test(a.description)),
      mobileAudits.map((a) => a.description));

    // A send to a member without a username names them masked in the sender's audit row.
    await resetLimits();
    const sid = await signUpAndIn('sid_b283', 'ng_ngn', { fullName: 'Sid Sender' });
    const rae = await signUpAndIn('rae_b283', 'ng_ngn', { fullName: 'Rae Kemi Recipient' });
    await prisma.user.update({ where: { id: rae.userId }, data: { username: null } });
    await deposit(sid.email, 5000);
    const sent = await api('POST', '/pay/send', { token: sid.token, body: { receiverId: rae.userId, amount: '100', pin: PIN } });
    const sentAudit = await prisma.userAuditLog.findFirst({ where: { userId: sid.userId, action: 'FIAT_TRANSFER_SENT' }, orderBy: { createdAt: 'desc' } });
    check('B28.3 B197: the sender\'s audit row for a send to a member with no username names them masked ("Rae K*** R***"), never in full',
      sent.status === 201 && sentAudit?.description === 'Sent 100.00 NGN to Rae K*** R***',
      { sent: [sent.status, sent.body?.message], audit: sentAudit?.description });
  });

  // ---- B28.4 (B28.3 review follow-ups): devices and sessions in the lock order, tiers, audit texts, push tokens.
  const ua = (name) => `TencoinX/2.1 (${name}) e2e-b284`;
  const pinSignIn = (userId, userAgent) => api('POST', '/auth/signin/pin', { userAgent, body: { userId, pin: PIN } });
  const devicesOf = (userId) => prisma.userDevice.findMany({ where: { userId }, orderBy: { id: 'asc' } });
  /**
   * Holds the rows `lockSql` locks in a transaction of our own, sends `request`, waits until a backend waits for a lock,
   * then says whether the row `probeSql` selects is free ('free') or locked by the waiting request ('locked').
   */
  const probeWhileWaiting = async (lockSql, request, probeSql) => {
    let pending;
    let waited = false;
    let probe = null;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`${lockSql} FOR UPDATE`);
      pending = request();
      pending.catch(() => undefined);
      waited = await waitFor(async () => Number((await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0].n) > 0, 5_000, 10);
      probe = await prisma.$queryRawUnsafe(`${probeSql} FOR UPDATE NOWAIT`).then((rows) => (rows.length === 1 ? 'free' : 'missing'), () => 'locked');
    }, { timeout: 15_000 });
    return { waited: Boolean(waited), probe, response: await pending };
  };

  await section('B28.4 B206: sign-in and device sign-out never deadlock; sign-ins still take turns', async () => {
    await resetLimits();
    for (const [label, action, signOut] of [
      ['one device', 'DEVICE_SIGNOUT', (s) => api('POST', '/user/device/logout', { token: s.token, userAgent: ua('A'), body: { deviceId: JSON.stringify(ua('A')) } })],
      ['all devices', 'ALL_DEVICES_SIGNOUT', (s) => api('POST', '/user/logout-all', { token: s.token, userAgent: ua('A') })],
    ]) {
      const who = await signUpAndIn(`out${label.split(' ')[0]}_b284`, 'ng_ngn', { fullName: 'Ola Devices', userAgent: ua('A') });
      // The sign-out has its devices and is about to write its audit row (which needs a share of the user row); the sign-in
      // then takes the user row and waits for the devices.
      const overlap = await withHeldWrites('BEFORE INSERT ON user_audit_logs', `NEW.action = '${action}' AND NEW.user_id = '${who.userId}'`, 1.5, async () => {
        const out = signOut(who);
        await untilSleeping();
        return Promise.all([out, pinSignIn(who.userId, ua('B'))]);
      });
      const [out, back] = overlap.result;
      const old = await api('GET', '/user/me', { token: who.token, userAgent: ua('A') });
      const fresh = await api('GET', '/user/me', { token: back.body?.accessToken, userAgent: ua('B') });
      const current = (await devicesOf(who.userId)).filter((d) => d.isCurrent).map((d) => d.deviceId);
      check(`B206: a sign-in that lands while a sign-out of ${label} is mid-transaction (overlap observed): both 200, never a deadlock 500; the old session is revoked, the new one works, only the new device is current`,
        overlap.waiters >= 1 && out.status === 200 && back.status === 200 && old.status === 401 && fresh.status === 200 && current.length === 1 && current[0] === JSON.stringify(ua('B')),
        { waiters: overlap.waiters, out: [out.status, out.body?.message], back: [back.status, back.body?.message], old: old.status, fresh: fresh.status, current });
    }

    const pairUp = await rawSignup('turns_b284', { fullName: 'Tola Turns' });
    const turns = await prisma.user.findUniqueOrThrow({ where: { email: pairUp.email }, select: { id: true } });
    const two = await withHeldWrites('BEFORE INSERT ON user_sessions', `NEW.user_id = '${turns.id}'`, 1, async () => {
      const one = pinSignIn(turns.id, ua('first'));
      await untilSleeping();
      return Promise.all([one, pinSignIn(turns.id, ua('second'))]);
    });
    const turnDevices = await devicesOf(turns.id);
    check('B206: two first sign-ins of one customer still take turns on the user row (overlap observed): both 200, two devices, one of them the first device, one current',
      two.waiters >= 1 && two.result.every((r) => r.status === 200) && turnDevices.length === 2 && turnDevices.filter((d) => d.isFirstDevice).length === 1 && turnDevices.filter((d) => d.isCurrent).length === 1,
      { waiters: two.waiters, statuses: two.result.map((r) => r.status), devices: turnDevices.map((d) => [d.deviceId, d.isFirstDevice, d.isCurrent]) });

    // Lock order step 6: devices in id order. The first device (lowest id) sorts last by name, the index order.
    const many = await signUpAndIn('order_b284', 'ng_ngn', { fullName: 'Ola Order', userAgent: ua('zz') });
    await pinSignIn(many.userId, ua('aa'));
    const [low, high] = await devicesOf(many.userId);
    const row = (id) => `SELECT id FROM user_devices WHERE id = '${id}'::uuid`;
    // Rewritten last, so the lowest id also comes last in a table scan: only an ORDER BY id reaches it first.
    const rewriteLow = () => prisma.userDevice.update({ where: { id: low.id }, data: { lastSeenAt: new Date() } });
    await rewriteLow();
    const inProbe = await probeWhileWaiting(row(low.id), () => pinSignIn(many.userId, ua('zz')), row(high.id));
    await rewriteLow();
    const outProbe = await probeWhileWaiting(row(low.id), () => api('POST', '/user/logout-all', { token: many.token, userAgent: ua('zz') }), row(high.id));
    check('B206: sign-in and sign-out of all devices lock the customer\'s devices in ascending id: while the lowest is held by someone else, the other is still free; both then succeed',
      low.deviceId === JSON.stringify(ua('zz')) && inProbe.waited && inProbe.probe === 'free' && inProbe.response.status === 200 && outProbe.waited && outProbe.probe === 'free' && outProbe.response.status === 200,
      { in: [inProbe.waited, inProbe.probe, inProbe.response.status], out: [outProbe.waited, outProbe.probe, outProbe.response.status] });

    // Lock order step 5: sessions in id order, on every path that revokes several. Same device, two sessions each; the
    // lowest id is rewritten last, so it also comes last in an index or table scan.
    const revokers = [
      ['logout-all', (s) => api('POST', '/user/logout-all', { token: s.token })],
      ['device logout', (s) => api('POST', '/user/device/logout', { token: s.token, body: { deviceId: JSON.stringify(USER_AGENT) } })],
      ['password change', (s) => api('POST', '/user/change-password', { token: s.token, body: { currentPassword: PASSWORD, newPassword: `${PASSWORD}Q7`, confirmNewPassword: `${PASSWORD}Q7` } })],
      ['password reset', (s) => api('POST', '/auth/reset-password', { body: { email: s.email, code: signInCodes.get(s.email), newPassword: `${PASSWORD}Q8`, confirmNewPassword: `${PASSWORD}Q8` } })],
      ['account deletion', (s) => api('POST', '/user/delete-account', { token: s.token, body: { currentPassword: PASSWORD, confirmDelete: true } })],
    ];
    const revoked = [];
    for (const [index, [label, revoke]] of revokers.entries()) {
      await resetLimits();
      const who = await signUpAndIn(`revoke${index}_b284`, 'ng_ngn', { fullName: 'Rita Revoke', verifyPhone: false });
      await pinSignIn(who.userId, USER_AGENT);
      if (label === 'password reset') await forgotPassword(who.email);
      const [first, second] = await prisma.userSession.findMany({ where: { userId: who.userId, status: 'ACTIVE' }, orderBy: { id: 'asc' } });
      // Through another status and back: `status` is indexed, so the row gets new, last index entries (no HOT update).
      for (const status of ['EXPIRED', 'ACTIVE']) await prisma.userSession.update({ where: { id: first.id }, data: { status } });
      const session = (id) => `SELECT id FROM user_sessions WHERE id = '${id}'::uuid`;
      const probe = await probeWhileWaiting(session(first.id), () => revoke(who), session(second.id));
      revoked.push([label, probe.waited, probe.probe, probe.response.status, probe.response.body?.message]);
    }
    check('B206: both device sign-outs, password change and reset, and account deletion lock the customer\'s sessions in ascending id: while the lowest is held by someone else, the other is still free; all then succeed',
      revoked.length === 5 && revoked.every(([, waited, probe, status]) => waited && probe === 'free' && status === 200), revoked);
  });

  await section('B28.5 B218: no sign-in outlives an account deletion or suspension, and a deleted account is refused everywhere', async () => {
    const { AuthenticationService } = dist('modules/authentication/authentication.service');
    const { API_MESSAGES } = dist('common/constants/api-messages');
    const signins = app.get(AuthenticationService);
    const settled = (promise) => promise.then((body) => ({ status: 200, body }), (error) => ({ status: error?.getStatus?.() ?? 500, body: { message: error?.message } }));
    /** Every way to sign in. Over HTTP there is always a device id ('""' without a user agent), so the last calls the service. */
    const ways = [
      ['PIN', async (who) => () => pinSignIn(who.userId, ua('late'))],
      ['email code', async (who) => {
        const asked = await api('POST', '/auth/signin', { body: { email: who.email, password: PASSWORD } });
        if (asked.status !== 200) throw new Error(`no sign-in code: ${util.inspect(asked.body)}`);
        return () => api('POST', '/auth/signin/verify', { userAgent: ua('late'), body: { userId: who.userId, code: signInCodes.get(who.email) } });
      }],
      ['PIN without a device id', async (who) => () => settled(signins.signinWithPin({ userId: who.userId, pin: PIN }, {}))],
    ];
    const remove = (who) => api('POST', '/user/delete-account', { token: who.token, body: { currentPassword: PASSWORD, confirmDelete: true } });
    const traceOf = async (userId) => ({
      sessions: (await prisma.userSession.findMany({ where: { userId }, orderBy: { id: 'asc' }, select: { status: true } })).map((s) => s.status),
      signedIn: await prisma.userAuditLog.count({ where: { userId, description: 'Signed in' } }),
      devices: await prisma.userDevice.count({ where: { userId } }),
    });
    const lastActiveOf = async (userId) => (await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { lastActiveAt: true } })).lastActiveAt.getTime();
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    // Deletion first: it has written the user row and not committed when the sign-in arrives.
    const deletedFirst = [];
    for (const [index, [label, prepare]] of ways.entries()) {
      await resetLimits();
      const who = await signUpAndIn(`delfirst${index}_b285`, 'ng_ngn', { fullName: 'Dan Leaving', verifyPhone: false });
      const signInNow = await prepare(who);
      const before = await traceOf(who.userId);
      const overlap = await withHeldUserUpdates(`NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND NEW.id = '${who.userId}'`, 1.5, async () => {
        const removal = remove(who);
        await untilSleeping();
        return Promise.all([removal, signInNow()]);
      });
      const [removal, late] = overlap.result;
      deletedFirst.push({ label, waiters: overlap.waiters, removal: removal.status, late: [late.status, late.body?.message], before, after: await traceOf(who.userId) });
    }
    check('B218: a sign-in (PIN, email code, without a device id) that lands while the account\'s deletion is mid-transaction (overlap observed) waits for it, then gets the 401 of a deleted account; no session, device or "Signed in" row is written',
      deletedFirst.length === 3 && deletedFirst.every((r) => r.waiters >= 1 && r.removal === 200 && r.late[0] === 401 && r.late[1] === API_MESSAGES.ACCOUNT_DELETED
        && r.before.signedIn === 1 && same(r.before.sessions, ['ACTIVE']) && same(r.after, { ...r.before, sessions: ['REVOKED'] })), deletedFirst);

    // Sign-in first: it is about to write its session, and holds the user row, when the deletion arrives.
    const signedInFirst = [];
    for (const [index, [label, prepare]] of ways.entries()) {
      await resetLimits();
      const who = await signUpAndIn(`infirst${index}_b285`, 'ng_ngn', { fullName: 'Ina Early', verifyPhone: false });
      const signInNow = await prepare(who);
      const overlap = await withHeldWrites('BEFORE INSERT ON user_sessions', `NEW.user_id = '${who.userId}'`, 1.5, async () => {
        const early = signInNow();
        await untilSleeping();
        return Promise.all([early, remove(who)]);
      });
      const [early, removal] = overlap.result;
      const use = await api('GET', '/pay/transactions', { token: early.body?.accessToken });
      const row = await prisma.user.findUniqueOrThrow({ where: { id: who.userId }, select: { deletedAt: true } });
      signedInFirst.push({ label, waiters: overlap.waiters, early: early.status, hasToken: Boolean(early.body?.accessToken), removal: removal.status, use: use.status, deleted: row.deletedAt !== null, after: await traceOf(who.userId) });
    }
    check('B218: an account deletion that lands while a sign-in (PIN, email code, without a device id) is mid-transaction (overlap observed) waits for it, then revokes the session it opened: both 200, the new token gets a 401, no session is left active',
      signedInFirst.length === 3 && signedInFirst.every((r) => r.waiters >= 1 && r.early === 200 && r.hasToken && r.removal === 200 && r.use === 401 && r.deleted
        && same(r.after.sessions, ['REVOKED', 'REVOKED']) && r.after.signedIn === 2), signedInFirst);

    // Suspension (the admin writes account_status) first, the same way.
    const suspendedFirst = [];
    for (const [index, [label, prepare]] of ways.entries()) {
      await resetLimits();
      const who = await signUpAndIn(`susfirst${index}_b285`, 'ng_ngn', { fullName: 'Sue Suspended', verifyPhone: false });
      const signInNow = await prepare(who);
      const before = await traceOf(who.userId);
      const overlap = await withHeldUserUpdates(`NEW.account_status = 'SUSPENDED' AND NEW.id = '${who.userId}'`, 1.5, async () => {
        const suspend = prisma.user.update({ where: { id: who.userId }, data: { accountStatus: 'SUSPENDED' }, select: { id: true } }).then(() => true);
        await untilSleeping();
        return Promise.all([suspend, signInNow()]);
      });
      const late = overlap.result[1];
      // The same refusal when nothing overlaps (PIN sign-in reaches the same check).
      await resetLimits();
      const plain = await pinSignIn(who.userId, ua('late'));
      suspendedFirst.push({ label, waiters: overlap.waiters, late: [late.status, late.body?.message], plain: [plain.status, plain.body?.message], before, after: await traceOf(who.userId) });
    }
    check('B218: a sign-in (PIN, email code, without a device id) that lands while the account is being suspended (overlap observed) gets the 401 a suspended account gets with no overlap; neither leaves a session, device or "Signed in" row',
      suspendedFirst.length === 3 && suspendedFirst.every((r) => r.waiters >= 1 && [r.late, r.plain].every(([status, message]) => status === 401 && message === API_MESSAGES.UNABLE_TO_SIGN_IN) && same(r.after, r.before)), suspendedFirst);

    // A session left ACTIVE on a deleted account, whatever left it: AuthGuard refuses it on every controller.
    await resetLimits();
    const ghost = await signUpAndIn('ghost_b285', 'ng_ngn', { fullName: 'Gho Stone' });
    const routes = [
      ['GET', '/user/me'], ['GET', '/user/overview'], ['GET', '/pay/transactions'], ['GET', '/pay/beneficiaries'], ['GET', '/crypto/transactions'],
      ['GET', '/profile/payout-accounts'], ['GET', '/profile/notifications'], ['GET', '/kyc/countries'],
    ];
    const visit = async () => {
      const answers = [];
      for (const [method, route] of routes) answers.push(await api(method, route, { token: ghost.token }));
      return answers;
    };
    const alive = await visit();
    const setDeleted = (deletedAt) => prisma.user.update({ where: { id: ghost.userId }, data: { deletedAt }, select: { id: true } });
    await setDeleted(new Date());
    const dead = await visit();
    const send = await api('POST', '/pay/send', { token: ghost.token, body: { receiverId: randomUUID(), amount: 100, pin: PIN } });
    const leftActive = await prisma.userSession.count({ where: { userId: ghost.userId, status: 'ACTIVE' } });
    const noToken = await api('GET', '/user/me', { token: 'not-a-session' });
    await setDeleted(null);
    const back = await visit();
    check('B218: a session still ACTIVE on a deleted account gets AuthGuard\'s usual 401 on every controller, reads and a send alike; the same token works before, and again once the deletion is undone',
      alive.every((r) => r.status === 200) && back.every((r) => r.status === 200) && leftActive === 1 && noToken.status === 401
      && [...dead, send].every((r) => r.status === 401 && same(r.body, noToken.body)),
      { alive: alive.map((r) => r.status), dead: dead.map((r) => [r.status, r.body]), send: [send.status, send.body], back: back.map((r) => r.status), leftActive, noToken });

    // An ordinary sign-in still writes everything, together.
    await resetLimits();
    const before = { ...await traceOf(ghost.userId), at: await lastActiveOf(ghost.userId) };
    const again = await pinSignIn(ghost.userId, ua('second'));
    const after = { ...await traceOf(ghost.userId), at: await lastActiveOf(ghost.userId) };
    const audit = await prisma.userAuditLog.findFirst({ where: { userId: ghost.userId, description: 'Signed in' }, orderBy: { id: 'desc' }, select: { action: true, ipAddress: true } });
    const second = (await devicesOf(ghost.userId)).filter((d) => d.isCurrent);
    check('B218: an ordinary sign-in on a second device writes one active session, one "Signed in" audit row with the address, the new current device (not a first device) and lastActiveAt',
      again.status === 200 && same(after.sessions, ['ACTIVE', 'ACTIVE']) && after.signedIn === before.signedIn + 1 && after.devices === before.devices + 1 && after.at > before.at
      && audit?.action === 'USER_SIGNIN_PIN' && Boolean(audit.ipAddress) && second.length === 1 && second[0].deviceId === JSON.stringify(ua('second')) && second[0].isFirstDevice === false,
      { status: again.status, before, after, audit, second });
  });

  await section('B28.4 B208: verifying a phone gives the tier of the customer\'s own level', async () => {
    const tierOf = async (level) => prisma.kycTierRule.findUniqueOrThrow({ where: { fiatCurrencyConfigId_level: { fiatCurrencyConfigId: 'ng_ngn', level } }, select: { id: true } });
    const [tier1, tier2] = [await tierOf(1), await tierOf(2)];
    const ted = await signUpAndIn('tier_b284', 'ng_ngn', { fullName: 'Ted Tier', verifyPhone: false });
    const profileOf = () => prisma.userProfile.findUnique({ where: { userId: ted.userId }, select: { kycLevel: true, kycTierId: true } });
    let digits = 2348093000100n;
    const verifyFrom = async (data) => {
      await prisma.userProfile.update({ where: { userId: ted.userId }, data });
      await resetLimits();
      digits += 1n;
      await otpFor(ted, String(digits));
      const response = await verifyOtp(ted, String(digits));
      return { status: response.status, message: response.body?.message, ...(await profileOf()) };
    };
    /** Takes the ng_ngn rule for `level` out of the way (its foreign keys kept) while run() executes. */
    const withoutRule = async (id, level, run) => {
      await prisma.kycTierRule.update({ where: { id }, data: { level: level + 90 } });
      try { return await run(); } finally { await prisma.kycTierRule.update({ where: { id }, data: { level } }); }
    };
    const start = await profileOf();
    const from0 = await verifyFrom({ kycLevel: 0, kycTierId: null });
    const from1 = await verifyFrom({ kycLevel: 1, kycTierId: null });
    check('B208: a customer at level 0 or level 1 gets level 1 and the level 1 tier',
      start.kycLevel === 0 && [from0, from1].every((r) => r.status === 201 && r.kycLevel === 1 && r.kycTierId === tier1.id), { start, from0, from1 });
    const kept = await verifyFrom({ kycLevel: 2, kycTierId: tier2.id });
    const keptNoRule = await withoutRule(tier1.id, 1, () => verifyFrom({ kycLevel: 2, kycTierId: tier2.id }));
    check('B208: a level 2 customer with a tier keeps it, also when the country has no level 1 rule (nothing is looked up)',
      [kept, keptNoRule].every((r) => r.status === 201 && r.kycLevel === 2 && r.kycTierId === tier2.id), { kept, keptNoRule });
    const filled = await verifyFrom({ kycLevel: 2, kycTierId: null });
    check('B208: a level 2 customer with no tier gets the level 2 tier, never the level 1 tier',
      filled.status === 201 && filled.kycLevel === 2 && filled.kycTierId === tier2.id, { filled, tier1: tier1.id, tier2: tier2.id });
    const logStart = capturedLogs.length;
    const missing = await withoutRule(tier2.id, 2, () => verifyFrom({ kycLevel: 2, kycTierId: null }));
    const tierLog = capturedLogs.slice(logStart).filter((line) => /No KYC tier rule/.test(line));
    check('B208: with no level 2 rule in the country the phone is still verified (201), the tier stays null, and one log line says so without the phone, email or name',
      missing.status === 201 && missing.kycLevel === 2 && missing.kycTierId === null && tierLog.length === 1 && tierLog[0].includes(`level 2`) && tierLog[0].includes(ted.userId)
      && ![String(digits), ted.email, 'Ted'].some((needle) => tierLog[0].includes(needle)), { missing, tierLog });
    const no1 = await withoutRule(tier1.id, 1, () => verifyFrom({ kycLevel: 1, kycTierId: null }));
    check('B208: at level 1 a missing level 1 rule is still the 404 "KYC tier not found"', no1.status === 404 && no1.message === 'KYC tier not found' && no1.kycTierId === null, no1);
  });

  await section('B28.4 B209: the audit log gets a fixed text and a reason code for a failed verification, never Dojah\'s words', async () => {
    await resetLimits();
    const DOJAH_TEXT = 'BVN 22299988877 belongs to TUNDE BAKARE, born 1990-01-01';
    for (const [label, top, reason] of [
      ['failed', { verification_status: 'Failed', status: false }, 'verification_failed'],
      ['abandoned', { verification_status: 'Abandoned', status: false }, 'verification_abandoned'],
      ['rejected', { verification_status: 'Completed', status: false }, 'verification_rejected'],
    ]) {
      const u = await signUpAndIn(`dj${label}_b284`, 'ng_ngn');
      dojahEntity = kycRecord(u, { top: { ...top, message: DOJAH_TEXT } });
      const res = await kycWebhook(u);
      const audits = await prisma.userAuditLog.findMany({ where: { userId: u.userId, action: 'KYC_FAILED' } });
      const profile = await kycProfile(u);
      const note = await prisma.notification.findFirst({ where: { userId: u.userId, title: 'Identity Verification Failed' } });
      check(`B209: a verification Dojah answers as ${label}: the audit row reads "Identity verification was not successful" with reason ${reason} and none of Dojah's text; what the customer sees is unchanged`,
        res.status === 200 && audits.length === 1 && audits[0].description === 'Identity verification was not successful' && audits[0].meta?.reason === reason
        && !/22299988877|TUNDE|1990/.test(JSON.stringify([audits[0].description, audits[0].meta])) && profile.kycStatus === 'FAILED' && profile.idVerificationMsg === DOJAH_TEXT && profile.reviewMessage === DOJAH_TEXT && note?.body === DOJAH_TEXT,
        { res: res.status, audits: audits.map((a) => [a.description, a.meta]), shown: [profile.idVerificationMsg, note?.body] });
    }
  });

  await section('B28.4 B202: push-token saves lock every row they write in one order', async () => {
    await resetLimits();
    const xan = await signUpAndIn('xan_b284', 'ng_ngn', { fullName: 'Xan Token' });
    const yin = await signUpAndIn('yin_b284', 'ng_ngn', { fullName: 'Yin Token' });
    const put = (s, token) => api('PUT', '/profile/push-notification-token', { token: s.token, body: { token } });
    const held = async (s) => ({ device: (await devicesOf(s.userId))[0].pushToken, profile: (await prisma.userProfile.findUnique({ where: { userId: s.userId } })).pushNotificationToken });
    const [T1, T2, T3] = ['e2e-b284-token-1', 'e2e-b284-token-2', 'e2e-b284-token-3'];
    // Each saves the token the other holds; every clear is held for a second, so without the ordered locks each would hold
    // the row the other writes next.
    // Only one table holds the tokens each time, so the locks on the other cannot hide a missing one here.
    const swap = async (table, column) => {
      await put(xan, T2);
      await put(yin, T1);
      if (table === 'user_profiles') await prisma.userDevice.updateMany({ where: { userId: { in: [xan.userId, yin.userId] } }, data: { pushToken: null } });
      else await prisma.userProfile.updateMany({ where: { userId: { in: [xan.userId, yin.userId] } }, data: { pushNotificationToken: null } });
      const overlap = await withHeldWrites(`AFTER UPDATE ON ${table}`, `OLD.${column} IN ('${T1}', '${T2}') AND NEW.${column} IS NULL`, 1, () => Promise.all([put(xan, T1), put(yin, T2)]));
      return { ...overlap, x: await held(xan), y: await held(yin) };
    };
    for (const [label, table, column] of [['profiles', 'user_profiles', 'push_notification_token'], ['devices', 'user_devices', 'push_token']]) {
      const swapped = await swap(table, column);
      check(`B202: two customers who each register the token on the other's ${label} at once (overlap observed) take turns: both 200, never a deadlock 500, and the tokens are swapped`,
        swapped.waiters >= 1 && swapped.result.every((r) => r.status === 200) && swapped.x.device === T1 && swapped.x.profile === T1 && swapped.y.device === T2 && swapped.y.profile === T2,
        { waiters: swapped.waiters, results: swapped.result.map((r) => [r.status, r.body?.message]), x: swapped.x, y: swapped.y });
    }
    const same = await withHeldWrites('AFTER UPDATE ON user_devices', `NEW.push_token = '${T3}'`, 1, () => Promise.all([put(xan, T3), put(yin, T3)]));
    const [sx, sy] = [await held(xan), await held(yin)];
    check('B202: two customers registering one new token at once (overlap observed): both 200, and exactly one of them holds it, on the device and the profile alike',
      same.waiters >= 1 && same.result.every((r) => r.status === 200) && [sx, sy].filter((h) => h.device === T3).length === 1 && [sx, sy].filter((h) => h.profile === T3).length === 1 && [sx, sy].every((h) => h.device === h.profile || h.device !== T3),
      { waiters: same.waiters, results: same.result.map((r) => r.status), x: sx, y: sy });

    // Each set in ascending id: Yin registers Xan's token, so both profiles and both devices are written. The lowest id is
    // rewritten last, so it also comes last in a table scan; it is held by someone else, and the other must still be free.
    const ordered = [];
    for (const table of ['user_profiles', 'user_devices']) {
      await put(xan, T1);
      await put(yin, T2);
      const ids = (await prisma.$queryRawUnsafe(`SELECT id::text AS id FROM ${table} WHERE user_id IN ('${xan.userId}', '${yin.userId}') ORDER BY ${table}.id`)).map((r) => r.id);
      // Through another value of an indexed column and back, so the row also gets new, last index entries (no HOT update).
      if (table === 'user_devices') {
        const { pushToken } = await prisma.userDevice.findUnique({ where: { id: ids[0] } });
        for (const value of [null, pushToken]) await prisma.userDevice.update({ where: { id: ids[0] }, data: { pushToken: value } });
      } else {
        await prisma.$executeRawUnsafe(`UPDATE ${table} SET user_id = user_id WHERE id = '${ids[0]}'::uuid`);
      }
      const rowOf = (id) => `SELECT id FROM ${table} WHERE id = '${id}'::uuid`;
      const probe = await probeWhileWaiting(rowOf(ids[0]), () => put(yin, T1), rowOf(ids[1]));
      ordered.push([table, ids.length, probe.waited, probe.probe, probe.response.status]);
    }
    check('B202: a save locks the profiles, and the devices, it will write in ascending id: while the lowest is held by someone else, the other is still free; the save then succeeds',
      ordered.every(([, n, waited, probe, status]) => n === 2 && waited && probe === 'free' && status === 200), ordered);

    // Profiles before devices (steps 2, 6): phone verification holds the profile and waits for the user row, sign-in holds the
    // user row and waits for the device; a save holding the device while it waits for the profile would close the circle.
    await put(xan, T1);
    const [device] = await devicesOf(xan.userId);
    const profileRow = `SELECT id FROM user_profiles WHERE user_id = '${xan.userId}'::uuid`;
    const deviceRow = `SELECT id FROM user_devices WHERE id = '${device.id}'::uuid`;
    const saving = await probeWhileWaiting(profileRow, () => put(xan, T1), deviceRow);
    const clearing = await probeWhileWaiting(profileRow, () => app.get(PushService).clearTokens([T1]), deviceRow);
    const after = await held(xan);
    check('B202: a token save and the clearing of a dead token take the profile before the device: while the profile is held by someone else the device is still free; both then succeed',
      saving.waited && saving.probe === 'free' && saving.response.status === 200 && clearing.waited && clearing.probe === 'free' && clearing.response === 1 && after.device === null && after.profile === null,
      { saving: [saving.waited, saving.probe, saving.response.status], clearing: [clearing.waited, clearing.probe, clearing.response], after });
  });

  await section('B28.4: a repeated mobile money request is logged by the app logger, without personal data', async () => {
    await resetLimits();
    const moe = await signUpAndIn('moe_b284', 'ng_ngn', { fullName: 'Moe Money' });
    await prisma.userProfile.update({ where: { userId: moe.userId }, data: { hasMobileMoneyAccount: true } });
    const logStart = capturedLogs.length;
    let raw = 0;
    const again = await withPatched(console, 'error', () => { raw += 1; }, () => api('POST', '/profile/mobile-money/account', { token: moe.token }));
    const lines = capturedLogs.slice(logStart).filter((line) => /Mobile money account requested/.test(line));
    check('B28.4: POST /profile/mobile-money/account for a customer who has one: the same 201 "Mobile money account already exists", one app log line naming only the user id, nothing on console.error',
      again.status === 201 && again.body.message === 'Mobile money account already exists' && raw === 0 && lines.length === 1 && lines[0].includes(moe.userId) && ![moe.phone, moe.email, 'Moe'].some((n) => lines[0].includes(n)),
      { again, raw, lines });
  });

  await section('YC1 routes: trade_routes picks the provider of a new trade; an open trade keeps its own', async () => {
    const { TradeProviders } = dist('modules/crypto/trading/trade-providers.service');
    const { TradeRoutes } = dist('modules/crypto/trading/trade-routes.service');
    const { CountryReadinessService } = dist('modules/crypto/trading/country-readiness.service');
    const registry = app.get(TradeProviders, { strict: false });
    const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
    const qdx = app.get(QuidaxService);
    const NOT_AVAILABLE = /^(Buying|Selling) crypto is not available in your country yet\.$/;
    const at = (direction, countryCode = 'NG') => ({ countryCode_direction_paymentMethod: { countryCode, direction, paymentMethod: 'BANK_TRANSFER' } });
    const route = (direction, data) => prisma.tradeRoute.update({ where: at(direction), data });
    const buy = (who, body = {}, headers = {}) => api('POST', '/crypto/buy', { token: who.token, headers, body: { idempotencyKey: randomUUID(), amount: 5000, token: 'USDT', network: 'tron', pin: PIN, ...body } });
    const sell = (who, body = {}, headers = {}) => api('POST', '/crypto/sell', { token: who.token, headers, body: { idempotencyKey: randomUUID(), amount: 15, token: 'USDT', network: 'tron', pin: PIN, ...body } });
    const quote = (who, action, amount, query = '', headers = {}) => api('GET', `/crypto/trade-quote?action=${action}&token=USDT&network=tron&amount=${amount}${query}`, { token: who.token, headers });
    const everything = (who, query, headers, body) => [() => quote(who, 'buy', 5000, query, headers), () => quote(who, 'sell', 15, query, headers), () => buy(who, body, headers), () => sell(who, body, headers)];
    const inTurn = async (calls) => { const answers = []; for (const call of calls) { await resetLimits(); answers.push(await call()); } return answers; };
    const stored = async (who) => [await prisma.cryptoTradeTransaction.count({ where: { userId: who.userId } }), await prisma.quidaxRampQuote.count({ where: { userId: who.userId } }), await prisma.cryptoTransaction.count({ where: { userId: who.userId } })].join();
    const tradeOf = (answer) => prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { reference: answer.body.data.reference } });
    /** Every request to Quidax while `run` runs: each way QuidaxService has out is counted, then answered as before. */
    const quidaxRequests = async (run) => {
      let count = 0;
      const targets = [...['initiateBuy', 'initiateSell', 'confirmBuy', 'resolveBankCode', 'addOffRampBankAccount', 'confirmSell'].map((key) => [qdx, key]), [qdx.client, 'get'], [qdx.client, 'post']];
      const counted = targets.reduceRight((inner, [object, key]) => () => {
        const original = object[key];
        return withPatched(object, key, (...args) => { count++; return original.apply(object, args); }, inner);
      }, run);
      const value = await counted();
      return { value, count };
    };
    const refusedQuietly = async (who, calls) => {
      const before = await stored(who);
      const { value: answers, count } = await quidaxRequests(() => inTurn(calls));
      return { ok: answers.every((r) => r.status === 400 && NOT_AVAILABLE.test(r.body.message)) && count === 0 && (await stored(who)) === before, count, answers: answers.map((r) => [r.status, r.body.message]) };
    };
    const parkOpen = async () => {
      await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
      await prisma.cryptoTradeTransaction.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] } }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    };
    const due = (trade, data = {}) => prisma.cryptoTradeTransaction.update({ where: { id: trade.id }, data: { needsReview: false, reviewReason: null, createdAt: new Date(Date.now() - 3_600_000), nextReconcileAt: new Date(Date.now() - 60_000), ...data } });

    const seeded = await prisma.tradeRoute.findMany({ where: { enabled: true }, orderBy: { direction: 'asc' } });
    check('YC1: the migrations turn on exactly Nigeria\'s two routes: buy and sell by bank transfer, Quidax', JSON.stringify(seeded.map((r) => [r.countryCode, r.direction, r.paymentMethod, r.provider, r.enabled])) === '[["NG","BUY","BANK_TRANSFER","QUIDAX",true],["NG","SELL","BANK_TRANSFER","QUIDAX",true]]', seeded);
    const badCountry = await prisma.tradeRoute.create({ data: { countryCode: 'gh', direction: 'BUY', paymentMethod: 'BANK_TRANSFER', provider: 'QUIDAX' } }).then(() => 'stored', String);
    const twin = await prisma.tradeRoute.create({ data: { countryCode: 'NG', direction: 'BUY', paymentMethod: 'BANK_TRANSFER', provider: 'YELLOW_CARD' } }).then(() => 'stored', (error) => error.code);
    const noProvider = await prisma.$executeRawUnsafe(`INSERT INTO crypto_trade_transactions (id, reference, user_id, type) VALUES (gen_random_uuid(), 'x', gen_random_uuid(), 'BUY_CRYPTO')`).then(() => 'stored', String);
    check('YC1: the database refuses a lower-case country, a second route for the same country, direction and method, and a trade with no provider',
      /trade_routes_country_code_check/.test(badCountry) && twin === 'P2002' && /null value in column "provider"|23502/.test(noProvider), { badCountry, twin, noProvider });

    // A country with no route.
    const ghana = await signUpAndIn('yc1ghana', 'gh_ghs', { verifiedAs: 'E2E Tester' });
    await addPayoutAccount(ghana.userId);
    const noRoute = await refusedQuietly(ghana, everything(ghana));
    check('YC1: no route for the country: quotes, buys and sales are 400 "not available in your country yet", Quidax is never asked and nothing is stored (no fallback)', noRoute.ok, noRoute);
    const headers = { 'x-country-code': 'NG', 'cf-ipcountry': 'NG', 'x-provider': 'QUIDAX' };
    const byHeader = await refusedQuietly(ghana, everything(ghana, '', headers));
    const before = await stored(ghana);
    const byField = await quidaxRequests(() => inTurn([...everything(ghana, '&countryCode=NG', {}, { countryCode: 'NG' }), ...everything(ghana, '&country=NG&provider=QUIDAX', {}, { country: 'NG', provider: 'QUIDAX' })]));
    check('YC1: the request cannot choose the country or the provider: headers change nothing, body and query fields are refused (422), Quidax is never asked',
      byHeader.ok && byField.count === 0 && byField.value.every((r) => r.status === 422) && (await stored(ghana)) === before, { byHeader, count: byField.count, answers: byField.value.map((r) => [r.status, r.body.message]) });
    await prisma.tradeRoute.create({ data: { countryCode: 'GH', direction: 'BUY', paymentMethod: 'BANK_TRANSFER', provider: 'QUIDAX' } });
    const offByDefault = await refusedQuietly(ghana, [() => buy(ghana), () => quote(ghana, 'buy', 5000)]);
    check('YC1: a new route is off until it is enabled', offByDefault.ok, offByDefault);
    await prisma.tradeRoute.delete({ where: at('BUY', 'GH') });

    // Nigeria, with a trade open on each side.
    const ada = await signUpAndIn('yc1ada', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    await addPayoutAccount(ada.userId);
    const buyKey = randomUUID();
    const sellKey = randomUUID();
    await resetLimits();
    const bought = await buy(ada, { idempotencyKey: buyKey });
    const wallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: ada.userId, chain: 'tron' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: ada.userId, cryptoWalletId: wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '1000', balanceAsOf: new Date() } });
    const sold = await sell(ada, { idempotencyKey: sellKey });
    const [openBuy, openSale] = [await tradeOf(bought), await tradeOf(sold)];
    check('YC1: Nigeria trades with Quidax, and the provider is saved on the trade', bought.status === 201 && sold.status === 201 && openBuy.provider === 'QUIDAX' && openSale.provider === 'QUIDAX', [openBuy.provider, openSale.provider]);

    await route('BUY', { enabled: false });
    const buyOff = await refusedQuietly(ada, [() => buy(ada), () => quote(ada, 'buy', 5000)]);
    const sellStillOn = await inTurn([() => quote(ada, 'sell', 15), () => sell(ada)]);
    check('YC1: turning the buy route off stops buys and buy quotes at once (400, Quidax not asked); sales go on', buyOff.ok && sellStillOn.map((r) => r.status).join() === '200,201', { buyOff, sell: sellStillOn.map((r) => r.status) });
    await route('SELL', { enabled: false });
    const sellOff = await refusedQuietly(ada, [() => sell(ada), () => quote(ada, 'sell', 15)]);
    const replayed = await quidaxRequests(() => inTurn([() => buy(ada, { idempotencyKey: buyKey }), () => sell(ada, { idempotencyKey: sellKey })]));
    check('YC1: turning the sell route off stops sales and sell quotes', sellOff.ok, sellOff);
    check('YC1: a retry of a trade already placed is still answered with that trade after its route is off, without asking Quidax',
      replayed.count === 0 && replayed.value.map((r) => r.status).join() === '201,201' && replayed.value[0].body.data.reference === openBuy.reference && replayed.value[1].body.data.reference === openSale.reference, replayed.value.map((r) => [r.status, r.body.data?.reference]));

    // The routes now name a provider this build does not have.
    for (const direction of ['BUY', 'SELL']) await route(direction, { enabled: true, provider: 'YELLOW_CARD' });
    const logged = capturedLogs.length;
    const unregistered = await refusedQuietly(ada, everything(ada));
    check('YC1: an enabled route to an unregistered provider is the same 400, an error log, and never Quidax instead',
      unregistered.ok && capturedLogs.slice(logged).filter((l) => /Trade route NG\/(BUY|SELL)\/BANK_TRANSFER is enabled for YELLOW_CARD, which is not registered/.test(l)).length === 4, unregistered);

    // The trades opened before the change stay with Quidax: the webhook and the requery both still move them.
    const record = (trade, status, side) => ({ public_id: trade.transactionId, reference: trade.reference, merchant_reference: trade.sequenceId, from_currency: side === 'buy' ? 'ngn' : 'usdt', to_currency: side === 'buy' ? 'usdt' : 'ngn', from_amount: trade.settlementInfo.from_amount, to_amount: trade.settlementInfo.to_amount, status, mode: side, error_message: null });
    quidax.orders.set(openBuy.sequenceId, record(openBuy, 'processing', 'buy'));
    const moved = await quidaxWebhook({ event: 'buy_transaction.processing', data: { public_id: openBuy.transactionId, merchant_reference: openBuy.sequenceId, status: 'processing' } });
    const afterWebhook = await prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { id: openBuy.id } });
    quidax.orders.set(openBuy.sequenceId, record(openBuy, 'completed', 'buy'));
    await parkOpen();
    await due(openBuy);
    const looked = quidax.getCalls.length;
    const settledRun = await reconciler.runOnce();
    const afterRun = await prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { id: openBuy.id } });
    check('YC1: a trade open when its route changes stays with Quidax: its webhook and the requery fetch it there and settle it',
      moved.status === 200 && afterWebhook.status === 'PROCESSING' && settledRun.buy.completed === 1 && quidax.getCalls.length === looked + 1 && afterRun.status === 'COMPLETED' && afterRun.provider === 'QUIDAX', { moved: moved.body, status: afterWebhook.status, run: settledRun, after: [afterRun.status, afterRun.provider] });

    // The same routes with a second provider registered: everything goes to it, by the neutral interface alone.
    const asked = [];
    const other = {
      id: 'YELLOW_CARD', name: 'Other',
      resolveNetwork: (chain) => chain.toUpperCase(),
      assertReady: async () => undefined,
      quoteBuy: async (input) => { asked.push('quoteBuy'); return { kind: 'indicative', fiatAmount: input.fiatAmount, cryptoAmount: new Prisma.Decimal('3') }; },
      quoteSell: async (input) => { asked.push('quoteSell'); return { kind: 'indicative', fiatAmount: new Prisma.Decimal('20000'), cryptoAmount: input.cryptoAmount }; },
      placeBuy: async (input) => {
        asked.push('placeBuy');
        return { reference: `OTH-${input.orderReference}`, orderReference: input.orderReference, providerTransactionId: randomUUID(), fiatAmount: input.fiatAmount, cryptoAmount: new Prisma.Decimal('3'), cryptoCurrency: 'USDT', providerFee: new Prisma.Decimal(0), payment: { kind: 'BANK_TRANSFER', accountName: 'Other', accountNumber: '1', bankName: 'Other Bank', amountExpected: '5000.00', reference: 'R' }, records: { settlementInfo: {}, fiatResponse: {}, tradeResponse: {} } };
      },
      placeSell: async (input) => { asked.push('placeSell'); return { reference: `OTH-${input.orderReference}`, orderReference: input.orderReference, providerTransactionId: randomUUID(), fiatAmount: new Prisma.Decimal('20000'), depositAddress: 'TOtherSettlementAddress', records: { bankInfo: {}, settlementInfo: {}, cryptoResponse: {}, tradeResponse: {} } }; },
      syncBuy: async (trade) => { asked.push(`syncBuy ${trade.id}`); return { kind: 'unclear', reason: 'test' }; },
      syncSale: async (trade) => { asked.push(`syncSale ${trade.id}`); return { kind: 'unclear', reason: 'test' }; },
    };
    let others;
    // YC3, YC4: a Yellow Card route also needs a ready country and a complete customer; those gates have their own sections.
    const customers = app.get(dist('modules/crypto/trading/yellowcard-customers.service').YellowCardCustomers, { strict: false });
    const readiness = app.get(CountryReadinessService, { strict: false });
    const withOther = await quidaxRequests(() => withPatched(readiness, 'recentReadiness', async () => [], () => withPatched(customers, 'require', async () => undefined, () => withPatched(registry, 'byId', new Map([...registry.byId, ['YELLOW_CARD', other]]), async () => {
      const answers = await inTurn(everything(ada));
      others = [await tradeOf(answers[2]), await tradeOf(answers[3])];
      for (const trade of others) await due(trade);
      const run = await reconciler.runOnce();
      return { answers, run };
    }))));
    check('YC1: with the route\'s provider registered, quotes and trades go to it, it is saved on the trade, and the requery asks it, not Quidax',
      withOther.count === 0 && withOther.value.answers.map((r) => r.status).join() === '200,200,201,201' && withOther.value.answers[0].body.data.merchantReference === null && others.every((t) => t.provider === 'YELLOW_CARD')
      && asked.join() === `quoteBuy,quoteSell,placeBuy,placeSell,syncBuy ${others[0].id},syncSale ${others[1].id}`, { count: withOther.count, asked, answers: withOther.value.answers.map((r) => [r.status, r.body.message]), providers: others.map((t) => t.provider) });

    // Quidax's signature speaks for Quidax's trades only.
    const foreign = await quidaxRequests(() => quidaxWebhook({ event: 'buy_transaction.successful', data: { public_id: others[0].transactionId, merchant_reference: others[0].sequenceId, status: 'completed' } }));
    const untouched = await prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { id: others[0].id } });
    check('YC1: a Quidax webhook naming another provider\'s trade is not ours to act on: no fetch, the trade unchanged', foreign.value.status === 200 && /no matching order/.test(foreign.value.body.message) && foreign.count === 0 && untouched.status === 'PENDING', foreign.value.body);

    // That provider is gone again (a rolled-back release) while its trades are open.
    await parkOpen();
    const [goneBuy, goneSale] = others;
    const reopened = await tradeOf(sellStillOn[1]);
    await due(goneBuy);
    await due(goneSale);
    await due(reopened, { provider: 'YELLOW_CARD', needsReview: true, reviewReason: 'sale-sent-after-failed', reconcileAttempts: 0 });
    const from = capturedLogs.length;
    const gone = await quidaxRequests(() => reconciler.runOnce());
    const rows = await Promise.all([goneBuy, goneSale, reopened].map(({ id }) => prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { id } })));
    const errors = capturedLogs.slice(from).filter((l) => /was placed with YELLOW_CARD, which is not registered in this build/.test(l));
    check('YC1: an open trade whose provider is not registered is never skipped: an error log each, and the buy and the sale go to a person; Quidax is not asked about them',
      gone.count === 0 && gone.value.buy['left-needs-review'] === 1 && gone.value.sale['left-needs-review'] === 1 && errors.length === 3 && rows.slice(0, 2).every((t) => t.needsReview && t.reviewReason === 'provider-not-registered' && t.status === 'PENDING'),
      { count: gone.count, run: gone.value, errors, rows: rows.map((t) => [t.needsReview, t.reviewReason, t.status]) });
    check('YC1: a reopened sale keeps its graver reason and stays in the scan, backing off', rows[2].reviewReason === 'sale-sent-after-failed' && rows[2].reconcileAttempts === 1 && rows[2].nextReconcileAt > new Date() && gone.value.sale.error === 1, { run: gone.value, row: [rows[2].reviewReason, rows[2].reconcileAttempts, rows[2].nextReconcileAt] });

    for (const direction of ['BUY', 'SELL']) await route(direction, { enabled: true, provider: 'QUIDAX' });
    const spelled = await app.get(TradeRoutes, { strict: false }).providerForNewTrade({ userId: alice.userId, countryCode: ' ng ', direction: 'BUY', paymentMethod: 'BANK_TRANSFER' });
    const back = await inTurn([() => buy(ada)]);
    check('YC1: with the routes back, Nigeria buys from Quidax again; a profile country in another spelling finds the same route', back[0].status === 201 && (await tradeOf(back[0])).provider === 'QUIDAX' && spelled.id === 'QUIDAX', back[0].body);
  });

  await section('W1 logic: our chains, and the keys that never change', () => walletLogicChecks({ check, dist, quidax: app.get(QuidaxService) }));
  await section('W1 wallets: one active wallet per customer and chain, an old one that still receives', () => walletChecks({ check, prisma, api, app, dist, PIN, oxs, resetLimits, signUpAndIn, openxswitchWebhook }));

  await section('W2 logic: the registry, the import boundary, the OpenXSwitch adapter', () => walletProviderLogicChecks({ check, dist, ROOT }));
  await section('W2 companies: everything about a wallet goes through its own company', () => walletProviderChecks({ check, prisma, api, app, dist, PIN, oxs, resetLimits, signUpAndIn, addPayoutAccount, openxswitchWebhook, withPatched }));

  await section('W4 logic: the OpenXSwitch deposit list, in any order and with paging that fails', () => depositListChecks({ check, dist }));
  await section('W4 deposits: the ones whose webhook never came are found and credited once (B302)', () => depositCheckChecks({ check, prisma, app, dist, oxs, signUpAndIn, openxswitchWebhook, withPatched, capturedLogs, notifyEvents, waitFor, getQueueToken }));
  await section('W4 faults: wallet creation, networks, explorers, fee estimates', () => walletFaultChecks({ check, prisma, api, app, dist, signUpAndIn, withPatched }));

  await section('Limits logic: the age of a price, exact products, references (B325, B250, B301)', () => limitLogicChecks({ check, dist }));
  await section('Refusals that did nothing say so; a coin without a price says so (B332, B326)', () => nothingDoneChecks({ check, prisma, api, app, dist, PIN, oxs, quidax, withPatched, resetLimits, signUpAndIn, addPayoutAccount, deposit }));
  await section('Limits: crypto sends in USD, what can be sent, locked funds, withdrawals not ours (B250, B253, B287, B300)', () => sendLimitChecks({ check, prisma, api, app, dist, PIN, oxs, withPatched, resetLimits, signUpAndIn, addPayoutAccount, openxswitchWebhook, notifyEvents, deposit }));
  await section('Limits privacy: signing in and recovering say nothing about an account (B258)', () => accountPrivacyChecks({ check, prisma, api, app, dist, PIN, PASSWORD, withPatched, resetLimits, signUpAndIn, signInCodes, waitFor, hashing }));

  await section('W2 recording: the OpenXSwitch requests, answers and stored rows are those of ca62210', async () => {
    const recording = await recordWallets({
      prisma, api, PIN, lib: app.get(OpenXSwitchClient, { strict: false }), priceFeed: app.get(PRICE_FEED, { strict: false }), chains: app.get(OpenXSwitchChains, { strict: false }), apiKey: SECRETS.openxswitchApiKey,
      reconciler: app.get(WithdrawalReconcilerService, { strict: false }), balanceQueue: app.get(getQueueToken('crypto-balance-queue'), { strict: false }),
      refreshBalance: (cryptoTransactionId) => app.get(CryptoBalanceConsumer, { strict: false }).refresh({ data: { cryptoTransactionId } }),
      signUpAndIn, addPayoutAccount, resetLimits, openxswitchWebhook, notifyEvents,
    });
    if (process.env.E2E_RECORD_WALLETS) {
      fs.writeFileSync(process.env.E2E_RECORD_WALLETS, `${JSON.stringify(recording, null, 2)}\n`);
      print(`      recorded ${recording.steps.length} steps to ${process.env.E2E_RECORD_WALLETS}`);
      return;
    }
    const baseline = require('./fixtures/wallet-recording.ca62210.json');
    // Changed on purpose since (W4): a failure that was a bare 500, and a timeout shown to the customer in its own words.
    const INTENDED = {
      'wallet creation times out': { status: 503, message: 'We could not set up your wallet right now. Please try again shortly.' },
      'wallet creation is refused': { status: 503, message: 'We could not set up your wallet right now. Please try again shortly.' },
      'fee estimate times out': { status: 400, message: 'We cannot get the network fee right now. Please try again shortly.' },
      // B250: the limit is judged before the balance, as for a sale.
      'withdrawal above the balance': { status: 400, message: 'Amount must be between 1 USD and 50,000 USD.' },
    };
    // B250: a new withdrawal asks the price first, with the request a sale always made. A replay, or no wallet, asks nothing.
    const priceRequest = baseline.steps.find((was) => was.name === 'sale').requests[0];
    for (const was of baseline.steps.filter(({ name }) => /^(withdrawal(?! webhook| with no wallet)|withdraw for )/.test(name))) {
      was.requests.unshift(was.name === 'withdrawal with no key set' ? { ...priceRequest, key: recording.steps.find(({ name }) => name === was.name)?.requests[0]?.key } : priceRequest);
    }
    // B253, B298: `available` beside each balance. Nothing is pending when they are read.
    for (const { name, answer } of baseline.steps) {
      const lines = /^portfolio/.test(name) ? answer.body.data.assets : name === 'withdrawable assets' ? answer.body.data.flatMap((token) => token.blockchains) : [];
      for (const line of lines) line.available = line.balance;
      // B326: and whether the coin has a price. JST never has one here; USDT is pegged.
      if (/^portfolio/.test(name)) for (const line of lines) line.hasPrice = line.tokenSymbol === 'USDT';
    }
    for (const was of baseline.steps) {
      const now = INTENDED[was.name];
      if (now) Object.assign(was.answer, { status: now.status, body: { ...was.answer.body, statusCode: now.status, message: now.message } });
    }
    // B332: refused before anything was held or sent, and now says so.
    const nothingDone = ['withdrawal with no key set', 'sale: the fee times out', 'sale: the fee moves'];
    for (const was of baseline.steps.filter(({ name }) => nothingDone.includes(name))) was.answer.body.code = 'NOTHING_DONE';
    const differing = (part) => baseline.steps.flatMap((was, i) => (util.isDeepStrictEqual(was[part], recording.steps[i]?.[part]) ? [] : [{ name: was.name, was: was[part], is: recording.steps[i]?.[part] }]));
    const requests = baseline.steps.flatMap((s) => s.requests).length;
    check(`W2: the same ${requests} OpenXSwitch requests (method, path, body, parameters, headers, key, timeout) in the same order as ca62210, and a price before each new withdrawal`,
      requests > 60 && util.isDeepStrictEqual(baseline.steps.map((s) => s.name), recording.steps.map((s) => s.name)) && differing('requests').length === 0, differing('requests').slice(0, 2));
    check(`W2: the same API answers (status, fields, messages), reconciler and job outcomes for all ${baseline.steps.length} steps as ca62210, but for the ${Object.keys(INTENDED).length} errors reworded since, the added \`available\` and \`hasPrice\`, and the code on ${nothingDone.length} refusals`, differing('answer').length === 0, differing('answer').slice(0, 2));
    check('W2: the same notifications as ca62210', differing('notified').length === 0, differing('notified').slice(0, 2));
    // Every column ca62210 had; a column added since is not one of them.
    const rows = Object.keys(baseline.stored).flatMap((part) => baseline.stored[part].flatMap((was, i) => {
      const is = recording.stored[part][i] ?? {};
      return Object.keys(was).filter((column) => !util.isDeepStrictEqual(was[column], is[column])).map((column) => ({ part, i, column, was: was[column], is: is[column] }));
    }));
    check('W2: the stored wallets, transactions, balances and parked deposits are the same, column by column, as ca62210',
      Object.keys(baseline.stored).every((part) => baseline.stored[part].length > 0 && baseline.stored[part].length === recording.stored[part].length) && rows.length === 0, rows.slice(0, 5));
  });

  await section('YC1 recording: the Quidax requests, answers and stored rows are those of ad8616f', async () => {
    const recording = await recordQuidaxTrading({
      prisma, api, PIN, quidaxService: app.get(QuidaxService), reconciler: app.get(WithdrawalReconcilerService, { strict: false }),
      signUpAndIn, addPayoutAccount, resetLimits, quidaxWebhook, notifyEvents,
    });
    if (process.env.E2E_RECORD_QUIDAX) {
      fs.writeFileSync(process.env.E2E_RECORD_QUIDAX, `${JSON.stringify(recording, null, 2)}\n`);
      print(`      recorded ${recording.steps.length} steps to ${process.env.E2E_RECORD_QUIDAX}`);
      return;
    }
    const baseline = require('./fixtures/quidax-recording.ad8616f.json');
    // Changed on purpose since (W4): a network the wallet company does not list is refused by the rule a sale uses, before
    // Quidax is considered, so the answer no longer names Quidax.
    const unlisted = baseline.steps.find((s) => s.name === 'buy on a network Quidax does not trade');
    unlisted.answer.body.message = 'USDT on lisk is not available to buy.';
    const names = [...new Set([...baseline.steps, ...recording.steps].map((s) => s.name))];
    const changed = (part) => names.flatMap((name) => {
      const [was, is] = [baseline, recording].map((r) => r.steps.find((s) => s.name === name)?.[part]);
      return util.isDeepStrictEqual(was, is) ? [] : [{ name, was, is }];
    });
    const requests = baseline.steps.flatMap((s) => s.requests).length;
    check(`YC1: the same ${requests} Quidax requests (method, path, body, headers, timeout) in the same order as ad8616f: quotes, buys, sales, webhooks, requery, timeouts, refusals`,
      requests > 40 && changed('requests').length === 0 && util.isDeepStrictEqual(baseline.steps.map((s) => s.name), recording.steps.map((s) => s.name)), changed('requests').slice(0, 2));
    check(`YC1: the same API answers (status, fields, messages) for all ${baseline.steps.length} steps as ad8616f`, changed('answer').length === 0, changed('answer').slice(0, 2));
    check('YC1: the same notifications as ad8616f', changed('notified').length === 0, changed('notified').slice(0, 2));
    const rows = (part) => baseline.stored[part].flatMap((was, i) => (util.isDeepStrictEqual(was, recording.stored[part][i]) ? [] : [{ was, is: recording.stored[part][i] }]));
    check('YC1: the stored trades and quotes are the same, column by column, as ad8616f',
      baseline.stored.trades.length > 0 && baseline.stored.trades.length === recording.stored.trades.length && baseline.stored.quotes.length === recording.stored.quotes.length
      && rows('trades').length === 0 && rows('quotes').length === 0, [...rows('trades'), ...rows('quotes')].slice(0, 1));
  });

  await section('YC2: the Yellow Card client, against a local stub that checks the signature', async () => {
    await yellowCardChecks({ app, api, check, prisma, dist, Prisma, capturedLogs, blockedAttempts, secretKey: SECRETS.yellowcardSecretKey });
  });

  await section('YC3: the Yellow Card catalog, exchange rates, limits and country readiness', async () => {
    await yellowCardCatalogChecks({ app, api, check, prisma, dist, Prisma, capturedLogs, secretKey: SECRETS.yellowcardSecretKey, redis, signUpAndIn, resetLimits, withPatched, waitFor, getQueueToken, PIN });
  });

  await section('YC4 A: Yellow Card\'s real sandbox answers, replayed through the client', async () => {
    await yellowCardReplayChecks({ check, dist, Prisma });
  });

  await section('YC4 B: ID numbers encrypted, countries, dates, ID types, address', async () => {
    await yellowCardCustomerChecks({ app, api, check, prisma, dist, capturedLogs, signUpAndIn, resetLimits, withPatched, waitFor, kycRecord, kycWebhook, kycProfile, kycHistory, vaultOf, flw, kycNameCols, setDojahEntity: (entity) => { dojahEntity = entity; } });
  });

  await section('QGH: Quidax in Ghana, mobile money buys, sales, and the routes that keep both off', async () => {
    await quidaxGhanaChecks({ api, check, prisma, dist, Prisma, capturedLogs, signUpAndIn, resetLimits, withPatched, quidaxWebhook, quidaxService: app.get(QuidaxService), reconciler: app.get(WithdrawalReconcilerService, { strict: false }), notifyEvents, notificationQueueIdle, PIN, mobileMoneyBuys: app.get(dist('modules/crypto/trading/mobile-money-buys.service').MobileMoneyBuys, { strict: false }) });
  });

  const d030 = { app, api, check, prisma, dist, capturedLogs, signUpAndIn, signIn, signInCodes, forgotPassword, resetLimits, withPatched, addPayoutAccount, deposit, oxs, quidax, openxswitchWebhook, kycNameColsOf, fcm, withHeldWrites, untilSleeping, PIN, PASSWORD, smtp, notifyEvents, notificationQueueIdle, waitFor, getQueueToken };
  await section('D-030 identity: a verified identity before crypto is sent or an address given out (B251)', () => identityChecks(d030));
  await section('D-030 hold: 12 hours after a forgotten PIN is reset', () => holdChecks(d030));
  await section('D-030 push: iPhone tokens are exchanged for FCM ones', () => pushChecks(d030));
  await section('D-030 reach: pushes outlive an expired session, never a sign-out, password reset or deletion', () => pushReachChecks(d030));
  await section('D-030 alert: the owner is told when a forgotten PIN is reset', () => pinAlertChecks(d030));
  const d031 = { ...d030, redis, deleteRedisKeys, REDIS_PREFIX: E2E_REDIS_PREFIX };
  await section('D-031 unlock: the app opens with the PIN on its own session', () => unlockChecks(d031));
  await section('D-031 replaced: a PIN sign-in ends the session it replaces', () => replacedSessionChecks(d031));

  await section('D-034 admin logic: codes, secrets, permissions, cursors, masks, configuration', () => adminLogicChecks({ check, dist, prisma, app }));
  await section('D-034 admin API: the gate, signing in, roles, staff, audit, customers, transactions, freezing', () => adminChecks({ ...d030, SECRETS, MailService, waitFor, blockedAttempts, baseUrl, originalFetch, deleteRedisKeys }));

  await section('D-034 operations logic: what may be proposed, looked at again, closed and approved', () => adminOperationsLogicChecks({ check, dist }));
  await section('D-034 operations: proposals, the review queue, identity checks, wallets, the dashboard', () => adminOperationsChecks({ ...d030, SECRETS, baseUrl, originalFetch, Prisma, flw, stubCharge, deliverCharge, balanceOf, barrier, kycRecord, kycWebhook, kycProfile, setDojahEntity: (entity) => { dojahEntity = entity; }, reconciler: app.get(WithdrawalReconcilerService, { strict: false }) }));

  await section('D-035 logic: card numbers, ticket numbers, roles', () => supportLogicChecks({ check, dist }));
  const d035 = { ...d030, SECRETS, baseUrl, originalFetch, Prisma, flw, stubCharge, deliverCharge, balanceOf, barrier };
  await section('D-035 support: tickets between a customer and staff', () => supportChecks(d035));
  await section('D-035 compliance: cases, who may never learn of one, and closing what went back', () => complianceChecks(d035));
  await section('D-039 support sign-in: a frozen customer, their support requests and nothing else', () => supportSessionChecks(d035));
  await section('B318 recovery: a withdrawal we refunded and the bank then paid is taken back', () => recoverPaymentChecks({ ...d035, flutterwaveWebhook }));

  await section('Database errors never reach the client', async () => {
    const original = prisma.beneficiary.findMany;
    prisma.beneficiary.findMany = async () => {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed on users_email_key for alice_e2e@e2e.tencoinx.test', { code: 'P2002', clientVersion: 'e2e', meta: { modelName: 'Beneficiary' } });
    };
    const response = await api('GET', '/pay/beneficiaries', { token: alice.token });
    prisma.beneficiary.findMany = original;
    check('a raw database error is a generic 500', response.status === 500 && !/constraint|users_email_key|e2e\.tencoinx/i.test(JSON.stringify(response.body)), response);
    const malformed = await api('POST', '/auth/signin', { rawBody: '{"email": "x", ' });
    check('malformed JSON is a 400 without a stack trace', malformed.status === 400 && !/at \w+ \(/.test(JSON.stringify(malformed.body)), malformed);
  });

  await section('No PIN, password or key in logs or stored rows', async () => {
    const logText = capturedLogs.join('\n');
    const leaks = [PASSWORD, `"${PIN}"`, `pin: '${PIN}'`, ...Object.values(SECRETS)].filter((needle) => logText.includes(needle));
    check('captured logs contain no password, PIN or key', leaks.length === 0, leaks);
    const emails = logText.match(/[\w.+-]+@e2e\.tencoinx\.test/g) ?? [];
    check('captured logs contain no customer email', emails.length === 0, [...new Set(emails)]);
    check('the captured log is not empty (capture works)', capturedLogs.length > 10, capturedLogs.length);

    const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'platform_settings')`;
    const rowLeaks = [];
    for (const { tablename } of tables) {
      const rows = await prisma.$queryRawUnsafe(`SELECT row_to_json(t)::text AS j FROM "public"."${tablename}" t`);
      for (const { j } of rows) {
        for (const needle of [PASSWORD, `"pin"`, `"${PIN}"`, ...Object.values(SECRETS)]) {
          if (j.includes(needle)) rowLeaks.push({ table: tablename, needle });
        }
      }
    }
    check('no stored row (outside platform_settings) holds a password, PIN or key', rowLeaks.length === 0, rowLeaks.slice(0, 10));
    const userRow = await prisma.user.findUnique({ where: { id: alice.userId } });
    check('PIN and password are stored hashed', userRow.pinHash && !userRow.pinHash.includes(PIN) && userRow.passwordHash && !userRow.passwordHash.includes(PASSWORD));
  });

  await section('Outbound network', async () => {
    const attempt = async (run) => { try { await run(); return 'reached'; } catch (error) { return `blocked: ${error.message}`; } };
    const viaFetch = await attempt(() => fetch('https://example.com/'));
    const viaUndici = await attempt(() => originalFetch('https://example.com/', { signal: AbortSignal.timeout(5000) }));
    const viaSocket = await attempt(() => new Promise((resolve, reject) => { const socket = net.connect(443, '93.184.215.14'); socket.once('connect', resolve); socket.once('error', reject); }));
    check('outbound requests are blocked (stubbed fetch, real fetch, raw socket)', [viaFetch, viaUndici, viaSocket].every((r) => r.startsWith('blocked')), { viaFetch, viaUndici, viaSocket });
    const appAttempts = blockedAttempts.filter((a) => !/example\.com|93\.184/.test(a));
    print(`      outbound attempts by the app during the run (all blocked): ${appAttempts.length ? [...new Set(appAttempts)].join(', ') : 'none'}`);
  });
}

main()
  .catch((error) => check('e2e run', false, error?.stack ?? error))
  .finally(async () => {
    const failed = results.filter((r) => !r.ok);
    print(`\n${results.length - failed.length}/${results.length} checks passed`);
    if (app) await app.close().catch(() => undefined);
    await redis.quit().catch(() => undefined);
    process.exit(failed.length ? 1 : 0);
  });
