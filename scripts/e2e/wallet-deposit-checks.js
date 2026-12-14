'use strict';
/**
 * B302: deposits whose webhook never came. The company's list read in any order, page by page, across runs; what is missing
 * credited once, through the webhook's own path; and nothing passed over for good, whatever fails on the way.
 */
const { randomUUID } = require('node:crypto');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const outcome = (run) => Promise.resolve().then(run).then((ok) => ({ ok }), (error) => ({ status: error?.status, message: error?.message }));
const shuffled = (list) => list.map((item) => [Math.random(), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item);

/** Pure: the adapter's reading of GET /v2/transactions/list. */
async function depositListChecks({ check, dist }) {
  const { OpenXSwitchProvider } = dist('modules/crypto/wallets/openxswitch/openxswitch.provider');
  const now = Date.UTC(2026, 5, 1);
  const tx = (age, over = {}) => ({ id: randomUUID(), txType: 'incoming', status: 'success', tokenSymbol: 'USDT', amount: { formatted: '1' }, createdAt: new Date(now - age).toISOString(), ...over });
  const reading = (answer) => new OpenXSwitchProvider({ listIncomingTransactions: async (asked) => answer(asked) }, null);
  const readAll = async (provider, since, maxPages = 400) => {
    const seen = new Set(); let cursor = null; let pages = 0;
    do { const page = await provider.listIncoming({ since, cursor }); page.transactions.forEach((t) => seen.add(t.id)); cursor = page.next; pages++; } while (cursor !== null && pages < maxPages);
    return { seen, pages, ended: cursor === null };
  };

  const newest = (list) => [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const ORDERS = { 'newest first': newest, 'oldest first': (list) => newest(list).reverse(), 'no order': shuffled };
  const short = [];
  for (const [order, arrange] of Object.entries(ORDERS)) {
    for (let round = 0; round < 25; round++) {
      let all = arrange(Array.from({ length: Math.floor(Math.random() * 400) }, () => tx(Math.random() * 20 * DAY)));
      const since = new Date(now - Math.random() * 20 * DAY);
      const expected = all.filter((t) => new Date(t.createdAt) >= since).map((t) => t.id);
      for (const t of all) if (Math.random() < 0.1) delete t.createdAt; // undated, but in its place
      const size = pick([1, 7, 50, 100]); // whatever we ask for
      const result = await readAll(reading(({ pageNo }) => {
        const data = all.slice((pageNo - 1) * size, pageNo * size);
        // One at a time, so never a whole page at once, which looks like paging that is ignored.
        if (size > 1 && Math.random() < 0.3 && order !== 'no order') all = order === 'newest first' ? [tx(0), ...all] : [...all, tx(0)];
        return { data };
      }), since, 2_000);
      if (!result.ended || expected.some((id) => !result.seen.has(id))) short.push({ order, size, expected: expected.length, seen: result.seen.size, ended: result.ended });
    }
  }
  check('W4 list: newest first, oldest first or in no order, with undated items, any page size and deposits arriving meanwhile, 75 random lists are read without missing one', short.length === 0, short.slice(0, 3));

  const old = newest(Array.from({ length: 250 }, () => tx(10 * DAY + Math.random() * DAY)));
  const quiet = await readAll(reading(({ pageNo, pageLimit }) => ({ data: old.slice((pageNo - 1) * pageLimit, pageNo * pageLimit), pageNo })), new Date(now - DAY));
  check('W4 list: with nothing new, one page is enough', quiet.pages === 1 && quiet.ended, quiet.pages);

  const full = newest(Array.from({ length: 100 }, () => tx(Math.random() * DAY)));
  const silent = reading(() => ({ data: full }));
  const first = await silent.listIncoming({ since: new Date(0), cursor: null });
  const again = await outcome(() => silent.listIncoming({ since: new Date(0), cursor: first.next }));
  const echoed = await outcome(() => reading(() => ({ data: full, pageNo: 1 })).listIncoming({ since: new Date(0), cursor: first.next }));
  const foreign = await outcome(() => silent.listIncoming({ since: new Date(0), cursor: 'next-page' }));
  check('W4 list: a company that ignores our paging is found out on the second page, whether it says which page it sent or not; a cursor that is not ours is refused',
    /ignores our paging/.test(again.message ?? '') && /another page/.test(echoed.message ?? '') && /Not a cursor/.test(foreign.message ?? ''), { again, echoed, foreign });

  const mixed = await reading(() => ({ data: [tx(0), { id: 7, createdAt: new Date(now).toISOString() }, { odd: true }, null, tx(5 * DAY, { amount: 'x' })] })).listIncoming({ since: new Date(now - DAY), cursor: null });
  const twice = await reading(() => ({ data: [{ odd: true }] })).listIncoming({ since: new Date(now - DAY), cursor: null });
  check('W4 list: an item that cannot be read comes back with its id when it has one, and the same fingerprint every time; one older than the time asked for is left out',
    mixed.transactions.length === 1 && JSON.stringify(mixed.unreadable.map((u) => u.id)) === '["7",null,null]' && mixed.unreadable[1].fingerprint === twice.unreadable[0].fingerprint && mixed.unreadable[1].fingerprint !== mixed.unreadable[2].fingerprint, mixed.unreadable);
}

async function depositCheckChecks(h) {
  const { check, prisma, app, dist, oxs, openxswitchWebhook, withPatched, capturedLogs, notifyEvents } = h;
  const { WalletDepositCheckService } = dist('modules/reconciliation/wallet-deposit-check.service');
  const { WalletProviders } = dist('modules/crypto/wallets/wallet-providers.service');
  const { OpenXSwitchClient } = dist('modules/crypto/wallets/openxswitch/openxswitch-client');
  const service = app.get(WalletDepositCheckService, { strict: false });
  const client = app.get(OpenXSwitchClient, { strict: false });
  const provider = app.get(WalletProviders, { strict: false }).find('OPENXSWITCH');

  const who = await h.signUpAndIn('w4finder', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const wallet = await prisma.cryptoWallet.create({ data: { userId: who.userId, refId: 'w4', walletId: `w4-${randomUUID()}`, chain: 'tron', protocol: 'TRON', address: `T${randomUUID().replace(/-/g, '')}` } });
  oxs.balances.push({ walletId: wallet.walletId, token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: '1000', raw: '1' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });

  // The company: what it lists (newest first) and what it answers by id (oxs.ledger).
  let list = [];
  let asked = [];
  let onPage = async () => undefined;
  let pageSize = 100;
  const listing = async ({ pageNo }) => {
    asked.push(pageNo);
    const instead = await onPage(pageNo);
    return instead ?? { pageNo, data: [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice((pageNo - 1) * pageSize, pageNo * pageSize) };
  };
  const deposit = (at, over = {}) => {
    const iso = new Date(at).toISOString();
    const tx = { id: `w4-${randomUUID()}`, refId: 'w4', idempotencyKey: null, walletId: wallet.walletId, txType: 'incoming', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', isNative: false, decimals: 6, blockchain: 'tron', amount: { formatted: '5', raw: '5000000' }, totalAmount: null, totalFee: null, txHash: `0x${randomUUID()}`, confirmation: '1', createdAt: iso, confirmedAt: iso, ...over };
    list.push(tx);
    oxs.ledger.push(tx);
    return tx;
  };
  const rowOf = (tx) => prisma.missingWalletDeposit.findFirst({ where: { providerTransactionId: tx.id } });
  const booked = (tx) => prisma.cryptoTransaction.findMany({ where: { providerTransactionId: tx.id } });
  const credited = async (tx) => { const rows = await booked(tx); return rows.length === 1 && rows[0].status === 'success' && rows[0].userId === who.userId; };
  const scan = () => prisma.walletDepositScan.findFirst({ where: { provider: 'OPENXSWITCH' } });
  const ENV = ['WALLET_DEPOSIT_CHECK_ENABLED', 'WALLET_DEPOSIT_CHECK_START', 'WALLET_DEPOSIT_CHECK_MAX_PAGES', 'WALLET_DEPOSIT_CHECK_OVERLAP_HOURS'];
  const fresh = async ({ start } = {}) => {
    await prisma.missingWalletDeposit.deleteMany();
    await prisma.walletDepositScan.deleteMany();
    for (const name of ENV) delete process.env[name];
    if (start) process.env.WALLET_DEPOSIT_CHECK_START = new Date(start).toISOString();
    list = []; asked = []; pageSize = 100; onPage = async () => undefined;
    oxs.getFails.clear(); oxs.getAnswers.clear();
  };
  const run = async (at) => (await service.runOnce(new Date(at))).companies?.OPENXSWITCH;
  const errorsFrom = (from) => capturedLogs.slice(from).filter((line) => /^ERROR/.test(line));
  const notices = (tx) => booked(tx).then(([row]) => notifyEvents.filter((event) => event.cryptoTransactionId === row?.id).length);

  await withPatched(client, 'listIncomingTransactions', listing, async () => {
    try {
      const T = Date.now() - 10 * DAY;

      // ---- Where the first reading starts.
      await fresh();
      const oldest = await prisma.cryptoWallet.findFirstOrThrow({ where: { provider: 'OPENXSWITCH' }, orderBy: { createdAt: 'asc' } });
      let since = null;
      const spy = (run2) => withPatched(provider, 'listIncoming', (query) => { since = query.since; return Object.getPrototypeOf(provider).listIncoming.call(provider, query); }, run2);
      const now0 = Date.now();
      await spy(() => run(now0));
      const byDefault = +since === +oldest.createdAt - DAY && +(await scan()).checkedThrough === now0;
      await fresh({ start: T });
      const from0 = capturedLogs.length;
      await spy(() => run(now0));
      const bySetting = +since === T - DAY;
      process.env.WALLET_DEPOSIT_CHECK_START = new Date(T - 50 * DAY).toISOString();
      await spy(() => run(now0 + MINUTE));
      const onlyOnce = +since === now0 - DAY;
      const said = [];
      for (const bad of ['soon', new Date(Date.now() + DAY).toISOString()]) {
        await fresh();
        process.env.WALLET_DEPOSIT_CHECK_START = bad;
        const from = capturedLogs.length;
        await spy(() => run(now0));
        said.push(+since === +oldest.createdAt - DAY && errorsFrom(from).some((line) => /WALLET_DEPOSIT_CHECK_START/.test(line)));
      }
      check('W4: the first reading starts a day before our first wallet at the company, or before the date set; the date counts once only; one that is no date, or to come, is refused with an error and the first wallet is used',
        byDefault && bySetting && onlyOnce && said.every(Boolean) && capturedLogs.slice(from0).some((line) => /first reading of this account/.test(line)), { byDefault, bySetting, onlyOnce, said });

      // ---- Found, credited once, said loudly, then quiet.
      await fresh({ start: T });
      const missed = deposit(T + HOUR);
      const settlement = deposit(T + HOUR, { walletId: 'not-a-customer' });
      const known = deposit(T + HOUR);
      await openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: known.id } });
      const from1 = capturedLogs.length;
      const one = await run(T + 2 * HOUR);
      const late = errorsFrom(from1);
      const from2 = capturedLogs.length;
      const two = await run(T + 3 * HOUR);
      check('W4: a deposit whose webhook never came is credited through the webhook\'s path, with its notification, and logged as an error that says how late; the settled one and the one that is not a customer\'s are left alone',
        (await credited(missed)) && (await notices(missed)) === 1 && one.found === 1 && one.credited === 1 && one.complete && late.length === 1 && /credited \d+ min late/.test(late[0]) && late[0].includes(missed.id) && (await rowOf(settlement)) === null && (await booked(settlement)).length === 0 && (await rowOf(known)) === null && (await rowOf(missed)).status === 'CREDITED', { one, late });
      check('W4: the next run finds nothing, credits nothing and says nothing', two.found === 0 && two.credited === 0 && two.complete && capturedLogs.length === from2 && (await notices(missed)) === 1, { two, logs: capturedLogs.slice(from2) });

      // ---- The webhook gets its time.
      const young = deposit(T + 4 * HOUR);
      const early = await run(T + 4 * HOUR + 5 * MINUTE);
      const before = await booked(young);
      await openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: young.id } });
      const from3 = capturedLogs.length;
      await run(T + 4 * HOUR + 16 * MINUTE);
      check('W4: a deposit a few minutes old is noted and left to its webhook; when that came, the row closes without a word', early.found === 1 && early.credited === 0 && before.length === 0 && (await rowOf(young)).lastResult === 'already-credited' && capturedLogs.length === from3 && (await notices(young)) === 1, { early, row: await rowOf(young), logs: capturedLogs.slice(from3) });

      // ---- The webhook and two checks at the same moment.
      const doubled = [];
      for (let round = 0; round < 12; round++) {
        const at = T + 5 * HOUR + round * MINUTE;
        const tx = deposit(at);
        await run(at + MINUTE);
        const look = () => service.checkCompany(provider, new Date(at + 20 * MINUTE));
        const hook = () => openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: tx.id } });
        await Promise.all(shuffled([look, look, hook, hook]).map((go) => go()));
        const rows = await booked(tx);
        const activity = await prisma.userAuditLog.count({ where: { userId: who.userId, meta: { path: ['hash'], equals: tx.txHash } } });
        if (rows.length !== 1 || rows[0].status !== 'success' || (await notices(tx)) !== 1 || activity !== 1) doubled.push({ round, rows: rows.length, notices: await notices(tx), activity });
      }
      check('W4: two webhooks and two checks for one deposit at the same moment credit it once and tell the customer once (12 rounds)', doubled.length === 0, doubled);

      // ---- A reading that fails, and one that meets the cap.
      await fresh({ start: T });
      pageSize = 2;
      const seven = Array.from({ length: 7 }, (_, i) => deposit(T + (i + 1) * HOUR));
      onPage = async (pageNo) => { if (pageNo === 3) throw { message: 'timeout of 30000ms exceeded' }; };
      const from4 = capturedLogs.length;
      const broken = await run(T + 9 * HOUR);
      const afterBroken = await scan();
      const saved = (await Promise.all(seven.map(credited))).filter(Boolean).length;
      onPage = async () => undefined;
      asked = [];
      const lateArrival = deposit(T + 9 * HOUR + MINUTE);
      const mended = await run(T + 10 * HOUR);
      check('W4: a reading that fails keeps what it read, does not move the watermark and says so; the next run goes on from that page, also with a new deposit on top, and only then does the watermark move, to when the reading began',
        !broken.complete && broken.listError && +afterBroken.checkedThrough === T && saved === 4 && errorsFrom(from4).some((line) => /list could not be read/.test(line)) && asked[0] === 3 && mended.complete && (await Promise.all(seven.map(credited))).every(Boolean) && +(await scan()).checkedThrough === T + 9 * HOUR, { broken, saved, asked, mended, scan: await scan() });
      await run(T + 11 * HOUR);
      check('W4: the deposit that came during that reading is found by the next one', await credited(lateArrival));

      await fresh({ start: T });
      pageSize = 2;
      process.env.WALLET_DEPOSIT_CHECK_MAX_PAGES = '2';
      const nine = Array.from({ length: 9 }, (_, i) => deposit(T + (i + 1) * HOUR));
      const capped = [];
      for (let i = 0; i < 3; i++) capped.push([await run(T + 12 * HOUR + i * MINUTE), +(await scan()).checkedThrough]);
      check('W4: a list longer than the page cap is read over several runs; the watermark moves with the last page and not before', capped[0][0].pages === 2 && !capped[0][0].complete && capped[0][1] === T && capped[1][1] === T && capped[2][0].complete && capped[2][1] === T + 12 * HOUR && (await Promise.all(nine.map(credited))).every(Boolean), capped);

      await fresh({ start: T });
      pageSize = 1;
      process.env.WALLET_DEPOSIT_CHECK_MAX_PAGES = '1';
      const many = Array.from({ length: 10 }, (_, i) => deposit(T + i * MINUTE));
      let slowly = null;
      for (let i = 0; i < 11; i++) slowly = await run(T + HOUR + i * 6 * HOUR);
      const readSlowly = slowly.complete && (await Promise.all(many.map(credited))).every(Boolean);
      await fresh({ start: T });
      pageSize = 1;
      deposit(T + HOUR); deposit(T + 2 * HOUR);
      onPage = async (pageNo) => { if (pageNo > 1) throw { message: 'that page is gone' }; };
      for (let i = 0; i < 4; i++) await run(T + 3 * HOUR + i * 6 * HOUR);
      const keptTrying = [...asked];
      asked = [];
      await run(T + 3 * HOUR + DAY);
      check('W4: a reading that takes days of runs still reaches its end; only one that has not moved for a day starts again from the top', readSlowly && JSON.stringify(keptTrying) === '[1,2,2,2,2]' && asked[0] === 1 && +(await scan()).checkedThrough === T, { slowly, keptTrying, asked });

      // ---- A company that ignores our paging.
      await fresh({ start: T });
      const reachable = deposit(T + HOUR);
      onPage = async () => ({ data: [...list, ...Array.from({ length: 3 }, (_, i) => ({ ...reachable, id: `w4-other-${i}`, walletId: 'not-a-customer', createdAt: new Date(T + (2 + i) * HOUR).toISOString() }))] });
      const ignoredRuns = [await run(T + 5 * HOUR), await run(T + 6 * HOUR)];
      check('W4: a company that ignores our paging: what its one page holds is credited, every run fails with an error, and the watermark never moves', (await credited(reachable)) && ignoredRuns.every((r) => /ignores our paging/.test(r.listError ?? '') && !r.complete) && +(await scan()).checkedThrough === T, { ignoredRuns, scan: await scan() });

      // ---- One bad deposit among good ones.
      await fresh({ start: T });
      const bad = deposit(T + HOUR);
      const good = [deposit(T + 2 * HOUR), deposit(T + 3 * HOUR)];
      oxs.getFails.set(bad.id, { status: 500, message: 'oops' });
      const from5 = capturedLogs.length;
      const mixed = await run(T + 4 * HOUR);
      const goodAtOnce = (await Promise.all(good.map(credited))).every(Boolean);
      let at = T + 4 * HOUR; let runs = 1;
      while ((await rowOf(bad)).status === 'OPEN' && runs < 30) { at = +(await rowOf(bad)).nextLookAt; await run(at); runs++; }
      const stuck = await rowOf(bad);
      const needs = () => errorsFrom(from5).filter((line) => /needs a person/.test(line));
      at = +stuck.nextLookAt; await run(at);
      const calls = needs().length;
      oxs.getFails.clear();
      await run(+(await rowOf(bad)).nextLookAt);
      check('W4: a deposit that keeps failing holds back no other and does not hold the watermark; after 12 looks it goes to a person, once, with an error; it is still tried, and closes itself when it works',
        mixed.complete && goodAtOnce && runs === 12 && stuck.status === 'NEEDS_REVIEW' && stuck.attempts === 12 && /lookup failed/.test(stuck.lastResult) && at - T > DAY && calls === 1 && (await rowOf(bad)).status === 'CREDITED' && (await credited(bad)), { mixed, goodAtOnce, runs, stuck, calls });

      // ---- Unreadable items.
      await fresh({ start: T });
      const garbled = deposit(T + HOUR);
      list = [{ ...garbled, amount: null }, { createdAt: garbled.createdAt, note: 'A PERSON\'S NAME' }];
      const from6 = capturedLogs.length;
      const odd = await run(T + 2 * HOUR);
      const oddLogs = errorsFrom(from6);
      const from7 = capturedLogs.length;
      const oddAgain = await run(T + 3 * HOUR);
      const nameless = await prisma.missingWalletDeposit.findFirst({ where: { providerTransactionId: { startsWith: 'unreadable:' } } });
      check('W4: a listed item that cannot be read is fetched by its id and credited; one without an id goes to a person; both are errors once, with nothing of their content',
        odd.unreadable === 2 && odd.toAPerson === 1 && (await credited(garbled)) && nameless.status === 'NEEDS_REVIEW' && nameless.nextLookAt === null && oddLogs.filter((line) => /cannot be read/.test(line)).length === 2 && !oddLogs.join().includes('NAME') && oddAgain.unreadable === 0 && errorsFrom(from7).length === 0, { odd, oddLogs, oddAgain, nameless });

      // ---- Pending, failed, and what only a person settles.
      await fresh({ start: T });
      const slow = deposit(T + HOUR, { status: 'queued', confirmedAt: null });
      const gone = deposit(T + HOUR, { status: 'failed' });
      const astray = deposit(T + HOUR, { blockchain: 'bsc' });
      await run(T + 2 * HOUR);
      const waiting = await rowOf(slow);
      const failedRow = await rowOf(gone);
      const parked = await prisma.unmatchedDeposit.findFirst({ where: { providerTransactionId: astray.id } });
      const pastOverlap = T + 3 * DAY;
      await run(pastOverlap - HOUR);
      Object.assign(slow, { status: 'success', confirmedAt: new Date(pastOverlap).toISOString() });
      list = [];
      await run(+(await rowOf(slow)).nextLookAt);
      check('W4: a deposit still pending when listed is followed to its end, long after it has left the list we read; a failed one is closed; one on another chain is in unmatched deposits for a person, and closed here',
        waiting.status === 'OPEN' && waiting.lastResult === 'still-pending' && (await credited(slow)) && failedRow.status === 'FAILED' && (await rowOf(astray)).status === 'PARKED' && parked?.reason === 'CHAIN_MISMATCH' && parked.status === 'NEEDS_REVIEW', { waiting, failedRow, astray: await rowOf(astray), parked });
      await fresh({ start: T });
      const turned = deposit(T + HOUR, { status: 'failed' });
      await run(T + 2 * HOUR);
      const closedFirst = (await rowOf(turned)).status;
      turned.status = 'success';
      await run(T + 3 * HOUR);
      check('W4: one that failed and is then listed as a success is opened again and credited', closedFirst === 'FAILED' && (await credited(turned)), { closedFirst, row: await rowOf(turned) });

      // ---- Off, and on again. Another run. Other keys.
      await fresh({ start: T });
      await run(T + HOUR);
      const during = deposit(T + 2 * HOUR);
      process.env.WALLET_DEPOSIT_CHECK_ENABLED = 'false';
      asked = [];
      const off = await service.runOnce(new Date(T + 5 * DAY));
      const askedOff = asked.length;
      delete process.env.WALLET_DEPOSIT_CHECK_ENABLED;
      await run(T + 6 * DAY);
      check('W4: turned off, no company is asked and nothing moves; turned on again, it reads what came in between', off.ran === false && off.reason === 'off' && askedOff === 0 && (await credited(during)), { off, askedOff });

      let release; const held = new Promise((resolve) => { release = resolve; });
      onPage = () => held;
      const slowRun = service.runOnce(new Date(T + 7 * DAY));
      await h.waitFor(async () => asked.length > 0 && asked.at(-1) === 1 && askedOff === 0, 2_000);
      const second = await service.runOnce(new Date(T + 7 * DAY));
      release(); await slowRun;
      check('W4: a second run while one is going does nothing', second.ran === false && second.reason === 'busy', second);

      onPage = async () => { oxs.apiKey = 'w4-another-account'; };
      const watermark = (await scan()).checkedThrough;
      const keyBefore = oxs.apiKey;
      const unseen = deposit(T + 7 * DAY + HOUR);
      const swapped = await run(T + 8 * DAY);
      onPage = async () => undefined;
      const askedSince = [];
      await withPatched(provider, 'listIncoming', (query) => { askedSince.push(+query.since); return Object.getPrototypeOf(provider).listIncoming.call(provider, query); }, () => run(T + 8 * DAY + MINUTE));
      const scans = await prisma.walletDepositScan.findMany();
      oxs.apiKey = keyBefore;
      check('W4: keys changed while the list is read: the page is not believed and the watermark stays; the other account is read from the start, on its own watermark', /keys changed/.test(swapped.listError ?? '') && scans.length === 2 && scans.some((s) => +s.checkedThrough === +watermark) && askedSince[0] === T - DAY && (await credited(unseen)), { swapped, scans, askedSince });

      // ---- Everything at random, against the invariant.
      const broke = [];
      for (let world = 0; world < (Number(process.env.W4_WORLDS) || 10); world++) {
        await fresh({ start: T });
        pageSize = pick([1, 2, 5, 100]);
        process.env.WALLET_DEPOSIT_CHECK_MAX_PAGES = String(pick([1, 3, 50]));
        onPage = async () => { if (Math.random() < 0.25) throw { message: 'socket hang up' }; };
        const all = [];
        let clock = T;
        for (let step = 0; step < 14; step++) {
          clock += Math.random() * 6 * HOUR;
          for (let i = Math.floor(Math.random() * 4); i > 0; i--) {
            const tx = deposit(clock - Math.random() * 12 * HOUR, Math.random() < 0.3 ? { status: 'queued' } : {}); // some listed late
            if (tx.status === 'queued') tx.settlesAt = clock + Math.random() * 2 * DAY;
            if (Math.random() < 0.2) oxs.getFails.set(tx.id, { message: 'down' });
            else if (Math.random() < 0.3) await openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: tx.id } });
            tx.listedAtClock = clock;
            all.push(tx);
          }
          for (const tx of all) { if (tx.settlesAt < clock) tx.status = 'success'; if (Math.random() < 0.3) oxs.getFails.delete(tx.id); }
          await run(clock);
          const through = +(await scan()).checkedThrough;
          for (const tx of all.filter((t) => t.listedAtClock <= through)) {
            const row = await rowOf(tx);
            if (!(await credited(tx)) && !(row && row.nextLookAt !== null)) broke.push({ world, step, tx: tx.id, status: tx.status, row });
          }
        }
        onPage = async () => undefined;
        oxs.getFails.clear();
        for (const tx of all) tx.status = 'success';
        for (let i = 0; i < 150; i++) { clock += 6 * HOUR; await run(clock); if ((await prisma.missingWalletDeposit.count({ where: { nextLookAt: { not: null } } })) === 0 && (await Promise.all(all.map(credited))).every(Boolean)) break; }
        for (const tx of all) if (!(await credited(tx)) || (await notices(tx)) > 2) broke.push({ world, end: true, tx: tx.id, row: await rowOf(tx) });
      }
      check('W4 invariant: in 10 random worlds (lost webhooks, failing pages and lookups, late listings, pending deposits, any page size and cap), after every run each deposit that was listed at the watermark is credited or still followed; in the end all are credited, once', broke.length === 0, broke.slice(0, 3));

      const closedDue = await outcome(() => prisma.missingWalletDeposit.create({ data: { provider: 'OPENXSWITCH', accountRef: 'x', providerTransactionId: randomUUID(), lastResult: 'x', status: 'CREDITED', nextLookAt: new Date(), closedAt: new Date() } }));
      const openLost = await outcome(() => prisma.missingWalletDeposit.create({ data: { provider: 'OPENXSWITCH', accountRef: 'x', providerTransactionId: randomUUID(), lastResult: 'x' } }));
      check('W4: the database refuses a closed row that is due, and an open one that never is', closedDue.ok === undefined && openLost.ok === undefined, { closedDue, openLost });

      // ---- The job.
      await fresh({ start: T });
      const queue = app.get(h.getQueueToken('reconcile-queue'), { strict: false });
      const viaJob = deposit(T + HOUR);
      const from8 = capturedLogs.length;
      await queue.add('wallet-deposits.check', {});
      await h.waitFor(() => credited(viaJob), 8_000);
      check('W4 job: the check runs from the reconcile queue, and its start and finish are not logged', (await credited(viaJob)) && !capturedLogs.slice(from8).some((line) => /Queue job/.test(line)), capturedLogs.slice(from8));
    } finally {
      await fresh();
    }
  });
}

async function walletFaultChecks(h) {
  const { check, prisma, api, app, dist, withPatched } = h;
  const { explorerTxUrl, CHAIN_SLUGS } = dist('modules/crypto/lib/chains');
  const { formatCryptoTransactionHistoryItem } = dist('modules/crypto/utils/crypto-transaction-history.util');
  const { OpenXSwitchClient } = dist('modules/crypto/wallets/openxswitch/openxswitch-client');
  const { OpenXSwitchProvider } = dist('modules/crypto/wallets/openxswitch/openxswitch.provider');
  const { TradeableAssetService } = dist('services/tradeable-asset/tradeable-asset.service');
  const { indexChains } = dist('modules/crypto/wallets/chain-index');
  const { Prisma } = require('@prisma/client');

  const links = CHAIN_SLUGS.map((chain) => explorerTxUrl(chain, 'HASH'));
  const item = (blockchain, hash) => formatCryptoTransactionHistoryItem({ id: '1', reference: 'r', type: 'DEPOSIT', status: 'success', amount: new Prisma.Decimal(1), tokenSymbol: 'X', tokenName: 'X', tokenTicker: 'X', blockchain, hash, createdAt: new Date() }).explorerUrl;
  check('W4 explorers: each of our chains has its own; a chain we do not know, or no hash, has no link',
    new Set(links.map((url) => new URL(url).hostname)).size === CHAIN_SLUGS.length && links.every((url) => url.startsWith('https://') && url.endsWith('HASH')) && item('BSC', '0x1') === 'https://bscscan.com/tx/0x1' && item('base', '0x1') === 'https://basescan.org/tx/0x1' && item('celo', '0x1') === 'https://celoscan.io/tx/0x1' && item('litecoin', '0x1') === null && item('tron', null) === null, links);

  // A network is matched by what it is, not by how it is written.
  const index = indexChains([{ chain: 'bsc', slug: 'bsc', name: 'BNB Smart Chain' }, { chain: 'tron', slug: 'tron', name: 'Tron' }, { chain: 'twin-a', slug: 'twin-a', name: 'Twin' }, { chain: 'twin-b', slug: 'twin-b', name: 'Twin' }]);
  const assets = (blockchains, over = {}) => new TradeableAssetService({ tradeableAsset: { findFirst: async () => ({ symbol: 'USDT', buyEnabled: true, sellEnabled: true, blockchains: blockchains.map((blockchain) => ({ blockchain })), ...over }) } });
  let lists = 0;
  const chains = { snapshot: async () => { lists++; return index; } };
  const ask = (service, network) => outcome(() => service.assertTradeable('usdt', network, 'buy', chains)).then((r) => r.ok?.chain.blockchain ?? r.message);
  const named = await Promise.all([ask(assets(['bsc']), 'BNB Smart Chain'), ask(assets(['BNB Smart Chain']), 'bsc'), ask(assets(['bsc']), 'tron'), ask(assets(['gone']), 'gone'), ask(assets(['twin-a']), 'Twin')]);
  lists = 0;
  const switchedOff = await ask(assets(['bsc'], { buyEnabled: false }), 'bsc');
  check('W4 networks: a quote and a buy match a network by the sale\'s chain rules: its display name or its slug, either way round; one that is not configured, not listed or ambiguous is refused; a token that is off asks for no list',
    JSON.stringify(named.slice(0, 4)) === JSON.stringify(['bsc', 'BNB Smart Chain', 'USDT on tron is not available to buy.', 'USDT on gone is not available to buy.']) && /more than one network/.test(named[4]) && /not available to buy/.test(switchedOff) && lists === 0, { named, switchedOff, lists });

  // The company's words only for its own clear refusal.
  const estimate = async (error) => (await new OpenXSwitchProvider({ estimateWithdrawFee: async () => { throw error; } }, null).estimateSend({})).reason;
  const body = { message: 'Destination address is not valid' };
  const words = await Promise.all([estimate({ status: 400, message: body }), estimate({ status: 422, message: body }), ...[401, 403, 404, 429, 500, 503].map((status) => estimate({ status, message: body })), estimate({ message: 'timeout of 30000ms exceeded' }), estimate({ status: 400, message: '<html>proxy</html>' }), estimate(new Error('read ECONNRESET')), estimate(undefined)]);
  check('W4 fee estimate: the customer sees the company\'s words only for a 400 or 422 it answered itself', words[0] === body.message && words[1] === body.message && words.slice(2).every((reason) => reason === null), words);

  const who = await h.signUpAndIn('w4maker', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const client = app.get(OpenXSwitchClient, { strict: false });
  const keys = [];
  const create = (answer) => withPatched(client, 'createWallet', async (asked) => { keys.push(asked.idempotencyKey); return answer(); }, () => api('GET', '/crypto/wallets?chain=tron', { token: who.token }));
  const failures = [];
  for (const answer of [() => { throw { message: 'timeout of 30000ms exceeded' }; }, () => { throw { status: 400, message: { message: 'Wallet quota reached' } }; }, () => undefined, () => ({ id: 'w', address: '' })]) failures.push(await create(answer));
  const stored = await prisma.cryptoWallet.count({ where: { userId: who.userId } });
  const then = await create(() => ({ id: `w4-${randomUUID()}`, address: 'TMade', name: 'Tron', protocol: 'TRON', isEvmCompatible: false }));
  check('W4 wallet creation: timed out, refused or answered without an address, it is a 503 in our words and nothing is stored; the next request sends the same key and gets the wallet',
    failures.every((r) => r.status === 503 && /could not set up your wallet/.test(r.body.message)) && stored === 0 && then.body.data?.address === 'TMade' && new Set(keys).size === 1 && keys.length === 5, { failures: failures.map((r) => [r.status, r.body.message]), stored, then: then.body });
}

module.exports = { depositListChecks, depositCheckChecks, walletFaultChecks };
