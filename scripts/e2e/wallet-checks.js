'use strict';
/**
 * Wallets that belong to a company (D-036): our chain names, the keys that may never change, one active wallet per
 * customer and chain, and what a customer with an old and a new wallet can see, receive and send.
 */
const { randomUUID } = require('node:crypto');

/** What commit ca62210 sent OpenXSwitch for these customers and chains. Another key would make a second wallet there. */
const KEYS_OF_CA62210 = [
  ['0198c5a1-7b3e-7c11-8a5f-2d4e6f809a1b', 'tron', 'b8967ae3-5e0c-5a49-9ff6-ae9983acf8bb'],
  ['0198c5a1-7b3e-7c11-8a5f-2d4e6f809a1b', ' BSC ', '6ad89790-5bb8-5b58-b399-7bd7ade454d3'],
  ['6f1b2c3d-4e5f-4a6b-9c8d-7e6f5a4b3c2d', 'ethereum-mainnet', '498ba6a7-e7c9-53c6-840e-66e5520416c5'],
];
/** The two network maps of ca62210, before they were keyed by our chains. */
const QUIDAX_OF_CA62210 = {
  eth: 'ERC20', ethereum: 'ERC20', bsc: 'BEP20', bnb_smart_chain: 'BEP20', tron: 'TRC20', trx: 'TRC20', polygon: 'POLYGON', matic: 'POLYGON', sol: 'SOLANA', solana: 'SOLANA',
  btc: 'BITCOIN', bitcoin: 'BITCOIN', base: 'BASE', avax: 'AVALANCHE', avalanche: 'AVALANCHE', ton: 'TON', celo: 'CELO',
};
const YELLOW_CARD_OF_CA62210 = {
  tron: 'TRC20', trx: 'TRC20', eth: 'ERC20', ethereum: 'ERC20', base: 'BASE', polygon: 'POLYGON', matic: 'POLYGON', sol: 'SOL', solana: 'SOL', celo: 'CELO', avax: 'AVAX', avalanche: 'AVAX',
};
const NOT_TRADED = ['', ' ', 'tron-mainnet', 'ethereum-sepolia', 'bsc-bep20', 'bnb smart chain', 'lisk', 'constructor', '__proto__', 'tro', 'trons'];

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const respell = (text) => `${pick(['', ' ', '  '])}${[...text].map((c) => (Math.random() < 0.5 ? c.toUpperCase() : c)).join('')}${pick(['', ' '])}`;

/** Pure checks: no database. */
function walletLogicChecks({ check, dist, quidax }) {
  const { walletIdempotencyKey, depositLockKey, suspenseProvider } = dist('modules/crypto/lib/wallet-provider-keys');
  const { CHAIN_SLUGS, knownChain } = dist('modules/crypto/lib/chains');
  const { QuidaxNetwork } = dist('services/quidax/quidax.interfaces');
  const { yellowCardNetwork } = dist('services/yellowcard/yellowcard-networks');

  const keys = KEYS_OF_CA62210.map(([userId, chain]) => walletIdempotencyKey('OPENXSWITCH', userId, chain));
  check('W1: an OpenXSwitch wallet\'s idempotency key, its deposit lock and its suspense name are byte for byte those of ca62210',
    KEYS_OF_CA62210.every(([, , was], i) => was === keys[i]) && depositLockKey('OPENXSWITCH', 'tx-1') === 'oxs-deposit:tx-1' && suspenseProvider('OPENXSWITCH') === 'openXSwitch', keys);
  const made = new Set();
  const people = Array.from({ length: 50 }, () => randomUUID());
  for (const provider of ['OPENXSWITCH', 'NEW_ONE', 'NEW_TWO']) for (const userId of people) for (const chain of CHAIN_SLUGS) made.add(walletIdempotencyKey(provider, userId, chain));
  const names = ['OPENXSWITCH', 'NEW_ONE', 'NEW_TWO'].flatMap((provider) => [depositLockKey(provider, 'same-id'), suspenseProvider(provider)]);
  check('W1: no two companies ever share a key, a deposit lock or a suspense name (50 customers, every chain, 3 companies)', made.size === 3 * 50 * CHAIN_SLUGS.length && new Set(names).size === names.length, { made: made.size, names });

  const networkOf = (chain) => { try { return quidax.resolveNetwork(chain); } catch (error) { return error.getStatus() === 400 ? null : error; } };
  const wrong = [];
  for (let i = 0; i < 400; i++) {
    const chain = pick(Object.keys(QUIDAX_OF_CA62210));
    const text = respell(chain);
    if (networkOf(text) !== QuidaxNetwork[QUIDAX_OF_CA62210[chain]] || yellowCardNetwork(text) !== (YELLOW_CARD_OF_CA62210[chain] ?? null)) wrong.push(text);
  }
  for (const chain of NOT_TRADED) if (knownChain(chain) !== null || networkOf(chain) !== null || yellowCardNetwork(chain) !== null) wrong.push(chain);
  check('W1: keyed by our chains, Quidax and Yellow Card trade exactly the spellings they did at ca62210, on the same networks, and nothing else', wrong.length === 0 && CHAIN_SLUGS.length === 10, wrong.slice(0, 5));
}

/** Against the database and the API, with OpenXSwitch stubbed. */
async function walletChecks(h) {
  const { check, prisma, api, dist, PIN, oxs, resetLimits, openxswitchWebhook } = h;
  const { findActiveWallet } = dist('modules/crypto/lib/active-wallet');
  const { cryptoRow } = dist('modules/admin/transactions/transaction-rows');
  const refusedBy = (run) => run.then(() => null, (error) => String(error?.meta?.driverAdapterError?.cause?.constraint?.fields ?? error?.meta?.constraint ?? error.message));
  const walletFor = (userId, chain, status, walletId = randomUUID()) => prisma.cryptoWallet.create({ data: { userId, refId: 'r', walletId, chain, protocol: 'TRON', address: `T${randomUUID().replace(/-/g, '')}`, status } });

  // The rule, against a model: any mix of wallets, in any order.
  const people = await Promise.all(['w1ann', 'w1ben', 'w1cas'].map((name) => h.signUpAndIn(name, 'ng_ngn', { verifiedAs: 'E2E Tester' })));
  const model = new Map(); // customer and chain -> the active wallet's id
  const broken = [];
  for (let i = 0; i < 150; i++) {
    const { userId } = pick(people);
    const chain = pick(['tron', 'bsc', 'eth']);
    const slot = `${userId} ${chain}`;
    const active = model.get(slot);
    const act = pick(['add active', 'add active', 'add receiving', 'retire', 'replace']);
    if (act === 'add active') {
      const made = await walletFor(userId, chain, 'ACTIVE').catch((error) => error.code);
      if (active ? made !== 'P2002' : !made.id) broken.push({ i, act, made });
      if (!active) model.set(slot, made.id);
    } else if (act === 'add receiving') {
      await walletFor(userId, chain, 'RECEIVE_ONLY');
    } else if (active) {
      await prisma.cryptoWallet.update({ where: { id: active }, data: { status: 'RECEIVE_ONLY' } });
      model.delete(slot);
      if (act === 'replace') model.set(slot, (await walletFor(userId, chain, 'ACTIVE')).id);
    }
    const found = await findActiveWallet(prisma, userId, respell(chain));
    if ((found?.id ?? null) !== (model.get(slot) ?? null)) broken.push({ i, act, found: found?.id, expected: model.get(slot) });
  }
  const rows = await prisma.cryptoWallet.groupBy({ by: ['status'], where: { userId: { in: people.map((p) => p.userId) } }, _count: true });
  check('W1: over 150 random steps (adding, retiring and replacing wallets of 3 customers on 3 chains) the active wallet is always the one expected, and a second active one is always refused', broken.length === 0 && rows.length === 2, { broken: broken.slice(0, 3), rows });

  // The unique rules.
  const [ann, ben] = people;
  const shared = randomUUID();
  await walletFor(ann.userId, 'celo', 'ACTIVE', shared);
  const sameAddressOtherChain = await walletFor(ann.userId, 'ton', 'ACTIVE', shared).then((row) => Boolean(row.id), () => false);
  const stolen = await refusedBy(walletFor(ben.userId, 'celo', 'ACTIVE', shared));
  check('W1: one provider wallet is one row per chain: the same one on another chain is fine, the same one and chain for another customer is refused', sameAddressOtherChain && /wallet_id/.test(stolen ?? ''), { sameAddressOtherChain, stolen });

  // A customer with an old wallet and a new one on Tron.
  const dee = await h.signUpAndIn('w1dee', 'ng_ngn', { verifiedAs: 'E2E Tester' });
  const old = await walletFor(dee.userId, 'tron', 'RECEIVE_ONLY');
  const asset = (wallet, balance) => prisma.cryptoWalletAsset.create({ data: { userId: dee.userId, cryptoWalletId: wallet.id, ticker: 'USDT-tron', tokenName: 'Tether', tokenSymbol: 'USDT', chain: 'tron', decimals: 6, balance, balanceAsOf: new Date('2026-01-01T00:00:00Z') } });
  await asset(old, '70');
  const get = (path) => api('GET', path, { token: dee.token });
  const withdraw = async (amount) => { await resetLimits(); return api('POST', '/crypto/withdraw', { token: dee.token, body: { idempotencyKey: randomUUID(), token: 'USDT', chain: 'tron', address: 'TDestination', amount, pin: PIN } }); };
  const onlyOld = { assets: await get('/crypto/withdraw/assets'), sent: await withdraw('5'), fee: await get('/crypto/withdraw/estimate-fee?token=USDT&chain=tron&address=T1&amount=5') };
  check('W1: a wallet that only receives is never sent from: its coins are not offered, a withdrawal and a fee estimate find no wallet', onlyOld.assets.body.data.length === 0 && onlyOld.sent.status === 400 && onlyOld.sent.body.message === 'Wallet not found' && onlyOld.fee.status === 400, onlyOld);

  const given = await get('/crypto/wallets?chain=tron');
  const active = await findActiveWallet(prisma, dee.userId, 'tron');
  check('W1: asking for an address then makes a new active wallet, and the old one is never given out', given.status === 201 && given.body.data.id === active.id && active.id !== old.id, given.body);
  await asset(active, '30');
  const [portfolio, offered] = [await get('/crypto/assets'), await get('/crypto/withdraw/assets')];
  check('W1: with coins on both, the portfolio counts both (100) and the withdrawal screen offers what can be sent (30, once)',
    portfolio.body.data.assets.length === 1 && portfolio.body.data.assets[0].balance === '100' && JSON.stringify(offered.body.data.map((t) => t.blockchains.map((b) => b.balance))) === '[["30"]]', { portfolio: portfolio.body, offered: offered.body });
  const tooMuch = await withdraw('31');
  const calls = oxs.withdrawCalls.length;
  const sent = await withdraw('25');
  const row = await prisma.cryptoTransaction.findFirst({ where: { userId: dee.userId, type: 'WITHDRAW' }, orderBy: { createdAt: 'desc' } });
  check('W1: a withdrawal can spend only the active wallet\'s coins and leaves from it', tooMuch.status === 400 && sent.status === 201 && oxs.withdrawCalls.length === calls + 1 && oxs.withdrawCalls.at(-1).walletId === active.walletId && row.cryptoWalletId === active.id && row.provider === 'OPENXSWITCH', { tooMuch: tooMuch.body, sent: sent.body });

  const deposit = { id: randomUUID(), refId: 'r', walletId: old.walletId, txType: 'incoming', status: 'success', tokenSymbol: 'USDT', tokenName: 'Tether', decimals: 6, blockchain: 'tron', amount: { formatted: '12' }, txHash: '0xold', confirmedAt: '2026-06-21T18:24:28.849Z' };
  oxs.ledger.push(deposit);
  oxs.balances.push({ walletId: old.walletId, token: { symbol: 'USDT', blockchain: 'tron', decimals: 6 }, amount: { formatted: '82', raw: '1' }, createdAt: '2026-06-21T18:24:28.849Z', updatedAt: '2026-06-21T18:24:28.849Z' });
  const credited = await openxswitchWebhook({ requestId: '', method: 'wallets:deposit.success', params: { id: deposit.id } });
  const depositRow = await prisma.cryptoTransaction.findFirst({ where: { provider: 'OPENXSWITCH', providerTransactionId: deposit.id } });
  const after = await get('/crypto/assets');
  check('W1: a deposit to the old address is still credited, to the old wallet', credited.status === 200 && depositRow?.cryptoWalletId === old.id && depositRow.status === 'success' && after.body.data.assets[0].balance === '112', { credited: credited.body, assets: after.body.data.assets });

  const { AdminCustomersService } = dist('modules/admin/customers/admin-customers.service');
  const seen = await h.app.get(AdminCustomersService, { strict: false }).get(dee.userId);
  check('W1: the admin sees one balance for the token and network, both wallets together', JSON.stringify(seen.cryptoBalances) === JSON.stringify([{ token: 'USDT', network: 'tron', balance: '112' }]), seen.cryptoBalances);
  const shown = cryptoRow({ ...row, user: { id: dee.userId, fullName: 'x', username: null } });
  check('W1: the admin names the company stored on the transaction', shown.provider === 'OpenXSwitch', shown);
}

module.exports = { walletLogicChecks, walletChecks };
