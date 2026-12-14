'use strict';
/**
 * The WalletProvider interface (D-036): the registry's choice, the rule that only the adapter knows OpenXSwitch, what the
 * adapter makes of its answers, and that nothing about a wallet goes round its own company.
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const outcome = (run) => Promise.resolve().then(run).then((ok) => ({ ok }), (error) => ({ status: error?.status, message: error?.message }));

/** Every import of a wallet company's code from outside its folder and the module that registers it. */
function boundaryBreaches(files) {
  const IMPORT = /(?:from|import|require\()\s*\(?\s*['"]([^'"]+)['"]/g;
  return Object.entries(files)
    .filter(([file]) => !file.includes('crypto/wallets/openxswitch/') && !file.endsWith('crypto/wallets/wallets.module.ts'))
    .flatMap(([file, text]) => [...text.matchAll(IMPORT)].filter(([, target]) => /(^|\/)openxswitch([/.-]|$)/i.test(target)).map(([, target]) => `${file} -> ${target}`));
}

async function walletProviderLogicChecks({ check, dist, ROOT }) {
  const { WalletProviders } = dist('modules/crypto/wallets/wallet-providers.service');
  const { OpenXSwitchProvider } = dist('modules/crypto/wallets/openxswitch/openxswitch.provider');
  const { ProviderRejectedException } = dist('common/errors/provider-rejected.exception');
  const { indexChains, lookupChain, companyChain, compareChains } = dist('modules/crypto/wallets/chain-index');

  // The registry, against a model: any companies in the build, any setting, any stored company.
  const IDS = ['OPENXSWITCH', 'NEW_ONE', 'NEW_TWO', 'NEW_THREE'];
  const wrong = [];
  for (let i = 0; i < 300; i++) {
    const inBuild = IDS.filter(() => Math.random() < 0.6).sort(() => Math.random() - 0.5).map((id) => ({ id }));
    let setting = pick(IDS);
    const registry = new WalletProviders(inBuild, { getRecord: async () => ({ newWalletProvider: setting }) });
    registry.logger = { error() {} };
    for (const stored of IDS) {
      const expected = inBuild.find((p) => p.id === stored);
      const required = await outcome(() => registry.require(stored));
      if (registry.find(stored) !== (expected ?? null) || (expected ? required.ok !== expected : required.status !== 503)) wrong.push({ stored, setting });
    }
    for (let j = 0; j < 2; j++) {
      const expected = inBuild.find((p) => p.id === setting);
      const chosen = await outcome(() => registry.forNewWallets());
      if (expected ? chosen.ok !== expected : chosen.status !== 503) wrong.push({ forNew: setting });
      setting = pick(IDS);
    }
  }
  check('W2 registry: over 300 random builds and settings, a stored company always gets that company or a 503, whatever the setting; a new wallet follows the setting at once', wrong.length === 0, wrong.slice(0, 3));
  const twice = await outcome(() => new WalletProviders([{ id: 'NEW_ONE' }, { id: 'NEW_ONE' }], {}));
  check('W2 registry: two companies under one id stop the app from starting', /under one id/.test(twice.message ?? ''), twice);

  // The boundary, and that the check can fail.
  const files = Object.fromEntries(fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).filter((f) => f.endsWith('.ts')).map((f) => [f, fs.readFileSync(path.join(ROOT, 'src', f), 'utf8')]));
  const breaches = boundaryBreaches(files);
  const caught = boundaryBreaches({
    'a.ts': "import { X } from '../wallets/openxswitch/openxswitch-client';", 'b.ts': "import type { X } from 'src/modules/crypto/wallets/openxswitch/openxswitch.provider';",
    'c.ts': "const x = await import('./openxswitch-types');", 'd.ts': "export { X } from './openxswitch';", 'ok.ts': "import { walletEvents } from './wallet-events';",
  });
  check('W2 boundary: no file outside the adapter (and the module that registers it) imports OpenXSwitch code; a file that did would be caught', breaches.length === 0 && caught.length === 4 && Object.keys(files).length > 200, { breaches, caught });

  // A company whose chain names are not ours: our names stay ours, its own go into its requests.
  const index = indexChains([{ chain: 'bsc', slug: 'BNB_BSC', name: 'BNB Smart Chain' }, { chain: 'ethereum', slug: 'ETH', name: 'Ethereum' }, { chain: 'base', slug: 'BASECHAIN_ETH', name: 'Base' }]);
  const named = {
    request: companyChain(index, 'bsc'), gone: companyChain(index, 'tron'), ours: lookupChain(index, 'BSC').chain?.slug, theirs: lookupChain(index, 'bnb_bsc').chain?.chain, byName: lookupChain(index, 'bnb smart chain').chain?.chain,
    same: compareChains(index, 'bsc', 'BNB_BSC'), other: compareChains(index, 'bsc', 'ETH'), clash: lookupChain(indexChains([{ chain: 'bsc', slug: 'A', name: 'A' }, { chain: 'bsc', slug: 'B', name: 'B' }]), 'bsc').kind,
  };
  check('W2 chains: a company with its own chain names is asked by them and read back into ours; two of its chains mapped to one of ours are ambiguous',
    JSON.stringify(named) === JSON.stringify({ request: 'BNB_BSC', gone: 'tron', ours: 'BNB_BSC', theirs: 'bsc', byName: 'bsc', same: 'same', other: 'different', clash: 'ambiguous' }), named);

  // What a send's answer means: only a definite refusal may ever release a hold.
  const order = { idempotencyKey: 'k', refId: 'r', accountRef: 'a', walletId: 'w', token: 'USDT', chain: 'tron', address: 'T', amount: '1' };
  const sendWith = (withdrawCrypto) => new OpenXSwitchProvider({ withdrawCrypto }, null).send(order);
  const body = { message: 'Insufficient balance on wallet' };
  const CASES = [
    ['accepted', async () => ({ id: 'tx', totalFee: { formatted: '0.1' } })], ['unclear', async () => undefined],
    ['unclear', async () => { throw new Error('timeout of 30000ms exceeded'); }], ['unclear', async () => { throw undefined; }], ['unclear', async () => { throw { message: 'socket hang up' }; }],
    ['refused', async () => { throw new ProviderRejectedException('no key'); }], ['refused', async () => { throw { status: 429, message: 'slow down' }; }],
    ...[400, 401, 403, 404, 422].map((status) => ['refused', async () => { throw { status, message: body }; }]),
    ...[400, 401, 404].map((status) => ['unclear', async () => { throw { status, message: '<html>proxy</html>' }; }]),
    ...[408, 409, 425, 500, 502, 503, 504, 200, 302].map((status) => ['unclear', async () => { throw { status, message: body }; }]),
  ];
  const misread = [];
  for (const [expected, answer] of CASES) { const got = await sendWith(answer); if (got.kind !== expected) misread.push({ expected, got: got.kind, answer: String(answer) }); }
  const shown = await Promise.all([400, 422, 401, 403].map(async (status) => (await sendWith(async () => { throw { status, message: body }; })).refusal.message));
  check('W2 adapter: only a definite refusal is `refused`; timeouts, 5xx, 408, 409, 425, a proxy\'s page and an empty answer are `unclear`; the customer sees its reason for a 400 or 422 only',
    misread.length === 0 && shown[0] === body.message && shown[1] === body.message && shown[2] === shown[3] && !shown[2].includes('Insufficient'), { misread, shown });

  // "No record" names the account that said it, and is not said when the keys changed under the question.
  const lookups = async (refs, listed) => {
    const answers = [...refs];
    return new OpenXSwitchProvider({ accountFingerprint: async () => answers.shift(), listOutgoingTransactionsByRef: async () => listed }, null).findSend({ transactionId: null, idempotencyKey: 'k', refId: 'r', walletId: 'w', token: 'USDT' });
  };
  const none = await lookups(['acc-1', 'acc-1'], []);
  const rotated = await lookups(['acc-1', 'acc-2'], []);
  const others = await lookups(['acc-1', 'acc-1'], [{ id: 't', txType: 'outgoing', tokenSymbol: 'USDT', amount: { formatted: '1' }, idempotencyKey: 'not-ours' }]);
  check('W2 adapter: "no record" comes with the account that answered, and is unclear when the keys changed meanwhile or the list held something else',
    none.kind === 'none' && none.accountRef === 'acc-1' && rotated.kind === 'unclear' && others.kind === 'unclear', { none, rotated, others });

  // listIncoming: every deposit since a time, however the pages fall, also when new ones arrive between pages.
  const day = 86_400_000;
  const lost = [];
  for (let round = 0; round < 40; round++) {
    const now = Date.UTC(2026, 5, 1);
    const tx = (age) => ({ id: randomUUID(), txType: 'incoming', status: 'success', tokenSymbol: 'USDT', amount: { formatted: '1' }, createdAt: new Date(now - age).toISOString() });
    let all = Array.from({ length: Math.floor(Math.random() * 700) }, () => tx(Math.random() * 20 * day)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const since = new Date(now - Math.random() * 20 * day);
    const expected = all.filter((t) => new Date(t.createdAt) >= since).map((t) => t.id);
    const provider = new OpenXSwitchProvider({ listIncomingTransactions: async ({ pageNo, pageLimit }) => {
      const data = all.slice((pageNo - 1) * pageLimit, pageNo * pageLimit);
      if (Math.random() < 0.5) all = [tx(0), ...all];
      return { data, pageNo };
    } }, null);
    const seen = new Set(); let cursor = null; let pages = 0;
    do { const page = await provider.listIncoming({ since, cursor }); page.transactions.forEach((t) => seen.add(t.id)); cursor = page.next; pages++; } while (cursor !== null && pages < 50);
    if (cursor !== null || expected.some((id) => !seen.has(id))) lost.push({ round, expected: expected.length, seen: seen.size });
  }
  const asPage = (answer) => outcome(() => new OpenXSwitchProvider({ listIncomingTransactions: async () => answer }, null).listIncoming({ since: new Date(0), cursor: '2:0123456789abcdef' }));
  const garbled = await asPage({ data: [{ id: 'x' }], pageNo: 2 });
  check('W2 listIncoming: over 40 random ledgers, with deposits arriving between pages, none since the given time is missed; an unreadable one is returned with its id, and a wrong page or no list throws',
    lost.length === 0 && garbled.ok?.unreadable.length === 1 && garbled.ok.unreadable[0].id === 'x' && garbled.ok.next.startsWith('3:') && /another page/.test((await asPage({ data: [], pageNo: 1 })).message ?? '') && /no incoming/.test((await asPage({})).message ?? ''), { lost, garbled });
}

/**
 * The app with its OpenXSwitch adapter replaced by another company's behind the same id. If anything asked OpenXSwitch
 * directly, the calls on its HTTP client would show it.
 */
async function walletProviderChecks(h) {
  const { check, prisma, api, app, dist, PIN, resetLimits, openxswitchWebhook, withPatched } = h;
  const { WalletProviders } = dist('modules/crypto/wallets/wallet-providers.service');
  const { OpenXSwitchClient } = dist('modules/crypto/wallets/openxswitch/openxswitch-client');
  const { WithdrawalReconcilerService } = dist('modules/reconciliation/withdrawal-reconciler.service');
  const { CryptoBalanceConsumer } = dist('queue/crypto-balance.consumer');
  const { ProviderRejectedException } = dist('common/errors/provider-rejected.exception');
  const { indexChains, lookupChain } = dist('modules/crypto/wallets/chain-index');
  const { Prisma } = require('@prisma/client');
  const D = (value) => new Prisma.Decimal(value);
  const registry = app.get(WalletProviders, { strict: false });
  const real = registry.byId;
  const http = app.get(OpenXSwitchClient, { strict: false }).http;

  const index = indexChains([{ chain: 'tron', slug: 'TRX_MAIN', name: 'Tron' }]);
  const asked = [];
  const txs = new Map();
  let sendAnswer = () => ({ kind: 'accepted', transactionId: `new-${randomUUID()}`, hash: null, environment: undefined, network: undefined, fee: D('0.5'), raw: { from: 'new' } });
  let balance = '100';
  let found = { kind: 'unclear', reason: 'not-set' };
  const company = {
    id: 'OPENXSWITCH', name: 'New Company',
    chains: { supportedTokens: async () => [{ symbol: 'USDT', blockchains: [{ slug: 'tron', name: 'Tron' }] }], resolve: async (text) => lookupChain(index, text), snapshot: async () => index, requestRefresh() {} },
    accountRef: async () => 'new-account',
    createAddress: async (request) => { asked.push(['createAddress', request.chain]); return { walletId: `new-wallet-${randomUUID()}`, address: `TNew${randomUUID().slice(0, 8)}`, name: 'Tron', protocol: 'TRON', isEvmCompatible: false }; },
    tokenBalances: async (query) => { asked.push(['tokenBalances', query.chain]); return [{ symbol: 'USDT', chain: 'TRX_MAIN', balance: D(balance), updatedAt: new Date() }]; },
    estimateSend: async (query) => { asked.push(['estimateSend', query.chain]); return { kind: 'estimate', bearer: 'recipient', fee: '0.5', feeInUsd: '0.5', feeToken: 'USDT' }; },
    send: async (order) => { asked.push(['send', order.chain, order.idempotencyKey, order.accountRef]); return sendAnswer(order); },
    findSend: async (query) => { asked.push(['findSend', query.idempotencyKey]); return found; },
    fetchTransaction: async (id) => txs.get(id) ?? null,
    readWebhook: (body) => ({ kind: 'transaction', transactionId: body.params.id }),
    listIncoming: async () => ({ transactions: [], unreadable: [], next: null }),
  };
  const deposit = (walletId, over = {}) => ({ id: `new-${randomUUID()}`, idempotencyKey: null, status: 'success', rawStatus: 'COMPLETED', outgoing: false, walletId, chain: 'TRX_MAIN', tokenName: 'Tether', tokenSymbol: 'USDT', tokenTicker: null, tokenAddress: null, isNative: false, decimals: 6, protocol: null, environment: null, network: null, amount: D('100'), totalAmount: null, totalFee: null, fromAddress: null, toAddress: null, note: null, txHash: '0xnew', confirmation: null, confirmedAt: new Date(), raw: {}, ...over });

  let strayCalls = 0;
  const stray = async () => { strayCalls++; throw new Error('OpenXSwitch was asked directly'); };
  await withPatched(http, 'get', stray, () => withPatched(http, 'post', stray, async () => {
    registry.byId = new Map([['OPENXSWITCH', company]]);
    try {
      const eve = await h.signUpAndIn('w2eve', 'ng_ngn', { verifiedAs: 'E2E Tester' });
      const hook = (tx) => { txs.set(tx.id, tx); return openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: tx.id } }); };
      const wallet = (await api('GET', '/crypto/wallets?chain=Tron', { token: eve.token })).body.data;
      const credited = await hook(deposit(wallet.walletId));
      const withdraw = async (amount) => { await resetLimits(); return api('POST', '/crypto/withdraw', { token: eve.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount, pin: PIN } }); };
      const fee = await api('GET', '/crypto/withdraw/estimate-fee?token=USDT&chain=tron&address=T1&amount=5', { token: eve.token });
      const sent = await withdraw('10');
      const rows = () => prisma.cryptoTransaction.findMany({ where: { userId: eve.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'asc' } });
      const held = async () => (await rows()).filter((r) => r.status === 'pending').reduce((sum, r) => sum.plus(r.amount), D(0)).toString();
      check('W2 companies: a wallet, its address, a deposit, the fee and a withdrawal all go to the company behind the wallet, by its own chain name; our rows keep ours',
        wallet.chain === 'tron' && credited.status === 200 && fee.status === 200 && sent.status === 201 && ['createAddress', 'tokenBalances', 'estimateSend', 'send'].every((name) => asked.some(([call, chain]) => call === name && chain === 'TRX_MAIN'))
          && (await rows())[0].blockchain === 'tron' && (await rows())[0].providerAccount === 'new-account', { wallet, credited: credited.body, fee: fee.body, sent: sent.body, asked });

      // The hold, for each answer a company can give.
      const before = await held();
      sendAnswer = () => ({ kind: 'unclear', error: new Error('lost') });
      const unclear = await withdraw('10'); const afterUnclear = await held();
      sendAnswer = () => { throw new Error('adapter bug'); };
      const threw = await withdraw('10'); const afterThrow = await held();
      sendAnswer = () => ({ kind: 'refused', refusal: new ProviderRejectedException('Not enough gas'), error: new Error('x') });
      const refused = await withdraw('10'); const afterRefused = await held();
      sendAnswer = () => ({ kind: 'something-new' });
      const odd = await withdraw('10'); const afterOdd = await held();
      check('W2 companies: an unclear answer, an adapter that throws and an answer we do not know all keep the hold; only a definite refusal releases it',
        before === '10' && unclear.status === 201 && afterUnclear === '20' && threw.status === 201 && afterThrow === '30' && refused.status === 400 && refused.body.message === 'Not enough gas' && afterRefused === '30' && odd.status === 201 && afterOdd === '40',
        { before, afterUnclear, afterThrow, refused: refused.body, afterRefused, afterOdd });

      const lastRow = (await rows()).at(-1);
      const reconciler = app.get(WithdrawalReconcilerService, { strict: false });
      const look = async () => reconciler.reconcileCryptoRow(await prisma.cryptoTransaction.findUniqueOrThrow({ where: { id: lastRow.id }, include: { cryptoWallet: true } }), new Date(Date.now() + 30 * 86_400_000), { notFoundAfterMs: 86_400_000 });
      found = { kind: 'none', accountRef: 'another-account' };
      const otherAccount = await look();
      registry.byId = new Map();
      const noCompany = await look();
      const noSend = await withdraw('1');
      registry.byId = new Map([['OPENXSWITCH', company]]);
      const stillHeld = await held();
      balance = '90';
      found = { kind: 'found', transaction: deposit(wallet.walletId, { id: 'new-found', outgoing: true, idempotencyKey: lastRow.id, amount: D('10') }) };
      const settled = await look();
      check('W2 companies: the reconciler asks the withdrawal\'s own company: another account\'s "no record" goes to a person, a company missing from this build keeps the hold (and a new send is refused before one is made), its verified success settles',
        otherAccount.reason === 'provider-account-changed' && noCompany.kind === 'retry' && /not-in-this-build/.test(noCompany.detail) && noSend.status === 503 && stillHeld === '40' && settled.action === 'completed' && (await held()) === '30', { otherAccount, noCompany, noSend: noSend.body, stillHeld, settled });

      const refreshed = await app.get(CryptoBalanceConsumer, { strict: false }).refresh({ data: { cryptoTransactionId: (await prisma.cryptoTransaction.findFirstOrThrow({ where: { userId: eve.userId, type: 'DEPOSIT' } })).id } });
      check('W2 companies: through all of it, the balance job included, OpenXSwitch itself was never asked', refreshed === 'saved' && strayCalls === 0, { refreshed, strayCalls });
    } finally {
      registry.byId = real;
    }
  }));

  const settings = await prisma.platformSetting.findUniqueOrThrow({ where: { key: 'default' } });
  check('W2 companies: the setting for new wallets starts as OpenXSwitch', settings.newWalletProvider === 'OPENXSWITCH', settings.newWalletProvider);
}

module.exports = { walletProviderLogicChecks, walletProviderChecks };
