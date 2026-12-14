'use strict';
/** D-034 batch 2, docs-admin-design.md section 6: proposals, the review queue, identity checks, wallets, the dashboard. */
const { randomUUID } = require('node:crypto');
const { adminTools } = require('./admin-tools');

const HOUR = 3_600_000;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const REASON = 'Checked with the bank by phone';

async function adminOperationsLogicChecks({ check, dist }) {
  const admin = (file) => dist(`modules/admin/${file}`);
  const { canonicalJson, PROPOSAL_KINDS, isProposalKind } = admin('proposals/proposal-kinds');
  check('JSON compares the same whatever the order of its keys, and differs when a value does', canonicalJson({ b: [1, { d: null, c: 'x' }], a: '1' }) === canonicalJson({ a: '1', b: [1, { c: 'x', d: null }] }) && canonicalJson({ a: '1' }) !== canonicalJson({ a: 1 }) && canonicalJson([1, 2]) !== canonicalJson([2, 1]));
  check('the kinds are a closed list: no inherited name is one', same(Object.keys(PROPOSAL_KINDS), ['CREDIT_DEPOSIT', 'RETURN_WITHDRAWAL', 'RECOVER_PAYMENT', 'CLOSE', 'APPROVE_KYC', 'CLOSE_CASE']) && !['toString', '__proto__', 'constructor', ''].some(isProposalKind));
  const { changesInWords, codesInWords, inWords, lagosTime } = admin('shared/words');
  check('stored sentences are in words: codes, fields and dates', changesInWords([{ field: 'priority', before: 'NORMAL', after: 'URGENT' }, { field: 'status', before: 'OPEN', after: 'IN_REVIEW' }, { field: 'dueAt', before: null, after: '2026-12-31T23:30:00.000Z' }]) === 'priority from Normal to Urgent, status from Open to In review, due date from none to 1 Jan 2027 at 00:30 Lagos time' && lagosTime(new Date('2026-12-31T12:00:00Z')) === '31 Dec 2026 at 13:00 Lagos time' && inWords('RESOLVED_WITH_CUSTOMER') === 'Resolved with customer' && codesInWords('It cannot be approved: name_mismatch, UNKNOWN_CUSTOMER. WDR-AB12 NGN stays') === 'It cannot be approved: name mismatch, unknown customer. WDR-AB12 NGN stays');
  const rules = admin('reviews/review-rules');
  const fiat = (over) => ({ needsReview: true, reviewReason: 'no-record-refund-disabled', type: 'WITHDRAW', status: 'PROCESSING', method: 'BANK_TRANSFER', provider: 'flutterWave', ...over });
  check('a bank item goes back to the reconciler only in a state it scans', rules.fiatMayBeLookedAtAgain(fiat()) && ![{ needsReview: false }, { status: 'COMPLETED' }, { status: 'FAILED' }, { type: 'DEPOSIT' }, { reviewReason: 'paid-after-refund' }, { reviewReason: 'chain-mismatch' }, { reviewReason: 'toString' }, { reviewReason: null }].some((over) => rules.fiatMayBeLookedAtAgain(fiat(over))));
  check('an open withdrawal can be returned and never closed; an ended one the other way round', ['PENDING', 'PROCESSING'].every((status) => rules.fiatMayBeReturned(fiat({ status })) && !rules.fiatMayBeClosed(fiat({ status }))) && ['COMPLETED', 'FAILED', 'CANCELLED'].every((status) => !rules.fiatMayBeReturned(fiat({ status })) && rules.fiatMayBeClosed(fiat({ status }))) && !rules.fiatMayBeReturned(fiat({ method: 'MOBILE_MONEY' })));
  const twice = (over) => fiat({ status: 'FAILED', reviewReason: 'paid-after-refund', ...over });
  check('only a bank withdrawal we refunded and the bank then paid can be taken back, and that one is never closed', rules.fiatMayBeRecovered(twice()) && !rules.fiatMayBeClosed(twice()) && ![{ needsReview: false }, { reviewReason: 'no-record-refund-disabled' }, { status: 'COMPLETED' }, { status: 'PROCESSING' }, { status: 'CANCELLED' }, { type: 'SEND' }, { method: 'MOBILE_MONEY' }, { provider: 'other' }].some((over) => rules.fiatMayBeRecovered(twice(over))) && rules.fiatMayBeClosed(twice({ method: 'MOBILE_MONEY' })));
  const missing = (over) => ({ status: 'NEEDS_REVIEW', providerTransactionId: 'abc', ...over });
  check('a missing deposit is looked at again only while it needs review, has an id, and the check is on', rules.missingDepositMayBeLookedAtAgain(missing(), true) && !rules.missingDepositMayBeLookedAtAgain(missing(), false) && !rules.missingDepositMayBeLookedAtAgain(missing({ providerTransactionId: 'unreadable:ff' }), true) && ['OPEN', 'CREDITED', 'FAILED', 'PARKED', 'NOT_OURS'].every((status) => !rules.missingDepositMayBeLookedAtAgain(missing({ status }), true)));
  const { unapprovableReasons } = dist('services/dojah/held-verifications.service');
  check('staff may settle a doubtful name or score, never an ID in use, a failed step or a reason we do not know', unapprovableReasons(['name_mismatch', 'liveness_missing', 'selfie_match_unreadable']).length === 0 && ['identity_in_use', 'liveness_failed', 'selfie_match_rejected', 'record_name_missing', 'toString', 'new_reason'].every((r) => unapprovableReasons(['name_mismatch', r]).length === 1));

  const { setUpApiGuide } = dist('api-guide');
  const kept = { NODE_ENV: process.env.NODE_ENV, APP_ENV: process.env.APP_ENV };
  const put = (env) => { for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  const closed = [{ NODE_ENV: 'production', APP_ENV: undefined }, { NODE_ENV: 'development', APP_ENV: 'production' }].map((env) => { put(env); return setUpApiGuide({}); });
  put(kept);
  check('B310: the API guide is not set up on a production server', same(closed, [false, false]), closed);
}

async function adminOperationsChecks(h) {
  const { api, check, prisma, dist, Prisma, signUpAndIn, resetLimits, withPatched, addPayoutAccount, deposit, flw, oxs, stubCharge, deliverCharge, balanceOf, barrier, reconciler, kycRecord, kycWebhook, kycProfile, setDojahEntity, waitFor, notifyEvents, capturedLogs, PIN } = h;
  const { admin, get, call, is, said, lastLog, logs, makeAdmin, tokenOf, superRole } = await adminTools(h);
  const { PERMISSION_KEYS } = admin('access/permissions');
  const staff = async (...permissions) => { const who = await makeAdmin(permissions); return { ...who, token: await tokenOf(who) }; };
  const [pat, dee, dan] = [await staff(...PERMISSION_KEYS), await staff(...PERMISSION_KEYS), await staff(...PERMISSION_KEYS)]; // proposer, two deciders
  const see = (path, who = pat) => call('GET', path, { token: who.token });
  const act = (path, body, who = pat) => call('POST', path, { token: who.token, body });
  const dataOf = (r) => r.body.data;
  const proposal = (id) => prisma.adminProposal.findUnique({ where: { id } });
  const approve = (id, who = dee, body = {}) => act(`/proposals/${id}/approve`, body, who);
  const conflict = (r) => is(r, 409, 'CONFLICT');

  // --- Deposits nobody was found for ------------------------------------------------------------------------------------
  const ola = await signUpAndIn('ops_ola', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const parkCharge = async (amount) => {
    const id = stubCharge(`stranger${amount}@nowhere.test`, amount);
    await deliverCharge(id);
    const row = await prisma.unmatchedDeposit.findFirst({ where: { providerTransactionId: String(id) } });
    if (row?.reason !== 'UNKNOWN_CUSTOMER') throw new Error('the charge was not parked');
    return { ...row, charge: id };
  };
  const credit = (row, who = pat, customerId = ola.userId) => act(`/reviews/UNMATCHED_DEPOSIT/${row.id}/proposals`, { action: 'CREDIT_DEPOSIT', customerId: customerId?.toUpperCase(), reason: REASON }, who);
  const parked = await parkCharge(4100);
  const item = await see(`/reviews/UNMATCHED_DEPOSIT/${parked.id}`);
  check('a parked deposit is in the queue with what Flutterwave said, a masked email and one action', item.status === 200 && same(dataOf(item).actions, ['CREDIT_DEPOSIT']) && dataOf(item).reason === 'UNKNOWN_CUSTOMER' && dataOf(item).amount === '4100' && dataOf(item).customer === null && !JSON.stringify(item.body).includes('stranger4100@'), item.body);
  const ownerless = await act(`/reviews/UNMATCHED_DEPOSIT/${parked.id}/proposals`, { action: 'CREDIT_DEPOSIT', reason: REASON });
  const wrongTool = [await act(`/reviews/UNMATCHED_DEPOSIT/${parked.id}/proposals`, { action: 'CLOSE', refundReference: 'RFD-1', reason: REASON }), await act(`/reviews/UNMATCHED_DEPOSIT/${parked.id}/look-again`, { reason: REASON })];
  check('it cannot be credited to nobody, closed, or sent back', ownerless.status === 422 && wrongTool.every(conflict) && (await prisma.adminProposal.count()) === 0, said([ownerless, ...wrongTool]));

  flw.verifyDown = true;
  const whileDown = await credit(parked);
  flw.verifyDown = false;
  check('with Flutterwave down nothing is proposed', whileDown.status === 503 && (await prisma.adminProposal.count()) === 0, said(whileDown));
  const proposed = await credit(parked);
  const open = dataOf(proposed);
  check('a proposal says what will happen, and whoever made it cannot decide it', proposed.status === 201 && open.status === 'OPEN' && open.canDecide === false && open.proposedBy.id === pat.id && /4100\.00 NGN/.test(open.summary) && open.decidedBy === null && Date.parse(open.expiresAt) - Date.parse(open.proposedAt) === 72 * HOUR && (await balanceOf(ola.userId)).isZero(), proposed.body);
  check('the same thing is not proposed twice', conflict(await credit(parked, dee)) && dataOf(await see(`/reviews/UNMATCHED_DEPOSIT/${parked.id}`)).openProposalId === open.id);
  const [theirs, mine] = [await see('/proposals?status=OPEN&mine=false', dee), await see('/proposals?mine=true', pat)];
  check('another admin sees it, and may decide', dataOf(theirs).some((p) => p.id === open.id && p.canDecide) && dataOf(mine).some((p) => p.id === open.id && !p.canDecide));

  // --- Two people -------------------------------------------------------------------------------------------------------
  const own = [await approve(open.id, pat), await act(`/proposals/${open.id}/refuse`, { note: 'changed my mind' }, pat)];
  check('whoever proposed it can neither approve nor refuse it, and that is logged', own.every((r) => is(r, 403, 'FORBIDDEN')) && (await logs({ action: 'proposal.approve', adminId: pat.id })) === 1 && (await proposal(open.id)).status === 'OPEN', said(own));
  const { AdminProposals } = admin('proposals/admin-proposals.service');
  const service = get(AdminProposals);
  const unguarded = await withPatched(service, 'assertMayDecide', async () => undefined, () => approve(open.id, pat));
  check('with the first check taken out, the transaction still refuses the same person', is(unguarded, 403, 'FORBIDDEN') && (await balanceOf(ola.userId)).isZero(), said(unguarded));
  const raw = (sql) => prisma.$executeRawUnsafe(sql).then(() => 'done', (error) => String(error.message));
  const byHand = await raw(`UPDATE admin_proposals SET status = 'APPROVED', decided_by_id = proposed_by_id, decided_at = now() WHERE id = '${open.id}'`);
  check('and so does the database', /two_people/.test(byHand), byHand);
  const helper = await staff('reviews:view', 'reviews:manage');
  const kycOnly = await staff('kyc:view', 'kyc:manage');
  const outsiders = [await approve(open.id, helper), await approve(open.id, kycOnly), await see(`/proposals/${open.id}`, kycOnly), await act(`/proposals/${open.id}/withdraw`, undefined, helper)];
  check('a proposal is decided with the permission of its own kind, is not there for who may not see it, and is withdrawn only by its maker', same(outsiders.map((r) => r.status), [403, 404, 404, 403]), said(outsiders));

  // --- All or nothing ---------------------------------------------------------------------------------------------------
  const { AdminAudit } = admin('audit/admin-audit.service');
  const audit = get(AdminAudit); // the instance: an earlier section's withPatched leaves its own copy there
  const { record } = audit;
  let faults = 0;
  const untouched = async () => (await proposal(open.id)).status === 'OPEN' && (await balanceOf(ola.userId)).isZero() && (await prisma.unmatchedDeposit.findUnique({ where: { id: parked.id } })).status === 'NEEDS_REVIEW' && (await prisma.fiatTransaction.count({ where: { userId: ola.userId } })) === 0;
  const broken = await withPatched(audit, 'record', function (tx, context, entry) { if (entry.action === 'proposal.approved') { faults += 1; throw new Error('the last write failed'); } return record.call(this, tx, context, entry); }, () => approve(open.id));
  check('when the last write of an approval fails, the credit is undone with it', faults === 1 && broken.status === 500 && (await untouched()), said(broken));
  flw.verifyDown = true;
  const unanswered = await approve(open.id);
  flw.verifyDown = false;
  check('with Flutterwave down an approval changes nothing, and can be tried again', unanswered.status === 503 && (await untouched()), said(unanswered));
  flw.charges.get(String(parked.charge)).status = 'pending';
  const pendingAnswer = await approve(open.id);
  flw.charges.get(String(parked.charge)).status = 'successful';
  check('nor does an answer that is not final', pendingAnswer.status === 503 && (await untouched()), said(pendingAnswer));

  // --- A race -----------------------------------------------------------------------------------------------------------
  const { CreditDeposit } = admin('reviews/review-proposals');
  const credits = get(CreditDeposit);
  const together = barrier(2);
  const race = await withPatched(credits, 'prepare', async (input) => { const action = await CreditDeposit.prototype.prepare.call(credits, input); await together.wait(); return action; }, () => Promise.all([approve(open.id, dee), approve(open.id, dan)]));
  const creditsOf = (user) => prisma.fiatTransaction.count({ where: { userId: user.userId, type: 'DEPOSIT', status: 'COMPLETED' } });
  const after = await proposal(open.id);
  check('two approvals at the same moment credit the customer once', same(race.map((r) => r.status).sort(), [200, 409]) && (await balanceOf(ola.userId)).equals(4100) && (await creditsOf(ola)) === 1 && after.status === 'APPROVED' && [dee.id, dan.id].includes(after.decidedById), said(race));
  const resolved = await prisma.unmatchedDeposit.findUnique({ where: { id: parked.id } });
  check('the deposit is resolved by whoever approved, and the log has both entries', resolved.status === 'RESOLVED' && resolved.resolvedBy === `admin:${after.decidedById}` && (await logs({ action: 'deposit.credited', resourceId: ola.userId })) === 1 && (await logs({ action: 'proposal.approved', resourceId: open.id })) === 1);
  await deliverCharge(parked.charge);
  const replays = [await approve(open.id, dee), await approve(open.id, dan), await credit(parked)];
  check('a later webhook, approval or proposal for it moves nothing', same(replays.map((r) => r.status), [409, 409, 404]) && (await balanceOf(ola.userId)).equals(4100), said(replays));
  const rewrites = [await raw(`UPDATE admin_proposals SET status = 'OPEN', decided_by_id = NULL, decided_at = NULL WHERE id = '${open.id}'`), await raw(`DELETE FROM admin_proposals WHERE id = '${open.id}'`)];
  check('the database does not let a decided proposal be opened or removed', rewrites.every((m) => m !== 'done') && (await proposal(open.id)).status === 'APPROVED', rewrites);
  check('the customer is told, once', Boolean(await waitFor(async () => notifyEvents.some((n) => n.kind === 'deposit.credited' && n.userId === ola.userId))) && notifyEvents.filter((n) => n.kind === 'deposit.credited' && n.userId === ola.userId).length === 1);

  // --- What ends a proposal -----------------------------------------------------------------------------------------------
  const parkedTwo = await parkCharge(4200);
  const second = dataOf(await credit(parkedTwo));
  const noNote = await act(`/proposals/${second.id}/refuse`, {}, dee);
  const refused = await act(`/proposals/${second.id}/refuse`, { note: 'Not this customer. Call 08031234567' }, dee);
  check('a refusal needs a note, keeps it without the phone number in it, and moves nothing', noNote.status === 422 && refused.status === 200 && dataOf(refused).status === 'REFUSED' && !dataOf(refused).decisionNote.includes('08031234567') && (await balanceOf(ola.userId)).equals(4100), refused.body);
  const third = dataOf(await credit(parkedTwo));
  const withdrawn = await act(`/proposals/${third.id}/withdraw`);
  check('its maker can withdraw it, and it can be proposed again', withdrawn.status === 200 && dataOf(withdrawn).status === 'WITHDRAWN' && conflict(await approve(third.id)), said(withdrawn));

  const temp = await staff('reviews:view', 'reviews:manage');
  const fromTemp = dataOf(await credit(parkedTwo, temp));
  await prisma.adminUser.update({ where: { id: temp.id }, data: { status: 'DISABLED' } });
  const orphan = await approve(fromTemp.id);
  check('a proposal dies with its maker\'s access: disabled', conflict(orphan) && (await proposal(fromTemp.id)).status === 'STALE' && (await balanceOf(ola.userId)).equals(4100), said(orphan));
  const demoted = await staff('reviews:view', 'reviews:manage');
  const fromDemoted = dataOf(await credit(parkedTwo, demoted));
  await prisma.adminRole.update({ where: { id: demoted.roleId }, data: { permissions: ['reviews:view'] } });
  check('or without the permission any more', conflict(await approve(fromDemoted.id)) && (await proposal(fromDemoted.id)).status === 'STALE');
  const promoted = await staff('reviews:view', 'reviews:manage');
  const fromPromoted = dataOf(await credit(parkedTwo, promoted));
  await prisma.adminUser.update({ where: { id: promoted.id }, data: { roleId: superRole.id } });
  check('or moved to another role', conflict(await approve(fromPromoted.id)) && (await proposal(fromPromoted.id)).status === 'STALE');
  const fading = await makeAdmin(PERMISSION_KEYS);
  const fadingToken = await tokenOf(fading);
  const forFading = dataOf(await credit(parkedTwo));
  const demotedMidway = await withPatched(credits, 'prepare', async (input) => { const action = await CreditDeposit.prototype.prepare.call(credits, input); await prisma.adminRole.update({ where: { id: fading.roleId }, data: { permissions: ['approvals:view'] } }); return action; }, () => call('POST', `/proposals/${forFading.id}/approve`, { token: fadingToken, body: {} }));
  check('an approver demoted while Flutterwave was asked approves nothing', [401, 403].includes(demotedMidway.status) && (await proposal(forFading.id)).status === 'OPEN' && (await balanceOf(ola.userId)).equals(4100), said(demotedMidway));
  flw.charges.get(String(parkedTwo.charge)).amount = 9999;
  flw.charges.get(String(parkedTwo.charge)).amount_settled = 9999;
  const changed = await approve(forFading.id);
  check('what Flutterwave now says differently is not credited', conflict(changed) && (await proposal(forFading.id)).status === 'STALE' && (await balanceOf(ola.userId)).equals(4100), said(changed));
  flw.charges.get(String(parkedTwo.charge)).amount = 4200;
  flw.charges.get(String(parkedTwo.charge)).amount_settled = 4200;
  const old = { ...(await proposal(forFading.id)), id: undefined };
  const late = await prisma.adminProposal.create({ data: { ...old, status: 'OPEN', decidedAt: null, proposedAt: new Date(Date.now() - 73 * HOUR), expiresAt: new Date(Date.now() - HOUR) } });
  const lateShown = dataOf(await see(`/proposals/${late.id}`, dee));
  const tooLate = await approve(late.id);
  check('a proposal older than 72 hours has ended', lateShown.status === 'EXPIRED' && lateShown.canDecide === false && conflict(tooLate) && (await proposal(late.id)).status === 'EXPIRED' && (await balanceOf(ola.userId)).equals(4100), said(tooLate));

  // --- Withdrawals --------------------------------------------------------------------------------------------------------
  const wale = await signUpAndIn('ops_wale', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  await deposit(wale.email, 100_000);
  const account = await addPayoutAccount(wale.userId);
  const stuck = async (amount, reviewReason = 'no-record-refund-disabled') => {
    await resetLimits();
    flw.payoutMode = 'timeout';
    const sent = await api('POST', '/pay/withdraw', { token: wale.token, body: { amount: String(amount), payoutAccountId: account.id, pin: PIN } });
    flw.payoutMode = 'accept';
    if (sent.status !== 201) throw new Error(`no withdrawal: ${JSON.stringify(sent.body)}`);
    const { id } = await prisma.fiatTransaction.findFirst({ where: { userId: wale.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
    return prisma.fiatTransaction.update({ where: { id }, data: { needsReview: true, reviewReason } });
  };
  const rowOf = ({ id }) => prisma.fiatTransaction.findUnique({ where: { id } });
  const age = ({ id }, ms) => prisma.fiatTransaction.update({ where: { id }, data: { createdAt: new Date(Date.now() - ms) } });
  let nextTransfer = 95_000;
  const transfer = (row, status, amount = Number(row.amount)) => { nextTransfer += 1; flw.transfers.set(String(nextTransfer), { id: nextTransfer, reference: row.reference, amount, currency: 'NGN', status, complete_message: status, requires_approval: 0, is_approved: 1 }); return String(nextTransfer); };
  const giveBack = (row, who = pat) => act(`/reviews/FIAT/${row.id.toUpperCase()}/proposals`, { action: 'RETURN_WITHDRAWAL', reason: REASON }, who);

  const failed = await stuck(3000);
  const detail = dataOf(await see(`/reviews/FIAT/${failed.id}`));
  check('a stuck withdrawal can be looked at again or returned, not closed', same(detail.actions, ['LOOK_AGAIN', 'RETURN_WITHDRAWAL']) && detail.transaction.id === failed.id && conflict(await act(`/reviews/FIAT/${failed.id}/proposals`, { action: 'CLOSE', reason: REASON })), detail);
  const tooYoung = await giveBack(failed);
  flw.listMode = 'error';
  const listDown = await giveBack(failed);
  flw.listMode = 'normal';
  check('with no record it is too soon to return it; with no answer nothing is known', conflict(tooYoung) && listDown.status === 503 && (await prisma.adminProposal.count({ where: { kind: 'RETURN_WITHDRAWAL' } })) === 0, said([tooYoung, listDown]));
  const failedTransfer = transfer(failed, 'PENDING');
  const working = await giveBack(failed);
  flw.transfers.get(failedTransfer).status = 'SUCCESSFUL';
  const paidAlready = await giveBack(failed);
  flw.transfers.get(failedTransfer).status = 'FAILED';
  const before = await balanceOf(wale.userId);
  const returning = dataOf(await giveBack(failed));
  check('nor is one that Flutterwave is working on, or paid', conflict(working) && conflict(paidAlready) && returning?.status === 'OPEN', said([working, paidAlready]));
  flw.transfers.get(failedTransfer).status = 'SUCCESSFUL';
  const turned = await approve(returning.id);
  check('if Flutterwave paid it after it was proposed, nothing is returned', conflict(turned) && (await proposal(returning.id)).status === 'STALE' && (await balanceOf(wale.userId)).equals(before) && (await rowOf(failed)).status === 'PROCESSING', said(turned));
  flw.transfers.get(failedTransfer).status = 'FAILED';
  const again = dataOf(await giveBack(failed));
  const returned = await approve(again.id, dee, { note: 'ok' });
  const failedAfter = await rowOf(failed);
  const entries = (row) => prisma.fiatBalanceHistory.count({ where: { transactionId: row.id } });
  check('a failed withdrawal is returned once, in full, and leaves the queue', returned.status === 200 && dataOf(returned).status === 'APPROVED' && failedAfter.status === 'FAILED' && !failedAfter.needsReview && (await entries(failed)) === 2 && (await balanceOf(wale.userId)).equals(before.plus(failed.totalAmount)) && conflict(await approve(again.id, dan)) && (await balanceOf(wale.userId)).equals(before.plus(failed.totalAmount)), { returned: returned.body, failedAfter });

  const lost = await age(await stuck(3100), 30 * HOUR);
  const lostProposal = await giveBack(lost);
  const beforeLost = await balanceOf(wale.userId);
  // The reconciler finds it paid meanwhile, as if it had been handed back by somebody else.
  const found = transfer(lost, 'SUCCESSFUL');
  await prisma.fiatTransaction.update({ where: { id: lost.id }, data: { needsReview: false, reviewReason: null, nextReconcileAt: new Date(Date.now() - 1000) } });
  await reconciler.runOnce();
  flw.transfers.get(found).status = 'FAILED';
  const settled = await approve(dataOf(lostProposal).id);
  check('a withdrawal with no record for a day can be proposed; settled by the reconciler meanwhile, it is not returned', lostProposal.status === 201 && (await rowOf(lost)).status === 'COMPLETED' && conflict(settled) && (await proposal(dataOf(lostProposal).id)).status === 'STALE' && (await balanceOf(wale.userId)).equals(beforeLost), said([lostProposal, settled]));
  const gone = await age(await stuck(3200), 30 * HOUR);
  const beforeGone = await balanceOf(wale.userId);
  const goneProposal = dataOf(await giveBack(gone));
  check('a withdrawal Flutterwave provably never received is returned', (await approve(goneProposal.id)).status === 200 && (await rowOf(gone)).status === 'FAILED' && (await balanceOf(wale.userId)).equals(beforeGone.plus(gone.totalAmount)));

  // --- Looking again --------------------------------------------------------------------------------------------------------
  const odd = await stuck(3300);
  const oddProposal = dataOf(await age(odd, 30 * HOUR).then(() => giveBack(odd)));
  transfer(odd, 'SUCCESSFUL');
  const looked = await act(`/reviews/FIAT/${odd.id}/look-again`, { reason: REASON });
  const handed = await rowOf(odd);
  await reconciler.runOnce();
  check('looking again hands it to the reconciler, which completes it; the open proposal on it ends', looked.status === 200 && !handed.needsReview && handed.reconcileAttempts === 0 && (await rowOf(odd)).status === 'COMPLETED' && (await proposal(oddProposal.id)).status === 'STALE' && (await logs({ action: 'review.looked_again', resourceId: odd.id })) === 1, { looked: looked.body, handed });
  await prisma.fiatTransaction.update({ where: { id: failed.id }, data: { needsReview: true, reviewReason: 'amount-or-currency-mismatch' } });
  const ended = dataOf(await see(`/reviews/FIAT/${failed.id}`));
  const hidden = await act(`/reviews/FIAT/${failed.id}/look-again`, { reason: REASON });
  const closing = dataOf(await act(`/reviews/FIAT/${failed.id}/proposals`, { action: 'CLOSE', reason: REASON }));
  const balanceBeforeClose = await balanceOf(wale.userId);
  const closed = await approve(closing.id);
  check('an ended one is not handed back to something that would not look: it is closed, and no money moves', same(ended.actions, ['CLOSE']) && conflict(hidden) && closed.status === 200 && !(await rowOf(failed)).needsReview && (await rowOf(failed)).status === 'FAILED' && (await balanceOf(wale.userId)).equals(balanceBeforeClose), { ended, hidden: hidden.body, closed: closed.body });
  const charge = await prisma.pendingCharge.create({ data: { provider: 'flutterWave', providerTransactionId: '987654321', status: 'NEEDS_REVIEW', lastProviderStatus: 'pending', reviewReason: 'still-open-after-max-attempts', closedAt: new Date() } });
  const wallet = await prisma.cryptoWallet.create({ data: { refId: ola.userId, walletId: 'ops-wallet', chain: 'tron', protocol: 'TRC20', address: 'TOpsWallet', userId: ola.userId } });
  const coins = await prisma.cryptoTransaction.create({ data: { reference: 'OPS-CRYPTO-1', tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: 'USDT', blockchain: 'tron', protocol: 'TRC20', amount: '1.5', type: 'WITHDRAW', status: 'pending', needsReview: true, reviewReason: 'still-open-after-max-attempts', userId: ola.userId, cryptoWalletId: wallet.id } });
  const coinItem = dataOf(await see(`/reviews/CRYPTO/${coins.id}`));
  const onCoins = [await act(`/reviews/CRYPTO/${coins.id}/look-again`, { reason: REASON }), ...(await Promise.all(['CREDIT_DEPOSIT', 'RETURN_WITHDRAWAL', 'CLOSE'].map((action) => act(`/reviews/CRYPTO/${coins.id}/proposals`, { action, reason: REASON }))))];
  check('no tool acts on crypto', same(coinItem.actions, []) && onCoins.every(conflict) && (await prisma.cryptoTransaction.findUnique({ where: { id: coins.id } })).needsReview, said(onCoins));

  // --- Crypto deposits whose webhook never came ---------------------------------------------------------------------------
  const { WalletDepositCheckService } = dist('modules/reconciliation/wallet-deposit-check.service');
  const { WalletProviders } = dist('modules/crypto/wallets/wallet-providers.service');
  const depositCheck = get(WalletDepositCheckService);
  const company = get(WalletProviders).find('OPENXSWITCH');
  const missingWallet = `ops-missing-${randomUUID()}`;
  await prisma.cryptoWallet.create({ data: { refId: 'ops-missing', walletId: missingWallet, chain: 'tron', protocol: 'TRC20', address: `T${randomUUID().replace(/-/g, '')}`, userId: wale.userId } });
  oxs.balances.push({ walletId: missingWallet, token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: '900', raw: '1' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  /** A deposit the check gave up on; `known`: the company now answers for it by id. */
  const missingRow = async ({ known = false, ...over } = {}) => {
    const id = `ops-dep-${randomUUID()}`;
    const iso = new Date(Date.now() - 50 * HOUR).toISOString();
    if (known) oxs.ledger.push({ id, refId: 'ops-missing', idempotencyKey: null, walletId: missingWallet, txType: 'incoming', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '5', raw: '5000000' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID()}`, confirmation: '1', createdAt: iso, confirmedAt: iso });
    return prisma.missingWalletDeposit.create({ data: { provider: 'OPENXSWITCH', accountRef: 'ops', providerTransactionId: id, status: 'NEEDS_REVIEW', listedAt: new Date(iso), lastResult: 'HTTP 500 for ada.lovelace@mail.test', attempts: 12, nextLookAt: new Date(Date.now() + 5 * HOUR), ...over } });
  };
  const missingNow = ({ id }) => prisma.missingWalletDeposit.findUnique({ where: { id } });
  const creditedTimes = (row) => prisma.cryptoTransaction.count({ where: { providerTransactionId: row.providerTransactionId, status: 'success', userId: wale.userId } });
  const askAgain = ({ id }, who = pat) => act(`/reviews/MISSING_DEPOSIT/${id}/look-again`, { reason: REASON }, who);
  const emptyList = async () => ({ transactions: [], unreadable: [], next: null });
  const checkDeposits = () => withPatched(company, 'listIncoming', emptyList, () => depositCheck.checkCompany(company, new Date()));
  const factOf = (d, label) => d.facts.find((f) => f.label === label);

  const lostDeposit = await missingRow({ known: true });
  const nameless = await missingRow({ providerTransactionId: `unreadable:${'ab12'.repeat(8)}`, nextLookAt: null, listedAt: null, attempts: 0, lastResult: 'listed-unreadable-without-an-id' });
  const [lostShown, namelessShown] = [dataOf(await see(`/reviews/MISSING_DEPOSIT/${lostDeposit.id}`)), dataOf(await see(`/reviews/MISSING_DEPOSIT/${nameless.id}`))];
  check('a crypto deposit nobody could settle is in the queue with the company\'s id and no amount, coin or customer; what the company said is masked, and our code is the reason',
    lostShown.source === 'MISSING_DEPOSIT' && lostShown.reason === 'deposit-not-settled' && same([lostShown.amount, lostShown.currency, lostShown.customer, lostShown.transaction], [null, null, null, null]) && lostShown.provider === 'OpenXSwitch' && lostShown.reference === lostDeposit.providerTransactionId && same(lostShown.actions, ['LOOK_AGAIN'])
    && factOf(lostShown, 'Last look found').theirs.startsWith('HTTP 500') && !JSON.stringify(lostShown).includes('ada.lovelace@') && factOf(lostShown, 'Automatic checks so far').ours === '12' && factOf(lostShown, 'Next look').ours === lostDeposit.nextLookAt.toISOString() && factOf(lostShown, 'Listed').theirs === lostDeposit.listedAt.toISOString(), lostShown);
  check('one listed without an id says so in words, and can only be closed', namelessShown.reference === 'No id' && !JSON.stringify(namelessShown).includes('ab12ab12') && same(namelessShown.actions, ['CLOSE']) && factOf(namelessShown, 'Next look').ours === null && conflict(await askAgain(nameless)) && same(await missingNow(nameless), nameless), namelessShown);
  const byHandToo = await Promise.all(['CREDIT_DEPOSIT', 'RETURN_WITHDRAWAL', 'CLOSE'].map((action) => act(`/reviews/MISSING_DEPOSIT/${lostDeposit.id}/proposals`, { action, reason: REASON })));
  const viewer = await staff('reviews:view');
  check('it cannot be credited or closed by hand, and only reviews:manage may ask for a look', byHandToo.every(conflict) && is(await askAgain(lostDeposit, viewer), 403, 'FORBIDDEN') && same(dataOf(await see(`/reviews/MISSING_DEPOSIT/${lostDeposit.id}`, viewer)).actions, []), said(byHandToo));
  const keptOn = process.env.WALLET_DEPOSIT_CHECK_ENABLED;
  process.env.WALLET_DEPOSIT_CHECK_ENABLED = 'false';
  const whileOff = [dataOf(await see(`/reviews/MISSING_DEPOSIT/${lostDeposit.id}`)), await askAgain(lostDeposit)];
  if (keptOn === undefined) delete process.env.WALLET_DEPOSIT_CHECK_ENABLED; else process.env.WALLET_DEPOSIT_CHECK_ENABLED = keptOn;
  check('while the check is switched off it stays with people: nothing would look', same(whileOff[0].actions, []) && conflict(whileOff[1]) && (await missingNow(lostDeposit)).status === 'NEEDS_REVIEW', whileOff);

  const asked0 = await askAgain(lostDeposit);
  const dueNow = await missingNow(lostDeposit);
  check('looking again makes it due now and open, its attempts back at 0, and is logged', asked0.status === 200 && dueNow.status === 'OPEN' && dueNow.attempts === 0 && dueNow.nextLookAt <= new Date() && dueNow.closedAt === null && (await logs({ action: 'review.looked_again', resourceId: lostDeposit.id })) === 1 && (await see(`/reviews/MISSING_DEPOSIT/${lostDeposit.id}`)).status === 404 && conflict(await askAgain(lostDeposit)), { asked0: asked0.body, dueNow });
  await checkDeposits();
  check('the check then credits it once, through the webhook\'s path', (await missingNow(lostDeposit)).status === 'CREDITED' && (await creditedTimes(lostDeposit)) === 1, await missingNow(lostDeposit));

  // The check closes the row while the press waits for its lock.
  const closing1 = await missingRow();
  let letGo;
  const held1 = new Promise((resolve) => { letGo = resolve; });
  let holding;
  const isHolding = new Promise((resolve) => { holding = resolve; });
  const closer = prisma.$transaction(async (tx) => {
    await tx.missingWalletDeposit.updateMany({ where: { id: closing1.id, closedAt: null }, data: { status: 'CREDITED', lastResult: 'already-credited', attempts: { increment: 1 }, nextLookAt: null, closedAt: new Date() } });
    holding();
    await held1;
  }, { timeout: 20_000 });
  await isHolding;
  const pressed = askAgain(closing1);
  const blocked = await waitFor(async () => (await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%missing_wallet_deposits%FOR UPDATE%' AND datname = current_database()`)[0].n > 0);
  letGo();
  await closer;
  const tooLateToAsk = await pressed;
  check('a look-again that waited for the check to close the row does not open it', Boolean(blocked) && conflict(tooLateToAsk) && (await missingNow(closing1)).status === 'CREDITED' && (await missingNow(closing1)).closedAt !== null && (await logs({ action: 'review.looked_again', resourceId: closing1.id })) === 0, said(tooLateToAsk));

  // The press lands while the check is asking the company.
  const during = async (known) => {
    const row = await missingRow({ known, nextLookAt: new Date(Date.now() - 1000) });
    const { look } = depositCheck;
    let answer = null;
    await withPatched(depositCheck, 'look', async (provider, current) => { try { return await look.call(depositCheck, provider, current); } finally { if (current.id === row.id) answer = await askAgain(row); } }, checkDeposits);
    return { row, answer, now: await missingNow(row) };
  };
  const [unanswered2, answered2] = [await during(false), await during(true)];
  check('one that lands while the check is asking keeps its look when the answer was no use', unanswered2.answer?.status === 200 && unanswered2.now.status === 'OPEN' && unanswered2.now.attempts === 0 && unanswered2.now.nextLookAt <= new Date(), unanswered2.now);
  check('and the row still closes when the deposit was settled', answered2.answer?.status === 200 && answered2.now.status === 'CREDITED' && answered2.now.closedAt !== null && (await creditedTimes(answered2.row)) === 1, answered2.now);

  const meetings = [];
  for (let round = 0; round < 12; round += 1) {
    const row = await missingRow({ known: true, nextLookAt: new Date(Date.now() - 1000) });
    const [, pressedNow] = await Promise.all([checkDeposits(), new Promise((resolve) => setTimeout(resolve, round * 4)).then(() => askAgain(row))]);
    await checkDeposits(); // whatever the order was, one more look ends it
    meetings.push({ answer: pressedNow.status, status: (await missingNow(row)).status, credited: await creditedTimes(row) });
  }
  check('a press and the check at the same moment, twelve times: each deposit ends credited once, its row closed', meetings.every((m) => [200, 409].includes(m.answer) && m.status === 'CREDITED' && m.credited === 1), meetings);
  await prisma.missingWalletDeposit.delete({ where: { id: unanswered2.row.id } });
  const waitingDeposit = await missingRow(); // for the list, with the nameless one

  // --- The queue ------------------------------------------------------------------------------------------------------------
  const readAll = async (path, limit) => {
    const rows = [];
    for (let cursor = ''; cursor !== null;) { const { body } = await see(`${path}limit=${limit}${cursor && `&cursor=${cursor}`}`); rows.push(...body.data); cursor = body.nextCursor; }
    return rows;
  };
  const whole = await readAll('/reviews?', 100);
  const pages = await readAll('/reviews?', 1);
  const summary = dataOf(await see('/reviews/summary'));
  check('the queue is oldest first over all sources, and read one by one it is the same', whole.length >= 3 && whole.some((r) => r.source === 'CHARGE') && whole.every((r, n) => n === 0 || whole[n - 1].waitingSince <= r.waitingSince) && same(pages.map((r) => r.id), whole.map((r) => r.id)), whole.map((r) => [r.source, r.waitingSince]));
  check('its counts are those of the list', summary.length === 6 && summary.every((s) => s.count === whole.filter((r) => r.source === s.source).length && s.oldestAt === (whole.find((r) => r.source === s.source)?.waitingSince ?? null)), summary);
  const [byCoin, byReason, byCustomer] = await Promise.all(['currency=usdt', 'reason=UNKNOWN_CUSTOMER', `customerId=${ola.userId}`].map((q) => readAll(`/reviews?${q}&`, 100)));
  // A trade has two currencies: it is found by either, and shows its money side.
  const inUsdt = whole.filter((r) => r.source !== 'TRADE' && r.currency === 'USDT').length + (await prisma.cryptoTradeTransaction.count({ where: { needsReview: true, cryptoCurrency: 'USDT' } }));
  check('it is filtered by currency, reason and customer', byCoin.length === inUsdt && byCoin.every((r) => r.source === 'TRADE' || r.currency === 'USDT') && byCoin.some((r) => r.id === coins.id) && byReason.length > 0 && byReason.every((r) => r.reason === 'UNKNOWN_CUSTOMER') && byCustomer.length > 0 && byCustomer.every((r) => r.customer.id === ola.userId));
  const [fromCompany, byItsReason, byOther] = [await readAll('/reviews?source=MISSING_DEPOSIT&', 1), await readAll('/reviews?reason=deposit-not-settled&', 100), await readAll('/reviews?source=MISSING_DEPOSIT&reason=UNKNOWN_CUSTOMER&', 100)];
  check('missing deposits are a source of their own, found by their reason and by no currency or customer', [nameless.id, waitingDeposit.id].every((id) => fromCompany.some((r) => r.id === id) && whole.some((r) => r.id === id)) && fromCompany.length === (await prisma.missingWalletDeposit.count({ where: { status: 'NEEDS_REVIEW' } })) && same(byItsReason.map((r) => r.id), fromCompany.map((r) => r.id)) && byOther.length === 0 && ![...byCoin, ...byCustomer].some((r) => r.source === 'MISSING_DEPOSIT'), fromCompany);
  const chargeAgain = await act(`/reviews/CHARGE/${charge.id}/look-again`, { reason: REASON });
  check('a charge that never became final can be asked about again', chargeAgain.status === 200 && (await prisma.pendingCharge.findUnique({ where: { id: charge.id } })).status === 'OPEN', said(chargeAgain));
  await prisma.pendingCharge.delete({ where: { id: charge.id } });

  // --- Identity checks --------------------------------------------------------------------------------------------------------
  const asked = [];
  const { DojahService } = dist('services/dojah/dojah.service');
  const dojah = get(DojahService);
  const stub = dojah.getVerification; // api.e2e.js puts it on the instance
  dojah.getVerification = (reference) => { asked.push(reference); return stub.call(dojah, reference); };
  const answers = []; // everything the KYC screens were given
  const look = async (path, who) => { const r = await see(path, who); answers.push(r.body); return r; };
  try {
    const hold = async (name, over = { name: ['Zebulon', null, 'Person'] }) => {
      const user = await signUpAndIn(name, 'ng_ngn');
      setDojahEntity(kycRecord(user, over));
      await kycWebhook(user);
      if (!(await kycProfile(user)).isUnderReview) throw new Error(`${name} was not held`);
      return user;
    };
    const kemi = await hold('ops_kemi');
    const asksBefore = asked.length;
    const held = dataOf(await look(`/kyc/${kemi.userId}`));
    const list = dataOf(await look('/kyc?status=REVIEW&limit=100'));
    check('a held check is listed with our reasons, and opening it asks Dojah nothing', held.status === 'REVIEW' && same(held.reasons, ['name_mismatch']) && held.idType === 'bvn' && held.country === 'NG' && held.nameMatches === false && held.canApprove && held.whyNot === null && held.history.length === 1 && held.waitingSince !== null && list.some((r) => r.customer.id === kemi.userId) && asked.length === asksBefore && asksBefore > 0, held);
    // D-040. These answers are not in `answers`: no other may have the name.
    const nameOf = (id, who = pat) => call('POST', `/kyc/${id}/name-on-id`, { token: who.token });
    const looked = async () => logs({ action: 'kyc.name_viewed' });
    const linesFrom = capturedLogs.length;
    setDojahEntity(kycRecord(kemi, { name: ['Zebulon', 'Quentin', 'Person'] }));
    const named = await nameOf(kemi.userId);
    const signedUp = await prisma.user.findUnique({ where: { id: kemi.userId } });
    const lookLog = await lastLog({ action: 'kyc.name_viewed' });
    check('D-040: the name on the ID beside the one signed up with, and not one field more', named.status === 200 && same(named.body, { success: true, data: { nameOnId: { first: 'Zebulon', middle: 'Quentin', last: 'Person' }, signedUpName: { first: signedUp.firstName, middle: signedUp.otherName, last: signedUp.lastName } } }) && named.headers.get('cache-control') === 'no-store', named.body);
    check('the look is in the audit log: who, whose, when, never the name', (await looked()) === 1 && lookLog.adminId === pat.id && lookLog.resourceId === kemi.userId && !/Zebulon|Quentin/.test(JSON.stringify(lookLog)), lookLog);
    setDojahEntity(kycRecord(kemi, { name: ['Changed', null, 'Since'] }));
    check('it is Dojah\'s record of this moment, not one we kept', dataOf(await nameOf(kemi.userId)).nameOnId.first === 'Changed' && dataOf(await nameOf(kemi.userId)).nameOnId.middle === null);
    const countBefore = await looked();
    const { AdminAudit } = admin('audit/admin-audit.service');
    const unlogged = await withPatched(get(AdminAudit), 'record', async () => { throw new Error('the log is full'); }, () => nameOf(kemi.userId));
    check('no entry, no name', unlogged.status === 500 && !JSON.stringify(unlogged.body).includes('Changed') && (await looked()) === countBefore, unlogged.body);
    setDojahEntity(kycRecord(kemi, { name: [null, null, null] }));
    const without = await nameOf(kemi.userId);
    setDojahEntity(kycRecord(kemi, { top: { reference_id: randomUUID() } }));
    const somebodyElse = await nameOf(kemi.userId);
    // The real client, with only its request answered here.
    const axios = require('axios');
    const asReal = (get) => withPatched(dojah, 'getVerification', DojahService.prototype.getVerification, () => withPatched(axios, 'get', get, () => nameOf(kemi.userId)));
    const noAnswer = [await asReal(async () => { throw new Error('timeout of 10000ms exceeded'); }), await asReal(async () => ({ data: {} }))];
    check('a record without a name, or of another customer, is a 409; no clear answer a 503; none of them is a look', [without, somebodyElse].every((r) => is(r, 409, 'NO_NAME_ON_RECORD') && /has no name/.test(r.body.message)) && noAnswer.every((r) => r.status === 503) && (await looked()) === countBefore, said([without, somebodyElse, ...noAnswer]));
    const newest = await prisma.kycHistory.findFirst({ where: { userId: kemi.userId, provider: 'DOJAH' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    await prisma.kycHistory.update({ where: { id: newest.id }, data: { metaData: {} } });
    const unknown = await nameOf(kemi.userId);
    await prisma.kycHistory.update({ where: { id: newest.id }, data: { metaData: newest.metaData } });
    check('a check we hold no reference of has no name either', is(unknown, 409, 'NO_NAME_ON_RECORD') && (await looked()) === countBefore, said(unknown));
    const mayNot = await staff('kyc:view', 'customers:view', 'customers:view_private');
    const asksNow = asked.length;
    const notHeld = [await nameOf(ola.userId), await nameOf(randomUUID()), await nameOf(kemi.userId, mayNot)];
    check('only while the check is under review, only with kyc:manage, and Dojah is not even asked otherwise', same(notHeld.map((r) => r.status), [409, 404, 403]) && asked.length === asksNow, said(notHeld));
    setDojahEntity(kycRecord(kemi));
    const raced = await withPatched(dojah, 'getVerification', async (reference) => { await prisma.userProfile.update({ where: { userId: kemi.userId }, data: { isUnderReview: false } }); return stub.call(dojah, reference); }, () => nameOf(kemi.userId));
    await prisma.userProfile.update({ where: { userId: kemi.userId }, data: { isUnderReview: true } });
    check('decided while Dojah was answering: no name', is(raced, 409, 'CHECK_NOT_IN_REVIEW') && (await looked()) === countBefore, said(raced));
    await prisma.adminAttemptWindow.deleteMany({ where: { key: { startsWith: 'names-on-ids:' } } });
    const curious = await staff('kyc:manage');
    const sixty = [];
    for (let n = 0; n < 7; n += 1) sixty.push(...(await Promise.all(Array.from({ length: 9 }, () => nameOf(kemi.userId, curious)))));
    check('sixty an hour for one admin, also when asked at once, and another admin has their own', sixty.filter((r) => r.status === 200).length === 60 && sixty.filter((r) => is(r, 429, 'LOCKED')).length === 3 && (await nameOf(kemi.userId, kycOnly)).status === 200, sixty.map((r) => r.status));
    const wroteName = JSON.stringify([await prisma.kycHistory.findMany({ where: { userId: kemi.userId } }), await prisma.userProfile.findUnique({ where: { userId: kemi.userId } }), await prisma.adminAuditLog.findMany({ where: { resourceId: kemi.userId } })]);
    check('the name is in no row and no log line', !/Zebulon|Quentin|Changed/.test(wroteName) && !/Zebulon|Quentin|Changed/.test(capturedLogs.slice(linesFrom).join('\n')));
    setDojahEntity(kycRecord(kemi, { name: ['Zebulon', null, 'Person'] }));

    const approval = await act(`/kyc/${kemi.userId}/proposals`, { reason: REASON });
    const selfish = await approve(dataOf(approval).id, pat);
    check('its approval is proposed, and its proposer cannot give it', approval.status === 201 && is(selfish, 403, 'FORBIDDEN') && (await kycProfile(kemi)).isUnderReview, said([approval, selfish]));
    const asksAtApproval = asked.length;
    const given = await approve(dataOf(approval).id, kycOnly);
    const verified = await kycProfile(kemi);
    check('a second person approves: Dojah is asked again and the customer is verified as the webhook verifies one', given.status === 200 && asked.length === asksAtApproval + 1 && verified.identityVerified && verified.kycStatus === 'VERIFIED' && verified.kycLevel === 2 && !verified.isUnderReview && verified.identityNumberEnc !== null && verified.identityNumber === null && verified.identityVerifiedName !== null, { asks: asked.length - asksAtApproval, verified });
    const asksOnceVerified = asked.length;
    check('once they are verified nobody can ask for the name any more, and Dojah is not asked', is(await nameOf(kemi.userId), 409, 'CHECK_NOT_IN_REVIEW') && asked.length === asksOnceVerified);
    const approvedCheck = dataOf(await look(`/kyc/${kemi.userId}`));
    check('its history keeps what staff overruled', approvedCheck.status === 'VERIFIED' && approvedCheck.history[0].outcome === 'APPROVED' && same(approvedCheck.history[0].reasons, ['name_mismatch']) && !approvedCheck.canApprove, approvedCheck);

    const lara = await hold('ops_lara');
    const laraProposal = dataOf(await act(`/kyc/${lara.userId}/proposals`, { reason: REASON }));
    setDojahEntity(kycRecord(lara, { name: ['Somebody', null, 'Else'], selfie: { status: true, message: 'ok', data: { liveness_score: 97, match_score: 20 } } }));
    const moved = await approve(laraProposal.id, kycOnly);
    check('if Dojah\'s record changed since, nobody is verified', conflict(moved) && (await proposal(laraProposal.id)).status === 'STALE' && !(await kycProfile(lara)).identityVerified, said(moved));
    setDojahEntity(null);
    const silent = await act(`/kyc/${lara.userId}/proposals`, { reason: REASON });
    check('without an answer from Dojah nothing is proposed', silent.status >= 500 && (await prisma.adminProposal.count({ where: { resourceId: lara.userId, status: 'OPEN' } })) === 0, said(silent));

    setDojahEntity(kycRecord(lara, { name: ['Zebulon', null, 'Person'] }));
    const toEnd = dataOf(await act(`/kyc/${lara.userId}/proposals`, { reason: REASON }));
    const no = await act(`/kyc/${lara.userId.toUpperCase()}/refuse`, { reason: 'The photo is of a screen' }, kycOnly);
    answers.push(no.body);
    const laraAfter = await kycProfile(lara);
    check('one person refuses a held check, and the approval proposed for it ends', no.status === 200 && dataOf(no).status === 'FAILED' && dataOf(no).history[0].reasons[0] === 'refused_by_staff' && !laraAfter.isUnderReview && laraAfter.kycStatus === 'FAILED' && (await proposal(toEnd.id)).status === 'STALE' && conflict(await approve(toEnd.id, dee)) && conflict(await act(`/kyc/${lara.userId.toUpperCase()}/refuse`, { reason: 'The photo is of a screen' })), no.body);
    const theirWords = JSON.stringify((await api('GET', '/user/me', { token: lara.token })).body) + JSON.stringify(await prisma.kycHistory.findMany({ where: { userId: lara.userId } }));
    check('the reason for staff is in the audit log only', !theirWords.includes('photo is of a screen') && (await lastLog({ action: 'kyc.refused' })).reason !== null);
    await kycWebhook(lara);
    check('Dojah repeating the refused result does not bring it back', (await kycProfile(lara)).kycStatus === 'FAILED' && !(await kycProfile(lara)).isUnderReview);
    setDojahEntity(kycRecord(lara, { name: ['Third', null, 'Name'], selfie: { status: true, message: 'ok', data: { liveness_score: 95, match_score: 91 } } }));
    await kycWebhook(lara);
    check('a new attempt of the customer does', (await kycProfile(lara)).isUnderReview);
    const customer = dataOf(await see(`/customers/${lara.userId}`));
    const stored = await prisma.user.findUnique({ where: { id: lara.userId } });
    check('B314: the customer\'s page has their number and why the last check failed', customer.customerNumber === stored.uid && customer.lastFailedCheck.reasons[0] === 'refused_by_staff' && dataOf(await see(`/customers/${kemi.userId}`)).lastFailedCheck === null, customer.lastFailedCheck);

    const twin = await hold('ops_twin', { idNumber: kycRecord(kemi).value });
    const twinRow = dataOf(await look(`/kyc/${twin.userId}`));
    const never = await act(`/kyc/${twin.userId}/proposals`, { reason: REASON });
    check('an ID another account has can never be approved, and whose it is is not said', twinRow.reasons.includes('identity_in_use') && !twinRow.canApprove && twinRow.whyNot !== null && conflict(never) && !JSON.stringify([twinRow, never.body]).includes(kemi.userId), never.body);
    await prisma.kycHistory.updateMany({ where: { userId: lara.userId, provider: 'DOJAH' }, data: { metaData: { outcome: 'failed', verificationStatus: 'Failed', dojahMessage: 'DOJAH SAYS: face of John' } } });
    await look(`/kyc/${lara.userId}`);
    const totals = dataOf(await look('/kyc/summary'));
    const reviewing = await readAll('/kyc?status=REVIEW&', 100);
    check('the KYC totals are those of the list', totals.review === reviewing.length && totals.verifiedThisWeek >= 1 && totals.failedThisWeek >= 1, totals);
    const all = JSON.stringify(answers);
    check('no KYC answer has an ID number, a photo, the name on the ID or Dojah\'s own text', ![kycRecord(kemi).value, kycRecord(lara).value, 'selfie_url', 'https://files', 'Zebulon', 'DOJAH SAYS'].some((text) => all.includes(text)));
  } finally {
    dojah.getVerification = stub;
  }

  // --- Wallets ----------------------------------------------------------------------------------------------------------------
  await stuck(1234);
  await prisma.cryptoWalletAsset.createMany({ data: [{ ticker: 'USDT', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance: '12.345678', userId: ola.userId, cryptoWalletId: wallet.id }] });
  const totals = dataOf(await see('/wallets/summary'));
  const ledger = await prisma.$queryRaw`SELECT currency, sum(after_balance)::text AS total, count(*) FILTER (WHERE after_balance > 0)::int AS customers FROM (SELECT DISTINCT ON (user_id, currency) currency, after_balance FROM fiat_balance_histories ORDER BY user_id, currency, sequence DESC) newest GROUP BY currency ORDER BY currency`;
  check('the wallet totals are the ledger\'s, a currency a line', same(totals.fiat.filter((r) => ledger.some((l) => l.currency === r.currency)).map(({ currency, total, customers }) => [currency, total, customers]), ledger.map((r) => [r.currency, r.total, r.customers])) && totals.fiat.every((r) => ledger.some((l) => l.currency === r.currency) || (r.total === '0.00' && r.customers === 0 && Number(r.locked) > 0)), { totals: totals.fiat, ledger });
  const leaving = new Map();
  for (const t of await prisma.cryptoTransaction.findMany({ where: { type: 'WITHDRAW', status: 'pending' }, include: { cryptoWallet: true } })) { const key = `${t.tokenSymbol.toUpperCase()} ${t.cryptoWallet.chain}`; leaving.set(key, (leaving.get(key) ?? new Prisma.Decimal(0)).plus(t.amount)); }
  const usdt = totals.crypto.find((r) => r.token === 'USDT' && r.network === 'tron');
  check('coins are per coin and network, with what is on its way out', same(totals.crypto.filter((r) => r.held !== '0').map((r) => [`${r.token} ${r.network}`, r.held]).sort(), [...leaving].map(([key, sum]) => [key, sum.toFixed()]).sort()) && leaving.get('USDT tron').gte('1.5') && new Prisma.Decimal(usdt.total).gte('12.345678'), totals.crypto);
  const holders = await readAll('/wallets?currency=NGN&', 100);
  const steps = await readAll('/wallets?currency=NGN&', 1);
  const waleRow = holders.find((r) => r.customer.id === wale.userId);
  check('wallets come largest first, the same one by one, with the customer\'s own balance and what is locked', holders.every((r, n) => Number(r.balance) > 0 && (n === 0 || Number(holders[n - 1].balance) >= Number(r.balance))) && same(steps, holders) && waleRow.balance === (await balanceOf(wale.userId)).toFixed(2) && Number(waleRow.locked) >= 1234, waleRow);
  const badCalls = [await see('/wallets?network=tron'), await see('/wallets?cursor=bm90LWE'), await see('/wallets?type=ALL')];
  const coinRows = dataOf(await see('/wallets?type=CRYPTO&currency=USDT&network=tron&search=ops_ola'));
  check('coins are another list; what does not fit is refused', coinRows.length === 1 && coinRows[0].balance === '12.345678' && coinRows[0].locked === '1.5' && badCalls.every((r) => [400, 422].includes(r.status)), said(badCalls));

  // --- The dashboard ------------------------------------------------------------------------------------------------------------
  const board = dataOf(await see('/dashboard'));
  const nobody = dataOf(await see('/dashboard', await staff('roles:view')));
  const reviewer = dataOf(await see('/dashboard', helper));
  const openNow = await prisma.adminProposal.count({ where: { status: 'OPEN', expiresAt: { gt: new Date() } } });
  check('the dashboard adds up', board.attention.reviews === dataOf(await see('/reviews/summary')).reduce((n, s) => n + s.count, 0) && board.attention.openProposals === openNow && board.attention.kycReviews >= 1 && board.customers.total === (await prisma.user.count({ where: { deletedAt: null } })) && board.days.length === 14 && board.days.reduce((n, d) => n + d.newCustomers, 0) >= board.customers.newToday && board.today.some((t) => t.kind === 'FIAT' && t.currency === 'NGN' && t.count > 0), board);
  const lagos = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date(board.asOf));
  check('its days are those of Lagos, today last', board.days.at(-1).day === lagos && new Set(board.days.map((d) => d.day)).size === 14, { lagos, days: board.days.map((d) => d.day) });
  check('a block an admin may not see is null', nobody.attention === null && nobody.customers === null && nobody.today === null && nobody.days === null && reviewer.attention.reviews === board.attention.reviews && reviewer.attention.kycReviews === null && reviewer.attention.pendingOver1h === null && reviewer.customers === null, { nobody, reviewer });
  const texts = (await prisma.adminAuditLog.findMany()).map((r) => JSON.stringify(r)).join('\n') + (await prisma.adminProposal.findMany()).map((r) => JSON.stringify(r)).join('\n');
  check('no log entry or proposal holds a customer\'s email, phone or ID number', ![ola, wale].some((u) => texts.includes(u.email)) && !texts.includes('08031234567') && !/\b222\d{8}\b/.test(texts));

  // Nothing here waits for a later section.
  await prisma.fiatTransaction.updateMany({ where: { userId: wale.userId, needsReview: true }, data: { needsReview: false, reviewReason: null } });
  await prisma.cryptoTransaction.delete({ where: { id: coins.id } });
  await prisma.missingWalletDeposit.deleteMany({ where: { accountRef: 'ops' } });
}

module.exports = { adminOperationsLogicChecks, adminOperationsChecks };
