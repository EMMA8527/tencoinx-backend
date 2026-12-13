'use strict';
/**
 * YC4 part B: what a customer's record must be before Yellow Card hears of them, and how it is kept: ID numbers encrypted
 * at rest with a keyed hash for uniqueness (B92, B86), the country of the ID (B226), strict birth dates, ID type codes,
 * phone rules for the countries we may open, KYC countries from the configuration, and the declared address.
 */
const path = require('node:path');
const util = require('node:util');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { Prisma } = require('@prisma/client');

const SCRIPT = path.resolve(__dirname, '../encrypt-identity-numbers.js');
const execFile = util.promisify(require('node:child_process').execFile);
const number11 = () => String(randomInt(10_000_000_000, 100_000_000_000));
const thrown = (run) => { try { run(); return null; } catch (error) { return error; } };

async function yellowCardCustomerChecks(h) {
  const { app, api, check, prisma, dist, capturedLogs, signUpAndIn, resetLimits, withPatched, kycRecord, kycWebhook, kycProfile, kycHistory, vaultOf, flw, kycNameCols, setDojahEntity } = h;
  const crypto = dist('utils/identity-crypto');
  const { parseBirthDate } = dist('utils/birth-date.util');
  const { servedCountry } = dist('utils/country.util');
  const { identityCountryOf } = dist('services/dojah/dojah-identity-country');
  const { buildYellowCardCustomer, yellowCardIdType, customerFieldsWeCannotFill } = dist('modules/crypto/trading/yellowcard-customer');
  const { receiveBody } = dist('services/yellowcard/yellowcard-requests');
  const { e164Digits, PHONE_COUNTRY_RULES } = dist('utils/phone.util');
  const { DojahService } = dist('services/dojah/dojah.service');
  const vault = vaultOf();
  const key = () => randomBytes(32).toString('base64');
  const profileOf = (userId) => prisma.userProfile.findUnique({ where: { userId } });

  // ---- Keys.
  const [k1, k2, hk] = [key(), key(), key()];
  const good = { encryption: `a1:${k1}`, hash: hk };
  const badSettings = {
    missing: { encryption: undefined, hash: hk }, blank: { encryption: ' ', hash: hk }, 'no hash key': { encryption: `a1:${k1}`, hash: undefined },
    'no id': { encryption: k1, hash: hk }, 'id in capitals': { encryption: `A1:${k1}`, hash: hk }, 'short key': { encryption: `a1:${randomBytes(16).toString('base64')}`, hash: hk },
    'cut key': { encryption: `a1:${k1.slice(0, -3)}`, hash: hk }, 'one byte repeated': { encryption: `a1:${Buffer.alloc(32).toString('base64')}`, hash: hk },
    'id twice': { encryption: `a1:${k1},a1:${k2}`, hash: hk }, 'same key twice': { encryption: `a1:${k1},a2:${k1}`, hash: hk }, 'hash key reused': { encryption: `a1:${k1}`, hash: k1 },
  };
  const settingsProblems = Object.entries(badSettings).filter(([, s]) => { const e = thrown(() => crypto.readIdentityKeys(s)); return !e || !/IDENTITY_(ENCRYPTION_KEYS|HASH_KEY)/.test(e.message) || [k1, k2, hk].some((k) => e.message.includes(k.slice(0, 12))); }).map(([name]) => name);
  check(`YC4 B92 keys: ${Object.keys(badSettings).length} missing or malformed settings each stop the start, name the setting and never show its value`, settingsProblems.length === 0 && crypto.readIdentityKeys(good).current.id === 'a1', settingsProblems);

  // ---- Encryption.
  const keys = crypto.readIdentityKeys(good);
  const [u1, u2] = [randomUUID(), randomUUID()];
  const sealed = crypto.encryptIdentityNumber(keys, 'CM-90 123é', u1, 'identity_number');
  const again = crypto.encryptIdentityNumber(keys, 'CM-90 123é', u1, 'identity_number');
  const open = (stored, user = u1, column = 'identity_number', with_ = keys) => { try { return crypto.decryptIdentityNumber(with_, stored, user, column); } catch (error) { return error.problem ?? `unexpected ${error.message}`; } };
  const body = Buffer.from(sealed.split('.')[2], 'base64url');
  const flips = []; for (let i = 0; i < body.length; i += 1) { const t = Buffer.from(body); t[i] ^= 1; flips.push(open(`v1.a1.${t.toString('base64url')}`)); }
  const rotated = crypto.readIdentityKeys({ encryption: `a2:${k2},a1:${k1}`, hash: hk });
  check('YC4 B92 encryption: a number comes back exactly; the same number never looks the same twice; any changed byte, another customer, another column, another key or another format is refused',
    open(sealed) === 'CM-90 123é' && sealed !== again && sealed.startsWith('v1.a1.') && flips.every((r) => r === 'not-authentic') && open(sealed, u2) === 'not-authentic' && open(sealed, u1, 'bvn_number') === 'not-authentic'
    && open(sealed, u1, 'identity_number', crypto.readIdentityKeys({ encryption: `b1:${k1}`, hash: hk })) === 'unknown-key' && ['', 'v1.a1', 'v2.a1.AAAA', 'v1.a1.AAAA', '12345678901'].every((s) => open(s) === 'format')
    && open(sealed, u1, 'identity_number', rotated) === 'CM-90 123é' && crypto.encryptIdentityNumber(rotated, '1', u1, 'bvn_number').startsWith('v1.a2.'), { sealed, flips: [...new Set(flips)] });
  const hash = (type, n, with_ = keys) => crypto.identityHash(with_, type, n);
  check('YC4 B92 hash: two spellings of one ID are one hash; another type, number or key is not; the number is not in it; a number without a letter or digit is refused',
    hash('ug-nin', 'cm-90 123') === hash(' UG-NIN', 'CM90123') && hash('ug-nin', 'CM90123') !== hash('passport', 'CM90123') && hash('bvn', '22200000001') !== hash('bvn', '22200000002')
    && hash('bvn', '22200000001') !== hash('bvn', '22200000001', crypto.readIdentityKeys({ encryption: `a1:${k1}`, hash: k2 })) && /^[0-9a-f]{8}:[0-9a-f]{64}$/.test(hash('bvn', '22200000001')) && thrown(() => hash('bvn', ' -- ')) !== null);

  // ---- An approval, and what the database sees. Statements are read from Postgres itself.
  const holder = await signUpAndIn('yc4holder', 'ng_ngn');
  const holderId = number11();
  setDojahEntity(kycRecord(holder, { idNumber: holderId }));
  const bound = [];
  const recorder = new Client({ connectionString: process.env.DATABASE_URL });
  const query = recorder.constructor.prototype.query;
  recorder.constructor.prototype.query = function recorded(...args) { bound.push(util.inspect(args.slice(0, 2), { depth: 5, maxStringLength: null, maxArrayLength: null })); return query.apply(this, args); };
  const approvedRes = await kycWebhook(holder).finally(() => { recorder.constructor.prototype.query = query; });
  const stored = await profileOf(holder.userId);
  const everywhere = JSON.stringify([stored, await kycHistory(holder), await prisma.userAuditLog.findMany({ where: { userId: holder.userId } })]);
  check('YC4 B92 approval: the BVN is stored only encrypted (both columns) with its hash, and is in no row, no log line and no statement sent to Postgres',
    approvedRes.status === 200 && stored.identityVerified && stored.identityNumber === null && stored.bvnNumber === null && stored.identityNumberEnc.startsWith('v1.e2e1.') && stored.bvnNumberEnc.startsWith('v1.e2e1.') && vault.readNumber(stored) === holderId
    && bound.some((s) => /identity_number_enc/.test(s)) && !bound.some((s) => s.includes(holderId)) && !everywhere.includes(holderId) && !capturedLogs.some((line) => line.includes(holderId)) && stored.identityCountry === 'NG', { status: approvedRes.status, statements: bound.length, country: stored.identityCountry });
  const me = await api('GET', '/user/me', { token: holder.token });
  check('YC4 B92: /user/me shows neither the encrypted number nor the hash', me.status === 200 && !/v1\.e2e1|identityNumber|bvnNumber|identityCountry/.test(JSON.stringify(me.body)), Object.keys(me.body.profile ?? me.body.data?.profile ?? {}));

  // ---- The database refuses a plain number, whoever writes it, and leaves the rest of an old row alone.
  const plainWrite = (userId, data) => prisma.userProfile.update({ where: { userId }, data }).then(() => 'stored', (error) => (/never in plain text|with its number encrypted/.test(error.message) ? 'refused' : error.message.slice(-200)));
  /** A row as the release before YC4 left it: the trigger is off for this one transaction only. */
  const legacy = async (userId, columns) => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE user_profiles DISABLE TRIGGER user_profiles_no_plain_identity_number');
    await tx.userProfile.update({ where: { userId }, data: { identityNumberEnc: null, identityNumberHash: null, bvnNumberEnc: null, ninNumberEnc: null, ...columns } });
    await tx.$executeRawUnsafe('ALTER TABLE user_profiles ENABLE TRIGGER user_profiles_no_plain_identity_number');
  });
  const oldie = await signUpAndIn('yc4oldie', 'ng_ngn');
  const oldId = number11();
  await legacy(oldie.userId, { identityVerified: true, identityType: 'bvn', identityNumber: oldId, bvnNumber: oldId, ...kycNameCols('OLD', null, 'TIMER') });
  const writes = [await plainWrite(holder.userId, { ninNumber: '12345678901' }), await plainWrite(oldie.userId, { identityNumber: '12345678901' }), await plainWrite(oldie.userId, { city: 'Lagos' })];
  const pending = await signUpAndIn('yc4pending', 'ng_ngn');
  await legacy(pending.userId, { identityType: 'bvn', identityNumber: number11() });
  writes.push(await plainWrite(pending.userId, { identityVerified: true }));
  await prisma.userProfile.update({ where: { userId: pending.userId }, data: { identityNumber: null } });
  check('YC4 B92: the database refuses a new plain number and an approval that leaves one plain; an old row can still be changed and cleared', writes.join() === 'refused,refused,stored,refused', writes);

  // ---- Both forms are read while old rows remain.
  await resetLimits();
  const oldAccount = await api('POST', '/profile/virtual-account', { token: oldie.token });
  check('YC4 B92 dual read: a virtual account for a customer whose BVN is still plain gets that BVN', oldAccount.status === 201 && flw.virtualAccountCalls.at(-1)?.bvn === oldId, { status: oldAccount.status, body: oldAccount.body?.message });
  const copy = await signUpAndIn('yc4copy', 'ng_ngn');
  setDojahEntity(kycRecord(copy, { idNumber: oldId }));
  const copyRes = await kycWebhook(copy);
  const reasons = async (person) => (await kycHistory(person)).at(-1)?.metaData?.reviewReasons?.join();
  check('YC4 B86 dual read: an ID another account verified before YC4, still plain, is found: the second account goes to review', copyRes.status === 200 && (await profileOf(copy.userId)).identityVerified === false && (await reasons(copy)) === 'identity_in_use', await reasons(copy));

  // ---- The backfill.
  const run = (args = [], env = {}) => execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, IDENTITY_ENCRYPTION_KEYS: process.env.IDENTITY_ENCRYPTION_KEYS, IDENTITY_HASH_KEY: process.env.IDENTITY_HASH_KEY, ...env } })
    .then(({ stdout, stderr }) => ({ code: 0, out: stdout + stderr }), (error) => ({ code: error.code, out: `${error.stdout}${error.stderr}` }));
  const dry = await run();
  const untouched = await profileOf(oldie.userId);
  // The holder's ID, held plain by a second verified account: what a race on the old release could have left behind.
  const clash = await signUpAndIn('yc4clash', 'ng_ngn');
  await legacy(clash.userId, { identityVerified: true, identityType: 'bvn', identityNumber: holderId, ninNumber: '55566677788' });
  const applied = await run(['--apply']);
  const moved = await profileOf(oldie.userId);
  const left = await profileOf(clash.userId);
  check('YC4 backfill: a dry run says what is left and changes nothing; --apply moves the row, which reads the same; a row whose ID another account holds stays as it was, is named by row id only, and the exit code is 3',
    dry.code === 0 && /1 still to move/.test(dry.out) && untouched.identityNumber === oldId && applied.code === 3 && moved.identityNumber === null && moved.bvnNumber === null && vault.readNumber(moved) === oldId && moved.bvnNumberEnc !== null && moved.identityNumberHash !== null
    && left.identityNumber === holderId && left.ninNumber === '55566677788' && applied.out.includes(left.id) && /another verified account/.test(applied.out) && ![oldId, holderId, '55566677788', moved.identityNumberHash].some((n) => (dry.out + applied.out).includes(n)), { dry, applied });
  await prisma.userProfile.update({ where: { userId: clash.userId }, data: { identityVerified: false, identityNumber: null, ninNumber: null, identityType: null } });
  const second = await run(['--apply']);
  check('YC4 backfill: run again, it changes nothing and ends with 0', second.code === 0 && /0 row\(s\) moved/.test(second.out) && /0 still to move; 0 cannot/.test(second.out) && JSON.stringify(await profileOf(oldie.userId)) === JSON.stringify(moved), second);
  const noKeys = await run([], { IDENTITY_HASH_KEY: '' });
  check('YC4 backfill: without a key it stops before reading anything', noKeys.code === 1 && /IDENTITY_HASH_KEY is not set/.test(noKeys.out), noKeys);

  // A live request holds the row; the script waits for nobody and comes back.
  await legacy(oldie.userId, { identityNumber: oldId, bvnNumber: oldId });
  const locker = new Client({ connectionString: process.env.DATABASE_URL });
  await locker.connect();
  await locker.query('BEGIN');
  await locker.query('SELECT 1 FROM user_profiles WHERE user_id = $1 FOR UPDATE', [oldie.userId]);
  const running = run(['--apply']);
  setTimeout(() => locker.query('COMMIT').catch(() => undefined), 1_500);
  const waited = await running;
  await locker.end();
  check('YC4 backfill: a row locked by a live request is skipped and moved on a later try', waited.code === 0 && /locked by a live request/.test(waited.out) && (await profileOf(oldie.userId)).identityNumber === null, waited);

  // ---- Races. The approval runs while the backfill moves the very row that holds the ID, many times over.
  const racers = [];
  for (let i = 0; i < 8; i += 1) {
    const id = number11();
    await legacy(oldie.userId, { identityNumber: id, bvnNumber: null });
    await prisma.kycHistory.deleteMany({ where: { userId: copy.userId } });
    const keysNow = dist('config/env.config').identityKeysFromEnv();
    const move = prisma.$transaction(async (tx) => {
      await new Promise((resolve) => setTimeout(resolve, i * 3));
      await tx.userProfile.update({ where: { userId: oldie.userId }, data: { identityNumber: null, identityNumberEnc: crypto.encryptIdentityNumber(keysNow, id, oldie.userId, 'identity_number'), identityNumberHash: crypto.identityHash(keysNow, 'bvn', id) } });
    });
    const [res] = await withPatched(app.get(DojahService), 'getVerification', async () => kycRecord(copy, { idNumber: id }), () => Promise.all([kycWebhook(copy), move]));
    racers.push([res.status, (await profileOf(copy.userId)).identityVerified, await reasons(copy)].join());
  }
  check('YC4 B86 race: an approval that overlaps the backfill of the row holding the same ID never gets through', racers.every((r) => r === '200,false,identity_in_use'), racers);

  // Between the two reads of one approval: the order (plain rows first) is what closes the gap.
  const gapId = number11();
  await legacy(oldie.userId, { identityNumber: gapId, bvnNumber: null });
  const gap = await prisma.$transaction(async (tx) => {
    const slowTx = new Proxy(tx, { get: (target, name) => (name !== 'userProfile' ? target[name] : new Proxy(target.userProfile, { get: (model, method) => (method !== 'findFirst' ? model[method] : async (args) => {
      await prisma.userProfile.update({ where: { userId: oldie.userId }, data: { ...vault.seal(oldie.userId, 'bvn', gapId) } });
      return model.findFirst(args);
    }) })) });
    return vault.lockAndFindOtherHolder(slowTx, copy.userId, 'bvn', gapId);
  });
  check('YC4 B86 race: a row that moves between the plain read and the hash read is still found', gap === true, gap);

  const twins = [await signUpAndIn('yc4twina', 'ng_ngn'), await signUpAndIn('yc4twinb', 'ng_ngn')];
  const twinId = `A${number11()}`;
  const spelled = new Map([[twins[0].userId, twinId], [twins[1].userId, `${twinId.slice(0, 4)}-${twinId.slice(4)}`.toLowerCase()]]);
  const twinRes = await withPatched(app.get(DojahService), 'getVerification', async (ref) => kycRecord(twins.find((t) => t.userId === ref), { idNumber: spelled.get(ref) }), () => Promise.all(twins.map((t) => kycWebhook(t))));
  check('YC4 B86 race: one ID in two spellings, verified by two accounts at once: one is approved, the other reviewed', twinRes.every((r) => r.status === 200) && (await Promise.all(twins.map(kycProfile))).filter((p) => p.identityVerified).length === 1, twinRes.map((r) => r.status));

  // ---- Keys that do not fit what is stored.
  const newHash = key();
  const otherKeys = crypto.readIdentityKeys({ encryption: process.env.IDENTITY_ENCRYPTION_KEYS, hash: newHash });
  const fresh = await signUpAndIn('yc4fresh', 'ng_ngn');
  const from = capturedLogs.length;
  const wrongHash = await withPatched(vault, 'keys', otherKeys, async () => { setDojahEntity(kycRecord(fresh, { idNumber: holderId })); return kycWebhook(fresh); });
  check('YC4 B92: with another hash key nobody is verified (503, so Dojah tries again) until the stored hashes match: the ID of another account cannot slip through',
    wrongHash.status === 503 && (await profileOf(fresh.userId)).identityVerified === false && capturedLogs.slice(from).some((l) => /^ERROR .*IDENTITY_HASH_KEY/.test(l)), wrongHash);
  const lostKey = await withPatched(vault, 'keys', crypto.readIdentityKeys({ encryption: `zz:${key()}`, hash: process.env.IDENTITY_HASH_KEY }), async () => {
    await resetLimits();
    const before = flw.virtualAccountCalls.length;
    const res = await api('POST', '/profile/virtual-account', { token: holder.token });
    return { status: res.status, message: res.body.message, calls: flw.virtualAccountCalls.length - before };
  });
  check('YC4 B92: a number that cannot be opened stops the virtual account (503) instead of opening one without a BVN', lostKey.status === 503 && lostKey.calls === 0 && !/key|crypt/i.test(lostKey.message), lostKey);
  const change = { IDENTITY_ENCRYPTION_KEYS: `e2e2:${key()},${process.env.IDENTITY_ENCRYPTION_KEYS}`, IDENTITY_HASH_KEY: newHash };
  const changed = await run(['--apply'], change);
  const afterChange = await profileOf(holder.userId);
  const readable = await withPatched(vault, 'keys', crypto.readIdentityKeys({ encryption: change.IDENTITY_ENCRYPTION_KEYS.split(',')[0], hash: newHash }), async () => vault.readNumber(afterChange) === holderId);
  const back = await run(['--apply'], { IDENTITY_ENCRYPTION_KEYS: `${process.env.IDENTITY_ENCRYPTION_KEYS},${change.IDENTITY_ENCRYPTION_KEYS.split(',')[0]}` });
  check('YC4 key change: the script moves every row to the new encryption and hash keys (the old one is then no longer needed), and back', changed.code === 0 && afterChange.identityNumberEnc.startsWith('v1.e2e2.') && afterChange.identityNumberHash !== stored.identityNumberHash && readable && back.code === 0 && (await profileOf(holder.userId)).identityNumberHash === stored.identityNumberHash, { changed, back });

  // ---- Country of the ID (B226).
  const countryCases = [
    [['bvn', '22200000001', null], 'NG'], [['nin', '12345678901', null], 'NG'], [['nin', 'CM90123', null], null], [['ug-nin', 'CM90', null], 'UG'], [['ke_passport', 'A1', { nationality: 'KEN' }], 'KE'],
    [['passport', 'A1', { nationality: 'UGA' }], 'UG'], [['passport', 'A1', { issuing_country: 'Uganda', nationality: 'KEN' }], null], [['passport', 'A1', { nationality: 'British' }], null], [['ug-passport', 'A1', { nationality: 'GBR' }], null],
    [['dl', 'A1', { nationality: 'UGA' }], null], [['dl', 'A1', { issuing_country: 'ug' }], 'UG'], [['passport', 'A1', { nationality: 'Congo' }], null], [['bvn', '22200000001', { issuing_country: 'GH' }], null], [['passport', 'A1', { country: 'UG' }], null], [['id-card', 'A1', null], null],
  ];
  const countryWrong = countryCases.filter(([args, want]) => identityCountryOf(...args) !== want).map(([args, want]) => [args, want, identityCountryOf(...args)]);
  check(`YC4 B226: ${countryCases.length} records: the issuing country is taken from the ID type or the document, and is unknown when they say nothing, differ, or name a country we do not know`, countryWrong.length === 0 && servedCountry("Cote d'Ivoire") === 'CI', countryWrong);

  // ---- Dates of birth.
  const today = new Date('2026-12-14T10:00:00Z');
  const dates = { '1990-05-14': '1990-05-14', '1990/5/4': '1990-05-04', '1990-05-14T00:00:00.000Z': '1990-05-14', '14-May-1990': '1990-05-14', '14 May 1990': '1990-05-14', 'May 14, 1990': '1990-05-14', '14/05/1990': '1990-05-14', '05/14/1990': '1990-05-14', '05/05/1990': '1990-05-05', '29/02/2000': '2000-02-29',
    '05/06/1990': null, '14/05/90': null, '1990-02-30': null, '29/02/1990': null, '2026-12-15': null, '1850-01-01': null, '31/04/1990': null, '1990-13-01': null, '1990': null, '': null, '14 Mayo 1990': null, '1990-05': null, '14-05/1990': null, 'DOB 14/05/1990': null };
  const datesWrong = Object.entries(dates).filter(([text, want]) => parseBirthDate(text, today) !== want).map(([text, want]) => [text, want, parseBirthDate(text, today)]);
  let dayMismatch = 0;
  for (let i = 0; i < 2000; i += 1) {
    const iso = new Date(Date.UTC(1920, 0, 1) + randomInt(38_000) * 86_400_000).toISOString().slice(0, 10);
    const [y, m, d] = iso.split('-');
    const got = parseBirthDate(`${d}/${m}/${y}`, today);
    if (got !== (Number(d) > 12 || d === m ? iso : null)) dayMismatch += 1;
  }
  check(`YC4 birth dates: ${Object.keys(dates).length} texts, and 2000 random days as DD/MM/YYYY: read only when they name exactly one day; never guessed`, datesWrong.length === 0 && dayMismatch === 0, { datesWrong, dayMismatch });

  // ---- The order's customer.
  const person = (over = {}, user = {}) => ({ id: u1, email: 'a@b.example', phone: '256772123456', phoneVerified: true, ...user, profile: { userId: u1, countryCode: 'UG', phoneVerified: true, identityVerified: true, ...kycNameCols('AMA', 'SERWAA', 'OKELLO'), identityVerifiedDob: '14/05/1990', identityType: 'ug-national-id', identityNumber: null, identityNumberEnc: null, identityCountry: 'UG', address: '1 Plot Road', city: 'Kampala', state: '--', addressDeclaredAt: new Date(), ...over } });
  const build = (over, user, n = 'CM90') => buildYellowCardCustomer(person(over, user), n, today);
  const full = build();
  const none = build({ addressDeclaredAt: null });
  const placed = receiveBody({ sequenceId: randomUUID(), customer: none.customer, country: 'UG', currency: 'UGX', forceAccept: false, localAmount: new Prisma.Decimal(30000), payFrom: { method: 'bank' }, settlement: { walletAddress: 'T', coin: 'USDT', network: 'TRC20' } });
  check('YC4 customer: built from the verified record; the order body takes it; a customer who never declared an address is sent without one and not refused',
    full.ok && full.customer.name === 'AMA SERWAA OKELLO' && full.customer.phone === '+256772123456' && full.customer.dateOfBirth === '1990-05-14' && full.customer.idType === 'NATIONAL_ID' && full.customer.address === '1 Plot Road, Kampala' && none.ok && none.customer.address === null && !('address' in placed.recipient) && placed.recipient.dob === '05/14/1990', { full, placed });
  const refusals = [
    [build({ identityVerified: false }), 'identity-not-verified'], [build({ identityVerifiedFirstName: null }), 'verified-name-unreadable'], [build({ phoneVerified: false }), 'phone-not-verified'], [build({}, { phoneVerified: false }), 'phone-not-verified'], [build({}, { phone: null }), 'phone-not-verified'],
    [build({ identityCountry: null }), 'identity-country-unknown'], [build({ identityCountry: 'KE' }), 'identity-country-differs'], [build({ identityVerifiedDob: null }), 'birth-date-unclear'], [build({ identityVerifiedDob: '05/06/1990' }), 'birth-date-unclear'],
    [build({ identityType: 'ug-voters-card' }), 'id-type-not-accepted'], [build({ identityType: null }), 'id-type-not-accepted'], [build({ countryCode: 'NG', identityCountry: 'NG', identityType: 'nin' }), 'id-type-not-accepted'], [build({}, {}, null), 'id-number-missing'],
  ];
  check(`YC4 customer: ${refusals.length} incomplete records are each refused with their own reason`, refusals.every(([r, reason]) => !r.ok && r.reason === reason), refusals.filter(([r, reason]) => r.reason !== reason));
  const codes = [['UG', 'passport', 'PASSPORT'], ['KE', 'ke-dl', 'DRIVERS_LICENSE'], ['ZM', 'drivers_license', 'DRIVERS_LICENSE'], ['KE', 'National ID', 'NATIONAL_ID'], ['UG', 'ug-nin', 'NATIONAL_ID'], ['UG', 'ke-passport', null], ['UG', 'voters_card', null], ['UG', 'constructor', null], ['UG', 'bvn', null], ['NG', 'passport', null], ['US', 'passport', null]];
  check('YC4 ID types: document kinds map to one code; a voter\'s card, another country\'s prefix, an unknown type, Nigeria and a country we do not serve have none', codes.every(([c, t, want]) => yellowCardIdType(c, t) === want) && customerFieldsWeCannotFill('UG').length === 0 && customerFieldsWeCannotFill('NG').join() === 'idType', codes.map(([c, t]) => [c, t, yellowCardIdType(c, t)]));

  // ---- Phones.
  const phones = { '+27 082 123 4567': '27821234567', '+27821234567': '27821234567', '+2782123456': null, '+229 01 97 12 34 56': '2290197123456', '+229 97123456': null, '+267 71234567': '26771234567', '+267 071234567': null, '+226 70123456': '22670123456', '+223 65012345': '22365012345', '+228 90112345': '22890112345', '+242 061234567': '242061234567', '+242 61234567': null, '+243 0991234567': '243991234567', '+241 06031234': null, '+241 06 03 12 34 5': '24160312345', '+447911123456': '447911123456' };
  const phonesWrong = Object.entries(phones).filter(([text, want]) => e164Digits(text) !== want).map(([text, want]) => [text, want, e164Digits(text)]);
  check('YC4 phones: the nine countries added (South Africa with its two-digit code) keep or drop the 0 and check the length as their plans say', phonesWrong.length === 0 && Object.keys(PHONE_COUNTRY_RULES).length === 21, phonesWrong);

  // ---- KYC countries.
  await prisma.kycDocumentType.create({ data: { fiatCurrencyConfigId: 'ng_ngn', type: 'BVN', label: 'BVN', description: '11 digits', requiresIdNumber: true, requiresDocumentUpload: false, requiresBackImage: false, estimatedMinutes: 'Instant' } });
  const listed = await api('GET', '/kyc/countries', { token: holder.token });
  const ng = listed.body.data.find((c) => c.code === 'NG');
  const active = (await prisma.fiatCurrencyConfig.findMany({ where: { isActive: true } })).map((c) => c.countryCode).sort();
  const emptyList = await withPatched(prisma.fiatCurrencyConfig, 'findMany', async () => [], () => api('GET', '/kyc/countries', { token: holder.token }));
  check('YC4 KYC countries: exactly the active configurations with their own document types; none configured is an empty list, not a built-in one', listed.status === 200 && listed.body.data.map((c) => c.code).sort().join() === active.join() && ng.currency === 'NGN' && ng.documentTypes.length === 1 && ng.documentTypes[0].type === 'BVN' && !('id' in ng.documentTypes[0]) && emptyList.body.data.length === 0, { ng, active, empty: emptyList.body });

  // ---- Address.
  const put = (bodyOf, token = holder.token) => api('PUT', '/profile/address', { token, body: bodyOf });
  const home = { address: '  12  Marina Road ', city: 'Lagos', state: 'Lagos' };
  const saved = await put(home);
  const repeat = await put({ address: '12 Marina Road', city: 'Lagos', state: 'Lagos' });
  const bad = await Promise.all([{ ...home, address: 'x' }, { ...home, city: '--' }, { city: 'Lagos', state: 'Lagos' }, { ...home, address: 'a\nb\u0007 cdef' }, { ...home, address: 'a'.repeat(201) }, { ...home, userId: oldie.userId }, { ...home, address: { a: 1 } }].map((b) => put(b)));
  const signedOut = await api('PUT', '/profile/address', { body: home });
  const shown = (await api('GET', '/user/me', { token: holder.token })).body;
  const audit = await prisma.userAuditLog.findMany({ where: { userId: holder.userId, action: 'ADDRESS_DECLARED' } });
  check('YC4 address: saved tidied, for the caller only, and shown on /user/me; saving it again changes nothing; 7 bad bodies are refused, and so is no session; the audit row does not hold the address',
    saved.status === 200 && saved.body.data.address === '12 Marina Road' && typeof saved.body.data.addressDeclaredAt === 'string' && repeat.body.data.addressDeclaredAt === saved.body.data.addressDeclaredAt && bad.every((r) => r.status === 422) && signedOut.status === 401
    && JSON.stringify(shown).includes('"address":"12 Marina Road"') && audit.length === 1 && !JSON.stringify(audit).includes('Marina') && !capturedLogs.some((l) => l.includes('Marina')) && (await profileOf(oldie.userId)).addressDeclaredAt === null, { saved, repeat: repeat.body, bad: bad.map((r) => r.status), signedOut: signedOut.status, audit });
}

module.exports = { yellowCardCustomerChecks };
