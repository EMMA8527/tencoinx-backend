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

const REQUIRED_DATABASE_URL = 'postgresql://tcx@127.0.0.1:55432/tencoinx';
if (process.env.DATABASE_URL !== REQUIRED_DATABASE_URL) {
  console.error(`Refusing to run: DATABASE_URL must be exactly ${REQUIRED_DATABASE_URL}`);
  process.exit(2);
}

const path = require('node:path');
const net = require('node:net');
const dns = require('node:dns');
const util = require('node:util');
const { createHmac, randomUUID } = require('node:crypto');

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
  termiiApiKey: 'termii-api-key-e2e-2e2e',
  yellowcardSecretKey: 'yc-secret-key-e2e-3f3f',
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
async function section(name, run) {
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
    const data = flw.charges.get(match[1]);
    return data ? jsonResponse(200, { status: 'success', data }) : jsonResponse(404, { status: 'error', message: 'No transaction was found' });
  }
  if ((match = route.match(/^\/transfers\/(\d+)$/)) && (init?.method ?? 'GET') === 'GET') {
    const data = flw.transfers.get(match[1]);
    return data ? jsonResponse(200, { status: 'success', data }) : jsonResponse(404, { status: 'error', message: 'Transfer not found' });
  }
  if (route === '/transfers' && init?.method === 'POST') {
    const body = JSON.parse(init.body);
    flw.payoutCalls.push(body);
    if (flw.payoutMode === 'timeout') {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    if (flw.payoutMode === 'reject') {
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

const { NestFactory } = require('@nestjs/core');
const { Prisma } = require('@prisma/client');
const { AppModule } = dist('app.module');
const { configureApp } = dist('app.setup');
const { PrismaService } = dist('prisma/prisma.service');
const { MailService } = dist('services/mail/mail.service');
const { TermiiService } = dist('services/termii/termii.service');
const { DojahService } = dist('services/dojah/dojah.service');
const { QuidaxService } = dist('services/quidax/quidax.service');
const { OpenXSwitchService } = dist('services/openxswitch/openxswitch.service');
const { FlutterWaveService } = dist('services/flutterwave/flutterwave.service');
const { NotificationService } = dist('services/notification/notification.service');
const { CountryPaymentConfigService } = dist('services/country-payment/country-payment-config.service');
const { UserPinGuard } = dist('common/guards/pin.guard');
const { WithdrawalRateLimitService } = dist('common/interceptor/withdrawal-rate-limit.service');

let app;
let prisma;
let baseUrl;

const signInCodes = new Map(); // email -> code
const smsCodes = new Map(); // phone -> code
const oxs = { withdrawCalls: [], withdrawMode: 'accept', withdrawDelayMs: 0 };
const quidax = { initiateCalls: 0, confirmedRefs: [] };
const cryptoDepositNotices = []; // NotificationService.notifyDepositCrypto inputs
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
const allowEveryWithdrawal = async () => ({ allowed: true, resetAt: Date.now() });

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

async function boot() {
  app = await NestFactory.create(AppModule, { rawBody: true, logger: new CaptureLogger() });
  configureApp(app);

  prisma = app.get(PrismaService);

  // MailService is provided by two modules, so it has two instances: stub the class.
  const mail = MailService.prototype;
  const remember = (email, code) => { signInCodes.set(email, code); };
  mail.sendSignInCode = async (email, code) => remember(email, code);
  mail.sendPasswordResetCode = async (email, code) => remember(email, code);
  mail.sendPinResetCode = async (email, code) => remember(email, code);

  app.get(TermiiService).sendVerificationCode = async (phone, code) => { smsCodes.set(phone, code); };

  // Counted, then delivered as usual. Stubbed on the class: NotificationModule is imported by several modules.
  const realNotifyDepositCrypto = NotificationService.prototype.notifyDepositCrypto;
  NotificationService.prototype.notifyDepositCrypto = function notifyDepositCrypto(input) {
    cryptoDepositNotices.push(input);
    return realNotifyDepositCrypto.call(this, input);
  };

  const dojah = app.get(DojahService);
  dojah.getVerification = async () => {
    if (!dojahEntity) throw new Error('no Dojah record stubbed');
    return dojahEntity;
  };

  const openx = app.get(OpenXSwitchService);
  openx.getFiatPrices = async () => ({ success: true, baseCurrency: 'USD', data: { USDT: '1', BTC: '90000' } });
  const lib = openx.client;
  lib.createWallet = async ({ blockchain }) => ({
    id: `oxs-wallet-${randomUUID()}`, name: blockchain, isEvmCompatible: false, protocol: 'TRC20', address: `T${randomUUID().replace(/-/g, '')}`,
  });
  lib.getFiatPrices = openx.getFiatPrices;
  lib.estimateWithdrawFee = async () => ({ fee: '1', token: 'USDT', feeInUSD: '1' });
  // The real method runs (config check included); only the HTTP call is replaced.
  const realWithdraw = lib.withdrawCrypto.bind(lib);
  lib.withdrawCrypto = async (payload) => {
    lib.ensureConfig = async () => {
      if (oxs.withdrawMode === 'config-fails') throw new Error('settings table unreachable');
      lib.API_KEY = SECRETS.openxswitchApiKey;
    };
    lib.http = {
      post: async (urlPath, body) => {
        oxs.withdrawCalls.push(body);
        if (oxs.withdrawDelayMs) await sleep(oxs.withdrawDelayMs);
        if (oxs.withdrawMode === 'reject') throw { status: 400, message: { message: 'Insufficient balance on wallet', success: false } };
        if (oxs.withdrawMode === 'timeout') throw { status: undefined, message: 'timeout of 30000ms exceeded' };
        return {
          data: {
            id: `oxs-tx-${randomUUID()}`, txHash: null, environment: 'test', network: 'testnet',
            totalFee: { formatted: '0.000001', raw: '1' }, idempotencyKey: body.idempotencyKey,
          },
        };
      },
    };
    return realWithdraw(payload);
  };

  const qdx = app.get(QuidaxService);
  const rampTransaction = ({ amount, currency, token, merchantReference }, side) => ({
    public_id: `qdx-${randomUUID()}`,
    reference: `QDX-${randomUUID()}`,
    merchant_reference: merchantReference,
    from_currency: side === 'buy' ? currency.toLowerCase() : token.toLowerCase(),
    to_currency: side === 'buy' ? token.toLowerCase() : currency.toLowerCase(),
    from_amount: String(amount),
    to_amount: side === 'buy' ? String((amount / 1600).toFixed(6)) : String(amount * 1550),
    status: 'pending',
    blockchain_fee: '0.000000000000000001',
  });
  qdx.initiateBuy = async (input) => { quidax.initiateCalls++; return { status: 'ok', message: 'ok', data: rampTransaction(input, 'buy') }; };
  qdx.initiateSell = async (input) => { quidax.initiateCalls++; return { status: 'ok', message: 'ok', data: rampTransaction(input, 'sell') }; };
  qdx.confirmBuy = async (ref) => (quidax.confirmedRefs.push(ref), { status: 'ok', message: 'ok', data: { public_id: ref, account_name: 'Quidax Collections', account_number: '9900112233', bank_name: 'Test Bank', reference: `PAY-${ref.slice(-8)}`, amount: '16000', amount_expected: '16050', processor_fee: '50' } });
  qdx.resolveBankCode = async () => '058';
  qdx.addOffRampBankAccount = async (ref, bankCode, accountNumber) => ({ status: 'ok', message: 'ok', data: { public_id: `acct-${ref}`, metadata: { account_number: accountNumber, bank_code: bankCode, account_name: 'Test Customer' }, status: 'active' } });
  qdx.confirmSell = async (ref) => ({ status: 'ok', message: 'ok', data: { id: ref, address: 'TQuidaxSettlementAddr', tag: null, network: 'trc20', currency: 'usdt', status: 'assigned' } });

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
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} CASCADE`);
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
      termiiApiKey: SECRETS.termiiApiKey,
      termiiBaseUrl: 'https://termii.test',
      termiiSenderId: 'TCX',
      yellowcardApiKey: 'yc-api-e2e',
      yellowcardSecretKey: SECRETS.yellowcardSecretKey,
    },
  });
  await prisma.paymentMethod.create({ data: { methodType: 'BANK_TRANSFER', displayName: 'Bank transfer' } });
  await prisma.exchangeRate.create({ data: { currency: 'NGN', buy: '1600.5', sell: '1580.25', source: 'YELLOWCARD' } });
  await prisma.tradeableAsset.create({
    data: { symbol: 'USDT', name: 'Tether', decimals: 6, blockchains: { create: [{ blockchain: 'tron', displayName: 'Tron (TRC20)' }] } },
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

async function balanceOf(userId, currency = 'NGN') {
  const latest = await prisma.fiatBalanceHistory.findFirst({ where: { userId, currency }, orderBy: { sequence: 'desc' } });
  return latest ? latest.afterBalance : new Prisma.Decimal(0);
}

// ---------------------------------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------------------------------
let phoneCounter = 0;
async function signUpAndIn(username, countryId, { userAgent = USER_AGENT, verifyPhone = true } = {}) {
  phoneCounter += 1;
  const email = `${username}@e2e.tencoinx.test`;
  const phone = `23480${String(10_000_000 + phoneCounter)}`;
  const signup = await api('POST', '/auth/signup', {
    userAgent,
    body: { country_id: countryId, firstName: username, lastName: 'Tester', username, email, phone, password: PASSWORD, confirmPassword: PASSWORD, pin: PIN, confirmPin: PIN },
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
  return { ...session, email, phone, username };
}

async function signIn(email, userAgent = USER_AGENT) {
  const signin = await api('POST', '/auth/signin', { userAgent, body: { email, password: PASSWORD } });
  if (signin.status !== 200) return { status: signin.status, body: signin.body };
  const verify = await api('POST', '/auth/signin/verify', { userAgent, body: { userId: signin.body.userId, code: signInCodes.get(email) } });
  if (verify.status !== 200) return { status: verify.status, body: verify.body };
  if (process.env.E2E_DEBUG) print(util.inspect(verify.body));
  return { status: 200, token: verify.body.accessToken, userId: signin.body.userId };
}

async function addPayoutAccount(userId, currency = 'NGN') {
  const method = await prisma.paymentMethod.findFirstOrThrow();
  return prisma.payoutAccount.create({
    data: { userId, paymentMethodId: method.id, accountName: 'E2E Tester', accountNumber: '0123456789', bankName: 'Test Bank', bankCode: '058', currencyCode: currency, countryCode: 'NG', isVerified: true, isDefault: true },
  });
}

let chargeCounter = 900_000;
async function deposit(email, amount, { status = 'successful', currency = 'NGN' } = {}) {
  const id = chargeCounter++;
  flw.charges.set(String(id), {
    id, tx_ref: `va-${id}`, flw_ref: `FLW-MOCK-${id}`, amount, currency, status, payment_type: 'bank_transfer',
    customer: { email }, processor_response: 'Approved', narration: 'Deposit\u0000 with NUL',
  });
  const response = await flutterwaveWebhook({ event: 'charge.completed', 'event.type': 'BANK_TRANSFER_TRANSACTION', data: { id, amount: 99_999_999, customer: { email: 'attacker@evil.test' } }, meta_data: { originatorname: 'Payer\u0000 Name' } });
  return { id, reference: `FLW-MOCK-${id}`, response };
}

// ---------------------------------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------------------------------
async function main() {
  await boot();
  await dropSlowInsertTrigger(); // in case an earlier run died inside the wallet-lock check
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
    carol = await signUpAndIn('carol_e2e', 'gh_ghs');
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
    check('a pending charge is not credited', pending.response.status === 200 && (await balanceOf(bob.userId)).isZero(), pending.response);
    const wrongCurrency = await deposit(bob.email, 7_000, { currency: 'GHS' });
    check('a charge in another currency than the wallet is refused', wrongCurrency.response.status === 400 && (await balanceOf(bob.userId)).isZero(), wrongCurrency.response);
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
    await prisma.withdrawalRateLimit.deleteMany();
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
    await prisma.withdrawalRateLimit.deleteMany();
    flw.payoutMode = 'reject';
    const before = await balanceOf(alice.userId);
    const rejected = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1500', payoutAccountId: payout.id, pin: PIN } });
    const rejectedRow = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('a definite refusal is reported to the customer (400)', rejected.status === 400, rejected);
    check('the refused withdrawal is FAILED and refunded exactly once', rejectedRow.status === 'FAILED' && (await prisma.fiatBalanceHistory.count({ where: { transactionId: rejectedRow.id } })) === 2 && (await balanceOf(alice.userId)).equals(before), { status: rejectedRow.status, balance: String(await balanceOf(alice.userId)) });

    await prisma.withdrawalRateLimit.deleteMany();
    flw.payoutMode = 'timeout';
    const timedOut = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1500', payoutAccountId: payout.id, pin: PIN } });
    const timedOutRow = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('a provider timeout answers 201 and stays PROCESSING with the money held', timedOut.status === 201 && timedOutRow.status === 'PROCESSING' && (await balanceOf(alice.userId)).equals(before.minus('1522.50')), { timedOut, status: timedOutRow.status });

    await prisma.withdrawalRateLimit.deleteMany();
    flw.payoutMode = 'gateway';
    const gateway = await api('POST', '/pay/withdraw', { token: alice.token, body: { amount: '1000', payoutAccountId: payout.id, pin: PIN } });
    const gatewayRow = await prisma.fiatTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    check('a 502 from a proxy is unclear: stays PROCESSING', gateway.status === 201 && gatewayRow.status === 'PROCESSING', { gateway, status: gatewayRow.status });

    // 408, 409 and 425 do not prove Flutterwave refused the payout, even with its own { status: 'error' } body.
    flw.payoutMode = 'status';
    for (const httpStatus of [408, 409, 425]) {
      await prisma.withdrawalRateLimit.deleteMany();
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
    await prisma.withdrawalRateLimit.deleteMany();
    flw.payoutMode = 'accept';
    const balance = await balanceOf(alice.userId);
    const each = new Prisma.Decimal(balance).dividedBy(8).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => api('POST', '/pay/withdraw', { token: alice.token, body: { amount: each.toFixed(2), payoutAccountId: payout.id, pin: PIN } })));
    const statuses = outcomes.map((r) => r.status);
    const accepted = statuses.filter((s) => s === 201).length;
    check('no 500s', statuses.every((s) => s < 500), statuses);
    check('the balance never goes negative', !(await balanceOf(alice.userId)).isNegative(), String(await balanceOf(alice.userId)));
    check('at most what the balance covers was accepted (fee included)', accepted <= 7, { accepted, each: String(each) });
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
    // FlutterWaveService.toTransferAmount rounds mobile money to whole units (Math.round), so 100.50 would be paid as 101
    // while 100.50 plus fee is debited. The pay service must refuse a fractional amount before anything is debited or sent.
    const flwService = app.get(FlutterWaveService);
    const sent = flwService.toTransferAmount(100.5, 'mobile_money');
    check('toTransferAmount rounds a fractional mobile money amount to a whole unit (100.5 -> 101)', sent === 101, sent);
    check('toTransferAmount keeps two decimals for a bank transfer', flwService.toTransferAmount(100.5, 'bank_transfer') === 100.5);

    const ghsDeposit = await deposit(carol.email, 1_000, { currency: 'GHS' });
    check('carol has a 1,000 GHS balance', ghsDeposit.response.status === 200 && (await balanceOf(carol.userId, 'GHS')).equals(1000), ghsDeposit.response);
    const method = await prisma.paymentMethod.findFirstOrThrow();
    const momo = await prisma.payoutAccount.create({
      data: { userId: carol.userId, paymentMethodId: method.id, methodType: 'MOBILE_MONEY', accountName: 'Carol Tester', accountNumber: '233241234567', bankName: 'MTN', currencyCode: 'GHS', countryCode: 'GH', isVerified: true, isDefault: true },
    });
    flw.payoutMode = 'accept';
    const callsBefore = flw.directTransferCalls.length;

    await prisma.withdrawalRateLimit.deleteMany();
    const fractional = await api('POST', '/pay/withdraw', { token: carol.token, body: { amount: '100.50', payoutAccountId: momo.id, pin: PIN } });
    const fractionalRows = await prisma.fiatTransaction.count({ where: { userId: carol.userId, type: 'WITHDRAW' } });
    check('a fractional mobile money withdrawal is refused (400), nothing debited or sent', fractional.status === 400 && /whole amount/i.test(fractional.body.message) && fractionalRows === 0 && (await balanceOf(carol.userId, 'GHS')).equals(1000) && flw.directTransferCalls.length === callsBefore, { fractional, fractionalRows, calls: flw.directTransferCalls.length - callsBefore });

    await prisma.withdrawalRateLimit.deleteMany();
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
      await prisma.withdrawalRateLimit.deleteMany();
      const response = await withdraw(bad);
      check(`crypto amount "${bad}" is refused cleanly`, response.status === 400 || response.status === 422, response);
    }
    check('no bad amount reached the provider', oxs.withdrawCalls.length === 0, oxs.withdrawCalls.length);

    await prisma.withdrawalRateLimit.deleteMany();
    oxs.withdrawDelayMs = 100;
    const key = randomUUID();
    const same = await Promise.all(Array.from({ length: 10 }, () => withdraw('10', key)));
    oxs.withdrawDelayMs = 0;
    const rowsForKey = await prisma.cryptoTransaction.count({ where: { userId: alice.userId, idempotencyKey: key } });
    check('the same idempotency key sent 10 times at once pays out once', oxs.withdrawCalls.length === 1 && rowsForKey === 1, { calls: oxs.withdrawCalls.length, rowsForKey, statuses: same.map((r) => r.status) });
    check('the duplicates are refused without a 500', same.filter((r) => r.status === 201 || r.status === 200).length === 1 && same.every((r) => r.status < 500), same.map((r) => r.status));
    const sentKey = oxs.withdrawCalls[0]?.idempotencyKey;
    const row = await prisma.cryptoTransaction.findFirst({ where: { idempotencyKey: key } });
    check('our own row id, not the app\'s key, is sent to OpenXSwitch', sentKey === row?.id && sentKey !== key, { sentKey, rowId: row?.id });

    const pendingHeld = async () => (await prisma.cryptoTransaction.aggregate({ where: { cryptoWalletId: wallet.id, type: 'WITHDRAW', status: 'pending' }, _sum: { amount: true } }))._sum.amount ?? new Prisma.Decimal(0);
    const accepted = (responses) => responses.filter((r) => r.status === 201 || r.status === 200).length;

    // The 2-minute rate limiter is bypassed: it would let one request through and hide a missing pending-withdrawal hold.
    const heldBefore = await pendingHeld();
    const parallel = await withPatched(WithdrawalRateLimitService.prototype, 'canWithdraw', allowEveryWithdrawal, () => Promise.all(Array.from({ length: 20 }, () => withdraw('20'))));
    const heldAfter = await pendingHeld();
    check('with 100 available and 10 already held, 20 parallel withdrawals of 20: exactly 4 accepted, 90 held', heldBefore.equals(10) && accepted(parallel) === 4 && heldAfter.equals(90) && parallel.every((r) => r.status < 500), { heldBefore: String(heldBefore), accepted: accepted(parallel), held: String(heldAfter), statuses: parallel.map((r) => r.status) });

    // Make the requests meet inside the balance check. The PIN hash is skipped so they arrive together, and each insert
    // sleeps 100ms so every unlocked reader would see the same pending sum. Only FOR UPDATE on the wallet row stops that.
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '190' } }); // 100 available
    await createSlowInsertTrigger(0.1);
    let simultaneous;
    try {
      simultaneous = await withPatched(WithdrawalRateLimitService.prototype, 'canWithdraw', allowEveryWithdrawal, () =>
        withPatched(UserPinGuard.prototype, 'canActivate', async () => true, () => Promise.all(Array.from({ length: 20 }, () => withdraw('20')))));
    } finally {
      await dropSlowInsertTrigger();
    }
    const heldLocked = await pendingHeld();
    check('20 withdrawals meeting at the balance check: the wallet lock lets exactly 5 through, 190 held, no 500', accepted(simultaneous) === 5 && heldLocked.equals(190) && simultaneous.every((r) => r.status < 500), { accepted: accepted(simultaneous), held: String(heldLocked), statuses: simultaneous.map((r) => r.status) });

    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '1000' } });
    await prisma.withdrawalRateLimit.deleteMany();
    oxs.withdrawMode = 'reject';
    const refusedKey = randomUUID();
    const refused = await withdraw('5', refusedKey);
    const refusedRow = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId }, orderBy: { createdAt: 'desc' } });
    check('a provider refusal is shown, recorded as failed, and frees the key', refused.status === 400 && refusedRow.status === 'failed' && refusedRow.idempotencyKey === null, { refused, status: refusedRow.status });
    await prisma.withdrawalRateLimit.deleteMany();
    oxs.withdrawMode = 'accept';
    const retried = await withdraw('5', refusedKey);
    check('the customer can retry with the same key after a refusal', retried.status === 201 || retried.status === 200, retried);

    await prisma.withdrawalRateLimit.deleteMany();
    oxs.withdrawMode = 'timeout';
    const unclear = await withdraw('5');
    const unclearRow = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId }, orderBy: { createdAt: 'desc' } });
    check('an unclear provider answer leaves the withdrawal pending, amount held', (unclear.status === 201 || unclear.status === 200) && unclearRow.status === 'pending', { unclear, status: unclearRow.status });

    await prisma.withdrawalRateLimit.deleteMany();
    oxs.withdrawMode = 'config-fails';
    const notSent = await withdraw('5');
    const notSentRow = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId }, orderBy: { createdAt: 'desc' } });
    check('when nothing could be sent, the withdrawal fails and releases the hold', notSent.status === 400 && notSentRow.status === 'failed', { notSent, status: notSentRow.status });
    oxs.withdrawMode = 'accept';

    // A sign-in from a second device (another user agent) may not move money for 12 hours; the first device still can.
    const secondDevice = await signIn(alice.email, 'TencoinX/2.1 (Android 15; Pixel 9) e2e-second-device');
    check('alice signs in on a second device', secondDevice.status === 200 && (await prisma.userDevice.count({ where: { userId: alice.userId } })) === 2, secondDevice);
    const rowsBefore = await prisma.cryptoTransaction.count({ where: { userId: alice.userId } });
    const callsBefore = oxs.withdrawCalls.length;
    await prisma.withdrawalRateLimit.deleteMany();
    const newDeviceCrypto = await api('POST', '/crypto/withdraw', { token: secondDevice.token, userAgent: 'TencoinX/2.1 (Android 15; Pixel 9) e2e-second-device', body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5', pin: PIN } });
    const newDeviceSend = await api('POST', '/pay/send', { token: secondDevice.token, userAgent: 'TencoinX/2.1 (Android 15; Pixel 9) e2e-second-device', body: { receiverId: bob.userId, amount: '10', pin: PIN } });
    check('the new device is refused a crypto withdrawal and a send (403), nothing recorded or sent', newDeviceCrypto.status === 403 && newDeviceSend.status === 403 && (await prisma.cryptoTransaction.count({ where: { userId: alice.userId } })) === rowsBefore && oxs.withdrawCalls.length === callsBefore, { newDeviceCrypto, newDeviceSend });
    await prisma.withdrawalRateLimit.deleteMany();
    const firstDevice = await withdraw('5');
    check('the first device can still withdraw', firstDevice.status === 201 || firstDevice.status === 200, firstDevice);
  });

  await section('OpenXSwitch webhook: signature, deposits once, out of order, withdrawals', async () => {
    const event = (overrides = {}, tokenOverrides = {}) => ({
      requestId: '',
      method: 'wallets:deposit.success',
      params: {
        id: 'oxs-dep-1', refId: randomUUID(), idempotencyKey: randomUUID(), txType: 'incoming', status: 'success',
        amount: { value: '25.5', rawValue: '25500000' }, txHash: '0xdeposit1', confirmation: 1, confirmed: true,
        confirmedAt: '2026-06-21T18:24:28.849Z', updatedAt: '2026-06-21T18:24:29.478Z',
        wallet: { id: 'oxs-wallet-alice', token: { symbol: 'USDT', name: 'Tether', blockchain: 'tron', decimals: 6, isNative: false, balance: { value: '1025.5', rawValue: '1025500000' }, ...tokenOverrides } },
        extraFieldFromProvider: { nested: true },
        ...overrides,
      },
    });
    const unsigned = await openxswitchWebhook(event(), { secret: null });
    check('unsigned crypto webhook is rejected (401)', unsigned.status === 401, unsigned);
    const wrong = await openxswitchWebhook(event(), { secret: 'wrong-secret' });
    check('wrongly signed crypto webhook is rejected (401)', wrong.status === 401, wrong);
    const tampered = await openxswitchWebhook(event(), { tamper: (raw) => raw.replace('"25.5"', '"2550"') });
    check('a tampered body is rejected (401)', tampered.status === 401, tampered);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { openxswitchWebhookSecret: null } });
    const noSecret = await openxswitchWebhook(event());
    check('no configured secret fails closed (503)', noSecret.status === 503, noSecret);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { openxswitchWebhookSecret: SECRETS.openxswitchWebhookSecret } });

    const pendingEvent = event({ status: 'pending', confirmedAt: null, updatedAt: '2026-06-21T18:21:08.349Z', txHash: undefined }, { balance: { value: '1000', rawValue: '1000000000' } });
    pendingEvent.method = 'wallets:deposit.pending';
    const first = await openxswitchWebhook(pendingEvent);
    check('a pending deposit without txHash is recorded', first.status === 200, first);
    const success = await openxswitchWebhook(event());
    check('the success event is accepted', success.status === 200, success);
    const replays = await Promise.all([openxswitchWebhook(event()), openxswitchWebhook(event()), openxswitchWebhook(pendingEvent)]);
    check('replays and a late pending answer 200', replays.every((r) => r.status === 200), replays);
    const deposits = await prisma.cryptoTransaction.findMany({ where: { providerTransactionId: 'oxs-dep-1' } });
    check('the deposit is recorded once, as success', deposits.length === 1 && deposits[0].status === 'success' && deposits[0].amount.equals('25.5') && deposits[0].hash === '0xdeposit1', deposits.map((d) => ({ status: d.status, amount: String(d.amount) })));
    const sequentialReplay = await openxswitchWebhook(event());
    const depositReference = deposits[0]?.reference;
    const auditRows = await prisma.userAuditLog.count({ where: { userId: alice.userId, action: 'CRYPTO_DEPOSIT_RECEIVED', meta: { path: ['reference'], equals: depositReference } } });
    const notices = cryptoDepositNotices.filter((n) => n.reference === depositReference).length;
    check('a success replayed 3 times writes one audit row and sends one notification', sequentialReplay.status === 200 && sequentialReplay.body.message === 'Webhook already processed' && auditRows === 1 && notices === 1, { sequentialReplay: sequentialReplay.body, auditRows, notices });
    const asset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    check('the balance is the success event\'s snapshot; the late pending did not restore an older one', asset.balance.equals('1025.5'), String(asset.balance));
    const olderSuccess = event({ id: 'oxs-dep-0', updatedAt: '2026-06-20T10:00:00.000Z', txHash: '0xolder' }, { balance: { value: '900', rawValue: '900000000' } });
    await openxswitchWebhook(olderSuccess);
    const afterOlder = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    check('an older event records its transaction but does not overwrite a newer balance', afterOlder.balance.equals('1025.5') && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-0' } })) === 1, String(afterOlder.balance));
    const badAmount = await openxswitchWebhook(event({ id: 'oxs-dep-bad', amount: { value: 'abc', rawValue: 'x' } }));
    check('an invalid required amount fails loudly (400) so the provider retries', badAmount.status === 400 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-bad' } })) === 0, badAmount);

    // A second customer with a wallet on the same chain. Each deposit must land on the wallet OpenXSwitch names, so one
    // deposit is sent to each wallet: matching on the chain alone would put both on the same customer.
    const bobWallet = await prisma.cryptoWallet.create({ data: { userId: bob.userId, refId: 'ref-bob', walletId: 'oxs-wallet-bob', chain: 'tron', protocol: 'TRC20', address: 'TBobAddress' } });
    const toBob = await openxswitchWebhook(event({ id: 'oxs-dep-bob', txHash: '0xdepositbob', updatedAt: '2026-06-23T09:00:00.000Z', wallet: { id: 'oxs-wallet-bob', token: { symbol: 'USDT', name: 'Tether', blockchain: 'tron', decimals: 6, isNative: false, balance: { value: '40', rawValue: '40000000' } } } }));
    const toAlice = await openxswitchWebhook(event({ id: 'oxs-dep-alice-2', txHash: '0xdepositalice2', updatedAt: '2026-06-23T09:00:01.000Z' }, { balance: { value: '1030.5', rawValue: '1030500000' } }));
    const bobRow = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: 'oxs-dep-bob' } });
    const aliceRow = await prisma.cryptoTransaction.findFirst({ where: { providerTransactionId: 'oxs-dep-alice-2' } });
    const bobAsset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bobWallet.id } });
    const aliceAsset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
    check('a deposit to a second customer\'s wallet on the same chain is credited to that customer only', toBob.status === 200 && toAlice.status === 200
      && bobRow?.userId === bob.userId && bobRow?.cryptoWalletId === bobWallet.id && bobAsset?.balance.equals(40)
      && aliceRow?.userId === alice.userId && aliceRow?.cryptoWalletId === wallet.id && aliceAsset.balance.equals('1030.5'),
    { bobRow: bobRow && { userId: bobRow.userId, wallet: bobRow.cryptoWalletId }, aliceRow: aliceRow && { userId: aliceRow.userId, wallet: aliceRow.cryptoWalletId }, bobBalance: String(bobAsset?.balance), aliceBalance: String(aliceAsset.balance) });

    // An event on bob's wallet whose idempotencyKey names alice's pending withdrawal must not touch alice's row.
    const victim = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW', status: 'pending' }, orderBy: { createdAt: 'asc' } });
    const crossOwner = await openxswitchWebhook({
      requestId: '', method: 'wallets:withdraw.failed',
      params: { ...event().params, id: 'oxs-wd-cross-owner', txType: 'outgoing', status: 'failed', idempotencyKey: victim.id, txHash: '0xcross', amount: { value: String(victim.amount), rawValue: '1' }, updatedAt: '2026-06-23T10:00:00.000Z', wallet: { id: 'oxs-wallet-bob', token: { symbol: 'USDT', name: 'Tether', blockchain: 'tron', decimals: 6, isNative: false, balance: { value: '999', rawValue: '999000000' } } } },
    });
    const victimAfter = await prisma.cryptoTransaction.findUnique({ where: { id: victim.id } });
    const bobAssetAfter = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: bobWallet.id } });
    check('an event naming another customer\'s withdrawal is refused (400) and changes nothing', crossOwner.status === 400 && victimAfter.status === 'pending' && victimAfter.providerTransactionId === victim.providerTransactionId && JSON.stringify(victimAfter.webhookMetaData) === JSON.stringify(victim.webhookMetaData) && String(victimAfter.updatedAt?.toISOString()) === String(victim.updatedAt?.toISOString()) && bobAssetAfter.balance.equals(40) && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-wd-cross-owner' } })) === 0, { crossOwner, status: victimAfter.status, bobBalance: String(bobAssetAfter.balance) });

    // The signature covers the exact bytes received: extra whitespace and reordered keys, as a provider may send them.
    const spaced = event({ id: 'oxs-dep-spaced', txHash: '0xspaced', updatedAt: '2026-06-23T11:00:00.000Z', wallet: { id: 'oxs-wallet-bob', token: { symbol: 'USDT', name: 'Tether', blockchain: 'tron', decimals: 6, isNative: false, balance: { value: '45', rawValue: '45000000' } } } });
    const spacedRaw = `{\n  "params" :  ${JSON.stringify(spaced.params, null, 3)} ,\n\t"method":"${spaced.method}",   "requestId": ""\n}\n`;
    const reserialized = JSON.stringify(JSON.parse(spacedRaw));
    check('the test body really differs from its re-serialized JSON', spacedRaw !== reserialized && spacedRaw.indexOf('"params"') < spacedRaw.indexOf('"method"'));
    const signedParsed = await api('POST', '/webhooks/crypto', { rawBody: spacedRaw, headers: { 'x-webhook-signature': hmacHex(SECRETS.openxswitchWebhookSecret, reserialized) } });
    check('a signature over the re-serialized JSON, not the bytes sent, is refused (401)', signedParsed.status === 401 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-spaced' } })) === 0, signedParsed);
    const signedRaw = await api('POST', '/webhooks/crypto', { rawBody: spacedRaw, headers: { 'x-webhook-signature': hmacHex(SECRETS.openxswitchWebhookSecret, spacedRaw) } });
    check('a signature over the exact bytes (whitespace, reordered keys) is accepted and recorded', signedRaw.status === 200 && (await prisma.cryptoTransaction.count({ where: { providerTransactionId: 'oxs-dep-spaced', userId: bob.userId } })) === 1, signedRaw);

    const ours = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW', status: 'pending' }, orderBy: { createdAt: 'asc' } });
    const withdrawEvent = (status, id) => ({
      requestId: '', method: `wallets:withdraw.${status}`,
      params: { ...event().params, id, txType: 'outgoing', status, idempotencyKey: ours.id, txHash: '0xwithdraw', amount: { value: String(ours.amount), rawValue: '1' }, totalFee: { value: '0.000001224105803529', rawValue: '1224105803529' }, updatedAt: '2026-06-22T10:00:00.000Z' },
    });
    const withdrawn = await openxswitchWebhook(withdrawEvent('success', ours.providerTransactionId ?? 'oxs-wd-1'));
    const settled = await prisma.cryptoTransaction.findUnique({ where: { id: ours.id } });
    check('a withdrawal event settles the row our request created', withdrawn.status === 200 && settled.status === 'success' && (await prisma.cryptoTransaction.count({ where: { type: 'WITHDRAW', hash: '0xwithdraw' } })) === 1, { withdrawn, status: settled.status });
    const another = await prisma.cryptoTransaction.findFirst({ where: { userId: alice.userId, type: 'WITHDRAW', status: 'pending' }, orderBy: { createdAt: 'asc' } });
    const failEvent = withdrawEvent('failed', another.providerTransactionId ?? 'oxs-wd-2');
    failEvent.params.idempotencyKey = another.id;
    const failed = await openxswitchWebhook(failEvent);
    check('a failed withdrawal is recorded as failed', failed.status === 200 && (await prisma.cryptoTransaction.findUnique({ where: { id: another.id } })).status === 'failed', failed);
  });

  await section('Dojah webhook', async () => {
    dojahEntity = { reference_id: 'dojah-ref-1', verification_status: 'Completed', status: true, verification_type: 'BVN', verification_value: '22222222222', data: { user_data: { data: { first_name: 'Alice', last_name: 'Verified', dob: '1990-01-01' } } } };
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
    check('the history row keeps identifiers only, no ID number', !JSON.stringify(histories[0]?.metaData).includes('22222222222'), histories[0]?.metaData);

    const spacedRaw = `{ "extra" : { "x" : 1 },\n  "verification_status":"Completed",\n  "reference_id" : "${alice.userId}" }`;
    const reserialized = JSON.stringify(JSON.parse(spacedRaw));
    const signedParsed = await api('POST', '/webhooks/dojah', { rawBody: spacedRaw, headers: { 'x-dojah-signature': hmacHex(SECRETS.dojahWebhookSecret, reserialized) } });
    check('Dojah: a signature over the re-serialized JSON, not the bytes sent, is refused (401)', spacedRaw !== reserialized && signedParsed.status === 401, signedParsed);
    const signedRaw = await api('POST', '/webhooks/dojah', { rawBody: spacedRaw, headers: { 'x-dojah-signature': hmacHex(SECRETS.dojahWebhookSecret, spacedRaw) } });
    check('Dojah: a signature over the exact bytes (whitespace, reordered keys) is accepted', signedRaw.status === 200 && (await prisma.kycHistory.count({ where: { userId: alice.userId, provider: 'DOJAH' } })) === 1, signedRaw);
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
    const pendingHeld = await prisma.cryptoTransaction.aggregate({ where: { cryptoWalletId: wallet.id, type: 'WITHDRAW', status: 'pending' }, _sum: { amount: true } });
    const sellTooMuch = await api('POST', '/crypto/sell', { token: alice.token, body: { idempotencyKey: randomUUID(), amount: 30, token: 'USDT', network: 'tron', pin: PIN } });
    check('a sell counts pending withdrawals against the balance', pendingHeld._sum.amount?.greaterThan(0) && sellTooMuch.status === 400, { held: String(pendingHeld._sum.amount), sellTooMuch });
    await addPayoutAccount(alice.userId);
    await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: wallet.id }, data: { balance: '500' } });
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
    process.exit(failed.length ? 1 : 0);
  });
