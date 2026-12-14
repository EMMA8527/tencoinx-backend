'use strict';
/** B318, docs-admin-design.md section 9: taking back a withdrawal we refunded and the bank then paid. */
const { randomUUID } = require('node:crypto');
const { adminTools } = require('./admin-tools');

const after = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const REASON = 'The bank confirmed it paid';
const PAID = 'paid-after-refund';

async function recoverPaymentChecks(h) {
  const { api, check, prisma, dist, Prisma, signUpAndIn, resetLimits, withPatched, addPayoutAccount, deposit, flw, flutterwaveWebhook, balanceOf, barrier, withHeldWrites, untilSleeping, waitFor, notifyEvents, notificationQueueIdle, capturedLogs, fcm, PIN, PASSWORD } = h;
  const { admin, get, call, is, said, logs, makeAdmin, tokenOf } = await adminTools(h);
  const { PERMISSION_KEYS } = admin('access/permissions');
  const staff = async (...permissions) => { const who = await makeAdmin(permissions); return { ...who, token: await tokenOf(who) }; };
  const [pat, dee, dan] = [await staff(...PERMISSION_KEYS), await staff(...PERMISSION_KEYS), await staff(...PERMISSION_KEYS)];
  const see = (path, who = pat) => call('GET', path, { token: who.token });
  const act = (path, body, who = pat) => call('POST', path, { token: who.token, body });
  const dataOf = (r) => r.body.data;
  const conflict = (r) => is(r, 409, 'CONFLICT');
  const D = (value) => new Prisma.Decimal(value);
  const proposal = (id) => prisma.adminProposal.findUnique({ where: { id } });
  const take = (row, who = pat) => act(`/reviews/FIAT/${row.id}/proposals`, { action: 'RECOVER_PAYMENT', reason: REASON }, who);
  const approve = (id, who = dee) => act(`/proposals/${id}/approve`, {}, who);
  const propose = async (row) => { const r = await take(row); if (r.status !== 201) throw new Error(`not proposed: ${JSON.stringify(r.body)}`); return dataOf(r); };
  const rowOf = ({ id }) => prisma.fiatTransaction.findUnique({ where: { id } });
  const entriesOf = ({ id }) => prisma.fiatBalanceHistory.findMany({ where: { transactionId: id }, orderBy: { sequence: 'asc' } });

  const customer = async (name, money) => {
    const who = await signUpAndIn(name, 'ng_ngn', { verifiedAs: 'E2E Tester' });
    if (money) await deposit(who.email, money);
    return { ...who, account: await addPayoutAccount(who.userId) };
  };
  const withdraw = (who, amount) => api('POST', '/pay/withdraw', { token: who.token, body: { amount: String(amount), payoutAccountId: who.account.id, pin: PIN } });
  let nextTransfer = 960_000;
  const bankSays = (row, over = {}) => {
    nextTransfer += 1;
    const transfer = { id: nextTransfer, reference: row.reference, amount: Number(row.amount), currency: row.currency, status: 'SUCCESSFUL', complete_message: 'Transaction was successful', requires_approval: 0, is_approved: 1, ...over };
    flw.transfers.set(String(transfer.id), transfer);
    return transfer;
  };
  const tell = (transfer) => flutterwaveWebhook({ event: 'transfer.completed', data: { id: transfer.id } });
  /** Refused by Flutterwave and refunded. */
  const refunded = async (who, amount) => {
    await resetLimits();
    flw.payoutMode = 'reject';
    await withdraw(who, amount);
    flw.payoutMode = 'accept';
    const row = await prisma.fiatTransaction.findFirst({ where: { userId: who.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    if (row?.status !== 'FAILED' || !row.amount.equals(amount)) throw new Error(`not refunded: ${JSON.stringify(row)}`);
    return row;
  };
  /** Refunded, then paid: the customer has it twice. */
  const paidTwice = async (who, amount) => {
    const row = await refunded(who, amount);
    const transfer = bankSays(row);
    await tell(transfer);
    const flagged = await rowOf(row);
    if (!flagged.needsReview || flagged.reviewReason !== PAID) throw new Error('not flagged');
    return { ...flagged, transfer };
  };
  /** Moves money out without Flutterwave: all but `left`. */
  const spendDownTo = async (who, left) => {
    const { postFiatEntries } = dist('modules/pay/ledger/fiat-ledger');
    const amount = (await balanceOf(who.userId)).minus(left);
    await prisma.$transaction(async (tx) => {
      const row = await tx.fiatTransaction.create({ data: { reference: `RCV-${randomUUID()}`, type: 'SEND', status: 'COMPLETED', method: 'BANK_TRANSFER', provider: 'internal', amount, totalAmount: amount, currency: 'NGN', userId: who.userId } });
      await postFiatEntries(tx, [{ userId: who.userId, currency: 'NGN', direction: 'debit', amount, source: 'SEND', transactionId: row.id, reference: row.reference, description: 'spent' }]);
    });
  };

  // What every reader must agree on, whatever state a withdrawal is in.
  const effectOf = (row) => {
    const open = ['PENDING', 'PROCESSING', 'COMPLETED'].includes(row.status);
    if (['DEPOSIT', 'RECEIVE'].includes(row.type)) return row.status === 'COMPLETED' ? row.amount : D(0);
    return (open ? row.totalAmount : row.recoveredAmount).negated();
  };
  const { assertWithinKycLimits } = dist('modules/pay/limits/kyc-limits');
  /** Null when all agree; otherwise what does not. */
  const disagreement = async (who) => {
    const rows = await prisma.fiatTransaction.findMany({ where: { userId: who.userId }, include: { balanceHistories: true } });
    const wrong = rows.filter((row) => !row.balanceHistories.reduce((sum, e) => sum.plus(e.afterBalance).minus(e.beforeBalance), D(0)).equals(effectOf(row)));
    const balance = await balanceOf(who.userId);
    const effects = rows.reduce((sum, row) => sum.plus(effectOf(row)), D(0));
    const { analytics } = dataOf(await api('GET', '/pay/transactions?limit=50', { token: who.token }));
    const refusal = await assertWithinKycLimits(prisma, { userId: who.userId, profile: await prisma.userProfile.findUnique({ where: { userId: who.userId } }), currency: 'NGN', amount: D('9999999999') }).then(() => null, (e) => e.message);
    const out = rows.filter((r) => ['SEND', 'WITHDRAW'].includes(r.type)).reduce((sum, r) => sum.plus(r.status === 'FAILED' ? Prisma.Decimal.min(r.recoveredAmount, r.amount) : r.amount), D(0));
    const [, limit, left] = /limit of ([\d.]+) NGN.*up to ([\d.]+) NGN/.exec(refusal) ?? [];
    const seen = { wrong: wrong.map((r) => r.id), balance: balance.toFixed(2), effects: effects.toFixed(2), netFlow: analytics.netFlow, used: D(limit ?? -1).minus(left ?? 0).toFixed(2), out: out.toFixed(2) };
    return wrong.length === 0 && effects.equals(balance) && balance.equals(analytics.netFlow) && seen.used === seen.out ? null : seen;
  };
  const period = () => { const now = Date.now(); return `?from=${new Date(now - 86_400_000).toISOString().slice(0, 10)}&to=${new Date(now + 86_400_000).toISOString().slice(0, 10)}`; };
  const ngnTotal = async () => { const r = await see(`/transactions/summary${period()}`); return dataOf(r).byKind.find((k) => k.kind === 'FIAT' && k.currency === 'NGN'); };

  // --- All of it ----------------------------------------------------------------------------------------------------------
  const tomi = await customer('rcv_tomi', 50_000);
  const whole = await paidTwice(tomi, 6000);
  const start = await balanceOf(tomi.userId);
  check('RCV before anything is taken back every reader agrees with the ledger', whole.fee.gt(0) && start.equals(50_000) && (await disagreement(tomi)) === null, await disagreement(tomi));
  const item = dataOf(await see(`/reviews/FIAT/${whole.id}`));
  check('RCV the item offers this and nothing else, and says what is owed', same(item.actions, ['RECOVER_PAYMENT']) && item.facts.some((f) => f.label === 'Still owed' && f.ours === `${whole.totalAmount.toFixed()} NGN`) && conflict(await act(`/reviews/FIAT/${whole.id}/proposals`, { action: 'CLOSE', reason: REASON })) && conflict(await act(`/reviews/FIAT/${whole.id}/proposals`, { action: 'RETURN_WITHDRAWAL', reason: REASON })), item);
  const helper = await staff('reviews:view', 'reviews:manage');
  const viewer = await staff('reviews:view');
  const decider = await staff('approvals:view', 'approvals:decide', 'reviews:view');
  const proposed = await take(whole, helper);
  const open = dataOf(proposed);
  check('RCV proposing needs reviews:manage, deciding approvals:decide, and two people', is(await take(whole, viewer), 403) && is(await take(whole, decider), 403) && proposed.status === 201 && is(await approve(open.id, helper), 403) && is(await approve(open.id, viewer), 403) && (await balanceOf(tomi.userId)).equals(start), proposed.body);
  check('RCV the proposal holds what the bank paid, what went back with our fee, what is owed and what the wallet holds', same(open.changes.filter((c) => c.field !== 'provider').map((c) => [c.field, c.before]), [['bankPaid', '6000.00 NGN'], ['returned', `${whole.totalAmount.toFixed(2)} NGN`], ['takenBack', '0.00 NGN'], ['owed', `${whole.totalAmount.toFixed(2)} NGN`], ['inWallet', '50000.00 NGN']]), open.changes);
  const totalBefore = await ngnTotal();
  const eventsBefore = notifyEvents.length;
  fcm.sent.length = 0;
  await prisma.userProfile.update({ where: { userId: tomi.userId }, data: { transactionNotificationEnable: false } });

  const together = barrier(2);
  const { RecoverPayment } = admin('reviews/recover-payment');
  const recover = get(RecoverPayment);
  const both = await withPatched(recover, 'prepare', async (input) => { const action = await RecoverPayment.prototype.prepare.call(recover, input); await together.wait(); return action; }, () => Promise.all([approve(open.id, dee), approve(open.id, dan)]));
  const done = await rowOf(whole);
  check('RCV two approvals at once take it back once', same(both.map((r) => r.status).sort(), [200, 409]) && (await balanceOf(tomi.userId)).equals(start.minus(whole.totalAmount)) && (await entriesOf(whole)).length === 3, said(both));
  check('RCV all of it taken back: the withdrawal is COMPLETED and out of the queue', done.status === 'COMPLETED' && done.confirmed === true && done.recoveredAmount.equals(done.totalAmount) && !done.needsReview && done.reviewReason === null && is(await see(`/reviews/FIAT/${whole.id}`), 404) && (await disagreement(tomi)) === null, { done, wrong: await disagreement(tomi) });
  const totalAfter = await ngnTotal();
  check('RCV the admin\'s totals count it as moved, not failed', D(totalAfter.total).minus(totalBefore.total).equals(whole.amount) && totalBefore.failed - totalAfter.failed === 1, { totalBefore, totalAfter });
  const told = () => prisma.notification.findMany({ where: { userId: tomi.userId, dedupeKey: { startsWith: 'withdraw.recovered' } } });
  await waitFor(async () => (await told()).length > 0);
  await notificationQueueIdle();
  const notices = await told();
  check('RCV the customer is told once in the app, with their transaction notices off, with the amount and the reference', notices.length === 1 && notices[0].body.includes(whole.reference) && notices[0].body.includes(`${whole.totalAmount.toFixed(2)} NGN`) && notifyEvents.slice(eventsBefore).filter((e) => e.kind === 'withdraw.recovered').length === 1, notices);
  check('RCV the log has who, and the customer\'s own activity has it', (await logs({ action: 'withdrawal.recovered', resourceId: tomi.userId })) === 1 && (await prisma.userAuditLog.count({ where: { userId: tomi.userId, action: 'FIAT_WITHDRAWAL_RECOVERED' } })) === 1);
  const receipt = dataOf(await api('GET', `/pay/transactions/${whole.reference}`, { token: tomi.token }));
  const shown = dataOf(await see(`/transactions/FIAT/${whole.id}`));
  check('RCV the app and the admin show what was taken back', receipt.recoveredAmount === whole.totalAmount.toFixed(2) && receipt.status === 'COMPLETED' && shown.recoveredAmount === whole.totalAmount.toFixed(2) && dataOf(await api('GET', '/pay/transactions', { token: tomi.token })).items.filter((t) => t.reference !== whole.reference).every((t) => t.recoveredAmount === '0.00'), { receipt, shown });
  const late = await tell(whole.transfer);
  const failedLate = { ...whole.transfer, status: 'FAILED' };
  flw.transfers.set(String(failedLate.id), failedLate);
  const reversed = await tell(failedLate);
  check('RCV later deliveries, paid or failed, change nothing', late.status === 200 && reversed.status === 200 && same(await rowOf(whole), done) && (await entriesOf(whole)).length === 3 && conflict(await approve(open.id, dan)));

  // --- A late flag ----------------------------------------------------------------------------------------------------------
  const second = await paidTwice(tomi, 1000);
  const secondOpen = await propose(second);
  const { findUnique } = prisma.fiatTransaction;
  let met = 0;
  let meeting;
  await withPatched(prisma.fiatTransaction, 'findUnique', async function (args) {
    const found = await findUnique.call(prisma.fiatTransaction, args);
    if (met === 0 && args.where.id === second.id && same(Object.keys(args.select ?? {}), ['status'])) { met += 1; meeting = await approve(secondOpen.id); }
    return found;
  }, () => tell(second.transfer));
  const secondAfter = await rowOf(second);
  const { flagFiatForReview } = dist('modules/reconciliation/review');
  check('RCV a delivery that read it as failed, then finds it taken back, does not bring it back to the queue; nor does the reconciler', met === 1 && meeting.status === 200 && secondAfter.status === 'COMPLETED' && !secondAfter.needsReview && (await flagFiatForReview(prisma, second.id, PAID)) === false && !(await rowOf(second)).needsReview, { met, meeting: meeting?.body, secondAfter });

  // --- Proof ------------------------------------------------------------------------------------------------------------------
  const third = await paidTwice(tomi, 1100);
  const wasThird = await balanceOf(tomi.userId);
  const lie = async (over, run) => { const true_ = { ...flw.transfers.get(String(third.transfer.id)) }; flw.transfers.set(String(third.transfer.id), { ...true_, ...over }); try { return await run(); } finally { flw.transfers.set(String(third.transfer.id), true_); } };
  const lies = { failed: { status: 'FAILED' }, pending: { status: 'PENDING' }, amount: { amount: 1099 }, currency: { currency: 'GHS' }, reference: { reference: 'SOMEBODY-ELSE' } };
  const answers = {};
  for (const [name, over] of Object.entries(lies)) answers[name] = await lie(over, () => take(third));
  // Looked up by the id, then by our reference: nothing under it is still not a payment.
  check('RCV without Flutterwave saying it paid this reference, amount and currency nothing is proposed', Object.values(answers).every((r) => [409, 503].includes(r.status)) && ['failed', 'pending', 'amount', 'currency', 'reference'].every((n) => conflict(answers[n])) && (await prisma.adminProposal.count({ where: { resourceId: third.id } })) === 0, said(Object.values(answers)));
  const getTransfer = { ...flw.transfers.get(String(third.transfer.id)) };
  flw.transfers.delete(String(third.transfer.id));
  flw.listMode = 'error';
  const silent = await take(third);
  flw.listMode = 'normal';
  flw.transfers.set(String(getTransfer.id), getTransfer);
  const thirdOpen = await propose(third);
  flw.transfers.delete(String(getTransfer.id));
  flw.listMode = 'error';
  const silentLater = await approve(thirdOpen.id);
  flw.listMode = 'normal';
  flw.transfers.set(String(getTransfer.id), getTransfer);
  check('RCV with no answer it is a 503, at the proposal and at the approval, and the proposal stays', silent.status === 503 && silentLater.status === 503 && (await proposal(thirdOpen.id)).status === 'OPEN' && (await balanceOf(tomi.userId)).equals(wasThird), said([silent, silentLater]));
  const changedMind = await lie({ status: 'FAILED' }, () => approve(thirdOpen.id));
  check('RCV if Flutterwave says otherwise by the approval, nothing is taken', conflict(changedMind) && (await proposal(thirdOpen.id)).status === 'STALE' && (await balanceOf(tomi.userId)).equals(wasThird) && (await rowOf(third)).needsReview, said(changedMind));

  // The transfer we knew failed; another try of it was paid, and the two share our reference.
  const retriedRow = await refunded(tomi, 1200);
  const first = bankSays(retriedRow, { status: 'FAILED' });
  await prisma.fiatTransaction.update({ where: { id: retriedRow.id }, data: { providerTransactionId: String(first.id) } });
  const other = bankSays(retriedRow);
  await tell(other);
  const retriedOpen = await take(retriedRow);
  check('RCV when another try was the one paid, that one is the proof', (await rowOf(retriedRow)).providerTransactionId === String(other.id) && retriedOpen.status === 201 && (await approve(dataOf(retriedOpen).id)).status === 200 && (await rowOf(retriedRow)).status === 'COMPLETED', said(retriedOpen));

  // The id we hold names nothing of ours; our reference finds the payment. Two under our reference: which one is not known.
  const strayRow = await paidTwice(tomi, 1300);
  const stranger = bankSays(strayRow, { reference: 'SOMEBODY-ELSE', status: 'FAILED' });
  await prisma.fiatTransaction.update({ where: { id: strayRow.id }, data: { providerTransactionId: String(stranger.id) } });
  const twin = bankSays(strayRow, { status: 'FAILED' });
  const unsure = await take(strayRow);
  flw.transfers.delete(String(twin.id));
  const byReference = await take(strayRow);
  check('RCV when the id we hold proves nothing our reference does, and two under it are a 503', unsure.status === 503 && byReference.status === 201 && (await approve(dataOf(byReference).id)).status === 200 && (await rowOf(strayRow)).providerTransactionId === String(strayRow.transfer.id), said([unsure, byReference]));

  // --- Part, then the rest ------------------------------------------------------------------------------------------------------
  const uche = await customer('rcv_uche', 20_000);
  const part = await paidTwice(uche, 8000);
  const partOpen = await propose(part);
  const partTotal = await ngnTotal();
  await spendDownTo(uche, '2500.50');
  const partly = await approve(partOpen.id);
  const half = await rowOf(part);
  const owed = part.totalAmount.minus('2500.50');
  const halfItem = dataOf(await see(`/reviews/FIAT/${part.id}`));
  check('RCV more than the wallet holds is never taken: all of it goes, the withdrawal stays failed and in the queue with the rest', partly.status === 200 && (await balanceOf(uche.userId)).isZero() && half.status === 'FAILED' && half.recoveredAmount.equals('2500.50') && half.needsReview && half.reviewReason === PAID && same(halfItem.actions, ['RECOVER_PAYMENT']) && same(halfItem.facts.filter((f) => ['Taken back so far', 'Still owed'].includes(f.label)).map((f) => f.ours), ['2500.5 NGN', `${owed.toFixed()} NGN`]), { partly: partly.body, half, halfItem });
  check('RCV every reader agrees with the ledger when part is taken back', (await disagreement(uche)) === null && D((await ngnTotal()).total).minus(partTotal.total).equals(D(20_000).minus('2500.50').plus('2500.50')), await disagreement(uche));
  const empty = await take(part);
  check('RCV an empty wallet: 409, and the item stays', conflict(empty) && (await rowOf(part)).needsReview && (await prisma.adminProposal.count({ where: { resourceId: part.id, status: 'OPEN' } })) === 0, said(empty));
  await tell(part.transfer);
  check('RCV another delivery after a part changes nothing', same({ ...(await rowOf(part)), updatedAt: 0 }, { ...half, updatedAt: 0 }));
  await deposit(uche.email, 7000);
  const restOpen = await propose(part);
  check('RCV the next proposal says what was taken back already', same(restOpen.changes.filter((c) => ['bankPaid', 'returned', 'takenBack', 'owed'].includes(c.field)).map((c) => c.before), ['8000.00 NGN', `${part.totalAmount.toFixed(2)} NGN`, '2500.50 NGN', `${owed.toFixed(2)} NGN`]), restOpen.changes);
  await spendDownTo(uche, 0);
  const nothing = await approve(restOpen.id);
  check('RCV emptied before the approval: 409, nothing moves, and the item stays', conflict(nothing) && (await proposal(restOpen.id)).status === 'STALE' && same({ ...(await rowOf(part)), updatedAt: 0 }, { ...half, updatedAt: 0 }), said(nothing));
  await deposit(uche.email, 30_000);
  const rest = await approve((await propose(part)).id);
  const all = await rowOf(part);
  check('RCV a later proposal takes the rest and no more', rest.status === 200 && (await balanceOf(uche.userId)).equals(D(30_000).minus(owed)) && all.status === 'COMPLETED' && all.recoveredAmount.equals(part.totalAmount) && !all.needsReview && (await entriesOf(part)).length === 4 && (await disagreement(uche)) === null, { all, wrong: await disagreement(uche) });
  await waitFor(async () => (await prisma.notification.count({ where: { userId: uche.userId, dedupeKey: { startsWith: 'withdraw.recovered' } } })) === 2);
  const twoNotices = (await prisma.notification.findMany({ where: { userId: uche.userId, dedupeKey: { startsWith: 'withdraw.recovered' } } })).map((n) => n.body);
  check('RCV each part is told, with its own amount', twoNotices.length === 2 && ['2500.50', owed.toFixed(2)].every((amount) => twoNotices.some((body) => body.includes(`${amount} NGN`))), twoNotices);

  // All but one naira: more than the principal, less than the total with our fee.
  const nearly = await paidTwice(uche, 3000);
  await spendDownTo(uche, nearly.totalAmount.minus(1));
  const nearlyDone = await approve((await propose(nearly)).id);
  check('RCV a part that reaches into our fee counts towards the limits as the principal alone', nearlyDone.status === 200 && (await rowOf(nearly)).recoveredAmount.gt(nearly.amount) && (await rowOf(nearly)).status === 'FAILED' && (await disagreement(uche)) === null, await disagreement(uche));

  // --- Beside a withdrawal of the customer ----------------------------------------------------------------------------------------
  const bola = await customer('rcv_bola', 9000);
  const held = await paidTwice(bola, 5000);
  const heldOpen = await propose(held);
  await resetLimits();
  const recoveryFirst = await withHeldWrites('AFTER INSERT ON fiat_balance_histories', `NEW.transaction_id = '${held.id}'`, 1, async () => {
    const approving = approve(heldOpen.id);
    await untilSleeping();
    return Promise.all([approving, withdraw(bola, 6000)]);
  });
  const [approved, refusedOut] = recoveryFirst.result;
  check('RCV the recovery first: the customer\'s withdrawal waits, then finds the money gone', approved.status === 200 && refusedOut.status === 400 && recoveryFirst.waiters > 0 && (await balanceOf(bola.userId)).equals(D(9000).minus(held.totalAmount)) && (await disagreement(bola)) === null, { said: said([approved, refusedOut]), wrong: await disagreement(bola) });
  await deposit(bola.email, 5000);
  const heldTwo = await paidTwice(bola, 4000);
  const heldTwoOpen = await propose(heldTwo);
  const wallet = await balanceOf(bola.userId);
  await resetLimits();
  const customerFirst = await withHeldWrites('AFTER INSERT ON fiat_balance_histories', `NEW.user_id = '${bola.userId}' AND NEW.transaction_id <> '${heldTwo.id}'`, 1, async () => {
    const leaving = withdraw(bola, 6000);
    await untilSleeping();
    return Promise.all([leaving, approve(heldTwoOpen.id)]);
  });
  const [left, takenAfter] = customerFirst.result;
  const bolaOut = await prisma.fiatTransaction.findFirst({ where: { userId: bola.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
  const bolaRow = await rowOf(heldTwo);
  check('RCV the customer first: the recovery waits, then takes what is left', left.status === 201 && takenAfter.status === 200 && customerFirst.waiters > 0 && bolaRow.status === 'FAILED' && bolaRow.needsReview && bolaRow.recoveredAmount.equals(wallet.minus(bolaOut.totalAmount)) && (await balanceOf(bola.userId)).isZero() && (await disagreement(bola)) === null, { said: said([left, takenAfter]), bolaRow, wrong: await disagreement(bola) });

  const seen = new Set();
  const bad = [];
  const wura = await customer('rcv_wura', 60_000);
  for (let round = 0; round < 10; round += 1) {
    const twice = await paidTwice(wura, 1500);
    const { id } = await propose(twice);
    await resetLimits();
    const before = await balanceOf(wura.userId);
    const wait = round * 25; // a withdrawal checks the PIN first: the later rounds let it catch up
    const [a, b, w, out] = await Promise.all([after(wait).then(() => approve(id, dee)), after(wait).then(() => approve(id, dan)), after(wait).then(() => tell(twice.transfer)), withdraw(wura, 1000)]);
    const now = await rowOf(twice);
    const mine = await prisma.fiatTransaction.findFirst({ where: { userId: wura.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    const entries = await prisma.fiatBalanceHistory.findMany({ where: { userId: wura.userId }, orderBy: { sequence: 'desc' }, take: 2 });
    seen.add(entries[0].transactionId === twice.id ? 'recovery last' : 'withdrawal last');
    if (!same([a.status, b.status].sort(), [200, 409]) || w.status !== 200 || out.status !== 201 || now.status !== 'COMPLETED' || now.needsReview || !(await balanceOf(wura.userId)).equals(before.minus(twice.totalAmount).minus(mine.totalAmount)) || (await disagreement(wura)) !== null) bad.push({ round, said: said([a, b, w, out]), now, wrong: await disagreement(wura) });
  }
  check(`RCV ten times two approvals, the bank's webhook and a withdrawal at the same moment: taken once, nothing lost (${[...seen].sort().join(', ')})`, bad.length === 0, bad);

  // --- Frozen, closed ----------------------------------------------------------------------------------------------------------------
  const ife = await customer('rcv_ife', 9000);
  const frozen = await paidTwice(ife, 2000);
  await prisma.user.update({ where: { id: ife.userId }, data: { accountStatus: 'FROZEN' } });
  const onFrozen = await approve((await propose(frozen)).id);
  await prisma.user.update({ where: { id: ife.userId }, data: { accountStatus: 'ACTIVE' } });
  const closing = await paidTwice(ife, 2100);
  const closingOpen = await propose(closing);
  const { holdOpenAccount } = dist('utils/row-locks.util');
  await prisma.user.update({ where: { id: ife.userId }, data: { deletedAt: new Date() } });
  const ifeHas = await balanceOf(ife.userId);
  const onClosed = [await approve(closingOpen.id), await take(closing)];
  check('RCV a frozen account is taken from, a closed one is not', onFrozen.status === 200 && onClosed.every(conflict) && (await balanceOf(ife.userId)).equals(ifeHas) && (await rowOf(closing)).recoveredAmount.isZero() && (await prisma.$transaction((tx) => holdOpenAccount(tx, ife.userId))) === false, said([onFrozen, ...onClosed]));
  await prisma.user.update({ where: { id: ife.userId }, data: { deletedAt: null } });

  // --- What the database holds, whatever the code does ---------------------------------------------------------------------------------
  const raw = (sql) => prisma.$executeRawUnsafe(sql).then(() => 'done', (error) => String(error.message));
  const set = (what, row) => raw(`UPDATE fiat_transactions SET ${what} WHERE id = '${row.id}'`);
  const anyDeposit = await prisma.fiatTransaction.findFirst({ where: { userId: ife.userId, type: 'DEPOSIT' } });
  const writes = [await set('recovered_amount = -1', closing), await set('recovered_amount = total_amount + 1', closing), await set('recovered_amount = total_amount', closing), await set('recovered_amount = 1', anyDeposit), await set("status = 'COMPLETED', recovered_amount = 1", closing), await set("status = 'FAILED'", whole), await set("status = 'PENDING'", bolaRow)];
  check('RCV the database refuses a sum below 0, above the total, or that its status does not mean', writes.every((m) => /recovered_amount_check/.test(m)), writes);
  const unsound = await prisma.$transaction(async (tx) => {
    await tx.fiatTransaction.update({ where: { id: closing.id }, data: { recoveredAmount: 5 } });
    return dist('modules/pay/ledger/fiat-recovery').lockRecoverable(tx, await tx.fiatTransaction.findUnique({ where: { id: closing.id } }));
  }).then(() => 'done', (error) => error.message);
  check('RCV when the ledger and the column disagree nothing is taken', /the ledger moved 0.00, 5.00 is recorded/.test(unsound), unsound);
  check('RCV no log line has a customer\'s email', !capturedLogs.some((l) => l.includes('recover') && [tomi, uche, bola, wura, ife].some((u) => l.includes(u.email))));

  await prisma.fiatTransaction.updateMany({ where: { userId: { in: [tomi, uche, bola, wura, ife].map((u) => u.userId) }, needsReview: true }, data: { needsReview: false, reviewReason: null } });
}

module.exports = { recoverPaymentChecks };
