'use strict';
/**
 * D-030: a verified identity before crypto is sent or an address given out (B251); the 12-hour hold after a forgotten PIN
 * is reset; iPhone push tokens exchanged for FCM ones (B259). Google is a local HTTP stub that answers as
 * developers.google.com/instance-id/reference/server documents batchImport; nothing here has met Google.
 */
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const HOUR = 60 * 60_000;
const SEND_REFUSED = 'Verify your identity before sending crypto';
const RECEIVE_REFUSED = 'Verify your identity before receiving crypto';
const ok = (response) => response.status === 200 || response.status === 201;

async function identityChecks(h) {
  const { api, check, prisma, app, dist, signUpAndIn, resetLimits, oxs, openxswitchWebhook, kycNameColsOf, quidax, PIN } = h;
  const una = await signUpAndIn('una_e2e', 'ng_ngn');
  const setIdentity = (data) => prisma.userProfile.update({ where: { userId: una.userId }, data });
  const wallets = (chain = 'tron') => api('GET', `/crypto/wallets?chain=${chain}`, { token: una.token });
  const body = (over = {}) => ({ idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TSomeoneElse', amount: '5', pin: PIN, ...over });
  const withdraw = (sent) => api('POST', '/crypto/withdraw', { token: una.token, body: sent });
  const refused = (response, message) => response.status === 400 && response.body.message === message;
  const rows = () => prisma.cryptoTransaction.count({ where: { userId: una.userId } });

  // kycStatus alone never counts.
  await setIdentity({ kycStatus: 'VERIFIED' });
  const created = oxs.walletCreates.length;
  const noWallet = await wallets();
  check('B251: no wallet is made for an unverified customer (kycStatus VERIFIED alone included): 400 with the D-019 wording, OpenXSwitch not asked',
    refused(noWallet, RECEIVE_REFUSED) && oxs.walletCreates.length === created && (await prisma.cryptoWallet.count({ where: { userId: una.userId } })) === 0, noWallet);
  const orders = quidax.initiateCalls;
  const quote = await api('GET', '/crypto/trade-quote?action=buy&token=USDT&network=tron&amount=16000&currency=NGN', { token: una.token });
  const buy = await api('POST', '/crypto/buy', { token: una.token, body: { idempotencyKey: randomUUID(), amount: 16000, token: 'USDT', network: 'tron', pin: PIN } });
  check('B251: a buy and its quote make no wallet for an unverified customer either', [quote, buy].every((r) => refused(r, 'Verify your identity before buying crypto')) && quidax.initiateCalls === orders && oxs.walletCreates.length === created, [quote, buy]);

  const OWN = 'TUnaOwnReceiveAddress';
  const wallet = await prisma.cryptoWallet.create({ data: { userId: una.userId, refId: 'ref-una', walletId: 'oxs-wallet-una', chain: 'tron', protocol: 'TRC20', address: OWN } });
  const existing = await wallets();
  check('B251: the address of a wallet that already exists is not given out either', refused(existing, RECEIVE_REFUSED) && !JSON.stringify(existing.body).includes(OWN), existing);

  // Crypto that arrives at that address is the customer's, whatever their identity status.
  const deposit = {
    id: `oxs-una-${randomUUID()}`, refId: 'ref-una', idempotencyKey: null, walletId: 'oxs-wallet-una', txType: 'incoming', status: 'success',
    tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', fromAddress: 'TExternalSender', toAddress: OWN,
    amount: { formatted: '50', raw: '50000000' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID().replace(/-/g, '')}`,
    confirmation: '12', confirmed: true, confirmedAt: '2026-07-01T10:00:00.000Z',
  };
  oxs.ledger.push(deposit);
  oxs.balances.push({ walletId: 'oxs-wallet-una', token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: '50', raw: '1' }, environment: 'test', createdAt: '2026-07-01T10:00:00.000Z', updatedAt: '2026-07-01T10:00:00.000Z' });
  const hook = await openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: deposit.id } });
  const asset = await prisma.cryptoWalletAsset.findFirst({ where: { cryptoWalletId: wallet.id } });
  check('D-030: crypto arriving at an unverified customer\'s existing address is credited', hook.status === 200 && asset?.balance.equals(50) && (await rows()) === 1, { hook, balance: String(asset?.balance) });
  // Whatever the provider's record carried, the row as a deposit stores it: from outside, to the customer's wallet.
  await prisma.cryptoTransaction.updateMany({ where: { userId: una.userId, type: 'DEPOSIT' }, data: { fromAddress: 'TExternalSender', toAddress: OWN } });

  // Refused before the chain list, a hold or a send. A cold chain cache: asking OpenXSwitch anything would show.
  const { OpenXSwitchChains } = dist('modules/crypto/wallets/openxswitch/openxswitch-chains');
  app.get(OpenXSwitchChains, { strict: false }).cache = null;
  const before = { lists: oxs.tokenListCalls.length, sends: oxs.withdrawCalls.length };
  await resetLimits();
  const refusedSend = await withdraw(body());
  const againAtOnce = await withdraw(body());
  check('B251: an unverified customer cannot send crypto: 400, nothing recorded, no provider asked, and the 2-minute slot is given back',
    [refusedSend, againAtOnce].every((r) => refused(r, SEND_REFUSED)) && (await rows()) === 1 && oxs.withdrawCalls.length === before.sends && oxs.tokenListCalls.length === before.lists, [refusedSend, againAtOnce]);

  // Verified: both work.
  await setIdentity({ identityVerified: true, ...kycNameColsOf('E2E Tester') });
  const given = await wallets();
  const sent = body();
  await resetLimits();
  const first = await withdraw(sent);
  check('B251: once verified, the address is given and the withdrawal is taken', ok(given) && given.body.data.address === OWN && ok(first) && oxs.withdrawCalls.length === before.sends + 1, [given, first]);
  await prisma.cryptoTradeTransaction.create({ data: {
    reference: `una-buy-${randomUUID()}`, transactionGroupReference: `una-${randomUUID()}`, provider: 'QUIDAX', type: 'BUY_CRYPTO', status: 'COMPLETED', fiatAmount: '16000', fiatCurrency: 'NGN', fee: '0', totalFeeUSD: '0', networkFee: '0',
    networkFeeUSD: '0', platformFee: '0', platformFeeUSD: '0', cryptoAmount: '10', cryptoCurrency: 'USDT', cryptoNetwork: 'TRON', walletAddress: OWN, paymentMethod: 'BANK_TRANSFER', userId: una.userId,
  } });
  const readAll = () => Promise.all(['/crypto/assets', '/crypto/withdraw/assets', '/user/overview', '/crypto/transactions', `/crypto/transactions/${deposit.id}`, '/crypto/trade-transactions'].map((route) => api('GET', route, { token: una.token })));
  const itemsOf = ([, , , history, one, trades]) => ({ deposit: one.body.data, withdrawal: history.body.data.items.find((i) => i.type === 'withdraw'), buy: trades.body.data.items[0] });
  const shown = itemsOf(await readAll());
  check('D-030: a verified customer\'s history shows their own address, as before', shown.deposit.toAddress === OWN && shown.deposit.receiverAddress === OWN && shown.withdrawal.fromAddress === OWN && shown.buy.toAddress === OWN, shown);

  // Not verified any more: reads go on, without the address; a recorded withdrawal still answers, a new one does not.
  await setIdentity({ identityVerified: false });
  const reads = await readAll();
  const hidden = itemsOf(reads);
  check('D-030: an unverified customer\'s balances, overview and history are all answered, and none holds their own address', reads.every(ok) && reads.every((r) => !JSON.stringify(r.body).includes(OWN)), reads.map((r) => r.status));
  check('D-030: only their own address is left out (null); the other party\'s stays',
    hidden.deposit.toAddress === null && hidden.deposit.toAddresss === null && hidden.deposit.receiverAddress === null && hidden.deposit.fromAddress === 'TExternalSender'
      && hidden.withdrawal.fromAddress === null && hidden.withdrawal.senderAddress === null && hidden.withdrawal.toAddress === 'TSomeoneElse' && hidden.buy.toAddress === null && hidden.buy.fromAddress === null, hidden);
  const sends = oxs.withdrawCalls.length;
  const replay = await withdraw(sent);
  const changed = await withdraw({ ...sent, amount: '6' });
  await resetLimits();
  const fresh = await withdraw(body());
  check('B251: the key of a withdrawal already recorded still answers as it did and sends nothing; a changed one is a 409, a new key a 400',
    ok(replay) && JSON.stringify(replay.body) === JSON.stringify(first.body) && changed.status === 409 && refused(fresh, SEND_REFUSED) && oxs.withdrawCalls.length === sends, [replay, changed, fresh]);

  await setIdentity({ identityVerified: true, identityVerifiedName: null, identityVerifiedFirstName: null, identityVerifiedMiddleName: null, identityVerifiedLastName: null });
  await resetLimits();
  const nameless = [await wallets(), await withdraw(body())];
  check('B118: the flag without a stored verified name is refused too (fail closed, as for a buy)', refused(nameless[0], RECEIVE_REFUSED) && refused(nameless[1], SEND_REFUSED), nameless);
}

async function holdChecks(h) {
  const { api, check, prisma, dist, signUpAndIn, signIn, signInCodes, resetLimits, addPayoutAccount, deposit, oxs, PIN } = h;
  const { formatTimeLeft, holdRemainingMs } = dist('utils/hold.util');
  const words = [[12 * HOUR, '12 hours'], [HOUR + 1, '2 hours'], [HOUR, '60 mins'], [60_001, '2 mins'], [60_000, '60 secs'], [1, '1 secs']];
  const at = new Date('2026-12-14T00:00:00Z');
  const left = (ms) => holdRemainingMs(at, 12, new Date(at.getTime() + ms));
  check('hold time left: rounded up, in hours, then minutes, then seconds; over exactly at 12 hours; none without a start',
    words.every(([ms, text]) => formatTimeLeft(ms) === text) && left(0) === 12 * HOUR && left(12 * HOUR - 1) === 1 && left(12 * HOUR) === 0 && left(13 * HOUR) === 0 && holdRemainingMs(null, 12, at) === 0, words.map(([ms]) => formatTimeLeft(ms)));

  const peer = await signUpAndIn('holdpeer_e2e', 'ng_ngn');
  const pia = await signUpAndIn('holdpia_e2e', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const payout = await addPayoutAccount(pia.userId);
  await deposit(pia.email, 50_000);
  const wallet = await prisma.cryptoWallet.create({ data: { userId: pia.userId, refId: 'ref-pia', walletId: 'oxs-wallet-pia', chain: 'tron', protocol: 'TRC20', address: 'TPiaAddress' } });
  await prisma.cryptoWalletAsset.create({ data: { userId: pia.userId, cryptoWalletId: wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '100', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });

  let pin = PIN;
  let session = { token: pia.token };
  const cryptoBody = (idempotencyKey = randomUUID()) => ({ idempotencyKey, token: 'USDT', chain: 'tron', address: 'TElsewhere', amount: '5', pin });
  const post = (route, body) => api('POST', route, { ...session, body });
  const cryptoSend = async (key) => { await resetLimits(); return post('/crypto/withdraw', cryptoBody(key)); };
  const everyWayOut = async () => {
    await resetLimits();
    return [
      await post('/crypto/withdraw', cryptoBody()),
      await post('/crypto/sell', { idempotencyKey: randomUUID(), amount: 1, token: 'USDT', network: 'tron', pin }),
      await post('/pay/withdraw', { idempotencyKey: randomUUID(), amount: '1000', payoutAccountId: payout.id, pin }),
      await post('/pay/send', { receiverId: peer.userId, amount: '10', pin }),
    ];
  };
  const recorded = async () => [await prisma.cryptoTransaction.count({ where: { userId: pia.userId } }), await prisma.fiatTransaction.count({ where: { userId: pia.userId } }), await prisma.cryptoTradeTransaction.count({ where: { userId: pia.userId } }), oxs.withdrawCalls.length].join();
  const userRow = () => prisma.user.findUniqueOrThrow({ where: { id: pia.userId } });
  const heldFor = (responses, time) => responses.every((r) => r.status === 403 && r.body.message === `Withdrawals are locked after a PIN reset. Please try again in ${time}.`);
  const changePin = async (to) => { const r = await post('/user/pin/change', { currentPin: pin, newPin: to, confirmNewPin: to }); pin = to; return r; };
  const resetPin = async (to) => {
    await resetLimits();
    await post('/user/forgot-pin', { email: pia.email });
    const r = await post('/user/reset-pin', { email: pia.email, code: signInCodes.get(pia.email), pin: to, confirmPin: to });
    if (!ok(r)) throw new Error(`reset-pin: ${JSON.stringify(r.body)}`);
    pin = to;
  };
  const startedAgo = (ms) => prisma.user.update({ where: { id: pia.userId }, data: { pinRecoveredAt: new Date(Date.now() - ms) } });

  const changed = await changePin('8520');
  const afterChange = await userRow();
  const key = randomUUID();
  const sentAfterChange = await cryptoSend(key);
  check('D-030: changing the PIN with the old one starts no hold', ok(changed) && afterChange.pinResetAt !== null && afterChange.pinRecoveredAt === null && ok(sentAfterChange), [changed, sentAfterChange]);

  await resetPin('9630');
  const before = await recorded();
  const held = await everyWayOut();
  const device = await prisma.userDevice.findFirstOrThrow({ where: { userId: pia.userId } });
  check('D-030: a forgotten-PIN reset holds crypto withdraw, crypto sell, pay withdraw and pay send for 12 hours (403, why and how long), on the customer\'s first device too; nothing is recorded or sent',
    device.isFirstDevice && heldFor(held, '12 hours') && (await recorded()) === before, held);
  const oldKey = await cryptoSend(key);
  check('D-030: the hold answers before a replay does, as the new-device one', heldFor([oldKey], '12 hours'), oldKey);

  await changePin('7410');
  const relog = await signIn(pia.email);
  session = { token: relog.token };
  const stillHeld = await everyWayOut();
  check('D-030: neither an ordinary PIN change nor a new sign-in afterwards ends the hold', relog.status === 200 && heldFor(stillHeld, '12 hours'), stillHeld);

  // A new device's hold beside it: the one that ends later answers.
  const userAgent = 'TencoinX/2.1 (Android 15; Pixel 9) e2e-pia-second';
  const second = await signIn(pia.email, userAgent);
  const onSecond = () => api('POST', '/pay/send', { token: second.token, userAgent, body: { receiverId: peer.userId, amount: '10', pin } });
  await startedAgo(5 * HOUR);
  const deviceLater = await onSecond();
  await prisma.userDevice.updateMany({ where: { userId: pia.userId, isFirstDevice: false }, data: { createdAt: new Date(Date.now() - 10 * HOUR) } });
  const pinLater = await onSecond();
  check('D-030: with both holds running, the one that ends later answers', deviceLater.status === 403 && deviceLater.body.message === 'Withdrawals are locked on new devices. Please try again in 12 hours.' && heldFor([pinLater], '7 hours'), [deviceLater, pinLater]);

  await startedAgo(12 * HOUR - 110_000);
  const almost = await everyWayOut();
  await startedAgo(12 * HOUR + 1_000);
  const over = await everyWayOut();
  check('D-030: the hold ends after 12 hours, and not before', heldFor(almost, '2 mins') && [over[0], over[2], over[3]].every(ok) && over[1].status !== 403, { almost, over });

  await resetPin('6540');
  check('D-030: another reset starts it again', heldFor(await everyWayOut(), '12 hours'));
}

async function pushChecks(h) {
  const { app, api, check, prisma, dist, capturedLogs, signUpAndIn, withPatched } = h;
  const { ApnsTokenService } = dist('services/notification/apns-token.service');
  const { HttpClient } = dist('services/http-client');
  const service = app.get(ApnsTokenService, { strict: false });
  const ACCESS = 'ya29.e2e-google-access-token';
  const apns = 'a1b2c3d4'.repeat(8);
  const fcmOf = (name) => `e2eInstance:APA91b${name}_${'x'.repeat(120)}`;

  const pam = await signUpAndIn('pam_e2e', 'ng_ngn');
  const register = (body, method = 'POST') => api(method, '/profile/push-notification-token', { token: pam.token, body });
  const stored = async () => {
    const [device, profile] = [await prisma.userDevice.findFirstOrThrow({ where: { userId: pam.userId } }), await prisma.userProfile.findUniqueOrThrow({ where: { userId: pam.userId } })];
    return { device: device.pushToken, profile: profile.pushNotificationToken, enabled: profile.pushNotificationEnable };
  };
  const unavailable = (r) => r.status === 503 && r.body.message === 'Push notifications cannot be turned on right now. Please try again later.';

  // Google: one local server that records what reaches it and answers with `google.answer`.
  const google = { calls: [], answer: null };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      google.calls.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw) });
      const { status = 200, body } = google.answer;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const result = (over = {}) => ({ body: { results: [{ apns_token: apns, status: 'OK', registration_token: fcmOf('one'), ...over }] } });
  const from = capturedLogs.length;

  try {
    const unset = await register({ token: apns, tokenType: 'APNS' });
    check('D-030 push: with Firebase not configured an iPhone token is a 503 and nothing is saved', unavailable(unset) && (await stored()).device === null && (await stored()).enabled === false, unset);

    service.http = new HttpClient({ baseURL: `http://127.0.0.1:${server.address().port}` });
    service.credential = { getAccessToken: async () => ({ access_token: ACCESS, expires_in: 3600 }) };
    const noBundle = await register({ token: apns, tokenType: 'APNS' });
    check('D-030 push: without FIREBASE_IOS_BUNDLE_ID it is a 503 too, and Google is not asked', unavailable(noBundle) && google.calls.length === 0, noBundle);
    process.env.FIREBASE_IOS_BUNDLE_ID = 'app.e2e.bundle';

    google.answer = result();
    const good = await register({ token: ` ${apns} `, tokenType: 'APNS', apnsSandbox: true });
    const [call] = google.calls;
    check('D-030 push: an APNs token is exchanged as Google documents it: URL, Bearer token, access_token_auth, the configured bundle id, sandbox, one token',
      good.status === 200 && google.calls.length === 1 && call.method === 'POST' && call.url === '/iid/v1:batchImport' && call.headers.authorization === `Bearer ${ACCESS}` && call.headers.access_token_auth === 'true'
        && JSON.stringify(call.body) === JSON.stringify({ application: 'app.e2e.bundle', sandbox: true, apns_tokens: [apns] }), { good, call });
    const saved = await stored();
    check('D-030 push: only the FCM token is stored, and push is turned on as for any token', saved.device === fcmOf('one') && saved.profile === fcmOf('one') && saved.enabled === true, saved);

    google.answer = result({ apns_token: apns.toUpperCase(), registration_token: fcmOf('two') });
    const production = await register({ token: apns, tokenType: 'APNS' }, 'PUT');
    check('D-030 push: without apnsSandbox it is a production token (PUT as POST); Google may spell the token in capitals', production.status === 200 && google.calls.at(-1).body.sandbox === false && (await stored()).device === fcmOf('two'), production);

    const keeps = async (answer) => { google.answer = answer; const r = await register({ token: apns, tokenType: 'APNS' }); return unavailable(r) && (await stored()).device === fcmOf('two'); };
    const bad = {
      'a refused token': result({ status: 'InvalidToken' }), 'an HTTP 401': { status: 401, body: { error: `bad ${apns}` } }, 'an HTTP 400 that quotes the token': { status: 400, body: { message: `bad token ${apns}` } }, 'an HTTP 503': { status: 503, body: {} },
      'another token\'s result': result({ apns_token: 'ff'.repeat(32) }), 'no results': { body: { results: [] } }, 'two results': { body: { results: [result().body.results[0], result().body.results[0]] } },
      'no list': { body: { results: 'OK' } }, 'a null result': { body: { results: [null] } }, 'not an object': { body: 'OK' }, 'no token': result({ registration_token: undefined }), 'an empty token': result({ registration_token: '' }),
      'a token with a line break': result({ registration_token: 'abc\ndef' }), 'a token over 512 characters': result({ registration_token: 'x'.repeat(513) }),
    };
    const wrong = [];
    for (const [name, answer] of Object.entries(bad)) if (!(await keeps(answer))) wrong.push(name);
    check(`D-030 push: ${Object.keys(bad).length} refusals and malformed answers are each a 503 that leaves the earlier token in place`, wrong.length === 0, wrong);

    const calls = google.calls.length;
    const noAccess = await withPatched(service, 'credential', { getAccessToken: async () => { throw new Error(`invalid_grant ${ACCESS}`); } }, () => register({ token: apns, tokenType: 'APNS' }));
    check('D-030 push: no Google access token is a 503, and no import is tried', unavailable(noAccess) && google.calls.length === calls && (await stored()).device === fcmOf('two'), noAccess);

    const bodies = [{ token: 'not-hex-at-all', tokenType: 'APNS' }, { token: 'abc', tokenType: 'APNS' }];
    const invalid = [{ token: apns, tokenType: 'EXPO' }, { token: apns, tokenType: 'APNS', apnsSandbox: 'true' }, { token: apns, platform: 'ios' }];
    const refusals = [];
    for (const body of [...bodies, ...invalid]) refusals.push((await register(body)).status);
    check('D-030 push: text that is no APNs token is a 400, an unknown type, a string flag or an unknown field a 422; Google is not asked', refusals.join() === '400,400,422,422,422' && google.calls.length === calls, refusals);

    const old = await register({ token: 'android-fcm-token-old-client' });
    const oldStored = await stored();
    const named = await register({ token: 'android-fcm-token-named', tokenType: 'FCM', apnsSandbox: true });
    check('D-030 push: an older app\'s body ({ token }) and tokenType FCM are stored as sent, with no call to Google',
      old.status === 200 && oldStored.device === 'android-fcm-token-old-client' && named.status === 200 && (await stored()).device === 'android-fcm-token-named' && google.calls.length === calls, [old, named]);

    // The exchange is over before the transaction starts: while Google is answering, the customer's rows are not locked.
    let free = false;
    google.answer = result({ registration_token: fcmOf('three') });
    const during = await withPatched(service, 'credential', { getAccessToken: async () => {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM user_profiles WHERE user_id = ${pam.userId}::uuid FOR UPDATE NOWAIT`;
        await tx.$queryRaw`SELECT id FROM user_devices WHERE user_id = ${pam.userId}::uuid FOR UPDATE NOWAIT`;
      });
      free = true;
      return { access_token: ACCESS, expires_in: 3600 };
    } }, () => register({ token: apns, tokenType: 'APNS' }));
    check('D-030 push: no row is locked while Google is asked', free && during.status === 200 && (await stored()).device === fcmOf('three'), during);

    const logs = capturedLogs.slice(from).join('\n');
    check('D-030 push: no APNs, FCM or access token is logged', ![apns, apns.toUpperCase(), 'APA91b', ACCESS, 'android-fcm-token'].some((secret) => logs.includes(secret)) && logs.includes('no usable FCM token'));
  } finally {
    delete process.env.FIREBASE_IOS_BUNDLE_ID;
    service.credential = null;
    service.http = new HttpClient({ baseURL: 'https://iid.googleapis.com' });
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  }
}

async function pushReachChecks(h) {
  const { app, api, check, prisma, dist, signUpAndIn, signIn, signInCodes, resetLimits, fcm, withHeldWrites, untilSleeping, withPatched, PASSWORD } = h;
  const push = app.get(dist('services/notification/push.service').PushService, { strict: false });
  const UA = { own: 'TencoinX/2.1 (iPhone17,1) e2e-reach-own', other: 'TencoinX/2.1 (Pixel 9) e2e-reach-other' };
  const NEW_PASSWORD = `${PASSWORD}Z4`;
  const expiredStatus = { status: 'EXPIRED' };
  const pastExpiry = { expiresAt: new Date(Date.now() - 60_000) };
  let n = 0;

  /** A customer on two phones, both registered; the second one's session has run out of time (`ending`). */
  const onTwoPhones = async (ending = expiredStatus) => {
    await resetLimits();
    n += 1;
    const user = await signUpAndIn(`reach${'abcdefghijklmnop'[n]}_e2e`, 'ng_ngn', { userAgent: UA.own, verifyPhone: false });
    const own = { token: user.token, userAgent: UA.own, fcm: `e2e-reach-${n}-own` };
    const other = { token: (await signIn(user.email, UA.other)).token, userAgent: UA.other, fcm: `e2e-reach-${n}-other` };
    for (const phone of [own, other]) {
      const r = await api('POST', '/profile/push-notification-token', { ...phone, body: { token: phone.fcm } });
      if (r.status !== 200) throw new Error(`register: ${JSON.stringify(r.body)}`);
    }
    await prisma.userSession.updateMany({ where: { userId: user.userId, device: { deviceId: JSON.stringify(UA.other) } }, data: ending });
    return { ...user, own, other };
  };
  /** Which of the customer's phones a push reaches now: "own,other", "own", "". */
  const reached = async (user) => {
    const from = fcm.sent.length;
    await push.sendToUser(user.userId, { title: 't', body: 'b', data: {} });
    const tokens = fcm.sent.slice(from).map((m) => m.token);
    return ['own', 'other'].filter((phone) => tokens.includes(user[phone].fcm)).join();
  };
  const from = (phone, route, body) => api('POST', route, { token: phone.token, userAgent: phone.userAgent, body });

  const late = await onTwoPhones();
  const past = await onTwoPhones(pastExpiry);
  const me = await api('GET', '/user/me', late.other);
  check('D-030 reach: a push still reaches a phone whose session ran out of time (EXPIRED, or ACTIVE past its end); the session itself opens nothing', (await reached(late)) === 'own,other' && (await reached(past)) === 'own,other' && me.status === 401, me.status);

  const outs = [];
  for (const user of [late, past]) outs.push([(await from(user.other, '/user/logout')).status, await reached(user), (await from(user.other, '/user/logout')).status]);
  check('D-030 reach: log out works on a session that has run out and ends that phone\'s pushes alone; on one already signed out it is a 401', outs.every((o) => o.join('|') === '200|own|401'), outs);
  const ownOut = await from(late.own, '/user/logout');
  check('D-030 reach: log out on a live session ends its phone\'s pushes', ownOut.status === 200 && (await reached(late)) === '', ownOut);

  // The second phone (a thief's, say) has an expired session each time, so revoking active sessions alone would miss it.
  const enders = {
    'logging that device out': ['own', (u) => from(u.own, '/user/device/logout', { deviceId: JSON.stringify(UA.other) })],
    'log out everywhere': ['', (u) => from(u.own, '/user/logout-all')],
    'a password reset': ['', async (u) => {
      await api('POST', '/auth/forgot-password', { body: { email: u.email } });
      return api('POST', '/auth/reset-password', { body: { email: u.email, code: signInCodes.get(u.email), newPassword: NEW_PASSWORD, confirmNewPassword: NEW_PASSWORD } });
    }],
    'a password change (this phone stays signed in)': ['own', (u) => from(u.own, '/user/change-password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, confirmNewPassword: NEW_PASSWORD })],
    'account deletion': ['', (u) => from(u.own, '/user/delete-account', { currentPassword: PASSWORD, confirmDelete: true })],
  };
  for (const [name, [expected, end]] of Object.entries(enders)) {
    const user = await onTwoPhones();
    const before = await reached(user);
    const response = await end(user);
    const left = (await prisma.userDevice.findMany({ where: { userId: user.userId, pushToken: { not: null } } })).map((d) => d.pushToken).join();
    check(`D-030 reach: ${name} ends pushes to a phone whose session had already expired, at once: its token is cleared`,
      before === 'own,other' && response.status === 200 && (await reached(user)) === expected && left === (expected && user.own.fcm), { before, status: response.status, body: response.body, left });
  }

  const held = await onTwoPhones();
  const states = [];
  for (const data of [{ accountStatus: 'SUSPENDED' }, { accountStatus: 'FROZEN' }, { accountStatus: 'ACTIVE', deletedAt: new Date() }, { deletedAt: null }]) {
    await prisma.user.update({ where: { id: held.userId }, data });
    states.push(await reached(held));
  }
  check('D-030 reach: the account is checked when a push is sent: suspended, frozen or deleted gets none, active does', states.join('|') === '|||own,other', states);

  const taker = await onTwoPhones();
  await api('POST', '/profile/push-notification-token', { ...taker.own, body: { token: held.other.fcm } });
  const moved = [await reached(held), (await prisma.userDevice.findFirstOrThrow({ where: { pushToken: held.other.fcm } })).userId === taker.userId];
  await api('POST', '/profile/push-notification-token', { ...taker.own, body: { token: taker.other.fcm } });
  const within = await prisma.userDevice.findMany({ where: { userId: taker.userId, pushToken: { not: null } } });
  check('D-030 reach: a token registered by another account, or by another session of the same one, leaves the phone whose session had expired', moved.join() === 'own,true' && within.length === 1 && within[0].deviceId === JSON.stringify(UA.own), { moved, within: within.length });

  // A registration that passed AuthGuard, then waited for Google while the owner reset the password.
  const raced = await onTwoPhones();
  const { ApnsTokenService } = dist('services/notification/apns-token.service');
  const during = await withPatched(app.get(ApnsTokenService, { strict: false }), 'toFcmToken', async () => {
    await enders['a password reset'][1](raced);
    return 'e2e-reach-raced';
  }, () => api('POST', '/profile/push-notification-token', { ...raced.own, body: { token: 'ab'.repeat(32), tokenType: 'APNS' } }));
  // And one that arrives while a sign-out has revoked the session but not committed: it waits, then sees it.
  const meeting = await onTwoPhones();
  const overlap = await withHeldWrites('BEFORE INSERT ON user_audit_logs', `NEW.action = 'ALL_DEVICES_SIGNOUT' AND NEW.user_id = '${meeting.userId}'`, 1.5, async () => {
    const out = from(meeting.own, '/user/logout-all');
    await untilSleeping();
    return Promise.all([out, api('POST', '/profile/push-notification-token', { ...meeting.own, body: { token: 'e2e-reach-meeting' } })]);
  });
  check('D-030 reach: a token cannot be saved by a session revoked while its registration was under way (401, nothing stored), nor during an uncommitted sign-out',
    during.status === 401 && overlap.waiters >= 1 && overlap.result[0].status === 200 && overlap.result[1].status === 401 && (await prisma.userDevice.count({ where: { userId: { in: [raced.userId, meeting.userId] }, pushToken: { not: null } } })) === 0
      && (await prisma.userProfile.count({ where: { pushNotificationToken: { in: ['e2e-reach-raced', 'e2e-reach-meeting'] } } })) === 0, { during: during.status, overlap });

  // The migration: no token the old rule (a live session) did not send to starts receiving.
  const [expired, live, revoked] = [await onTwoPhones(), await onTwoPhones({}), await onTwoPhones({ status: 'REVOKED' })];
  const sql = require('node:fs').readFileSync(require('node:path').resolve(__dirname, '../../prisma/migrations/20261215091000_push_tokens_of_ended_sessions/migration.sql'), 'utf8');
  await prisma.$executeRawUnsafe(sql);
  const kept = [await reached(expired), await reached(live), await reached(revoked)];
  check('D-030 reach: the migration clears the tokens of phones with no live session and keeps the others', kept.join('|') === 'own|own,other|own', kept);
}

async function pinAlertChecks(h) {
  const { app, api, check, prisma, dist, signUpAndIn, signIn, signInCodes, resetLimits, capturedLogs, withPatched, fcm, smtp, notifyEvents, notificationQueueIdle, waitFor, getQueueToken, PIN } = h;
  const KIND = 'security.pin_reset';
  const UA = { own: 'TencoinX/2.1 (iPhone17,1) e2e-alert-own', other: 'TencoinX/2.1 (Pixel 9) e2e-alert-other' };
  const queue = app.get(getQueueToken('notification-queue'), { strict: false });
  const ada = await signUpAndIn('alertada_e2e', 'ng_ngn', { userAgent: UA.own, verifyPhone: false });
  const own = { token: ada.token, userAgent: UA.own };
  const other = { token: (await signIn(ada.email, UA.other)).token, userAgent: UA.other };
  const tokens = ['e2e-alert-own', 'e2e-alert-other'];
  for (const [i, phone] of [own, other].entries()) {
    const r = await api('POST', '/profile/push-notification-token', { ...phone, body: { token: tokens[i] } });
    if (r.status !== 200) throw new Error(`register: ${JSON.stringify(r.body)}`);
  }
  // The other phone's session has run out, and every notification switch is off.
  await prisma.userSession.updateMany({ where: { userId: ada.userId, device: { deviceId: JSON.stringify(UA.other) } }, data: { status: 'EXPIRED' } });
  await prisma.userProfile.update({ where: { userId: ada.userId }, data: { pushNotificationEnable: false, pushPreferenceSetAt: new Date(), emailNotificationEnable: false, transactionNotificationEnable: false, loginNotificationEnable: false } });

  let code;
  const askCode = async () => { await resetLimits(); await api('POST', '/user/forgot-pin', { ...own, body: { email: ada.email } }); code = signInCodes.get(ada.email); };
  const submit = (pin, sent = code) => api('POST', '/user/reset-pin', { ...own, body: { email: ada.email, code: sent, pin, confirmPin: pin } });
  const reset = async (pin) => { await askCode(); return submit(pin); };
  /** What went out since `mark()`: in-app rows, pushes, emails, events. */
  const mark = async () => ({ push: fcm.sent.length, mail: smtp.sent.length, event: notifyEvents.length, rows: await prisma.notification.count({ where: { userId: ada.userId } }) });
  const since = async (m) => ({
    rows: (await prisma.notification.findMany({ where: { userId: ada.userId }, orderBy: { createdAt: 'asc' } })).slice(m.rows),
    pushes: fcm.sent.slice(m.push).filter((p) => tokens.includes(p.token)), mails: smtp.sent.slice(m.mail), events: notifyEvents.slice(m.event),
  });
  const onceEach = (out) => out.rows.length === 1 && out.pushes.map((p) => p.token).sort().join() === [...tokens].sort().join() && out.mails.length === 1;
  const nothing = (out) => [out.rows, out.pushes, out.mails, out.events].every((list) => list.length === 0);

  // Nothing is sent for what is not a completed reset.
  let start = await mark();
  const changed = await api('POST', '/user/pin/change', { ...own, body: { currentPin: PIN, newPin: '8520', confirmNewPin: '8520' } });
  await askCode();
  const wrong = await submit('9630', code === '000000' ? '111111' : '000000');
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION e2e_fail_pin_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'e2e: commit refused'; END $$`);
  await prisma.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER e2e_fail_pin_commit AFTER INSERT ON user_audit_logs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.action = 'PIN_RESET_COMPLETED') EXECUTE FUNCTION e2e_fail_pin_commit()`);
  let uncommitted;
  try {
    uncommitted = await submit('9630');
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_fail_pin_commit ON user_audit_logs');
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_fail_pin_commit()');
  }
  await notificationQueueIdle();
  const quiet = await since(start);
  check('D-030 alert: an ordinary PIN change, a wrong code and a reset whose COMMIT fails announce nothing', ok(changed) && wrong.status === 400 && uncommitted.status === 500 && nothing(quiet), { changed, wrong, uncommitted: uncommitted.status, quiet });

  start = await mark();
  const done = await reset('9630');
  await notificationQueueIdle();
  const told = await since(start);
  const audit = await prisma.userAuditLog.findFirstOrThrow({ where: { userId: ada.userId, action: 'PIN_RESET_COMPLETED' }, orderBy: { createdAt: 'desc' } });
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'];
  const at = audit.createdAt;
  const two = (n) => String(n).padStart(2, '0');
  const text = `Your PIN was reset on ${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}, ${two(at.getUTCHours())}:${two(at.getUTCMinutes())} UTC. Withdrawals, sends and sales are locked for 12 hours. If this was not you, change your password now and contact support: support@tencoinx.com`;
  const [row] = told.rows;
  const [email] = told.mails;
  check('D-030 alert: one reset sends one in-app row, one email and one push to each phone (the one that did it and one whose session has expired), with every notification switch off', ok(done) && onceEach(told), { done, told });
  check('D-030 alert: the in-app row is a SYSTEM one with the time and zone, the lock and what to do',
    row?.type === 'SYSTEM' && row.title === 'Your PIN was reset' && row.body === text && JSON.stringify(row.metaData) === JSON.stringify({ event: KIND }) && row.dedupeKey === `${KIND}:${audit.id}`, { row, text });
  check('D-030 alert: the push has the same text, inside the 200 characters the app shows, and data { event, reference: "" }',
    text.length <= 200 && told.pushes.every((p) => p.notification.title === row.title && p.notification.body === text && JSON.stringify(p.data) === JSON.stringify({ event: KIND, reference: '' })), [text.length, told.pushes]);
  check('D-030 alert: the email goes to the customer\'s own address with the same text', email?.to === ada.email && email.subject === 'TenCoinX: Your PIN was reset' && email.text.startsWith('Hi ') && email.text.endsWith(`,\n\n${text}`), email);
  const sentText = JSON.stringify([row, told.pushes.map((p) => [p.notification, p.data]), email]);
  check('D-030 alert: no IP address, code or PIN is in any of them', Boolean(audit.ipAddress) && ![audit.ipAddress, `"${code}"`, ` ${code}`, '9630'].some((secret) => sentText.replaceAll(audit.id, '').replaceAll(row.id, '').replaceAll(ada.userId, '').replaceAll(row.createdAt.toISOString(), '').includes(secret)), sentText);
  const announced = { kind: KIND, userId: ada.userId, auditLogId: audit.id };
  check('D-030 alert: the event holds ids only', told.events.length === 1 && JSON.stringify(told.events[0]) === JSON.stringify(announced), told.events);

  // A job can only describe the customer's own reset, and only a completed one.
  start = await mark();
  const delivery = app.get(dist('services/notification/notification-delivery.service').NotificationDeliveryService, { strict: false });
  const asked = await prisma.userAuditLog.findFirstOrThrow({ where: { userId: ada.userId, action: 'PIN_RESET_REQUESTED' } });
  const bystander = await prisma.user.findFirstOrThrow({ where: { id: { not: ada.userId } } });
  const wrongRecords = [{ ...announced, userId: bystander.id }, { ...announced, auditLogId: asked.id }];
  const dropped = [];
  for (const event of wrongRecords) dropped.push((await delivery.deliver(event, { attempt: 3 })).status, (await delivery.emailSecurityAlert(event, { attempt: 3 })).status);
  const early = await delivery.emailSecurityAlert(wrongRecords[0], { attempt: 1 }).then(() => 'sent', (error) => error.name);
  check('D-030 alert: another customer\'s audit row, or one that is not a completed reset, sends nothing; a missing row is retried first',
    dropped.join() === 'skipped,record-missing,skipped,record-missing' && early === 'NotificationRecordMissingError' && nothing(await since(start)), { dropped, early });

  // Whatever else rides on an event, the queue in Redis gets the ids.
  const { NotificationListener } = dist('services/notification/notification.listener');
  const added = [];
  await withPatched(queue, 'add', async (name, data) => { added.push([name, data]); }, () =>
    app.get(NotificationListener, { strict: false }).onUserNotification({ ...announced, auditLogId: bystander.id, email: ada.email }));
  const ids = JSON.stringify({ ...announced, auditLogId: bystander.id });
  check('D-030 alert: only the ids reach the queue, in two jobs', added.map(([name]) => name).sort().join() === 'notification.deliver,notification.email' && added.every(([, data]) => JSON.stringify(data) === ids), added);

  // FCM down, then SMTP down: each is retried on its own and the other is not sent twice.
  start = await mark();
  fcm.failAll = true;
  const pushDown = await reset('7410');
  const pushRetried = await waitFor(async () => (await queue.getJobs(['delayed', 'waiting', 'active'])).some((job) => job?.name === 'notification.deliver' && job.attemptsMade >= 1 && job.data.kind === KIND));
  const payloads = (await queue.getJobs(['delayed', 'waiting', 'active'])).filter((job) => job?.data.kind === KIND).map((job) => Object.keys(job.data).sort().join());
  fcm.failAll = false;
  await notificationQueueIdle(15_000);
  const afterPush = await since(start);
  check('D-030 alert: an FCM outage is retried: still one row, one email, one push to each phone; the job holds ids only', ok(pushDown) && pushRetried && onceEach(afterPush) && payloads.length > 0 && payloads.every((keys) => keys === 'auditLogId,kind,userId'), { pushDown, afterPush, payloads });

  start = await mark();
  const from = capturedLogs.length;
  const tries = smtp.tries;
  smtp.failAll = true;
  const mailDown = await reset('6540');
  await waitFor(() => smtp.tries >= tries + 2);
  smtp.failAll = false;
  await notificationQueueIdle(15_000);
  const afterMail = await since(start);
  check('D-030 alert: an SMTP outage does not fail the reset and is retried: one email in the end, the pushes and the row not repeated, no address logged',
    ok(mailDown) && smtp.tries >= tries + 3 && onceEach(afterMail) && !capturedLogs.slice(from).join('\n').includes(ada.email), { mailDown, tries: smtp.tries - tries, afterMail });

  // The queue cannot be reached: the reset stands.
  start = await mark();
  const logged = capturedLogs.length;
  const queueDown = await withPatched(queue, 'getJob', async () => { throw new Error('e2e: Redis is down'); }, () => reset('3570'));
  const user = await prisma.user.findUniqueOrThrow({ where: { id: ada.userId } });
  const changedAfter = await api('POST', '/user/pin/change', { ...own, body: { currentPin: '3570', newPin: '1590', confirmNewPin: '1590' } });
  const lost = await since(start);
  check('D-030 alert: when the alert cannot be queued the reset still succeeds, with its hold, and the failure is logged',
    ok(queueDown) && ok(changedAfter) && Date.now() - user.pinRecoveredAt.getTime() < 60_000 && lost.rows.length === 0 && capturedLogs.slice(logged).some((l) => l.includes(`PIN reset alert for user ${ada.userId} failed`)), { queueDown, changedAfter });

  // A thief who resets the PIN and deletes the account at once: the email still goes, the pushes do not.
  start = await mark();
  await queue.pause();
  let last;
  try {
    last = await reset('2580');
    await prisma.user.update({ where: { id: ada.userId }, data: { deletedAt: new Date() } });
  } finally {
    await queue.resume();
  }
  await waitFor(() => smtp.sent.length > start.mail);
  await notificationQueueIdle();
  const gone = await since(start);
  check('D-030 alert: an account deleted before the alert goes out is still emailed, and gets no push', ok(last) && gone.mails.length === 1 && gone.mails[0].to === ada.email && gone.pushes.length === 0, gone);
}

module.exports = { identityChecks, holdChecks, pushChecks, pushReachChecks, pinAlertChecks };
