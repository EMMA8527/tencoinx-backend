'use strict';
/**
 * YC2: the Yellow Card client (src/services/yellowcard) against a local stub over real HTTP. The stub works out the
 * signature itself from the raw bytes it receives and answers 401 when it does not match. Nothing here can reach Yellow
 * Card: the client's host is swapped for the stub after the real environment check, and the e2e blocks all other hosts.
 */
const http = require('node:http');
const { createHash, createHmac, randomUUID } = require('node:crypto');

const API_KEY = 'yc-api-key-e2e-planted-77aa';

/** Planted personal data: none of it may ever be in a log. */
const PERSON = {
  customerUid: 'uid-e2e-1', name: 'Plantedname Okello', country: 'UG', phone: '+256700123987', email: 'planted.person@yc-e2e.example', address: '99 Planted Street, Kampala', dateOfBirth: '1990-05-14', idType: 'NATIONAL_ID', idNumber: 'CM90PLANTEDID77',
};
const ACCOUNT_NUMBER = '+256711222333';
const PLANTED = [API_KEY, PERSON.name, PERSON.phone, '256700123987', PERSON.email, PERSON.address, PERSON.dateOfBirth, '05/14/1990', PERSON.idNumber, ACCOUNT_NUMBER, '256711222333', 'PROVIDER-RAW-TEXT', 'YcHmacV1'];

function startStub(secretKey) {
  const stub = { requests: [], orders: new Map(), next: [], always: null, badSignatures: 0 };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const [path] = req.url.split('?');
      const timestamp = req.headers['x-yc-timestamp'];
      const signed = `${timestamp}${path}${req.method}${raw.length ? createHash('sha256').update(raw).digest('base64') : ''}`;
      const expected = `YcHmacV1 ${API_KEY}:${createHmac('sha256', secretKey).update(signed).digest('base64')}`;
      const text = raw.toString('utf8');
      const request = { method: req.method, url: req.url, path, text, body: text ? JSON.parse(text) : null, headers: req.headers };
      stub.requests.push(request);
      const reply = (status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
      if (req.headers.authorization !== expected || Math.abs(Date.now() - Date.parse(timestamp)) > 300_000) {
        stub.badSignatures += 1;
        return reply(401, { code: 'AuthenticationError', message: 'invalid apiKey signature combination' });
      }
      const answer = stub.next.shift() ?? stub.always;
      const planned = typeof answer === 'function' ? answer(request) : answer;
      if (planned === 'hang') return undefined;
      if (planned === 'drip') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"id":'); return undefined; }
      if (planned === 'reset') return req.socket.destroy();
      if (planned === 'html502') return reply(502, '<html>502 PROVIDER-RAW-TEXT</html>', 'text/html');
      if (planned === 'json500') return reply(500, { code: 'InternalServerError', message: `PROVIDER-RAW-TEXT ${PERSON.name} ${PERSON.idNumber}` });
      return reply(planned?.status ?? 200, planned?.body ?? {});
    });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      stub.origin = `http://127.0.0.1:${server.address().port}`;
      stub.close = () => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(done); });
      stub.reset = () => Object.assign(stub, { requests: [], next: [], always: null });
      resolve(stub);
    });
  });
}

const refusedBody = (code, message = `PROVIDER-RAW-TEXT for ${PERSON.name}, ${PERSON.phone}, ${PERSON.idNumber}`) => ({ code, message });

async function yellowCardChecks({ app, api, check, prisma, dist, Prisma, capturedLogs, blockedAttempts, secretKey }) {
  const D = (value) => new Prisma.Decimal(value);
  const { yellowCardHeaders } = dist('services/yellowcard/yellowcard-signature');
  const { parseExactJson, exactDecimal, jsonAmount, JsonNumber } = dist('services/yellowcard/yellowcard-json');
  const { resolveYellowCardConnection } = dist('services/yellowcard/yellowcard-environment');
  const { usDate } = dist('services/yellowcard/yellowcard-requests');
  const { toSequenceId, toOrderId, YELLOW_CARD_ERROR_STATUS } = dist('services/yellowcard/yellowcard.types');
  const { YellowCardService } = dist('services/yellowcard/yellowcard.service');
  const { ExchangeRateService } = dist('services/exchange-rate/exchange-rate.service');
  const service = app.get(YellowCardService, { strict: false });
  const logStart = capturedLogs.length;
  const brief = (value) => JSON.parse(JSON.stringify(value));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  check('YC2: nothing contacted Yellow Card at boot or in any earlier section', blockedAttempts.every((a) => !/yellowcard/i.test(a)), blockedAttempts);

  // ---- Signature. Expected values were worked out with openssl, not with this code.
  const sign = (method, path, body) => yellowCardHeaders({ apiKey: 'k', secretKey: 'test-secret', timestamp: '2026-12-13T10:00:00.000Z', method, path, body: body === undefined ? null : Buffer.from(body) }).Authorization;
  const utf8Body = '{"localAmount":1500.5,"name":"Héloïse"}';
  check('YC2 signature: without a body, with a UTF-8 body, and with a query string (left out) match openssl',
    sign('GET', '/business/channels') === 'YcHmacV1 k:ltnJXKQUfhu3vqgmb8UCfQksVvgEIppBuji6RSyrXT8=' && sign('GET', '/business/channels?country=UG') === sign('GET', '/business/channels')
    && sign('POST', '/business/receive/abc/accept') === 'YcHmacV1 k:SBvd+1f4ZqjCm0uxGGAllT4YAn+214jfP004+oicbbo=' && sign('POST', '/business/send', utf8Body) === 'YcHmacV1 k:EbcLbnJMw4fKaUT989p3fMowMcG0oFgY2HX+g417rF0=',
    [sign('GET', '/business/channels'), sign('POST', '/business/send', utf8Body)]);
  check('YC2 signature: another body, path, method or time gives another signature', new Set([sign('POST', '/business/send', utf8Body), sign('POST', '/business/send', `${utf8Body} `), sign('POST', '/business/receive', utf8Body), sign('POST', '/business/send'), sign('GET', '/business/send')]).size === 5);

  // ---- Numbers.
  const read = (text) => { const value = parseExactJson(text); return value instanceof JsonNumber ? exactDecimal(value)?.toFixed() ?? null : 'not a number'; };
  const exact = ['0', '48.36654808', '0.000000000000000001', '12345678901234567890.123456789012345678', '9007199254740993', '0.1000', '0.30000000000000004'];
  check('YC2 numbers read: every digit is kept, past what a double holds', exact.every((text) => D(read(text)).equals(text)) && read('9007199254740993') === '9007199254740993' && read('12345678901234567890.123456789012345678') === '12345678901234567890.123456789012345678' && read('1.5e-7') === '0.00000015' && read('2E3') === '2000', exact.map(read));
  check('YC2 numbers read: outside 20 digits before the point or 40 after it is refused, not cut, and a huge exponent costs nothing', ['123456789012345678901', '1e20', '1e400', '1e-41', `0.${'1'.repeat(41)}`, '1e999999999', `1${'0'.repeat(200)}`].every((text) => read(text) === null) && read('1e19') === '10000000000000000000' && read('1e-40') !== null);
  const writes = (text) => { const value = jsonAmount(D(text)); return value === null ? null : JSON.stringify({ a: value }).slice(5, -1); };
  check('YC2 numbers written: an amount a double holds exactly is written as itself', ['1500.5', '0.1', '100000', '48.36654808', '0.00000001', '999999999999.99', '9007199254740992'].every((text) => D(writes(text)).equals(text)), ['0.00000001', '999999999999.99'].map(writes));
  check('YC2 numbers written: an amount a double would change is refused, never rounded', ['9007199254740993', '0.123456789012345678', '12345678901234567890.1', '1.00000000000000001', '1e400', 'NaN', 'Infinity'].every((text) => jsonAmount(D(text)) === null));
  let seed = 20261213;
  const random = (below) => { // mulberry32, seeded: the same amounts on every run
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  const digits = (count) => Array.from({ length: count }, () => random(10)).join('');
  const broken = [];
  let sent = 0;
  let refusedWrites = 0;
  for (let i = 0; i < 20_000; i += 1) {
    const whole = digits(1 + random(20)).replace(/^0+(?=\d)/, '');
    const decimals = digits(random(19));
    const text = decimals ? `${whole}.${decimals}` : whole;
    if (!D(read(text)).equals(text)) broken.push(['read', text]);
    const written = writes(text);
    if (written === null) refusedWrites += 1;
    else {
      sent += 1;
      // What we write, read exactly, and what Yellow Card's JSON.parse makes of it, are both the amount.
      if (!D(written).equals(text) || !D(read(written)).equals(text) || !D(String(JSON.parse(written))).equals(text)) broken.push(['write', text, written]);
    }
    const significant = text.replace('.', '').replace(/^0+/, '').replace(/0+$/, '').length;
    if (written === null && significant <= 15) broken.push(['refused', text]);
  }
  check('YC2 numbers fuzz: 20,000 amounts are read exactly; each is written exactly or refused; none of 15 digits or fewer is refused', broken.length === 0 && sent > 2_000 && refusedWrites > 2_000, { broken: broken.slice(0, 3), sent, refusedWrites });

  // ---- Environment.
  const resolve = (keysEnvironment, serverEnvironment, keys = {}) => { const r = resolveYellowCardConnection({ keysEnvironment, serverEnvironment, apiKey: 'k', secretKey: 's', ...keys }); return r.ok ? r.connection.origin : r.problem; };
  const table = [
    [['', 'sandbox'], 'keys-environment-not-set'], [['', ''], 'keys-environment-not-set'], [['staging', 'staging'], 'keys-environment-unknown'], [['Sandbox', 'sandbox'], 'keys-environment-unknown'], [['toString', 'toString'], 'keys-environment-unknown'],
    [['https://evil.example', 'production'], 'keys-environment-unknown'], [['sandbox', ''], 'server-environment-not-set'], [['production', ''], 'server-environment-not-set'], [['production', 'true'], 'server-environment-unknown'],
    [['production', 'sandbox'], 'environments-differ'], [['sandbox', 'production'], 'environments-differ'], [['sandbox', 'sandbox', { apiKey: '' }], 'keys-not-set'], [['sandbox', 'sandbox', { secretKey: '' }], 'keys-not-set'], [['sandbox', 'sandbox', { production: true }], 'sandbox-in-production'],
    [['sandbox', 'sandbox'], 'https://sandbox.api.yellowcard.io'], [['production', 'production'], 'https://api.yellowcard.io'],
  ];
  const wrong = table.filter(([input, expected]) => resolve(...input) !== expected).map(([input]) => [input, resolve(...input)]);
  check('YC2 environment: missing, unknown or differing settings give no connection; only both words the same do, and the host follows from them', wrong.length === 0, wrong);

  const { key: settingsKey, yellowcardApiKey: oldApiKey } = await prisma.platformSetting.findFirstOrThrow();
  const settings = (data) => prisma.platformSetting.update({ where: { key: settingsKey }, data });
  await settings({ yellowcardApiKey: API_KEY });
  const stub = await startStub(secretKey);
  const connect = Object.getPrototypeOf(service).connect;
  const timing = service.timing;
  const id = '1239227d-f33a-4d7a-8520-0a0cf41988fb';
  const orderId = toOrderId(id);
  const outcome = async (run) => { try { return await run(); } catch (error) { return { threw: error.constructor.name, status: error.getStatus?.(), problem: error.problem, message: error.message }; } };

  const receiveInput = (over = {}) => ({
    sequenceId: toSequenceId(randomUUID()), customer: PERSON, country: 'UG', currency: 'UGX', forceAccept: false, localAmount: D('100000.55'),
    payFrom: { method: 'momo', phone: PERSON.phone, networkId: 'net-mtn' }, settlement: { walletAddress: 'TCustomerWallet', coin: 'USDT', network: 'TRC20' }, ...over,
  });
  const sendInput = (over = {}) => ({
    sequenceId: toSequenceId(randomUUID()), customer: PERSON, country: 'UG', currency: 'UGX', forceAccept: false,
    payTo: { method: 'momo', accountName: PERSON.name, accountNumber: ACCOUNT_NUMBER, networkId: 'net-mtn' },
    settlement: { coin: 'USDT', network: 'TRC20', cryptoAmount: D('20.123456'), refundAddress: 'TCustomerRefund' }, ...over,
  });
  /** As the direct-settlement guide shows an order; raw text, so the stub decides every digit. */
  const orderText = (over = {}) => `{"id":"${over.id ?? id}","sequenceId":"${over.sequenceId ?? 'x'}","status":${JSON.stringify(over.status ?? 'pending_approval')},"currency":"UGX","country":"UG","amount":26.50,"convertedAmount":100000.55,"rate":3773.6056603773584906,"serviceFeeAmountUSD":0.5,"serviceFeeAmountLocal":1886.8,"partnerFeeAmountLocal":0,"directSettlement":true,"forceAccept":false,"customerUID":"uid-e2e-1","createdAt":"2026-12-13T10:00:00.000Z","expiresAt":"2026-12-13T10:10:00.000Z","reference":"JJ1","recipient":{"name":"${PERSON.name}","idNumber":"${PERSON.idNumber}"},"sender":{"name":"${PERSON.name}","dob":"05/14/1990"},"bankInfo":{"name":"PAGA","accountNumber":"4550440202","accountName":"YC"},"destination":{"accountName":"${PERSON.name}","accountNumber":"${ACCOUNT_NUMBER}","accountType":"momo","networkId":"net-mtn"},"settlementInfo":{"cryptoCurrency":"USDT","cryptoNetwork":"TRC20","cryptoAmount":26.123456789012345678,"walletAddress":"TYellowCard","cryptoUSDRate":1,"expiresAt":"2026-12-13T13:00:00.000Z"${over.settlement ?? ''}}${over.extra ?? ''}}`;
  const orderAnswer = (over = {}) => ({ status: over.httpStatus ?? 200, body: orderText(over) });
  const echo = (over = {}) => (request) => orderAnswer({ sequenceId: request.body?.sequenceId, httpStatus: 201, ...over });

  try {
    // Refused before a request, through the real settings, with the real hosts (the e2e would record any attempt).
    const blocked = blockedAttempts.length;
    const closed = [];
    for (const [stored, server] of [[null, 'sandbox'], ['staging', 'sandbox'], ['sandbox', undefined], ['production', undefined], ['production', 'sandbox'], ['sandbox', 'production'], ['production', 'prod']]) {
      await settings({ yellowcardEnvironment: stored });
      if (server === undefined) delete process.env.YELLOWCARD_ENVIRONMENT; else process.env.YELLOWCARD_ENVIRONMENT = server;
      for (const run of [() => service.rates('NGN'), () => service.submitReceive(receiveInput()), () => service.getSend(orderId)]) closed.push(await outcome(run));
    }
    check('YC2 environment: each of 7 unsafe settings is a 503 for reads, orders and lookups, with a neutral message and no request; production keys are refused where the server does not say production',
      closed.length === 21 && closed.every((r) => r.threw === 'YellowCardUnavailableException' && r.status === 503 && !/yellow|key|environment/i.test(r.message)) && blockedAttempts.length === blocked, { closed: closed.slice(0, 3), attempts: blockedAttempts.slice(blocked) });
    await settings({ yellowcardEnvironment: 'production' });
    process.env.YELLOWCARD_ENVIRONMENT = 'production';
    const live = await connect.call(service); // only resolved, never called
    await settings({ yellowcardEnvironment: 'sandbox' });
    process.env.YELLOWCARD_ENVIRONMENT = 'sandbox';
    const sandbox = await connect.call(service);
    check('YC2 environment: with both words the same, the client resolves to that host and the stored keys', live.origin === 'https://api.yellowcard.io' && sandbox.origin === 'https://sandbox.api.yellowcard.io' && sandbox.apiKey === API_KEY && blockedAttempts.length === blocked);

    service.connect = async () => ({ ...(await connect.call(service)), origin: stub.origin });
    // Short only where the stub is told never to finish: on a busy machine an answer can take longer than that, and the
    // client then rightly asks again, which the checks that count requests read as a fault.
    const stalls = () => [stub.always, ...stub.next].some((answer) => answer === 'hang' || answer === 'drip' || answer?.stalls);
    const limit = () => (stalls() ? 200 : 5_000);
    service.timing = { get readTimeoutMs() { return limit(); }, get orderTimeoutMs() { return limit(); }, readRetryDelaysMs: [5, 10] };

    // ---- Reads.
    const channelRow = { id: 'ch-1', rampType: 'deposit', channelType: 'momo', country: 'UG', currency: 'UGX', status: 'active', apiStatus: 'active', min: 15000, max: 0, settlementType: 'instant', estimatedSettlementTime: 300 };
    const quoteInput = { direction: 'buy', currency: 'UGX', coin: 'USDT', network: 'TRC20', channelId: 'ch-1', localAmount: D('100000') };
    const quoteRow = { currency: 'UGX', coin: 'USDT', network: 'TRC20', channelId: 'ch-1', transactionType: 'Buy', rateLocal: 3773.6, localAmount: 100000, cryptoReceived: 26.1, networkFeeLocal: 400, expireAt: '2026-04-12T09:20:30.000Z' };
    const reads = {
      channels: { run: () => service.channels('UG'), url: 'GET /business/channels?country=UG', good: { channels: [channelRow, { ...channelRow, id: 'ch-2', rampType: 'withdraw', channelType: 'p2p', apiStatus: 'inactive', max: 5 }] }, bad: { channels: [{ ...channelRow, min: '15000' }] },
        expect: (v) => v.length === 2 && v[0].direction === 'buy' && v[0].active && v[0].min.equals(15000) && v[0].max.equals(0) && v[1].direction === 'sell' && v[1].method === 'other' && !v[1].active },
      networks: { run: () => service.networks({ country: 'UG', channelId: 'ch-1' }), url: 'GET /business/networks?country=UG&channelId=ch-1', good: { networks: [{ id: 'n1', name: 'MTN', country: 'UG', code: 'MTN', accountNumberType: 'phone', status: 'active', channelIds: ['ch-1'] }] }, bad: { networks: [{ id: 7, name: 'MTN', status: 'active' }] },
        expect: (v) => v[0].id === 'n1' && v[0].active && v[0].accountType === 'phone' && same(v[0].channelIds, ['ch-1']) },
      cryptoChannels: { run: () => service.cryptoChannels(), url: 'GET /business/channels/crypto', good: { channels: [{ id: 'usdt', code: 'USDT', enabled: true, networks: { TRC20: { network: 'TRC20', enabled: true, requiresMemo: false }, XLM: { enabled: true } }, buyMinLocal: { UGX: 1000.5 } }] }, bad: { channels: [{ code: 'USDT', enabled: true, networks: [], buyMinLocal: { UGX: 'x' } }] },
        expect: (v) => v[0].active && v[0].networks.length === 2 && v[0].networks[0].requiresMemo === false && v[0].networks[1].requiresMemo === null && v[0].networks[1].code === 'XLM' && v[0].buyMin.get('UGX').equals('1000.5') && v[0].sellMax.size === 0 },
      rates: { run: () => service.rates('ngn'), url: 'GET /business/rates?currency=NGN', good: { rates: [{ buy: 1600.25, sell: 1550.5, locale: 'NG', rateId: 'naira', code: 'NGN', updatedAt: 1707818937000 }, { buy: 1, sell: 2, code: 'NGN', updatedAt: '2021-12-30T09:13:54.544Z' }] }, bad: { rates: [{ buy: '1600', sell: 1550, code: 'NGN' }] },
        expect: (v) => v[0].buy.equals('1600.25') && v[0].updatedAt.getTime() === 1707818937000 && v[1].updatedAt.toISOString() === '2021-12-30T09:13:54.544Z' && v[1].locale === null },
      feeConfig: { run: () => service.feeConfig({ direction: 'sell', country: 'UG', currency: 'UGX', method: 'momo' }), url: 'POST /business/fees/get-config', sends: { txType: 'send', country: 'UG', currency: 'UGX', channelType: 'momo', directSettlement: true }, good: { serviceFee: { feePercentage: 1.5, minFeeLocal: 100, tieredFees: [{ minAmount: 0, maxAmount: 10, feeLocal: 1 }] } }, bad: {},
        expect: (v) => v.service.percentage.equals('1.5') && v.service.tiers.length === 1 && v.partner === null },
      quote: { run: () => service.quote(quoteInput), url: 'POST /business/api/quote', sends: { currency: 'UGX', coin: 'USDT', network: 'TRC20', channelId: 'ch-1', transactionType: 'Buy', localAmount: 100000 }, good: quoteRow, bad: { ...quoteRow, rateLocal: 0 }, other: { ...quoteRow, transactionType: 'Sell' },
        expect: (v) => v.rate.equals('3773.6') && v.cryptoReceived.equals('26.1') && v.fees.network.local.equals(400) && v.fees.partner.usd === null && v.expiresAt instanceof Date },
      resolveBank: { run: () => service.resolveBank({ accountNumber: '0123456789', networkId: 'n1' }), url: 'POST /business/details/bank', sends: { accountNumber: '0123456789', networkId: 'n1' }, good: { accountNumber: '0123456789', accountName: PERSON.name, accountBank: 'First Bank' }, bad: { accountNumber: '0123456789' }, other: { accountNumber: '9999999999', accountName: 'X' },
        expect: (v) => v.accountName === PERSON.name && v.bankName === 'First Bank' },
      resolveMomo: { run: () => service.resolveMomo(PERSON.phone), url: 'POST /business/details/momo', sends: { accountNumber: PERSON.phone }, good: { accountNumber: PERSON.phone, network: 'MTN' }, bad: { accountNumber: PERSON.phone, network: 5 }, other: { accountNumber: '+256700000000', network: 'MTN' },
        expect: (v) => same(v, { network: 'MTN' }) },
      account: { run: () => service.account(), url: 'GET /business/account', good: { accounts: [{ available: -5230.75, currency: 'USD', currencyType: 'fiat' }] }, bad: { accounts: [{ currency: 'USD' }] },
        expect: (v) => v[0].available.equals('-5230.75') && v[0].currency === 'USD' },
    };
    const readProblems = [];
    const expectRead = (name, what, ok, detail) => { if (!ok) readProblems.push([name, what, brief(detail ?? null), stub.requests.map((r) => `${r.method} ${r.url}`)]); };
    for (const [name, spec] of Object.entries(reads)) {
      stub.reset();
      stub.next = [{ body: spec.good }];
      const good = await spec.run();
      const [request] = stub.requests;
      expectRead(name, 'ok', good.kind === 'ok' && spec.expect(good.value) && stub.requests.length === 1 && `${request.method} ${request.url}` === spec.url && same(request.body, spec.sends ?? null), { good, request });

      for (const body of [spec.bad, [], 'null', '"text"', '{"cut":', '<html>']) {
        stub.reset();
        stub.next = [{ body }];
        const result = await spec.run();
        expectRead(name, `malformed ${JSON.stringify(body).slice(0, 40)}`, result.kind === 'unclear' && result.reason === 'unreadable-answer' && stub.requests.length === 1, result);
      }
      if (spec.other) {
        stub.reset();
        stub.next = [{ body: spec.other }];
        const result = await spec.run();
        expectRead(name, 'about something else', result.kind === 'unclear' && result.reason === 'answer-for-another-order', result);
      }
      for (const [fault, reason] of [['hang', 'timeout'], ['drip', 'timeout'], ['reset', 'network'], ['html502', 'unexpected-answer'], ['json500', 'unexpected-answer'], [{ status: 429, body: refusedBody('TooMany') }, 'unexpected-answer']]) {
        stub.reset();
        stub.always = fault;
        const result = await spec.run();
        expectRead(name, `${JSON.stringify(fault)} three times`, result.kind === 'unclear' && result.reason === reason && stub.requests.length === 3, { result, calls: stub.requests.length });
      }
      stub.reset();
      stub.next = ['reset', 'json500', { body: spec.good }];
      const recovered = await spec.run();
      expectRead(name, 'recovers on the third try', recovered.kind === 'ok' && stub.requests.length === 3, recovered);
      for (const [status, code, refused] of [[401, 'AuthenticationError', true], [403, 'PermissionError', true], [400, 'ValidationError', true], [400, 'ResolveAccountError', true], [400, 'SomethingNew', false], [404, 'NotFoundError', false], [403, 'ValidationError', false], [302, 'ValidationError', false]]) {
        stub.reset();
        stub.always = { status, body: refusedBody(code) };
        const result = await spec.run();
        expectRead(name, `${status} ${code}`, stub.requests.length === 1 && (refused ? same(result, { kind: 'refused', refusal: { by: 'yellow-card', code } }) : result.kind === 'unclear' && result.httpStatus === status), result);
      }
    }
    check(`YC2 reads: all ${Object.keys(reads).length} ask the documented route and read the answer; a wrong type, a missing field, HTML or cut JSON is unclear; a lost or 5xx answer is tried 3 times in all; documented refusals once`, readProblems.length === 0 && stub.badSignatures === 0, { bad: stub.badSignatures, problems: readProblems.slice(0, 4) });

    // ---- Placing orders.
    stub.reset();
    stub.always = echo({ status: 'pending_approval' });
    const buyInput = receiveInput();
    const bought = await service.submitReceive(buyInput);
    const buyRequest = stub.requests[0];
    check('YC2 submitReceive: the documented body, amounts as exact JSON numbers, MM/DD/YYYY, direct settlement, our sequenceId; exactly one request',
      stub.requests.length === 1 && buyRequest.method === 'POST' && buyRequest.url === '/business/receive' && buyRequest.headers['content-type'] === 'application/json' && buyRequest.text.includes('"localAmount":100000.55,')
      && same(buyRequest.body, { sequenceId: buyInput.sequenceId, country: 'UG', currency: 'UGX', customerType: 'retail', customerUID: 'uid-e2e-1', forceAccept: false, directSettlement: true, channelType: 'momo', localAmount: 100000.55,
        recipient: { name: PERSON.name, country: 'UG', phone: PERSON.phone, email: PERSON.email, address: PERSON.address, dob: '05/14/1990', idType: PERSON.idType, idNumber: PERSON.idNumber },
        source: { accountType: 'momo', accountNumber: PERSON.phone, networkId: 'net-mtn' }, settlementInfo: { cryptoCurrency: 'USDT', cryptoNetwork: 'TRC20', walletAddress: 'TCustomerWallet' } }), buyRequest.body);
    const order = bought.order;
    check('YC2 submitReceive: the order comes back typed, its amounts to the last digit, without the customer\'s details',
      bought.kind === 'placed' && order.side === 'receive' && order.id === id && order.status === 'pending_approval' && order.localAmount.equals('100000.55') && order.rate.toFixed() === '3773.6056603773584906' && order.settlement.cryptoAmount.toFixed() === '26.123456789012345678'
      && order.fees.partner.local.equals(0) && order.fees.partner.usd === null && order.payment.accountNumber === '4550440202' && order.expiresAt.toISOString() === '2026-12-13T10:10:00.000Z' && order.settlement.expiresAt.toISOString() === '2026-12-13T13:00:00.000Z' && !JSON.stringify(bought).includes('Planted') && !JSON.stringify(bought).includes('PLANTED'), brief(bought));
    stub.reset();
    stub.always = echo({ status: 'a_new_word', extra: ',"errorCode":"NEW_CODE","settlementStatus":"settlement_complete","totalCryptoReceived":20.1' });
    const sellInput = sendInput();
    const sold = await service.submitSend(sellInput);
    const sellRequest = stub.requests[0];
    check('YC2 submitSend: the documented body with the exact crypto amount and the refund address; a status or error code we do not know is kept as unrecognised, not an error',
      stub.requests.length === 1 && sellRequest.url === '/business/send' && same(sellRequest.body.settlementInfo, { cryptoCurrency: 'USDT', cryptoNetwork: 'TRC20', cryptoAmount: 20.123456, refundAddress: 'TCustomerRefund' }) && same(sellRequest.body.destination, { accountType: 'momo', accountName: PERSON.name, accountNumber: ACCOUNT_NUMBER, networkId: 'net-mtn' }) && sellRequest.body.reason === 'other' && sellRequest.body.sender.dob === '05/14/1990' && !('localAmount' in sellRequest.body) && !('amount' in sellRequest.body)
      && sold.kind === 'placed' && sold.order.status === 'unrecognised' && sold.order.rawStatus === 'a_new_word' && sold.order.errorCode === 'unrecognised' && sold.order.settlementStatus === 'settlement_complete' && sold.order.cryptoReceived.equals('20.1') && sold.order.payTo.accountNumber === ACCOUNT_NUMBER, { body: sellRequest.body, sold: brief(sold) });

    const places = { submitReceive: () => service.submitReceive(receiveInput()), submitSend: () => service.submitSend(sendInput()) };
    const actions = Object.fromEntries(['acceptReceive', 'denyReceive', 'cancelReceive', 'refundReceive', 'acceptSend', 'denySend'].map((name) => [name, () => service[name](orderId)]));
    const actionPath = { acceptReceive: 'receive/*/accept', denyReceive: 'receive/*/deny', cancelReceive: 'receive/*/cancel', refundReceive: 'receive/*/refund', acceptSend: 'send/*/accept', denySend: 'send/*/deny' };
    const orderProblems = [];
    const expectOrder = (name, what, ok, detail) => { if (!ok) orderProblems.push([name, what, brief(detail ?? null)]); };
    const once = async (run, answer) => { stub.reset(); stub.always = answer; const result = await run(); return { result, calls: stub.requests.length }; };
    const badOrders = { 'amount as text': { extra: ',"amount":"26.5"' }, 'negative amount': { extra: ',"convertedAmount":-1' }, 'amount past the limits': { settlement: ',"cryptoAmount":1e30' }, 'status not a text': { status: 7 }, 'id that is a path': { id: '../../x' }, 'date without meaning': { extra: ',"expiresAt":"soon"' } };
    const unclearAnswers = [['hang', 'timeout'], ['drip', 'timeout'], ['reset', 'network'], ['html502', 'unexpected-answer'], ['json500', 'unexpected-answer'],
      ...[[400, 'SomethingNew'], [400, 'NotFoundError'], [404, 'NotFoundError'], [409, 'ValidationError'], [422, 'ValidationError'], [429, 'ValidationError'], [500, 'ValidationError'], [503, 'PaymentValidationError'], [307, 'ValidationError'], [421, 'ValidationError'], [401, 'PaymentValidationError']].map(([status, code]) => [{ status, body: refusedBody(code) }, 'unexpected-answer']),
      [{ status: 400, body: '<html>400</html>' }, 'unexpected-answer'], [{ status: 401, body: '' }, 'unexpected-answer'], [{ status: 200, body: '<html>ok</html>' }, 'unreadable-answer'], [{ status: 201, body: '{}' }, 'unreadable-answer'], [{ status: 200, body: refusedBody('PaymentValidationError') }, 'unreadable-answer'], [{ status: 204, body: '' }, 'unexpected-answer']];
    for (const [name, run] of Object.entries({ ...places, ...actions })) {
      const placing = name in places;
      const sequence = placing ? {} : { sequenceId: 'any' };
      for (const [answer, reason] of unclearAnswers) {
        const { result, calls } = await once(run, answer);
        expectOrder(name, JSON.stringify(answer).slice(0, 60), result.kind === 'unclear' && result.reason === reason && calls === 1, { result, calls });
      }
      for (const [what, over] of Object.entries(badOrders)) {
        const { result, calls } = await once(run, echo({ ...sequence, ...over }));
        expectOrder(name, what, result.kind === 'unclear' && result.reason === 'unreadable-answer' && calls === 1, result);
      }
      const other = await once(run, orderAnswer(placing ? { sequenceId: randomUUID() } : { id: randomUUID() }));
      expectOrder(name, 'another order', other.result.kind === 'unclear' && other.result.reason === 'answer-for-another-order' && other.calls === 1, other.result);
      const good = await once(run, echo(sequence));
      expectOrder(name, 'good', good.result.kind === (placing ? 'placed' : 'done') && good.calls === 1, good.result);
      if (!placing) expectOrder(name, 'route', stub.requests[0].url === `/business/${actionPath[name].replace('*', id)}` && stub.requests[0].method === 'POST' && stub.requests[0].text === '', stub.requests[0]);
      // Refusals: exactly the documented codes for this call, each only with its documented status.
      const definite = placing ? ['AuthenticationError', 'PermissionError', 'ValidationError', 'PaymentValidationError', 'InvalidPhoneNumberFormat'] : ['AuthenticationError', 'PermissionError', 'ValidationError', 'PaymentValidationError', 'PaymentExpired', 'PaymentInvalidState', 'PaymentNotFound', 'CollectionNotFoundError'];
      for (const [code, status] of Object.entries(YELLOW_CARD_ERROR_STATUS)) {
        const { result, calls } = await once(run, { status, body: refusedBody(code) });
        expectOrder(name, `${status} ${code}`, calls === 1 && (definite.includes(code) ? same(result, { kind: 'refused', refusal: { by: 'yellow-card', code } }) : result.kind === 'unclear'), result);
      }
    }
    check('YC2 orders: for all 8 order calls, a timeout, a cut connection, 5xx, HTML, an undocumented status or code, a malformed order or another order is unclear; only a documented code with its own status is a refusal', orderProblems.length === 0 && stub.badSignatures === 0, { bad: stub.badSignatures, problems: orderProblems.slice(0, 4) });
    const duplicates = [];
    for (const run of Object.values(places)) for (const message of ['sequenceId has been used', 'Duplicate request', 'Payment already exists']) duplicates.push((await once(run, { status: 400, body: refusedBody('PaymentValidationError', message) })).result);
    check('YC2 orders: a 400 that speaks of a sequenceId or a duplicate is unclear, not "nothing exists"', duplicates.length === 6 && duplicates.every((r) => r.kind === 'unclear' && r.reason === 'possible-duplicate'), duplicates);

    // The server took the order, and the answer was lost.
    const taken = new Map();
    const keep = (request) => { taken.set(request.body.sequenceId, orderText({ sequenceId: request.body.sequenceId, status: 'process' })); return 'hang'; };
    keep.stalls = true;
    const lost = [];
    for (const [submit, input, find] of [['submitReceive', receiveInput(), 'getReceiveBySequenceId'], ['submitSend', sendInput(), 'getSendBySequenceId']]) {
      const placed = await once(() => service[submit](input), keep);
      const sentOnce = placed.calls;
      const found = await once(() => service[find](input.sequenceId), (request) => ({ body: taken.get(request.path.split('/').pop()) }));
      lost.push([placed.result.kind, placed.result.reason, sentOnce, found.result.kind, found.result.order?.status, stub.requests[0].url.replace(input.sequenceId, '*')]);
    }
    check('YC2 orders: a timeout after the server took the order is unclear and never sent again; the lookup by sequenceId then finds it', same(lost, [['unclear', 'timeout', 1, 'found', 'process', '/business/receive/sequence-id/*'], ['unclear', 'timeout', 1, 'found', 'process', '/business/send/sequence-id/*']]) && taken.size === 2, lost);

    // ---- Lookups.
    const sequenceId = toSequenceId(randomUUID());
    const lookups = { getReceive: () => service.getReceive(orderId), getSend: () => service.getSend(orderId), getReceiveBySequenceId: () => service.getReceiveBySequenceId(sequenceId), getSendBySequenceId: () => service.getSendBySequenceId(sequenceId) };
    const lookupProblems = [];
    for (const [name, run] of Object.entries(lookups)) {
      const expectLookup = (what, ok, detail) => { if (!ok) lookupProblems.push([name, what, brief(detail)]); };
      const found = await once(run, orderAnswer({ sequenceId }));
      expectLookup('found', found.result.kind === 'found' && found.calls === 1, found);
      const foreign = await once(run, orderAnswer({ sequenceId: randomUUID(), id: randomUUID() }));
      expectLookup('another order', foreign.result.reason === 'answer-for-another-order', foreign);
      for (const code of ['NotFoundError', 'PaymentNotFound', 'CollectionNotFoundError']) {
        const missing = await once(run, { status: 404, body: refusedBody(code) });
        expectLookup(code, same(missing.result, { kind: 'not_found' }) && missing.calls === 1, missing);
      }
      for (const [answer, calls] of [[{ status: 404, body: '<html>404</html>' }, 1], [{ status: 404, body: refusedBody('Nope') }, 1], [{ status: 400, body: refusedBody('ValidationError') }, 1], [{ status: 401, body: refusedBody('AuthenticationError') }, 1], [{ status: 403, body: refusedBody('PermissionError') }, 1], ['hang', 3], ['html502', 3], [orderAnswer({ sequenceId, extra: ',"amount":"1"' }), 1]]) {
        const vague = await once(run, answer);
        expectLookup(JSON.stringify(answer).slice(0, 50), vague.result.kind === 'unclear' && vague.calls === calls, vague);
      }
    }
    check('YC2 lookups: "not found" only for a 404 with a documented code; a refused key, HTML, 5xx or a broken order is unclear; another order is never returned', lookupProblems.length === 0, lookupProblems.slice(0, 4));

    // ---- Inputs that cannot be sent.
    stub.reset();
    stub.always = echo();
    const person = (over) => ({ customer: { ...PERSON, ...over } });
    const inputs = [
      ['localAmount', () => service.submitReceive(receiveInput({ localAmount: D('0.123456789012345678') }))], ['localAmount', () => service.submitReceive(receiveInput({ localAmount: D('0') }))], ['localAmount', () => service.submitReceive(receiveInput({ localAmount: D('-5') }))],
      ['settlement.cryptoAmount', () => service.submitSend(sendInput({ settlement: { ...sendInput().settlement, cryptoAmount: D('1.000000000000000001') } }))], ['settlement.refundAddress', () => service.submitSend(sendInput({ settlement: { ...sendInput().settlement, refundAddress: ' ' } }))],
      ['settlement.network', () => service.submitReceive(receiveInput({ settlement: { walletAddress: 'T', coin: 'USDT', network: 'BEP20' } }))], ['settlement.coin', () => service.submitReceive(receiveInput({ settlement: { walletAddress: 'T', coin: 'DOGE', network: 'TRC20' } }))],
      ['sequenceId', () => service.submitReceive(receiveInput({ sequenceId: 'seq-1765' }))], ['customer.dateOfBirth', () => service.submitReceive(receiveInput(person({ dateOfBirth: '1990-02-30' })))], ['customer.dateOfBirth', () => service.submitSend(sendInput(person({ dateOfBirth: '14/05/1990' })))],
      ['customer.address', () => service.submitReceive(receiveInput(person({ address: '' })))], ['customer.phone', () => service.submitReceive(receiveInput(person({ phone: '256700123987' })))], ['customer.name', () => service.submitSend(sendInput(person({ name: ' ' })))], ['country', () => service.submitReceive(receiveInput({ country: 'Uganda' }))],
      ['payTo.accountNumber', () => service.submitSend(sendInput({ payTo: { ...sendInput().payTo, accountNumber: '0711' } }))], ['redirectUrl', () => service.submitReceive(receiveInput({ redirectUrl: 'http://x.example' }))], ['cryptoAmount', () => service.quote({ ...quoteInput, direction: 'sell', cryptoAmount: D('0.1234567890123456789') })],
    ];
    const refusedInputs = [];
    for (const [field, run] of inputs) { const result = await run(); if (!same(result, { kind: 'refused', refusal: { by: 'us', field } })) refusedInputs.push([field, brief(result)]); }
    check(`YC2 inputs: ${inputs.length} inputs that cannot be sent as they are (an amount JSON would change, a wrong date, BEP20, a missing address...) are refused by us, with nothing sent`, refusedInputs.length === 0 && stub.requests.length === 0 && usDate('2000-02-29', 'd') === '02/29/2000', { refusedInputs, sent: stub.requests.length });
    check('YC2 ids: an id that could change the path is not an id', toOrderId('../accept') === null && toOrderId('a/b') === null && toOrderId('a?b') === null && toOrderId('.') === null && toOrderId(id) === id && toSequenceId('seq-1') === null);

    // ---- The stub really checks the signature.
    stub.reset();
    stub.always = { body: reads.account.good };
    const badBefore = stub.badSignatures;
    const { connect: toStub } = service;
    service.connect = async () => ({ ...(await toStub()), secretKey: 'another-secret' });
    const wrongKey = await service.account();
    service.connect = toStub;
    check('YC2: a request signed with another key is refused by the stub, reported as a refusal and not tried again', same(wrongKey, { kind: 'refused', refusal: { by: 'yellow-card', code: 'AuthenticationError' } }) && stub.badSignatures === badBefore + 1 && stub.requests.length === 1, wrongKey);

    // ---- Rates.
    const exchange = app.get(ExchangeRateService, { strict: false });
    stub.reset();
    stub.always = { body: { rates: [{ buy: 0, sell: 600, locale: 'BJ', code: 'XOF' }, { buy: 610.5, sell: 600.25, locale: 'SN', code: 'XOF' }, { buy: 612, sell: 601, locale: 'CI', code: 'XOF' }] } };
    const ivorian = await exchange.getLiveRate('xof', 'ci');
    const anyXof = await exchange.getLiveRate('XOF', 'BJ');
    stub.always = { status: 401, body: refusedBody('AuthenticationError') };
    const noRate = await outcome(() => exchange.getLiveRate('XOF'));
    check('YC2 rates: getLiveRate keeps its answer (the customer\'s country first, never a rate of 0), and is a 503 when Yellow Card refuses', ivorian.usdToLocal === 601 && ivorian.source === 'YELLOWCARD_LIVE' && anyXof.sell === 600.25 && noRate.status === 503, { ivorian, anyXof, noRate });
    await settings({ yellowcardEnvironment: null });
    delete process.env.YELLOWCARD_ENVIRONMENT;
    stub.reset();
    const naira = await api('GET', '/rates/NGN');
    check('YC2 rates: what Nigerian customers get comes from the stored row and needs no Yellow Card setting: GET /rates/NGN answers with none of them set', naira.status === 200 && naira.body.data.usdToLocal === 1580.25 && stub.requests.length === 0, naira.body);
  } finally {
    delete service.connect;
    service.timing = timing;
    delete process.env.YELLOWCARD_ENVIRONMENT;
    await settings({ yellowcardEnvironment: null, yellowcardApiKey: oldApiKey });
    await stub.close();
  }

  // ---- Logs.
  const logs = capturedLogs.slice(logStart).filter((line) => /yellow ?card|\/business\//i.test(line));
  const leaked = [...PLANTED, secretKey].filter((needle) => capturedLogs.slice(logStart).some((line) => line.toLowerCase().includes(needle.toLowerCase())));
  check('YC2 logs: no key, signature, name, phone, email, address, date of birth, ID or account number, nor Yellow Card\'s own text, in any line; failures are logged with route, id and status', leaked.length === 0 && logs.length > 100 && logs.some((l) => /POST \/business\/receive \(sequenceId [0-9a-f-]{36}\) unclear: timeout, HTTP none/.test(l)) && logs.some((l) => /refused our key \(AuthenticationError\)/.test(l)), { leaked, lines: logs.length, sample: logs.slice(-3) });

  // ---- Saving the keys.
  const { PROVIDERS, valueProblem, setProblem } = require('../set-provider-keys');
  const all = PROVIDERS.yellowcard.map(([column]) => [column, 'x']);
  check('YC2 set-provider-keys: the environment is sandbox or production, and it and both keys are saved together or not at all',
    valueProblem('yellowcard_environment', 'live') !== null && valueProblem('yellowcard_environment', 'sandbox') === null && valueProblem('dojah_base_url', 'http://x') !== null && all.length === 3 && setProblem('yellowcard', all) === null && setProblem('yellowcard', []) === null && [0, 1, 2].every((i) => setProblem('yellowcard', all.filter((_, at) => at !== i)) !== null) && setProblem('quidax', [['quidax_private_key', 'x']]) === null);
}

module.exports = { yellowCardChecks, startStub, STUB_API_KEY: API_KEY };
