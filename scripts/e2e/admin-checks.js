'use strict';
/**
 * D-034, docs-admin-design.md: the admin API. adminLogicChecks is the pure logic (the RFCs' own vectors included);
 * adminChecks goes over real HTTP, with every route taken from the running app's own table.
 */
const { execFile } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const path = require('node:path');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const threw = (run) => { try { run(); return null; } catch (error) { return error; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pick = (list) => list[Math.floor(Math.random() * list.length)];

// ---------------------------------------------------------------------------------------------------------------------
async function adminLogicChecks({ check, dist, prisma, app }) {
  const admin = (file) => dist(`modules/admin/${file}`);

  // --- One-time codes -------------------------------------------------------------------------------------------------
  const { hotp, matchTotp, totpStep, base32, otpauthUrl } = admin('auth/totp');
  const rfcSecret = Buffer.from('12345678901234567890');
  const rfc4226 = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  check('RFC 4226 appendix D: the ten HOTP values', same(rfc4226, rfc4226.map((_, n) => hotp(rfcSecret, n))));
  const rfc6238 = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
  check('RFC 6238 appendix B: the six SHA-1 TOTP values', rfc6238.every(([at, code]) => hotp(rfcSecret, totpStep(new Date(at * 1000)), 8) === code));
  check('RFC 4648: base32 of the test vectors, unpadded', same(['', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar'].map((t) => base32(Buffer.from(t))), ['', 'MY', 'MZXQ', 'MZXW6', 'MZXW6YQ', 'MZXW6YTB', 'MZXW6YTBOI']));
  const now = new Date('2026-12-14T10:00:10Z');
  const step = totpStep(now);
  const drift = [-2, -1, 0, 1, 2].map((d) => matchTotp(rfcSecret, hotp(rfcSecret, step + d), now, null));
  check('a code is taken one step early or late, not two', same(drift, [null, step - 1, step, step + 1, null]), drift);
  check('a code is refused when its step, or a later one, was taken before',
    matchTotp(rfcSecret, hotp(rfcSecret, step), now, step) === null && matchTotp(rfcSecret, hotp(rfcSecret, step - 1), now, step) === null && matchTotp(rfcSecret, hotp(rfcSecret, step + 1), now, step) === step + 1
    && ['', '12345', '1234567', 'abcdef', '12 456'].every((bad) => matchTotp(rfcSecret, bad, now, null) === null));
  const url = new URL(otpauthUrl('ABC', 'ada+x@example.com'));
  check('the QR address names the issuer, account, algorithm, digits and period', url.protocol === 'otpauth:' && url.searchParams.get('secret') === 'ABC' && url.searchParams.get('period') === '30' && url.searchParams.get('digits') === '6' && !url.search.includes('+') && decodeURIComponent(url.pathname).endsWith('TENCOINX Admin:ada+x@example.com'), url.href);

  // --- The stored secret ----------------------------------------------------------------------------------------------
  const { sealTotpSecret, openTotpSecret, totpKeysFrom, needsReseal } = admin('auth/totp-seal');
  const key = (id) => ({ id, key: randomBytes(32) });
  const [a, b] = [key('a'), key('b')];
  const ring = (current, ...others) => ({ current, byId: new Map([current, ...others].map((k) => [k.id, k.key])) });
  const [me, you] = [randomUUID(), randomUUID()];
  const secret = randomBytes(20);
  const sealed = sealTotpSecret(totpKeysFrom(ring(a)), secret, me);
  const tampered = `${sealed.slice(0, -6)}${sealed.slice(-6).split('').reverse().join('')}`;
  check('an authenticator secret opens for its admin only: not for another, not tampered, not with another key',
    openTotpSecret(totpKeysFrom(ring(a)), sealed, me).equals(secret) && threw(() => openTotpSecret(totpKeysFrom(ring(a)), sealed, you)) && (tampered === sealed || threw(() => openTotpSecret(totpKeysFrom(ring(a)), tampered, me))) && threw(() => openTotpSecret(totpKeysFrom(ring(b)), sealed, me)));
  const rawKeys = { currentId: 'a', byId: new Map([['a', a.key]]) };
  check('it is not sealed with the ID-number key itself: that key does not open it', threw(() => openTotpSecret(rawKeys, sealed, me)) && !totpKeysFrom(ring(a)).byId.get('a').equals(a.key));
  const rotated = totpKeysFrom(ring(b, a));
  check('after a key change it still opens, and is known to need sealing again', openTotpSecret(rotated, sealed, me).equals(secret) && needsReseal(rotated, sealed) && !needsReseal(rotated, sealTotpSecret(rotated, secret, me)));

  // --- Permissions ----------------------------------------------------------------------------------------------------
  const { holdsAll, holds, PERMISSION_KEYS, EVERYTHING } = admin('access/permissions');
  const random = () => PERMISSION_KEYS.filter(() => Math.random() < 0.4);
  const subset = Array.from({ length: 2000 }, () => [random(), random()]).every(([held, wanted]) => holdsAll(held, wanted) === wanted.every((p) => held.includes(p)));
  check('granting: exactly when every permission is held; "*" holds all; all the named ones do not make "*"',
    subset && holdsAll([EVERYTHING], PERMISSION_KEYS) && holdsAll([EVERYTHING], [EVERYTHING]) && !holdsAll(PERMISSION_KEYS, [EVERYTHING]) && holdsAll([], []) && !holds(PERMISSION_KEYS, 'made:up') && PERMISSION_KEYS.length === 24);
  const { SYSTEM_ROLES } = admin('roles/system-roles');
  check('only Super Admin has "*", and the Auditor role can change nothing', SYSTEM_ROLES.filter((r) => r.permissions.includes(EVERYTHING)).length === 1 && SYSTEM_ROLES.find((r) => r.key === 'auditor').permissions.every((p) => p.endsWith(':view')));

  // --- Cursors --------------------------------------------------------------------------------------------------------
  const { encodeCursor, decodeCursor, mergeNewestFirst, newestFirst, pageOf } = admin('shared/cursor');
  const at = '2026-12-14T10:00:00.123456Z';
  const id = randomUUID();
  const forged = ['x', Buffer.from(`${at}|${id}|x`).toString('base64url'), Buffer.from(`${at}|' OR 1=1`).toString('base64url'), Buffer.from(`2026-99-14T10:00:00.123456Z|${id}`).toString('base64url'), Buffer.from(`2026-12-14|${id}`).toString('base64url')];
  check('a cursor keeps the microseconds; anything else is a 400', same(decodeCursor(encodeCursor({ at, id })), { at, id }) && decodeCursor(undefined) === null && forged.every((text) => threw(() => decodeCursor(text))?.getStatus?.() === 400));
  const mergeRight = Array.from({ length: 300 }, () => {
    // Few distinct times, so ties within and across lists are the rule.
    const all = Array.from({ length: 40 }, () => ({ at: `2026-12-14T10:00:00.00000${Math.floor(Math.random() * 4)}Z`, id: randomUUID(), list: Math.floor(Math.random() * 3) })).sort(newestFirst);
    const limit = 1 + Math.floor(Math.random() * 9);
    const seen = [];
    for (let cursor = null; ;) {
      const after = (row) => cursor === null || newestFirst(cursor, row) < 0;
      const lists = [0, 1, 2].map((n) => all.filter((row) => row.list === n && after(row)).slice(0, limit + 1));
      const { rows, nextCursor } = pageOf(mergeNewestFirst(lists, limit + 1), limit);
      seen.push(...rows);
      if (!nextCursor) break;
      cursor = decodeCursor(nextCursor);
    }
    return same(seen, all);
  }).every(Boolean);
  check('three lists merged page by page are the whole, in order, once each (300 random mixes full of ties)', mergeRight);

  // --- Masks ----------------------------------------------------------------------------------------------------------
  const { maskEmail, maskPhone, maskAccount, maskAddress, maskFreeText } = admin('shared/mask');
  const masks = [maskEmail('adaobi@gmail.com'), maskEmail('a@b.co'), maskEmail('broken'), maskPhone('2348012345678'), maskPhone(null), maskPhone('12345'), maskAccount('0123456789'), maskAccount('12345'), maskAddress('TXYZabcdefghijklmnopqrstuvwx9kLm'), maskAddress('short'), maskAddress(null)];
  check('masks', same(masks, ['a***@gmail.com', 'a***@b.co', '***', '+234****5678', null, '****', '****6789', '****', 'TXYZab****9kLm', '****', null]), masks);
  const free = maskFreeText('Sent 5 USDT to TXYZabcdefghijklmnopqrstuvwx9kLm for ada@x.com or 08012345678');
  check('free text loses addresses, emails and long numbers', free === 'Sent 5 USDT to TXYZab****9kLm for [email] or [number]', free);

  // --- Passwords and recovery codes -----------------------------------------------------------------------------------
  const { assertStrongPassword } = admin('auth/password-policy');
  const about = { email: 'adaobi@tencoinx.test', name: 'Ada Obi' };
  const weak = ['mypassword1234', 'short1!', 'aaaaaaaaaaaaaaaa', 'adaobi-adaobi1', 'Password123456', 'tencoinx2026!', 'x'.repeat(129)];
  check('weak passwords are refused, a long phrase is not', weak.every((p) => threw(() => assertStrongPassword(p, about))) && !threw(() => assertStrongPassword('correct horse battery staple', about)), weak.filter((p) => !threw(() => assertStrongPassword(p, about))));
  const { newRecoveryCodes, recoveryCodeHash } = admin('auth/recovery-codes');
  const { codes, hashes } = newRecoveryCodes();
  check('ten different recovery codes; one matches however it is typed', new Set(codes).size === 10 && codes.every((c) => /^([A-Z2-7]{4}-){3}[A-Z2-7]{4}$/.test(c)) && recoveryCodeHash(` ${codes[0].toLowerCase().replaceAll('-', ' ')} `) === hashes[0] && recoveryCodeHash('123456') === null);

  // --- Configuration --------------------------------------------------------------------------------------------------
  const { adminApiConfig, adminAppOrigin } = dist('config/env.config');
  const withEnv = (values, run) => {
    const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
    const set = (all) => { for (const [name, value] of Object.entries(all)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } };
    set(values);
    try { return run(); } finally { set(before); }
  };
  const start = (values) => withEnv({ NODE_ENV: 'production', APP_ENV: undefined, ADMIN_API_ENABLED: undefined, ADMIN_SERVER_KEY: undefined, ...values }, () => threw(adminApiConfig)?.message ?? 'starts');
  const good = randomBytes(32).toString('base64');
  const weakKeys = ['short', randomBytes(31).toString('base64'), randomBytes(31).toString('hex'), 'a'.repeat(64), 'not base64 !!'.repeat(5)];
  check('a production API does not start without ADMIN_SERVER_KEY, nor any API with a weak one; the message never quotes it',
    /ADMIN_SERVER_KEY is not set/.test(start({})) && /is not set/.test(start({ ADMIN_SERVER_KEY: ' ' })) && /is not set/.test(start({ NODE_ENV: 'test', APP_ENV: 'production' }))
    && weakKeys.every((k) => ['production', 'development'].every((NODE_ENV) => { const said = start({ NODE_ENV, ADMIN_SERVER_KEY: k }); return /at least 32 random bytes/.test(said) && !said.includes(k); }))
    && start({ ADMIN_SERVER_KEY: good }) === 'starts' && start({ ADMIN_SERVER_KEY: randomBytes(32).toString('hex') }) === 'starts' && start({ ADMIN_API_ENABLED: '0' }) === 'starts' && start({ NODE_ENV: 'development' }) === 'starts', weakKeys.map((k) => start({ ADMIN_SERVER_KEY: k })));
  check('turned off, the key opens nothing', withEnv({ ADMIN_API_ENABLED: '0', ADMIN_SERVER_KEY: good }, () => adminApiConfig().serverKey) === null);
  const origin = (value) => withEnv({ ADMIN_APP_URL: value }, () => { const error = threw(adminAppOrigin); return error ? 'refused' : adminAppOrigin(); });
  check('links go to an https origin only', same(['https://admin.x.com', 'http://localhost:3000', '', 'http://admin.x.com', 'https://admin.x.com/path', 'javascript:alert(1)', 'https://u:p@x.com'].map(origin), ['https://admin.x.com', 'http://localhost:3000', null, 'refused', 'refused', 'refused', 'refused']));
  const { AddressAllowlist } = admin('access/address-allowlist');
  const list = new AddressAllowlist(['203.0.113.7', '198.51.100.0/24', '2001:db8::/32']);
  check('the address allowlist: addresses and ranges, v4 and v6; unknown is refused; empty lets all; a typo stops the app',
    ['203.0.113.7', '198.51.100.9', '2001:db8:1::1'].every((ip) => list.allows(ip)) && ['203.0.113.8', '198.51.101.1', '2001:db9::1', null].every((ip) => !list.allows(ip)) && new AddressAllowlist([]).allows(null) && ['x', '1.2.3.4/33', '1.2.3.4/', '1.2.3/8', '1.2.3.4/8/8'].every((e) => threw(() => new AddressAllowlist([e]))));
  const { readAddress } = dist('common/admin/admin-gate');
  check('X-Admin-Client-Ip is one address or nothing', same([' 203.0.113.7 ', '::ffff:203.0.113.7', '2001:DB8::1', '203.0.113.7, 1.1.1.1', 'localhost', 'fe80::1%eth0', undefined, ['1.1.1.1']].map(readAddress), ['203.0.113.7', '203.0.113.7', '2001:db8::1', null, null, null, null, null]));
  const { withoutLinkSecret } = dist('utils/text.util');
  const { scrubText } = dist('common/observability/sentry-scrub');
  const linkSecret = randomBytes(32).toString('base64url');
  check('an invitation link\'s secret is cut from logged paths and error reports', [withoutLinkSecret(`/api/admin/auth/invitations/${linkSecret}`), scrubText(`GET https://x/api/admin/auth/invitations/${linkSecret}/`)].every((t) => !t.includes(linkSecret) && t.includes('/invitations/:token')) && withoutLinkSecret('/api/admin/auth/invitations/accept') === '/api/admin/auth/invitations/accept');

  // --- Default deny ---------------------------------------------------------------------------------------------------
  const { Controller, Get, Post } = require('@nestjs/common');
  const { routesOf, AdminRoutes } = admin('access/admin-routes.service');
  const { AdminController } = admin('access/admin-controller.decorator');
  const { RequirePermission, RequireStepUp } = admin('access/admin-access');
  const controller = (decorate, method, ...marks) => {
    class Made { run() {} }
    const property = Object.getOwnPropertyDescriptor(Made.prototype, 'run');
    for (const mark of [method('x'), ...marks]) mark(Made.prototype, 'run', property);
    decorate(Made);
    return Made;
  };
  const refusals = [
    [controller(AdminController('new'), Get), /does not say who may call it/],
    [controller(Controller('admin/new'), Get, RequirePermission('team:view')), /without AdminGuard/],
    [controller(Controller('Admin'), Get, RequirePermission('team:view')), /without AdminGuard/],
    [controller(AdminController('new'), Post, RequirePermission('team:manage')), /without @RequireStepUp/],
  ].map(([made, message]) => message.test(threw(() => routesOf(made))?.message ?? ''));
  const declared = controller(AdminController('new'), Post, RequirePermission('team:manage'), RequireStepUp());
  const routes = new AdminRoutes({ values: () => [{ controllers: new Map([['a', { metatype: declared }]]) }] });
  const undeclared = new AdminRoutes({ values: () => [{ controllers: new Map([['a', { metatype: controller(AdminController('new'), Get) }]]) }] });
  check('an admin handler that names no permission, has no guard, or writes without a fresh code stops the app from starting', refusals.every(Boolean) && routes.list().length === 1 && threw(() => undeclared.onModuleInit()), refusals);

  // --- The audit log's own rule ---------------------------------------------------------------------------------------
  const { AdminAudit } = admin('audit/admin-audit.service');
  const audit = app.get(AdminAudit, { strict: false });
  const before = await prisma.adminAuditLog.count();
  const client = { ipAddress: null, userAgent: null, requestId: null };
  const outcomes = await Promise.all(['passwordHash', 'totpSecretEnc', 'token', 'recoveryCode', 'bvn', 'identityNumber', 'email', 'phone'].map((field) => audit.record(prisma, { actor: null, client }, { action: 'x.y', resource: 'x', description: 'x', changes: [{ field, before: null, after: 'x' }] }).then(() => 'written', () => 'refused')));
  check('the audit helper refuses the values of secrets and personal data', outcomes.every((o) => o === 'refused') && (await prisma.adminAuditLog.count()) === before, outcomes);
}

// ---------------------------------------------------------------------------------------------------------------------
async function adminChecks(h) {
  const { app, check, prisma, dist, capturedLogs, signUpAndIn, signIn, resetLimits, withPatched, addPayoutAccount, deposit, oxs, waitFor, baseUrl, originalFetch, SECRETS, MailService, PIN } = h;
  const admin = (file) => dist(`modules/admin/${file}`);
  const get = (type) => app.get(type, { strict: false });
  const SERVER_KEY = SECRETS.adminServerKey;
  const PASSWORD = 'plum-Orbit-kettle-93';
  const secrets = [PASSWORD]; // nothing in here may be found in a log line or a stored row
  const keep = (text) => { secrets.push(text); return text; };

  // --- Tools ----------------------------------------------------------------------------------------------------------
  let lastIp = 0;
  const newIp = () => { lastIp += 1; return `198.18.${Math.floor(lastIp / 250)}.${(lastIp % 250) + 1}`; };
  const HOME = newIp();
  /** One call as the admin's server makes it. `key` null: without one. */
  const call = async (method, route, { token, body, ip = HOME, key = SERVER_KEY, headers = {} } = {}) => {
    const response = await originalFetch(`${baseUrl}/admin${route}`, {
      method,
      headers: {
        ...(key === null ? {} : { 'x-admin-server-key': key }), ...(ip === null ? {} : { 'x-admin-client-ip': ip }), 'user-agent': 'e2e-admin',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json, headers: response.headers };
  };
  const is = (response, status, code) => response.status === status && (code === undefined || response.body.code === code);
  const said = (responses) => [responses].flat().map((r) => [r.status, r.body.code, r.body.message]);
  const lastLog = (where = {}) => prisma.adminAuditLog.findFirst({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  /** One change of one field in a log row. jsonb does not keep the order of keys. `before` may be the start of a name. */
  const changed = ({ metadata: { changes } }, field, before, after) => changes.length === 1 && changes[0].field === field && same(changes[0].after, after) && (typeof before === 'string' ? changes[0].before.startsWith(before) : same(changes[0].before, before));
  const logs = (where) => prisma.adminAuditLog.count({ where });
  const clearAttempts = () => prisma.adminAttemptWindow.deleteMany();

  const { hotp, totpStep, newTotpSecret } = admin('auth/totp');
  const { sealTotpSecret, totpKeysFrom } = admin('auth/totp-seal');
  const keys = totpKeysFrom(dist('config/env.config').identityKeysFromEnv());
  const { AdminSessions } = admin('auth/admin-sessions.service');
  const sessions = get(AdminSessions);
  const { seedSystemRoles } = admin('roles/admin-roles.seed');
  const passwordHash = await dist('utils/crypto.util').createPasswordHash(PASSWORD);
  await prisma.$transaction((tx) => seedSystemRoles(tx));
  const roleByKey = (systemKey) => prisma.adminRole.findUniqueOrThrow({ where: { systemKey } });
  const superRole = await roleByKey('super-admin');

  let made = 0;
  /** An admin with a password and an authenticator: a role of its own with `permissions`, or the given one. */
  const makeAdmin = async (permissions, data = {}) => {
    made += 1;
    const id = randomUUID();
    const secret = newTotpSecret();
    const roleId = data.roleId ?? (await prisma.adminRole.create({ data: { name: `E2E role ${made}`, permissions } })).id;
    const row = await prisma.adminUser.create({ data: { id, email: `staff${made}@staff.tencoinx.test`, name: `Staff ${made}`, status: 'ACTIVE', passwordHash, totpSecretEnc: sealTotpSecret(keys, secret, id), ...data, roleId } });
    return { id, email: row.email, name: row.name, roleId, secret };
  };
  const codeOf = (who, stepsAway = 0) => hotp(who.secret, totpStep(new Date()) + stepsAway);
  /** Forgets the last code, so the one of this half minute works again. */
  const freshCode = async (who) => { await prisma.adminUser.update({ where: { id: who.id }, data: { totpLastStep: null } }); return codeOf(who); };
  const clientAt = (ip = HOME) => ({ ipAddress: ip, userAgent: 'e2e-admin', requestId: null });
  /** A session without going through the sign-in, stepped up unless told. */
  const sessionOf = async (who, { steppedUp = true, ip = HOME } = {}) => { const { token, sessionId } = await prisma.$transaction((tx) => sessions.open(tx, who.id, clientAt(ip), new Date(), steppedUp)); return { token: keep(token), sessionId }; };
  const tokenOf = async (who, options) => (await sessionOf(who, options)).token;
  const login = (who, options = {}) => call('POST', '/auth/login', { ...options, body: { email: who.email, password: options.password ?? PASSWORD } });
  const verify = (challenge, code, options = {}) => call('POST', '/auth/login/verify', { ...options, body: { challenge, code } });
  const me = (token, options) => call('GET', '/auth/me', { ...options, token });
  const alive = async (token) => (await me(token)).status === 200;

  const sent = []; // emails with links
  const restoreMail = MailService.prototype.sendAdminLink;
  MailService.prototype.sendAdminLink = async (email, name, link) => { sent.push({ email, name, ...link, token: keep(new URL(link.url).searchParams.get('token')) }); return true; };
  const mailTo = (email) => waitFor(async () => sent.findLast((mail) => mail.email === email));

  try {
    // --- The gate -----------------------------------------------------------------------------------------------------
    const unknownRoute = await h.api('GET', '/nothing-here');
    const asUnknown = (r, route) => r.status === 404 && same(Object.keys(r.body).sort(), Object.keys(unknownRoute.body).sort()) && r.body.message === `Cannot GET ${route}`;
    const wrongKeys = { none: null, wrong: randomBytes(32).toString('base64'), shorter: SERVER_KEY.slice(0, -1), longer: `${SERVER_KEY}A`, short: 'x', empty: '' };
    const auditBefore = await prisma.adminAuditLog.count();
    const refused = {};
    for (const [name, key] of Object.entries(wrongKeys)) refused[name] = await call('GET', '/auth/me', { key, ip: '203.0.113.99' });
    check('server key: none, wrong, shorter, longer, short and empty are all the 404 of an address that does not exist, a forged X-Admin-Client-Ip beside them included',
      Object.values(refused).every((r) => asUnknown(r, '/api/admin/auth/me')) && (await prisma.adminAuditLog.count()) === auditBefore, Object.entries(refused).map(([name, r]) => [name, r.status, r.body]));
    const spellings = ['/ADMIN/auth/me', '/Admin/auth/me/', '//admin/auth/me', '/%61dmin/auth/me', '/admin//auth/me', '/./admin/auth/me', '/admin;x/auth/me'];
    const spelled = await Promise.all(spellings.map((route) => h.api('GET', route)));
    check('no other spelling of the path gets past the gate', spelled.every((r) => r.status === 404), spelled.map((r, i) => [spellings[i], r.status]));
    const preflight = await originalFetch(`${baseUrl}/admin/auth/login`, { method: 'OPTIONS', headers: { origin: 'https://evil.test', 'access-control-request-method': 'POST' } });
    const broken = await originalFetch(`${baseUrl}/admin/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    check('without the key nothing else runs first: a preflight and a broken body are 404 too', preflight.status === 404 && broken.status === 404, [preflight.status, broken.status]);
    const { adminGate } = dist('common/admin/admin-gate');
    const closed = await new Promise((resolve) => { adminGate(null)({ headers: { 'x-admin-server-key': SERVER_KEY }, originalUrl: '/api/admin', method: 'GET' }, { status: (s) => ({ json: () => resolve(s) }) }, () => resolve('opened')); });
    check('with no key configured, nothing opens it', closed === 404, closed);

    // --- Every route --------------------------------------------------------------------------------------------------
    const { AdminRoutes } = admin('access/admin-routes.service');
    const routes = get(AdminRoutes).list();
    const pathOf = (route) => route.path.replace(/^admin/, '').replace(':kind', 'FIAT').replace(':token', 'x'.repeat(43)).replace(/:\w+/g, () => randomUUID());
    const bodyFor = (route) => (route.method === 'GET' || route.method === 'DELETE' ? undefined : {});
    const onEvery = (which, options) => Promise.all(routes.filter(which).map(async (route) => ({ route, r: await call(route.method, pathOf(route), { body: bodyFor(route), ...(await options(route)) }) })));
    const misses = (answers, status, code) => answers.filter(({ r }) => !is(r, status, code)).map(({ route, r }) => [route.handler, r.status, r.body.code]);
    const guarded = (route) => route.access.kind !== 'public';
    check(`the app declares its ${routes.length} admin routes, 6 of them before a session`, routes.length === 35 && routes.filter((r) => !guarded(r)).length === 6, routes.map((r) => `${r.method} ${r.path} ${r.access.permission ?? r.access.kind}`));
    const noKey = await onEvery(() => true, async () => ({ key: null }));
    check('every admin route is a 404 without the server key', misses(noKey, 404).length === 0, misses(noKey, 404));
    const noSession = await onEvery(guarded, async () => ({}));
    check('every guarded route is SESSION_ENDED without a session', misses(noSession, 401, 'SESSION_ENDED').length === 0, misses(noSession, 401, 'SESSION_ENDED'));
    const customer = await signUpAndIn('adm_ada', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const asCustomer = await onEvery(guarded, async () => ({ token: customer.token }));
    check('every guarded route is SESSION_ENDED with a customer\'s token', misses(asCustomer, 401, 'SESSION_ENDED').length === 0, misses(asCustomer, 401, 'SESSION_ENDED'));
    const { PERMISSION_KEYS } = admin('access/permissions');
    const lacking = new Map();
    for (const permission of new Set(routes.flatMap((r) => r.access.permission ?? []))) lacking.set(permission, await tokenOf(await makeAdmin(PERMISSION_KEYS.filter((p) => p !== permission))));
    const needsPermission = (route) => route.access.kind === 'permission';
    const denials = await logs({ action: 'access.denied' });
    const without = await onEvery(needsPermission, async (route) => ({ token: lacking.get(route.access.permission) }));
    check('every route is FORBIDDEN to an admin with every permission but its own, and each refusal is logged',
      misses(without, 403, 'FORBIDDEN').length === 0 && (await logs({ action: 'access.denied' })) === denials + without.length, misses(without, 403, 'FORBIDDEN'));
    const root = await makeAdmin(null, { roleId: superRole.id });
    const notSteppedUp = await tokenOf(root, { steppedUp: false });
    const steps = await onEvery((route) => route.stepUp, async () => ({ token: notSteppedUp }));
    check(`every sensitive route (${steps.length}) is STEP_UP_REQUIRED without a fresh code`, steps.length === 13 && misses(steps, 403, 'STEP_UP_REQUIRED').length === 0, misses(steps, 403, 'STEP_UP_REQUIRED'));
    const unknownFields = await onEvery((route) => guarded(route) && route.method !== 'DELETE' && route.method !== 'GET' && !/logout|recovery|enable|resend|reset-auth/.test(route.path), async () => ({ token: await tokenOf(root), body: { surprise: 1 } }));
    check('a body with an unknown field is refused', misses(unknownFields, 422).length === 0 && unknownFields.every(({ r }) => r.body.message.some((m) => /surprise should not exist/.test(m))), misses(unknownFields, 422));
    const rootToken = await tokenOf(root);
    const customerRoutes = ['/user/me', '/user/overview', '/pay/beneficiaries', '/crypto/assets', '/profile/settings'];
    const asAdmin = await Promise.all(customerRoutes.map((route) => h.api('GET', route, { token: rootToken })));
    check('an admin\'s token opens no customer route', asAdmin.every((r) => r.status === 401 || r.status === 404) && asAdmin.filter((r) => r.status === 401).length >= 3, asAdmin.map((r) => r.status));
    check('no admin answer may be stored, refusals included', [await me(rootToken), await me('x'.repeat(43)), without[0].r].every((r) => r.headers.get('cache-control') === 'no-store'));
    const { DocumentBuilder, SwaggerModule } = require('@nestjs/swagger');
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    check('the public API document does not name the admin API', Object.keys(doc.paths).length > 50 && !Object.keys(doc.paths).some((p) => /admin/i.test(p)) && !JSON.stringify(doc).includes('AdminLoginDto'));

    // --- The address --------------------------------------------------------------------------------------------------
    await login({ email: 'nobody@staff.tencoinx.test' }, { ip: '203.0.113.50', headers: { 'x-forwarded-for': '203.0.113.66' } });
    const recordedAt = await lastLog({ action: 'auth.login' });
    check('the address logged is X-Admin-Client-Ip, never X-Forwarded-For', recordedAt.ipAddress === '203.0.113.50', recordedAt.ipAddress);
    const guard = get(admin('access/admin.guard').AdminGuard);
    const { AddressAllowlist } = admin('access/address-allowlist');
    const listed = await withPatched(guard, 'allowlist', new AddressAllowlist(['203.0.113.0/24']), async () => [await me(rootToken, { ip: '203.0.113.8' }), await me(rootToken, { ip: '203.0.114.8' }), await me(rootToken, { ip: null }), await login(root, { ip: '203.0.114.8' })]);
    check('with ADMIN_ALLOWED_IPS, any other address is refused, signing in included', same(listed.map((r) => r.status), [200, 403, 403, 403]) && listed[1].body.code === 'FORBIDDEN', said(listed.slice(1)));
    process.env.THROTTLE_DEFAULT_PER_MINUTE = '3';
    await resetLimits();
    const burstIp = newIp();
    const burst = [];
    for (let i = 0; i < 4; i += 1) burst.push(await me(rootToken, { ip: burstIp }));
    const otherAddress = await me(rootToken, { ip: newIp() });
    process.env.THROTTLE_DEFAULT_PER_MINUTE = '100000';
    await resetLimits();
    check('the request throttle counts each admin\'s own address, and answers LOCKED with Retry-After', same(burst.map((r) => r.status), [200, 200, 200, 429]) && burst[3].body.code === 'LOCKED' && Number(burst[3].headers.get('retry-after')) > 0 && otherAddress.status === 200, said(burst));

    // --- The first admin ----------------------------------------------------------------------------------------------
    await prisma.adminUser.update({ where: { id: root.id }, data: { status: 'DISABLED' } });
    const createAdmin = (...args) => new Promise((resolve) => execFile(process.execPath, [path.resolve(__dirname, '../create-admin.js'), ...args], { env: process.env }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr })));
    const first = { email: 'first@staff.tencoinx.test' };
    const scriptRuns = [await createAdmin('--email', first.email, '--name', 'First Person'), await createAdmin('--email', first.email, '--name', 'First Person'), await createAdmin('--email', 'nope')];
    const tokens = scriptRuns.slice(0, 2).map(({ out }) => keep(/https:\/\/admin\.e2e\.test\/accept-invitation\?token=([\w-]+)/.exec(out)?.[1] ?? 'missing'));
    const firstRow = await prisma.adminUser.findUnique({ where: { email: first.email } });
    check('create-admin: an invited Super Admin and a one-time link, no password; again: a new link; a bad email: refused', same(scriptRuns.map((r) => r.code), [0, 0, 1]) && firstRow.status === 'INVITED' && firstRow.passwordHash === null && firstRow.roleId === superRole.id && tokens[0] !== tokens[1], scriptRuns.map((r) => r.code));
    const accept = (token, password = PASSWORD) => call('POST', '/auth/invitations/accept', { body: { token, password } });
    const look = [await call('GET', `/auth/invitations/${tokens[0]}`), await call('GET', `/auth/invitations/${tokens[1]}`)];
    check('the replaced link is dead, the new one shows who it is for', look[0].status === 404 && look[1].body.data.email === first.email && look[1].body.data.roleName === 'Super Admin', said(look));
    const beforeAccept = await login(first);
    const accepts = [await accept(tokens[1], 'too-short'), ...(await Promise.all([accept(tokens[1]), accept(tokens[1])])), await accept(tokens[1])];
    check('an invitation needs a strong password and works once, sent twice at once included', is(beforeAccept, 401, 'INVALID_LOGIN') && accepts[0].status === 422 && same(accepts.slice(1, 3).map((r) => r.status).sort(), [200, 404]) && accepts[3].status === 404, said(accepts));

    const setup = await login(first);
    const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const decode = (text) => { const bits = [...text].map((c) => BASE32.indexOf(c).toString(2).padStart(5, '0')).join(''); return Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2))); };
    Object.assign(first, { id: firstRow.id, secret: decode(keep(setup.body.data.setup.secret)) });
    keep(setup.body.data.challenge);
    const wrongSetup = await verify(setup.body.data.challenge, '000000');
    const done = await verify(setup.body.data.challenge, codeOf(first));
    const recoveryCodes = (done.body.data?.recoveryCodes ?? []).map(keep);
    check('the first sign-in sets up an authenticator: nothing before its code is right, then a session and ten recovery codes',
      setup.body.data.status === 'SETUP_REQUIRED' && is(wrongSetup, 401, 'INVALID_LOGIN') && done.status === 200 && recoveryCodes.length === 10 && done.body.data.admin.permissions.join() === '*' && done.body.data.admin.stepUpUntil !== null && (await alive(keep(done.body.data.token))), said([wrongSetup, done]));
    const storedFirst = await prisma.adminUser.findUnique({ where: { id: first.id } });
    check('the stored authenticator secret is encrypted', storedFirst.totpSecretEnc.startsWith('t1.') && !storedFirst.totpSecretEnc.includes(setup.body.data.setup.secret));
    const again = [await createAdmin('--email', 'second@staff.tencoinx.test', '--name', 'Second'), await createAdmin('--email', first.email, '--name', 'First', '--force'), await createAdmin('--email', 'second@staff.tencoinx.test', '--name', 'Second', '--force')];
    keep(/token=([\w-]+)/.exec(again[2].out)?.[1] ?? 'missing');
    check('create-admin refuses once a Super Admin can sign in, unless forced; never takes over an existing account', same(again.map((r) => r.code), [1, 1, 0]) && /already a Super Admin/.test(again[0].out), again.map((r) => [r.code, r.code ? r.out : '']));
    await prisma.adminUser.update({ where: { id: root.id }, data: { status: 'ACTIVE' } });

    // --- Signing in ---------------------------------------------------------------------------------------------------
    await clearAttempts();
    const una = await makeAdmin(['team:view']);
    const gone = await makeAdmin(['team:view'], { status: 'DISABLED' });
    const ways = [await login({ email: 'unknown@staff.tencoinx.test' }), await login(una, { password: 'wrong-password-here' }), await login(gone), await login({ email: 'second@staff.tencoinx.test' })];
    const words = ways.map((r) => JSON.stringify({ ...r.body, timestamp: 0 }));
    check('an unknown email, a wrong password, a disabled and an invited account get the same answer', ways.every((r) => is(r, 401, 'INVALID_LOGIN')) && new Set(words).size === 1, words);
    const timeOf = async (run) => { const times = []; for (let i = 0; i < 5; i += 1) { const t = process.hrtime.bigint(); await run(); times.push(Number(process.hrtime.bigint() - t) / 1e6); } return times.sort((x, y) => x - y)[0]; };
    const crypto = require('node:crypto');
    let hashes = 0;
    const realScrypt = crypto.scrypt;
    crypto.scrypt = (...args) => { hashes += 1; return realScrypt(...args); };
    const work = [];
    try { for (const who of [{ email: 'unknown2@staff.tencoinx.test' }, una, gone]) { const from = hashes; await login(who, { password: 'wrong-password-here', ip: newIp() }); work.push(hashes - from); } } finally { crypto.scrypt = realScrypt; }
    const unknownMs = await timeOf(() => login({ email: `t${randomUUID().slice(0, 8)}@staff.tencoinx.test` }, { password: 'wrong-password-here', ip: newIp() }));
    const knownMs = await timeOf(() => login(una, { password: 'wrong-password-here', ip: newIp() }));
    check('and cost the same work: one password hash, about the same time', (work.join() === '1,1,1' || work.join() === '0,0,0') && unknownMs > knownMs / 3 && knownMs > unknownMs / 3, { work, unknownMs, knownMs });

    const challengeOf = async (who, options) => { await clearAttempts(); return keep((await login(who, options)).body.data.challenge); };
    const replayOne = await challengeOf(una);
    const code = await freshCode(una);
    const inOnce = await verify(replayOne, code);
    const replayTwo = await challengeOf(una);
    const replayed = [await verify(replayOne, code), await verify(replayTwo, code)];
    check('a code cannot be used twice, nor a challenge: the challenge is over, and the code is wrong on a new one', inOnce.status === 200 && is(replayed[0], 401, 'CHALLENGE_ENDED') && is(replayed[1], 401, 'INVALID_LOGIN'), said([inOnce, ...replayed]));
    const stepWithSame = await call('POST', '/auth/step-up', { token: keep(inOnce.body.data.token), body: { code } });
    check('nor again for the step-up', is(stepWithSame, 401, 'INVALID_LOGIN'), said(stepWithSame));
    const racing = [await challengeOf(una), await challengeOf(una)];
    const raceCode = await freshCode(una);
    const openBefore = await prisma.adminSession.count({ where: { adminId: una.id } });
    const raced = await Promise.all([...racing, ...racing, ...racing].map((challenge) => verify(challenge, raceCode)));
    for (const r of raced) if (r.status === 200) keep(r.body.data.token);
    check('the same code sent six times at once on two challenges opens one session', raced.filter((r) => r.status === 200).length === 1 && (await prisma.adminSession.count({ where: { adminId: una.id } })) === openBefore + 1, said(raced));
    const worn = await challengeOf(una);
    const tries = [];
    for (let i = 0; i < 5; i += 1) tries.push(await verify(worn, '000000'));
    const afterFive = await verify(worn, await freshCode(una));
    check('a challenge takes five codes, then is over even for the right one', tries.every((r) => is(r, 401, 'INVALID_LOGIN')) && is(afterFive, 401, 'CHALLENGE_ENDED'), said([...tries, afterFive]));
    const late = await challengeOf(una);
    await prisma.adminLoginChallenge.updateMany({ where: { adminId: una.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    const meanwhile = await challengeOf(una);
    await prisma.adminUser.update({ where: { id: una.id }, data: { status: 'DISABLED' } });
    const tooLate = [await verify(late, await freshCode(una)), await verify(meanwhile, await freshCode(una)), await verify(randomBytes(32).toString('base64url'), '123456')];
    await prisma.adminUser.update({ where: { id: una.id }, data: { status: 'ACTIVE' } });
    check('an expired or made-up challenge, and one of an admin disabled since, is CHALLENGE_ENDED', tooLate.every((r) => is(r, 401, 'CHALLENGE_ENDED')), said(tooLate));
    const newcomer = await makeAdmin(['team:view'], { totpSecretEnc: null });
    const twoSetups = [await login(newcomer), await login(newcomer)].map((r) => r.body.data);
    const secretsOf = twoSetups.map((d) => { keep(d.challenge); return { secret: decode(keep(d.setup.secret)) }; });
    const setups = await Promise.all(twoSetups.map((d, i) => verify(d.challenge, codeOf(secretsOf[i]))));
    for (const r of setups) if (r.status === 200) { keep(r.body.data.token); r.body.data.recoveryCodes.forEach(keep); }
    check('two first sign-ins at once set up one authenticator; the other is over', same(setups.map((r) => r.status).sort(), [200, 401]) && setups.some((r) => r.body.code === 'CHALLENGE_ENDED'), said(setups));

    // Recovery codes.
    const byRecovery = await Promise.all([await challengeOf(first), await challengeOf(first)].map((challenge) => verify(challenge, recoveryCodes[0])));
    const recovered = byRecovery.find((r) => r.status === 200);
    const reused = await verify(await challengeOf(first), recoveryCodes[0]);
    check('a recovery code opens one session, at once or later, and is not a fresh code', same(byRecovery.map((r) => r.status).sort(), [200, 401]) && recovered.body.data.admin.stepUpUntil === null && is(reused, 401, 'INVALID_LOGIN'), said([...byRecovery, reused]));
    const recoveredToken = keep(recovered.body.data.token);
    const stepByRecovery = await call('POST', '/auth/step-up', { token: recoveredToken, body: { code: recoveryCodes[1] } });
    check('the step-up takes only a 6-digit code', stepByRecovery.status === 422, said(stepByRecovery));

    // --- Step-up and sessions -----------------------------------------------------------------------------------------
    const stepSession = await sessionOf(una, { steppedUp: false });
    const newCodes = (token) => call('POST', '/auth/recovery-codes', { token });
    const beforeStep = await newCodes(stepSession.token);
    const stepped = await call('POST', '/auth/step-up', { token: stepSession.token, body: { code: await freshCode(una) } });
    const afterStep = await newCodes(stepSession.token);
    (afterStep.body.data?.recoveryCodes ?? []).forEach(keep);
    await prisma.adminSession.update({ where: { id: stepSession.sessionId }, data: { steppedUpAt: new Date(Date.now() - 5 * MINUTE) } });
    const expiredStep = await newCodes(stepSession.token);
    check('a code covers sensitive actions for five minutes, in that session', is(beforeStep, 403, 'STEP_UP_REQUIRED') && stepped.status === 200 && Date.parse(stepped.body.data.stepUpUntil) - Date.now() > 4 * MINUTE && afterStep.status === 200 && is(expiredStep, 403, 'STEP_UP_REQUIRED'), said([beforeStep, stepped, afterStep, expiredStep]));
    const guesses = [];
    for (let i = 0; i < 5; i += 1) guesses.push(await call('POST', '/auth/step-up', { token: stepSession.token, body: { code: '000000' } }));
    check('five wrong step-up codes end the session', guesses.slice(0, 4).every((r) => is(r, 401, 'INVALID_LOGIN')) && is(guesses[4], 401, 'SESSION_ENDED') && !(await alive(stepSession.token)), said(guesses));
    const ages = await Promise.all([{ lastActiveAt: new Date(Date.now() - 30 * MINUTE) }, { expiresAt: new Date(Date.now() - 1) }, { lastActiveAt: new Date(Date.now() - 29 * MINUTE) }, {}].map(async (data) => {
      const session = await sessionOf(una);
      const row = await prisma.adminSession.update({ where: { id: session.sessionId }, data });
      const response = await me(session.token);
      const after = await prisma.adminSession.findUnique({ where: { id: session.sessionId } });
      return { status: response.status, hours: (row.expiresAt - row.createdAt) / HOUR, moved: after.lastActiveAt > row.lastActiveAt, sameEnd: +after.expiresAt === +row.expiresAt };
    }));
    check('a session ends after 30 minutes idle or 12 hours, whatever its activity; activity never moves the 12 hours', same(ages.map((x) => x.status), [401, 401, 200, 200]) && ages[3].hours === 12 && ages[2].moved && ages[2].sameEnd, ages);
    const leaving = await tokenOf(una);
    const left = await call('POST', '/auth/logout', { token: leaving });
    check('signing out ends the session', left.status === 200 && !(await alive(leaving)));

    // --- Lockouts -----------------------------------------------------------------------------------------------------
    await clearAttempts();
    const victim = await makeAdmin(['team:view']);
    const attacker = newIp();
    const guessing = [];
    for (let i = 0; i < 6; i += 1) guessing.push(await login(victim, { password: `guess-number-${i}`, ip: attacker }));
    const rightFromAttacker = await login(victim, { ip: attacker });
    const unknownLocked = [];
    for (let i = 0; i < 6; i += 1) unknownLocked.push(await login({ email: 'ghost@staff.tencoinx.test' }, { ip: attacker }));
    const elsewhere = await login(victim, { ip: newIp() });
    check('five wrong passwords lock that email at that address, with Retry-After; an unknown email locks alike; the admin still signs in elsewhere',
      is(guessing[4], 401, 'INVALID_LOGIN') && is(guessing[5], 429, 'LOCKED') && Number(guessing[5].headers.get('retry-after')) > 600 && is(rightFromAttacker, 429) && same(unknownLocked.map((r) => r.status), guessing.map((r) => r.status)) && elsewhere.status === 200, said([...guessing, rightFromAttacker, ...unknownLocked, elsewhere]));
    const { AdminLimits } = admin('auth/admin-limits.service');
    const { LIMITS } = admin('auth/admin-auth.constants');
    const limits = get(AdminLimits);
    const known = newIp();
    await sessionOf(victim, { ip: known });
    const spread = async () => { for (let i = 0; i < LIMITS.loginAccount.attempts; i += 1) await limits.count(LIMITS.loginAccount, victim.email); };
    await spread();
    const spreadAnswers = [await login(victim, { ip: newIp() }), await login(victim, { ip: known }), await login(victim, { ip: known, password: 'wrong-password-here' })];
    check('guesses spread over many addresses run out for strangers, but never lock the admin out of an address they have used', is(spreadAnswers[0], 429, 'LOCKED') && spreadAnswers[1].status === 200 && is(spreadAnswers[2], 401), said(spreadAnswers));
    await clearAttempts();
    const together = await Promise.all(Array.from({ length: 12 }, (_, i) => login(victim, { password: `parallel-${i}`, ip: attacker })));
    check('twelve guesses sent at once are five guesses', together.filter((r) => r.status === 401).length === 5 && together.filter((r) => r.status === 429).length === 7, said(together));
    await clearAttempts();
    for (let i = 0; i < LIMITS.codeAccount.attempts; i += 1) await limits.count(LIMITS.codeAccount, victim.id);
    const codeSpread = await verify(keep((await login(victim, { ip: attacker })).body.data.challenge), await freshCode(victim), { ip: attacker });
    const codeKnown = await verify(keep((await login(victim, { ip: known })).body.data.challenge), await freshCode(victim), { ip: known });
    if (codeKnown.status === 200) keep(codeKnown.body.data.token);
    check('code guesses with the right password run out too, at unknown addresses only', is(codeSpread, 429, 'LOCKED') && codeKnown.status === 200, said([codeSpread, codeKnown]));
    const keysStored = (await prisma.adminAttemptWindow.findMany()).map((row) => row.key).join();
    check('the counters hold no email or address', !keysStored.includes('@') && !keysStored.includes(attacker));

    // --- Passwords ----------------------------------------------------------------------------------------------------
    await clearAttempts();
    const forgot = (email) => call('POST', '/auth/password/forgot', { body: { email } });
    const mails = sent.length;
    const asked = [await forgot('ghost@staff.tencoinx.test'), await forgot(gone.email), await forgot('second@staff.tencoinx.test'), await forgot(victim.email)];
    const resetMail = await mailTo(victim.email);
    check('forgot password answers the same for everyone, and writes only to an active admin', new Set(asked.map((r) => JSON.stringify([r.status, r.body]))).size === 1 && asked[0].status === 200 && sent.length === mails + 1 && resetMail.url.startsWith('https://admin.e2e.test/reset-password?token='), said(asked));
    const victimToken = await tokenOf(victim);
    const pending = await challengeOf(victim);
    const reset = (token, password) => call('POST', '/auth/password/reset', { body: { token, password } });
    const NEXT = keep('violet-Harbour-lantern-28');
    const resets = [await accept(resetMail.token), ...(await Promise.all([reset(resetMail.token, NEXT), reset(resetMail.token, NEXT)])), await reset(resetMail.token, NEXT)];
    const afterReset = [await login(victim), await login(victim, { password: NEXT })];
    check('a reset link is not an invitation, works once, ends every session and open sign-in, and the authenticator is still asked for',
      resets[0].status === 404 && same(resets.slice(1, 3).map((r) => r.status).sort(), [200, 404]) && resets[3].status === 404 && !(await alive(victimToken)) && is(await verify(pending, await freshCode(victim)), 401, 'CHALLENGE_ENDED') && is(afterReset[0], 401) && afterReset[1].body.data.status === 'CODE_REQUIRED', said([...resets, ...afterReset]));
    await forgot(victim.email);
    const second = await waitFor(async () => { const m = sent.findLast((x) => x.email === victim.email); return m !== resetMail && m; });
    await prisma.adminLinkToken.updateMany({ where: { adminId: victim.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    check('an expired link is dead', (await reset(second.token, PASSWORD)).status === 404);
    const [own, other] = [await tokenOf(victim), await tokenOf(victim)];
    const change = (currentPassword, newPassword, token = own) => call('POST', '/auth/password/change', { token, body: { currentPassword, newPassword } });
    const changes = [await change('wrong-password-here', PASSWORD), await change(NEXT, 'password1234'), await change(NEXT, NEXT), await change(NEXT, PASSWORD)];
    check('changing the password needs the current one and a new strong one, and ends every session, this one too', same(changes.map((r) => r.status), [401, 422, 409, 200]) && !(await alive(own)) && !(await alive(other)), said(changes));

    // --- Staff and roles ----------------------------------------------------------------------------------------------
    await clearAttempts();
    const lead = await makeAdmin(['team:view', 'team:invite', 'team:manage', 'customers:view']);
    const leadToken = await tokenOf(lead);
    const peer = await makeAdmin(['customers:view']);
    const stronger = await makeAdmin(['customers:view', 'customers:manage']);
    const invite = (body, token = leadToken) => call('POST', '/staff/invitations', { token, body });
    const invites = [await invite({ email: 'New.One@staff.tencoinx.test', name: 'New One', roleId: peer.roleId }), await invite({ email: 'x1@staff.tencoinx.test', name: 'Too Much', roleId: stronger.roleId }), await invite({ email: 'x2@staff.tencoinx.test', name: 'Super', roleId: superRole.id }), await invite({ email: 'new.one@staff.tencoinx.test', name: 'Twice', roleId: peer.roleId })];
    check('inviting: only to a role you hold all of; the same email twice is a CONFLICT', same(invites.map((r) => r.status), [200, 403, 403, 409]) && invites[0].body.data.status === 'INVITED' && invites[0].body.data.invitedBy === lead.name && invites[0].body.data.emailSent === true, said(invites));
    const invited = invites[0].body.data.id;
    const staff = (method, id, action, body, token = leadToken) => call(method, `/staff/${id}/${action}`, { token, body });
    const REASON = { reason: 'Left the company' };
    const actions = (id) => [['PATCH', 'role', { roleId: peer.roleId }], ['POST', 'disable', REASON], ['POST', 'enable', undefined], ['POST', 'reset-authenticator', undefined]].map(([method, action, body]) => staff(method, id, action, body));
    const toSelf = await Promise.all(actions(lead.id));
    const toSelfUpper = await staff('POST', lead.id.toUpperCase(), 'disable', REASON);
    const toStronger = await Promise.all([...actions(stronger.id), staff('PATCH', peer.id, 'role', { roleId: stronger.roleId })]);
    check('nobody manages themselves, however the id is written', [...toSelf, toSelfUpper].every((r) => is(r, 403, 'FORBIDDEN')), said([...toSelf, toSelfUpper]));
    check('nobody manages, or promotes to, what they do not hold', toStronger.every((r) => is(r, 403, 'FORBIDDEN')), said(toStronger));
    const inviteLink = (await mailTo('new.one@staff.tencoinx.test')).token;
    const resent = await staff('POST', invited, 'resend-invitation');
    const newLink = sent.at(-1).token;
    const links = [await call('GET', `/auth/invitations/${inviteLink}`), await call('GET', `/auth/invitations/${newLink}`)];
    const disabledInvite = await staff('POST', invited, 'disable', REASON);
    const deadLink = await call('GET', `/auth/invitations/${newLink}`);
    const reEnabled = await staff('POST', invited, 'enable');
    check('a new invitation ends the old link; disabling ends both; enabled again, they wait for another one', resent.status === 200 && same(links.map((r) => r.status), [404, 200]) && disabledInvite.body.data.status === 'DISABLED' && deadLink.status === 404 && reEnabled.body.data.status === 'INVITED' && (await call('GET', `/auth/invitations/${newLink}`)).status === 404, said([resent, ...links, disabledInvite, deadLink, reEnabled]));

    const peerToken = await tokenOf(peer);
    const peerChallenge = await challengeOf(peer);
    const offAndOn = [await staff('POST', peer.id, 'disable', REASON), await me(peerToken), await staff('POST', peer.id, 'enable'), await me(peerToken), await verify(peerChallenge, await freshCode(peer))];
    check('disabling ends sessions and open sign-ins at once, and enabling brings none back', same(offAndOn.map((r) => r.status), [200, 401, 200, 401, 401]) && offAndOn[2].body.data.status === 'ACTIVE', said(offAndOn));
    const smaller = await prisma.adminRole.create({ data: { name: 'E2E smaller', permissions: ['team:view'] } });
    const onRole = await tokenOf(peer);
    const moved = await staff('PATCH', peer.id, 'role', { roleId: smaller.id });
    const roleLog = await lastLog({ action: 'staff.role_changed', resourceId: peer.id });
    check('changing a role ends sessions, and is logged with the names before and after', moved.body.data.role.id === smaller.id && !(await alive(onRole)) && changed(roleLog, 'role', 'E2E role', 'E2E smaller') && roleLog.adminId === lead.id && roleLog.ipAddress === HOME, roleLog);
    const onAuthenticator = await tokenOf(peer);
    const resetAuthenticator = await staff('POST', peer.id, 'reset-authenticator');
    await clearAttempts();
    const afterAuthenticator = await login(peer);
    keep(afterAuthenticator.body.data.setup?.secret ?? 'missing');
    check('resetting an authenticator ends sessions and asks for a new one', resetAuthenticator.status === 200 && !(await alive(onAuthenticator)) && afterAuthenticator.body.data.status === 'SETUP_REQUIRED', said([resetAuthenticator, afterAuthenticator]));

    const allStaff = await prisma.adminUser.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
    const staffPages = [];
    for (let cursor = ''; ;) { const r = await call('GET', `/staff?limit=4${cursor}`, { token: leadToken }); staffPages.push(...r.body.data); if (!r.body.nextCursor) break; cursor = `&cursor=${r.body.nextCursor}`; }
    const staffFound = [await call('GET', '/staff?search=NEW.ONE', { token: leadToken }), await call('GET', '/staff?status=DISABLED&limit=100', { token: leadToken }), await call('GET', `/staff?roleId=${smaller.id}`, { token: leadToken }), await call('GET', `/staff/${peer.id}`, { token: leadToken })];
    check('the staff list, page by page, its filters, and one person; never a hash or an authenticator secret',
      same(staffPages.map((r) => r.id), allStaff.map((r) => r.id)) && same(staffFound[0].body.data.map((r) => r.id), [invited]) && staffFound[1].body.data.every((r) => r.status === 'DISABLED') && staffFound[2].body.data.some((r) => r.id === peer.id) && staffFound[3].body.data.email === peer.email && !/scrypt|t1\.|Hash|Secret/.test(JSON.stringify([staffPages, staffFound.map((r) => r.body)])), said(staffFound));
    const { AdminStaffService } = admin('staff/admin-staff.service');
    await prisma.adminUser.updateMany({ where: { roleId: superRole.id, id: { notIn: [root.id, first.id] } }, data: { status: 'DISABLED' } });
    const [rootNow, firstNow] = [await tokenOf(root), await tokenOf(first)];
    const duel = await Promise.all([staff('POST', first.id, 'disable', REASON, rootNow), staff('POST', root.id, 'disable', REASON, firstNow)]);
    const activeSupers = await prisma.adminUser.count({ where: { roleId: superRole.id, status: 'ACTIVE' } });
    check('two Super Admins disabling each other at once: one does, the other has no session any more, one is left', same(duel.map((r) => r.status).sort(), [200, 401]) && activeSupers === 1, said(duel));
    const lastOne = await prisma.adminUser.findFirstOrThrow({ where: { roleId: superRole.id, status: 'ACTIVE' }, include: { role: true } });
    const keeper = get(AdminStaffService);
    const lastCheck = await prisma.$transaction((tx) => keeper.keepOneSuperAdmin(tx, lastOne, [])).then(() => 'allowed', (error) => error.getResponse().code);
    check('the last active Super Admin cannot be disabled or demoted, whoever asks', lastCheck === 'CONFLICT', lastCheck);
    await prisma.adminUser.updateMany({ where: { id: { in: [root.id, first.id] } }, data: { status: 'ACTIVE' } });
    const bossToken = await tokenOf(root);

    const role = (method, id, body, token = leadToken) => call(method, `/roles${id ? `/${id}` : ''}`, { token, body });
    const creates = [await role('POST', '', { name: 'Helpers', description: 'Helps', permissions: ['customers:view'] }), await role('POST', '', { name: 'helpers', description: '', permissions: [] }), await role('POST', '', { name: 'Grab', description: '', permissions: ['customers:manage'] }), await role('POST', '', { name: 'All', description: '', permissions: ['*'] }), await role('POST', '', { name: 'Odd', description: '', permissions: ['made:up'] }), await role('POST', '', { name: 'Star', description: '', permissions: ['*'] }, bossToken)];
    check('creating a role: only what you hold, a name of its own, known permissions, never "*"', same(creates.map((r) => r.status), [200, 409, 403, 422, 422, 422]), said(creates));
    const helpers = creates[0].body.data;
    const helper = await makeAdmin(null, { roleId: helpers.id });
    const helperToken = await tokenOf(helper);
    const edits = {
      stale: await role('PATCH', helpers.id, { name: 'Late', updatedAt: new Date(0).toISOString() }), tooMuch: await role('PATCH', helpers.id, { permissions: ['customers:manage'], updatedAt: helpers.updatedAt }),
      own: await role('PATCH', lead.roleId, { name: 'Mine', updatedAt: new Date().toISOString() }), system: await role('PATCH', superRole.id, { name: 'Mine', updatedAt: superRole.updatedAt.toISOString() }, bossToken),
      systemGone: await role('DELETE', superRole.id, undefined, bossToken), inUse: await role('DELETE', helpers.id), stronger: await role('DELETE', stronger.roleId),
    };
    check('changing a role: refused when stale, beyond what you hold, your own, a system one, or in use', same(Object.values(edits).map((r) => r.status), [409, 403, 403, 403, 403, 409, 403]) && (await alive(helperToken)), Object.entries(edits).map(([k, r]) => [k, r.status, r.body.message]));
    const edited = await role('PATCH', helpers.id, { permissions: ['team:view', 'customers:view'], updatedAt: helpers.updatedAt });
    const editLog = await lastLog({ action: 'role.updated' });
    check('changing what a role allows ends the sessions of everyone who has it, and logs before and after', edited.status === 200 && !(await alive(helperToken)) && changed(editLog, 'permissions', ['customers:view'], ['customers:view', 'team:view']), [said(edited), editLog.metadata]);
    await prisma.adminUser.update({ where: { id: helper.id }, data: { roleId: smaller.id } });
    check('an unused role can be deleted', (await role('DELETE', helpers.id)).status === 200);
    const list = (await role('GET', '')).body.data;
    check('GET /roles and /permissions answer whole, the system roles marked', list.filter((r) => r.system).length === 5 && list.every((r) => typeof r.memberCount === 'number' && r.updatedAt) && (await call('GET', '/permissions', { token: leadToken })).body.data.length === 24);
    const legacy = await prisma.adminRole.create({ data: { name: 'Tmp', permissions: ['team:view'] } });
    await prisma.adminRole.update({ where: { systemKey: 'finance' }, data: { name: 'Fin', permissions: ['*'] } });
    await prisma.adminRole.update({ where: { id: legacy.id }, data: { name: 'Finance' } });
    await Promise.all([1, 2].map(() => prisma.$transaction((tx) => seedSystemRoles(tx))));
    const [finance, legacyNow] = [await roleByKey('finance'), await prisma.adminRole.findUnique({ where: { id: legacy.id } })];
    check('seeding puts a changed system role right, twice at once too, and never takes over a role of the same name', finance.name === 'Finance' && !finance.permissions.includes('*') && /^Finance \(earlier/.test(legacyNow.name) && same(legacyNow.permissions, ['team:view']), [finance, legacyNow]);

    // --- The audit log ------------------------------------------------------------------------------------------------
    const tries2 = [`UPDATE admin_audit_logs SET description = 'x'`, 'DELETE FROM admin_audit_logs', 'TRUNCATE admin_audit_logs', `DELETE FROM admin_users WHERE id = '${lead.id}'`];
    const refusedWrites = await Promise.all(tries2.map((sql) => prisma.$executeRawUnsafe(sql).then(() => 'done', (error) => (/append-only|foreign key|violates/i.test(String(error)) ? 'refused' : String(error)))));
    check('the database refuses to change, delete or truncate the audit log, or to delete an admin named in it', refusedWrites.every((r) => r === 'refused'), refusedWrites);
    const { AdminAudit } = admin('audit/admin-audit.service');
    const failing = await withPatched(get(AdminAudit), 'record', async () => { throw new Error('audit down'); }, () => staff('POST', helper.id, 'disable', REASON));
    check('a change that cannot be logged does not happen', failing.status === 500 && (await prisma.adminUser.findUnique({ where: { id: helper.id } })).status === 'ACTIVE', failing.status);
    const auditor = await tokenOf(await makeAdmin(['audit:view']));
    const auditList = (query) => call('GET', `/audit-logs?${query}`, { token: auditor });
    const readAll = async (route, token, limit) => { const rows = []; let cursor = null; let pages = 0; do { const r = await call('GET', `${route}${route.includes('?') ? '&' : '?'}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, { token }); if (r.status !== 200) throw new Error(JSON.stringify(r.body)); rows.push(...r.body.data); cursor = r.body.nextCursor; pages += 1; if (pages > 5000) throw new Error(`${route}: the list never ends`); } while (cursor); return { rows, pages }; };
    const byLead = await readAll(`/audit-logs?adminId=${lead.id}`, auditor, 3);
    const expectedLead = await prisma.adminAuditLog.findMany({ where: { adminId: lead.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
    const filtered = [await auditList('result=denied&limit=100'), await auditList('action=staff.disabled'), await auditList('resource=role&limit=100'), await auditList('search=%25'), await auditList('search=Left%20the%20company'), await auditList('from=2027-01-01'), await auditList('from=2026-12-02&to=2026-12-01'), await auditList('from=2026-12-01T10:00:00')];
    check('the audit log is read whole page by page, with its filters; "%" is a character, not everything',
      same(byLead.rows.map((r) => r.id), expectedLead.map((r) => r.id)) && byLead.pages > 2 && filtered[0].body.data.every((r) => r.result === 'denied') && filtered[1].body.data.length > 0 && filtered[2].body.data.every((r) => r.resource === 'role') && filtered[3].body.data.length === 0 && filtered[4].body.data.length > 0 && filtered[5].body.data.length === 0 && filtered[6].status === 422 && filtered[7].status === 422, filtered.map((r) => [r.status, r.body.data?.length]));

    // --- Customers ----------------------------------------------------------------------------------------------------
    const viewer = await tokenOf(await makeAdmin(['customers:view', 'transactions:view']));
    const see = (route, token = viewer) => call('GET', route, { token });
    const vault = get(dist('services/identity-vault/identity-vault.service').IdentityVault);
    const BVN = '22212345678';
    const sealedId = vault.seal(customer.userId, 'bvn', BVN);
    await prisma.userProfile.update({ where: { userId: customer.userId }, data: { kycStatus: 'VERIFIED', identityType: 'bvn', identityCountry: 'NG', identityVerifiedAt: new Date(), ...sealedId } });
    const payout = await addPayoutAccount(customer.userId);
    await deposit(customer.email, 50_000);
    const detail = await see(`/customers/${customer.userId}`);
    const raw = JSON.stringify(detail.body);
    const storedCustomer = await prisma.user.findUniqueOrThrow({ where: { id: customer.userId }, include: { sessions: true, devices: true } });
    const hidden = [customer.email, customer.phone, BVN, payout.accountNumber, storedCustomer.pinHash, storedCustomer.passwordHash, customer.token, storedCustomer.walletRefId].filter(Boolean);
    check('a customer\'s page: balances per currency, the last four of the ID, and no email, phone, BVN, account number, hash or token',
      detail.status === 200 && same(detail.body.data.balances, [{ currency: 'NGN', available: '50000.00', locked: '0.00' }]) && detail.body.data.identity.idLast4 === '5678' && detail.body.data.payoutAccounts[0].accountNumberMasked === '****6789' && detail.body.data.country === 'NG' && detail.body.data.phoneMasked === `+234****${customer.phone.slice(-4)}` && hidden.every((text) => !raw.includes(text)), [detail.body, hidden.filter((text) => raw.includes(text))]);
    await prisma.userProfile.update({ where: { userId: customer.userId }, data: { identityNumberEnc: 'v1.none.AAAA' } });
    const unreadable = await see(`/customers/${customer.userId}`);
    check('an ID number that cannot be read is null there, and the page still answers', unreadable.status === 200 && unreadable.body.data.identity.idLast4 === null, said(unreadable));
    await prisma.userProfile.update({ where: { userId: customer.userId }, data: sealedId });
    const privateToken = await tokenOf(await makeAdmin(['customers:view_private']));
    const seen = await logs({ action: 'customer.contact_viewed' });
    const contact = await see(`/customers/${customer.userId}/private`, privateToken);
    const unlogged = await withPatched(get(AdminAudit), 'record', async () => { throw new Error('audit down'); }, () => see(`/customers/${customer.userId}/private`, privateToken));
    check('the full email and phone need their own permission, are logged each time, and are not given when that fails', same(contact.body.data, { email: customer.email, phone: `+${customer.phone}` }) && (await logs({ action: 'customer.contact_viewed' })) === seen + 1 && unlogged.status === 500 && !JSON.stringify(unlogged.body).includes(customer.email), said([contact, unlogged]));
    const activity = await readAll(`/customers/${customer.userId}/activity`, viewer, 2);
    check('a customer\'s activity, page by page, masked', activity.rows.length === (await prisma.userAuditLog.count({ where: { userId: customer.userId } })) && new Set(activity.rows.map((r) => r.id)).size === activity.rows.length && !JSON.stringify(activity.rows).includes(customer.email));

    // 60 customers who signed up in three instants a microsecond apart.
    const crowd = Array.from({ length: 60 }, (_, i) => ({ id: randomUUID(), n: i }));
    for (const { id, n } of crowd) {
      await prisma.user.create({ data: { id, uid: `CRD${String(n).padStart(6, '0')}`, email: `crowd${n}@crowd.test`, phone: `23470${String(10_000_000 + n)}`, fullName: `Crowd Person${n}`, firstName: 'Crowd', lastName: `Person${n}`, username: `crowd_${n}`, accountStatus: n % 5 ? 'ACTIVE' : 'SUSPENDED' } });
      await prisma.$executeRawUnsafe(`UPDATE users SET created_at = '2026-11-01T00:00:00.00000${n % 3}Z' WHERE id = '${id}'`);
    }
    const order = (await prisma.$queryRaw`SELECT id FROM users ORDER BY created_at DESC, id DESC`).map((r) => r.id);
    const pages = await readAll('/customers', viewer, 7);
    check('the customer list is whole and in order, ties a microsecond apart included', same(pages.rows.map((r) => r.id), order) && pages.pages === Math.ceil(order.length / 7), [pages.rows.length, order.length]);
    const searchFor = async (text, extra = '') => { const r = await see(`/customers?limit=100&search=${encodeURIComponent(text)}${extra}`); return r.status === 200 ? r.body.data.map((c) => c.username) : r.status; };
    const searches = { part: (await searchFor('rowd_5')).length, name: await searchFor('person42'), email: await searchFor('CROWD7@crowd.test'), phone: await searchFor('+234 701 000 0009'), uid: await searchFor('CRD000011'), id: await searchFor(crowd[3].id), partEmail: await searchFor('7@crowd.t'), partPhone: await searchFor('7010000'), percent: await searchFor('%%%'), underscore: await searchFor('cr_wd'), short: await searchFor('cr'), status: (await searchFor('crowd', '&status=SUSPENDED')).length };
    check('search: part of a name or username; an email, phone, number or id only whole; wildcards are plain text; under three letters is refused',
      same(searches, { part: 11, name: ['crowd_42'], email: ['crowd_7'], phone: ['crowd_9'], uid: ['crowd_11'], id: ['crowd_3'], partEmail: [], partPhone: [], percent: [], underscore: [], short: 422, status: 12 }), searches);
    const summary = (await see('/customers/summary')).body.data;
    check('the customer summary counts', summary.total === (await prisma.user.count({ where: { deletedAt: null } })) && summary.restricted === (await prisma.user.count({ where: { deletedAt: null, accountStatus: { not: 'ACTIVE' } } })) && summary.newToday <= summary.newThisWeek + 0 && summary.active + summary.restricted === summary.total, summary);
    const bad = await Promise.all(['/customers?limit=101', '/customers?limit=0', '/customers?cursor=abc', '/customers?status=CLOSED', '/customers?country=Nigeria', '/customers?evil=1', '/customers/not-an-id', '/transactions?kind=GOLD', '/transactions/GOLD/x', '/transactions/summary?from=2020-01-01&to=2026-01-01'].map((route) => see(route)));
    check('bad filters, cursors and ids are refused, never ignored', bad.every((r) => r.status === 422 || r.status === 400), bad.map((r) => r.status));

    // --- Freezing -----------------------------------------------------------------------------------------------------
    const compliance = await makeAdmin(['customers:view', 'customers:manage']);
    const manage = await tokenOf(compliance);
    const why = 'Reported stolen phone, call 08012345678';
    const setStatus = (id, currentStatus, status, token = manage) => call('POST', `/customers/${id}/status`, { token, body: { currentStatus, status, reason: why } });
    const target = await signUpAndIn('adm_frank', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const friend = await signUpAndIn('adm_gina', 'ng_ngn', { verifiedAs: 'E2E Tester' });
    const targetPayout = await addPayoutAccount(target.userId);
    await deposit(target.email, 80_000);
    await prisma.userDevice.updateMany({ where: { userId: target.userId }, data: { pushToken: `push-${randomUUID()}`, isFirstDevice: true } });
    await prisma.userProfile.update({ where: { userId: target.userId }, data: { pushNotificationToken: 'legacy-push-token' } });
    const rowBefore = await prisma.user.findUnique({ where: { id: target.userId } });
    const stale = [await setStatus(target.userId, 'FROZEN', 'ACTIVE'), await setStatus(target.userId, 'ACTIVE', 'ACTIVE'), await setStatus(randomUUID(), 'ACTIVE', 'FROZEN')];
    check('a status change from a state that is no longer so is a CONFLICT and changes nothing', same(stale.map((r) => r.status), [409, 409, 404]) && stale[0].body.code === 'CONFLICT' && (await h.api('GET', '/user/me', { token: target.token })).status === 200, said(stale));
    const twoAtOnce = await Promise.all([setStatus(target.userId, 'ACTIVE', 'FROZEN'), setStatus(target.userId, 'ACTIVE', 'SUSPENDED')]);
    check('two admins at once: one change, one CONFLICT', same(twoAtOnce.map((r) => r.status).sort(), [200, 409]), said(twoAtOnce));
    const frozenRow = await prisma.user.findUnique({ where: { id: target.userId }, include: { sessions: true, devices: true, profile: true } });
    const freezeLog = await lastLog({ action: 'customer.status_changed', result: 'success' });
    check('freezing ends every session and push, does not pretend the customer was active, and logs before, after and the reason without the number in it',
      frozenRow.sessions.every((s) => s.status !== 'ACTIVE') && frozenRow.devices.every((d) => d.pushToken === null) && frozenRow.profile.pushNotificationToken === null && +frozenRow.lastActiveAt === +rowBefore.lastActiveAt && freezeLog.metadata.changes[0].before === 'ACTIVE' && freezeLog.metadata.changes[0].after === frozenRow.accountStatus && freezeLog.description.includes('[number]') && !freezeLog.description.includes('08012345678'), freezeLog);
    await prisma.userSession.updateMany({ where: { userId: target.userId }, data: { status: 'ACTIVE' } });
    const forced = await h.api('GET', '/user/me', { token: target.token });
    await prisma.userSession.updateMany({ where: { userId: target.userId }, data: { status: 'REVOKED' } });
    await resetLimits();
    const signInFrozen = await signIn(target.email);
    check('a frozen customer cannot sign in, and a session that was missed opens nothing', forced.status === 401 && signInFrozen.status !== 200, [forced.status, signInFrozen.status]);
    const lifted = await setStatus(target.userId, frozenRow.accountStatus, 'ACTIVE');
    const oldToken = await h.api('GET', '/user/me', { token: target.token });
    await resetLimits();
    const back = await signIn(target.email);
    check('lifting it brings no session back; the customer signs in again', lifted.status === 200 && lifted.body.data.status === 'ACTIVE' && oldToken.status === 401 && back.status === 200, [said(lifted), oldToken.status, back.status]);

    // A freeze that lands while money is on its way: the request has passed AuthGuard and waits for the wallet.
    const wallet = await prisma.cryptoWallet.create({ data: { userId: target.userId, refId: 'ref-frank', walletId: 'oxs-wallet-frank', chain: 'tron', protocol: 'TRC20', address: 'TFrankAddress' } });
    await prisma.cryptoWalletAsset.create({ data: { userId: target.userId, cryptoWalletId: wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '100', balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
    await prisma.userDevice.updateMany({ where: { userId: target.userId }, data: { isFirstDevice: true } });
    const { lockFiatWallets } = dist('modules/pay/ledger/fiat-ledger');
    const { lockCryptoWallet } = dist('modules/crypto/lib/crypto-wallet-lock');
    const waiting = () => waitFor(async () => Number((await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0].n) > 0, 20_000, 25);
    const moneyRows = async () => JSON.stringify([await prisma.fiatTransaction.count({ where: { userId: target.userId } }), await prisma.cryptoTransaction.count({ where: { userId: target.userId } }), await prisma.cryptoTradeTransaction.count({ where: { userId: target.userId } }), oxs.withdrawCalls.length]);
    const waysOut = {
      send: ['fiat', '/pay/send', () => ({ receiverId: friend.userId, amount: '100', pin: PIN })],
      withdraw: ['fiat', '/pay/withdraw', () => ({ idempotencyKey: randomUUID(), amount: '1000', payoutAccountId: targetPayout.id, pin: PIN })],
      cryptoWithdraw: ['crypto', '/crypto/withdraw', () => ({ idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TElsewhere', amount: '5', pin: PIN })],
      cryptoSell: ['crypto', '/crypto/sell', () => ({ idempotencyKey: randomUUID(), amount: 15, token: 'USDT', network: 'tron', pin: PIN })],
      cryptoBuy: ['fiat', '/crypto/buy', () => ({ idempotencyKey: randomUUID(), amount: 16000, token: 'USDT', network: 'tron', pin: PIN })],
    };
    const caught = {};
    for (const [name, [lock, route, body]] of Object.entries(waysOut)) {
      await resetLimits();
      const session = await signIn(target.email);
      const before = await moneyRows();
      let request;
      await prisma.$transaction(async (tx) => {
        if (lock === 'fiat') await lockFiatWallets(tx, [{ userId: target.userId, currency: 'NGN' }]);
        else await lockCryptoWallet(tx, wallet.id);
        request = h.api('POST', route, { token: session.token, body: body() });
        await Promise.race([waiting(), request]);
        const frozen = await setStatus(target.userId, 'ACTIVE', 'FROZEN');
        if (frozen.status !== 200) throw new Error(`freeze: ${JSON.stringify(frozen.body)}`);
      }, { timeout: 60_000, maxWait: 20_000 });
      const answer = await request;
      caught[name] = [answer.status, (await moneyRows()) === before, answer.body.message];
      const again2 = await setStatus(target.userId, 'FROZEN', 'ACTIVE');
      if (again2.status !== 200) throw new Error(`lift: ${JSON.stringify(again2.body)}`);
    }
    check('money on its way when the freeze lands does not leave: send, bank withdrawal, crypto withdrawal, sale and buy', Object.values(caught).every(([status, unchanged]) => status === 401 && unchanged), caught);
    await resetLimits();
    const unfrozen = await signIn(target.email);
    const works = await h.api('POST', '/pay/send', { token: unfrozen.token, body: { receiverId: friend.userId, amount: '100', pin: PIN } });
    check('and after it is lifted money moves as before', works.status < 300, works.body);
    const out = await call('POST', `/customers/${target.userId}/sign-out-all`, { token: manage, body: { reason: 'Asked by phone' } });
    check('sign-out-all ends the sessions and leaves the status', out.status === 200 && (await h.api('GET', '/user/me', { token: unfrozen.token })).status === 401 && (await prisma.user.findUnique({ where: { id: target.userId } })).accountStatus === 'ACTIVE', said(out));
    await prisma.user.update({ where: { id: crowd[1].id }, data: { deletedAt: new Date() } });
    check('a closed account cannot be changed', is(await setStatus(crowd[1].id, 'ACTIVE', 'FROZEN'), 409, 'CONFLICT'));
    const demoted = await sessionOf(compliance);
    await prisma.$transaction((tx) => sessions.endAll(tx, compliance.id, 'e2e'));
    const held = await prisma.$transaction((tx) => admin('shared/admin-locks').holdActor(tx, { id: compliance.id, sessionId: demoted.sessionId }, 'customers:manage')).then(() => 'allowed', (error) => error.getResponse().code);
    check('an admin whose session ended after the guard is stopped inside the transaction', held === 'SESSION_ENDED', held);

    // --- Transactions -------------------------------------------------------------------------------------------------
    const tied = (n) => new Date(Date.parse('2026-10-01T00:00:00Z') + (n % 3));
    for (let n = 0; n < 24; n += 1) {
      const createdAt = tied(n);
      const userId = crowd[n % 4].id;
      await prisma.fiatTransaction.create({ data: { reference: `TIE-F${n}`, type: n % 2 ? 'DEPOSIT' : 'WITHDRAW', status: n % 3 ? 'COMPLETED' : 'PENDING', method: 'BANK_TRANSFER', amount: '100.10', totalAmount: '100.10', currency: n % 4 ? 'NGN' : 'GHS', provider: 'flutterWave', providerTransactionId: `flw-tie-${n}`, userId, createdAt, needsReview: n === 5, reviewReason: n === 5 ? 'amount-mismatch' : null } });
      await prisma.cryptoTradeTransaction.create({ data: { reference: `TIE-T${n}`, provider: 'QUIDAX', type: 'BUY_CRYPTO', status: 'COMPLETED', fiatAmount: '1600', fiatCurrency: 'NGN', cryptoAmount: '1', cryptoCurrency: 'USDT', cryptoNetwork: 'TRON', userId, createdAt } });
    }
    for (let n = 0; n < 12; n += 1) await prisma.cryptoTransaction.create({ data: { reference: `TIE-C${n}`, tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'USDT', blockchain: 'tron', protocol: 'TRC20', amount: '0.000000000000000001', type: 'DEPOSIT', status: ['success', 'pending', 'failed'][n % 3], hash: `${'ab'.repeat(31)}${String(n).padStart(2, '0')}`, fromAddress: 'TSomebodyElsesLongAddress12345678', userId: target.userId, cryptoWalletId: wallet.id, createdAt: tied(n) } });
    const truth = (await prisma.$queryRaw`SELECT kind, id FROM (SELECT 'FIAT' kind, id, created_at FROM fiat_transactions UNION ALL SELECT 'CRYPTO', id, created_at FROM crypto_transactions UNION ALL SELECT 'TRADE', id, created_at FROM crypto_trade_transactions) t ORDER BY created_at DESC, id DESC`).map((r) => `${r.kind}:${r.id}`);
    const walks = await Promise.all([1, 4, 7].map((limit) => readAll('/transactions', viewer, limit)));
    check('three tables are one list: whole, in order, nothing twice, whatever the page size', walks.every(({ rows }) => same(rows.map((r) => `${r.kind}:${r.id}`), truth)), [truth.length, ...walks.map((w) => w.rows.length)]);
    const count = async (query) => { const r = await see(`/transactions?limit=100&${query}`); return r.status === 200 ? r.body.data.map((t) => t.reference) : r.status; };
    const day = 'from=2026-10-01&to=2026-10-01';
    const found = {
      all: (await count(day)).length, crypto: (await count(`${day}&kind=CRYPTO`)).length, failed: await count(`${day}&status=FAILED`), processing: await count(`${day}&status=PROCESSING`), ghs: (await count(`${day}&currency=ghs`)).length,
      usdt: (await count(`${day}&currency=USDT`)).length, review: await count(`${day}&needsReview=true`), type: (await count(`${day}&type=WITHDRAW`)).length, customer: (await count(`${day}&customerId=${crowd[0].id}`)).length, reference: await count('search=tie-f7'),
      provider: await count('search=flw-tie-9'), hash: (await count(`search=${'ab'.repeat(31)}03`)), email: (await count(`${day}&search=crowd0@crowd.test`)).length, username: (await count(`${day}&search=CROWD_1`)).length, wild: await count('search=%25'), part: await count('search=TIE-F'),
    };
    check('transaction filters and the exact search', same(found, { all: 60, crypto: 12, failed: found.failed, processing: [], ghs: 6, usdt: 36, review: ['TIE-F5'], type: 12, customer: 12, reference: ['TIE-F7'], provider: ['TIE-F9'], hash: ['TIE-C3'], email: 12, username: 12, wild: [], part: [] }) && same([...found.failed].sort(), ['TIE-C11', 'TIE-C2', 'TIE-C5', 'TIE-C8']), found);
    const totals = (await see(`/transactions/summary?${day}`)).body.data.byKind;
    check('the summary adds only completed amounts, each currency and kind apart, exactly',
      same(totals.map((t) => [t.kind, t.currency, t.count, t.total, t.pending, t.failed]), [['CRYPTO', 'USDT', 12, '0.000000000000000004', 4, 4], ['FIAT', 'GHS', 6, '400.40', 2, 0], ['FIAT', 'NGN', 18, '1201.20', 6, 0], ['TRADE', 'NGN', 24, '38400', 0, 0]]), totals);
    const byReference = async (kind, reference) => { const table = { FIAT: prisma.fiatTransaction, CRYPTO: prisma.cryptoTransaction, TRADE: prisma.cryptoTradeTransaction }[kind]; const { id } = await table.findUniqueOrThrow({ where: { reference } }); return (await see(`/transactions/${kind}/${id}`)).body.data; };
    await prisma.fiatTransaction.update({ where: { reference: 'TIE-F0' }, data: { confirmedAt: new Date() } });
    const open = await byReference('FIAT', 'TIE-F0');
    const pendingCrypto = await byReference('CRYPTO', 'TIE-C1');
    check('a pending transaction shows no end in its timeline, whatever else was written to the row', same([open, pendingCrypto].map((t) => t.timeline.map((x) => x.label)), [['Created'], ['Created']]) && open.status === 'PENDING', [open.timeline, pendingCrypto.timeline]);
    check('a crypto transfer: exact amount, the other address masked, its explorer', pendingCrypto.amount === '0.000000000000000001' && pendingCrypto.counterparty === 'TSomeb****5678' && pendingCrypto.explorerUrl.startsWith('https://tronscan.org/') && pendingCrypto.status === 'PENDING', pendingCrypto);
    const sentRow = await prisma.fiatTransaction.findFirstOrThrow({ where: { userId: target.userId, type: 'SEND' } });
    const sentDetail = (await see(`/transactions/FIAT/${sentRow.id}`)).body.data;
    check('a transfer names both sides and what left the wallet', sentDetail.related.length === 1 && sentDetail.related[0].reference === `${sentRow.reference}-RCV` && same(sentDetail.timeline.map((x) => x.label).sort(), ['Completed', 'Created', 'Taken from the wallet']) && sentDetail.counterparty === friend.username, sentDetail);
    const missing = [await see(`/transactions/CRYPTO/${sentRow.id}`), await see(`/customers/${randomUUID()}`), await see(`/customers/${randomUUID()}/activity`)];
    check('an id of another kind, or of nobody, is a 404', missing.every((r) => r.status === 404), said(missing));
    const { explorerUrl } = admin('transactions/transaction-rows');
    check('no explorer link for a chain we do not know, nor for text that is not a hash', explorerUrl('litecoin', 'a'.repeat(64)) === null && explorerUrl('tron', '"><script>alert(1)</script>') === null && explorerUrl('ethereum', `0x${'a'.repeat(64)}`).startsWith('https://etherscan.io/tx/0x'));

    // --- Keys changed -------------------------------------------------------------------------------------------------
    const { AdminAuthService } = admin('auth/admin-auth.service');
    const auth = get(AdminAuthService);
    const nextRing = { currentId: 'next', byId: new Map([['next', randomBytes(32)], ...keys.byId]) };
    const sealedBefore = (await prisma.adminUser.findUnique({ where: { id: una.id } })).totpSecretEnc;
    await withPatched(auth, 'keys', nextRing, () => auth.onModuleInit());
    const sealedAfter = (await prisma.adminUser.findUnique({ where: { id: una.id } })).totpSecretEnc;
    check('after a key change, starting the app seals every authenticator secret with the new key', sealedBefore.startsWith('t1.e2e1.') && sealedAfter.startsWith('t1.next.'));

    // --- Leaks --------------------------------------------------------------------------------------------------------
    const log = capturedLogs.join('\n');
    const leaked = secrets.filter((text) => text && text !== 'missing' && log.includes(text));
    const rows = [];
    for (const { tablename } of await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'admin_%'`) for (const { j } of await prisma.$queryRawUnsafe(`SELECT row_to_json(t)::text AS j FROM "${tablename}" t`)) rows.push([tablename, j]);
    const stored = secrets.filter((text) => text !== 'missing' && rows.some(([, j]) => j.includes(text)));
    check(`none of the ${secrets.length} passwords, tokens, secrets and codes of this run is in a log line or an admin table`, !secrets.includes('missing') && leaked.length === 0 && stored.length === 0, { leaked: leaked.length, stored: stored.length, missing: secrets.filter((x) => x === 'missing').length });
    const auditText = rows.filter(([table]) => table === 'admin_audit_logs').map(([, j]) => j).join('\n');
    check('the audit log holds no customer email, phone or ID number, and no unknown email typed at sign-in', ![customer.email, customer.phone, target.email, target.phone, BVN, 'ghost@', 'unknown@', 'nobody@'].some((text) => auditText.includes(text)));
  } finally {
    MailService.prototype.sendAdminLink = restoreMail;
  }
}

module.exports = { adminLogicChecks, adminChecks };
