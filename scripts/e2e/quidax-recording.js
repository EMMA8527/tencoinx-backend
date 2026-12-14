'use strict';
/**
 * A recording of everything TENCOINX asks Quidax and answers the customer, for one fixed script of trades (YC1).
 *
 * The real QuidaxService runs; only its HTTP client is replaced, so each entry is the request as it would leave: method,
 * path, body, header names and timeout, in order. Each step also keeps the API's answers, the notifications sent and, at
 * the end, the stored trade and quote rows. Values random per run (ids, references, addresses, times) are numbered by
 * first appearance, so two recordings are equal exactly when the same things were asked and answered in the same order.
 *
 * fixtures/quidax-recording.ad8616f.json was recorded on commit ad8616f, before trading moved behind TradeProvider. To
 * record another build: E2E_RECORD_QUIDAX=<file> E2E_ONLY='^YC1 recording' node scripts/e2e/api.e2e.js (from that build).
 */
const { randomUUID } = require('node:crypto');

const TIMEOUT = { status: undefined, message: 'timeout of 30000ms exceeded' };
const refusal = (message) => ({ status: 400, message: { status: 'bad_request', message, data: null } });
const SERVICE_STUBS = ['initiateBuy', 'initiateSell', 'confirmBuy', 'resolveBankCode', 'addOffRampBankAccount', 'confirmSell'];

/** Random values, numbered per kind by first appearance. */
function normaliser() {
  const seen = new Map();
  const counts = new Map();
  const number = (kind, value) => {
    const key = `${kind}:${value}`;
    if (!seen.has(key)) {
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      seen.set(key, `<${kind} ${counts.get(kind)}>`);
    }
    return seen.get(key);
  };
  const PATTERN = /(tcx-(?:buy|sell)-[0-9a-f]{32})|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)|(CWD-[0-9A-Z]+-[0-9A-Z]+)|(\b(?:T|0x)[0-9a-f]{32}\b)/g;
  const text = (raw) => raw.replace(PATTERN, (match, ref, uuid, time, withdrawal) => {
    if (ref) return number(ref.slice(0, ref.lastIndexOf('-')), ref);
    if (uuid) return number('uuid', uuid);
    if (time) return '<time>';
    if (withdrawal) return number('withdrawal', withdrawal);
    return number('address', match);
  });
  return (value) => JSON.parse(text(JSON.stringify(value)));
}

/** In-memory Quidax at the HTTP client. `faults`: { on: RegExp over "METHOD path", error }, each used once. */
function fakeQuidax() {
  const fake = { calls: [], faults: [], orders: new Map(), accountName: 'E2E Tester' };
  const ok = (data) => ({ status: 'ok', message: 'ok', data });
  const notFound = { status: 404, message: { status: 'not_found', message: 'Not found', data: null } };
  const at = { created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:01.000Z' };
  const answer = (method, path, body) => {
    const on = `${method} ${path}`;
    const fault = fake.faults.findIndex((f) => f.on.test(on));
    if (fault >= 0) throw fake.faults.splice(fault, 1)[0].error;
    const base = '/api/v1/merchants';
    let match;
    if ((match = /^POST \/api\/v1\/merchants\/custodial\/(on|off)_ramp_transactions\/initiate$/.exec(on))) {
      const buy = match[1] === 'on';
      const order = {
        public_id: randomUUID(), reference: `QDX-${randomUUID()}`, merchant_reference: body.merchant_reference,
        from_currency: body.from_currency, to_currency: body.to_currency, from_amount: Number(body.from_amount).toFixed(2),
        to_amount: buy ? (Number(body.from_amount) / 1600).toFixed(6) : `${Number(body.from_amount) * 1550}.50`,
        status: 'pending', network: buy ? body.wallet_address.network : body.network, blockchain_fee: '0.250', ...at,
      };
      fake.orders.set(body.merchant_reference, { ...order, mode: buy ? 'buy' : 'sell', error_message: null });
      return ok(order);
    }
    if ((match = /^POST \/api\/v1\/merchants\/custodial\/on_ramp_transactions\/([^/]+)\/confirm$/.exec(on))) {
      const order = fake.orders.get(match[1]);
      return ok({ public_id: order.public_id, account_name: 'Quidax Collections', account_number: '9900112233', bank_name: 'Test Bank', reference: 'PAY-1', amount: order.from_amount, amount_expected: '5050.00', processor_fee: '50.0', vat: '3.75', ...at });
    }
    if (/\/bank_account$/.test(on)) return ok({ public_id: randomUUID(), metadata: { account_number: body.account_number, bank_code: body.bank_code, account_name: fake.accountName }, status: 'active', ...at });
    if (/^POST .*off_ramp_transactions\/[^/]+\/confirm$/.test(on)) return ok({ id: randomUUID(), address: 'TQuidaxSettlementAddr', tag: null, network: 'trc20', currency: 'usdt', assigned_at: at.created_at, status: 'assigned' });
    if (path === `${base}/custodial/banks?country=NG`) return ok([{ public_id: 'b1', code: '011', name: 'First Bank' }, { public_id: 'b2', code: '058', name: 'Test Bank PLC' }]);
    if (path.startsWith(`${base}/purchase_quotes/sell?`)) return ok({ fee: '50.0', to_amount: '23200.75' });
    if ((match = /^GET \/api\/v1\/merchants\/(?:on|off)_ramp_transaction\/(.+)$/.exec(on))) {
      const order = fake.orders.get(decodeURIComponent(match[1]));
      if (order) return ok(order);
    }
    throw notFound;
  };
  const record = (method, path, body, config) => {
    fake.calls.push({ method, path, body: body ?? null, headers: Object.keys(config?.headers ?? {}).sort(), timeout: config?.timeout ?? null });
    return answer(method, path, body);
  };
  fake.get = async (path, config) => record('GET', path, undefined, config);
  fake.post = async (path, body, config) => record('POST', path, body, config);
  return fake;
}

/** Runs the script and returns the normalised recording. `h`: the e2e's own helpers (api.e2e.js). */
async function recordQuidaxTrading(h) {
  const { prisma, api, PIN } = h;
  const fake = fakeQuidax();
  const stubs = Object.fromEntries(SERVICE_STUBS.map((name) => [name, h.quidaxService[name]]));
  const realGet = h.quidaxService.client.get;
  const realPost = h.quidaxService.client.post;
  const normalise = normaliser();
  const steps = [];
  const step = async (name, run) => {
    await h.resetLimits();
    const from = fake.calls.length;
    const notifiedFrom = h.notifyEvents.length;
    const answer = await run();
    steps.push(normalise({
      name,
      requests: fake.calls.slice(from),
      answer: answer === undefined ? null : answer,
      notified: h.notifyEvents.slice(notifiedFrom).map((event) => event.kind),
    }));
    return answer;
  };
  try {
    for (const name of SERVICE_STUBS) delete h.quidaxService[name]; // the real methods, from the prototype
    h.quidaxService.client.get = fake.get;
    h.quidaxService.client.post = fake.post;
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await prisma.cryptoTradeTransaction.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] }, needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    // The naira rows other sections left open too: their backoff would otherwise end in the middle of a recorded run, or not.
    const tomorrow = { nextReconcileAt: new Date(Date.now() + 86_400_000) };
    await prisma.fiatTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'PROCESSING', needsReview: false }, data: tomorrow });
    await prisma.pendingCharge.updateMany({ data: tomorrow });

    const who = await h.signUpAndIn('yc1recorder', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const unverified = await h.signUpAndIn('yc1unverified', 'ng_ngn');
    await h.addPayoutAccount(who.userId);
    const get = (path, token = who.token) => api('GET', path, { token });
    const buyQuote = (amount, query = '', token) => get(`/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=${amount}${query}`, token);
    const sellQuote = (amount) => get(`/crypto/trade-quote?action=sell&token=USDT&network=tron&amount=${amount}`);
    const buy = (amount, body = {}, token = who.token) => api('POST', '/crypto/buy', { token, body: { idempotencyKey: randomUUID(), amount, token: 'USDT', network: 'tron', pin: PIN, ...body } });
    const sell = (amount, body = {}) => api('POST', '/crypto/sell', { token: who.token, body: { idempotencyKey: randomUUID(), amount, token: 'USDT', network: 'tron', pin: PIN, ...body } });
    const fail = (on, error) => fake.faults.push({ on, error });
    const tradeOf = (answer) => prisma.cryptoTradeTransaction.findUniqueOrThrow({ where: { reference: answer.body.data.reference } });
    const settle = (trade, status, extra = {}) => Object.assign(fake.orders.get(trade.sequenceId), { status, ...extra });
    const webhook = (trade, event) => h.quidaxWebhook({ event, data: { public_id: trade.transactionId, merchant_reference: trade.sequenceId, status: 'completed', from_amount: '1' } });

    // Quotes and buys.
    await step('buy quote places an order', () => buyQuote(5000));
    await step('the same buy quote again is reused', () => buyQuote(5000));
    const wallet = await prisma.cryptoWallet.findFirstOrThrow({ where: { userId: who.userId, chain: 'tron' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: who.userId, cryptoWalletId: wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '1000', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
    const key = randomUUID();
    const quoted = await step('buy on the stored quote', () => buy(5000, { idempotencyKey: key }));
    await step('the same buy key again replays', () => buy(5000, { idempotencyKey: key }));
    const fresh = await step('buy with no quote', () => buy(6000.5));
    await step('buy naming the own wallet address', () => buy(5100, { walletAddress: wallet.address }));

    // Buys refused before Quidax, or by it.
    await step('buy to another address', () => buy(5000, { walletAddress: 'TSomebodyElsesWallet' }));
    await step('buy below the minimum', () => buy(1));
    await step('buy quote in another currency', () => buyQuote(5000, '&currency=GHS'));
    await step('buy quote priced in crypto', () => buyQuote(5000, '&amountType=crypto'));
    await step('buy quote without a network', () => get('/crypto/trade-quote?action=buy&token=USDT&amount=5000'));
    await step('buy by an unverified customer', () => buy(5000, {}, unverified.token));
    await step('buy quote by an unverified customer', () => buyQuote(5000, '', unverified.token));
    const asset = await prisma.tradeableAsset.findUniqueOrThrow({ where: { symbol: 'USDT' } });
    const lisk = await prisma.tradeableAssetBlockchain.create({ data: { tradeableAssetId: asset.id, blockchain: 'lisk', displayName: 'Lisk' } });
    await step('buy on a network Quidax does not trade', () => buy(5000, { network: 'lisk' }));
    await prisma.tradeableAssetBlockchain.delete({ where: { id: lisk.id } });
    fail(/on_ramp_transactions\/initiate$/, TIMEOUT);
    await step('buy: initiate times out', () => buy(5200));
    fail(/on_ramp_transactions\/initiate$/, refusal('Invalid amount'));
    await step('buy: initiate is refused', () => buy(5200));
    fail(/on_ramp_transactions\/[^/]+\/confirm$/, TIMEOUT);
    await step('buy: confirm times out', () => buy(5300));
    fail(/on_ramp_transactions\/initiate$/, TIMEOUT);
    await step('buy quote: initiate times out', () => buyQuote(5400));

    // Sales.
    await step('sell quote places no order', () => sellQuote(15));
    fail(/purchase_quotes\/sell/, TIMEOUT);
    await step('sell quote times out', () => sellQuote(15));
    const saleKey = randomUUID();
    const sold = await step('sell', () => sell(15, { idempotencyKey: saleKey, minFiatAmount: '22000' }));
    await step('the same sell key again replays', () => sell(15, { idempotencyKey: saleKey }));
    const soldToo = await step('sell without a price floor', () => sell(20));
    await step('sell below the price floor', () => sell(15, { minFiatAmount: '99999999' }));
    fail(/banks\?country=NG$/, TIMEOUT);
    await step('sell: the bank list times out', () => sell(15));
    fail(/off_ramp_transactions\/initiate$/, TIMEOUT);
    await step('sell: initiate times out', () => sell(15));
    fail(/off_ramp_transactions\/initiate$/, refusal('Invalid network'));
    await step('sell: initiate is refused', () => sell(15));
    fail(/\/bank_account$/, refusal('Name does not match'));
    await step('sell: Quidax refuses the account name', () => sell(15));
    fake.accountName = 'Someone Else';
    await step('sell: Quidax resolves another name', () => sell(15));
    fake.accountName = 'E2E Tester';
    fail(/off_ramp_transactions\/[^/]+\/confirm$/, TIMEOUT);
    await step('sell: confirm times out', () => sell(15));

    // Webhooks: the order is fetched again, once.
    const [t1, t2, s1, s2] = [await tradeOf(quoted), await tradeOf(fresh), await tradeOf(sold), await tradeOf(soldToo)];
    settle(t1, 'processing');
    await step('buy webhook', () => webhook(t1, 'buy_transaction.processing'));
    await step('the same buy webhook again', () => webhook(t1, 'buy_transaction.processing'));
    fail(/on_ramp_transaction\//, TIMEOUT);
    await step('buy webhook: the fetch times out', () => webhook(t1, 'buy_transaction.successful'));
    settle(t1, 'completed', { crypto_payout: { status: 'completed', transaction_hash: '0xpaid', amount: '3.125' }, fiat_deposit: { status: 'completed', amount: '5050' } });
    await step('buy webhook: completed', () => webhook(t1, 'buy_transaction.successful'));
    settle(s1, 'processing', { crypto_deposit: { status: 'completed', amount: '15', txid: '0xsold' } });
    await step('sell webhook', () => webhook(s1, 'sell_transaction.processing'));
    await step('a sell webhook for nobody', () => h.quidaxWebhook({ event: 'sell_transaction.successful', data: { public_id: 'unknown', merchant_reference: 'unknown' } }));
    await step('a webhook we do not act on', () => h.quidaxWebhook({ event: 'wallet.updated', data: { public_id: 'unknown' } }));

    // The requery: due order, a timeout that backs off, then the settled records.
    const due = async () => {
      const ids = [t2.id, s1.id, s2.id];
      const now = Date.now();
      // A second apart: two in the same millisecond would come back from the trade history in either order.
      for (const [i, id] of ids.entries()) await prisma.cryptoTradeTransaction.update({ where: { id }, data: { createdAt: new Date(now - 3_600_000 + i * 1000), nextReconcileAt: new Date(now - 60_000 + i * 1000) } });
    };
    // Their sends are OpenXSwitch's side, and the buy just made is too young: neither is looked at here.
    await prisma.cryptoTransaction.updateMany({ where: { userId: who.userId }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await due();
    fail(/on_ramp_transaction\//, TIMEOUT);
    fail(/off_ramp_transaction\//, refusal('Try later'));
    await step('requery: unclear answers', async () => h.reconciler.runOnce());
    settle(t2, 'account_expired');
    settle(s1, 'completed', { fiat_payout: { status: 'completed', amount: '23250.50', currency: 'ngn' } });
    settle(s2, 'needs_attention', { error_message: 'The received crypto amount does not match the expected amount.' });
    await due();
    await step('requery: settled', async () => h.reconciler.runOnce());

    await step('trade history', () => get('/crypto/trade-transactions?limit=50').then((answer) => {
      // The row's own local date and time of day, not a fact about the trade.
      for (const item of answer.body.data.items) { delete item.date; delete item.time; }
      return answer;
    }));
    await step('sale status', () => get(`/crypto/sell/${encodeURIComponent(s1.reference)}`));
    const orderBy = { id: 'asc' };
    const trades = await prisma.cryptoTradeTransaction.findMany({ where: { userId: who.userId }, orderBy });
    const quotes = await prisma.quidaxRampQuote.findMany({ where: { userId: who.userId }, orderBy });
    return { steps, stored: normalise({ trades, quotes }) };
  } finally {
    Object.assign(h.quidaxService, stubs);
    h.quidaxService.client.get = realGet;
    h.quidaxService.client.post = realPost;
  }
}

module.exports = { recordQuidaxTrading, normaliser };
