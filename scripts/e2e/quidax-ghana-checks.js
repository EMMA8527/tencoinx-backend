'use strict';
/**
 * Quidax's Ghana ramp (D-026, D-027): buys paid by mobile money, sales paid to mobile money or a bank, the routes that keep
 * both off, and what is never charged twice. The real QuidaxService runs; its HTTP client is replaced by a fake that keeps
 * orders and charges as docs.quidax.io describes them. Nothing here has met Quidax.
 *
 * Nigeria's side of the proof is "YC1 recording": every request, answer and stored row as on ad8616f.
 */
const path = require('node:path');
const util = require('node:util');
const { randomUUID } = require('node:crypto');

const SCRIPT = path.resolve(__dirname, '../quidax-ghana-routes.js');
const execFile = util.promisify(require('node:child_process').execFile);
const STUBS = ['initiateBuy', 'initiateSell', 'confirmBuy', 'resolveBankCode', 'addOffRampBankAccount', 'confirmSell'];
const TIMEOUT = { status: undefined, message: 'timeout of 30000ms exceeded' };
const refusal = (message, status = 400) => ({ status, message: { status: 'bad_request', message, data: null } });
const BASE = '/api/v1/merchants';
const INSTITUTIONS = [['TIGO', '0009'], ['VODAFONE', '0006'], ['MTN', '0004'], ['AIRTEL', '0005'], ['Absa Bank Ghana Ltd', '030100'], ['Access Bank', '280100']].map(([name, code]) => ({ public_id: code, code, name }));

function fakeQuidax() {
  const fake = { calls: [], faults: [], orders: new Map(), nextStep: 'PIN', otpDown: false, names: new Map(), limits: { min_value: '10.0', max_value: '5000.0' }, hold: null };
  const ok = (data) => ({ status: 'ok', message: 'ok', data });
  const answer = async (on, body) => {
    const fault = fake.faults.findIndex((f) => f.on.test(on));
    if (fault >= 0) { const [{ error, before }] = fake.faults.splice(fault, 1); if (before) before(body); throw error; }
    let m;
    if ((m = /^POST .*\/(on|off)_ramp_transactions\/initiate$/.exec(on))) {
      const buy = m[1] === 'on';
      if (fake.orders.has(body.merchant_reference)) throw refusal('Transaction with reference already exists');
      const order = { public_id: randomUUID(), reference: `QDX-${randomUUID()}`, merchant_reference: body.merchant_reference, from_currency: body.from_currency, to_currency: body.to_currency,
        from_amount: body.from_amount, to_amount: buy ? (Number(body.from_amount) / 12).toFixed(6) : '33.64684', status: 'pending', blockchain_fee: '0.25' };
      fake.orders.set(body.merchant_reference, { ...order, mode: buy ? 'buy' : 'sell', error_message: null, mobile_money_deposit: null, fiat_deposit: null });
      return ok(order);
    }
    if (/initiate_mobile_money$/.test(on)) {
      if (fake.hold) await fake.hold;
      const order = fake.orders.get(body.merchant_reference);
      order.mobile_money_deposit = { public_id: randomUUID(), status: 'pending', currency: 'ghs', amount: order.from_amount, fee: '23.0' };
      return ok({ next_step: fake.nextStep, fee: '23.0', amount: order.from_amount, instruction: `Prompt sent to ${body.phone_number}`, currency: 'ghs' });
    }
    if (/verify_mobile_money_otp$/.test(on)) return { status: 'ok', message: 'Mobile money deposit verified', data: 'OTP verified successfully' };
    if (on === `GET ${BASE}/custodial/banks?country=GH`) return ok(INSTITUTIONS);
    if (on.startsWith(`GET ${BASE}/purchase_limits/buy?currency_symbol=ghs`)) return ok({ code: 'ghs', interval: 'daily', ...fake.limits });
    if (on.startsWith(`GET ${BASE}/purchase_quotes/sell?`)) return ok({ fee: '1.0', to_amount: '170.25' });
    if (/\/bank_account$/.test(on)) return ok({ public_id: randomUUID(), metadata: { account_number: body.account_number, bank_code: body.bank_code, account_name: fake.names.get(body.account_number) ?? 'E2E Tester' }, status: 'active' });
    if (/off_ramp_transactions\/[^/]+\/confirm$/.test(on)) return ok({ id: randomUUID(), address: 'TQuidaxSettlementAddr', tag: null, network: 'trc20', currency: 'usdt', status: 'assigned' });
    if ((m = /^GET \/api\/v1\/merchants\/(?:on|off)_ramp_transaction\/(.+)$/.exec(on)) && fake.orders.has(m[1])) return ok(structuredClone(fake.orders.get(m[1])));
    throw refusal('Not found', 404);
  };
  const call = (method, url, body) => { fake.calls.push({ method, url, body }); return answer(`${method} ${url}`, body); };
  fake.get = (url) => call('GET', url);
  fake.post = (url, body) => call('POST', url, body);
  fake.fail = (on, error, before) => fake.faults.push({ on, error, before });
  fake.count = (on) => fake.calls.filter((c) => on.test(`${c.method} ${c.url}`)).length;
  return fake;
}

async function quidaxGhanaChecks(h) {
  const { api, check, prisma, dist, Prisma, capturedLogs, signUpAndIn, resetLimits, withPatched, quidaxWebhook, reconciler, quidaxService, notifyEvents, notificationQueueIdle, PIN } = h;
  const sectionLogStart = capturedLogs.length;
  const money = dist('services/quidax/quidax-mobile-money');
  const currencies = dist('services/quidax/quidax-currencies');
  const readiness = dist('modules/crypto/trading/quidax-route-readiness');
  const charges = dist('modules/crypto/lib/mobile-money-charge');
  const { mapQuidaxBuyRecord, QUIDAX_RAMP_STATUSES, mapQuidaxBuyStatus } = dist('modules/crypto/lib/quidax-buy');
  const { HttpClient } = dist('services/http-client');

  // ---- Pure logic.
  const thrown = (run) => { try { run(); return null; } catch (error) { return error.getStatus?.() ?? error; } };
  const pair = (currency, direction, token, network) => thrown(() => currencies.requireQuidaxPair({ currency, direction, token, network }));
  check('QGH currencies: naira keeps every coin and network; cedis take only the documented ones; any other currency is a 400',
    pair('NGN', 'BUY', 'BTC', 'btc') === null && pair('ngn', 'SELL', 'ANY', 'avax') === null && pair('GHS', 'BUY', 'USDT', 'trc20') === null && pair('GHS', 'SELL', 'USDC', 'ton') === null
    && pair('GHS', 'BUY', 'BTC', 'trc20') === 400 && pair('GHS', 'BUY', 'USDT', 'btc') === 400 && pair('GHS', 'SELL', 'USDT', 'avax') === 400 && pair('KES', 'BUY', 'USDT', 'trc20') === 400 && pair('constructor', 'BUY', 'USDT', 'trc20') === 400
    && currencies.quidaxCurrencyOfCountry(' gh ').payIn.join() === 'MOBILE_MONEY' && currencies.quidaxCurrencyOfCountry('KE') === null);
  const numbers = { '0241234567': '233241234567', '+233 24 123 4567': '233241234567', '233-0241234567': '233241234567', '241234567': null, '024123456': null, '2348031234567': null, '00241234567': null, '': null, '0241234567x': null };
  const numbersWrong = Object.entries(numbers).filter(([typed, want]) => money.mobileMoneyNumber('GH', typed) !== want);
  const operator = (name) => money.findOperator(INSTITUTIONS, name)?.code ?? null;
  check('QGH numbers and operators: one stored form or a refusal; operators and banks are never mistaken for each other',
    numbersWrong.length === 0 && money.localMobileMoneyNumber('GH', '233241234567') === '0241234567' && operator('mtn') === '0004' && operator('Telecel Cash') === '0006' && operator('VOD') === '0006' && operator('AirtelTigo') === '0005' && operator('Absa Bank Ghana') === null
    && INSTITUTIONS.map((i) => money.isMobileMoneyOperator(i.name)).join() === 'true,true,true,true,false,false', numbersWrong);
  const start = (status, message, fields = []) => { const r = money.readChargeFailure({ status, message, fields }); return r.reason && r.kind === 'refused' ? r.reason : r.kind; };
  const starts = [
    [400, 'Name does not match', 'NAME_MISMATCH'], [400, 'name does not match.', 'NAME_MISMATCH'], [400, 'Invalid phone number', 'NUMBER_NOT_ACCEPTED'], [400, 'Mobile money network is not supported', 'OPERATOR_NOT_SUPPORTED'], [400, 'Invalid Kyc Profile', 'IDENTITY_NOT_ACCEPTED'],
    [400, 'Daily on-ramp limit reached', 'LIMIT_REACHED'], [400, 'Mobile money deposit failed', 'said-failed'], [400, 'Mobile money deposit already exists', 'unclear'], [400, 'Something new', 'unclear'], [500, 'Name does not match', 'unclear'], [502, '', 'unclear'], [undefined, 'timeout', 'unclear'],
    [409, 'Invalid phone number', 'unclear'], [429, 'Too many requests', 'UNAVAILABLE'], [403, 'IP address is not allowed', 'UNAVAILABLE'], [404, 'Transaction does not exist', 'UNAVAILABLE'], [404, 'nginx', 'unclear'],
  ];
  const startsWrong = starts.filter(([s, m, want]) => start(s, m) !== want);
  const otp = (status, message, fields = []) => money.readOtpFailure({ status, message, fields }).kind;
  check('QGH answers: only a documented refusal means "not charged"; an unknown one, a 5xx and a timeout stay unknown, for a charge and for a code',
    startsWrong.length === 0 && start(400, 'Quidax request failed', ['phone_number']) === 'NUMBER_NOT_ACCEPTED' && start(400, 'Quidax request failed', ['error']) === 'unclear' && start(400, 'x', ['phone_number', 'error']) === 'unclear'
    && otp(400, 'Failed to verify the OTP for your mobile money deposit. Please try again.') === 'wrong' && otp(400, 'x', ['token']) === 'not-sent' && otp(403, '') === 'not-sent' && otp(400, 'Deposit not found') === 'unclear' && otp(500, '') === 'unclear' && otp(undefined, '') === 'unclear', startsWrong);
  const all = new Set(['ACCOUNT_ENABLED', 'COST_AGREED', 'LICENCE_CONFIRMED']);
  const none = { minAmount: null, maxAmount: null, currency: null };
  const set = { minAmount: new Prisma.Decimal(20), maxAmount: new Prisma.Decimal(5000), currency: 'GHS' };
  const failures = (countryCode, direction, paymentMethod, confirmed, limits) => readiness.quidaxRouteFailures({ countryCode, direction, paymentMethod, confirmed, limits }).join();
  check('QGH readiness: Nigeria needs nothing; Ghana needs all three confirmations and, to buy, limits in cedis; cards and other countries never',
    readiness.quidaxTradesFreely('NG', 'BUY', 'BANK_TRANSFER') && !readiness.quidaxTradesFreely('GH', 'BUY', 'MOBILE_MONEY') && !readiness.quidaxTradesFreely('NG', 'BUY', 'MOBILE_MONEY') && failures('NG', 'BUY', 'BANK_TRANSFER', new Set(), none) === ''
    && failures('GH', 'BUY', 'MOBILE_MONEY', new Set(), none) === 'account-not-confirmed,cost-not-agreed,licence-not-confirmed,route-limits-missing' && failures('GH', 'BUY', 'MOBILE_MONEY', all, { ...set, currency: 'NGN' }) === 'route-limits-missing' && failures('GH', 'BUY', 'MOBILE_MONEY', all, set) === ''
    && failures('GH', 'SELL', 'BANK_TRANSFER', all, none) === '' && failures('GH', 'BUY', 'BANK_TRANSFER', all, set) === 'payment-method-not-supported' && failures('UG', 'SELL', 'MOBILE_MONEY', all, set) === 'country-not-supported'
    && readiness.confirmedKinds([{ confirmation: 'COST_AGREED', passed: true }, { confirmation: 'COST_AGREED', passed: false }]).size === 0);
  const mapped = (status, deposit) => { const r = mapQuidaxBuyRecord({ status, mobileMoneyDeposit: deposit && { status: deposit } }); return `${r.status}/${r.reason ?? ''}`; };
  check('QGH mapping: a paid deposit is never unpaid, failed or expired (Quidax documents "failed" beside a successful one); without one every status means what it did',
    mapped('failed', 'success') === 'PROCESSING/provider-needs-attention' && mapped('account_expired', 'success') === 'PROCESSING/provider-needs-attention' && mapped('pending', 'success') === 'PROCESSING/' && mapped('refunded', 'success') === 'FAILED/' && mapped('completed', 'success') === 'COMPLETED/' && mapped('failed', 'failed') === 'FAILED/'
    && QUIDAX_RAMP_STATUSES.every((s) => util.isDeepStrictEqual(mapQuidaxBuyRecord({ status: s, mobileMoneyDeposit: null }), mapQuidaxBuyStatus(s))));
  const now = new Date();
  const ago = (ms) => new Date(now.getTime() - ms);
  const after = (charge, deposit, unpaid = true, askedAt = now) => { const r = charges.chargeAfterOrder({ state: 'STARTING', attempt: 1, note: null, otpSentAt: null, earlierDepositId: null, updatedAt: ago(1000), ...charge }, { deposit, unpaid }, askedAt); return r ? r.state : null; };
  check('QGH charge rules: an earlier deposit says nothing about this attempt; "failed" is believed only from an order fetched after it; a lost code can be sent again after a minute',
    after({}, { publicId: 'a', status: 'pending' }) === 'AWAITING_APPROVAL' && after({}, { publicId: 'a', status: 'failed' }) === 'REFUSED' && after({ attempt: 2, earlierDepositId: 'a' }, { publicId: 'a', status: 'failed' }) === null && after({ attempt: 2 }, { publicId: null, status: 'failed' }) === null
    && after({}, null) === null && after({ note: 'SAID_FAILED' }, null) === 'REFUSED' && after({ note: 'SAID_FAILED' }, null, true, ago(2000)) === null && after({ note: 'SAID_FAILED', attempt: 2, earlierDepositId: 'a' }, { publicId: 'a', status: 'pending' }) === null
    && after({ state: 'CHECKING_OTP', otpSentAt: ago(59_000) }, { publicId: 'a', status: 'pending' }) === null && after({ state: 'CHECKING_OTP', otpSentAt: ago(60_000) }, { publicId: 'a', status: 'pending' }) === 'NEEDS_OTP' && after({ state: 'CONFIRMING' }, { publicId: 'a', status: 'pending' }) === null
    && after({ state: 'REFUSED' }, { publicId: 'a', status: 'success' }) === 'PAID' && after({ state: 'REFUSED' }, { publicId: 'a', status: 'pending' }) === 'AWAITING_APPROVAL' && after({ state: 'REFUSED' }, { publicId: 'a', status: 'failed' }) === null && after({ state: 'REFUSED' }, null) === null && after({}, { publicId: 'a', status: 'failed' }, false) === null && after({ attempt: 0, state: 'READY' }, { publicId: 'a', status: 'success' }) === null);

  // ---- The routes ship off.
  const script = async (...args) => execFile(process.execPath, [SCRIPT, ...args], { env: process.env }).then((r) => ({ code: 0, out: r.stdout }), (error) => ({ code: error.code, out: `${error.stdout}${error.stderr}` }));
  const routes = () => prisma.tradeRoute.findMany({ where: { countryCode: 'GH' }, orderBy: [{ direction: 'asc' }, { paymentMethod: 'asc' }] });
  const shipped = await routes();
  check('QGH routes: the migration adds Ghana\'s three routes on Quidax, all off, with no limits, and no confirmation',
    shipped.map((r) => [r.direction, r.paymentMethod, r.provider, r.enabled, r.minAmount].join(' ')).sort().join() === 'BUY MOBILE_MONEY QUIDAX false ,SELL BANK_TRANSFER QUIDAX false ,SELL MOBILE_MONEY QUIDAX false ' && (await prisma.tradeRouteConfirmation.count()) === 0, shipped);

  const fake = fakeQuidax();
  const client = quidaxService.client;
  const [realGet, realPost] = [client.get, client.post];
  const stubs = Object.fromEntries(STUBS.map((name) => [name, quidaxService[name]]));
  try {
    for (const name of STUBS) delete quidaxService[name];
    Object.assign(client, { get: fake.get, post: fake.post });
    await prisma.cryptoTradeTransaction.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] } }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending' }, data: { needsReview: true, reviewReason: 'e2e-parked' } });

    const ama = await signUpAndIn('qghama', 'gh_ghs', { verifiedAs: 'E2E Tester' });
    const kofi = await signUpAndIn('qghkofi', 'gh_ghs', { verifiedAs: 'E2E Tester' });
    const PHONE = '0241234567';
    const call = async (method, url, options) => { await resetLimits(); return api(method, url, options); };
    const buyBody = (extra = {}) => ({ idempotencyKey: randomUUID(), amount: 600, token: 'USDT', network: 'tron', pin: PIN, mobileMoney: { phoneNumber: PHONE, operator: 'MTN' }, ...extra });
    const buy = (extra, who = ama) => call('POST', '/crypto/buy', { token: who.token, body: buyBody(extra) });
    const look = (ref, who = ama) => call('GET', `/crypto/buy/${ref}`, { token: who.token });
    const retry = (ref, extra = {}, who = ama) => call('POST', `/crypto/buy/${ref}/mobile-money/retry`, { token: who.token, body: { phoneNumber: PHONE, operator: 'MTN', pin: PIN, ...extra } });
    const code = (ref, value, who = ama) => call('POST', `/crypto/buy/${ref}/mobile-money/otp`, { token: who.token, body: { otp: value } });
    const quote = (action, query = '', who = ama) => call('GET', `/crypto/trade-quote?action=${action}&token=USDT&network=tron&amount=${action === 'buy' ? 600 : 15}${query}`, { token: who.token });
    const row = (ref) => prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { reference: ref }, include: { mobileMoneyCharge: true } });
    const order = async (ref) => fake.orders.get((await row(ref)).sequenceId);
    const stepOf = (answer) => answer.body.data?.payment?.step;
    const asks = () => fake.count(/initiate_mobile_money$/);
    const codes = () => fake.count(/verify_mobile_money_otp$/);
    const webhook = async (ref, event) => { const t = await row(ref); return quidaxWebhook({ event, data: { public_id: t.transactionId, merchant_reference: t.sequenceId, status: 'completed', from_amount: '1' } }); };
    const stale = (ref) => prisma.mobileMoneyCharge.updateMany({ where: { trade: { reference: ref } }, data: { checkedAt: null } });
    const due = (ref, createdAt = new Date(Date.now() - 3_600_000)) => prisma.cryptoTradeTransaction.update({ where: { reference: ref }, data: { createdAt, nextReconcileAt: new Date(Date.now() - 60_000) } });
    /** A buy that reached the step `nextStep` gives; returns its reference. */
    const bought = async (nextStep = 'PIN', extra = {}) => { fake.nextStep = nextStep; const r = await buy(extra); fake.nextStep = 'PIN'; if (r.status !== 201) throw new Error(util.inspect(r.body)); return r.body.data.reference; };

    const NOT_YET = /^(Buying|Selling) crypto is not available in your country yet\.$/;
    const sellBody = (extra = {}) => ({ idempotencyKey: randomUUID(), amount: 15, token: 'USDT', network: 'tron', pin: PIN, ...extra });
    const sell = (extra) => call('POST', '/crypto/sell', { token: ama.token, body: sellBody(extra) });
    const everything = async () => { const r = []; for (const run of [() => buy(), () => quote('buy'), () => sell(), () => quote('sell'), () => quote('sell', '&paymentMethod=BANK_TRANSFER')]) r.push(await run()); return r; };
    const allRefused = (answers) => answers.every((r) => r.status === 400 && NOT_YET.test(r.body.message));
    const off = await everything();
    await prisma.tradeRoute.updateMany({ where: { countryCode: 'GH' }, data: { enabled: true } });
    const logged = capturedLogs.length;
    const forced = await everything();
    const reasons = capturedLogs.slice(logged).filter((l) => /Trade route GH\/.* not ready: trade refused \(account-not-confirmed, cost-not-agreed, licence-not-confirmed/.test(l)).length;
    check('QGH route off: every buy, sale and quote is refused and Quidax is never asked; setting `enabled` by hand changes nothing, and the log says what is missing',
      allRefused(off) && allRefused(forced) && reasons === 5 && fake.calls.length === 0 && (await prisma.cryptoTradeTransaction.count({ where: { userId: ama.userId } })) === 0, { off: off.map((r) => [r.status, r.body.message]), reasons, calls: fake.calls.length });
    await prisma.tradeRoute.updateMany({ where: { countryCode: 'GH' }, data: { enabled: false } });

    // ---- Turning it on takes the script, every confirmation, limits and the sentence.
    const sentence = /\nI confirm that .*\.$/m.exec((await script('enable', 'buy-mobile-money', '--by', 'e2e')).out)?.[0].trim();
    const tooSoon = await script('enable', 'buy-mobile-money', '--by', 'e2e', '--state', sentence);
    for (const kind of ['account', 'cost']) await script('confirm', kind, '--evidence', 'e2e letter', '--by', 'e2e');
    const oneMissing = await script('enable', 'sell-bank', '--by', 'e2e', '--state', sentence);
    const noProof = await script('confirm', 'licence', '--by', 'e2e');
    await script('confirm', 'licence', '--evidence', 'e2e letter', '--by', 'e2e');
    const noLimits = await script('enable', 'buy-mobile-money', '--by', 'e2e', '--state', sentence);
    await script('limits', '--min', '20', '--max', '1000', '--by', 'e2e');
    const unsaid = await script('enable', 'buy-mobile-money', '--by', 'e2e', '--state', 'yes');
    const stillOff = (await routes()).every((r) => !r.enabled);
    const turnedOn = [];
    for (const name of ['buy-mobile-money', 'sell-mobile-money', 'sell-bank']) turnedOn.push((await script('enable', name, '--by', 'e2e', '--state', sentence)).code);
    check('QGH script: a route goes on only with all three confirmations, buy limits and the sentence stating them; each refusal says why and changes nothing',
      tooSoon.code === 1 && /ACCOUNT_ENABLED[\s\S]*COST_AGREED[\s\S]*LICENCE_CONFIRMED/.test(tooSoon.out) && oneMissing.code === 1 && /LICENCE_CONFIRMED/.test(oneMissing.out) && !/COST_AGREED/.test(oneMissing.out) && noProof.code === 2 && noLimits.code === 1 && /limits/.test(noLimits.out) && unsaid.code === 1 && stillOff && turnedOn.join() === '0,0,0' && (await routes()).every((r) => r.enabled),
      { tooSoon, oneMissing, noProof, noLimits, unsaid, turnedOn });

    // ---- A buy approved on the phone.
    const key = randomUUID();
    const quoted = await quote('buy');
    const first = await buy({ idempotencyKey: key });
    const ref = first.body.data?.reference;
    const initiated = fake.calls.filter((c) => /on_ramp_transactions\/initiate$/.test(c.url));
    const asked = fake.calls.find((c) => /initiate_mobile_money$/.test(c.url));
    const saved = await row(ref);
    check('QGH buy: the quote\'s order is the one charged, once, with the documented body; the app is told to approve on the phone; no bank account is asked for',
      quoted.status === 200 && first.status === 201 && initiated.length === 1 && initiated[0].body.from_currency === 'ghs' && initiated[0].body.from_amount === '600' && initiated[0].body.customer.first_name === 'E2E' && initiated[0].body.wallet_address.network === 'trc20'
      && JSON.stringify(asked.body) === JSON.stringify({ merchant_reference: initiated[0].body.merchant_reference, phone_number: '233241234567', network_provider: 'MTN' }) && asks() === 1 && fake.count(/on_ramp_transactions\/[^/]+\/confirm$/) === 0
      && first.body.data.status === 'PENDING' && first.body.data.bankInfo === null && util.isDeepStrictEqual(first.body.data.payment, { method: 'MOBILE_MONEY', step: 'AWAITING_APPROVAL', reason: null, message: 'Approve the payment on your phone by entering your mobile money PIN.', operator: 'MTN', phoneLastFour: '4567', fee: '23', attempt: 1, canRetry: false, retryUntil: null, canSubmitOtp: true })
      && saved.paymentMethod === 'MOBILE_MONEY' && saved.fiatCurrency === 'GHS' && saved.mobileMoneyCharge.phoneLastFour === '4567', { quoted: quoted.body, first: first.body, asked });

    const again = await buy({ idempotencyKey: key });
    const pressed = await retry(ref);
    check('QGH double tap: the same buy again, and "ask again" while a prompt is open, answer with where it stands and charge nothing', again.status === 201 && again.body.data.reference === ref && stepOf(again) === 'AWAITING_APPROVAL' && pressed.status === 200 && stepOf(pressed) === 'AWAITING_APPROVAL' && asks() === 1, { again: again.body, pressed: pressed.body, asks: asks() });

    const strangers = [await look(ref, kofi), await code(ref, '123456', kofi), await retry(ref, {}, kofi)];
    const signedOut = await call('GET', `/crypto/buy/${ref}`, {});
    const noPin = await retry(ref, { pin: '0000' });
    check('QGH owner: another customer gets a 404 from the status, code and ask-again routes, no session a 401, a wrong PIN never asks', strangers.every((r) => r.status === 404) && signedOut.status === 401 && noPin.status >= 400 && noPin.status < 500 && asks() === 1 && codes() === 0, { strangers: strangers.map((r) => r.status), signedOut: signedOut.status, noPin: noPin.status });

    Object.assign((await order(ref)).mobile_money_deposit, { status: 'success' });
    Object.assign(await order(ref), { status: 'failed', error_message: 'preserved as supplied' });
    const odd = await webhook(ref, 'buy_transaction.processing');
    const oddRow = await row(ref);
    const oddView = await look(ref);
    Object.assign(await order(ref), { status: 'completed', error_message: null, crypto_payout: { status: 'completed', transaction_hash: '0xpaid', amount: '50' } });
    const done = await webhook(ref, 'buy_transaction.successful');
    const doneRow = await row(ref);
    await notificationQueueIdle();
    const kinds = notifyEvents.filter((e) => e.tradeId === saved.id).map((e) => e.kind);
    check('QGH webhook: the documented "failed" order with a paid deposit is paid and flagged, never failed; then it completes, from the fetched order alone',
      odd.status === 200 && oddRow.status === 'PROCESSING' && oddRow.reviewReason === 'provider-needs-attention' && oddRow.mobileMoneyCharge.state === 'PAID' && stepOf(oddView) === 'PAID' && done.status === 200 && doneRow.status === 'COMPLETED' && doneRow.completedAt && Number(doneRow.fee) === 23 && Number(doneRow.fiatAmount) === 600
      && stepOf(await look(ref)) === 'COMPLETED' && kinds.join() === 'crypto.buy.initiated,crypto.buy.processing,crypto.buy.completed', { odd: odd.body, row: [oddRow.status, oddRow.reviewReason], done: [doneRow.status, doneRow.fee], kinds });

    // ---- Two taps at the same moment.
    let release;
    fake.hold = new Promise((resolve) => { release = resolve; });
    const twinKey = randomUUID();
    const before = asks();
    const body = buyBody({ idempotencyKey: twinKey, amount: 601 });
    await resetLimits();
    const twins = [api('POST', '/crypto/buy', { token: ama.token, body }), api('POST', '/crypto/buy', { token: ama.token, body })];
    const early = await Promise.race(twins);
    release();
    fake.hold = null;
    const both = await Promise.all(twins);
    const twinRows = await prisma.cryptoTradeTransaction.count({ where: { userId: ama.userId, fiatAmount: 601 } });
    check('QGH race: two taps at once make one trade and one charge; the tap that lost is told we are checking', both.every((r) => r.status === 201) && both[0].body.data.reference === both[1].body.data.reference && stepOf(early) === 'CHECKING' && asks() === before + 1 && twinRows === 1, { both: both.map((r) => [r.status, stepOf(r), r.body.message]), asks: asks() - before, twinRows });

    // ---- The server dies after the buy is saved and before it is asked for.
    const beforeCrash = asks();
    const crashKey = randomUUID();
    const crashed = await withPatched(h.mobileMoneyBuys, 'ask', async () => undefined, () => buy({ idempotencyKey: crashKey, amount: 620 }));
    const crashRef = crashed.body.data.reference;
    await prisma.cryptoTradeTransaction.update({ where: { reference: crashRef }, data: { createdAt: new Date(Date.now() - 16_000) } });
    const replayed = await buy({ idempotencyKey: crashKey, amount: 620 });
    const neverAsked = asks() - beforeCrash;
    const recovered = await retry(crashRef);
    check('QGH crash before asking: the buy is kept as not started, a replay does not charge, and asking again does, once', stepOf(crashed) === 'CHECKING' && stepOf(replayed) === 'NOT_STARTED' && replayed.body.data.payment.canRetry && neverAsked === 0 && stepOf(recovered) === 'AWAITING_APPROVAL' && asks() === beforeCrash + 1, { crashed: crashed.body, replayed: replayed.body, recovered: recovered.body });

    // ---- Two servers holding the same stale row: only the conditional UPDATE separates them.
    const staleRow = await withPatched(h.mobileMoneyBuys, 'ask', async () => undefined, () => buy({ amount: 621 }));
    const { mobileMoneyCharge: staleCharge, ...staleTrade } = await row(staleRow.body.data.reference);
    const asksStale = asks();
    fake.nextStep = 'OTP';
    await Promise.all([0, 1, 2].map(() => h.mobileMoneyBuys.ask({ trade: staleTrade, charge: staleCharge }, { phoneNumber: '233241234567', operator: 'MTN' })));
    fake.nextStep = 'PIN';
    const staleAsks = asks() - asksStale;
    const codeSnapshot = await h.mobileMoneyBuys.load(ama.userId, staleTrade.id);
    const codesStale = codes();
    await withPatched(h.mobileMoneyBuys, 'load', async () => codeSnapshot, () => Promise.all([0, 1, 2].map(() => h.mobileMoneyBuys.submitOtp(ama.userId, staleTrade.id, '777111'))));
    check('QGH claims: three requests acting on the same stale row charge once and send the code once', staleCharge.state === 'READY' && staleAsks === 1 && codeSnapshot.charge.state === 'NEEDS_OTP' && codes() === codesStale + 1, { staleAsks, state: codeSnapshot.charge.state, codes: codes() - codesStale });

    // ---- A code.
    const SECRET_CODE = '48213';
    const otpRef = await bought('OTP', { amount: 602 });
    const needs = await look(otpRef);
    const codesSoFar = codes();
    // The real HTTP client's own log line, for a refusal that quotes the code.
    const quoting = new HttpClient({ baseURL: 'http://127.0.0.1' });
    quoting.client.defaults.adapter = async (config) => { throw Object.assign(new Error('400'), { config, response: { status: 400, data: { message: `Failed to verify the OTP: ${SECRET_CODE}` } } }); };
    const viaReal = client.post;
    client.post = async (url, sent, config) => { if (/verify_mobile/.test(url) && sent.otp === SECRET_CODE) { fake.calls.push({ method: 'POST', url, body: sent }); return quoting.post(url, sent, config); } return viaReal(url, sent, config); };
    const wrong = await code(otpRef, SECRET_CODE);
    client.post = viaReal;
    const malformed = [await code(otpRef, ''), await code(otpRef, '12 34'), await code(otpRef, { a: 1 })];
    const right = await code(otpRef, '777111');
    const twice = await code(otpRef, '777111');
    const sentCodes = fake.calls.filter((c) => /verify_mobile/.test(c.url)).slice(codesSoFar);
    const pendingYet = (await row(otpRef)).status;
    Object.assign((await order(otpRef)).mobile_money_deposit, { status: 'success' });
    Object.assign(await order(otpRef), { status: 'processing' });
    await stale(otpRef);
    const paidNow = await look(otpRef);
    check('QGH code: a wrong one can be entered again, the right one is sent once however often it is tapped, and only the order says it is paid',
      stepOf(needs) === 'NEEDS_OTP' && needs.body.data.payment.canSubmitOtp && wrong.status === 200 && stepOf(wrong) === 'NEEDS_OTP' && wrong.body.data.payment.reason === 'WRONG_OTP' && malformed.every((r) => r.status === 422) && right.status === 200 && stepOf(right) === 'CHECKING' && stepOf(twice) === 'CHECKING' && sentCodes.length === 2
      && sentCodes[1].url === `${BASE}/custodial/on_ramp_transactions/verify_mobile_money_otp` && sentCodes[1].body.token === '777111' && sentCodes[1].body.otp === '777111' && pendingYet === 'PENDING' && stepOf(paidNow) === 'PAID', { needs: needs.body, wrong: wrong.body, malformed: malformed.map((r) => r.status), right: right.body, sent: sentCodes.length, paid: paidNow.body });

    const guessRef = await bought('OTP', { amount: 603 });
    for (let i = 0; i < 5; i += 1) { fake.fail(/verify_mobile/, refusal('Failed to verify the OTP for your mobile money deposit. Please try again.')); await code(guessRef, `90000${i}`); }
    const sentBefore = codes();
    const sixth = await code(guessRef, '900009');
    const lostRef = await bought('OTP', { amount: 604 });
    fake.fail(/verify_mobile/, TIMEOUT);
    const lost = await code(lostRef, '900100');
    const lostAgain = await code(lostRef, '900100');
    const lostCodes = codes() - sentBefore;
    await prisma.mobileMoneyCharge.updateMany({ where: { trade: { reference: lostRef } }, data: { otpSentAt: new Date(Date.now() - 61_000), checkedAt: null } });
    const reopened = await look(lostRef);
    check('QGH code limits: the sixth guess is refused without asking; a code whose answer was lost is "checking", is not sent again by a second tap, and can be entered again once the order shows the payment still open',
      sixth.status === 409 && stepOf(lost) === 'CHECKING' && stepOf(lostAgain) === 'CHECKING' && lostCodes === 1 && stepOf(reopened) === 'NEEDS_OTP' && reopened.body.data.payment.reason === 'OTP_NOT_SENT', { sixth: sixth.body, lost: lost.body, lostCodes, reopened: reopened.body });

    // ---- A lost answer, then found paid.
    const asksBefore = asks();
    fake.fail(/initiate_mobile_money$/, TIMEOUT);
    const unclear = await buy({ amount: 605 });
    const unclearRef = unclear.body.data.reference;
    const pushed = [await retry(unclearRef), await retry(unclearRef)];
    fake.fail(/on_ramp_transaction\//, TIMEOUT);
    const blind = await retry(unclearRef);
    await due(unclearRef);
    await reconciler.runOnce();
    const stillOpen = await row(unclearRef);
    Object.assign(await order(unclearRef), { status: 'completed', mobile_money_deposit: { public_id: randomUUID(), status: 'success', currency: 'ghs', amount: '605', fee: '2' } });
    await due(unclearRef);
    const found = await reconciler.runOnce();
    const foundRow = await row(unclearRef);
    check('QGH lost answer: a timeout is "checking", never failed and never asked again, not even past the window; the requery then finds it paid and completes it',
      unclear.status === 201 && stepOf(unclear) === 'CHECKING' && pushed.every((r) => r.status === 200 && stepOf(r) === 'CHECKING') && blind.status === 503 && asks() === asksBefore + 1 && stillOpen.status === 'PENDING' && stillOpen.mobileMoneyCharge.state === 'STARTING' && found.buy.completed === 1 && foundRow.status === 'COMPLETED', { unclear: unclear.body, blind: blind.body, asks: asks() - asksBefore, stillOpen: [stillOpen.status, stillOpen.mobileMoneyCharge.state], found });

    fake.fail(/initiate_mobile_money$/, refusal('upstream', 502), (sent) => { fake.orders.get(sent.merchant_reference).mobile_money_deposit = { public_id: randomUUID(), status: 'pending', amount: '606' }; });
    const hiddenRef = await bought('PIN', { amount: 606 });
    const seen = await look(hiddenRef);
    check('QGH lost answer: when the order shows the payment open, the app is told to approve it and may also send a code', stepOf(seen) === 'AWAITING_APPROVAL' && seen.body.data.payment.canSubmitOtp, seen.body);

    // The customer is near ten prompts in this hour by now; that bound has its own check below.
    await prisma.mobileMoneyCharge.updateMany({ where: { trade: { userId: ama.userId } }, data: { startedAt: new Date(Date.now() - 7_200_000) } });
    // ---- The name, and asking again.
    fake.fail(/initiate_mobile_money$/, refusal('Name does not match'));
    const mismatchLog = capturedLogs.length;
    const mismatch = await buy({ amount: 607, mobileMoney: { phoneNumber: '0209876543', operator: 'VODAFONE' } });
    const mismatchRef = mismatch.body.data.reference;
    const asksThen = asks();
    await resetLimits();
    const other = { phoneNumber: PHONE, operator: 'MTN', pin: PIN };
    const racers = await Promise.all([0, 1, 2].map(() => api('POST', `/crypto/buy/${mismatchRef}/mobile-money/retry`, { token: ama.token, body: other })));
    const retried = await row(mismatchRef);
    check('QGH name rule: Quidax\'s refusal is shown as the customer\'s to fix, nothing charged; three taps on "ask again" with another number ask once, for the same order',
      mismatch.status === 201 && stepOf(mismatch) === 'REFUSED' && mismatch.body.data.payment.reason === 'NAME_MISMATCH' && mismatch.body.data.payment.canRetry && /your own name/.test(mismatch.body.data.payment.message) && racers.every((r) => r.status === 200) && asks() === asksThen + 1 && retried.mobileMoneyCharge.attempt === 2 && retried.mobileMoneyCharge.phoneLastFour === '4567' && retried.mobileMoneyCharge.state === 'AWAITING_APPROVAL'
      && capturedLogs.slice(mismatchLog).some((l) => /refused \(NAME_MISMATCH\)/.test(l)), { mismatch: mismatch.body, racers: racers.map((r) => [r.status, stepOf(r)]), asks: asks() - asksThen });

    // The operator declined the second attempt; a third is possible. The second's failed deposit then says nothing about the third.
    Object.assign((await order(mismatchRef)).mobile_money_deposit, { status: 'failed' });
    const failedDeposit = structuredClone((await order(mismatchRef)).mobile_money_deposit);
    fake.fail(/initiate_mobile_money$/, TIMEOUT);
    const third = await retry(mismatchRef);
    (await order(mismatchRef)).mobile_money_deposit = failedDeposit;
    await stale(mismatchRef);
    const thirdSeen = await look(mismatchRef);
    const askedSoFar = asks();
    const fourth = await retry(mismatchRef);
    check('QGH ask again: a declined payment can be asked for again; its old failure is never read as the new attempt\'s, so a lost answer is not asked twice', stepOf(third) === 'CHECKING' && third.body.data.payment.attempt === 3 && stepOf(thirdSeen) === 'CHECKING' && stepOf(fourth) === 'CHECKING' && asks() === askedSoFar, { third: third.body, thirdSeen: thirdSeen.body, fourth: fourth.body });

    fake.fail(/initiate_mobile_money$/, refusal('Mobile money deposit failed'));
    const declined = await buy({ amount: 608 }, kofi);
    fake.fail(/initiate_mobile_money$/, refusal('Mobile money deposit failed'), (sent) => { fake.orders.get(sent.merchant_reference).mobile_money_deposit = { public_id: randomUUID(), status: 'pending', amount: '609' }; });
    const notReally = await buy({ amount: 609 }, kofi);
    check('QGH "deposit failed": believed when the order shows no open payment, not when it shows one', stepOf(declined) === 'REFUSED' && declined.body.data.payment.canRetry && stepOf(notReally) === 'AWAITING_APPROVAL', { declined: declined.body, notReally: notReally.body });

    fake.fail(/initiate_mobile_money$/, refusal('Too many requests', 429), (sent) => { fake.orders.get(sent.merchant_reference).mobile_money_deposit = { public_id: randomUUID(), status: 'pending', amount: '613' }; });
    const refusedButOpen = await buy({ amount: 613 }, kofi);
    const asksOpen = asks();
    const pushedOpen = await retry(refusedButOpen.body.data.reference, {}, kofi);
    check('QGH refused, yet open on the order: asking again finds the open payment and never charges a second time', stepOf(refusedButOpen) === 'REFUSED' && stepOf(pushedOpen) === 'AWAITING_APPROVAL' && asks() === asksOpen, { first: refusedButOpen.body, second: pushedOpen.body, asks: asks() - asksOpen });

    // ---- Expiry.
    const oldRef = declined.body.data.reference;
    await prisma.cryptoTradeTransaction.update({ where: { reference: oldRef }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    const askedAtExpiry = asks();
    const late = await retry(oldRef, {}, kofi);
    const lateRow = await row(oldRef);
    const openRef = notReally.body.data.reference;
    await due(openRef);
    await due(hiddenRef);
    Object.assign(await order(hiddenRef), { status: 'abandoned' });
    const expiry = await reconciler.runOnce();
    const [openRow, goneRow] = [await row(openRef), await row(hiddenRef)];
    Object.assign(await order(hiddenRef), { status: 'processing', mobile_money_deposit: { public_id: 'late', status: 'success', amount: '606' } });
    await webhook(hiddenRef, 'buy_transaction.processing');
    const latePaid = await row(hiddenRef);
    check('QGH expiry: an uncharged buy closes 10 minutes after it was placed and is not asked for; one with an open prompt waits for Quidax\'s word; money that arrives after all goes to a person',
      late.status === 200 && stepOf(late) === 'EXPIRED' && lateRow.status === 'CANCELLED' && lateRow.mobileMoneyCharge.state === 'CLOSED' && asks() === askedAtExpiry && openRow.status === 'PENDING' && goneRow.status === 'CANCELLED' && expiry.buy.cancelled === 1 && latePaid.status === 'CANCELLED' && latePaid.needsReview && latePaid.reviewReason === 'buy-paid-after-closed', { late: late.body, lateRow: [lateRow.status, lateRow.mobileMoneyCharge.state], open: openRow.status, gone: goneRow.status, expiry, latePaid: [latePaid.status, latePaid.reviewReason] });

    // ---- Refused before anything is placed.
    const placedBefore = fake.count(/on_ramp_transactions\/initiate$/);
    const limitsOf = [await buy({ amount: 19 }, kofi), await buy({ amount: 1001 }, kofi)];
    fake.limits = { min_value: '10.0', max_value: '500.0' };
    const quidaxLimit = await buy({}, kofi);
    fake.limits = { min_value: '10.0', max_value: '5000.0' };
    const badPayers = [await buy({ mobileMoney: undefined }, kofi), await buy({ mobileMoney: { phoneNumber: '08031234567', operator: 'MTN' } }, kofi), await buy({ mobileMoney: { phoneNumber: PHONE, operator: 'ORANGE' } }, kofi), await buy({ mobileMoney: { phoneNumber: PHONE, operator: 'MTN', otp: '1' } }, kofi)];
    const ada = await signUpAndIn('qghada', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const nigerian = await buy({ amount: 5000 }, ada);
    await prisma.mobileMoneyCharge.updateMany({ where: { trade: { reference: openRef } }, data: { attempt: 5 } });
    await prisma.mobileMoneyCharge.updateMany({ where: { trade: { reference: oldRef } }, data: { attempt: 5, startedAt: new Date() } });
    const tooMany = await buy({ amount: 610 }, kofi);
    check('QGH buy refusals: outside the route\'s limits or Quidax\'s own, with no number, a foreign number, an unknown operator or field, from Nigeria, or past ten prompts an hour: refused before any order exists',
      limitsOf.every((r) => r.status === 400 && r.body.message === 'Amount must be between 20 GHS and 1000 GHS.') && quidaxLimit.status === 400 && quidaxLimit.body.message === 'Amount must be between 10.00 GHS and 500.00 GHS.' && badPayers.map((r) => r.status).join() === '400,400,422,422' && nigerian.status === 400 && tooMany.status === 429 && fake.count(/on_ramp_transactions\/initiate$/) === placedBefore,
      { limitsOf: limitsOf.map((r) => r.body.message), quidaxLimit: quidaxLimit.body, badPayers: badPayers.map((r) => [r.status, r.body.message]), nigerian: nigerian.body, tooMany: tooMany.body, placed: fake.count(/on_ramp_transactions\/initiate$/) - placedBefore });

    // ---- Sales.
    const method = await prisma.paymentMethod.findFirstOrThrow();
    const account = (data) => prisma.payoutAccount.create({ data: { userId: ama.userId, paymentMethodId: method.id, accountName: 'E2E Tester', currencyCode: 'GHS', countryCode: 'GH', isVerified: true, ...data } });
    const momo = await account({ methodType: 'MOBILE_MONEY', accountNumber: '233241234567', bankName: 'MTN', bankCode: 'MTN', phonePrefix: '+233', isDefault: true });
    const bank = await account({ methodType: 'BANK_TRANSFER', accountNumber: '1400001234567', bankName: 'Absa Bank Ghana Limited', bankCode: '0004' });
    const stranger = await account({ methodType: 'MOBILE_MONEY', accountNumber: '233209999999', bankName: 'VODAFONE', bankCode: 'VOD', phonePrefix: '+233' });
    fake.names.set('0209999999', 'Someone Else');
    const wallet = await prisma.cryptoWallet.findUniqueOrThrow({ where: { userId_chain: { userId: ama.userId, chain: 'tron' } } });
    await prisma.cryptoWalletAsset.create({ data: { userId: ama.userId, cryptoWalletId: wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '1000', balanceAsOf: new Date() } });
    const attaches = () => fake.calls.filter((c) => /\/bank_account$/.test(c.url)).map((c) => c.body);
    const toMomo = await sell();
    const toBank = await sell({ payoutAccountId: bank.id });
    const [momoRow, bankRow] = [await row(toMomo.body.data.reference), await row(toBank.body.data.reference)];
    const sellQuote = await quote('sell');
    check('QGH sell: the default account\'s kind picks the route; mobile money is attached by operator and local number, a bank by its name in Ghana\'s list, never by another provider\'s code; both are in cedis',
      toMomo.status === 201 && toBank.status === 201 && JSON.stringify(attaches()) === JSON.stringify([{ currency_code: 'ghs', bank_code: '0004', account_number: '0241234567' }, { currency_code: 'ghs', bank_code: '030100', account_number: '1400001234567' }]) && momoRow.paymentMethod === 'MOBILE_MONEY' && bankRow.paymentMethod === 'BANK_TRANSFER' && momoRow.fiatCurrency === 'GHS' && String(momoRow.fiatAmount) === '33.64684' && momoRow.bankInfo.metadata.account_number === '******4567' && momoRow.payoutAccountId === momo.id
      && sellQuote.status === 200 && sellQuote.body.data.fiatCurrency === 'GHS', { toMomo: toMomo.body, toBank: toBank.body, attaches: attaches(), quote: sellQuote.body });

    const held = await prisma.cryptoTransaction.count({ where: { userId: ama.userId } });
    const notHers = await sell({ payoutAccountId: stranger.id });
    // Its stored code is MTN's in Quidax's list: paying by code would send a bank account's money to an operator.
    const unlisted = await account({ methodType: 'BANK_TRANSFER', accountNumber: '1400009999999', bankName: 'Bank Not Listed', bankCode: '0004' });
    const attachedBefore = attaches().length;
    const notListed = await sell({ payoutAccountId: unlisted.id });
    const listedOnly = notListed.status === 400 && attaches().length === attachedBefore;
    fake.fail(/\/bank_account$/, refusal('Name does not match'));
    const refused = await sell();
    await prisma.tradeRoute.updateMany({ where: { countryCode: 'GH', paymentMethod: 'BANK_TRANSFER' }, data: { enabled: false } });
    const bankOff = await sell({ payoutAccountId: bank.id });
    const borrowed = await call('POST', '/crypto/sell', { token: kofi.token, body: sellBody({ payoutAccountId: momo.id }) });
    check('QGH sell refusals: a number Quidax resolves to somebody else (our stored name proves nothing), Quidax\'s own name refusal, a bank missing from its list, the bank route alone off, another customer\'s account: nothing is sent',
      listedOnly && notHers.status === 400 && /mobile money account does not match your verified name/.test(notHers.body.message) && refused.status === 400 && /mobile money account does not match/.test(refused.body.message) && bankOff.status === 400 && NOT_YET.test(bankOff.body.message) && borrowed.status >= 400 && borrowed.status < 500 && (await prisma.cryptoTransaction.count({ where: { userId: ama.userId } })) === held, { notListed: notListed.body, notHers: notHers.body, refused: refused.body, bankOff: bankOff.body, borrowed: borrowed.body });

    const saleRef = momoRow.reference;
    Object.assign(await order(saleRef), { status: 'needs_attention', crypto_deposit: { status: 'success', amount: '15' }, fiat_payout: { status: 'failed', amount: '33.64', currency: 'ghs' } });
    await webhook(saleRef, 'sell_transaction.failed');
    const failedPayout = await row(saleRef);
    Object.assign(await order(saleRef), { status: 'refunded' });
    await webhook(saleRef, 'sell_transaction.processing');
    const refunded = await row(saleRef);
    Object.assign(await order(bankRow.reference), { status: 'completed', fiat_payout: { status: 'success', amount: '33.64', currency: 'ghs' } });
    await webhook(bankRow.reference, 'sell_transaction.successful');
    const paidOut = await row(bankRow.reference);
    await notificationQueueIdle();
    const told = async (id) => (await prisma.notification.findMany({ where: { userId: ama.userId } })).filter((n) => JSON.stringify(n).includes(id)).map((n) => JSON.stringify(n)).join(' ');
    const momoTold = await told(saleRef);
    check('QGH sell outcomes: a failed payout goes to a person, then the refund closes the sale as for naira, with nothing credited in cedis; a bank payout completes; messages name the right kind of account',
      failedPayout.saleState === 'NEEDS_ATTENTION' && failedPayout.needsReview && refunded.saleState === 'REFUNDED' && refunded.status === 'FAILED' && paidOut.saleState === 'PAID_OUT' && (await prisma.fiatBalanceHistory.count({ where: { userId: ama.userId } })) === 0 && /your mobile money account/.test(momoTold) && !/your bank account/.test(momoTold) && /paid to your bank account/.test(await told(bankRow.reference)), { failedPayout: [failedPayout.saleState, failedPayout.reviewReason], refunded: refunded.saleState, paidOut: paidOut.saleState, momoTold });

    // ---- Closing Ghana again.
    const lastRef = (await (async () => { fake.fail(/initiate_mobile_money$/, refusal('Invalid phone number')); await prisma.mobileMoneyCharge.updateMany({ data: { startedAt: new Date(Date.now() - 7_200_000) } }); return buy({ amount: 611 }); })()).body.data.reference;
    await script('withdraw', 'licence', '--evidence', 'e2e', '--by', 'e2e');
    const asksAtClose = asks();
    const closed = [await buy({ amount: 612 }), await retry(lastRef)];
    const visible = await look(lastRef);
    check('QGH closing: withdrawing a confirmation stops new buys and asking again at once, with the route still on; the open buy stays visible', allRefused(closed) && asks() === asksAtClose && visible.status === 200 && stepOf(visible) === 'REFUSED' && (await routes()).some((r) => r.enabled), { closed: closed.map((r) => [r.status, r.body.message]), visible: visible.body });

    // ---- What is kept.
    // Only this section sends these codes, and its own lines are enough: a shorter number inside another one is not a code
    const logs = capturedLogs.slice(sectionLogStart);
    const stored = JSON.stringify([await prisma.mobileMoneyCharge.findMany(), await prisma.cryptoTradeTransaction.findMany({ where: { userId: { in: [ama.userId, kofi.userId] } } }), await prisma.notification.findMany({ where: { userId: { in: [ama.userId, kofi.userId] } } }), await prisma.userAuditLog.findMany({ where: { userId: { in: [ama.userId, kofi.userId] } } })]);
    const needles = [SECRET_CODE, '777111', '900100', ...[0, 1, 2, 3, 4, 9].map((i) => `90000${i}`)].map((n) => new RegExp(`(?<!\\d)${n}(?!\\d)`)).concat([/241234567/, /209876543/]);
    const leaks = needles.flatMap((n) => [...logs.filter((l) => n.test(l)), ...(n.test(stored) ? [`stored row: ${stored.slice(Math.max(0, stored.search(n) - 60), stored.search(n) + 20)}`] : [])].map((l) => `${n}: ${l.slice(0, 200)}`));
    check('QGH privacy: no one-time code and no full phone number in any log line or stored row', logs.length > 0 && leaks.length === 0, leaks);
    const shapes = await Promise.all([{ attempt: 6 }, { phoneLastFour: '233241234567' }, { state: 'READY' }, { otpAttempts: 6 }].map((data) => prisma.mobileMoneyCharge.updateMany({ where: { trade: { reference: ref } }, data }).then(() => 'stored', (e) => (/shape_check/.test(String(e)) ? 'refused' : String(e)))));
    check('QGH database: a sixth attempt, a full phone number, an asked charge back to READY and a sixth code are refused', shapes.every((s) => s === 'refused'), shapes);
  } finally {
    Object.assign(client, { get: realGet, post: realPost });
    Object.assign(quidaxService, stubs);
    await prisma.tradeRoute.updateMany({ where: { countryCode: 'GH' }, data: { enabled: false, minAmount: null, maxAmount: null, currency: null } });
    await prisma.tradeRouteConfirmation.deleteMany();
  }
}

module.exports = { quidaxGhanaChecks };
