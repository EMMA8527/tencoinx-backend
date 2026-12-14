'use strict';
/**
 * B332: a 503 carries the code NOTHING_DONE only when this request certainly held, placed and sent nothing. Every place that
 * carries it is met here with the rows, sends and orders counted around it, and so is every place that must not.
 * B326: a coin we have no price for says so.
 */
const { randomUUID } = require('node:crypto');

const said = (r) => [r.status, r.body?.code ?? null, r.body?.message];

async function nothingDoneChecks(h) {
  const { check, prisma, api, app, dist, PIN, oxs, quidax, withPatched, resetLimits, signUpAndIn, addPayoutAccount, deposit } = h;
  const { PRICE_FEED } = dist('modules/crypto/wallets/price-feed');
  const { OpenXSwitchClient } = dist('modules/crypto/wallets/openxswitch/openxswitch-client');
  const { OpenXSwitchChains } = dist('modules/crypto/wallets/openxswitch/openxswitch-chains');
  const { WalletProviders } = dist('modules/crypto/wallets/wallet-providers.service');
  const { WithdrawalRateLimitService } = dist('common/interceptor/withdrawal-rate-limit.service');
  const { FlutterWaveService } = dist('services/flutterwave/flutterwave.service');
  const { QuidaxService } = dist('services/quidax/quidax.service');
  const { nothingDone, nothingDoneOn503 } = dist('common/errors/nothing-done');
  const { ServiceUnavailableException, BadRequestException } = require('@nestjs/common');
  const get = (token) => app.get(token, { strict: false });
  const [feed, client, chains, companies, slots, flutterwave, qdx] = [PRICE_FEED, OpenXSwitchClient, OpenXSwitchChains, WalletProviders, WithdrawalRateLimitService, FlutterWaveService, QuidaxService].map(get);

  const caught = (step, certain) => nothingDoneOn503(step, certain).then(() => null, (error) => error);
  const plain = new ServiceUnavailableException('Later');
  const bad = new BadRequestException('No');
  const marked = await caught(async () => { throw plain; });
  check('B332: the helper marks a 503 and keeps its words; with the key recorded, or for any other error, it changes nothing',
    marked.getStatus() === 503 && marked.message === 'Later' && marked.getResponse().code === 'NOTHING_DONE' && nothingDone('x').getStatus() === 503
    && (await caught(async () => { throw plain; }, false)) === plain && (await caught(async () => { throw bad; })) === bad && (await nothingDoneOn503(async () => 7)) === 7, marked.getResponse());

  const customer = async (name) => {
    const who = await signUpAndIn(name, 'ng_ngn', { verifiedAs: 'E2E Tester' });
    who.payout = await addPayoutAccount(who.userId);
    await deposit(who.email, 50_000);
    who.wallet = await prisma.cryptoWallet.create({ data: { userId: who.userId, refId: 'r', walletId: randomUUID(), chain: 'tron', protocol: 'X', address: `T${randomUUID()}` } });
    await prisma.cryptoWalletAsset.create({ data: { userId: who.userId, cryptoWalletId: who.wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '1000', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
    return who;
  };
  const ann = await customer('ndann');
  const post = async (who, path, body) => { await resetLimits(); return api('POST', path, { token: who.token, body: { pin: PIN, ...body } }); };
  const acts = {
    send: (key = randomUUID(), who = ann) => post(who, '/crypto/withdraw', { idempotencyKey: key, token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5' }),
    sale: (key = randomUUID(), who = ann) => post(who, '/crypto/sell', { idempotencyKey: key, token: 'USDT', network: 'tron', amount: 15 }),
    buy: (key = randomUUID(), who = ann) => post(who, '/crypto/buy', { idempotencyKey: key, token: 'USDT', network: 'tron', amount: 5000 }),
    naira: (key = randomUUID(), who = ann) => post(who, '/pay/withdraw', { idempotencyKey: key, amount: '2000', payoutAccountId: who.payout.id }),
  };
  const state = async () => JSON.stringify([
    await prisma.cryptoTransaction.count(), await prisma.cryptoTradeTransaction.count(), await prisma.fiatTransaction.count(), await prisma.fiatBalanceHistory.count(), oxs.withdrawCalls.length,
  ]);

  // ---- The faults, each undone afterwards
  const noChains = (run) => withPatched(client, 'getSupportTokensWithBlockchain', async () => { throw new Error('down'); }, async () => {
    const before = [chains.cache, chains.failures, chains.retryAt];
    Object.assign(chains, { cache: null, failures: 0, retryAt: 0 });
    try { return await run(); } finally { [chains.cache, chains.failures, chains.retryAt] = before; }
  });
  const down = (target, method, error = new Error('down')) => (run) => withPatched(target, method, async () => { throw error; }, run);
  const walletWith = (data) => async (run) => {
    const { address, memo, chain } = ann.wallet;
    await prisma.cryptoWallet.update({ where: { id: ann.wallet.id }, data });
    try { return await run(); } finally { await prisma.cryptoWallet.update({ where: { id: ann.wallet.id }, data: { address, memo, chain } }); }
  };
  const noWallet = (run) => walletWith({ chain: 'elsewhere' })(() => withPatched(client, 'createWallet', async () => { throw new Error('timeout'); }, run));
  let quotes = 0;
  const feeMoves = (run) => withPatched(client, 'estimateWithdrawFee', async () => ({ fee: String(1 + (quotes++ % 2) / 10), token: 'USDT', feeInUSD: '1' }), run);
  const noCompany = (run) => withPatched(companies, 'byId', new Map(), run);
  /** The company is there for the chain list, and gone when the wallet's own company is looked up. */
  const noWalletCompany = (run) => {
    const real = companies.require;
    let asked = 0;
    return withPatched(companies, 'require', function lookedUp(id) { if (asked++ > 0) throw new ServiceUnavailableException('This wallet is unavailable right now. Please try again later or contact support.'); return real.call(this, id); }, run);
  };
  const noPrice = down(feed, 'getFiatPrices');
  const noQuidaxKey = (run) => withPatched(qdx.apiKeyService, 'getQuidaxConfig', async () => ({ privateKey: ' ' }), run);
  const noCompanyKey = down(client, 'resolveConfig');
  // A pegged coin is priced without the feed, so the price case uses another coin.
  await prisma.cryptoWalletAsset.create({ data: { userId: ann.userId, cryptoWalletId: ann.wallet.id, ticker: 'TRX-tron', tokenName: 'Tron', tokenSymbol: 'TRX', chain: 'tron', decimals: 6, balance: '1000', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
  const trx = await prisma.tradeableAsset.create({ data: { symbol: 'TRX', name: 'Tron', decimals: 6, sellEnabled: true, blockchains: { create: [{ blockchain: 'tron', displayName: 'Tron' }] } } });

  const certain = {
    'send, no price': [noPrice, () => post(ann, '/crypto/withdraw', { idempotencyKey: randomUUID(), token: 'TRX', chain: 'tron', address: 'TDestination', amount: '5' })],
    'send, no chain list': [noChains, acts.send],
    'send, no company': [noCompany, acts.send],
    'send, the wallet\'s company missing': [noWalletCompany, acts.send],
    'send, no key': [noCompanyKey, acts.send],
    'sale, no price': [noPrice, () => post(ann, '/crypto/sell', { idempotencyKey: randomUUID(), token: 'TRX', network: 'tron', amount: 15 })],
    'sale, no chain list': [noChains, acts.sale],
    'sale, no company': [noCompany, acts.sale],
    'sale, the wallet\'s company missing': [noWalletCompany, acts.sale],
    'sale, no key': [noCompanyKey, acts.sale],
    'sale, no Quidax key': [noQuidaxKey, acts.sale],
    'sale, no fee estimate': [down(client, 'estimateWithdrawFee'), acts.sale],
    'sale, the fee moves': [feeMoves, acts.sale],
    'buy, no chain list': [noChains, acts.buy],
    'buy, no company': [noCompany, acts.buy],
    'buy, no wallet could be made': [noWallet, acts.buy],
    'buy, a wallet with no address': [walletWith({ address: ' ' }), acts.buy],
    'buy, a wallet with a memo': [walletWith({ memo: 'm' }), acts.buy],
    'buy, no Quidax key': [noQuidaxKey, acts.buy],
    'naira, no key': [down(flutterwave, 'getResolvedConfig', new ServiceUnavailableException('Bank services are not configured. Please try again later.')), acts.naira],
  };
  const wrong = [];
  const orders = {};
  for (const [name, [fault, act]] of Object.entries(certain)) {
    const before = await state();
    const placed = quidax.initiateCalls;
    const r = await fault(() => act());
    orders[name] = quidax.initiateCalls - placed;
    if (r.status !== 503 || r.body.code !== 'NOTHING_DONE' || !r.body.message || (await state()) !== before) wrong.push([name, ...said(r)]);
  }
  check(`B332: ${Object.keys(certain).length} refusals are a 503 with the code NOTHING_DONE, and no row, balance or send changed`, wrong.length === 0, wrong);
  check('B332: of those only the two about a sale\'s fee come after an order at Quidax, which nothing but our own send can fund', Object.entries(orders).filter(([, n]) => n > 0).map(([name]) => name).join() === 'sale, no fee estimate,sale, the fee moves', orders);

  // ---- A recorded key: the refusal says nothing about what that request did
  const known = {};
  for (const name of ['send', 'sale', 'buy']) { const key = randomUUID(); const first = await acts[name](key); known[name] = { key, first: first.status, message: first.body.message }; }
  const replayed = {
    'send, no chain list': await noChains(() => acts.send(known.send.key)),
    'sale, no chain list': await noChains(() => acts.sale(known.sale.key)),
    'buy, no chain list': await noChains(() => acts.buy(known.buy.key)),
    'buy, a wallet with a memo': await walletWith({ memo: 'm' })(() => acts.buy(known.buy.key)),
    'buy, no wallet could be made': await noWallet(() => acts.buy(known.buy.key)),
  };
  check('B332: the same refusals for a key already recorded are a 503 without the code', Object.values(known).every((k) => k.first === 201) && Object.values(replayed).every((r) => r.status === 503 && !('code' in r.body)), [known, Object.fromEntries(Object.entries(replayed).map(([n, r]) => [n, said(r)]))]);

  // ---- Not certain, or before the key is looked up by the path: left out
  const keyLost = new ServiceUnavailableException('Unable to reach the trading partner');
  const without = {
    'the limiter is down': await down(slots, 'claim')(() => acts.send()),
    'the Quidax key goes missing after a sale\'s order': await down(qdx, 'addOffRampBankAccount', keyLost)(() => acts.sale()),
    'the Quidax key goes missing after a buy\'s order': await down(qdx, 'confirmBuy', keyLost)(() => acts.buy()),
    'a receive address, no wallet could be made': await noWallet(() => api('GET', '/crypto/wallets?chain=tron', { token: ann.token })),
  };
  check('B332: a 503 that is not certain, or not about money, carries no code', Object.values(without).every((r) => r.status === 503 && !('code' in r.body)), Object.entries(without).map(([n, r]) => [n, ...said(r)]));

  // ---- The first request is still running and has no row. Its slot is gone (2 minutes passed), so the second gets in.
  const bob = await customer('ndbob');
  const key = randomUUID();
  let resume;
  let arrived;
  const waiting = new Promise((resolve) => { arrived = resolve; });
  const held = new Promise((resolve) => { resume = resolve; });
  const realPrices = feed.getFiatPrices;
  const first = withPatched(feed, 'getFiatPrices', async function slow(...args) { arrived(); await held; return realPrices.apply(this, args); }, () => acts.send(key, bob));
  await waiting;
  const limited = await api('POST', '/crypto/withdraw', { token: bob.token, body: { idempotencyKey: key, token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5', pin: PIN } });
  const second = await noChains(() => acts.send(key, bob));
  resume();
  const firstAnswer = await first;
  const bobRows = await prisma.cryptoTransaction.count({ where: { userId: bob.userId, type: 'WITHDRAW' } });
  check('B332: while a first request with no row yet runs, the second is a 429; if it gets in, its NOTHING_DONE speaks of itself only, and the first still sends, once',
    limited.status === 429 && second.status === 503 && second.body.code === 'NOTHING_DONE' && firstAnswer.status === 201 && bobRows === 1, [limited, second, firstAnswer].map(said).concat(bobRows));

  // ---- B326
  const shown = async (path) => { const { data } = (await api('GET', path, { token: ann.token })).body; return Object.fromEntries((data.assets ?? data.crypto.assets).map((a) => [a.tokenSymbol, [a.hasPrice, Number(a.balanceInUsd) > 0]])); };
  const unpriced = await noPrice(async () => [await shown('/crypto/assets'), await shown('/user/overview')]);
  await prisma.cryptoWalletAsset.updateMany({ where: { cryptoWalletId: ann.wallet.id, tokenSymbol: 'TRX' }, data: { balance: '0' } });
  const worthless = await withPatched(feed, 'getFiatPrices', async () => ({ success: true, baseCurrency: 'USD', data: { USDT: '1', TRX: '0.1' } }), () => shown('/crypto/assets'));
  const zeroPrice = await withPatched(feed, 'getFiatPrices', async () => ({ success: true, baseCurrency: 'USD', data: { USDT: '1', TRX: '0' } }), () => shown('/crypto/assets'));
  const is = (got, TRX) => JSON.stringify(got) === JSON.stringify({ TRX, USDT: [true, true] });
  check('B326: `hasPrice` tells a coin without a price from one worth nothing, in the portfolio and the overview', unpriced.every((got) => is(got, [false, false])) && is(worthless, [true, false]) && is(zeroPrice, [false, false]), { unpriced, worthless, zeroPrice });

  await prisma.tradeableAssetBlockchain.deleteMany({ where: { tradeableAssetId: trx.id } });
  await prisma.tradeableAsset.delete({ where: { id: trx.id } });
  await prisma.cryptoTransaction.updateMany({ where: { userId: { in: [ann.userId, bob.userId] }, status: 'pending' }, data: { nextReconcileAt: new Date(Date.now() + 86_400_000) } });
}

module.exports = { nothingDoneChecks };
