'use strict';
/** D-031: POST /auth/unlock opens the locked app on its own session, and shares the PIN lockouts of the other two doors. */
const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const WRONG = 'Incorrect transaction PIN';
const LOCKED = /^PIN sign-in is locked after too many incorrect attempts\./;

async function unlockChecks(h) {
  const { app, api, check, prisma, dist, signUpAndIn, signIn, deposit, resetLimits, deleteRedisKeys, redis, REDIS_PREFIX, withPatched, notifyEvents, smtp, fcm, PIN } = h;
  const { PinAttemptService } = dist('common/security/pin-attempts.service');
  const attempts = app.get(PinAttemptService, { strict: false });
  const peer = await signUpAndIn('unlockpeer_e2e', 'ng_ngn');
  const uma = await signUpAndIn('unlockuma_e2e', 'ng_ngn');
  await deposit(uma.email, 50_000);
  const BAD = PIN === '0000' ? '1111' : '0000';

  const unlock = (pin = PIN, token = uma.token, over = {}) => api('POST', '/auth/unlock', { token, body: { pin, ...over } });
  const money = (pin = PIN) => api('POST', '/pay/send', { token: uma.token, body: { receiverId: peer.userId, amount: '1', pin } });
  const pinSignIn = (pin = PIN, options = {}) => api('POST', '/auth/signin/pin', { ...options, body: { userId: uma.userId, pin } });
  const times = async (n, run) => { const out = []; for (let i = 0; i < n; i += 1) out.push((await run()).status); return out.join(); };
  const count = async (key) => Number((await redis.get(`${REDIS_PREFIX}pin:${key}:${uma.userId}`)) ?? 0);
  const counts = async () => [await count('money:fail'), await count('signin:fail'), await count('signin:day')].join();
  const windowPasses = () => Promise.all([deleteRedisKeys('pin:*:fail:*'), deleteRedisKeys('throttle:*')]);
  const fresh = async () => { await resetLimits(); await prisma.user.update({ where: { id: uma.userId }, data: { pinSignInLockedAt: null } }); };
  const sessions = () => prisma.userSession.findMany({ where: { userId: uma.userId }, orderBy: { createdAt: 'asc' } });
  const setSession = (data) => prisma.userSession.updateMany({ where: { userId: uma.userId }, data });
  const bare = (r) => r.status === 401 && r.body.message === 'Unauthorized';
  const wrongPin = (r) => r.status === 401 && r.body.message === WRONG;

  // A correct unlock changes nothing but what any request changes.
  await fresh();
  const before = { sessions: await sessions(), audit: await prisma.userAuditLog.count({ where: { userId: uma.userId } }), sent: [notifyEvents.length, smtp.sent.length, fcm.sent.length].join() };
  const opened = await unlock();
  check('D-031 unlock: the right PIN answers 200 { success, data: { expiresAt } } with the session\'s own expiry; no new session, audit row, email or notification',
    opened.status === 200 && JSON.stringify(opened.body) === JSON.stringify({ success: true, data: { expiresAt: before.sessions[0].expiresAt.toISOString() } })
      && JSON.stringify(await sessions()) === JSON.stringify(before.sessions) && (await prisma.userAuditLog.count({ where: { userId: uma.userId } })) === before.audit && [notifyEvents.length, smtp.sent.length, fcm.sent.length].join() === before.sent, opened);
  await setSession({ lastActiveAt: new Date(Date.now() - 40 * MINUTE), expiresAt: new Date(Date.now() + HOUR) });
  const extended = await unlock();
  const [after] = await sessions();
  check('D-031 unlock: it is activity as any request is: after more than 30 minutes the session is extended, and the new expiry is the one answered',
    extended.status === 200 && extended.body.data.expiresAt === after.expiresAt.toISOString() && after.expiresAt.getTime() > Date.now() + 2 * HOUR && Date.now() - after.lastActiveAt.getTime() < MINUTE, { extended, after: after.expiresAt });

  // Sessions that are over, and requests that are no unlock.
  const over = [];
  for (const data of [{ status: 'REVOKED' }, { status: 'EXPIRED' }, { status: 'ACTIVE', expiresAt: new Date(Date.now() - MINUTE) }, { status: 'ACTIVE', expiresAt: new Date(Date.now() + HOUR), lastActiveAt: new Date(Date.now() - 3 * HOUR) }]) {
    await setSession(data);
    over.push(await unlock(), await unlock(BAD));
  }
  over.push(await unlock(PIN, 'made-up-token'), await api('POST', '/auth/unlock', { body: { pin: PIN } }));
  await setSession({ status: 'ACTIVE', expiresAt: new Date(Date.now() + 5 * HOUR), lastActiveAt: new Date() });
  const malformed = await Promise.all([unlock('12'), unlock(1234), unlock('12a4'), unlock(PIN, uma.token, { userId: peer.userId })]);
  check('D-031 unlock: a revoked, expired or idle session, or none, is the bare 401 for any PIN, a malformed body a 422; none is counted',
    over.every(bare) && malformed.every((r) => r.status === 422) && (await counts()) === '0,0,0', [over.map((r) => [r.status, r.body.message]), malformed.map((r) => r.status)]);
  const { pinHash } = await prisma.user.findUniqueOrThrow({ where: { id: uma.userId } });
  await prisma.user.update({ where: { id: uma.userId }, data: { pinHash: null } });
  const noPin = await unlock();
  await prisma.user.update({ where: { id: uma.userId }, data: { pinHash } });
  check('D-031 unlock: without a PIN it is the 400 a PIN change gives', noPin.status === 400 && noPin.body.message === 'No PIN is set for this account.', noPin);

  // One wrong PIN: the money check's answer, counted in both budgets.
  const wrongUnlock = await unlock(BAD);
  const afterUnlock = await counts();
  const wrongMoney = await money(BAD);
  check('D-031 unlock: a wrong PIN answers exactly as on a money action, and counts for money and for PIN sign-in; a wrong money PIN still counts for money alone',
    wrongPin(wrongUnlock) && wrongMoney.status === wrongUnlock.status && wrongMoney.body.message === wrongUnlock.body.message && afterUnlock === '1,1,1' && (await counts()) === '2,1,1', { wrongUnlock, wrongMoney, afterUnlock, now: await counts() });

  // Correct unlocks: never limited, never a reset.
  await fresh();
  const often = await times(40, () => unlock());
  check('D-031 unlock: 40 correct unlocks in a row are all taken', often === Array(40).fill(200).join(), often);
  const four = await times(4, () => unlock(BAD));
  const right = await times(5, () => unlock());
  const kept = await counts();
  const fifth = await unlock(BAD);
  const shut = [await unlock(), await money(), await pinSignIn()];
  check('D-031 unlock: correct unlocks between wrong ones reset nothing: the 5th wrong PIN locks all three doors (429), the right PIN included',
    four === '401,401,401,401' && right === '200,200,200,200,200' && kept === '4,4,4' && wrongPin(fifth) && shut.every((r) => r.status === 429) && shut[0].body.message === shut[1].body.message && /^Too many incorrect PIN attempts\. Try again in 1[45] minutes\.$/.test(shut[0].body.message), { four, right, kept, shut: shut.map((r) => [r.status, r.body.message]) });

  // Each pair of doors holds 5 between them.
  await fresh();
  const mixMoney = [await times(3, () => unlock(BAD)), await times(2, () => money(BAD)), (await unlock(BAD)).status, (await money(BAD)).status];
  const signInLeft = [await times(2, () => pinSignIn(BAD)), (await pinSignIn(BAD)).status];
  check('D-031 unlock: 3 wrong unlocks leave 2 guesses for money and 2 for PIN sign-in, not 5 each', mixMoney.join('|') === '401,401,401|401,401|429|429' && signInLeft.join('|') === '401,401|429', { mixMoney, signInLeft });
  await fresh();
  const moneyFirst = [await times(5, () => money(BAD)), (await unlock()).status, (await pinSignIn()).status];
  check('D-031 unlock: 5 wrong money PINs shut unlock as well (PIN sign-in stays its own door, as before)', moneyFirst.join('|') === '401,401,401,401,401|429|200', moneyFirst);
  await fresh();
  const signInFirst = [await times(5, () => pinSignIn(BAD)), (await unlock()).status, (await money()).status];
  check('D-031 unlock: 5 wrong PIN sign-ins shut unlock, so it is no second set of guesses, and still never touch money (B20)', signInFirst.join('|') === '401,401,401,401,401|429|201', signInFirst);
  await fresh();
  await times(4, () => unlock(BAD));
  const paid = await money();
  const afterPaid = await counts();
  await times(1, () => pinSignIn());
  check('D-031 unlock: a correct money PIN clears the money count alone, a correct PIN sign-in the sign-in window alone, neither the day count', paid.status === 201 && afterPaid === '0,4,4' && (await counts()) === '0,0,4', { paid: paid.status, afterPaid, now: await counts() });

  // The day: 10 wrong across unlock and PIN sign-in hard-lock both.
  await fresh();
  const day = [await times(5, () => unlock(BAD))];
  await windowPasses();
  day.push(await times(2, () => pinSignIn(BAD)), await times(2, () => unlock(BAD)));
  const tenth = await unlock(BAD);
  await windowPasses();
  const { pinSignInLockedAt } = await prisma.user.findUniqueOrThrow({ where: { id: uma.userId } });
  const hard = [await unlock(), await pinSignIn()];
  const moneyOpen = await money();
  check('D-031 unlock: the 10th wrong PIN in a day across unlock and PIN sign-in hard-locks both (403, recorded in Postgres); money keeps its own lockout',
    day.join('|') === '401,401,401,401,401|401,401|401,401' && [tenth, ...hard].every((r) => r.status === 403 && LOCKED.test(r.body.message)) && pinSignInLockedAt !== null && moneyOpen.status === 201, { day, tenth, hard, moneyOpen: moneyOpen.status });
  await redis.flushdb();
  const flushed = await unlock();
  const relog = await signIn(uma.email);
  const back = await unlock(PIN, relog.token);
  check('D-031 unlock: the hard lock outlives Redis, and password + email code lifts it', flushed.status === 403 && back.status === 200, [flushed, back]);

  // Many guesses at once.
  process.env.PIN_MAX_CONCURRENT_CHECKS = '3';
  try {
    const burst = async (doors) => {
      await fresh();
      const responses = await Promise.all(Array.from({ length: 30 }, (_, i) => doors[i % doors.length](BAD)));
      return { checked: responses.filter((r) => r.status === 401).length, odd: responses.filter((r) => ![401, 429].includes(r.status)).map((r) => r.status), slots: [await count('money:inflight'), await count('signin:inflight')].join() };
    };
    const bursts = [await burst([unlock]), await burst([unlock, money]), await burst([unlock, pinSignIn])];
    check('D-031 unlock: 30 wrong PINs at once, at unlock alone or split with money or with PIN sign-in: at most 5 - 1 + 3 are checked, as at one door; every slot is given back',
      bursts.every((b) => b.checked >= 1 && b.checked <= 7 && b.odd.length === 0 && b.slots === '0,0'), bursts);
    // Refused at the second budget, the first one's slot is given back each time.
    await fresh();
    await times(5, () => money(BAD));
    const refused = await times(6, () => unlock());
    const slot = await count('signin:inflight');
    await windowPasses();
    check('D-031 unlock: unlocks refused because money is locked hold no sign-in slot', refused === '429,429,429,429,429,429' && slot === 0 && (await counts()) === '0,0,0' && (await unlock()).status === 200, { refused, slot });
  } finally {
    process.env.PIN_MAX_CONCURRENT_CHECKS = '1000';
  }
  await fresh();
  const down = await withPatched(attempts, 'redis', { eval: async () => { throw new Error('e2e: Redis is down'); } }, () => unlock());
  check('D-031 unlock: without Redis the PIN is not checked (503)', down.status === 503, down);
}

async function replacedSessionChecks(h) {
  const { api, check, prisma, signUpAndIn, signIn, resetLimits, PIN } = h;
  const userAgent = 'TencoinX/2.1 (iPhone17,1) e2e-replaced';
  const una = await signUpAndIn('replaced_e2e', 'ng_ngn', { userAgent, verifyPhone: false });
  const other = await signUpAndIn('replacedother_e2e', 'ng_ngn', { userAgent, verifyPhone: false });
  // The customer's second phone: same model and app version, so the same device row (B12, B288).
  const twin = (await signIn(una.email, userAgent)).token;
  await resetLimits();
  const pinSignIn = (token, pin = PIN) => api('POST', '/auth/signin/pin', { token, userAgent, body: { userId: una.userId, pin } });
  const alive = async (token) => (await api('GET', '/user/me', { token, userAgent })).status === 200;
  await api('POST', '/profile/push-notification-token', { token: una.token, userAgent, body: { token: 'e2e-replaced-push' } });
  const devices = await prisma.userDevice.count({ where: { userId: una.userId } });

  const wrong = await pinSignIn(una.token, PIN === '0000' ? '1111' : '0000');
  const bare = await pinSignIn(undefined);
  const foreign = await pinSignIn(other.token);
  check('D-031 replaced: a wrong PIN, a sign-in that sends no token, or one that sends another customer\'s, ends no session',
    wrong.status === 401 && bare.status === 200 && foreign.status === 200 && (await alive(una.token)) && (await alive(twin)) && (await alive(other.token)), [wrong.status, bare.status, foreign.status]);
  const next = await pinSignIn(una.token);
  const states = [await alive(next.body.accessToken), await alive(una.token), await alive(twin), await alive(bare.body.accessToken)];
  const push = await prisma.userDevice.findFirstOrThrow({ where: { userId: una.userId } });
  check('D-031 replaced: a PIN sign-in that sends the phone\'s old token ends that session and no other, the second phone on the same device row included; the push token stays',
    devices === 1 && next.status === 200 && states.join() === 'true,false,true,true' && push.pushToken === 'e2e-replaced-push', states);

  // The usual case: the old session had run out. It is ended for good, so its token cannot sign out again either.
  await prisma.userSession.updateMany({ where: { userId: una.userId, status: 'ACTIVE' }, data: { status: 'EXPIRED' } });
  const last = await pinSignIn(next.body.accessToken);
  const out = await api('POST', '/user/logout', { token: next.body.accessToken, userAgent });
  check('D-031 replaced: a session that had already expired is revoked too', last.status === 200 && out.status === 401 && (await alive(last.body.accessToken)), [last.status, out.status]);

  // Beside every path that also takes sessions and devices: no deadlock, no 500.
  const clashes = [];
  let token = last.body.accessToken;
  for (let i = 0; i < 8; i += 1) {
    const [signedIn, ended] = await Promise.all([pinSignIn(token), api('POST', i % 2 ? '/user/logout-all' : '/user/logout', { token, userAgent })]);
    clashes.push(signedIn.status, ended.status);
    token = signedIn.body.accessToken;
    if (!(await alive(token))) token = (await pinSignIn(undefined)).body.accessToken;
    await resetLimits();
  }
  check('D-031 replaced: overlapping sign-outs on the same session never fail it or the sign-in', clashes.every((st, i) => (i % 2 ? [200, 401].includes(st) : st === 200)), clashes);
}

module.exports = { unlockChecks, replacedSessionChecks };
