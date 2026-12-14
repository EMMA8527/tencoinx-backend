'use strict';
/**
 * The dollar limits on crypto sends (B250, B297) and how old a price may decide them (B325), what can be sent of a balance
 * (B253, B298), locked funds (B287), withdrawals nobody asked us for (B300), references (B301), and what signing in says
 * about an account to somebody who has no password for it (B258).
 */
const { randomUUID } = require('node:crypto');

const int = (n) => Math.floor(Math.random() * n);
const pick = (list) => list[int(list.length)];
const statusAndText = (r) => [r.status, r.body?.message];
const same = (list) => new Set(list.map((item) => JSON.stringify(item))).size === 1;

/** Pure checks: no database. */
async function limitLogicChecks({ check, dist }) {
  const { OpenXSwitchPrices } = dist('modules/crypto/wallets/openxswitch/openxswitch-prices');
  const { limitPriceMaxAgeMs } = dist('config/env.config');
  const { exactTimes } = dist('utils/decimal.util');
  const { generateReference } = dist('utils/money.util');
  const { Prisma } = require('@prisma/client');

  // A clock and a company we control: every age around each limit, the company up or down.
  const realNow = Date.now;
  const wrong = [];
  try {
    for (const maxAgeMs of [undefined, 10_000, 30_000, 300_000]) for (const age of [0, 9_999, 10_000, 10_001, 29_999, 30_000, 299_999, 300_000, 300_001, 86_400_000]) for (const up of [true, false]) {
      let now = 1_800_000_000_000;
      Date.now = () => now;
      let price = '1';
      let down = false;
      const feed = new OpenXSwitchPrices({ getFiatPrices: async () => { if (down) throw new Error('down'); return { success: true, baseCurrency: 'USD', data: { BTC: price } }; } });
      feed.logger = { warn() {} };
      await feed.getFiatPrices({ coins: 'BTC' });
      now += age;
      price = '2';
      down = !up;
      const got = await feed.getFiatPrices({ coins: 'BTC' }, { maxAgeMs }).then((r) => r.data.BTC, () => 'none');
      const reused = age < Math.min(30_000, maxAgeMs ?? Infinity);
      const expected = reused ? '1' : up ? '2' : age <= (maxAgeMs ?? Infinity) ? '1' : 'none';
      if (got !== expected) wrong.push({ maxAgeMs, age, up, got, expected });
    }
    // The failed request took a minute, and the price passed its age meanwhile.
    let now = 1_800_000_000_000;
    Date.now = () => now;
    let down = false;
    const slow = new OpenXSwitchPrices({ getFiatPrices: async () => { if (down) { now += 60_000; throw new Error('timeout'); } return { success: true, data: { BTC: '1' } }; } });
    slow.logger = { warn() {} };
    await slow.getFiatPrices();
    now += 250_000;
    down = true;
    const late = await slow.getFiatPrices(undefined, { maxAgeMs: 300_000 }).then(() => 'a price', () => 'none');
    if (late !== 'none') wrong.push({ late });
  } finally {
    Date.now = realNow;
  }
  check('B325: with a maximum age a price that old is never given, whatever the company does; without one the last price is given for ever (80 cases, and a slow failure)', wrong.length === 0, wrong.slice(0, 4));

  const set = process.env.LIMIT_PRICE_MAX_AGE_SECONDS;
  const ages = ['', '60', '0', '-5', 'soon'].map((value) => { process.env.LIMIT_PRICE_MAX_AGE_SECONDS = value; return limitPriceMaxAgeMs(); });
  if (set === undefined) delete process.env.LIMIT_PRICE_MAX_AGE_SECONDS; else process.env.LIMIT_PRICE_MAX_AGE_SECONDS = set;
  check('B325: the age is a setting in seconds, 5 minutes unless it is a positive number', ages.join() === '300000,60000,300000,300000,300000', ages);

  const digits = (n) => Array.from({ length: n }, () => int(10)).join('');
  const inexact = [];
  for (let i = 0; i < 2000; i++) {
    const [a, b] = [`${1 + int(9)}${digits(int(20))}.${digits(18)}`, `${int(99999)}.${digits(1 + int(12))}`];
    const places = b.split('.')[1].length + 18;
    const units = BigInt(a.replace('.', '')) * BigInt(b.replace('.', ''));
    const text = units.toString().padStart(places + 1, '0');
    if (!exactTimes(new Prisma.Decimal(a), new Prisma.Decimal(b)).equals(new Prisma.Decimal(`${text.slice(0, -places)}.${text.slice(-places)}`))) inexact.push([a, b]);
  }
  check('B250: an amount times a price is exact for 2000 random pairs (against BigInt), so nothing is rounded onto or over a limit', inexact.length === 0, inexact.slice(0, 2));

  const realRandom = Math.random;
  let made;
  try {
    Math.random = () => 0.123456789;
    made = Array.from({ length: 3000 }, () => generateReference('CWD'));
  } finally {
    Math.random = realRandom;
  }
  const letters = new Set(made.map((r) => r.slice(-6)).join(''));
  check('B301: references keep their form (<prefix>-<time>-<6 of 0-9A-Z>), use the whole alphabet, and do not come from Math.random', made.every((r) => /^CWD-[0-9A-Z]{8}-[0-9A-Z]{6}$/.test(r)) && new Set(made).size >= 2999 && letters.size === 36, made.slice(0, 3));
}

async function sendLimitChecks(h) {
  const { check, prisma, api, app, dist, PIN, oxs, withPatched, resetLimits, signUpAndIn, addPayoutAccount, openxswitchWebhook, notifyEvents, deposit } = h;
  const { Prisma } = require('@prisma/client');
  const { PRICE_FEED } = dist('modules/crypto/wallets/price-feed');
  const { OpenXSwitchPrices } = dist('modules/crypto/wallets/openxswitch/openxswitch-prices');
  const { OpenXSwitchClient } = dist('modules/crypto/wallets/openxswitch/openxswitch-client');
  const { PlatformSettingsService } = dist('services/platform-settings/platform-settings.service');
  const { FlutterWaveService } = dist('services/flutterwave/flutterwave.service');
  const { PayService } = dist('modules/pay/pay.service');
  const { CryptoService } = dist('modules/crypto/crypto.service');
  const feed = app.get(PRICE_FEED, { strict: false });
  const client = app.get(OpenXSwitchClient, { strict: false });
  const settings = app.get(PlatformSettingsService, { strict: false });
  const crypto = app.get(CryptoService, { strict: false });

  const was = await prisma.platformSetting.findUniqueOrThrow({ where: { key: 'default' } });
  const limits = async (data) => { await prisma.platformSetting.update({ where: { key: 'default' }, data }); settings.cache = null; };
  const walletOn = (userId, chain, status = 'ACTIVE') => prisma.cryptoWallet.create({ data: { userId, refId: 'r', walletId: randomUUID(), chain, protocol: 'X', address: `A${randomUUID()}`, status } });
  const holding = (wallet, tokenSymbol, balance, decimals = 8) => prisma.cryptoWalletAsset.create({ data: { userId: wallet.userId, cryptoWalletId: wallet.id, ticker: `${tokenSymbol}-${wallet.chain}`, tokenName: tokenSymbol, tokenSymbol, chain: wallet.chain, decimals, balance, balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
  const priced = (data, run) => withPatched(feed, 'getFiatPrices', async () => ({ success: true, baseCurrency: 'USD', data }), run);
  const sender = (who, token, chain) => async (amount, idempotencyKey = randomUUID()) => {
    await resetLimits();
    return api('POST', '/crypto/withdraw', { token: who.token, body: { idempotencyKey, token, chain, address: 'TDestination', amount, pin: PIN } });
  };
  const sell = async (who, amount, body = {}) => { await resetLimits(); return api('POST', '/crypto/sell', { token: who.token, body: { idempotencyKey: randomUUID(), amount, token: 'USDT', network: 'tron', pin: PIN, ...body } }); };
  const rows = (userId) => prisma.cryptoTransaction.count({ where: { userId } });

  try {
    const ann = await signUpAndIn('limann', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    await addPayoutAccount(ann.userId);
    const [tron, bitcoin] = [await walletOn(ann.userId, 'tron'), await walletOn(ann.userId, 'bitcoin')];
    await holding(tron, 'USDT', '10000', 6);
    await holding(bitcoin, 'BTC', '1000');
    const [sendUsdt, sendBtc] = [sender(ann, 'USDT', 'tron'), sender(ann, 'BTC', 'bitcoin')];

    // ---- B250 / B297
    await limits({ cryptoSendMin: '10', cryptoSendMax: '100' });
    const before = { rows: await rows(ann.userId), calls: oxs.withdrawCalls.length };
    const outside = await priced({ BTC: '3' }, async () => [await sendBtc('3.33333333'), await sendBtc('33.33333334'), await sendBtc('999'), await sendBtc('0.00000001')]);
    check('B250: a send worth less than the least or more than the most, by a fraction of a cent, is refused in the sale\'s words; nothing is held or sent',
      outside.every((r) => r.status === 400 && /^Amount must be between 10 USD and 100 USD\.$/.test(r.body.message)) && (await rows(ann.userId)) === before.rows && oxs.withdrawCalls.length === before.calls, outside.map(statusAndText));
    const key = randomUUID();
    const inside = await priced({ BTC: '3' }, async () => [await sendBtc('3.33333334'), await sendBtc('33.33333333', key)]);
    const onTheLine = await priced({ BTC: '4' }, async () => [await sendBtc('2.5'), await sendBtc('25')]);
    check('B250: just inside, and exactly on either limit, it goes', [...inside, ...onTheLine].every((r) => r.status === 201) && oxs.withdrawCalls.length === before.calls + 4, [...inside, ...onTheLine].map(statusAndText));

    const replay = () => api('POST', '/crypto/withdraw', { token: ann.token, body: { idempotencyKey: key, token: 'BTC', chain: 'bitcoin', address: 'TDestination', amount: '33.33333333', pin: PIN } });
    await limits({ cryptoSendMax: '20' });
    const replays = [await priced({ BTC: '90000' }, replay), await withPatched(feed, 'getFiatPrices', async () => { throw new Error('down'); }, replay)];
    check('B250: the key of an accepted send answers as it did after the price, the limit or the price feed changed, and sends nothing', replays.every((r) => JSON.stringify([r.status, r.body.message]) === JSON.stringify(statusAndText(inside[1]))) && oxs.withdrawCalls.length === before.calls + 4, replays.map(statusAndText));

    const calls = oxs.withdrawCalls.length;
    const sale = await sell(ann, 15); // sent as 16 with the network fee
    await limits({ cryptoSendMax: '12' });
    const saleAboveSend = await sell(ann, 15);
    check('B250: a sale\'s own send is held to the sale\'s limits only', sale.status === 201 && saleAboveSend.status === 201 && oxs.withdrawCalls.length === calls + 2 && oxs.withdrawCalls.at(-1).amount === '16', [sale, saleAboveSend].map(statusAndText));

    // ---- B325, through the real feed and its real cache
    await limits({ cryptoSendMin: '1', cryptoSendMax: '50000' });
    const asset = await prisma.tradeableAsset.create({ data: { symbol: 'BTC', name: 'Bitcoin', decimals: 8, sellEnabled: true, blockchains: { create: [{ blockchain: 'bitcoin', displayName: 'Bitcoin' }] } } });
    let down = false;
    const aged = await withPatched(client, 'getFiatPrices', async () => { if (down) throw new Error('timeout of 30000ms exceeded'); return { success: true, baseCurrency: 'USD', data: { USDT: '1', BTC: '3' } }; }, () =>
      withPatched(feed, 'getFiatPrices', OpenXSwitchPrices.prototype.getFiatPrices, async () => {
        feed.pricesCache.clear();
        const age = (seconds) => { for (const entry of feed.pricesCache.values()) entry.timestamp = Date.now() - seconds * 1000; };
        const fresh = await sendBtc('5');
        await api('GET', '/crypto/assets', { token: ann.token });
        down = true;
        age(240);
        const recent = await sendBtc('5');
        age(301);
        const count = await rows(ann.userId);
        const old = [await sendBtc('5'), await sell(ann, 5, { token: 'BTC', network: 'bitcoin' })];
        const held = (await rows(ann.userId)) - count;
        const pegged = await sendUsdt('5');
        const shown = await api('GET', '/crypto/assets', { token: ann.token });
        return { fresh, recent, old, held, pegged, shown };
      }));
    feed.pricesCache.clear();
    await prisma.tradeableAssetBlockchain.deleteMany({ where: { tradeableAssetId: asset.id } });
    await prisma.tradeableAsset.delete({ where: { id: asset.id } });
    check('B325: with the feed down, a price of 4 minutes still decides a limit; one of 5 minutes and a second is no price: a send and a sale get the same 503 and nothing is held',
      aged.fresh.status === 201 && aged.recent.status === 201 && aged.old.every((r) => r.status === 503 && r.body.message === 'We cannot price BTC right now. Please try again shortly.') && aged.held === 0, [aged.fresh, aged.recent, ...aged.old].map(statusAndText));
    check('B325: a dollar stablecoin still counts as one dollar then, and the portfolio is still shown at the old price', aged.pegged.status === 201 && Number(aged.shown.body.data.assets.find((a) => a.tokenSymbol === 'BTC').balanceInUsd) === 3000, [statusAndText(aged.pegged), aged.shown.body.data]);

    // ---- B253 / B298: random worlds, against the rule the withdrawal path decides by
    const bad = [];
    let worlds = 0;
    const eve = await signUpAndIn('limeve', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const other = await signUpAndIn('limoth', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const amountOf = () => new Prisma.Decimal(`${int(30)}.${String(int(1e9)).padStart(9, '0')}${String(int(1e9)).padStart(9, '0')}`);
    const total = (values) => Prisma.Decimal.clone({ precision: 80 }).sum(0, ...values.map((v) => v.toFixed())).toFixed();
    const clear = async () => {
      const where = { userId: { in: [eve.userId, other.userId] } };
      await prisma.cryptoTransaction.deleteMany({ where });
      await prisma.cryptoWalletAsset.deleteMany({ where });
      await prisma.cryptoWallet.deleteMany({ where });
    };
    for (; worlds < 40; worlds++) {
      await clear();
      const lines = [];
      for (const wallet of [await walletOn(eve.userId, 'tron'), await walletOn(eve.userId, 'bsc'), await walletOn(eve.userId, 'tron', 'RECEIVE_ONLY'), await walletOn(other.userId, 'tron')]) {
        for (const tokenSymbol of ['USDT', 'USDC']) if (int(4)) lines.push({ wallet, tokenSymbol, row: await holding(wallet, tokenSymbol, int(5) ? amountOf() : 0, 18) });
        for (let i = int(6); i > 0; i--) {
          await prisma.cryptoTransaction.create({ data: { reference: `w-${randomUUID()}`, provider: 'OPENXSWITCH', tokenName: 'T', tokenSymbol: pick(['USDT', 'usdt', 'USDC', 'Usdc']), tokenTicker: 'T', blockchain: pick([wallet.chain, 'Another Spelling']), protocol: 'X', amount: amountOf(), type: pick(['WITHDRAW', 'WITHDRAW', 'DEPOSIT']), status: pick(['pending', 'pending', 'success', 'failed']), userId: wallet.userId, cryptoWalletId: wallet.id } });
        }
      }
      const mine = lines.filter((line) => line.wallet.userId === eve.userId);
      for (const line of mine) {
        const free = await crypto.availableBalance(prisma, line.wallet.id, line.row.balance, line.tokenSymbol);
        line.available = line.wallet.status === 'ACTIVE' && free.greaterThan(0) ? free : new Prisma.Decimal(0);
      }
      const read = async (path) => (await api('GET', path, { token: eve.token })).body.data;
      const [offered, portfolio, onTron, overview] = [await read('/crypto/withdraw/assets'), await read('/crypto/assets'), await read('/crypto/assets?token=usdt&chain=Tron'), await read('/user/overview')];
      const flat = offered.flatMap((t) => t.blockchains.map((b) => [t.symbol, b.name, b.balance, b.available])).sort();
      const expectedFlat = mine.filter((l) => l.wallet.status === 'ACTIVE' && !l.row.balance.isZero()).map((l) => [l.tokenSymbol, l.wallet.chain, l.row.balance.toFixed(), l.available.toFixed()]).sort();
      const grouped = (some) => [...new Set(some.map((l) => l.tokenSymbol))].sort().map((symbol) => { const of = some.filter((l) => l.tokenSymbol === symbol); return [symbol, total(of.map((l) => l.row.balance)), total(of.map((l) => l.available))]; });
      const shown = (p) => p.assets.map((a) => [a.tokenSymbol, a.balance, a.available]);
      const ok = JSON.stringify(flat) === JSON.stringify(expectedFlat) && JSON.stringify(shown(portfolio)) === JSON.stringify(grouped(mine)) && JSON.stringify(shown(overview.crypto)) === JSON.stringify(grouped(mine))
        && JSON.stringify(shown(onTron)) === JSON.stringify(grouped(mine.filter((l) => l.tokenSymbol === 'USDT' && l.wallet.chain === 'tron')));
      if (!ok) bad.push({ flat, expectedFlat, portfolio: shown(portfolio), expected: grouped(mine), onTron: shown(onTron) });
    }
    await clear(); // these worlds hold coins no balance lists, which later checks over every customer would meet
    check(`B253, B298: in ${worlds} random worlds (wallets that send and only receive, pending, settled and failed sends in any spelling, another customer's) \`available\` is the withdrawal path's own rule on all three screens, to the last of 18 decimals; \`balance\` is still the total`, bad.length === 0, bad.slice(0, 2));

    const max = (await api('GET', '/crypto/withdraw/assets', { token: ann.token })).body.data.find((t) => t.symbol === 'USDT').blockchains[0];
    const overMax = await sendUsdt(new Prisma.Decimal(max.available).plus('0.000001').toFixed());
    const all = await sendUsdt(max.available);
    const left = (await api('GET', '/crypto/withdraw/assets', { token: ann.token })).body.data.find((t) => t.symbol === 'USDT').blockchains[0];
    check('B253: "Max" from `available` is accepted to the last unit, one unit more is refused, and then 0 is left while the balance is unchanged', max.balance === '10000' && max.available !== max.balance && overMax.status === 400 && all.status === 201 && left.available === '0' && left.balance === '10000', { max, overMax: statusAndText(overMax), all: statusAndText(all), left });

    // ---- B300
    const told = (userId, from) => notifyEvents.slice(from).filter((e) => e.userId === userId && e.kind.startsWith('crypto.withdraw.')).map((e) => e.kind);
    const event = (id, status) => openxswitchWebhook({ requestId: '', method: `wallets:withdraw.${status}`, params: { id } });
    const outcomes = {};
    const bob = await signUpAndIn('limbob', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const bobWallet = await walletOn(bob.userId, 'tron');
    await holding(bobWallet, 'USDT', '500', 6);
    oxs.balances.push({ walletId: bobWallet.walletId, token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: '480', raw: '1' }, environment: 'test', createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' });
    for (const [name, start] of Object.entries({ theirs: async () => null, ours: async () => { await sender(bob, 'USDT', 'tron')('7'); return (await prisma.cryptoTransaction.findFirstOrThrow({ where: { userId: bob.userId, amount: 7 } })).id; } })) for (const last of ['success', 'failed']) {
      const idempotencyKey = await start();
      const tx = { id: `lim-${randomUUID()}`, refId: 'r', idempotencyKey, walletId: bobWallet.walletId, txType: 'outgoing', status: 'pending', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '7', raw: '7' }, txHash: null, confirmedAt: null };
      oxs.ledger.push(tx);
      const from = notifyEvents.length;
      const answers = [await event(tx.id, 'pending')];
      Object.assign(tx, { status: last, txHash: '0xabc', confirmedAt: '2026-07-01T00:00:00.000Z' });
      answers.push(await event(tx.id, last));
      const row = await prisma.cryptoTransaction.findFirst({ where: idempotencyKey ? { id: idempotencyKey } : { providerTransactionId: tx.id } });
      outcomes[`${name} ${last}`] = [answers.map((r) => r.status).join(), row?.status, told(bob.userId, from).join()].join(' ');
      await prisma.cryptoTransaction.updateMany({ where: { userId: bob.userId, status: 'pending' }, data: { status: 'failed' } });
      await prisma.cryptoTransaction.updateMany({ where: { userId: bob.userId, amount: 7 }, data: { amount: 8 } });
    }
    check('B300: a withdrawal made at the company is recorded, seen pending first or not, and the customer is told nothing; one they asked for is still told',
      JSON.stringify(outcomes) === JSON.stringify({ 'theirs success': '200,200 success ', 'theirs failed': '200,200 failed ', 'ours success': '200,200 success crypto.withdraw.completed', 'ours failed': '200,200 failed crypto.withdraw.failed' }), outcomes);

    // ---- B287
    const lou = await signUpAndIn('limlou', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const payout = await addPayoutAccount(lou.userId);
    await deposit(lou.email, 50_000);
    await holding(await walletOn(lou.userId, 'tron'), 'USDT', '500', 6);
    const sendLou = sender(lou, 'USDT', 'tron');
    const lock = (fundsLocked) => prisma.user.update({ where: { id: lou.userId }, data: { fundsLocked } });
    const accepted = randomUUID();
    const first = await sendLou('5', accepted);
    const acts = {
      send: () => sendLou('5'),
      sale: () => sell(lou, 15),
      'naira withdrawal': async () => { await resetLimits(); return api('POST', '/pay/withdraw', { token: lou.token, body: { amount: '2000', payoutAccountId: payout.id, pin: PIN } }); },
      transfer: async () => { await resetLimits(); return api('POST', '/pay/send', { token: lou.token, body: { receiverId: ann.userId, amount: '10', pin: PIN } }); },
    };
    const state = async () => JSON.stringify([await rows(lou.userId), await prisma.fiatTransaction.count({ where: { userId: lou.userId } }), await prisma.cryptoTradeTransaction.count({ where: { userId: lou.userId } }), oxs.withdrawCalls.length]);
    const start = await state();
    const refusals = {};
    await lock(true);
    for (const [name, act] of Object.entries(acts)) refusals[name] = statusAndText(await act());
    const again = await api('POST', '/crypto/withdraw', { token: lou.token, body: { idempotencyKey: accepted, token: 'USDT', chain: 'tron', address: 'TDestination', amount: '5', pin: PIN } });
    // The lock lands while the request is on its way: after every early check, before the money's own transaction.
    const during = async (target, method, act) => {
      await lock(false);
      const real = target[method];
      return withPatched(target, method, async function locked(...args) { const answer = await real.apply(this, args); await lock(true); return answer; }, act);
    };
    const pay = app.get(PayService, { strict: false });
    refusals['send, locked meanwhile'] = statusAndText(await during(feed, 'getFiatPrices', acts.send));
    refusals['sale, locked meanwhile'] = statusAndText(await during(feed, 'getFiatPrices', acts.sale));
    refusals['naira withdrawal, locked meanwhile'] = statusAndText(await during(app.get(FlutterWaveService, { strict: false }), 'accountFingerprint', acts['naira withdrawal']));
    refusals['transfer, locked meanwhile'] = statusAndText(await during(pay, 'getUserContext', acts.transfer));
    const end = await state();
    await lock(false);
    const after = [];
    for (const act of Object.values(acts)) after.push((await act()).status);
    check('B287: locked funds stop a crypto send, a sale, a naira withdrawal and a transfer with one answer, also when the lock lands while the request is under way; nothing is held or sent',
      Object.values(refusals).length === 8 && Object.values(refusals).every(([status, text]) => status === 403 && text === 'Your funds are currently locked') && start === end, { refusals, start, end });
    check('B287: the key of a send accepted before the lock still answers as it did, and everything goes again once unlocked', first.status === 201 && again.status === 201 && after.join() === '201,201,201,201', { first: statusAndText(first), again: statusAndText(again), after });
  } finally {
    await limits({ cryptoSendMin: was.cryptoSendMin, cryptoSendMax: was.cryptoSendMax });
  }
}

async function accountPrivacyChecks(h) {
  const { check, prisma, api, app, dist, PIN, PASSWORD, withPatched, resetLimits, signUpAndIn, signInCodes, waitFor, hashing } = h;
  const { MailService } = dist('services/mail/mail.service');
  const { API_MESSAGES } = dist('common/constants/api-messages');
  const { OtpService } = dist('services/otp/otp.service');
  const live = await signUpAndIn('prilive', 'ng_ngn');
  const gone = await signUpAndIn('prigone', 'ng_ngn');
  const frozen = await signUpAndIn('prifrozen', 'ng_ngn');
  const goneCode = await app.get(OtpService, { strict: false }).issueSignInCode(gone.userId, gone.email);
  await resetLimits();
  const removed = await api('POST', '/user/delete-account', { token: gone.token, body: { currentPassword: PASSWORD, confirmDelete: true } });
  await prisma.user.update({ where: { id: frozen.userId }, data: { accountStatus: 'FROZEN' } });
  const emails = { unknown: `nobody-${randomUUID()}@e2e.test`, deleted: gone.email, live: live.email, frozen: frozen.email };

  /**
   * Each email's answer, how long it took, and the hashes computed for it. A hash is nearly all of the time, so one hash
   * each is the same time; the clock itself depends on what else the machine does, so it is only shown.
   */
  const compare = async (ask) => {
    const seen = {};
    for (const [who, email] of Object.entries(emails)) {
      await resetLimits();
      const [from, hashed] = [performance.now(), hashing.count];
      const answer = await ask(email);
      seen[who] = { ms: performance.now() - from, hashes: hashing.count - hashed, answer: statusAndText(answer) };
    }
    const each = Object.values(seen);
    return { seen, oneAnswer: same(each.map((s) => s.answer)), oneHash: each.every((s) => s.hashes === 1) };
  };
  const signIn = (email, password) => api('POST', '/auth/signin', { body: { email, password } });

  const wrong = await compare((email) => signIn(email, 'Wrong-password-1'));
  check('B258: with a wrong password an unknown email, a deleted account, a frozen one and a live one get the same 401, after the same one hash', removed.status === 200 && wrong.oneAnswer && wrong.oneHash && wrong.seen.deleted.answer.join() === `401,${API_MESSAGES.INVALID_CREDENTIALS}`, wrong.seen);
  await resetLimits();
  const right = { deleted: statusAndText(await signIn(gone.email, PASSWORD)), frozen: statusAndText(await signIn(frozen.email, PASSWORD)) };
  check('B258: whoever knows the password is told the account is deleted, or cannot sign in, as before', JSON.stringify(right) === JSON.stringify({ deleted: [401, API_MESSAGES.ACCOUNT_DELETED], frozen: [401, API_MESSAGES.UNABLE_TO_SIGN_IN] }), right);

  const pin = async (value) => { await resetLimits(); return statusAndText(await api('POST', '/auth/signin/pin', { body: { userId: gone.userId, pin: value } })); };
  const code = async (value) => { await resetLimits(); return statusAndText(await api('POST', '/auth/signin/verify', { body: { userId: gone.userId, code: value } })); };
  const proofs = [await pin('0000'), await pin(PIN), await code(goneCode === '000000' ? '111111' : '000000'), await code(goneCode)];
  check('B258: a deleted account\'s id alone says nothing either: the PIN or the emailed code must be right first', JSON.stringify(proofs) === JSON.stringify([[401, API_MESSAGES.INVALID_CREDENTIALS], [401, API_MESSAGES.ACCOUNT_DELETED], [400, API_MESSAGES.INVALID_VERIFICATION_CODE], [401, API_MESSAGES.ACCOUNT_DELETED]]), proofs);

  // Forgotten password: the mail takes two seconds, or fails; nobody can tell from the answer.
  const mailed = [];
  let delivered = 0;
  const slow = await withPatched(MailService.prototype, 'sendPasswordResetCode', async (email) => { mailed.push(email); await new Promise((resolve) => setTimeout(resolve, 2_000)); delivered += 1; }, async () => {
    const asked = { ...(await compare((email) => api('POST', '/auth/forgot-password', { body: { email } }))), delivered };
    await waitFor(() => mailed.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 300)); // the others would have been written to by now
    return asked;
  });
  const failed = await withPatched(MailService.prototype, 'sendPasswordResetCode', async (email) => { mailed.push(email); throw new Error('could not send'); }, async () => {
    const asked = await compare((email) => api('POST', '/auth/forgot-password', { body: { email } }));
    await waitFor(() => mailed.length > 1);
    return asked;
  });
  check('B258: a forgotten password gets one answer for every email before any mail is sent, also when the mail is slow or fails; only the live account is written to',
    slow.oneAnswer && failed.oneAnswer && slow.seen.live.answer.join() === `200,${API_MESSAGES.OTP_EMAIL_ACK}` && failed.seen.live.answer[0] === 200 && slow.delivered === 0 && mailed.every((email) => email === live.email), { slow: slow.seen, failed: failed.seen, mailed: mailed.length });

  // Resetting with a code: "none was sent" and "wrong code" look alike.
  const reset = (email, value) => api('POST', '/auth/reset-password', { body: { email, code: value, newPassword: 'An0ther-Secret-Pw7', confirmNewPassword: 'An0ther-Secret-Pw7' } });
  signInCodes.delete(live.email);
  await resetLimits();
  await api('POST', '/auth/forgot-password', { body: { email: live.email } });
  const sent = await waitFor(() => signInCodes.get(live.email));
  const guesses = await compare((email) => reset(email, sent === '000000' ? '111111' : '000000'));
  await resetLimits();
  const changed = await reset(live.email, sent);
  check('B258: a wrong reset code gets the same 400 after the same one hash whether a code was sent or there is no such account; the right one still resets', guesses.oneAnswer && guesses.oneHash && guesses.seen.live.answer[0] === 400 && changed.status === 200, { guesses: guesses.seen, changed: changed.body });
}

module.exports = { limitLogicChecks, sendLimitChecks, accountPrivacyChecks };
