/**
 * How long the admin's lists, totals and dashboard take on a large database. Fills a LOCAL throwaway database with made-up
 * rows and times each service call, after a first call that warms the cache. Nothing else may use the database meanwhile.
 *
 *   npx nest build && DATABASE_URL=postgresql://tcx@127.0.0.1:55432/tencoinx_admin node scripts/measure-admin-queries.js [--keep]
 *
 * It empties the database before it fills it and, without --keep, again at the end. The made-up staff and audit entries stay
 * (that log cannot be emptied); the end-to-end checks remove them when they start.
 */
const path = require('node:path');
const { Client } = require('pg');

const url = new URL(process.env.DATABASE_URL ?? 'missing:');
if (url.hostname !== '127.0.0.1' || url.port !== '55432' || url.pathname !== '/tencoinx_admin') {
  throw new Error('only the local test database tencoinx_admin on port 55432 may be filled');
}
const dist = (file) => require(path.join(__dirname, '..', 'dist', file));

const USERS = 100_000;
const id = (kind, n) => `md5('${kind}' || ${n})::uuid`;
const FILL = [
  `INSERT INTO users (id, uid, email, phone, full_name, first_name, last_name, username, wallet_ref_id, created_at, last_active_at)
   SELECT ${id('u', 'n')}, 'M' || n, 'm' || n || '@measure.test', '23470' || (10000000 + n), 'Person Number' || n, 'Person', 'Number' || n, 'person_' || n, 'w' || n,
     now() - (n % 700) * interval '1 day' - n * interval '1 second', now() FROM generate_series(1, ${USERS}) n`,
  `INSERT INTO user_profiles (id, user_id, country_code, currency_code, identity_verified, identity_verified_at, is_under_review, id_verification_is_processing, kyc_status)
   SELECT ${id('p', 'n')}, ${id('u', 'n')}, CASE n % 5 WHEN 0 THEN 'GH' ELSE 'NG' END, CASE n % 5 WHEN 0 THEN 'GHS' ELSE 'NGN' END,
     n % 5 < 3, CASE WHEN n % 5 < 3 THEN now() - (n % 700) * interval '1 day' END, n % 500 = 3, n % 500 IN (3, 4),
     (CASE WHEN n % 5 < 3 THEN 'VERIFIED' WHEN n % 50 = 8 THEN 'FAILED' ELSE 'PENDING' END)::"KycStatus" FROM generate_series(1, ${USERS}) n`,
  `INSERT INTO kyc_histories (id, user_id, status, level, provider, provider_reference_id, meta_data, created_at)
   SELECT ${id('k', "n || '-' || a")}, ${id('u', 'n')}, (CASE WHEN a = 1 AND n % 5 < 3 THEN 'VERIFIED' WHEN a = 0 OR n % 50 = 8 THEN 'FAILED' ELSE 'PENDING' END)::"KycStatus", 1, 'DOJAH', ${id('u', 'n')}::text,
     CASE WHEN n % 500 = 3 THEN '{"outcome":"review","reviewReasons":["name_mismatch"]}'::jsonb ELSE '{"outcome":"failed"}'::jsonb END, now() - (n % 700) * interval '1 day' - n * interval '1 second' + a * interval '1 hour'
   FROM generate_series(1, ${USERS}) n, generate_series(0, 1) a WHERE n % 5 < 4 OR n % 500 = 4`,
  `INSERT INTO fiat_transactions (id, reference, type, status, method, amount, total_amount, currency, provider, user_id, created_at, needs_review, review_reason)
   SELECT ${id('f', 'n')}, 'MF' || n, (CASE WHEN n % 3 = 0 THEN 'WITHDRAW' ELSE 'DEPOSIT' END)::"TransactionType", (CASE WHEN n % 3 = 0 AND n % 400 = 0 THEN 'PENDING' WHEN n % 40 = 1 THEN 'FAILED' ELSE 'COMPLETED' END)::"TransactionStatus", 'BANK_TRANSFER',
     100, 100, CASE (n % ${USERS}) % 5 WHEN 0 THEN 'GHS' ELSE 'NGN' END, 'flutterWave', ${id('u', `(n % ${USERS}) + 1`)}, now() - (n % 525600) * interval '1 minute', n % 600 = 0, CASE WHEN n % 600 = 0 THEN 'no-record-refund-disabled' END
   FROM generate_series(1, 500000) n`,
  `INSERT INTO fiat_balance_histories (id, sequence, currency, amount, before_balance, after_balance, transaction_source, user_id, created_at)
   SELECT ${id('b', "n || '-' || s")}, s, CASE n % 5 WHEN 0 THEN 'GHS' ELSE 'NGN' END, 100, (s - 1) * 100 + n % 97, s * 100 + n % 97, 'DEPOSIT', ${id('u', 'n')}, now() - (10 - s) * interval '1 day'
   FROM generate_series(1, ${USERS}) n, generate_series(1, 8) s WHERE n % 10 < 7`,
  `INSERT INTO crypto_wallets (id, ref_id, wallet_id, chain, protocol, address, user_id)
   SELECT ${id('c', 'n')}, 'r' || n, 'w' || n, 'tron', 'TRC20', 'T' || n, ${id('u', 'n')} FROM generate_series(1, ${USERS}) n WHERE n % 2 = 0`,
  `INSERT INTO crypto_wallet_balances (id, ticker, token_name, token_symbol, chain, decimals, balance, user_id, crypto_wallet_id, updated_at)
   SELECT ${id('a', 'n || t')}, t, t, t, 'tron', 6, CASE WHEN n % 3 = 0 THEN 0 ELSE n + 0.123456 END, ${id('u', 'n')}, ${id('c', 'n')}, now()
   FROM generate_series(1, ${USERS}) n, unnest(ARRAY['USDT', 'TRX', 'USDC']) t WHERE n % 2 = 0`,
  `INSERT INTO crypto_transactions (id, reference, token_name, token_symbol, token_ticker, blockchain, protocol, amount, type, status, user_id, crypto_wallet_id, created_at, needs_review, review_reason)
   SELECT ${id('x', 'n')}, 'MX' || n, 'USDT', 'USDT', 'USDT', 'tron', 'TRC20', 1.5, (CASE WHEN n % 3 = 0 THEN 'WITHDRAW' ELSE 'DEPOSIT' END)::"TransactionType", CASE WHEN n % 300 = 0 THEN 'pending' WHEN n % 50 = 1 THEN 'failed' ELSE 'success' END,
     ${id('u', `(n % ${USERS / 2}) * 2 + 2`)}, ${id('c', `(n % ${USERS / 2}) * 2 + 2`)}, now() - (n % 525600) * interval '1 minute', n % 900 = 0, CASE WHEN n % 900 = 0 THEN 'chain-mismatch' END
   FROM generate_series(1, 300000) n`,
  `INSERT INTO crypto_trade_transactions (id, reference, provider, type, status, fiat_amount, fiat_currency, crypto_amount, crypto_currency, crypto_network, user_id, created_at, needs_review, review_reason)
   SELECT ${id('t', 'n')}, 'MT' || n, 'QUIDAX', 'BUY_CRYPTO', (CASE WHEN n % 300 = 0 THEN 'PENDING' ELSE 'COMPLETED' END)::"TransactionStatus", 1600, 'NGN', 1, 'USDT', 'TRON', ${id('u', `(n % ${USERS}) + 1`)}, now() - (n % 525600) * interval '1 minute', n % 900 = 0, CASE WHEN n % 900 = 0 THEN 'provider-needs-attention' END
   FROM generate_series(1, 200000) n`,
  `INSERT INTO unmatched_deposits (id, provider, provider_transaction_id, provider_reference, amount, currency, reason, created_at)
   SELECT ${id('d', 'n')}, 'flutterWave', n, 'F' || n, 100, 'NGN', 'UNKNOWN_CUSTOMER', now() - n * interval '1 hour' FROM generate_series(1, 500) n`,
  `INSERT INTO pending_charges (id, provider, provider_transaction_id, status, last_provider_status, review_reason, created_at)
   SELECT ${id('g', 'n')}, 'flutterWave', n, (CASE WHEN n % 100 = 0 THEN 'NEEDS_REVIEW' ELSE 'CREDITED' END)::"PendingChargeStatus", 'pending', 'still-open-after-max-attempts', now() - n * interval '1 hour' FROM generate_series(1, 20000) n`,
  // D-035. 300,000 tickets, one in a hundred open; 100,000 cases, one in ten not closed and one in twenty restricted; and an
  // audit log in which one entry in three is about a case, so that what must be hidden is common.
  `INSERT INTO admin_roles (id, name, permissions) VALUES (${id('r', '1')}, 'Measure', ARRAY['*']) ON CONFLICT DO NOTHING`,
  `INSERT INTO admin_users (id, email, name, status, role_id) SELECT ${id('s', 'n')}, 'm' || n || '@staff.test', 'Staff ' || n, 'ACTIVE', ${id('r', '1')} FROM generate_series(1, 20) n ON CONFLICT DO NOTHING`,
  `INSERT INTO support_tickets (id, number, subject, category, status, priority, customer_id, assignee_id, message_count, last_message_at, waiting_since, resolved_at, closed_at, created_at, request_key)
   SELECT ${id('h', 'n')}, 'TKT-' || n, 'Question number ' || n, 'DEPOSIT', s::"SupportTicketStatus", (ARRAY['LOW', 'NORMAL', 'HIGH', 'URGENT'])[n % 4 + 1]::"SupportTicketPriority", ${id('u', `(n % ${USERS}) + 1`)}, CASE WHEN n % 3 = 0 THEN ${id('s', '(n % 20) + 1')} END, 0,
     at, CASE s WHEN 'OPEN' THEN at END, CASE WHEN s IN ('RESOLVED', 'CLOSED') THEN at END, CASE s WHEN 'CLOSED' THEN at END, at, 'm' || n
   FROM (SELECT n, now() - n * interval '2 minutes' AS at, CASE WHEN n % 100 = 0 THEN 'OPEN' WHEN n % 100 = 1 THEN 'WAITING_CUSTOMER' WHEN n % 100 = 2 THEN 'RESOLVED' ELSE 'CLOSED' END AS s FROM generate_series(1, 300000) n) t`,
  `INSERT INTO compliance_cases (id, number, type, severity, status, source, title, details, restricted, two_person_close, customer_id, assignee_id, created_by_id, due_at, outcome, close_reason, closed_by_id, closed_at, created_at, request_key)
   SELECT ${id('i', 'n')}, 'CASE-' || n, (CASE WHEN n % 20 = 0 THEN 'SUSPICIOUS_ACTIVITY' ELSE 'POLICY' END)::"ComplianceCaseType", 'LOW', (CASE WHEN o THEN 'OPEN' ELSE 'CLOSED' END)::"ComplianceCaseStatus", 'MANUAL', 'Matter number ' || n, 'x', n % 20 = 0, n % 20 = 0, ${id('u', `(n % ${USERS}) + 1`)},
     CASE WHEN n % 3 = 0 THEN ${id('s', '(n % 20) + 1')} END, ${id('s', '1')}, at + interval '30 days', CASE WHEN NOT o THEN 'NO_ACTION'::"ComplianceCaseOutcome" END, CASE WHEN NOT o THEN 'x' END, CASE WHEN NOT o THEN ${id('s', '2')} END, CASE WHEN NOT o THEN at END, at, 'm' || n
   FROM (SELECT n, now() - n * interval '5 minutes' AS at, n % 20 IN (0, 1) AS o FROM generate_series(1, 100000) n) t`,
  `INSERT INTO compliance_case_links (id, case_id, kind, record_id, transaction_kind, added_by_id) SELECT ${id('l', 'n')}, ${id('i', 'n')}, 'TRANSACTION', ${id('f', 'n')}, 'FIAT', ${id('s', '1')} FROM generate_series(1, 100000) n`,
  `INSERT INTO admin_audit_logs (id, admin_name, action, resource, resource_id, description, result, created_at)
   SELECT ${id('j', 'n')}, 'Staff 1', 'measure', CASE WHEN n % 3 = 0 THEN 'compliance_case' ELSE 'customer' END, CASE WHEN n % 3 = 0 THEN ${id('i', '(n % 100000) + 1')} ELSE ${id('u', `(n % ${USERS}) + 1`)} END::text, 'Entry', 'success', now() - n * interval '1 minute' FROM generate_series(1, 500000) n ON CONFLICT DO NOTHING`,
];

async function main() {
  const { PrismaService } = dist('prisma/prisma.service');
  const service = (file, name, ...parts) => new (dist(`modules/admin/${file}`)[name])(...parts);
  const prisma = new PrismaService();
  const empty = async () => {
    const names = (await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE ANY (ARRAY['users', 'user\_%', 'kyc\_hist%', 'fiat\_tr%', 'fiat\_bal%', 'crypto\_w%', 'crypto\_tr%', 'unmatched%', 'pending\_ch%'])`).map(({ tablename }) => `"${tablename}"`);
    await prisma.$executeRawUnsafe(`TRUNCATE ${names.join(', ')} CASCADE`);
  };
  await empty();
  // Its own connection: PrismaService stops a statement that takes as long as these do.
  const filler = new Client({ connectionString: process.env.DATABASE_URL });
  await filler.connect();
  for (const sql of [...FILL, 'ANALYZE']) await filler.query(sql);
  await filler.end();

  const proposals = service('proposals/admin-proposals.service', 'AdminProposals', prisma, null, null);
  const reviews = service('reviews/admin-reviews.service', 'AdminReviewsService', prisma, proposals, null);
  const kyc = service('kyc/admin-kyc.service', 'AdminKycService', prisma, null, proposals, null);
  const wallets = service('wallets/admin-wallets.service', 'AdminWalletsService', prisma);
  const transactions = service('transactions/admin-transactions.service', 'AdminTransactionsService', prisma);
  const audit = service('audit/admin-audit.reader', 'AdminAuditReader', prisma);
  const tickets = service('support/admin-support.service', 'AdminSupportService', prisma, null, audit, transactions, null);
  const cases = service('compliance/admin-compliance.service', 'AdminComplianceService', prisma, null, audit, proposals, null);
  const dashboard = service('dashboard/admin-dashboard.service', 'AdminDashboardService', prisma, reviews, kyc, proposals, transactions, tickets, cases);
  const [{ id: staff }] = await prisma.$queryRawUnsafe(`SELECT ${id('s', '4')} AS id`);
  const [{ id: customer }] = await prisma.$queryRawUnsafe(`SELECT ${id('u', '4242')} AS id`);
  const [{ id: transaction }] = await prisma.$queryRawUnsafe(`SELECT ${id('f', '4242')} AS id`);
  const me = { id: staff, permissions: ['*'] };
  const blind = { id: staff, permissions: ['support:view', 'compliance:view', 'audit:view'] };
  const page = { limit: 25 };
  const second = (read) => async () => read((await read(undefined)).nextCursor);
  const calls = {
    'reviews, first page': () => reviews.list(page),
    'reviews, second page': second((cursor) => reviews.list({ ...page, cursor })),
    'reviews, one source, reason and currency': () => reviews.list({ ...page, source: 'FIAT', reason: 'no-record-refund-disabled', currency: 'NGN' }),
    'reviews, a reason nothing has': () => reviews.list({ ...page, reason: 'nothing-has-this' }),
    'reviews summary': () => reviews.summary(),
    'kyc, all': () => kyc.list(page),
    ...Object.fromEntries(['REVIEW', 'PROCESSING', 'FAILED', 'VERIFIED'].map((status) => [`kyc, ${status}`, () => kyc.list({ ...page, status })])),
    'kyc, second page of REVIEW': second((cursor) => kyc.list({ ...page, status: 'REVIEW', cursor })),
    'kyc, search': () => kyc.list({ ...page, search: 'number4242' }),
    'kyc summary': () => kyc.summary(),
    'wallets summary': () => wallets.summary(),
    'wallets, NGN': () => wallets.list({ ...page, type: 'FIAT', currency: 'NGN' }),
    'wallets, NGN, second page': second((cursor) => wallets.list({ ...page, type: 'FIAT', currency: 'NGN', cursor })),
    'wallets, NGN, search': () => wallets.list({ ...page, type: 'FIAT', currency: 'NGN', search: 'person_4242' }),
    'wallets, USDT': () => wallets.list({ ...page, type: 'CRYPTO', currency: 'USDT' }),
    'dashboard': () => dashboard.read({ permissions: ['*'] }),
    'dashboard: pending over an hour': () => transactions.countOpenFor(1),
    'transactions, open for a day': () => transactions.list({ ...page, openForHours: 24 }),
    'tickets, first page': () => tickets.list(me, page),
    'tickets, second page': second((cursor) => tickets.list(me, { ...page, cursor })),
    'tickets, past the open ones': () => tickets.list(me, { ...page, status: 'CLOSED' }),
    'tickets, mine': () => tickets.list(me, { ...page, assignee: 'me' }),
    'tickets, of nobody and open': () => tickets.list(me, { ...page, assignee: 'none', status: 'OPEN' }),
    'tickets, one customer': () => tickets.list(me, { ...page, customerId: customer }),
    'tickets, one transaction': () => tickets.list(me, { ...page, transactionKind: 'FIAT', transactionId: transaction }),
    'tickets, search': () => tickets.list(me, { ...page, search: 'number 4242' }),
    'tickets, search for nothing': () => tickets.list(me, { ...page, search: 'nothing has this' }),
    'tickets summary': () => tickets.summary(me),
    ...Object.fromEntries([['may see all', me], ['may not', blind]].flatMap(([who, actor]) => [
      [`cases, ${who}`, () => cases.list(actor, page)],
      [`cases, ${who}, second page`, second((cursor) => cases.list(actor, { ...page, cursor }))],
      [`cases, ${who}, suspicious`, () => cases.list(actor, { ...page, type: 'SUSPICIOUS_ACTIVITY' })],
      [`cases, ${who}, overdue`, () => cases.list(actor, { ...page, overdue: 'true' })],
      [`cases, ${who}, one transaction`, () => cases.list(actor, { ...page, transactionKind: 'FIAT', transactionId: transaction })],
      [`cases, ${who}, search`, () => cases.list(actor, { ...page, search: 'number 4242' })],
      [`cases summary, ${who}`, () => cases.summary(actor)],
      [`audit log, ${who}`, () => audit.list(actor.permissions, page)],
      [`audit log of cases, ${who}`, () => audit.list(actor.permissions, { ...page, resource: 'compliance_case' })],
    ])),
    'dashboard: customers': () => dashboard.customers(),
    'dashboard: 14 days': () => dashboard.days(),
  };
  for (const [name, call] of Object.entries(calls)) {
    const times = [];
    for (let round = 0; round < 4; round += 1) {
      const started = performance.now();
      await call();
      times.push(performance.now() - started);
    }
    console.log(`${name.padEnd(44)} ${Math.min(...times.slice(1)).toFixed(0).padStart(6)} ms   (first ${times[0].toFixed(0)} ms)`);
  }

  // The totals against a plain reading of the whole ledger.
  const [{ total }] = await prisma.$queryRaw`SELECT sum(after_balance)::text AS total FROM (SELECT DISTINCT ON (user_id, currency) after_balance FROM fiat_balance_histories ORDER BY user_id, currency, sequence DESC) newest`;
  const { fiat } = await wallets.summary();
  const cents = (text) => BigInt(text.replace('.', ''));
  console.log(`totals match the ledger: ${fiat.reduce((sum, row) => sum + cents(row.total), 0n) === cents(total)}`);
  if (!process.argv.includes('--keep')) await empty();
  await prisma.onModuleDestroy(); // ends the pool as well
}

main().catch((error) => { console.error(error); process.exit(1); });
