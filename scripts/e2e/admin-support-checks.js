'use strict';
/** D-035, docs-admin-design.md section 8: support tickets, compliance cases, and who may never learn that one exists. */
const { randomUUID } = require('node:crypto');
const { adminTools } = require('./admin-tools');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CARD = '4111 1111 1111 1111';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = (o) => Object.keys(o).sort().join(',');
const REASON = 'Asked by the team lead';
const newKey = () => randomUUID();

async function supportLogicChecks({ check, dist }) {
  const { maskCardNumbers, CARD_REMOVED } = dist('utils/card-number.util');
  const gone = ['4111111111111111', CARD, '4111-1111-1111-1111', '4111.1111.1111.1111', '378282246310005', '6011 0009 9013 9424', '4111111111111111 12/27 123', '4111  1111  1111  1111', '4111\n1111\n1111\n1111'].map((text) => maskCardNumbers(`My card is ${text}, help`));
  check('a card number is taken out however it is written, the words around it stay', gone.every((text) => text.startsWith(`My card is ${CARD_REMOVED}`) && text.endsWith(', help') && !/\d{4}\D{0,3}\d{4}/.test(text)), gone);
  const kept = ['4111111111111112', 'TCX-20261214-000123', '08031234567', '1234 5678', 'N5,000.00 on 14/12/2026 at 10:30', '0xabc4111111111111112', '12345678901234567890123'];
  check('what is not one stays: a wrong check digit, a phone, an amount, a reference', kept.every((text) => maskCardNumbers(text) === text), kept.map(maskCardNumbers));
  const { newPublicNumber } = dist('utils/public-number.util');
  const numbers = Array.from({ length: 5000 }, () => newPublicNumber('TKT'));
  check('a ticket number has 8 characters nobody misreads, and says nothing about how many there are', numbers.every((n) => /^TKT-[2-9A-HJ-NP-Z]{8}$/.test(n)) && new Set(numbers).size === 5000);
  const { statusNow, REOPEN_MS } = dist('modules/support/support-rules');
  const now = new Date();
  const at = (ms) => ({ status: 'RESOLVED', resolvedAt: new Date(now.getTime() - ms) });
  check('a resolved ticket is closed the moment its week is over', statusNow(at(REOPEN_MS - 1), now) === 'RESOLVED' && statusNow(at(REOPEN_MS), now) === 'CLOSED' && statusNow({ status: 'OPEN', resolvedAt: null }, now) === 'OPEN');
  const { PROPOSAL_KINDS } = dist('modules/admin/proposals/proposal-kinds');
  check('closing a case is proposed and decided by who works cases', same(PROPOSAL_KINDS.CLOSE_CASE, { view: 'compliance:view', propose: 'compliance:manage', decide: 'compliance:manage' }));
  const { SYSTEM_ROLES } = dist('modules/admin/roles/system-roles');
  const roleHas = (key) => SYSTEM_ROLES.find((r) => r.key === key).permissions.filter((p) => /^(support|compliance):/.test(p)).sort();
  check('the roles get what section 8 gives them; only Compliance and Super Admin may see suspicious-activity cases', same(roleHas('support'), ['support:manage', 'support:view']) && same(roleHas('compliance'), ['compliance:manage', 'compliance:reports', 'compliance:view', 'support:view']) && same(roleHas('auditor'), ['compliance:view', 'support:view']) && same(roleHas('finance'), []), SYSTEM_ROLES.map((r) => [r.key, r.permissions]));
}

async function supportChecks(h) {
  const { app, api, check, prisma, dist, capturedLogs, signUpAndIn, resetLimits, withPatched, deposit, barrier, fcm, smtp, notifyEvents, notificationQueueIdle } = h;
  const tools = await adminTools(h);
  const { admin, get, call, is, said, logs, makeAdmin, tokenOf } = tools;
  const { PERMISSION_KEYS } = admin('access/permissions');
  const staff = async (...permissions) => { const who = await makeAdmin(permissions); return { ...who, token: await tokenOf(who) }; };
  const sam = await staff('support:view', 'support:manage');
  const sue = await staff('support:view', 'support:manage');
  const eve = await staff('support:view');
  const all = await staff(...PERMISSION_KEYS);
  const see = (path, who = sam) => call('GET', path, { token: who.token });
  const act = (path, body, who = sam, key = newKey()) => call('POST', path, { token: who.token, body, headers: { 'idempotency-key': key } });
  const dataOf = (r) => r.body.data;

  const ada = await signUpAndIn('sup_ada', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const bola = await signUpAndIn('sup_bola', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  await deposit(ada.email, 5000);
  const money = await prisma.fiatTransaction.findFirst({ where: { userId: ada.userId, type: 'DEPOSIT' } });
  const ask = (route, body, who = ada, key = newKey()) => api('POST', `/support/tickets${route}`, { token: who.token, body, headers: key === null ? {} : { 'idempotency-key': key } });
  const read = (route, who = ada) => api('GET', `/support/tickets${route}`, { token: who.token });
  const opening = (over = {}) => ({ category: 'DEPOSIT', subject: 'My deposit is missing', message: 'SECRETWORD where is my money', ...over });
  const rowOf = (id) => prisma.supportTicket.findUnique({ where: { id } });
  const logsFrom = capturedLogs.length;

  // --- The customer ------------------------------------------------------------------------------------------------------
  const key = newKey();
  const body = opening({ message: `SECRETWORD I paid with ${CARD}`, transaction: { kind: 'FIAT', id: money.id.toUpperCase() } });
  const twice = await Promise.all([ask('', body, ada, key), ask('', body, ada, key)]);
  const ticket = dataOf(twice[0]);
  check('the same request twice at once opens one ticket, and both get it', twice.every((r) => r.status === 201) && dataOf(twice[1]).id === ticket.id && (await prisma.supportTicket.count({ where: { customerId: ada.userId } })) === 1 && (await prisma.supportMessage.count({ where: { ticketId: ticket.id } })) === 1, twice.map((r) => r.body));
  const stored = JSON.stringify(await prisma.supportMessage.findMany({ where: { ticketId: ticket.id } }));
  check('the card number is masked before it is stored', stored.includes('[card number removed]') && !/4111/.test(stored) && !/4111/.test(JSON.stringify(twice[0].body)), stored);
  check('the customer is sent exactly the fields the app needs', keysOf(ticket) === 'category,createdAt,id,lastMessageAt,messages,number,status,subject,transaction,unread' && keysOf(ticket.messages[0]) === 'createdAt,from,id,message' && same(ticket.transaction, { kind: 'FIAT', id: money.id, reference: money.reference }), ticket);
  const noKey = [await ask('', opening(), ada, null), await ask('', opening(), ada, 'short')];
  check('a ticket without a usable Idempotency-Key is refused', noKey.every((r) => r.status === 422), said(noKey));
  const reused = [await ask('', opening({ subject: 'Something else' }), ada, key), await ask(`/${ticket.id}/messages`, { message: 'hello' }, ada, key)];
  check('a key used for something else is a 409', reused.every((r) => r.status === 409), said(reused));
  const foreign = [await read(`/${ticket.id}`, bola), await ask(`/${ticket.id}/messages`, { message: 'hi' }, bola), await ask(`/${ticket.id}/close`, {}, bola), await ask('', opening({ transaction: { kind: 'FIAT', id: money.id } }), bola), await ask('', opening({ transaction: { kind: 'CRYPTO', id: money.id } })), await read(`/${randomUUID()}`)];
  check('another customer\'s ticket or transaction is a 404, as one that does not exist', foreign.every((r) => r.status === 404) && foreign[0].body.message === foreign[5].body.message && foreign[3].body.message === foreign[4].body.message && (await prisma.supportTicket.count({ where: { customerId: bola.userId } })) === 0 && (await prisma.supportMessage.count({ where: { ticketId: ticket.id } })) === 1, said(foreign));
  const anonymous = await Promise.all([api('GET', '/support/tickets'), api('POST', '/support/tickets', { body: opening() }), api('GET', '/support/tickets', { token: sam.token })]);
  check('nobody without a customer\'s session gets in, an admin included', anonymous.every((r) => r.status === 401), said(anonymous));

  // --- Staff -------------------------------------------------------------------------------------------------------------
  const noteText = 'NOTEWORD she called twice';
  const noteKey = newKey();
  const noted = await Promise.all([act(`/support/${ticket.id}/notes`, { note: noteText }, sam, noteKey), act(`/support/${ticket.id}/notes`, { note: noteText }, sam, noteKey)]);
  check('a note sent twice is one note', noted.every((r) => r.status === 201) && (await prisma.supportNote.count({ where: { ticketId: ticket.id } })) === 1 && dataOf(noted[0]).notes[0].author === sam.name, said(noted));
  const replyKey = newKey();
  const eventsBefore = notifyEvents.length;
  const replies = await Promise.all([act(`/support/${ticket.id}/replies`, { message: 'REPLYWORD we found it' }, sam, replyKey), act(`/support/${ticket.id}/replies`, { message: 'REPLYWORD we found it' }, sam, replyKey)]);
  await notificationQueueIdle();
  const notices = await prisma.notification.findMany({ where: { userId: ada.userId, title: { contains: 'support', mode: 'insensitive' } } });
  check('a reply sent twice is one message, and the customer gets one notice without a word of it', replies.every((r) => r.status === 201) && (await prisma.supportMessage.count({ where: { ticketId: ticket.id, adminId: sam.id } })) === 1 && notices.length === 1 && JSON.stringify(notices).includes(ticket.id) && !/REPLYWORD|SECRETWORD|NOTEWORD/.test(JSON.stringify(notices) + JSON.stringify(notifyEvents.slice(eventsBefore))), { said: said(replies), notices });
  const full = dataOf(await see(`/support/${ticket.id}`, all));
  check('the first to answer takes the ticket; it waits for the customer now', full.assignee.id === sam.id && full.status === 'WAITING_CUSTOMER' && full.waitingSince === null && full.firstReplyAt !== null && same(full.messages.map((m) => [m.from, m.author]), [['CUSTOMER', null], ['STAFF', sam.name]]), full);
  check('staff see the fields of section 8', keysOf(full) === 'assignee,category,closedAt,createdAt,customer,firstReplyAt,history,id,lastMessageAt,messageCount,messages,messagesBefore,notes,number,priority,referredAt,resolvedAt,status,subject,transaction,updatedAt,waitingSince' && keysOf(full.transaction) === 'amount,currency,id,kind,reference,status,type' && full.transaction.reference === money.reference, full);
  check('of the customer only a name, the account\'s status and whether it is closed', same(full.customer, { id: ada.userId, fullName: full.customer.fullName, username: full.customer.username, status: 'ACTIVE', deleted: false }), full.customer);
  check('without transactions:view the transaction is left out', dataOf(await see(`/support/${ticket.id}`)).transaction === null);
  const theirs = await read(`/${ticket.id}`);
  const theirList = await read('');
  check('the customer reads the answer from "STAFF", and never a note, a name, a priority or updatedAt', theirs.body.data.messages.length === 2 && theirs.body.data.messages[1].from === 'STAFF' && !JSON.stringify([theirs.body, theirList.body]).match(/NOTEWORD|priority|assignee|updatedAt|referred|Staff \d/) && !JSON.stringify(theirs.body).includes(sam.id), theirs.body);
  const before = await read('/unread');
  await act(`/support/${ticket.id}/replies`, { message: 'REPLYWORD and one more' }, sue);
  const [unread, listed] = [dataOf(await read('/unread')), dataOf(await read(''))];
  await read(`/${ticket.id}`);
  check('an answer is unread until the conversation is opened', dataOf(before).count === 0 && unread.count === 1 && listed[0].unread === true && dataOf(await read('/unread')).count === 0);
  check('somebody else answering does not take it away', (await rowOf(ticket.id)).assigneeId === sam.id);

  const rights = [await act(`/support/${ticket.id}/replies`, { message: 'x' }, eve), await act(`/support/${ticket.id}/notes`, { note: 'x' }, eve), await act(`/support/${ticket.id}/assign`, { adminId: eve.id }, eve), await act(`/support/${ticket.id}/update`, { priority: 'LOW', reason: REASON }, eve), await act(`/support/${ticket.id}/resolve`, {}, eve), await act(`/support/${ticket.id}/refer`, { reason: REASON }, eve), await see('/support/assignees', eve)];
  check('support:view alone changes nothing', rights.every((r) => is(r, 403, 'FORBIDDEN')) && (await see(`/support/${ticket.id}`, eve)).status === 200, said(rights));
  const assignees = dataOf(await see('/support/assignees'));
  check('a ticket can be given to who may work it, and to nobody else', assignees.some((a) => a.id === sue.id) && !assignees.some((a) => a.id === eve.id) && assignees.every((a) => keysOf(a) === 'id,name') && (await act(`/support/${ticket.id}/assign`, { adminId: eve.id })).status === 422 && (await act(`/support/${ticket.id}/assign`, { adminId: randomUUID() })).status === 422);

  // --- At once -------------------------------------------------------------------------------------------------------------
  const openOne = async (who, over) => { await resetLimits(); const r = await ask('', opening(over), who); if (r.status !== 201) throw new Error(JSON.stringify(r.body)); return dataOf(r); };
  const closeAll = (who) => prisma.supportTicket.findMany({ where: { customerId: who.userId, status: { not: 'CLOSED' } } }).then((rows) => Promise.all(rows.map(({ id }) => ask(`/${id}/close`, {}, who))));
  const free = await openOne(bola, { subject: 'Free to take' });
  const taking = await Promise.all([act(`/support/${free.id}/assign`, { adminId: sam.id, currentAdminId: null }, sam), act(`/support/${free.id}/assign`, { adminId: sue.id, currentAdminId: null }, sue)]);
  const winner = (await rowOf(free.id)).assigneeId;
  check('two who take a ticket at once: one gets it, the other is told', same(taking.map((r) => r.status).sort(), [200, 409]) && taking.find((r) => r.status === 409).body.message === 'Somebody else has this now.' && winner === [sam, sue][taking.findIndex((r) => r.status === 200)].id, said(taking));
  const both = await Promise.all(Array.from({ length: 8 }, (_, n) => act(`/support/${free.id}/replies`, { message: `answer ${n}` }, n % 2 ? sam : sue)));
  const order = await prisma.supportMessage.findMany({ where: { ticketId: free.id }, orderBy: { sequence: 'asc' } });
  check('eight answers at once are all kept, in an order without a gap', both.every((r) => r.status === 201) && same(order.map((m) => m.sequence), [1, 2, 3, 4, 5, 6, 7, 8, 9]) && (await rowOf(free.id)).messageCount === 9, said(both));
  await ask(`/${free.id}/messages`, { message: 'one more question' }, bola);
  const blind = await act(`/support/${free.id}/resolve`, { messageCount: 9 });
  check('a ticket is not resolved over a message the page has not shown', is(blind, 409, 'CONFLICT') && (await rowOf(free.id)).status === 'OPEN', said(blind));
  const meetings = [];
  for (let round = 0; round < 10; round += 1) {
    await resetLimits();
    await prisma.supportTicket.update({ where: { id: free.id }, data: { status: 'OPEN', waitingSince: new Date(), resolvedAt: null } });
    const [resolved, wrote] = await Promise.all([act(`/support/${free.id}/resolve`, {}), ask(`/${free.id}/messages`, { message: `round ${round}` }, bola)]);
    const row = await rowOf(free.id);
    const lastIsTheirs = row.status === 'OPEN' ? row.waitingSince !== null && row.resolvedAt === null : row.status === 'RESOLVED' && row.waitingSince === null;
    meetings.push({ resolved: resolved.status, wrote: wrote.status, status: row.status, lastIsTheirs });
  }
  check('a customer\'s message meeting a resolve, ten times: it is always kept, and the ticket is open or resolved as whoever came last left it', meetings.every((m) => m.resolved === 200 && m.wrote === 201 && m.lastIsTheirs), meetings);

  const { TicketCloser } = dist('modules/support/ticket-closer.service');
  const closer = app.get(TicketCloser, { strict: false });
  const resolvedAgo = (id, ms) => prisma.supportTicket.update({ where: { id }, data: { status: 'RESOLVED', waitingSince: null, resolvedAt: new Date(Date.now() - ms) } });
  await resolvedAgo(free.id, 7 * DAY - 60_000);
  await closer.runOnce();
  const reopened = await ask(`/${free.id}/messages`, { message: 'not solved' }, bola);
  check('within 7 days a message opens a resolved ticket again', reopened.status === 201 && dataOf(reopened).ticket.status === 'OPEN' && (await rowOf(free.id)).status === 'OPEN' && (await rowOf(free.id)).resolvedAt === null, reopened.body);
  await resolvedAgo(free.id, 7 * DAY + 1000);
  const tooLate = [await ask(`/${free.id}/messages`, { message: 'hello?' }, bola), await act(`/support/${free.id}/replies`, { message: 'hello?' })];
  const shownAs = [dataOf(await read(`/${free.id}`, bola)).status, dataOf(await see(`/support/${free.id}`)).status];
  const runs = await Promise.all([closer.runOnce(), closer.runOnce()]);
  check('after them it is closed, also before the job came by; the job closes it once', tooLate.every((r) => r.status === 409) && same(shownAs, ['CLOSED', 'CLOSED']) && runs.reduce((n, r) => n + r.closed, 0) === 1 && (await rowOf(free.id)).status === 'CLOSED' && (await rowOf(free.id)).closedAt !== null, { said: said(tooLate), shownAs, runs });
  check('staff can still write a note on a closed one', (await act(`/support/${free.id}/notes`, { note: 'for the record' })).status === 201);
  const closedTwice = [await ask(`/${ticket.id}/close`, {}), await ask(`/${ticket.id}/close`, {})];
  check('the customer can close, twice without harm', closedTwice.every((r) => r.status === 200 && dataOf(r).status === 'CLOSED') && dataOf(await see(`/support/${ticket.id}`)).history.at(-1).label === 'Closed by the customer', said(closedTwice));

  // --- Limits --------------------------------------------------------------------------------------------------------------
  await resetLimits();
  const many = await Promise.all(Array.from({ length: 7 }, () => ask('', opening(), bola)));
  check('five open tickets, also when seven are asked for at once', same(many.map((r) => r.status).sort(), [201, 201, 201, 201, 201, 409, 409]), many.map((r) => r.status));
  await closeAll(bola);
  for (let n = 0; n < 4; n += 1) await openOne(bola, { subject: `More ${n}` });
  await closeAll(bola);
  await resetLimits();
  const eleventh = await ask('', opening(), bola);
  check('ten new ones a day', eleventh.status === 429 && (await prisma.supportTicket.count({ where: { customerId: bola.userId } })) === 10, said(eleventh));
  await resetLimits();
  const talkative = await openOne(ada, { subject: 'Talkative' });
  await resetLimits();
  const burst = [];
  for (let n = 0; n < 21; n += 1) burst.push((await ask(`/${talkative.id}/messages`, { message: `m${n}` })).status);
  check('twenty messages in ten minutes', burst.slice(0, 20).every((s) => s === 201) && burst[20] === 429, burst);
  await resetLimits();
  const big = [await ask('', opening({ subject: 'x'.repeat(121) })), await ask('', opening({ message: 'x'.repeat(4001) })), await ask('', opening({ priority: 'URGENT' })), await ask(`/${talkative.id}/messages`, { message: '   ' })];
  check('too long, empty, or a field only staff may set is refused', big.every((r) => r.status === 422), said(big));
  const firstPage = await read(`/${talkative.id}?limit=8`);
  const texts = [];
  for (let cursor = ''; cursor !== null;) { const { body: page } = await read(`/${talkative.id}?limit=8${cursor && `&cursor=${cursor}`}`); texts.push(...page.data.messages.map((m) => m.message)); cursor = page.nextCursor; }
  check('a long conversation is read page by page, each message once', firstPage.body.data.messages.length === 8 && texts.length === 21 && new Set(texts).size === 21 && texts[20] === 'm19', texts);

  // --- The queue -------------------------------------------------------------------------------------------------------------
  const made = [];
  const base = Date.now() - 30 * DAY;
  for (let n = 0; n < 24; n += 1) {
    const status = ['OPEN', 'OPEN', 'WAITING_CUSTOMER', 'RESOLVED'][n % 4];
    const at = new Date(base + Math.floor(n / 3) * HOUR); // ties
    made.push(await prisma.supportTicket.create({ data: { number: `TKT-QUEUE${200 + n}`, subject: `Queue ${n} 100%`, category: 'FEES', priority: ['LOW', 'NORMAL', 'HIGH', 'URGENT'][(n * 7) % 4], status, customerId: n % 2 ? ada.userId : bola.userId, assigneeId: n % 5 === 0 ? sue.id : null, messageCount: 0, lastMessageAt: at, waitingSince: status === 'OPEN' ? at : null, resolvedAt: status === 'RESOLVED' ? new Date() : null, createdAt: at, requestKey: `queue:${n}` } }));
  }
  const readAll = async (path, limit, who = sam) => { const rows = []; for (let cursor = ''; cursor !== null;) { const r = await see(`${path}limit=${limit}${cursor && `&cursor=${cursor}`}`, who); if (r.status !== 200) throw new Error(JSON.stringify(r.body)); rows.push(...r.body.data); cursor = r.body.nextCursor; } return rows; };
  const rank = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 };
  const inOrder = (rows) => rows.every((r, n) => { if (n === 0) return true; const p = rows[n - 1]; if ((p.status === 'OPEN') !== (r.status === 'OPEN')) return p.status === 'OPEN'; if (r.status !== 'OPEN') return p.lastMessageAt >= r.lastMessageAt; return rank[p.priority] < rank[r.priority] || (p.priority === r.priority && p.waitingSince <= r.waitingSince); });
  const whole = await readAll('/support?', 100);
  const [byOne, bySeven] = [await readAll('/support?', 1), await readAll('/support?', 7)];
  check('the queue: what waits for us by priority, then by the longest wait, then the rest newest first; page by page it is the same', whole.length === (await prisma.supportTicket.count()) && inOrder(whole) && same(byOne.map((r) => r.id), whole.map((r) => r.id)) && same(bySeven.map((r) => r.id), whole.map((r) => r.id)), whole.map((r) => [r.status, r.priority, r.waitingSince]));
  check('a row has the fields of section 8', keysOf(whole[0]) === 'assignee,category,createdAt,customer,id,lastMessageAt,number,priority,status,subject,updatedAt,waitingSince' && keysOf(whole[0].customer) === 'fullName,id,username', whole[0]);
  const filters = { 'status=RESOLVED': (r) => r.status === 'RESOLVED', 'status=OPEN&priority=URGENT': (r) => r.status === 'OPEN' && r.priority === 'URGENT', 'priority=HIGH': (r) => r.priority === 'HIGH', 'category=FEES': (r) => r.category === 'FEES', 'assignee=none': (r) => r.assignee === null, [`assignee=${sue.id}`]: (r) => r.assignee?.id === sue.id, 'assignee=me': (r) => r.assignee?.id === sam.id, [`customerId=${ada.userId}`]: (r) => r.customer.id === ada.userId, 'search=100%25': (r) => r.subject.includes('100%'), 'search=tkt-queue223': (r) => r.number === 'TKT-QUEUE223', 'search=sup_bola': (r) => r.customer.id === bola.userId };
  const off = [];
  for (const [query, keep] of Object.entries(filters)) { const got = (await readAll(`/support?${query}&`, 5)).map((r) => r.id); const want = whole.filter(keep).map((r) => r.id); if (!want.length || !same(got, want)) off.push([query, got.length, want.length]); }
  check('each filter and the search give exactly the rows they name, in the queue\'s order', off.length === 0, off);
  const about = await readAll(`/support?transactionKind=FIAT&transactionId=${money.id}&`, 5);
  check('the tickets about one transaction', same(about.map((r) => r.id), [ticket.id]));
  const openNow = whole.filter((r) => r.status === 'OPEN');
  const summary = dataOf(await see('/support/summary', sue));
  check('the summary is of what waits for us', same(summary, { open: openNow.length, urgent: openNow.filter((r) => r.priority === 'URGENT').length, unassigned: openNow.filter((r) => !r.assignee).length, mine: openNow.filter((r) => r.assignee?.id === sue.id).length, oldestWaitingAt: openNow.map((r) => r.waitingSince).sort()[0] }), summary);
  check('and the dashboard has the same number, for who may see tickets', dataOf(await see('/dashboard', all)).attention.openTickets === openNow.length && dataOf(await see('/dashboard')).attention.openTickets === openNow.length && dataOf(await see('/dashboard', await staff('reviews:view'))).attention.openTickets === null);
  const bad = await Promise.all(['cursor=x', 'cursor=9.abc', 'assignee=somebody', 'status=ASSIGNED', 'limit=0'].map((q) => see(`/support?${q}`)));
  check('what does not fit is refused', bad.every((r) => [400, 422].includes(r.status)), said(bad));

  // --- Changes ---------------------------------------------------------------------------------------------------------------
  const target = made[0].id;
  const updated = await act(`/support/${target}/update`, { priority: 'URGENT', category: 'TRADE', reason: REASON });
  const unchanged = await act(`/support/${target}/update`, { priority: 'URGENT', reason: REASON });
  const noReason = await act(`/support/${target}/update`, { priority: 'LOW' });
  check('priority and category change with a reason, which its history shows', updated.status === 200 && dataOf(updated).priority === 'URGENT' && dataOf(updated).category === 'TRADE' && dataOf(updated).history.some((s) => s.detail?.includes(REASON)) && is(unchanged, 409, 'CONFLICT') && noReason.status === 422, updated.body);
  const longOne = made[1].id;
  await prisma.supportMessage.createMany({ data: Array.from({ length: 205 }, (_, n) => ({ ticketId: longOne, sequence: n + 1, body: `long ${n + 1}`, requestKey: `long:${n}` })) });
  await prisma.supportTicket.update({ where: { id: longOne }, data: { messageCount: 205 } });
  const newest = dataOf(await see(`/support/${longOne}`));
  const older = dataOf(await see(`/support/${longOne}?before=${newest.messagesBefore}`));
  check('staff get the newest 200 messages and can ask for the ones before', newest.messages.length === 200 && newest.messages.at(-1).message === 'long 205' && newest.messageCount === 205 && newest.messagesBefore === 6 && older.messages.length === 5 && older.messagesBefore === null);

  // --- An account that is frozen or closed -------------------------------------------------------------------------------------
  await prisma.user.update({ where: { id: ada.userId }, data: { accountStatus: 'FROZEN' } });
  const frozen = await read('');
  const whileFrozen = dataOf(await see(`/support/${talkative.id}`));
  const answered = await act(`/support/${talkative.id}/replies`, { message: 'we will look into it' });
  check('a frozen customer\'s full session is refused as on every route; their ticket stays with staff, who can answer, and is told only the status', frozen.status === 401 && whileFrozen.customer.status === 'FROZEN' && keysOf(whileFrozen.customer) === 'deleted,fullName,id,status,username' && answered.status === 201, frozen.body);
  await prisma.user.update({ where: { id: ada.userId }, data: { accountStatus: 'ACTIVE' } });
  check('once active again they read it', dataOf(await read('/unread')).count === 1);

  // --- Nothing said is found anywhere ------------------------------------------------------------------------------------------
  await resetLimits();
  const { SupportService } = dist('modules/support/support.service');
  const broken = await withPatched(app.get(SupportService, { strict: false }), 'write', async () => { throw new Error('the database is gone'); }, () => ask(`/${talkative.id}/messages`, { message: 'SECRETWORD again' }));
  const invalid = await ask('', { ...opening(), surprise: 'SECRETWORD' });
  await notificationQueueIdle();
  const lines = capturedLogs.slice(logsFrom).join('\n');
  const audit = JSON.stringify(await prisma.adminAuditLog.findMany());
  const mails = JSON.stringify(smtp.sent.map((m) => [m.subject, m.text, m.html]));
  const words = /SECRETWORD|NOTEWORD|REPLYWORD/;
  check('what a customer or staff wrote is in no log line, audit entry, email, push or error answer', broken.status === 500 && invalid.status === 422 && !words.test(lines) && !words.test(audit) && !words.test(mails) && !words.test(JSON.stringify(fcm.sent)) && !words.test(JSON.stringify([broken.body, invalid.body])) && (await logs({ action: 'support_ticket.replied' })) > 0, { lines: words.test(lines), audit: words.test(audit) });
  void barrier;
}

/** Everything about suspicious-activity cases is done twice: by `sera`, who may, and by `bea`, who has every permission but that one. */
async function complianceChecks(h) {
  const { api, check, prisma, dist, Prisma, capturedLogs, signUpAndIn, resetLimits, withPatched, deposit, flw, stubCharge, deliverCharge, balanceOf, barrier, notifyEvents, notificationQueueIdle, oxs } = h;
  const tools = await adminTools(h);
  const { admin, get, call, is, said, makeAdmin, tokenOf, superRole } = tools;
  const { PERMISSION_KEYS } = admin('access/permissions');
  const BLIND = PERMISSION_KEYS.filter((p) => p !== 'compliance:reports');
  const staff = async (permissions, options) => { const who = await makeAdmin(permissions); return { ...who, token: await tokenOf(who, options) }; };
  const [sera, sid] = [await staff(PERMISSION_KEYS), await staff(PERMISSION_KEYS)];
  const [bea, ben] = [await staff(BLIND), await staff(BLIND)];
  const viewer = await staff(['compliance:view']);
  const see = (path, who = sera) => call('GET', path, { token: who.token });
  const act = (path, body, who = sera, key = newKey()) => call('POST', path, { token: who.token, body, headers: { 'idempotency-key': key } });
  const dataOf = (r) => r.body.data;
  const conflict = (r) => is(r, 409, 'CONFLICT');
  const readAll = async (path, who = sera, limit = 100) => { const rows = []; for (let cursor = ''; cursor !== null;) { const r = await see(`${path}limit=${limit}${cursor && `&cursor=${cursor}`}`, who); if (r.status !== 200) throw new Error(`${path} ${JSON.stringify(r.body)}`); rows.push(...r.body.data); cursor = r.body.nextCursor; } return rows; };
  const zed = await signUpAndIn('cmp_zed', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  await deposit(zed.email, 7000);
  const money = await prisma.fiatTransaction.findFirst({ where: { userId: zed.userId, type: 'DEPOSIT' } });
  const opened = async (over = {}, who = sera, key = newKey()) => { const r = await act('/compliance', { type: 'POLICY', severity: 'LOW', title: 'Plain title', details: 'Plain details', ...over }, who, key); if (r.status !== 201) throw new Error(JSON.stringify(r.body)); return dataOf(r).id; };
  const rowOf = (id) => prisma.complianceCase.findUnique({ where: { id } });
  const eventsBefore = notifyEvents.length;
  const logsFrom = capturedLogs.length;

  // --- An ordinary case ------------------------------------------------------------------------------------------------------
  const key = newKey();
  const dto = { type: 'COMPLAINT', severity: 'HIGH', title: 'Fee complaint TITLEWORD', details: `Says ${CARD} was charged`, customerId: zed.userId, dueAt: '2026-01-01T00:00:00Z', links: [{ kind: 'TRANSACTION', id: money.id, transactionKind: 'FIAT' }, { kind: 'IDENTITY_CHECK', id: zed.userId }] };
  const twice = await Promise.all([act('/compliance', dto, bea, key), act('/compliance', dto, bea, key)]);
  const plain = dataOf(twice[0]).id;
  check('the same case sent twice is one, and the answer is its id', twice.every((r) => r.status === 201 && same(dataOf(r), { id: plain })) && (await prisma.complianceCase.count({ where: { customerId: zed.userId } })) === 1, said(twice));
  const shown = dataOf(await see(`/compliance/${plain}`, bea));
  check('a case has the fields of section 8', keysOf(shown) === 'assignee,closeReason,closedAt,createdAt,customer,details,dueAt,history,id,links,needsTwoToClose,notes,number,openProposalId,outcome,report,severity,source,status,title,type,updatedAt' && /^CASE-[2-9A-HJ-NP-Z]{8}$/.test(shown.number) && shown.source === 'MANUAL' && shown.needsTwoToClose === false && !shown.details.includes('4111'), shown);
  check('its links say what they are', same(shown.links.map(({ kind, id, transactionKind, label }) => [kind, id, transactionKind, label]).sort(), [['IDENTITY_CHECK', zed.userId, null, shown.customer.fullName], ['TRANSACTION', money.id, 'FIAT', money.reference]]), shown.links);
  const badLinks = [await act(`/compliance/${plain}/links`, { kind: 'TRANSACTION', id: money.id }), await act(`/compliance/${plain}/links`, { kind: 'TRANSACTION', id: money.id, transactionKind: 'TRADE' }), await act(`/compliance/${plain}/links`, { kind: 'CASE', id: plain }), await act(`/compliance/${plain}/links`, { kind: 'TICKET', id: randomUUID() })];
  check('a link needs a record that is there', same(badLinks.map((r) => r.status), [422, 404, 422, 404]) || same(badLinks.map((r) => r.status), [422, 404, 400, 404]), said(badLinks));
  const noteKey = newKey();
  const noted = await Promise.all([act(`/compliance/${plain}/notes`, { note: 'CASENOTE' }, bea, noteKey), act(`/compliance/${plain}/notes`, { note: 'CASENOTE' }, bea, noteKey)]);
  check('a note sent twice is one', noted.every((r) => r.status === 201) && (await prisma.complianceCaseNote.count({ where: { caseId: plain } })) === 1 && Date.parse(dataOf(noted[0]).updatedAt) > Date.parse(shown.createdAt));
  const viewing = [await act(`/compliance/${plain}/notes`, { note: 'x' }, viewer), await act('/compliance', dto, viewer), await act(`/compliance/${plain}/close`, { outcome: 'OTHER', reason: REASON }, viewer), await see(`/compliance/${plain}/assignees`, viewer)];
  check('compliance:view alone changes nothing', viewing.every((r) => is(r, 403, 'FORBIDDEN')) && (await see(`/compliance/${plain}`, viewer)).status === 200, said(viewing));
  const overdue = await readAll('/compliance?overdue=true&', bea);
  const cleared = await act(`/compliance/${plain}/update`, { dueAt: null, status: 'IN_REVIEW', reason: REASON }, bea);
  check('past its date it is overdue; null clears the date, leaving it out does not', overdue.some((r) => r.id === plain) && cleared.status === 200 && dataOf(cleared).dueAt === null && !(await readAll('/compliance?overdue=true&', bea)).some((r) => r.id === plain) && (await readAll('/compliance?overdue=false&', bea)).some((r) => r.id === plain), cleared.body);
  check('a report is only for suspicious activity', conflict(await act(`/compliance/${plain}/report`, { authority: 'NFIU', reference: 'R-1', reportedAt: '2026-06-01T00:00:00Z' }, bea)));
  const closing = await Promise.all([act(`/compliance/${plain}/close`, { outcome: 'NO_ACTION', reason: 'Refunded the fee' }, bea), act(`/compliance/${plain}/close`, { outcome: 'OTHER', reason: 'Refunded the fee' }, ben)]);
  const closed = await rowOf(plain);
  check('an ordinary case closes at once, and once when two close it', same(closing.map((r) => r.status).sort(), [200, 409]) && same(closing.find((r) => r.status === 200).body.data, { proposalId: null }) && closed.status === 'CLOSED' && closed.closeReason === 'Refunded the fee', said(closing));
  const after = [await act(`/compliance/${plain}/update`, { severity: 'LOW', reason: REASON }), await act(`/compliance/${plain}/assign`, { adminId: sera.id }), await act(`/compliance/${plain}/links`, { kind: 'IDENTITY_CHECK', id: zed.userId }), await act(`/compliance/${plain}/close`, { outcome: 'OTHER', reason: REASON })];
  const noteAfter = await act(`/compliance/${plain}/notes`, { note: 'Heard from them again' });
  check('a closed case takes a note and no change', after.every(conflict) && noteAfter.status === 201 && Date.parse(dataOf(noteAfter).updatedAt) > closed.updatedAt.getTime() && (await rowOf(plain)).closeReason === 'Refunded the fee', said([...after, noteAfter]));
  const raw = (sql) => prisma.$executeRawUnsafe(sql).then(() => 'done', (error) => String(error.message));
  const byHand = [await raw(`DELETE FROM compliance_cases WHERE id = '${plain}'`), await raw(`UPDATE compliance_cases SET status = 'OPEN', outcome = NULL, closed_at = NULL, closed_by_id = NULL, close_reason = NULL WHERE id = '${plain}'`), await raw(`UPDATE compliance_cases SET title = 'x' WHERE id = '${plain}'`)];
  check('nor does the database let it be deleted, opened or rewritten', byHand.every((m) => m !== 'done'), byHand);

  // --- A suspicious-activity case, and everything that could tell -------------------------------------------------------------
  const ticket = dataOf(await (async () => { await resetLimits(); return api('POST', '/support/tickets', { token: zed.token, headers: { 'idempotency-key': newKey() }, body: { category: 'ACCOUNT', subject: 'About my account', message: 'hello', transaction: { kind: 'FIAT', id: money.id } } }); })());
  const visible = await opened({ type: 'COMPLAINT', title: 'Seen by all', customerId: zed.userId });
  const baseline = { list: (await readAll('/compliance?', bea)).map((r) => r.id), summary: dataOf(await see('/compliance/summary', bea)), board: dataOf(await see('/dashboard', bea)).attention, proposals: (await readAll('/proposals?', bea)).map((r) => r.id), audit: (await readAll('/audit-logs?', bea)).length, customer: dataOf(await see(`/customers/${zed.userId}`, bea)), transaction: dataOf(await see(`/transactions/FIAT/${money.id}`, bea)), ticket: dataOf(await see(`/support/${ticket.id}`, bea)), kyc: (await see(`/kyc/${zed.userId}`, bea)).body, visible: dataOf(await see(`/compliance/${visible}`, bea)) };

  const links = [{ kind: 'TRANSACTION', id: money.id, transactionKind: 'FIAT' }, { kind: 'IDENTITY_CHECK', id: zed.userId }, { kind: 'TICKET', id: ticket.id }, { kind: 'CASE', id: visible }];
  const refusedToOpen = await act('/compliance', { type: 'SUSPICIOUS_ACTIVITY', severity: 'HIGH', title: 'Mine now', details: 'Mine now' }, bea);
  check('who may not see them cannot open one', is(refusedToOpen, 403, 'FORBIDDEN') && (await prisma.complianceCase.count({ where: { restricted: true } })) === 0, said(refusedToOpen));
  const dark = await opened({ type: 'SUSPICIOUS_ACTIVITY', severity: 'CRITICAL', title: 'DARKWORD structuring', details: 'DARKWORD many small deposits', customerId: zed.userId, dueAt: '2026-01-01T00:00:00Z', links });
  await act(`/compliance/${dark}/notes`, { note: 'DARKWORD note' });
  await act(`/compliance/${dark}/assign`, { adminId: sera.id });
  const reported = await act(`/compliance/${dark}/report`, { authority: 'NFIU DARKWORD', reference: 'DARKWORD-7', reportedAt: '2026-06-01T00:00:00Z' });
  const darkProposal = dataOf(await act(`/compliance/${dark}/close`, { outcome: 'REPORTED', reason: 'DARKWORD filed' })).proposalId;
  await act(`/compliance/${visible}/links`, { kind: 'CASE', id: dark }, sera); // the other way round too
  const { number: darkNumber } = await rowOf(dark);
  const tells = new RegExp([dark, darkNumber, darkProposal, 'DARKWORD', 'SUSPICIOUS', 'compliance:reports'].join('|'), 'i');
  check('its report is recorded, and closing it is a proposal', dataOf(reported).report.recordedBy === sera.name && dataOf(reported).needsTwoToClose === true && typeof darkProposal === 'string' && (await rowOf(dark)).status === 'OPEN', reported.body);

  const list = await readAll('/compliance?', bea);
  check('LIST: it is missing, and nothing else is', same(list.map((r) => r.id).sort(), baseline.list.sort()) && (await readAll('/compliance?')).some((r) => r.id === dark));
  const finds = [`search=${darkNumber}`, 'search=DARKWORD', 'search=cmp_zed', `customerId=${zed.userId}`, `transactionId=${money.id}&transactionKind=FIAT`, `ticketId=${ticket.id}`, 'type=SUSPICIOUS_ACTIVITY', 'severity=CRITICAL', `assignee=${sera.id}`, 'overdue=true', 'status=OPEN'];
  const [hers, his] = [await Promise.all(finds.map((q) => readAll(`/compliance?${q}&`, bea))), await Promise.all(finds.map((q) => readAll(`/compliance?${q}&`, sera)))];
  check('SEARCH and every FILTER: it is found by who may, and by nobody else', his.every((rows) => rows.some((r) => r.id === dark)) && hers.every((rows) => !rows.some((r) => r.id === dark)) && !tells.test(JSON.stringify(hers)), finds.map((q, n) => [q, his[n].length, hers[n].length]));
  const [sumHers, sumHis] = [dataOf(await see('/compliance/summary', bea)), dataOf(await see('/compliance/summary'))];
  check('COUNTS: they are what they were', same(sumHers, baseline.summary) && sumHis.open === sumHers.open + 1 && sumHis.overdue === sumHers.overdue + 1 && sumHis.mine === 1, { sumHers, sumHis });
  const [boardHers, boardHis] = [dataOf(await see('/dashboard', bea)).attention, dataOf(await see('/dashboard')).attention];
  check('DASHBOARD: the same for open cases and for open proposals', boardHers.openCases === baseline.board.openCases && boardHers.openProposals === baseline.board.openProposals && boardHis.openCases === boardHers.openCases + 1 && boardHis.openProposals === boardHers.openProposals + 1 && dataOf(await see('/dashboard', await staff(['support:view']))).attention.openCases === null, { boardHers, boardHis });

  const nowhere = randomUUID();
  const routes = [['GET', ''], ['GET', '/assignees'], ['POST', '/notes', { note: 'x' }], ['POST', '/assign', { adminId: bea.id }], ['POST', '/assign', { adminId: nowhere }], ['POST', '/update', { severity: 'LOW', reason: REASON }], ['POST', '/links', { kind: 'IDENTITY_CHECK', id: zed.userId }], ['POST', '/links', { kind: 'TICKET', id: nowhere }], ['POST', '/report', { authority: 'NFIU', reference: 'R', reportedAt: '2026-06-01T00:00:00Z' }], ['POST', '/close', { outcome: 'OTHER', reason: REASON }]];
  const onto = (id, who) => Promise.all(routes.map(([method, path, body]) => call(method, `/compliance/${id}${path}`, { token: who.token, body, headers: { 'idempotency-key': newKey() } })));
  const auditBefore = await prisma.adminAuditLog.count();
  const [hidden, unknown] = [await onto(dark, bea), await onto(nowhere, bea)];
  const answer = (r) => [r.status, { ...r.body, requestId: undefined, timestamp: undefined, path: undefined }];
  check('EVERY ADDRESS of it answers exactly as one that never existed', hidden.every((r) => r.status === 404) && same(hidden.map(answer), unknown.map(answer)), hidden.map(answer));
  check('and an attempt leaves nothing anybody could read', (await prisma.adminAuditLog.count()) === auditBefore);
  const stale = await staff(BLIND, { steppedUp: false });
  const [noCodeHidden, noCodeUnknown] = [await onto(dark, stale), await onto(nowhere, stale)];
  check('nor does asking for a code tell them apart', same(noCodeHidden.map(answer), noCodeUnknown.map(answer)) && noCodeHidden.filter((r) => is(r, 403, 'STEP_UP_REQUIRED')).length === 2, noCodeHidden.map(answer));
  const toType = [await act(`/compliance/${dark}/update`, { type: 'SUSPICIOUS_ACTIVITY', reason: REASON }, bea), await act(`/compliance/${nowhere}/update`, { type: 'SUSPICIOUS_ACTIVITY', reason: REASON }, bea), await act(`/compliance/${visible}/update`, { type: 'SUSPICIOUS_ACTIVITY', reason: REASON }, bea)];
  check('who may not see them cannot make one of another case, and the refusal is the same for every id', toType.every((r) => is(r, 403, 'FORBIDDEN')) && same(answer(toType[0]), answer(toType[1])) && same(answer(toType[0]), answer(toType[2])) && (await rowOf(visible)).type === 'COMPLAINT', said(toType));
  const linkTo = [await act(`/compliance/${visible}/links`, { kind: 'CASE', id: dark }, bea), await act(`/compliance/${visible}/links`, { kind: 'CASE', id: nowhere }, bea), await act('/compliance', { type: 'OTHER', severity: 'LOW', title: 'With a link', details: 'With a link', links: [{ kind: 'CASE', id: dark }] }, bea), await act('/compliance', { type: 'OTHER', severity: 'LOW', title: 'With a link', details: 'With a link', links: [{ kind: 'CASE', id: nowhere }] }, bea)];
  check('LINKING to it answers as linking to nothing', linkTo.every((r) => r.status === 404) && same(answer(linkTo[0]), answer(linkTo[1])) && same(answer(linkTo[2]), answer(linkTo[3])), said(linkTo));
  const visibleNow = dataOf(await see(`/compliance/${visible}`, bea));
  check('LINKS: the case it is linked to, from either side, shows none of it, and has not moved', same(visibleNow, baseline.visible) && dataOf(await see(`/compliance/${visible}`)).links.some((l) => l.id === dark) && dataOf(await see(`/compliance/${dark}`)).links.filter((l) => l.id === visible).length === 1, visibleNow);

  const proposalsHers = await readAll('/proposals?', bea);
  const kindsHers = [await readAll('/proposals?kind=CLOSE_CASE&', bea), await readAll('/proposals?status=OPEN&', bea)].flat();
  check('APPROVALS: its proposal is in no list', same(proposalsHers.map((r) => r.id), baseline.proposals) && !kindsHers.some((r) => r.id === darkProposal) && (await readAll('/proposals?kind=CLOSE_CASE&status=OPEN&', sid)).some((r) => r.id === darkProposal));
  const onProposal = (id, who) => Promise.all([see(`/proposals/${id}`, who), act(`/proposals/${id}/approve`, {}, who), act(`/proposals/${id}/refuse`, { note: 'Not like this' }, who), act(`/proposals/${id}/withdraw`, undefined, who)]);
  const [pHidden, pUnknown] = [await onProposal(darkProposal, bea), await onProposal(nowhere, bea)];
  check('nor has an address, for reading or deciding', pHidden.every((r) => r.status === 404) && same(pHidden.map(answer), pUnknown.map(answer)) && (await prisma.adminAuditLog.count()) === auditBefore && (await prisma.adminProposal.findUnique({ where: { id: darkProposal } })).status === 'OPEN', said(pHidden));

  const { AdminAudit } = admin('audit/admin-audit.service');
  await get(AdminAudit).recordRefusal({ actor: bea, client: { ipAddress: null, userAgent: null, requestId: null } }, { action: 'compliance_case.close', resource: 'compliance_case', resourceId: dark, description: 'Refused: needs more', result: 'denied' });
  const linkRow = await prisma.complianceCaseLink.findFirst({ where: { caseId: visible, recordId: dark } });
  const auditQueries = ['', `resourceId=${dark}&`, `resourceId=${darkProposal}&`, `resourceId=${linkRow.id}&`, 'resource=compliance_case&', 'resource=compliance_case_link&', 'resource=proposal&', 'action=compliance_case.opened&', 'action=compliance_case.report_recorded&', 'action=proposal.created&', `adminId=${sera.id}&`, `search=${darkNumber}&`, 'result=denied&'];
  const [auditHers, auditHis] = [await Promise.all(auditQueries.map((q) => readAll(`/audit-logs?${q}`, bea))), await Promise.all(auditQueries.map((q) => readAll(`/audit-logs?${q}`, sera)))];
  const aboutIt = (r) => [dark, darkProposal, linkRow.id].includes(r.resourceId);
  check('AUDIT LOG: whatever it is filtered by, no entry about it, its proposal or a link to it, a refusal included', auditHis.every((rows) => rows.some(aboutIt)) && auditHers.every((rows) => !rows.some(aboutIt)) && !tells.test(JSON.stringify(auditHers.slice(1))), auditQueries.map((q, n) => [q, auditHis[n].filter(aboutIt).length, auditHers[n].filter(aboutIt).length]));
  check('and the others are all there', auditHers[0].length === auditHis[0].filter((r) => !aboutIt(r)).length && auditHers[0].length >= baseline.audit, [auditHers[0].length, auditHis[0].length, baseline.audit]);

  const [customerNow, transactionNow, ticketNow, kycNow] = [dataOf(await see(`/customers/${zed.userId}`, bea)), dataOf(await see(`/transactions/FIAT/${money.id}`, bea)), dataOf(await see(`/support/${ticket.id}`, bea)), (await see(`/kyc/${zed.userId}`, bea)).body];
  const strip = (o) => JSON.stringify(o).replace(/"(requestId|timestamp|asOf)":"[^"]*"/g, '');
  check('the CUSTOMER, TRANSACTION, TICKET and IDENTITY pages are what they were', strip(customerNow) === strip(baseline.customer) && strip(transactionNow) === strip(baseline.transaction) && strip(ticketNow) === strip(baseline.ticket) && strip(kycNow) === strip(baseline.kyc));

  // Every route that reads, as the one who may not know: nothing it answers with names the case.
  const { AdminRoutes } = admin('access/admin-routes.service');
  const fill = { customers: zed.userId, transactions: money.id, support: ticket.id, compliance: visible, kyc: zed.userId, proposals: darkProposal };
  const reads = get(AdminRoutes).list().filter((r) => r.method === 'GET' && r.access.kind !== 'public').map((r) => { const path = r.path.replace(/^admin/, '').replace(':kind', 'FIAT').replace(':source', 'FIAT'); return path.replace(/:\w+/g, fill[path.split('/')[1]] ?? nowhere); });
  const everything = await Promise.all(reads.map((path) => see(path, bea)));
  const leaking = reads.filter((_, n) => new RegExp([dark, darkNumber, darkProposal, 'DARKWORD'].join('|'), 'i').test(JSON.stringify({ ...everything[n].body, path: undefined }))); // an error repeats the address it was asked for
  check(`none of the ${reads.length} routes that read says anything of it`, reads.length > 25 && leaking.length === 0, leaking);

  const theirWords = JSON.stringify([(await api('GET', '/user/me', { token: zed.token })).body, (await api('GET', `/support/tickets/${ticket.id}`, { token: zed.token })).body, (await api('GET', '/support/tickets', { token: zed.token })).body, await prisma.notification.findMany({ where: { userId: zed.userId } })]);
  await notificationQueueIdle();
  check('THE CUSTOMER is told nothing, and nothing of it is in a log line', !tells.test(theirWords) && !/complian|case/i.test(theirWords) && !notifyEvents.slice(eventsBefore).some((n) => n.userId === zed.userId && !/deposit/.test(n.kind)) && !/DARKWORD|TITLEWORD|CASENOTE/.test(capturedLogs.slice(logsFrom).join('\n')), notifyEvents.slice(eventsBefore).map((n) => n.kind));

  // --- Assigning ---------------------------------------------------------------------------------------------------------------
  const [forList, forDark, forVisible] = [dataOf(await see('/compliance/assignees', bea)), dataOf(await see(`/compliance/${dark}/assignees`)), dataOf(await see(`/compliance/${visible}/assignees`))].map((rows) => rows.map((r) => r.id));
  const toBea = await act(`/compliance/${dark}/assign`, { adminId: bea.id });
  check('it can only be given to somebody who may see it', forList.includes(bea.id) && !forDark.includes(bea.id) && forDark.includes(sid.id) && forVisible.includes(bea.id) && !forVisible.includes(viewer.id) && toBea.status === 422 && (await rowOf(dark)).assigneeId === sera.id, said(toBea));
  const taking = await Promise.all([act(`/compliance/${visible}/assign`, { adminId: bea.id, currentAdminId: null }, bea), act(`/compliance/${visible}/assign`, { adminId: ben.id, currentAdminId: null }, ben)]);
  check('two who take a case at once: one gets it', same(taking.map((r) => r.status).sort(), [200, 409]) && taking.find((r) => r.status === 409).body.message === 'Somebody else has this now.', said(taking));

  // --- A change of type ----------------------------------------------------------------------------------------------------------
  await act(`/compliance/${visible}/assign`, { adminId: bea.id }, sera);
  await act(`/compliance/${visible}/notes`, { note: 'before it turned' }, bea);
  const sanctions = await act(`/compliance/${visible}/update`, { type: 'SANCTIONS', reason: REASON }, bea);
  const early = dataOf(await act(`/compliance/${visible}/close`, { outcome: 'OTHER', reason: REASON }, bea)).proposalId;
  check('a sanctions case is seen by all who work cases, and closed by two', dataOf(sanctions).needsTwoToClose === true && typeof early === 'string' && dataOf(await see(`/compliance/${visible}`, bea)).openProposalId === early && (await readAll('/proposals?', bea)).some((r) => r.id === early));
  const entriesBefore = (await readAll(`/audit-logs?resourceId=${visible}&`, bea)).length;
  const coldSera = { ...sera, token: await tokenOf(sera, { steppedUp: false }) };
  const needsCode = await act(`/compliance/${visible}/update`, { type: 'SUSPICIOUS_ACTIVITY', reason: REASON }, coldSera);
  const otherChange = await act(`/compliance/${visible}/update`, { severity: 'HIGH', reason: REASON }, coldSera);
  check('turning it needs a fresh code; another change does not', is(needsCode, 403, 'STEP_UP_REQUIRED') && otherChange.status === 200, said([needsCode, otherChange]));
  const turned = await act(`/compliance/${visible}/update`, { type: 'SUSPICIOUS_ACTIVITY', reason: REASON }, sera);
  const gone = [await see(`/compliance/${visible}`, bea), await see(`/proposals/${early}`, bea), await act(`/compliance/${visible}/notes`, { note: 'x' }, bea)];
  check('from that moment it is gone for who may not see it, with its proposal, and taken from them', turned.status === 200 && dataOf(turned).assignee === null && gone.every((r) => r.status === 404) && !(await readAll('/compliance?', bea)).some((r) => r.id === visible) && !(await readAll('/proposals?', bea)).some((r) => r.id === early), { turned: turned.body, gone: said(gone) });
  check('its older audit entries go too, those of its proposal included', entriesBefore > 3 && (await readAll(`/audit-logs?resourceId=${visible}&`, bea)).length === 0 && (await readAll(`/audit-logs?resourceId=${early}&`, bea)).length === 0 && (await readAll(`/audit-logs?resourceId=${visible}&`)).length > entriesBefore);
  check('an open proposal to close it has ended', (await prisma.adminProposal.findUnique({ where: { id: early } })).status === 'STALE' && dataOf(turned).openProposalId === null && conflict(await act(`/proposals/${early}/approve`, {}, sid)));
  const back = await act(`/compliance/${visible}/update`, { type: 'OTHER', reason: REASON }, sera);
  check('changed back it stays hidden, and still takes two to close', back.status === 200 && dataOf(back).type === 'OTHER' && dataOf(back).needsTwoToClose === true && (await see(`/compliance/${visible}`, bea)).status === 404 && (await readAll(`/audit-logs?resourceId=${visible}&`, bea)).length === 0, back.body);
  const loosened = [await raw(`UPDATE compliance_cases SET restricted = false WHERE id = '${visible}'`), await raw(`UPDATE compliance_cases SET two_person_close = false WHERE id = '${visible}'`), await raw(`UPDATE compliance_cases SET restricted = false, type = 'OTHER' WHERE id = '${dark}'`)];
  check('the database does not let that be taken back', loosened.every((m) => /less confidential/.test(m)), loosened);

  // --- Two people ------------------------------------------------------------------------------------------------------------------
  const own = await act(`/proposals/${darkProposal}/approve`, {}, sera);
  const given = await Promise.all([act(`/proposals/${darkProposal}/approve`, {}, sid), act(`/proposals/${darkProposal}/approve`, {}, sid)]);
  const done = await rowOf(dark);
  check('its closing is approved by a second person, once', is(own, 403, 'FORBIDDEN') && same(given.map((r) => r.status).sort(), [200, 409]) && done.status === 'CLOSED' && done.outcome === 'REPORTED' && done.closedById === sid.id && done.closeReason.includes('filed'), said([own, ...given]));
  const fading = await staff(PERMISSION_KEYS);
  const third = await opened({ type: 'SUSPICIOUS_ACTIVITY' });
  const fromFading = dataOf(await act(`/compliance/${third}/close`, { outcome: 'OTHER', reason: REASON }, fading)).proposalId;
  await prisma.adminRole.update({ where: { id: fading.roleId }, data: { permissions: BLIND } });
  const orphan = await act(`/proposals/${fromFading}/approve`, {}, sid);
  check('a proposal dies when its maker may no longer see the case', conflict(orphan) && (await prisma.adminProposal.findUnique({ where: { id: fromFading } })).status === 'STALE' && (await rowOf(third)).status === 'OPEN', said(orphan));
  const { CloseCase } = admin('compliance/close-case');
  const handler = get(CloseCase);
  const meetings = [];
  for (let round = 0; round < 8; round += 1) {
    const id = await opened({ type: 'SANCTIONS' }, bea);
    const { proposalId } = dataOf(await act(`/compliance/${id}/close`, { outcome: 'OTHER', reason: REASON }, bea));
    const together = barrier(2);
    const [approved, changed] = await withPatched(handler, 'prepare', async (input) => { const action = await CloseCase.prototype.prepare.call(handler, input); await together.wait(); return action; }, () => Promise.all([act(`/proposals/${proposalId}/approve`, {}, ben), together.wait().then(() => act(`/compliance/${id}/update`, { type: 'SUSPICIOUS_ACTIVITY', reason: REASON }, sera))]));
    const row = await rowOf(id);
    const p = await prisma.adminProposal.findUnique({ where: { id: proposalId } });
    meetings.push({ approved: approved.status, changed: changed.status, status: row.status, type: row.type, proposal: p.status });
  }
  check('an approval meeting a change of type, eight times: the case is closed as it was, or changed and not closed, never both', meetings.every((m) => (m.status === 'CLOSED' && m.type === 'SANCTIONS' && m.approved === 200 && m.changed === 409 && m.proposal === 'APPROVED') || (m.status === 'OPEN' && m.type === 'SUSPICIOUS_ACTIVITY' && [404, 409].includes(m.approved) && m.changed === 200 && m.proposal === 'STALE')), meetings);

  // --- Referring a ticket ------------------------------------------------------------------------------------------------------------
  const support = await staff(['support:view', 'support:manage']);
  const referred = await Promise.all([act(`/support/${ticket.id}/refer`, { reason: 'Looks odd to me' }, support), act(`/support/${ticket.id}/refer`, { reason: 'Looks odd to me' }, support)]);
  const cases = await prisma.complianceCase.findMany({ where: { requestKey: `ticket:${ticket.id}` } });
  const answered = JSON.stringify(referred.map((r) => r.body));
  check('a ticket is referred once, and the answer says nothing of the case', same(referred.map((r) => r.status).sort(), [200, 409]) && cases.length === 1 && cases[0].type === 'OTHER' && cases[0].source === 'SUPPORT' && dataOf(referred.find((r) => r.status === 200)).referredAt !== null && !answered.includes(cases[0].id) && !answered.includes(cases[0].number), answered);
  const asSeen = dataOf(await see(`/support/${ticket.id}`, support));
  await act(`/compliance/${cases[0].id}/update`, { type: 'SUSPICIOUS_ACTIVITY', reason: REASON }, sera);
  check('and the ticket never shows what becomes of it', same(dataOf(await see(`/support/${ticket.id}`, support)), asSeen) && (await see(`/compliance/${cases[0].id}`, support)).status === 403 && (await readAll(`/compliance?ticketId=${ticket.id}&`, bea)).length === 0);

  // Who may be told that a ticket was referred: never somebody who sees cases but not all of them, whatever the case is.
  const asked = await prisma.supportTicket.findFirst({ where: { referredAt: null, status: { not: 'CLOSED' } } });
  const ownRefer = await act(`/support/${asked.id}/refer`, { reason: 'Looks odd to me' }, bea);
  const ordinary = await prisma.complianceCase.findUnique({ where: { requestKey: `ticket:${asked.id}` } });
  const auditorRole = await prisma.adminRole.findUnique({ where: { systemKey: 'auditor' } });
  const auditor = await makeAdmin(null, { roleId: auditorRole.id }).then(async (who) => ({ ...who, token: await tokenOf(who) }));
  const readers = {
    supportAndAudit: [await staff(['support:view', 'audit:view']), true], everything: [sera, true], reportsToo: [await staff(['support:view', 'audit:view', 'compliance:view', 'compliance:reports']), true],
    allButReports: [bea, false], casesOnly: [await staff(['support:view', 'audit:view', 'compliance:view']), false], auditor: [auditor, false],
  };
  const told = {};
  for (const [name, [who, may]] of Object.entries(readers)) {
    for (const one of [ticket.id, asked.id]) { // its case is hidden now; its case is an ordinary one
      const page = dataOf(await see(`/support/${one}`, who));
      const lines = [await readAll(`/audit-logs?resourceId=${one}&`, who), await readAll('/audit-logs?action=support_ticket.referred&', who), await readAll(`/audit-logs?search=to%20compliance&resourceId=${one}&`, who)].map((rows) => rows.filter((l) => l.resourceId === one && l.action === 'support_ticket.referred').length);
      const others = await readAll(`/audit-logs?resourceId=${one}&`, who);
      told[`${name} ${one === asked.id ? 'ordinary' : 'hidden'}`] = [page.referredAt !== null, page.history.some((step) => /^Referred/.test(step.label)), ...lines.map((n) => n === 1)].every((seen) => seen === may) && others.some((l) => l.action === 'support_ticket.referred') === may;
      told[`${name} ${one === asked.id ? 'ordinary' : 'hidden'}: the rest`] = same(others.filter((l) => l.action !== 'support_ticket.referred').length, await prisma.adminAuditLog.count({ where: { resourceId: one, action: { not: 'support_ticket.referred' } } }));
    }
  }
  check('a referral is told to support and to who sees every case, in the ticket, its history and the audit log, and to nobody in between', ownRefer.status === 200 && dataOf(ownRefer).referredAt === null && ordinary.restricted === false && auditorRole.permissions.includes('compliance:view') && Object.values(told).every(Boolean), told);

  // --- The words ---------------------------------------------------------------------------------------------------------------------------
  const spoken = await opened({ type: 'POLICY' }, bea);
  await act(`/compliance/${spoken}/update`, { status: 'IN_REVIEW', dueAt: '2026-12-31T12:00:00Z', reason: REASON }, bea);
  await act(`/compliance/${spoken}/close`, { outcome: 'NO_ACTION', reason: REASON }, bea);
  const lines = await prisma.adminAuditLog.findMany({ where: { resourceId: spoken }, orderBy: { createdAt: 'asc' } });
  check('the log of a case is in words, with the codes beside them', / status from Open to In review, due date from none to 31 Dec 2026 at 13:00 Lagos time\. Reason: /.test(lines[1].description) && lines[1].metadata.changes.some((c) => c.field === 'status' && c.after === 'IN_REVIEW') && / as No action\. Reason: /.test(lines[2].description), lines.map((l) => l.description));
  const { PERMISSIONS } = admin('access/permissions');
  const words = [...Object.values(PERMISSIONS).flat(), ...(await prisma.adminRole.findMany({ where: { systemKey: { not: null } } })).flatMap((r) => [r.name, r.description])].join('\n');
  check('no permission or role says what is hidden', !/suspicious/i.test(words) && words.includes('Work confidential cases') && auditorRole.description === 'Sees everything but private contact details and confidential cases. Changes nothing.');
  await prisma.adminRole.update({ where: { systemKey: 'auditor' }, data: { description: 'Sees everything but private contact details and suspicious-activity cases. Changes nothing.' } });
  await get(admin('roles/admin-roles.service').AdminRolesService).onModuleInit();
  check('what runs when the server starts brings the words of an existing role in line', same(await prisma.adminRole.findUnique({ where: { systemKey: 'auditor' } }).then(({ id, description, permissions }) => [id, description, permissions]), [auditorRole.id, auditorRole.description, auditorRole.permissions]));

  // --- B330, B331 -----------------------------------------------------------------------------------------------------------------------
  const named = await opened({ type: 'SANCTIONS', customerId: zed.userId });
  const namedProposal = dataOf(await act(`/compliance/${named}/close`, { outcome: 'OTHER', reason: REASON })).proposalId;
  const without = await staff(['compliance:view']);
  const [withName, noName] = [dataOf(await see(`/proposals/${namedProposal}`)), dataOf(await see(`/proposals/${namedProposal}`, without))];
  check('B330: a proposal names its customer, for who may see customers', withName.customer?.id === zed.userId && keysOf(withName.customer) === 'fullName,id,username' && noName.customer === null, withName);
  const old = await prisma.fiatTransaction.findMany({ where: { status: { in: ['PENDING', 'PROCESSING'] } }, take: 1 });
  const aged = old[0] ?? (await prisma.fiatTransaction.update({ where: { id: money.id }, data: { status: 'PENDING' } }));
  await prisma.fiatTransaction.update({ where: { id: aged.id }, data: { createdAt: new Date(Date.now() - 5 * HOUR) } });
  const openFor = async (hours) => (await readAll(`/transactions?openForHours=${hours}&`)).map((r) => r.id);
  const [one, four, six] = [await openFor(1), await openFor(4), await openFor(6)];
  const wrong = await Promise.all([0, 721, 1.5, 'x'].map((n) => see(`/transactions?openForHours=${n}`)));
  check('B331: transactions by how long they have been open, as many as the dashboard says', one.length === dataOf(await see('/dashboard')).attention.pendingOver1h && one.includes(aged.id) && four.includes(aged.id) && !six.includes(aged.id) && six.length <= four.length && wrong.every((r) => r.status === 422), { one: one.length, four: four.length, six: six.length, wrong: said(wrong) });
  await prisma.fiatTransaction.update({ where: { id: aged.id }, data: { createdAt: aged.createdAt, status: aged.id === money.id ? 'COMPLETED' : aged.status } });

  // --- B329: a deposit that went back to its payer -----------------------------------------------------------------------------------
  const leaver = await signUpAndIn('cmp_leaver', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const wasDeleted = (at) => prisma.user.update({ where: { id: leaver.userId }, data: { deletedAt: at } });
  const parked = async (reason) => {
    await wasDeleted(reason === 'ACCOUNT_CLOSED' ? new Date() : null);
    const id = stubCharge(leaver.email, 4300, reason === 'ACCOUNT_CLOSED' ? {} : { paymentType: 'barter_coins' });
    await deliverCharge(id);
    const row = await prisma.unmatchedDeposit.findFirst({ where: { providerTransactionId: String(id) } });
    if (row?.reason !== reason) throw new Error(`parked as ${row?.reason}`);
    return { ...row, charge: id };
  };
  const close = (row, over = {}, source = 'UNMATCHED_DEPOSIT') => act(`/reviews/${source}/${row.id}/proposals`, { action: 'CLOSE', reason: 'Sent back by the bank', refundReference: 'RFD-778', ...over });
  const unpaid = await parked('UNSUPPORTED_PAYMENT_TYPE');
  const sentBack = await parked('ACCOUNT_CLOSED');
  const items = [dataOf(await see(`/reviews/UNMATCHED_DEPOSIT/${unpaid.id}`)), dataOf(await see(`/reviews/UNMATCHED_DEPOSIT/${sentBack.id}`))];
  check('B329: a deposit that can only go back may be closed', items.every((i) => same(i.actions, ['CLOSE'])), items.map((i) => i.actions));
  const noReference = await close(sentBack, { refundReference: undefined });
  await wasDeleted(null);
  const openAgain = await close(sentBack);
  await wasDeleted(new Date());
  check('B329: not without the refund\'s reference, nor when the account is open after all', noReference.status === 422 && conflict(openAgain), said([noReference, openAgain]));
  const proposed = dataOf(await close(sentBack));
  await wasDeleted(null);
  const reopenedMeanwhile = await act(`/proposals/${proposed.id}/approve`, {}, sid);
  await wasDeleted(new Date());
  check('B329: nor approved when it opened meanwhile', conflict(reopenedMeanwhile) && (await prisma.unmatchedDeposit.findUnique({ where: { id: sentBack.id } })).status === 'NEEDS_REVIEW', said(reopenedMeanwhile));
  const closedIt = await act(`/proposals/${dataOf(await close(sentBack)).id}/approve`, {}, sid);
  const kept = await prisma.unmatchedDeposit.findUnique({ where: { id: sentBack.id } });
  check('B329: closed by two, with a status of its own and the reference, and out of the queue', closedIt.status === 200 && kept.status === 'CLOSED_BY_STAFF' && kept.resolvedBy === `admin:${sid.id}` && kept.resolutionNote.includes('RFD-778') && (await see(`/reviews/UNMATCHED_DEPOSIT/${sentBack.id}`)).status === 404, closedIt.body);
  await wasDeleted(null); // the account is open again and the charge could be credited now
  const from = capturedLogs.length;
  const again = await deliverCharge(sentBack.charge);
  const replayed = await prisma.unmatchedDeposit.findUnique({ where: { id: sentBack.id } });
  check('B329: the same charge coming again credits nothing, also with the account open, and is an error in the log; the answer says nothing of it', again.status < 300 && (await balanceOf(leaver.userId)).isZero() && (await prisma.fiatTransaction.count({ where: { userId: leaver.userId } })) === 0 && replayed.status === 'CLOSED_BY_STAFF' && capturedLogs.slice(from).some((l) => l.includes(`charge ${sentBack.charge} came again after staff closed it`)) && !/staff/i.test(JSON.stringify(again.body)), { again: again.body, balance: await balanceOf(leaver.userId) });
  const unknownPayer = stubCharge('cmp.nobody@nowhere.test', 4400);
  await deliverCharge(unknownPayer);
  const creditable = await prisma.unmatchedDeposit.findFirst({ where: { providerTransactionId: String(unknownPayer) } });
  check('B329: one that may still be credited is never closed', !dataOf(await see(`/reviews/UNMATCHED_DEPOSIT/${creditable.id}`)).actions.includes('CLOSE') && conflict(await close(creditable)));

  // --- B328: a listed crypto deposit without an id ------------------------------------------------------------------------------------
  const missing = (over) => prisma.missingWalletDeposit.create({ data: { provider: 'OPENXSWITCH', accountRef: 'cmp', providerTransactionId: `unreadable:${randomUUID()}`, status: 'NEEDS_REVIEW', lastResult: 'listed-unreadable-without-an-id', attempts: 0, ...over } });
  const nameless = await missing();
  const withId = await missing({ providerTransactionId: `cmp-${randomUUID()}`, lastResult: 'HTTP 500' });
  const notThis = [await close(withId, { refundReference: undefined }, 'MISSING_DEPOSIT'), await close(nameless, {}, 'MISSING_DEPOSIT')];
  check('B328: only one without an id is closed by hand, and no refund is asked for', conflict(notThis[0]) && notThis[1].status === 422 && same(dataOf(await see(`/reviews/MISSING_DEPOSIT/${nameless.id}`)).actions, ['CLOSE']) && !dataOf(await see(`/reviews/MISSING_DEPOSIT/${withId.id}`)).actions.includes('CLOSE'), said(notThis));
  const closedNameless = await act(`/proposals/${dataOf(await close(nameless, { refundReference: undefined }, 'MISSING_DEPOSIT')).id}/approve`, {}, sid);
  const namelessNow = await prisma.missingWalletDeposit.findUnique({ where: { id: nameless.id } });
  check('B328: closed by two, credited nothing, and the row stays so that the item does not come back', closedNameless.status === 200 && namelessNow.status === 'CLOSED_BY_STAFF' && namelessNow.closedAt !== null && namelessNow.nextLookAt === null, closedNameless.body);
  const { WalletDepositCheckService } = dist('modules/reconciliation/wallet-deposit-check.service');
  const { WalletProviders } = dist('modules/crypto/wallets/wallet-providers.service');
  const company = get(WalletProviders).find('OPENXSWITCH');
  const runCheck = () => withPatched(company, 'listIncoming', async () => ({ transactions: [], unreadable: [], next: null }), () => get(WalletDepositCheckService).checkCompany(company, new Date()));
  await runCheck();
  const quiet = (await prisma.missingWalletDeposit.findUnique({ where: { id: nameless.id } })).lastResult;
  const wallet = await prisma.cryptoWallet.create({ data: { refId: 'cmp-ref', walletId: `cmp-${randomUUID()}`, chain: 'tron', protocol: 'TRC20', address: `T${randomUUID().replace(/-/g, '')}`, userId: zed.userId } });
  const coins = await prisma.cryptoTransaction.create({ data: { reference: `CMP-${randomUUID()}`, tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'USDT', blockchain: 'tron', protocol: 'TRC20', amount: new Prisma.Decimal('3'), type: 'DEPOSIT', status: 'success', confirmedAt: new Date(namelessNow.closedAt.getTime() - HOUR), userId: zed.userId, cryptoWalletId: wallet.id } });
  const logFrom = capturedLogs.length;
  await runCheck();
  await runCheck();
  const errors = capturedLogs.slice(logFrom).filter((l) => l.includes(nameless.id) && l.includes(coins.id));
  check('B328: should it get an id later and be credited, the log says so, once', quiet === 'closed-by-staff' && errors.length === 1, { quiet, errors });

  await prisma.cryptoTransaction.delete({ where: { id: coins.id } });
  await prisma.missingWalletDeposit.deleteMany({ where: { accountRef: 'cmp' } });
  void [flw, oxs, superRole];
}

module.exports = { supportLogicChecks, supportChecks, complianceChecks };
