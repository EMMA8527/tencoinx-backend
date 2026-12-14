'use strict';
/** D-039, docs-admin-design.md section 9: a frozen customer signs in for support alone. */
const { createHash, randomUUID } = require('node:crypto');
const { adminTools } = require('./admin-tools');

const HOUR = 3_600_000;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = (o) => Object.keys(o).sort().join(',');
const REASON = 'Asked by the team lead';
const TODAY = 'Unable to sign in. Please try again later.';
const hash = (token) => createHash('sha256').update(token).digest('hex');

/**
 * Every route of the app that is not the admin's, and who it opens to: `SUPPORT` also to a support-only session, `FULL` to a full
 * session alone, `PUBLIC` to anybody. A new route fails the check until it is written here: say which of the three it is.
 */
const CUSTOMER_ROUTES = [
  'FULL DELETE /profile/payout-accounts/:id',
  'FULL GET /crypto/assets',
  'FULL GET /crypto/buy/:reference',
  'FULL GET /crypto/sell/:reference',
  'FULL GET /crypto/tokens-with-chains',
  'FULL GET /crypto/trade-assets',
  'FULL GET /crypto/trade-quote',
  'FULL GET /crypto/trade-rates',
  'FULL GET /crypto/trade-transactions',
  'FULL GET /crypto/transactions',
  'FULL GET /crypto/transactions/:reference',
  'FULL GET /crypto/wallets',
  'FULL GET /crypto/withdraw/assets',
  'FULL GET /crypto/withdraw/estimate-fee',
  'FULL GET /kyc/countries',
  'FULL GET /kyc/country',
  'FULL GET /pay/beneficiaries',
  'FULL GET /pay/deposit',
  'FULL GET /pay/transactions',
  'FULL GET /pay/transactions/:reference',
  'FULL GET /profile/notifications',
  'FULL GET /profile/notifications/types',
  'FULL GET /profile/payout-accounts',
  'FULL GET /user/me',
  'FULL GET /user/overview',
  'FULL PATCH /user/me/name',
  'FULL PATCH /user/me/username',
  'FULL POST /auth/unlock',
  'FULL POST /bank/list',
  'FULL POST /bank/mobile-money-networks',
  'FULL POST /bank/resolve',
  'FULL POST /crypto/buy',
  'FULL POST /crypto/buy/:reference/mobile-money/otp',
  'FULL POST /crypto/buy/:reference/mobile-money/retry',
  'FULL POST /crypto/sell',
  'FULL POST /crypto/withdraw',
  'FULL POST /pay/send',
  'FULL POST /pay/send/find-recipient',
  'FULL POST /pay/withdraw',
  'FULL POST /profile/bank-account',
  'FULL POST /profile/mobile-money',
  'FULL POST /profile/mobile-money/account',
  'FULL POST /profile/payment-setup',
  'FULL POST /profile/phone-number/otp',
  'FULL POST /profile/phone-number/verify',
  'FULL POST /profile/push-notification-token',
  'FULL POST /profile/virtual-account',
  'FULL POST /user/change-password',
  'FULL POST /user/delete-account',
  'FULL POST /user/device/logout',
  'FULL POST /user/forgot-pin',
  'FULL POST /user/logout-all',
  'FULL POST /user/pin/change',
  'FULL POST /user/reset-pin',
  'FULL PUT /profile/address',
  'FULL PUT /profile/notification',
  'FULL PUT /profile/push-notification-token',
  'PUBLIC GET /market',
  'PUBLIC GET /market/prices',
  'PUBLIC GET /market/tickers',
  'PUBLIC GET /market/tickers/:symbol',
  'PUBLIC GET /platform/fiat-currencies',
  'PUBLIC GET /platform/kyc-tier-rules/:countryId',
  'PUBLIC GET /platform/settings',
  'PUBLIC GET /rates',
  'PUBLIC GET /rates/:currency',
  'PUBLIC GET /status-check',
  'PUBLIC POST /auth/forgot-password',
  'PUBLIC POST /auth/reset-password',
  'PUBLIC POST /auth/signin',
  'PUBLIC POST /auth/signin/pin',
  'PUBLIC POST /auth/signin/verify',
  'PUBLIC POST /auth/signup',
  'PUBLIC POST /webhooks/crypto',
  'PUBLIC POST /webhooks/dojah',
  'PUBLIC POST /webhooks/flutterWave',
  'PUBLIC POST /webhooks/quidax',
  'SUPPORT GET /support/tickets',
  'SUPPORT GET /support/tickets/:id',
  'SUPPORT GET /support/tickets/unread',
  'SUPPORT POST /support/tickets',
  'SUPPORT POST /support/tickets/:id/close',
  'SUPPORT POST /support/tickets/:id/messages',
  'SUPPORT POST /user/logout',
];

/** Routes as Nest has them, not as anybody remembers them. */
function customerRoutes(app, dist) {
  const { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } = require('@nestjs/common/constants');
  const { MetadataScanner, ModulesContainer } = require('@nestjs/core');
  const { RequestMethod } = require('@nestjs/common');
  const { AuthGuard } = dist('common/guards/auth.guard');
  const { allowsSupportSession } = dist('common/guards/support-session.decorator');
  const controllers = new Set([...app.get(ModulesContainer).values()].flatMap((m) => [...m.controllers.values()].map((c) => c.metatype)).filter((c) => typeof c === 'function'));
  const guarded = (target) => (Reflect.getMetadata(GUARDS_METADATA, target) ?? []).includes(AuthGuard);
  const routes = [];
  for (const controller of controllers) {
    for (const key of new MetadataScanner().getAllMethodNames(controller.prototype)) {
      const handler = controller.prototype[key];
      const verb = Reflect.getMetadata(METHOD_METADATA, handler);
      if (verb === undefined) continue;
      for (const base of [Reflect.getMetadata(PATH_METADATA, controller)].flat()) for (const path of [Reflect.getMetadata(PATH_METADATA, handler)].flat()) {
        const full = `/${[base, path].map((p) => (p ?? '').replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;
        const isGuarded = guarded(controller) || guarded(handler);
        routes.push({ method: RequestMethod[verb], path: full, opens: allowsSupportSession(handler) ? 'SUPPORT' : isGuarded ? 'FULL' : 'PUBLIC', isGuarded, isAdmin: /^\/admin(\/|$)/i.test(full) });
      }
    }
  }
  return routes;
}

async function supportSessionChecks(h) {
  const { app, api, check, prisma, dist, signUpAndIn, signIn, signInCodes, resetLimits, deposit, smtp, fcm, notifyEvents, notificationQueueIdle, capturedLogs, waitFor, PIN, PASSWORD } = h;
  const { call, makeAdmin, tokenOf, is, said } = await adminTools(h);
  const staff = async (...permissions) => { const who = await makeAdmin(permissions); return { ...who, token: await tokenOf(who) }; };
  const boss = await staff('customers:view', 'customers:manage', 'support:view', 'support:manage');
  const logsFrom = capturedLogs.length;

  const change = (who, currentStatus, status) => call('POST', `/customers/${who.userId}/status`, { token: boss.token, body: { currentStatus, status, reason: REASON } });
  const step1 = (who, over = {}) => api('POST', '/auth/signin', { body: { email: who.email, password: PASSWORD, ...over } });
  const step2 = (who, over = {}, code = signInCodes.get(who.email)) => api('POST', '/auth/signin/verify', { body: { userId: who.userId, code, ...over } });
  const supportIn = async (who) => { await resetLimits(); const first = await step1(who, { supportOnly: true }); if (first.status !== 200) return first; return step2(who, { supportOnly: true }); };
  const tickets = (token, path = '') => api('GET', `/support/tickets${path}`, { token });
  const sessionOf = (token) => prisma.userSession.findUnique({ where: { sessionTokenHash: hash(token) } });
  const live = (who, where = {}) => prisma.userSession.count({ where: { userId: who.userId, status: 'ACTIVE', ...where } });

  // --- Which routes ----------------------------------------------------------------------------------------------------------
  const routes = customerRoutes(app, dist);
  const named = routes.filter((r) => !r.isAdmin).map((r) => `${r.opens} ${r.method} ${r.path}`).sort();
  const listed = [...CUSTOMER_ROUTES].sort();
  check(`every customer route (${named.length}) is listed here with who it opens to; a new one, or one that opens to more, fails`, same(named, listed), { new: named.filter((r) => !listed.includes(r)), gone: listed.filter((r) => !named.includes(r)) });
  check('a route open to a support session has the guard, and none of the admin\'s is', routes.filter((r) => r.opens === 'SUPPORT').every((r) => r.isGuarded && !r.isAdmin));

  const ada = await signUpAndIn('ssn_ada', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const bola = await signUpAndIn('ssn_bola', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  await deposit(ada.email, 5000);
  const opened = await api('POST', '/support/tickets', { token: ada.token, headers: { 'idempotency-key': randomUUID() }, body: { category: 'ACCOUNT', subject: 'Before', message: 'Before the freeze' } });
  const others = await api('POST', '/support/tickets', { token: bola.token, headers: { 'idempotency-key': randomUUID() }, body: { category: 'ACCOUNT', subject: 'Bola', message: 'Not yours' } });

  // --- The two steps -----------------------------------------------------------------------------------------------------------
  signInCodes.delete(ada.email);
  const tooSoon = await step1(ada, { supportOnly: true });
  check('an open account: 409 ACCOUNT_OPEN, and no code is sent', is(tooSoon, 409, 'ACCOUNT_OPEN') && !signInCodes.has(ada.email), said(tooSoon));
  await resetLimits();
  await step1(ada);
  const turned = await step2(ada, { supportOnly: true });
  check('a code for a full sign-in, sent back with supportOnly while the account is open: 409, and no session of any kind', is(turned, 409, 'ACCOUNT_OPEN') && (await live(ada, { authMethod: 'OTP' })) === 1 && !turned.body.accessToken, said(turned));
  const guesses = [await step1(ada, { password: 'wrong-Password-1', supportOnly: true }), await step2(ada, { supportOnly: true }, '000000'), await step1(ada, { supportOnly: 'true' })];
  check('a wrong password, a wrong code, and a flag that is not a boolean say nothing about the account', same(guesses.map((r) => r.status), [401, 400, 422]) && guesses.every((r) => r.body.code === undefined), said(guesses));

  await api('POST', '/auth/signin/pin', { body: { userId: ada.userId, pin: PIN } });
  const before = await prisma.user.findUnique({ where: { id: ada.userId } });
  const frozen = await change(ada, 'ACTIVE', 'FROZEN');
  await resetLimits();
  const plain = [await step1(ada), await step1(ada, { supportOnly: false }), await step1(ada, { password: 'wrong-Password-1' })];
  check('a frozen account: today\'s words with ACCOUNT_RESTRICTED after the right password, nothing after a wrong one', frozen.status === 200 && is(plain[0], 401, 'ACCOUNT_RESTRICTED') && is(plain[1], 401, 'ACCOUNT_RESTRICTED') && plain[0].body.message === TODAY && plain[2].status === 401 && keysOf(plain[2].body) === 'message,statusCode' && plain[2].body.message !== TODAY, plain.map((r) => r.body));
  await resetLimits();
  await step1(ada, { supportOnly: true });
  const halfway = await step2(ada);
  check('a code for support, sent back without supportOnly: 401 ACCOUNT_RESTRICTED, no session', is(halfway, 401, 'ACCOUNT_RESTRICTED') && (await live(ada)) === 0, halfway.body);
  const byPin = await api('POST', '/auth/signin/pin', { body: { userId: ada.userId, pin: PIN } });
  const byPinToo = await api('POST', '/auth/signin/pin', { body: { userId: ada.userId, pin: PIN, supportOnly: true } });
  check('no PIN sign-in, and it does not say why', byPin.status === 401 && byPin.body.code === undefined && byPinToo.status === 422 && (await live(ada)) === 0, said([byPin, byPinToo]));
  await prisma.user.update({ where: { id: ada.userId }, data: { isTestUser: true } });
  const asTester = [await step2(ada, { supportOnly: true }, '000000'), await step2(ada, {}, '000000')];
  await prisma.$executeRaw`UPDATE users SET is_test_user = false WHERE id = ${ada.userId}::uuid`;
  check('the flag that skips the code skips it for no support session, and tells nothing without a password', same(asTester.map((r) => r.status), [400, 401]) && asTester.every((r) => r.body.code === undefined) && (await live(ada)) === 0, said(asTester));

  await prisma.user.update({ where: { id: ada.userId }, data: { pinSignInLockedAt: new Date() } });
  const untouched = async () => JSON.stringify([await prisma.user.findUnique({ where: { id: ada.userId } }), await prisma.userProfile.findUnique({ where: { userId: ada.userId } }), await prisma.userDevice.findMany({ where: { userId: ada.userId }, orderBy: { id: 'asc' } })]);
  const stateBefore = await untouched();
  const auditFrom = new Date();
  const madeFrom = Date.now();
  const inside = await supportIn(ada);
  const token = inside.body.accessToken;
  const row = await sessionOf(token);
  check('the answer: the token, its end, the scope and a first name, and nothing more', inside.status === 200 && keysOf(inside.body) === 'accessToken,expiresAt,firstName,scope,success' && inside.body.scope === 'SUPPORT' && inside.body.firstName === before.firstName, inside.body);
  check('it ends 24 hours after it was made', Math.abs(new Date(inside.body.expiresAt) - madeFrom - 24 * HOUR) < 60_000 && row.scope === 'SUPPORT' && row.expiresAt.toISOString() === inside.body.expiresAt, row);
  check('it touches no device, push token, PIN lock, last-seen time or current device', (await untouched()) === stateBefore && row.deviceId === null, [stateBefore, await untouched()]);
  const lines = await prisma.userAuditLog.findMany({ where: { userId: ada.userId, createdAt: { gte: auditFrom } }, orderBy: { createdAt: 'asc' } });
  check('it has its own line in the customer\'s log', same(lines.map((l) => l.action), ['SIGNIN_OTP_SENT', 'USER_SIGNIN_SUPPORT']), lines.map((l) => l.action));
  const again = await step2(ada, { supportOnly: true });
  check('the code works once', again.status === 400, said(again));
  const seen = (await call('GET', `/customers/${ada.userId}`, { token: boss.token })).body.data;
  const newestFull = await prisma.userSession.findFirst({ where: { userId: ada.userId, scope: 'FULL' }, orderBy: { lastActiveAt: 'desc' } });
  check('for staff, the customer was last in the app when they last had a full session', new Date(seen.lastActiveAt ?? 0).getTime() === newestFull.lastActiveAt.getTime(), seen.lastActiveAt);

  // --- What it opens -------------------------------------------------------------------------------------------------------------
  const pathOf = (r) => r.path.replace(/:\w+/g, () => randomUUID());
  const closed = routes.filter((r) => !r.isAdmin && r.opens === 'FULL');
  const asked = [];
  for (const r of closed) asked.push([`${r.method} ${r.path}`, await api(r.method, pathOf(r), { token, ...(r.method === 'GET' ? {} : { body: {} }) })]);
  check(`each of the ${closed.length} other customer routes answers 403 to it, asked for real, and changes nothing`, closed.length > 40 && asked.every(([, r]) => r.status === 403 && r.body.message === 'You can only use support right now.') && (await live(ada)) === 1 && (await untouched()) === stateBefore, asked.filter(([, r]) => r.status !== 403).map(([name, r]) => [name, r.status, r.body.message]));
  const admins = routes.filter((r) => r.isAdmin && !/\/auth\//.test(r.path));
  const asAdmin = await Promise.all(admins.map((r) => call(r.method, pathOf(r).replace(/^\/admin/, ''), { token, ...(r.method === 'GET' ? {} : { body: {} }) })));
  check('no admin route takes it', asAdmin.every((r) => r.status === 401), asAdmin.filter((r) => r.status !== 401).map((r) => r.status));

  const mine = opened.body.data.id;
  const key = () => ({ 'idempotency-key': randomUUID() });
  const uses = {
    list: await tickets(token),
    unread: await tickets(token, '/unread'),
    read: await tickets(token, `/${mine}`),
    write: await api('POST', `/support/tickets/${mine}/messages`, { token, headers: key(), body: { message: 'Why can I not sign in?' } }),
    open: await api('POST', '/support/tickets', { token, headers: key(), body: { category: 'ACCOUNT', subject: 'Help', message: 'Please' } }),
  };
  check('with it the customer lists, reads, opens and answers their own requests', same(Object.values(uses).map((r) => r.status), [200, 200, 200, 201, 201]) && uses.list.body.data.length === 1, said(Object.values(uses)));
  const foreign = [await tickets(token, `/${others.body.data.id}`), await api('POST', `/support/tickets/${others.body.data.id}/messages`, { token, headers: key(), body: { message: 'x' } }), await api('POST', `/support/tickets/${others.body.data.id}/close`, { token })];
  check('and nobody else\'s', foreign.every((r) => r.status === 404), said(foreign));
  const answered = JSON.stringify(Object.values(uses).map((r) => r.body));
  check('no answer says frozen, restricted, why, or anything of the account', !/frozen|restrict|suspend|case|balance|kyc|email/i.test(answered.replace(/Why can I not sign in\?/g, '')), answered);

  // --- When it ends ----------------------------------------------------------------------------------------------------------------
  const age = (ms, ends) => prisma.$executeRaw`UPDATE user_sessions SET created_at = created_at - ${ms}::int * interval '1 millisecond', last_active_at = last_active_at - ${ms}::int * interval '1 millisecond', expires_at = ${ends} WHERE id = ${row.id}::uuid`;
  const endsAt = new Date(Date.now() + HOUR);
  await age(23 * HOUR, endsAt);
  const late = await tickets(token);
  check('after 23 hours without a word it still opens, and using it moves its end by nothing', late.status === 200 && (await sessionOf(token)).expiresAt.getTime() === endsAt.getTime(), late.status);
  const raw = (sql) => prisma.$executeRawUnsafe(sql).then(() => 'done', (e) => String(e.message).includes('support session is not extended') || String(e.message).includes('scope of a session does not change') ? 'refused' : e.message);
  const rules = [await raw(`UPDATE user_sessions SET scope = 'FULL' WHERE id = '${row.id}'`), await raw(`UPDATE user_sessions SET expires_at = expires_at + interval '1 second' WHERE id = '${row.id}'`), await raw(`UPDATE user_sessions SET expires_at = NULL WHERE id = '${row.id}'`), await raw(`UPDATE user_sessions SET scope = 'SUPPORT' WHERE id = '${newestFull.id}'`)];
  check('the database itself refuses another scope, either way, and a later end', same(rules, ['refused', 'refused', 'refused', 'refused']), rules);
  await age(0, new Date(Date.now() - 1000));
  const over = await tickets(token);
  check('at its end it is over', over.status === 401, said(over));
  const out = await supportIn(ada);
  const left = await api('POST', '/user/logout', { token: out.body.accessToken });
  check('signing out ends it, and no push of any device', left.status === 200 && (await tickets(out.body.accessToken)).status === 401 && (await sessionOf(out.body.accessToken)).status === 'REVOKED' && (await untouched()) === stateBefore, said(left));

  const ends = [];
  for (const [from, to] of [['FROZEN', 'ACTIVE'], ['FROZEN', 'SUSPENDED']]) {
    const held = (await supportIn(ada)).body.accessToken;
    const worked = (await tickets(held)).status;
    const moved = await change(ada, from, to);
    const stored = (await sessionOf(held)).status;
    const now = (await tickets(held)).status;
    const other = await supportIn(ada);
    await change(ada, to, 'FROZEN');
    ends.push({ to, worked, moved: moved.status, stored, now, again: (await tickets(held)).status, other: [other.status, other.body.code] });
  }
  check('lifted or suspended, it ends in the same step, and does not come back with the next freeze', ends.every((e) => e.worked === 200 && e.moved === 200 && e.stored === 'REVOKED' && e.now === 401 && e.again === 401), ends);
  check('a suspended account gets today\'s answer with supportOnly too, and no code', same(ends[1].other, [401, undefined]) && same(ends[0].other, [409, 'ACCOUNT_OPEN']), ends);
  const signedOut = (await supportIn(ada)).body.accessToken;
  await call('POST', `/customers/${ada.userId}/sign-out-all`, { token: boss.token, body: { reason: REASON } });
  check('staff signing the customer out everywhere ends it too', (await tickets(signedOut)).status === 401);
  // A row as no code of ours leaves it: the guard asks for the account as it is now, whatever the session says.
  const kept = (await supportIn(ada)).body.accessToken;
  const states = [];
  for (const data of [{ accountStatus: 'ACTIVE' }, { accountStatus: 'SUSPENDED' }, { accountStatus: 'FROZEN', deletedAt: new Date() }, { accountStatus: 'FROZEN', deletedAt: null }]) { await prisma.user.update({ where: { id: ada.userId }, data }); states.push((await tickets(kept)).status); }
  const full = await signIn(bola.email);
  await prisma.user.update({ where: { id: bola.userId }, data: { accountStatus: 'FROZEN' } });
  states.push((await tickets(full.token)).status);
  await prisma.user.update({ where: { id: bola.userId }, data: { accountStatus: 'ACTIVE' } });
  check('a support session needs a frozen account, a full one an active one, whatever the session row says', same(states, [401, 401, 401, 200, 401]), states);

  // --- Told by email -----------------------------------------------------------------------------------------------------------------
  const ticket = await prisma.supportTicket.findUnique({ where: { id: mine } });
  const replyAs = (id, message, replyKey = randomUUID()) => call('POST', `/support/${id}/replies`, { token: boss.token, body: { message }, headers: { 'idempotency-key': replyKey } });
  const mailsTo = (who) => smtp.sent.filter((m) => m.to === who.email && /support request/i.test(m.subject));
  const pushesBefore = fcm.sent.length;
  const replyKey = randomUUID();
  const reply = await replyAs(mine, 'ANSWERWORD your papers', replyKey);
  await notificationQueueIdle();
  const first = mailsTo(ada);
  check('a staff answer sends a frozen customer one email: that there is one, to which request', reply.status === 201 && first.length === 1 && first[0].subject.includes(ticket.number) && first[0].text.includes(ticket.number) && !/ANSWERWORD|frozen|restrict|suspend|Before/i.test(first[0].subject + first[0].text) && fcm.sent.length === pushesBefore, first);
  await replyAs(mine, 'ANSWERWORD your papers', replyKey);
  await notificationQueueIdle();
  const onceMore = mailsTo(ada).length;
  await replyAs(mine, 'ANSWERWORD and more');
  await notificationQueueIdle();
  check('the same answer sent again sends none, the next one does', onceMore === 1 && mailsTo(ada).length === 2, mailsTo(ada).length);
  await replyAs(others.body.data.id, 'ANSWERWORD for bola');
  await notificationQueueIdle();
  check('a customer who is not frozen gets no email, and their push as before', mailsTo(bola).length === 0 && (await prisma.supportMessage.count({ where: { ticketId: others.body.data.id, emailedAt: { not: null } } })) === 0);
  smtp.failAll = true;
  await replyAs(mine, 'ANSWERWORD while mail is down');
  await waitFor(() => smtp.tries > 0);
  const unsent = await prisma.supportMessage.findFirst({ where: { ticketId: mine }, orderBy: { sequence: 'desc' } });
  smtp.failAll = false;
  const retried = await waitFor(async () => mailsTo(ada).length === 3, 20_000);
  check('an email that fails is tried again until it is sent', unsent.emailedAt === null && Boolean(retried), mailsTo(ada).length);
  await notificationQueueIdle();
  check('the notice itself never left the ids', !/ANSWERWORD|@e2e/.test(JSON.stringify(notifyEvents.filter((e) => e.kind === 'support.replied'))));

  // --- At the same moment ---------------------------------------------------------------------------------------------------------------
  /** Meets `act` and the second step of a sign-in `rounds` times; what must hold when both are over is asked of the rows. */
  const meet = async (rounds, { start, act, supportOnly }) => {
    const outcomes = [];
    for (let round = 0; round < rounds; round += 1) {
      await prisma.user.update({ where: { id: ada.userId }, data: { accountStatus: start, deletedAt: null } });
      await prisma.userSession.updateMany({ where: { userId: ada.userId }, data: { status: 'REVOKED' } });
      await resetLimits();
      const asking = await step1(ada, supportOnly ? { supportOnly } : {});
      if (asking.status !== 200) throw new Error(JSON.stringify(asking.body));
      // The sign-in hashes a code first, so the other side is held back by more each round: both orders happen.
      const [signedIn, acted] = await Promise.all([step2(ada, supportOnly ? { supportOnly } : {}), new Promise((go) => setTimeout(go, round * 4)).then(act)]);
      const user = await prisma.user.findUnique({ where: { id: ada.userId } });
      outcomes.push({ signIn: signedIn.status, code: signedIn.body.code, act: acted.status, status: user.accountStatus, deleted: user.deletedAt !== null, support: await live(ada, { scope: 'SUPPORT' }), full: await live(ada, { scope: 'FULL' }), opens: signedIn.body.accessToken ? (await tickets(signedIn.body.accessToken)).status : null });
    }
    return outcomes;
  };
  const tally = (outcomes) => outcomes.reduce((all, o) => { const k = `${o.signIn}${o.code ? ` ${o.code}` : ''}`; return { ...all, [k]: (all[k] ?? 0) + 1 }; }, {});
  const lifting = await meet(16, { start: 'FROZEN', supportOnly: true, act: () => change(ada, 'FROZEN', 'ACTIVE') });
  check('lifted at the moment of a support sign-in, 16 times: no support session is left on an open account', lifting.every((o) => o.act === 200 && o.status === 'ACTIVE' && o.support === 0 && o.full === 0 && o.opens !== 200), { tally: tally(lifting), lifting });
  const suspending = await meet(16, { start: 'FROZEN', supportOnly: true, act: () => change(ada, 'FROZEN', 'SUSPENDED') });
  check('suspended at that moment, 16 times: none is left', suspending.every((o) => o.act === 200 && o.support === 0 && o.full === 0 && o.opens !== 200), { tally: tally(suspending), suspending });
  const freezing = await meet(16, { start: 'ACTIVE', supportOnly: undefined, act: () => change(ada, 'ACTIVE', 'FROZEN') });
  check('frozen at the moment of a full sign-in, 16 times: no full session is left, and none turned into a support one', freezing.every((o) => o.act === 200 && o.status === 'FROZEN' && o.support === 0 && o.full === 0 && o.opens !== 200), { tally: tally(freezing), freezing });
  const UserService = dist('modules/user/user.service').UserService;
  const asOwner = async () => { const user = await prisma.user.findUnique({ where: { id: ada.userId }, include: { profile: true } }); return app.get(UserService, { strict: false }).deleteAccount({ user, sessionId: undefined, headers: {}, ip: '127.0.0.1' }, { currentPassword: PASSWORD, confirmDelete: true }).then(() => ({ status: 200 }), (e) => ({ status: e.status ?? 500, message: e.message })); };
  const deleting = await meet(16, { start: 'FROZEN', supportOnly: true, act: asOwner });
  check('closed at that moment, 16 times: none is left on a closed account', deleting.every((o) => o.act === 200 && o.deleted && o.support === 0 && o.opens !== 200), { tally: tally(deleting), deleting });
  check('in those meetings the sign-in came first in some and last in others', [lifting, suspending, deleting].every((set) => Object.keys(tally(set)).length > 1), [lifting, suspending, freezing, deleting].map(tally));

  const printed = capturedLogs.slice(logsFrom).join('\n');
  check('no token, code or address is in the log', !printed.includes(token) && !printed.includes(ada.email) && !/ANSWERWORD/.test(printed));
}

module.exports = { supportSessionChecks };
