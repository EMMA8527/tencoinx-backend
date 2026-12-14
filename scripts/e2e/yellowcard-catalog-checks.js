'use strict';
/**
 * YC3: the Yellow Card catalog sync, the exchange-rate sync, trade limits and country readiness, against the YC2 stub over
 * real HTTP and the test database. Every answer here is invented for the test; none is copied from Yellow Card.
 */
const { randomUUID } = require('node:crypto');
const { startStub, STUB_API_KEY } = require('./yellowcard-checks');

const HOUR = 3_600_000;
const MINUTE = 60_000;

async function yellowCardCatalogChecks(h) {
  const { app, api, check, prisma, dist, Prisma, capturedLogs, secretKey, redis, signUpAndIn, resetLimits, withPatched, waitFor, getQueueToken, PIN } = h;
  const D = (value) => new Prisma.Decimal(value);
  const { YellowCardService } = dist('services/yellowcard/yellowcard.service');
  const { YellowCardCatalogService } = dist('services/yellowcard-catalog/yellowcard-catalog.service');
  const { isSuspiciouslyShort } = dist('services/yellowcard-catalog/catalog-rows');
  const { ExchangeRateSyncService } = dist('services/exchange-rate/exchange-rate-sync.service');
  const { CountryReadinessService } = dist('modules/crypto/trading/country-readiness.service');
  const { readinessFailures } = dist('modules/crypto/trading/country-readiness');
  const { effectiveTradeLimits } = dist('modules/crypto/trading/trade-limits');
  const { TradeProviders } = dist('modules/crypto/trading/trade-providers.service');
  const { yellowCardNetwork } = dist('services/yellowcard/yellowcard-networks');
  const { OpenXSwitchChains } = dist('modules/crypto/wallets/openxswitch/openxswitch-chains');
  const { yellowCardSyncConfig } = dist('config/env.config');
  const get = (type) => app.get(type, { strict: false });
  const [client, catalog, rates, readiness, registry, chains] = [YellowCardService, YellowCardCatalogService, ExchangeRateSyncService, CountryReadinessService, TradeProviders, OpenXSwitchChains].map(get);
  const queue = get(getQueueToken('yellowcard-queue'));
  const logsFrom = (from, pattern) => capturedLogs.slice(from).filter((line) => pattern.test(line));
  const provider = 'YELLOW_CARD';

  // ---- Not set up.
  const settingsRow = await prisma.platformSetting.findFirstOrThrow();
  const settings = (data) => prisma.platformSetting.update({ where: { key: settingsRow.key }, data });
  const nodeEnv = process.env.NODE_ENV;
  await settings({ yellowcardEnvironment: null });
  delete process.env.YELLOWCARD_ENVIRONMENT;
  // An earlier section flushes Redis, so schedule again, twice: as two instances starting.
  await queue.pause();
  const consumer = get(dist('queue/yellowcard.consumer').YellowCardConsumer);
  consumer.onApplicationBootstrap();
  await waitFor(async () => (await queue.getRepeatableJobs()).length === 2, 8_000);
  const from0 = capturedLogs.length;
  consumer.onApplicationBootstrap();
  await waitFor(async () => logsFrom(from0, /Scheduled the (Yellow Card catalog|exchange rate) sync every 10 min/).length === 2, 8_000);
  const scheduled = (await queue.getRepeatableJobs()).map((job) => [job.name, Number(job.every)]).sort();
  check('YC3 jobs: boot schedules the catalog and the rates sync every 10 minutes; a second instance adds nothing; a longer setting is capped at 20', JSON.stringify(scheduled) === JSON.stringify([['exchange-rates.sync', 10 * MINUTE], ['yellowcard.catalog.sync', 10 * MINUTE]])
    && (() => { process.env.YELLOWCARD_RATES_SYNC_MINUTES = '1440'; const { ratesIntervalMs } = yellowCardSyncConfig(); delete process.env.YELLOWCARD_RATES_SYNC_MINUTES; return ratesIntervalMs === 20 * MINUTE; })(), scheduled);
  let from = capturedLogs.length;
  client.knownProblem = undefined;
  const quiet = [];
  for (let i = 0; i < 4; i += 1) quiet.push((await catalog.sync()).kind, (await rates.sync()).kind);
  const quietLogs = capturedLogs.slice(from);
  check('YC3 not set up: eight runs change nothing and log one line in all, a warning that names the missing setting', quiet.every((kind) => kind === 'not-set-up') && quietLogs.length === 1 && /^WARN Yellow Card is not set up \(keys-environment-not-set\)/.test(quietLogs[0]) && (await prisma.providerCatalogSync.count()) === 0 && (await prisma.exchangeRate.count()) === 1, { quiet, quietLogs });

  await settings({ yellowcardEnvironment: 'sandbox', yellowcardApiKey: STUB_API_KEY });
  process.env.YELLOWCARD_ENVIRONMENT = 'sandbox';
  process.env.NODE_ENV = 'production';
  const onLive = [await client.callableEnvironment(), (await rates.sync()).kind, (await catalog.sync()).kind];
  if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
  check('YC3: a server running with NODE_ENV=production never syncs sandbox rates or channels', onLive.join() === ',not-set-up,not-set-up' && (await client.callableEnvironment()) === 'sandbox', onLive);

  const stub = await startStub(secretKey);
  const connect = Object.getPrototypeOf(client).connect;
  const timing = client.timing;
  client.connect = async () => ({ ...(await connect.call(client)), origin: stub.origin });
  client.timing = { readTimeoutMs: 1_000, orderTimeoutMs: 1_000, readRetryDelaysMs: [2, 4] };

  // ---- The stub's lists.
  const channel = (id, over = {}) => ({ id, rampType: 'deposit', channelType: 'bank', country: 'UG', currency: 'UGX', status: 'active', apiStatus: 'active', min: 15000, max: 36000000, settlementType: 'manual', estimatedSettlementTime: 86400, ...over });
  const network = (id, over = {}) => ({ id, name: `Network ${id}`, country: 'UG', code: id.toUpperCase(), accountNumberType: 'phone', status: 'active', channelIds: ['ug-buy-momo', 'ug-sell-momo'], ...over });
  const usdt = (over = {}) => ({ id: 'usdt', code: 'USDT', enabled: true, networks: { TRC20: { network: 'TRC20', enabled: true, requiresMemo: false, contractAddress: 'TContract' }, XLM: { network: 'XLM', enabled: true, requiresMemo: true } }, buyMinLocal: { UGX: 1000.5 }, buyMaxLocal: { UGX: 50000000 }, sellMinLocal: {}, sellMaxLocal: {}, ...over });
  const full = () => ({
    channels: [channel('ug-buy-bank'), channel('ug-buy-momo', { channelType: 'momo', min: 15000.12345678, max: 0 }), channel('ug-sell-bank', { rampType: 'withdraw' }), channel('ug-sell-momo', { rampType: 'withdraw', channelType: 'momo', max: 3000000 }), channel('sn-buy-momo', { country: 'SN', currency: 'XOF', channelType: 'momo', min: null, max: undefined }), channel('ug-card', { channelType: 'card' })],
    networks: [network('mtn'), network('airtel'), network('ug-bank', { accountNumberType: 'bank', channelIds: ['ug-sell-bank'] }), network('wallet', { accountNumberType: 'app' })],
    coins: [usdt()],
  });
  let lists = full();
  const ROUTES = { '/business/channels': () => ({ channels: lists.channels }), '/business/networks': () => ({ networks: lists.networks }), '/business/channels/crypto': () => ({ channels: lists.coins }) };
  const serveLists = (faults = {}) => { stub.reset(); stub.always = ({ path }) => faults[path] ?? { body: ROUTES[path]() }; };
  const tables = { channels: prisma.providerChannel, networks: prisma.providerNetwork, assets: prisma.providerAsset };
  const everything = async () => JSON.stringify([await prisma.providerCatalogSync.findMany(), ...(await Promise.all(Object.values(tables).map((table) => table.findMany({ orderBy: { id: 'asc' } }))))]);
  const stored = async (providerId) => prisma.providerChannel.findUnique({ where: { provider_providerId: { provider, providerId } } });
  const syncedAt = async () => (await prisma.providerCatalogSync.findUnique({ where: { provider } }))?.syncedAt ?? null;
  const changesOf = (result) => (result.kind === 'applied' ? Object.fromEntries(Object.entries(result.changes).map(([name, c]) => [name, [c.created, c.changed, c.closed, c.unchanged].join()])) : result);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  try {
    // ---- Catalog.
    lists = { ...full(), channels: [] };
    serveLists();
    const emptyFirst = await catalog.sync();
    check('YC3 catalog: an empty list is refused on a first sync too, and leaves no sync time', same(emptyFirst, { kind: 'too-short', list: 'channels', received: 0, active: 0 }) && (await syncedAt()) === null, emptyFirst);

    lists = full();
    serveLists();
    const startedAt = new Date();
    const routesOf = () => prisma.tradeRoute.findMany({ orderBy: { id: 'asc' } });
    const routesBefore = await routesOf();
    const first = await catalog.sync();
    const momo = await stored('ug-buy-momo');
    const senegal = await stored('sn-buy-momo');
    const bankNetwork = await prisma.providerNetwork.findFirstOrThrow({ where: { providerId: 'ug-bank' } });
    const tether = await prisma.providerAsset.findFirstOrThrow({ where: { coin: 'USDT', network: 'TRC20' } });
    check('YC3 catalog: a first sync stores the three lists with amounts to the last digit (a max of 0 and an unstated one stay apart), leaves out what we do not trade, and says when',
      same(changesOf(first), { channels: '5,0,0,0', networks: '4,0,0,0', assets: '2,0,0,0' }) && momo.direction === 'BUY' && momo.paymentMethod === 'MOBILE_MONEY' && momo.active && momo.minAmount.toFixed() === '15000.12345678' && momo.maxAmount.isZero() && senegal.minAmount === null && senegal.maxAmount === null
      && bankNetwork.accountType === 'BANK_TRANSFER' && same(tether.limits, { buy: { UGX: { max: '50000000', min: '1000.5' } }, sell: {} }) && (await stored('ug-card')) === null && (await syncedAt()) >= startedAt && stub.requests.length === 3, { first: changesOf(first), momo, tether: tether.limits });
    check('YC3 catalog: the sync creates no route and turns none on', same(await routesOf(), routesBefore));

    const before = await stored('ug-buy-bank');
    lists = { channels: [...full().channels].reverse(), networks: [...full().networks].reverse().map((n) => ({ ...n, channelIds: [...n.channelIds].reverse() })), coins: full().coins };
    serveLists();
    const repeat = await catalog.sync();
    const after = await stored('ug-buy-bank');
    check('YC3 catalog: the same lists again, in another order, change nothing but the last-seen time', same(changesOf(repeat), { channels: '0,0,0,5', networks: '0,0,0,4', assets: '0,0,0,2' }) && after.id === before.id && +after.changedAt === +before.changedAt && after.lastSeenAt > before.lastSeenAt, changesOf(repeat));

    lists = full();
    lists.channels = lists.channels.filter((c) => c.id !== 'ug-buy-bank').map((c) => (c.id === 'ug-sell-bank' ? { ...c, status: 'inactive' } : c.id === 'ug-sell-momo' ? { ...c, apiStatus: 'inactive', min: 20000 } : c));
    serveLists();
    const closing = await catalog.sync();
    const gone = await stored('ug-buy-bank');
    check('YC3 catalog: a channel that disappears is kept and marked inactive; one that says inactive (either status) is closed and its new limits stored', same(changesOf(closing).channels, '0,2,1,2') && gone.id === before.id && !gone.active && +gone.lastSeenAt === +after.lastSeenAt && !(await stored('ug-sell-bank')).active && !(await stored('ug-sell-momo')).active && (await stored('ug-sell-momo')).minAmount.equals(20000), changesOf(closing));
    lists = full();
    serveLists();
    const returning = await catalog.sync();
    check('YC3 catalog: a channel that returns is active again on the same row', same(changesOf(returning).channels, '0,3,0,2') && (await stored('ug-buy-bank')).active && (await stored('ug-buy-bank')).id === before.id, changesOf(returning));

    // Refused lists. 5 usable channels, 4 networks and 2 assets are active now.
    const refused = [];
    const unchangedBy = async (name, change, expected) => {
      const was = await everything();
      lists = full();
      change?.();
      const result = await catalog.sync();
      refused.push({ name, ok: same(result, expected) && (await everything()) === was, result });
    };
    from = capturedLogs.length;
    serveLists();
    await unchangedBy('no channels', () => { lists.channels = []; }, { kind: 'too-short', list: 'channels', received: 0, active: 5 });
    await unchangedBy('no networks', () => { lists.networks = []; }, { kind: 'too-short', list: 'networks', received: 0, active: 4 });
    await unchangedBy('no coins', () => { lists.coins = []; }, { kind: 'too-short', list: 'assets', received: 0, active: 2 });
    await unchangedBy('under half the channels', () => { lists.channels = lists.channels.slice(0, 2); }, { kind: 'too-short', list: 'channels', received: 2, active: 5 });
    await unchangedBy('under half the networks, the other lists changed', () => { lists.networks = lists.networks.slice(0, 1); lists.channels[0].min = 99999; }, { kind: 'too-short', list: 'networks', received: 1, active: 4 });
    check('YC3 catalog: an empty list, or one under half of what is active, is refused as a whole, whichever of the three it is, and logged as an error', refused.every((r) => r.ok) && logsFrom(from, /^ERROR Yellow Card catalog not applied: it lists \d usable/).length === 5, refused.filter((r) => !r.ok));
    check('YC3 catalog: exactly half is accepted, one row less is not, and nothing at all never is', !isSuspiciouslyShort(5, 10) && isSuspiciouslyShort(4, 10) && !isSuspiciouslyShort(5, 9) && isSuspiciouslyShort(0, 0) && !isSuspiciouslyShort(1, 0));

    // Failures between the lists, malformed rows.
    refused.length = 0;
    for (const [path, list] of [['/business/channels', 'channels'], ['/business/networks', 'networks'], ['/business/channels/crypto', 'assets']]) {
      for (const fault of ['reset', 'json500', { status: 503, body: {} }, { status: 401, body: { code: 'AuthenticationError', message: 'x' } }, { body: {} }]) {
        serveLists({ [path]: fault });
        await unchangedBy(`${list} ${JSON.stringify(fault)}`, () => { lists.channels[0].min = 99999; lists.networks.pop(); }, { kind: 'no-answer', list });
      }
    }
    serveLists();
    await unchangedBy('a channel with a text amount', () => { lists.channels[0].min = '15000'; lists.channels[1].min = 99999; }, { kind: 'no-answer', list: 'channels' });
    await unchangedBy('a network without an id', () => { delete lists.networks[0].id; lists.channels[1].min = 99999; }, { kind: 'no-answer', list: 'networks' });
    check(`YC3 catalog: when any one list fails, is refused or is malformed, nothing of the other two is saved (${refused.length} cases)`, refused.every((r) => r.ok), refused.filter((r) => !r.ok));
    const writeFails = await (async () => {
      const was = await everything();
      lists = full();
      lists.channels[0].min = 99999;
      lists.coins[0].networks.BASE = { network: 'BASE', enabled: true, requiresMemo: false };
      await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_fail_assets() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'e2e: asset refused'; END $$`);
      await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_fail_assets BEFORE INSERT ON provider_assets FOR EACH ROW EXECUTE FUNCTION e2e_fail_assets()');
      const outcome = await catalog.sync().then((r) => r.kind, () => 'threw');
      await prisma.$executeRawUnsafe('DROP TRIGGER e2e_fail_assets ON provider_assets');
      await prisma.$executeRawUnsafe('DROP FUNCTION e2e_fail_assets()');
      return { outcome, kept: (await everything()) === was };
    })();
    check('YC3 catalog: a database failure on the last table undoes the first two and the sync time', writeFails.outcome === 'threw' && writeFails.kept, writeFails);

    from = capturedLogs.length;
    lists = full();
    lists.channels.push({ ...lists.channels[0] }, { ...lists.channels[3], min: 1 }, channel('bad-country', { country: 'UGA' }), channel('bad-range', { min: 10, max: 5 }), channel('too-fine', { min: 0.0000000000000000001 }));
    const doubled = await catalog.sync();
    check('YC3 catalog: the same row twice is one row; two versions of a row are trusted by neither, so that channel closes; rows we cannot store exactly are left out, with an error', doubled.kind === 'applied' && same(changesOf(doubled).channels, '0,0,1,4') && (await stored('ug-buy-bank')).active && !(await stored('ug-sell-momo')).active && (await prisma.providerChannel.count()) === 5 && logsFrom(from, /^ERROR Yellow Card catalog: 4 channels are contradictory/).length === 1, changesOf(doubled));

    // Two at once.
    lists = full();
    serveLists();
    const together = await Promise.all([catalog.sync(), catalog.sync(), catalog.sync()]);
    check('YC3 catalog: of three syncs at once one runs and the others do nothing', together.map((r) => r.kind).sort().join() === 'applied,busy,busy' && stub.requests.length === 3, { kinds: together.map((r) => r.kind), calls: stub.requests.length });
    const noLock = await Promise.all([1, 2, 3, 4].map(() => catalog.fetchAndApply('sandbox', false)));
    const rowsAfter = await prisma.providerChannel.count();
    await prisma.providerCatalogSync.update({ where: { provider }, data: { syncedAt: new Date(Date.now() + HOUR) } });
    const older = await catalog.fetchAndApply('sandbox', false);
    await prisma.providerCatalogSync.update({ where: { provider }, data: { syncedAt: new Date() } });
    check('YC3 catalog: should two ever overlap, rows are never doubled and the one that asked earlier is dropped', noLock.every((r) => ['applied', 'superseded'].includes(r.kind)) && noLock.some((r) => r.kind === 'applied') && rowsAfter === 5 && older.kind === 'superseded', { noLock: noLock.map((r) => r.kind), older, rowsAfter });
    await redis.set(`${process.env.REDIS_KEY_PREFIX}yellowcard:catalog-sync:lock`, 'someone', 'PX', 5_000);
    const held = await catalog.sync();
    await redis.del(`${process.env.REDIS_KEY_PREFIX}yellowcard:catalog-sync:lock`);
    check('YC3 catalog: while another instance holds the lease nothing is asked', held.kind === 'busy', held);

    // The ways out, and another environment.
    lists = { ...full(), channels: full().channels.slice(0, 2) };
    serveLists();
    const shorter = await catalog.sync({ acceptShorterLists: true });
    lists = { ...full(), channels: [] };
    const never = await catalog.sync({ acceptShorterLists: true });
    check('YC3 catalog: a shorter list is applied when a person has confirmed it; an empty one never is', shorter.kind === 'applied' && (await prisma.providerChannel.count({ where: { active: true } })) === 2 && never.kind === 'too-short', { shorter: changesOf(shorter), never });
    lists = full();
    await catalog.sync();
    await settings({ yellowcardEnvironment: 'production' });
    process.env.YELLOWCARD_ENVIRONMENT = 'production';
    lists = { ...full(), channels: [channel('live-1')] };
    const live = await catalog.sync();
    const liveRow = await prisma.providerCatalogSync.findUniqueOrThrow({ where: { provider } });
    check('YC3 catalog: after a change of environment the new catalog replaces the old one whole, however long it is, and is marked with its environment', live.kind === 'applied' && liveRow.environment === 'production' && (await prisma.providerChannel.findMany({ where: { active: true } })).map((c) => c.providerId).join() === 'live-1', changesOf(live));
    stub.always = async () => undefined;
    let flipped = false;
    stub.always = ({ path }) => { if (!flipped) { flipped = true; process.env.YELLOWCARD_ENVIRONMENT = 'sandbox'; } return { body: ROUTES[path]() }; };
    const wasLive = await everything();
    const midway = await catalog.sync();
    check('YC3 catalog: settings that change while the lists are fetched discard them', ['environment-changed', 'not-set-up'].includes(midway.kind) && (await everything()) === wasLive, midway);
    await settings({ yellowcardEnvironment: 'sandbox' });
    lists = full();
    serveLists();
    await catalog.sync();

    from = capturedLogs.length;
    await prisma.providerCatalogSync.update({ where: { provider }, data: { syncedAt: new Date(Date.now() - 61 * MINUTE) } });
    serveLists({ '/business/channels': 'json500' });
    await catalog.sync();
    check('YC3 catalog: a failed sync with a copy over an hour old is an error in the log', logsFrom(from, /^ERROR Yellow Card catalog is too old to trade on: last synced \d{4}-/).length === 1);

    // Through the real queue, emptied first: when the clock has passed a ten-minute mark the rates job is due too, and
    // this stub serves the catalog only.
    serveLists();
    await queue.empty();
    await queue.add('yellowcard.catalog.sync', {});
    await queue.resume();
    const viaQueue = await waitFor(async () => (Date.now() - +(await syncedAt()) < MINUTE), 8_000);
    await queue.pause();
    check('YC3 jobs: the queued job runs the catalog sync', viaQueue === true);

    // ---- Rates.
    await prisma.fiatCurrencyConfig.create({ data: { id: 'ug_ugx', country: 'Uganda', countryCode: 'UG', currencyName: 'UGX', currencyCode: 'UGX', symbol: 'USh', lang: 'en', phonePrefix: '+256', paymentMethods: ['bank_transfer', 'mobile_money'], minDeposit: 100, maxDeposit: 5_000_000, minWithdraw: 1000, maxWithdraw: 2_000_000 } });
    await prisma.fiatCurrencyConfig.create({ data: { id: 'zm_zmw', country: 'Zambia', countryCode: 'ZM', currencyName: 'ZMW', currencyCode: 'ZMW', symbol: 'K', lang: 'en', phonePrefix: '+260', paymentMethods: [], minDeposit: 1, maxDeposit: 5_000_000, minWithdraw: 1, maxWithdraw: 2_000_000, isActive: false } });
    let quotes;
    const rate = (code, locale, buy, sell, over = '') => `{"code":"${code}","locale":${JSON.stringify(locale)},"buy":${buy},"sell":${sell},"rateId":"${code}-USD","updatedAt":1765500000000${over}}`;
    const normal = () => ({ NGN: [rate('NGN', 'NG', 1600.5, 1580.25)], GHS: [rate('GHS', 'GH', 11.2, 11.1)], UGX: [rate('UGX', 'UG', '3700.123456789012345678', 3650)], XOF: [rate('XOF', 'SN', 572, 562), rate('XOF', 'CI', 570.5, 560.25), rate('XOF', 'BJ', 571, 561)] });
    const serveRates = () => { stub.reset(); stub.always = ({ url }) => { const code = new URL(url, 'http://x').searchParams.get('currency'); const rows = quotes[code]; return Array.isArray(rows) ? { body: `{"rates":[${rows.join()}]}` } : rows; }; };
    const storedRate = (currency) => prisma.exchangeRate.findUnique({ where: { currency } });
    const pairOf = async (currency) => { const row = await storedRate(currency); return row && `${row.buy.toFixed()}/${row.sell.toFixed()}`; };
    const at = (base, minutes) => () => new Date(base + minutes * MINUTE);
    const base = Date.now();
    quotes = normal();
    serveRates();
    const ran = await rates.sync(at(base, 0));
    const [ugx, xof, ngn] = await Promise.all(['UGX', 'XOF', 'NGN'].map(storedRate));
    check('YC3 rates: one request per currency of the active countries (not the inactive one), both sides stored exactly as sent, with the provider\'s time and ours',
      same(ran, { kind: 'ran', currencies: { GHS: 'updated', NGN: 'updated', UGX: 'updated', XOF: 'updated' } }) && stub.requests.length === 4 && ugx.buy.toFixed() === '3700.123456789012345678' && ugx.sell.equals(3650) && +ugx.syncedAt === base && +ugx.providerUpdatedAt === 1765500000000 && ngn.source === 'YELLOWCARD' && (await prisma.exchangeRate.count()) === 4, ran);
    const apiRate = await api('GET', '/rates/XOF');
    const apiList = await api('GET', '/rates');
    check('YC3 rates: two of our countries share XOF and one row: the first of them by country code, not a third country\'s; GET /rates keeps its shape', xof.locale === 'CI' && xof.sell.equals('560.25') && same(Object.keys(apiRate.body.data).sort(), ['baseCurrency', 'buy', 'currency', 'rateId', 'sell', 'source', 'syncedAt', 'usdToLocal']) && apiRate.body.data.usdToLocal === 560.25 && apiList.body.data.length === 4, { locale: xof.locale, body: apiRate.body });
    await prisma.exchangeRate.update({ where: { currency: 'XOF' }, data: { locale: 'SN' } });
    await rates.sync(at(base, 10));
    const sticky = (await storedRate('XOF')).locale;
    quotes.XOF = [rate('XOF', 'CI', 570.5, 560.25), rate('XOF', 'BJ', 571, 561)];
    await rates.sync(at(base, 20));
    const moved = (await storedRate('XOF')).locale;
    quotes.XOF = [rate('XOF', 'TG', 572, 562), rate('XOF', 'BJ', 571, 561)];
    await rates.sync(at(base, 21));
    check('YC3 rates: a shared rate stays with the country it is for while that is quoted, then goes to another of ours, then to the first of any', sticky === 'SN' && moved === 'CI' && (await storedRate('XOF')).locale === 'BJ', { sticky, moved });

    quotes = { ...normal(), NGN: [rate('NGN', 'NG', 0, 1581)], GHS: [], UGX: [rate('UGX', 'UG', 3701, 3651)], XOF: 'json500' };
    const missing = await rates.sync(at(base, 30));
    check('YC3 rates: a zero side, a currency that is not quoted and a lost answer leave their rates and times as they were; the others go on', same(missing.currencies, { GHS: 'not-quoted', NGN: 'not-quoted', UGX: 'updated', XOF: 'no-answer' }) && (await pairOf('NGN')) === '1600.5/1580.25' && +(await storedRate('NGN')).syncedAt === base + 21 * MINUTE && (await pairOf('UGX')) === '3701/3651', missing);
    const odd = [];
    for (const row of [rate('NGN', 'NG', -1, 1580), rate('NGN', 'NG', 1600, 0.001), rate('NGN', 'NG', 2000000, 2000000), rate('NGN', 'NG', '1600.1234567890123456789', 1580), rate('GHS', 'NG', 1600, 1580)]) { quotes = { ...normal(), NGN: [row] }; odd.push((await rates.sync(at(base, 31))).currencies.NGN); }
    check('YC3 rates: a negative side, one outside the bounds, one finer than we can store, or another currency\'s row is never stored', odd.every((o) => o === 'not-quoted' || o === 'no-answer') && (await pairOf('NGN')) === '1600.5/1580.25', odd);

    // A jump.
    from = capturedLogs.length;
    const jump = async (minutes, buy, sell) => { quotes = { ...normal(), NGN: [rate('NGN', 'NG', buy, sell)] }; return (await rates.sync(at(base, minutes))).currencies.NGN; };
    const edge = [await jump(40, 1760, 1738), await pairOf('NGN')]; // 9.06% and 9.07%
    await jump(41, 1600.5, 1580.25);
    const jumped = [await jump(50, 160.05, 158.025), await jump(60, 160.05, 158.025)];
    const afterGlitch = await jump(70, 1601, 1581);
    check('YC3 rates: a move under 10% is taken; a lost digit is held back, logged as an error, and forgotten when the next quote is normal again', edge.join() === 'updated,1760/1738' && jumped.join() === 'held,held' && afterGlitch === 'updated' && (await prisma.exchangeRateHold.count()) === 0 && logsFrom(from, /^ERROR Yellow Card's NGN rate is held back: buy 160\.05 sell 158\.025, stored buy 1600\.5/).length === 2, { edge, jumped, afterGlitch });
    const oneSide = await jump(75, 1601, 1300);
    await jump(76, 1601, 1581);
    const steps = [];
    for (const [minutes, buy] of [[80, 2400], [90, 2420], [100, 2500], [139, 2450], [140, 2460]]) steps.push(await jump(minutes, buy, buy - 20));
    check('YC3 rates: one side jumping is enough to hold; a real devaluation is held while it is new and taken once it has stayed an hour, so no rate freezes', oneSide === 'held' && steps.join() === 'held,held,held,held,updated' && (await pairOf('NGN')) === '2460/2440' && (await prisma.exchangeRateHold.count()) === 0, { oneSide, steps });
    const wandering = [];
    for (const [minutes, buy] of [[150, 1200], [180, 4800], [215, 1200], [216, 1210]]) wandering.push(await jump(minutes, buy, buy - 10));
    const twoSightings = await jump(290, 1200, 1190);
    check('YC3 rates: quotes that jump about start the wait again each time; an hour with too few sightings is not enough', wandering.join() === 'held,held,held,held' && twoSightings === 'updated', { wandering, twoSightings });
    await prisma.exchangeRate.deleteMany({ where: { currency: 'GHS' } });
    quotes = { ...normal(), GHS: [rate('GHS', 'GH', 20, 10)] };
    const newPair = [(await rates.sync(at(base, 300))).currencies.GHS, await pairOf('GHS')];
    quotes = normal();
    const older2 = (await rates.sync(at(base, 200))).currencies.NGN;
    check('YC3 rates: a first rate whose sides are far apart is held too; a run with an earlier time never overwrites a later rate', newPair[0] === 'held' && newPair[1] === null && ['superseded', 'held'].includes(older2), { newPair, older2 });
    const atOnce = await Promise.all([rates.sync(), rates.sync()]);
    check('YC3 rates: two runs at once: one works, the other does nothing', atOnce.map((r) => r.kind).sort().join() === 'busy,ran', atOnce.map((r) => r.kind));
    const zeroRow = await prisma.exchangeRate.create({ data: { currency: 'XAF', buy: '0', sell: '1' } }).then(() => 'stored', String);
    const halfRoute = await prisma.tradeRoute.create({ data: { countryCode: 'UG', direction: 'SELL', paymentMethod: 'MOBILE_MONEY', provider, minAmount: '5' } }).then(() => 'stored', String);
    const scopeless = await prisma.countryLaunchCheck.create({ data: { countryCode: 'UG', check: 'LIVE_TRADE', passed: true, evidence: 'x', recordedBy: 'x' } }).then(() => 'stored', String);
    const upsideDown = await prisma.providerChannel.create({ data: { provider, providerId: 'x', countryCode: 'UG', currency: 'UGX', direction: 'BUY', paymentMethod: 'BANK_TRANSFER', active: true, minAmount: '5', maxAmount: '4', settlement: 'manual', lastSeenAt: new Date(), changedAt: new Date() } }).then(() => 'stored', String);
    check('YC3 schema: the database refuses a zero rate, half a route limit, a live-trade check without its scope and an upside-down channel', /exchange_rates_positive_check/.test(zeroRow) && /trade_routes_limits_check/.test(halfRoute) && /country_launch_checks_shape_check/.test(scopeless) && /provider_channels_shape_check/.test(upsideDown), { zeroRow, halfRoute, scopeless, upsideDown });

    // ---- Limits.
    const own = (min, max, currency = 'UGX') => ({ currency, min: D(min), max: D(max) });
    const theirs = (min, max, currency = 'UGX') => ({ currency, min: min === null ? null : D(min), max: max === null ? null : D(max) });
    const limits = (mine, ...providers) => { const r = effectiveTradeLimits(mine, providers); return r.ok ? `${r.min.toFixed()}-${r.max.toFixed()} ${r.currency}` : r.reason; };
    const cases = [
      [limits(own(20000, 1000000), theirs(15000, 36000000)), '20000-1000000 UGX'], [limits(own(10000, 50000000), theirs(15000, 36000000)), '15000-36000000 UGX'], [limits(own(20000, 50000000), theirs(15000, 0)), '20000-50000000 UGX'],
      [limits(own(20000, 50000000), theirs(0, 0)), '20000-50000000 UGX'], [limits(own(10, 15000), theirs(15000, 0)), '15000-15000 UGX'], [limits(own(10, 14999), theirs(15000, 0)), 'no-amount-allowed'], [limits(own(40000000, 50000000), theirs(15000, 36000000)), 'no-amount-allowed'],
      [limits(own(10, 1000000), theirs('15000.01', '35999.99')), '15001-35999 UGX'], [limits(own('1.001', '9.999', 'ZMW'), theirs(0, 0, 'ZMW')), '1.01-9.99 ZMW'], [limits(own(10, 100), theirs('15.2', '15.8')), 'no-amount-allowed'],
      [limits(own(20000, 1000000), theirs(15000, 36000000), theirs(30000, 900000)), '30000-900000 UGX'], [limits(own(1, 9), theirs(1, 9, 'KES')), 'currencies-differ'], [limits(own(1, 9), theirs(null, 9)), 'provider-limits-unknown'], [limits(own(1, 9), theirs(1, null)), 'provider-limits-unknown'],
      [limits(own(1, 9, 'JPY'), theirs(1, 9, 'JPY')), 'unknown-currency'], [limits(own(9, 1), theirs(1, 9)), 'own-limits-invalid'], [limits(own(0, 1), theirs(1, 9)), 'own-limits-invalid'],
    ];
    check(`YC3 limits: the tighter of ours and theirs on each end, ours where their max is 0, ends rounded inwards to the currency, never two currencies (${cases.length} cases)`, cases.every(([is, expected]) => is === expected), cases.filter(([is, expected]) => is !== expected));

    // ---- Readiness, by its facts.
    const now = new Date();
    const scope = { countryCode: 'UG', direction: 'BUY', paymentMethod: 'MOBILE_MONEY' };
    const facts = (over = {}) => ({
      now, serverEnvironment: 'sandbox', catalog: { environment: 'sandbox', syncedAt: new Date(+now - 59 * MINUTE) }, channels: [{ providerId: 'c', currency: 'UGX', minAmount: D(15000), maxAmount: D(0) }], channelsWithNetwork: new Set(['c']),
      configs: [{ currencyCode: 'UGX', kycTiers: [{ level: 1, dailyLimitLocal: D(100), monthlyLimitLocal: D(1000) }] }], route: { minAmount: D(20000), maxAmount: D(1000000), currency: 'UGX' }, ratesSyncedAt: new Map([['UGX', new Date(+now - 59 * MINUTE)]]),
      sharedCoins: [{ limits: { buy: {}, sell: {} } }], missingCustomerFields: [], confirmed: new Set(['SMS_DELIVERY', 'IDENTITY_FLOW', 'REFUND_ROUTE', 'LIVE_TRADE']), ...over,
    });
    const codes = (over, where = scope) => readinessFailures(where, facts(over)).map((f) => `${f.item} ${f.code}${f.reason ? ` ${f.reason}` : ''}`).join('; ');
    const without = (...names) => ({ confirmed: new Set([...facts().confirmed].filter((name) => !names.includes(name))) });
    const tier = (daily, monthly) => ({ configs: [{ currencyCode: 'UGX', kycTiers: [{ level: 1, dailyLimitLocal: D(1), monthlyLimitLocal: D(1) }, { level: 2, dailyLimitLocal: daily && D(daily), monthlyLimitLocal: monthly && D(monthly) }] }] });
    const alone = [
      [codes({ catalog: null }), '1 catalog-stale'], [codes({ catalog: { environment: 'sandbox', syncedAt: new Date(+now - 61 * MINUTE) } }), '1 catalog-stale'], [codes({ catalog: { environment: 'production', syncedAt: now } }), '1 catalog-stale'],
      [codes({ channels: [], channelsWithNetwork: new Set() }), '1 channel-not-active'], [codes({ channelsWithNetwork: new Set() }), '1 network-not-active'],
      [codes({}, { ...scope, countryCode: 'US' }), '2 phone-rule-missing'], [codes(without('SMS_DELIVERY')), '2 sms-delivery-not-confirmed'],
      [codes({ configs: [] }), '3 country-config-missing'], [codes({ configs: [...facts().configs, ...facts().configs] }), '3 country-config-ambiguous'], [codes({ channels: [{ ...facts().channels[0], currency: 'USD' }] }), '3 country-config-currency-differs'],
      [codes({ configs: [{ currencyCode: 'UGX', kycTiers: [] }] }), '4 kyc-tiers-missing'], [codes(tier(null, 5)), '4 kyc-tier-limits-missing'], [codes(tier(5, null)), '4 kyc-tier-limits-missing'],
      [codes({ route: null }), '5 route-limits-missing'], [codes({ route: { minAmount: null, maxAmount: null, currency: null } }), '5 route-limits-missing'], [codes({ route: { minAmount: D(1), maxAmount: D(14999), currency: 'UGX' } }), '5 route-limits-unusable no-amount-allowed'],
      [codes({ route: { minAmount: D(1), maxAmount: D(9), currency: 'KES' } }), '5 route-limits-unusable currencies-differ'], [codes({ channels: [{ ...facts().channels[0], maxAmount: null }] }), '5 route-limits-unusable provider-limits-unknown'],
      [codes(without('IDENTITY_FLOW')), '6 identity-flow-not-confirmed'], [codes({ missingCustomerFields: ['address'] }), '7 customer-fields-unavailable'], [codes({ ratesSyncedAt: new Map() }), '8 exchange-rate-stale'], [codes({ ratesSyncedAt: new Map([['UGX', new Date(+now - 61 * MINUTE)]]) }), '8 exchange-rate-stale'],
      [codes({ sharedCoins: [] }), '9 no-shared-coin'], [codes({ sharedCoins: null }), '9 coin-list-unavailable'], [codes({ sharedCoins: [{ limits: { buy: { UGX: { min: '1000001' } }, sell: {} } }] }), '9 no-shared-coin'], [codes({ sharedCoins: [{ limits: { buy: { UGX: { min: 5 } } } }] }), '9 no-shared-coin'],
      [codes(without('REFUND_ROUTE')), '10 refund-route-not-confirmed'], [codes(without('LIVE_TRADE')), '11 live-trade-not-confirmed'],
    ];
    check(`YC3 readiness: each of the 11 items failing alone gives exactly its own failure (${alone.length} cases), and none gives an empty list`, codes({}) === '' && alone.every(([is, expected]) => is === expected), { ready: codes({}), wrong: alone.filter(([is, expected]) => is !== expected) });
    const selling = { ...scope, direction: 'SELL' };
    check('YC3 readiness: a sale needs no refund answer; a bank buy names no bank, but a bank payout needs one', codes(without('REFUND_ROUTE'), selling) === '' && codes({ channelsWithNetwork: new Set() }, { ...scope, paymentMethod: 'BANK_TRANSFER' }) === '' && codes({ channelsWithNetwork: new Set() }, { ...selling, paymentMethod: 'BANK_TRANSFER' }) === '1 network-not-active');
    check('YC3 networks: our chains map to Yellow Card\'s networks; BEP20 and chains that need a memo have none', yellowCardNetwork('Tron ') === 'TRC20' && yellowCardNetwork('ethereum') === 'ERC20' && ['bsc', 'ton', 'xlm', 'bitcoin', 'toString'].every((chain) => yellowCardNetwork(chain) === null));

    // ---- Readiness, from the database, and the trade path.
    lists = full();
    serveLists();
    await catalog.sync();
    await prisma.exchangeRate.updateMany({ data: { syncedAt: new Date() } });
    const UG = ['UG', 'BUY', 'BANK_TRANSFER'];
    const list = async (...args) => (await readiness.countryReadiness(...(args.length ? args : UG))).map((f) => f.code).join();
    const atStart = await list();
    const fieldsNow = (await readiness.countryReadiness(...UG)).find((f) => f.item === 7);
    check('YC3 readiness: a new country is closed for every reason at once; no field of the customer is missing (YC4)', atStart === 'sms-delivery-not-confirmed,kyc-tiers-missing,route-limits-missing,identity-flow-not-confirmed,refund-route-not-confirmed,live-trade-not-confirmed' && fieldsNow === undefined, { atStart, fieldsNow });

    await prisma.kycTierRule.create({ data: { fiatCurrencyConfigId: 'ug_ugx', level: 1, title: 'Tier 1', dailyLimitLocal: 10_000_000, monthlyLimitLocal: 100_000_000, requirements: [], documentTypes: [] } });
    const routeOn = { countryCode_direction_paymentMethod: { countryCode: 'UG', direction: 'BUY', paymentMethod: 'BANK_TRANSFER' } };
    await prisma.tradeRoute.create({ data: { countryCode: 'UG', direction: 'BUY', paymentMethod: 'BANK_TRANSFER', provider, minAmount: 20000, maxAmount: 1000000, currency: 'UGX' } });
    const record = (check_, over = {}) => readiness.recordLaunchCheck({ countryCode: 'ug', check: check_, passed: true, evidence: ' ticket 12 ', recordedBy: 'ops@tencoinx', ...over });
    await record('SMS_DELIVERY');
    await record('IDENTITY_FLOW');
    await record('REFUND_ROUTE', { paymentMethod: 'MOBILE_MONEY' });
    await record('LIVE_TRADE', { direction: 'SELL', paymentMethod: 'BANK_TRANSFER' });
    const otherScope = await list();
    await record('REFUND_ROUTE', { paymentMethod: 'BANK_TRANSFER' });
    await record('LIVE_TRADE', { direction: 'BUY', paymentMethod: 'BANK_TRANSFER' });
    const recorded = await list();
    const proof = await prisma.countryLaunchCheck.findFirstOrThrow({ where: { check: 'SMS_DELIVERY' } });
    await record('SMS_DELIVERY', { passed: false, evidence: 'codes stopped arriving' });
    const withdrawn = await list();
    await record('SMS_DELIVERY');
    const noProof = await record('SMS_DELIVERY', { evidence: '  ' }).then(() => 'stored', (error) => error.status);
    check('YC3 readiness: a confirmation counts only for its own country, direction and method, keeps who, when and the evidence, can be withdrawn, and needs evidence', otherScope === 'refund-route-not-confirmed,live-trade-not-confirmed' && recorded === '' && proof.evidence === 'ticket 12' && proof.recordedBy === 'ops@tencoinx' && proof.countryCode === 'UG' && proof.recordedAt instanceof Date
      && withdrawn === 'sms-delivery-not-confirmed' && noProof === 400 && (await prisma.countryLaunchCheck.count()) === 8, { otherScope, recorded, withdrawn, noProof });

    const placed = [];
    const other = { id: provider, name: 'Other', resolveNetwork: (chain) => chain.toUpperCase(), assertReady: async () => undefined,
      quoteBuy: async (input) => { placed.push('quote'); return { kind: 'indicative', fiatAmount: input.fiatAmount, cryptoAmount: D(3) }; },
      placeBuy: async (input) => { placed.push('buy'); return { reference: `OTH-${input.orderReference}`, orderReference: input.orderReference, providerTransactionId: randomUUID(), fiatAmount: input.fiatAmount, cryptoAmount: D(3), cryptoCurrency: 'USDT', providerFee: D(0), payment: { kind: 'BANK_TRANSFER', accountName: 'Other', accountNumber: '1', bankName: 'Other', amountExpected: '1', reference: '1' }, records: { settlementInfo: {}, fiatResponse: {}, tradeResponse: {} } }; } };
    const ama = await signUpAndIn('yc3ama', 'ug_ugx', { verifiedAs: 'E2E Tester' });
    const vault = get(dist('services/identity-vault/identity-vault.service').IdentityVault);
    await prisma.userProfile.update({ where: { userId: ama.userId }, data: { identityCountry: 'UG', identityVerifiedDob: '1990-05-14', identityType: 'ug-national-id', ...vault.seal(ama.userId, 'ug-national-id', 'CM90123YC3') } });
    const buy = async () => { await resetLimits(); return api('POST', '/crypto/buy', { token: ama.token, body: { idempotencyKey: randomUUID(), amount: 50000, token: 'USDT', network: 'tron', pin: PIN } }); };
    const closed = (r) => r.status === 400 && r.body.message === 'Buying crypto is not available in your country yet.';
    const fresh = () => readiness.recent.clear();
    await withPatched(registry, 'byId', new Map([...registry.byId, [provider, other]]), async () => {
      await prisma.tradeRoute.update({ where: routeOn, data: { enabled: true } });
      from = capturedLogs.length;
      await record('IDENTITY_FLOW', { passed: false });
      const notReady = await buy();
      check('YC3 trade path: a route that is on in a country that is not ready is refused with the usual 400, says why in the log, and the provider is not asked', closed(notReady) && placed.length === 0 && logsFrom(from, /^WARN Trade route UG\/BUY\/BANK_TRANSFER is enabled for YELLOW_CARD, but the country is not ready: trade refused \(6 identity-flow-not-confirmed\)/).length === 1, notReady.body);
      await record('IDENTITY_FLOW');
      {
        fresh();
        const ready = await list();
        await prisma.tradeRoute.update({ where: routeOn, data: { enabled: false } });
        const off = await buy();
        check('YC3 trade path: a ready country is still closed while its route is off', ready === '' && closed(off) && placed.length === 0, { ready, off: off.body });
        await prisma.tradeRoute.update({ where: routeOn, data: { enabled: true } });
        const open = await buy();
        check('YC3 trade path: only a ready country with its route on reaches the provider', open.status === 201 && placed.join() === 'buy', open.body);

        let reads = 0;
        const findChannels = prisma.providerChannel.findMany;
        prisma.providerChannel.findMany = (...args) => { reads += 1; return findChannels.apply(prisma.providerChannel, args); };
        fresh();
        await Promise.all([1, 2, 3, 4, 5].map(() => readiness.recentReadiness({ countryCode: 'UG', direction: 'BUY', paymentMethod: 'BANK_TRANSFER' })));
        prisma.providerChannel.findMany = findChannels;
        check('YC3 trade path: callers at the same moment share one readiness check', reads === 1, reads);

        const refusals = [];
        const refusesWhen = async (name, change, undo) => { await change(); fresh(); const r = await buy(); refusals.push([name, closed(r) ? 'closed' : r.status]); await undo(); };
        const sync = (data) => prisma.providerCatalogSync.update({ where: { provider }, data });
        await refusesWhen('stale catalog', () => sync({ syncedAt: new Date(Date.now() - 61 * MINUTE) }), () => sync({ syncedAt: new Date() }));
        await refusesWhen('catalog of another environment', () => sync({ environment: 'production' }), () => sync({ environment: 'sandbox' }));
        await refusesWhen('channel gone', () => prisma.providerChannel.updateMany({ where: { providerId: 'ug-buy-bank' }, data: { active: false } }), () => prisma.providerChannel.updateMany({ where: { providerId: 'ug-buy-bank' }, data: { active: true } }));
        await refusesWhen('coin off', () => prisma.providerAsset.updateMany({ where: { network: 'TRC20' }, data: { active: false } }), () => prisma.providerAsset.updateMany({ where: { network: 'TRC20' }, data: { active: true } }));
        await refusesWhen('coin may need a memo', () => prisma.providerAsset.updateMany({ where: { network: 'TRC20' }, data: { requiresMemo: null } }), () => prisma.providerAsset.updateMany({ where: { network: 'TRC20' }, data: { requiresMemo: false } }));
        const supported = chains.supportedTokens;
        await refusesWhen('OpenXSwitch lists no such coin', () => { chains.supportedTokens = async () => []; }, () => { chains.supportedTokens = supported; delete chains.supportedTokens; });
        await refusesWhen('OpenXSwitch list unavailable', () => { chains.supportedTokens = async () => { throw new Error('down'); }; }, () => { delete chains.supportedTokens; });
        check('YC3 trade path: a route that is on is refused as soon as the catalog is stale or foreign, its channel or coin is gone, or the coin list cannot confirm the coin', refusals.length === 7 && refusals.every(([, r]) => r === 'closed') && placed.join() === 'buy', refusals);
        fresh();
        const findSync = prisma.providerCatalogSync.findUnique;
        prisma.providerCatalogSync.findUnique = async () => { throw new Error('e2e: database down'); };
        const unknown = await buy();
        prisma.providerCatalogSync.findUnique = findSync;
        const back = await buy();
        check('YC3 trade path: when readiness cannot be worked out the trade is refused, and the failure is not remembered', unknown.status === 500 && back.status === 201 && placed.join() === 'buy,buy', { unknown: unknown.body, back: back.status });

        // YC4, B226: on a ready route the customer must be one Yellow Card can be told about.
        const people = [];
        const refusesPerson = async (name, data, message) => {
          const before = await prisma.userProfile.findUnique({ where: { userId: ama.userId } });
          await prisma.userProfile.update({ where: { userId: ama.userId }, data });
          const r = await buy();
          people.push([name, r.status === 400 && message.test(r.body.message) ? 'refused' : [r.status, r.body.message]]);
          await prisma.userProfile.update({ where: { userId: ama.userId }, data: Object.fromEntries(Object.keys(data).map((key) => [key, before[key]])) });
        };
        await refusesPerson('ID of another country', { identityCountry: 'KE' }, /different country/);
        await refusesPerson('ID of an unknown country', { identityCountry: null }, /contact support/);
        await refusesPerson('ambiguous birth date', { identityVerifiedDob: '05/06/1990' }, /contact support/);
        await refusesPerson('voter card', { identityType: 'ug-voters-card' }, /type of ID/);
        const recovered = await buy();
        check('YC4 trade path (B226): on a ready Yellow Card route, an ID of another or an unknown country, an unclear birth date and an unmapped ID type are each refused before the provider is asked', people.length === 4 && people.every(([, r]) => r === 'refused') && recovered.status === 201 && placed.join() === 'buy,buy,buy', { people, recovered: recovered.body });
      }
    });

    // Nigeria never asks.
    let asked = 0;
    const nina = await signUpAndIn('yc3nina', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const seen = await withPatched(readiness, 'countryReadiness', async () => { asked += 1; return []; }, () => withPatched(readiness, 'recentReadiness', async () => { asked += 1; return []; }, async () => { await resetLimits(); return api('POST', '/crypto/buy', { token: nina.token, body: { idempotencyKey: randomUUID(), amount: 5000, token: 'USDT', network: 'tron', pin: PIN } }); }));
    check('YC3 trade path: a Quidax route never asks about readiness', seen.status === 201 && asked === 0, { status: seen.status, asked });
    const leaked = capturedLogs.filter((line) => line.includes(STUB_API_KEY) || line.includes('YcHmacV1'));
    check('YC3 logs: no key or signature in any line; no request to the stub was badly signed', leaked.length === 0 && stub.badSignatures === 0, { leaked: leaked.length, bad: stub.badSignatures });
  } finally {
    delete client.connect;
    client.timing = timing;
    delete process.env.YELLOWCARD_ENVIRONMENT;
    await settings({ yellowcardEnvironment: null, yellowcardApiKey: settingsRow.yellowcardApiKey });
    await stub.close();
  }
}

module.exports = { yellowCardCatalogChecks };
