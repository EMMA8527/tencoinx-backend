'use strict';
/**
 * A recording of everything TENCOINX asks OpenXSwitch and answers the customer, for one fixed script of wallet work (W2).
 *
 * The real client runs; only its HTTP client is replaced, so each entry is the request as it would leave: method, path,
 * body, parameters, header names, which key signed it, and timeout, in order. Each step also keeps the API's answer, the
 * notifications sent, what the reconciler or the balance job concluded and, at the end, the stored wallet, transaction,
 * balance and suspense rows. Values random per run are numbered by first appearance (quidax-recording.js), so two
 * recordings are equal exactly when the same things were asked and answered in the same order.
 *
 * fixtures/wallet-recording.ca62210.json was recorded on commit ca62210, before wallets moved behind WalletProvider. To
 * record another build: E2E_RECORD_WALLETS=<file> E2E_ONLY='^W2 recording' node scripts/e2e/api.e2e.js (from that build).
 */
const { randomUUID } = require('node:crypto');
const { normaliser } = require('./quidax-recording');

const TIMEOUT = { status: undefined, message: 'timeout of 30000ms exceeded' };
const refusal = (message, status = 400) => ({ status, message: { success: false, message } });
const KEYS = { 'Bearer wallet-recording-key-a': 'key A', 'Bearer wallet-recording-key-b': 'key B' };
const TOKENS = [
  { name: 'Tether', symbol: 'USDT', decimals: 6, isNative: false, standards: ['TRC20'], media: { logo: 'x' }, features: [], blockchains: [{ slug: 'tron', name: 'Tron', symbol: 'TRX' }, { slug: 'bsc', name: 'BNB Smart Chain', symbol: 'BNB' }] },
  { name: 'Bitcoin', symbol: 'BTC', decimals: 8, isNative: true, standards: [], media: {}, features: [], blockchains: [{ slug: 'bitcoin', name: 'Bitcoin', symbol: 'BTC' }] },
  { name: 'USD Coin', symbol: 'USDC', decimals: 6, isNative: false, standards: [], media: {}, features: [], blockchains: [{ slug: 'eth', name: 'Ethereum', symbol: 'ETH' }, { slug: 'base-mainnet', name: 'Base', symbol: 'ETH' }, { slug: 'twin-a', name: 'Twin', symbol: 'TWA' }, { slug: 'twin-b', name: 'Twin', symbol: 'TWB' }] },
];

/** In-memory OpenXSwitch at the HTTP client. `faults`: { on: RegExp over "METHOD path", error | answer }, each used once. */
function fakeOpenXSwitch() {
  const fake = { calls: [], faults: [], ledger: [], balances: [], wallets: new Map(), fee: { fee: '1.25', feeInUSD: '1.2501', token: 'USDT' } };
  const answer = (on, params, body) => {
    const fault = fake.faults.findIndex((f) => f.on.test(on));
    if (fault >= 0) {
      const [{ error, reply }] = fake.faults.splice(fault, 1);
      if (error) throw error;
      return reply;
    }
    switch (on) {
      case 'POST /v2/wallets': {
        if (!fake.wallets.has(body.idempotencyKey)) {
          const address = /eth|base|bsc/.test(body.blockchain) ? `0x${randomUUID().replace(/-/g, '')}` : `T${randomUUID().replace(/-/g, '')}`;
          fake.wallets.set(body.idempotencyKey, { id: randomUUID(), name: `${body.blockchain} wallet`, isEvmCompatible: address.startsWith('0x'), protocol: address.startsWith('0x') ? 'EVM' : 'TRON', address, refId: body.refId });
        }
        return { success: true, data: fake.wallets.get(body.idempotencyKey) };
      }
      case 'GET /v2/chains/tokens-with-chains': return { success: true, totalPage: 2, pageNo: params.pageNo, pageLimit: 2, data: TOKENS.slice((params.pageNo - 1) * 2, params.pageNo * 2) };
      case 'GET /v1/markets/prices': return { success: true, data: { USDT: '1.0002', BTC: '90000.5', USDC: 1 } };
      case 'GET /v2/transactions/estimate-fee': return { success: true, data: fake.fee };
      case 'POST /v2/transactions/withdraw': {
        const tx = {
          id: randomUUID(), refId: body.refId, idempotencyKey: body.idempotencyKey, walletId: body.walletId, txType: 'outgoing', txSubType: 'WITHDRAW', status: 'queued',
          tokenName: 'Tether', tokenSymbol: body.token, tokenTicker: 'USDT_TRX', tokenAddress: 'TContract', decimals: 6, isNative: false, blockchain: body.blockchain,
          protocol: 'TRON', environment: 'mainnet', network: 'tron', amount: { formatted: body.amount, raw: '1' }, totalAmount: { formatted: body.amount, raw: '1' },
          totalFee: { formatted: '1.25', raw: '1250000' }, txHash: null, confirmation: 0, confirmed: false, confirmedAt: null, toAddress: body.withdrawalAddress,
        };
        fake.ledger.push(tx);
        return { success: true, data: tx };
      }
      case 'GET /v2/transactions': {
        const found = fake.ledger.find((tx) => tx.id === params.transactionId);
        if (!found) throw refusal('Transaction not found', 404);
        return { success: true, data: found };
      }
      case 'GET /v2/transactions/list': return { success: true, pageNo: 1, pageLimit: 10, totalPage: 1, data: fake.ledger.filter((tx) => tx.walletId === params.walletId && tx.refId === params.refId && tx.txType === 'outgoing') };
      case 'GET /v2/wallets/balances': return { success: true, data: fake.balances.filter((line) => line.walletId === params.walletId).map(({ walletId: _, ...line }) => line) };
      default: throw refusal(`no route ${on}`, 404);
    }
  };
  const record = (method, path, body, config = {}) => {
    const { headers = {}, params = null, timeout = null, ...rest } = config;
    fake.calls.push({ method, path, body: body ?? null, params, headers: Object.keys(headers).sort(), key: KEYS[headers.Authorization] ?? 'another key', timeout, rest: Object.keys(rest) });
    return answer(`${method} ${path}`, params ?? {}, body ?? {});
  };
  fake.get = async (path, config) => record('GET', path, undefined, config);
  fake.post = async (path, body, config) => record('POST', path, body, config);
  return fake;
}

/** Runs the script and returns the normalised recording. `h`: the e2e's own helpers (api.e2e.js). */
async function recordWallets(h) {
  const { prisma, api, PIN, lib, priceFeed, chains } = h;
  const fake = fakeOpenXSwitch();
  const normalise = normaliser();
  const steps = [];
  const saved = { lib: { ...lib }, feed: { ...priceFeed }, http: { get: lib.http.get, post: lib.http.post }, chains: { ...chains } };
  const step = async (name, run) => {
    await h.resetLimits();
    priceFeed.pricesCache.clear(); // its 30 s would otherwise depend on how fast this run is
    const from = fake.calls.length;
    const notifiedFrom = h.notifyEvents.length;
    const answer = await run();
    steps.push(normalise({ name, requests: fake.calls.slice(from), answer: answer ?? null, notified: h.notifyEvents.slice(notifiedFrom).map((event) => event.kind) }));
    return answer;
  };
  try {
    await h.balanceQueue.pause(); // its job is run by hand below, so its retries do not depend on time
    // The real methods, from the prototypes. The credentials are read from the settings row, as in production.
    for (const target of [lib, priceFeed]) for (const key of Object.keys(target)) if (typeof target[key] === 'function' && key !== 'resolver') delete target[key];
    lib.http.get = fake.get;
    lib.http.post = fake.post;
    Object.assign(chains, { cache: null, failures: 0, retryAt: 0, refreshing: null, lastForcedRefreshAt: 0 });
    const useKey = (openxswitchApiKey) => prisma.platformSetting.update({ where: { key: 'default' }, data: { openxswitchApiKey } });
    await useKey('wallet-recording-key-a');
    await prisma.cryptoTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'pending', needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    await prisma.cryptoTradeTransaction.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] }, needsReview: false }, data: { needsReview: true, reviewReason: 'e2e-parked' } });
    // The naira rows other sections left open too: their backoff would otherwise end in the middle of a recorded run, or not.
    const tomorrow = { nextReconcileAt: new Date(Date.now() + 86_400_000) };
    await prisma.fiatTransaction.updateMany({ where: { type: 'WITHDRAW', status: 'PROCESSING', needsReview: false }, data: tomorrow });
    await prisma.pendingCharge.updateMany({ data: tomorrow });

    const who = await h.signUpAndIn('w2recorder', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const unverified = await h.signUpAndIn('w2unverified', 'ng_ngn');
    await h.addPayoutAccount(who.userId);
    const fail = (on, error) => fake.faults.push({ on, error });
    const reply = (on, body) => fake.faults.push({ on, reply: body });
    const get = (path, token = who.token) => api('GET', path, { token });
    const wallet = (chain, token) => get(`/crypto/wallets?chain=${encodeURIComponent(chain)}`, token);
    const withdraw = (amount, body = {}) => api('POST', '/crypto/withdraw', { token: who.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount, pin: PIN, ...body } });
    const estimate = (amount) => get(`/crypto/withdraw/estimate-fee?token=USDT&chain=tron&address=TDestination&amount=${amount}`);
    const webhook = (id, method = 'wallets:deposit.success', params = {}) => h.openxswitchWebhook({ requestId: 'r', method, params: { id, amount: { value: '999999' }, status: 'success', ...params } });
    const rowOf = (amount) => prisma.cryptoTransaction.findFirstOrThrow({ where: { userId: who.userId, type: 'WITHDRAW', amount }, orderBy: { createdAt: 'desc' } });

    // Lists and wallets.
    await step('token list: two pages', () => get('/crypto/tokens-with-chains'));
    await step('token list on one chain, from the cached copy', () => get('/crypto/tokens-with-chains?chain=BNB%20Smart%20Chain'));
    const first = await step('first wallet', () => wallet('tron'));
    await step('the same wallet by display name', () => wallet('TRON'));
    await step('a wallet by display name', () => wallet('BNB Smart Chain'));
    await step('a wallet on a chain with a long slug', () => wallet('Base'));
    await step('an unknown chain', () => wallet('narnia'));
    await step('an ambiguous chain', () => wallet('twin'));
    await step('an unverified customer', () => wallet('tron', unverified.token));
    fail(/POST \/v2\/wallets/, TIMEOUT);
    await step('wallet creation times out', () => wallet('bitcoin'));
    fail(/POST \/v2\/wallets/, refusal('Wallet quota reached'));
    await step('wallet creation is refused', () => wallet('bitcoin'));
    await step('wallet creation after both', () => wallet('bitcoin'));
    const tron = await prisma.cryptoWallet.findUniqueOrThrow({ where: { id: first.body.data.id } });

    // Deposits: only the id is read from the body.
    const at = '2026-12-10T10:00:00.000Z';
    const line = (formatted, updatedAt = at, token = {}) => ({ walletId: tron.walletId, token: { name: 'Tether', symbol: 'USDT', blockchain: 'tron', isNative: false, decimals: 6, ...token }, amount: { formatted, raw: '1' }, environment: 'mainnet', createdAt: at, updatedAt });
    const incoming = (over = {}) => {
      const tx = {
        id: randomUUID(), refId: tron.refId, idempotencyKey: null, walletId: tron.walletId, txType: 'incoming', txSubType: 'DEPOSIT', status: 'success', tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'USDT_TRX',
        tokenAddress: 'TContract', decimals: 6, isNative: false, blockchain: 'tron', protocol: 'TRON', environment: 'mainnet', network: 'tron', amount: { formatted: '500.5', raw: '500500000' }, totalAmount: null, totalFee: null,
        txHash: `0x${fake.ledger.length}`, confirmation: 20, confirmed: true, confirmedAt: at, fromAddress: 'TSender', toAddress: tron.address, ...over,
      };
      fake.ledger.push(tx);
      return tx;
    };
    fake.balances.push(line('500.5'));
    const dep = incoming();
    fail(/GET \/v2\/transactions$/, TIMEOUT);
    await step('deposit webhook: the fetch times out', () => webhook(dep.id));
    fail(/GET \/v2\/wallets\/balances/, refusal('Try later', 503));
    await step('deposit webhook: the balance fetch fails', () => webhook(dep.id));
    await step('deposit webhook: credited', () => webhook(dep.id));
    await step('the same deposit webhook again', () => webhook(dep.id));
    await step('a webhook for an unknown transaction', () => webhook(randomUUID()));
    await step('a webhook without an id', () => webhook(undefined));
    await step('a webhook we do not act on', () => webhook(dep.id, 'wallets:created'));
    await step('a webhook with no params', () => h.openxswitchWebhook({ method: 'wallets:deposit.success' }));
    await step('a wrongly signed webhook', () => h.openxswitchWebhook({ method: 'wallets:deposit.success', params: { id: dep.id } }, { secret: 'wrong' }));
    reply(/GET \/v2\/transactions$/, { success: true, data: { id: dep.id } });
    await step('deposit webhook: an unreadable answer', () => webhook(dep.id));
    reply(/GET \/v2\/transactions$/, { success: true, data: { ...dep, id: 'another' } });
    await step('deposit webhook: another transaction comes back', () => webhook(dep.id));
    await step('deposit to a wallet that is not a customer\'s', () => webhook(incoming({ walletId: 'settlement' }).id));
    await step('deposit on another chain', () => webhook(incoming({ blockchain: 'BNB Smart Chain' }).id));
    await step('deposit on an unknown chain', () => webhook(incoming({ blockchain: 'newchain' }).id));
    await step('deposit on an ambiguous chain', () => webhook(incoming({ blockchain: 'Twin' }).id));
    await step('deposit pending, then credited', async () => {
      const tx = incoming({ status: 'queued', confirmed: false });
      const pending = await webhook(tx.id, 'wallets:deposit.pending');
      Object.assign(tx, { status: 'success', confirmed: true });
      return [pending, await webhook(tx.id)];
    });
    await step('deposit in a status we do not know', () => webhook(incoming({ status: 'on_hold' }).id));
    const unlisted = incoming({ tokenSymbol: 'JST', tokenName: 'Just', amount: { formatted: '7', raw: '7' } });
    await step('deposit before its balance is listed', () => webhook(unlisted.id));
    const unlistedRow = await prisma.cryptoTransaction.findFirstOrThrow({ where: { providerTransactionId: unlisted.id } });
    const refresh = () => h.refreshBalance(unlistedRow.id).then((outcome) => ({ outcome }), (error) => ({ error: `${error.constructor.name}: ${error.message}` }));
    await step('the balance job: still not listed', refresh);
    fake.balances.push(line('7', at, { symbol: 'jst', blockchain: 'Tron' }));
    await step('the balance job: listed by display name', refresh);

    // Reads.
    await step('portfolio', () => get('/crypto/assets'));
    await step('portfolio on one chain and token', () => get('/crypto/assets?token=usdt&chain=Tron'));
    fail(/markets\/prices/, TIMEOUT);
    await step('portfolio without prices', () => get('/crypto/assets'));
    await step('market prices, twice within 30 seconds', async () => [await get('/market/prices'), await get('/market/prices')]);
    await step('market prices in naira for two coins', () => get('/market/prices?baseCurrency=ngn&coins=BTC,USDT'));
    fail(/markets\/prices/, TIMEOUT);
    await step('market prices unavailable', () => get('/market/prices?baseCurrency=ghs'));
    await step('withdrawable assets', () => get('/crypto/withdraw/assets'));

    // Fee estimates.
    await step('fee estimate', () => estimate('10'));
    await step('fee estimate on a chain without a wallet', () => get('/crypto/withdraw/estimate-fee?token=USDC&chain=Ethereum&address=0x1&amount=10'));
    fail(/estimate-fee/, refusal('Destination address is not valid'));
    await step('fee estimate refused', () => estimate('10'));
    fail(/estimate-fee/, TIMEOUT);
    await step('fee estimate times out', () => estimate('10'));
    reply(/estimate-fee/, { success: true, data: { fee: 'n/a', feeInUSD: null, token: null } });
    await step('fee estimate unreadable', () => estimate('10'));
    reply(/estimate-fee/, { success: true, data: { fee: '3.5', feeInUSD: '1', token: 'TRX' } });
    await step('fee estimate in another token', () => estimate('10'));

    // Withdrawals.
    const key = randomUUID();
    await step('withdrawal', () => withdraw('10', { idempotencyKey: key, chain: 'Tron', note: 'rent' }));
    await step('the same withdrawal again replays', () => withdraw('10', { idempotencyKey: key }));
    await step('the key again for another amount', () => withdraw('11', { idempotencyKey: key }));
    await step('withdrawal above the balance', () => withdraw('100000'));
    await step('withdrawal with no wallet', () => withdraw('1', { chain: 'eth', token: 'USDC' }));
    for (const [name, error] of Object.entries({
      'refused with a reason': refusal('Insufficient balance on wallet'), 'refused 422': refusal('Amount too small', 422), 'refused 401': refusal('Invalid API key', 401),
      'refused 429': { status: 429, message: 'Too many' }, 'refused 409': refusal('Duplicate', 409), 'a 400 with no body': { status: 400, message: '' },
    })) {
      fail(/transactions\/withdraw/, error);
      await step(`withdrawal: ${name}`, () => withdraw('12'));
    }
    fail(/transactions\/withdraw/, TIMEOUT);
    await step('withdrawal: the answer times out', () => withdraw('13'));
    fail(/transactions\/withdraw/, refusal('Bad gateway', 502));
    await step('withdrawal: a 502', () => withdraw('14'));
    const sendWithdrawal = lib.withdrawCrypto;
    lib.withdrawCrypto = async (...args) => { await useKey('wallet-recording-key-b'); return sendWithdrawal.apply(lib, args); };
    await step('withdrawal: the key changes before it is sent', () => withdraw('15'));
    delete lib.withdrawCrypto;
    await useKey('wallet-recording-key-a');
    await useKey(null);
    await step('withdrawal with no key set', () => withdraw('15'));
    await useKey('wallet-recording-key-a');

    // Withdrawal webhooks.
    const sent = fake.ledger.find((tx) => tx.txType === 'outgoing');
    await step('withdrawal webhook: pending', () => webhook(sent.id, 'wallets:withdraw.pending'));
    Object.assign(sent, { status: 'success', txHash: '0xsent', confirmed: true, confirmation: 21, confirmedAt: at });
    const held = fake.balances.splice(0);
    await step('withdrawal webhook: succeeded with no balance line yet', () => webhook(sent.id, 'wallets:withdraw.success'));
    fake.balances.push(...held, line('490.5', '2026-12-10T11:00:00.000Z'));
    await step('withdrawal webhook: succeeded', () => webhook(sent.id, 'wallets:withdraw.success'));
    await step('withdraw for the webhook to fail', () => withdraw('16'));
    const failing = fake.ledger.at(-1);
    failing.status = 'cancelled';
    await step('withdrawal webhook: cancelled', () => webhook(failing.id, 'wallets:withdraw.failed'));
    await step('withdraw for an unknown status', () => withdraw('17'));
    fake.ledger.at(-1).status = 'under_review';
    await step('withdrawal webhook: unknown status', () => webhook(fake.ledger.at(-1).id, 'wallets:withdraw.success'));
    await step('a withdrawal we did not start', () => webhook(incoming({ txType: 'outgoing', idempotencyKey: 'theirs', amount: { formatted: '3', raw: '3' } }).id, 'wallets:withdraw.success'));

    // Sales: the fee is asked twice, then the gross amount is sent.
    const sell = (amount, body = {}) => api('POST', '/crypto/sell', { token: who.token, body: { idempotencyKey: randomUUID(), amount, token: 'USDT', network: 'tron', pin: PIN, ...body } });
    const saleKey = randomUUID();
    await step('sale', () => sell(20, { idempotencyKey: saleKey }));
    await step('the same sale again replays', () => sell(20, { idempotencyKey: saleKey }));
    fail(/estimate-fee/, TIMEOUT);
    await step('sale: the fee times out', () => sell(21));
    reply(/estimate-fee/, { success: true, data: { fee: '1', feeInUSD: '1', token: 'TRX' } });
    await step('sale: the fee is in another token', () => sell(21));
    reply(/estimate-fee/, { success: true, data: { fee: '1', feeInUSD: '1', token: 'USDT' } });
    await step('sale: the fee moves', () => sell(21));
    fail(/transactions\/withdraw/, refusal('Insufficient balance on wallet'));
    await step('sale: the send is refused', () => sell(22));
    fail(/markets\/prices/, TIMEOUT);
    await step('sale: prices down, a pegged coin', () => sell(23));

    // The reconciler: by id, by reference, nothing found, another account.
    const reconcile = () => h.reconciler.runOnce().then((result) => JSON.parse(JSON.stringify(result ?? null)));
    const due = async (rows, hoursOld) => {
      const others = { userId: who.userId, type: 'WITHDRAW', status: 'pending', id: { notIn: rows.map((row) => row.id) }, needsReview: false };
      await prisma.cryptoTransaction.updateMany({ where: others, data: { nextReconcileAt: new Date(Date.now() + 86_400_000) } });
      for (const [i, row] of rows.entries()) await prisma.cryptoTransaction.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - hoursOld * 3_600_000 + i * 1000), nextReconcileAt: new Date(Date.now() - 60_000 + i * 1000) } });
    };
    await prisma.cryptoTradeTransaction.updateMany({ where: { userId: who.userId, needsReview: false }, data: { nextReconcileAt: new Date(Date.now() + 86_400_000) } });
    const [lost, gateway] = [await rowOf('13'), await rowOf('14')];
    await due([lost, gateway], 1);
    await step('reconciler: nothing found, still young', reconcile);
    await due([lost, gateway], 30);
    fail(/transactions\/list/, TIMEOUT);
    fake.ledger.push({ ...sent, id: randomUUID(), refId: gateway.reference, idempotencyKey: gateway.id, status: 'success', amount: { formatted: '14', raw: '1' } });
    await step('reconciler: one lookup times out, one is found by reference', reconcile);
    await useKey('wallet-recording-key-b');
    await due([lost], 30);
    await step('reconciler: nothing found, asked with another key', reconcile);
    await prisma.cryptoTransaction.update({ where: { id: lost.id }, data: { needsReview: false, reviewReason: null } });
    await useKey('wallet-recording-key-a');
    await due([lost], 30);
    await step('reconciler: nothing found, the same key', reconcile);
    await step('withdraw for the reconciler', () => withdraw('18'));
    const byId = fake.ledger.at(-1);
    await due([await rowOf('18')], 1);
    await step('reconciler: found by id, still open', reconcile);
    byId.blockchain = 'bsc';
    byId.status = 'success';
    await due([await rowOf('18')], 1);
    await step('reconciler: found by id on another chain', reconcile);
    await step('withdraw for a foreign answer', () => withdraw('19'));
    fake.ledger.at(-1).tokenSymbol = 'TRX';
    await due([await rowOf('19')], 1);
    await step('reconciler: the id names something else', reconcile);

    await step('history', () => get('/crypto/transactions?limit=50').then((answer) => {
      // The row's own local date and time of day, and an address cut short (so it cannot be numbered).
      for (const item of answer.body.data.items) { delete item.date; delete item.time; delete item.sub; }
      return answer;
    }));
    const orderBy = { id: 'asc' };
    const where = { userId: who.userId };
    const parkedIds = fake.ledger.map((tx) => tx.id);
    const stored = {
      wallets: await prisma.cryptoWallet.findMany({ where, orderBy }),
      transactions: await prisma.cryptoTransaction.findMany({ where, orderBy }),
      balances: await prisma.cryptoWalletAsset.findMany({ where, orderBy: [{ tokenSymbol: 'asc' }, { chain: 'asc' }] }),
      parked: await prisma.unmatchedDeposit.findMany({ where: { providerTransactionId: { in: parkedIds } }, orderBy }),
    };
    return { steps, stored: normalise(stored) };
  } finally {
    for (const [target, was] of [[lib, saved.lib], [priceFeed, saved.feed]]) Object.assign(target, was);
    Object.assign(lib.http, saved.http);
    Object.assign(chains, saved.chains);
    await prisma.platformSetting.update({ where: { key: 'default' }, data: { openxswitchApiKey: h.apiKey } });
    await h.balanceQueue.resume();
  }
}

module.exports = { recordWallets };
