'use strict';
/** What the admin API's checks share: calls as the admin's server makes them, admins with roles of their own, sessions. */
const { randomUUID } = require('node:crypto');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let made = 0; // over all sections: role names and emails are unique

async function adminTools({ app, prisma, dist, baseUrl, originalFetch, SECRETS }) {
  const admin = (file) => dist(`modules/admin/${file}`);
  const get = (type) => app.get(type, { strict: false });
  const SERVER_KEY = SECRETS.adminServerKey;
  const PASSWORD = 'plum-Orbit-kettle-93';
  const secrets = [PASSWORD]; // nothing in here may be found in a log line or a stored row
  const keep = (text) => { secrets.push(text); return text; };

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
  return { admin, get, SERVER_KEY, PASSWORD, secrets, keep, newIp, HOME, call, is, said, lastLog, changed, logs, clearAttempts, hotp, totpStep, keys, sessions, passwordHash, superRole, roleByKey, makeAdmin, codeOf, freshCode, clientAt, sessionOf, tokenOf, seedSystemRoles };
}

module.exports = { adminTools };
