'use strict';
/**
 * YC4 part A: Yellow Card's real sandbox answers (fixtures/yellowcard-sandbox.2026-12-13.json), replayed through our client:
 * the same status and body come back from a local server, so its parsing, its error rules and its request bodies are
 * checked against what the API does, not against what the docs say. Nothing here can reach Yellow Card.
 */
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { entries } = require('./fixtures/yellowcard-sandbox.2026-12-13.json');

async function yellowCardReplayChecks({ check, dist, Prisma }) {
  const D = (value) => new Prisma.Decimal(value);
  const { YellowCardService } = dist('services/yellowcard/yellowcard.service');
  const { feeConfigBody, quoteBody, receiveBody, sendBody } = dist('services/yellowcard/yellowcard-requests');
  const { channelRows, networkRows } = dist('services/yellowcard-catalog/catalog-rows');

  let next = null;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(next.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(next.answer)); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const service = new YellowCardService({});
  service.connect = async () => ({ environment: 'sandbox', origin: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', secretKey: 's' });
  service.timing = { readTimeoutMs: 2000, orderTimeoutMs: 2000, readRetryDelaysMs: [] };
  const replay = (entry, run) => { next = entry; return run(entry); };
  const named = (pattern, where = () => true) => entries.filter((e) => pattern.test(`${e.method} ${e.path}`) && where(e));

  const person = { customerUid: 'u', name: 'A B', country: 'UG', phone: '+256700000001', email: 'a@b.example', address: null, dateOfBirth: '1990-01-01', idType: 'NATIONAL_ID', idNumber: 'T1' };
  const buyInput = (sequenceId = randomUUID()) => ({ sequenceId, customer: person, country: 'UG', currency: 'UGX', forceAccept: false, localAmount: D(30000), payFrom: { method: 'momo', phone: '+256700000001', networkId: 'n' }, settlement: { walletAddress: 'T', coin: 'USDT', network: 'TRC20' } });
  const saleInput = (sequenceId = randomUUID()) => ({ sequenceId, customer: person, country: 'UG', currency: 'UGX', forceAccept: false, payTo: { method: 'momo', accountName: 'A B', accountNumber: '+256700000001', networkId: 'n' }, settlement: { coin: 'USDT', network: 'TRC20', cryptoAmount: D(20), refundAddress: 'T' } });
  const quoteInput = ({ request: r }) => ({ currency: r.currency, coin: r.coin, network: r.network, channelId: r.channelId, ...(r.transactionType === 'Buy' ? { direction: 'buy', localAmount: D(r.localAmount) } : { direction: 'sell', cryptoAmount: D(r.cryptoAmount ?? 20) }) });

  try {
    // ---- Lists.
    const channels = await replay(named(/channels$/)[0], () => service.channels());
    const networks = await replay(named(/networks$/)[0], () => service.networks());
    const coins = await replay(named(/channels\/crypto$/)[0], () => service.cryptoChannels());
    const account = await replay(named(/account$/)[0], () => service.account());
    const perBranch = named(/networks$/)[0].answer.networks.filter((n) => n.code && typeof n.code === 'object').map((n) => n.id);
    check('YC4 replay: the real channel, network, coin and balance lists are read; a bank with one code per branch has no single code and does not make the list unreadable',
      [channels, networks, coins, account].every((r) => r.kind === 'ok' && r.value.length > 0) && perBranch.length > 0 && perBranch.every((id) => networks.value.find((n) => n.id === id).code === null)
      && channelRows(channels.value).unusable === 0 && networkRows(networks.value).rows.size === networks.value.length, { kinds: [channels.kind, networks.kind, coins.kind, account.kind], perBranch });

    // ---- Fees.
    const fees = named(/fees/);
    const feeResults = [];
    for (const e of fees) feeResults.push([e, await replay(e, () => service.feeConfig({ direction: 'buy', country: 'UG', currency: 'UGX', method: 'momo' }))]);
    const none = feeResults.find(([e]) => e.answer.message === 'no fees configured for input')[1];
    const taken = new Set(fees.filter((e) => e.status === 200).map((e) => e.request.txType));
    check('YC4 replay: the fee request uses the words the API takes (receive, send); "no fees configured" is an answer with no schedule; the old words were a definite refusal',
      feeResults.every(([e, r]) => r.kind === (e.status === 200 ? 'ok' : e.status === 400 ? 'refused' : 'unclear')) && none.value.service === null && none.value.partner === null
      && taken.has(feeConfigBody({ direction: 'buy', country: 'UG', currency: 'UGX', method: 'momo' }).txType) && feeConfigBody({ direction: 'sell', country: 'UG', currency: 'UGX', method: 'momo' }).txType === 'send' && !taken.has('collection') && !taken.has('payment'), feeResults.map(([e, r]) => [e.status, r.kind]));

    // ---- Quotes.
    const quotes = named(/quote$/);
    const quoteResults = [];
    for (const e of quotes) quoteResults.push([e, await replay(e, () => service.quote(quoteInput(e)))]);
    const wrongQuotes = quoteResults.filter(([e, r]) => (e.status === 200 ? r.kind !== 'ok' : e.status === 400 ? !(r.kind === 'refused' && r.refusal.code === e.answer.code) : r.kind !== 'unclear'));
    check(`YC4 replay: ${quotes.length} real quote answers: every price is read, WidgetQuoteValidationError and PaymentValidationError are definite refusals, a 500 is unclear`, quotes.some((e) => e.answer.code === 'WidgetQuoteValidationError') && wrongQuotes.length === 0, wrongQuotes.slice(0, 3));
    const saleQuote = quoteBody({ direction: 'sell', currency: 'UGX', coin: 'USDT', network: 'TRC20', channelId: 'c', cryptoAmount: D(20) });
    check('YC4 replay: a sale is quoted and placed by the crypto amount only', saleQuote.cryptoAmount === 20 && !('localAmount' in saleQuote) && (({ amount, localAmount, settlementInfo }) => amount === undefined && localAmount === undefined && settlementInfo.cryptoAmount === 20)(sendBody(saleInput())));
    const rates = { Buy: new Map(), Sell: new Map() };
    for (const [e, r] of quoteResults) if (r.kind === 'ok') rates[e.request.transactionType].set(e.request.currency, r.value.rate);
    const both = [...rates.Buy.keys()].filter((currency) => rates.Sell.has(currency));
    check('YC4 replay (B230): in every currency quoted both ways a customer pays at least as much local money per dollar to buy as they are paid to sell', both.length >= 8 && both.every((currency) => rates.Buy.get(currency).gte(rates.Sell.get(currency))) && rates.Buy.get('UGX').gt(rates.Sell.get('UGX')), both.map((c) => [c, String(rates.Buy.get(c)), String(rates.Sell.get(c))]));

    // ---- Placing. The recorded requests are the ones the API accepted: ours may hold no field, and no wording, it has not seen.
    const keys = (value, at = '') => Object.entries(value).flatMap(([key, inner]) => (inner && typeof inner === 'object' ? keys(inner, `${at}${key}.`) : [`${at}${key}`]));
    const accepted = (pattern) => new Set(named(pattern, (e) => e.status === 201).flatMap((e) => keys(e.request)));
    const strange = [...keys(receiveBody(buyInput())).filter((k) => !accepted(/POST \/business\/receive$/).has(k)), ...keys(sendBody(saleInput())).filter((k) => !accepted(/POST \/business\/send$/).has(k))];
    check('YC4 replay: our buy and sale bodies hold only fields the API accepted; a customer with no address is sent without one', strange.length === 0 && !('address' in receiveBody(buyInput()).recipient) && !('address' in sendBody(saleInput()).sender), strange);
    const placings = [];
    for (const [side, submit, input] of [['receive', 'submitReceive', buyInput], ['send', 'submitSend', saleInput]]) {
      for (const e of named(new RegExp(`POST /business/${side}$`))) placings.push([e, await replay(e, () => service[submit](input(e.answer.sequenceId)))]);
    }
    const duplicate = (e) => e.answer.message === 'sequenceId already used';
    const wrongPlacings = placings.filter(([e, r]) => (e.status === 201 ? !(r.kind === 'placed' && r.order.status === e.answer.status) : duplicate(e) ? r.reason !== 'possible-duplicate' : e.status === 400 ? r.kind !== 'refused' : r.kind !== 'unclear'));
    check(`YC4 replay: ${placings.length} real answers to placing an order: placed, refused, or unclear; "sequenceId already used" is a possible duplicate, never a refusal, on buys and sales`, placings.filter(([e]) => duplicate(e)).length >= 2 && wrongPlacings.length === 0, wrongPlacings.slice(0, 3));

    // ---- Lookups.
    const lookups = [];
    for (const [side, get, getBySequence] of [['receive', 'getReceive', 'getReceiveBySequenceId'], ['send', 'getSend', 'getSendBySequenceId']]) {
      for (const e of named(new RegExp(`GET /business/${side}/`))) {
        const bySequence = e.path.includes('/sequence-id/');
        const id = e.path.split('/').at(-1);
        lookups.push([side, e, await replay(e, () => service[bySequence ? getBySequence : get](id))]);
      }
    }
    const wrongLookups = lookups.filter(([, e, r]) => (e.status === 404 ? r.kind !== 'not_found' : !(r.kind === 'found' && r.order.status === e.answer.status && r.order.settlementStatus === (e.answer.settlementStatus ?? null) && r.order.errorCode !== 'unrecognised')));
    const last = (side) => new Set(lookups.filter(([s, e]) => s === side && e.status === 200).map(([, , r]) => r.order.status));
    check(`YC4 replay: ${lookups.length} real order answers: every status is one we know, and an unknown sequence id is "not found"`, lookups.some(([, e]) => e.status === 404) && wrongLookups.length === 0, wrongLookups.slice(0, 3).map(([, e, r]) => [e.status, e.answer.status, r]));
    check('YC4 replay: the endings the sandbox showed are all read: a buy settlement_complete, refunded, expired, denied and failed; a sale complete, refunded and refund_failed',
      ['settlement_complete', 'refunded', 'expired', 'denied', 'failed'].every((s) => last('receive').has(s)) && ['complete', 'refunded', 'refund_failed'].every((s) => last('send').has(s)), { buy: [...last('receive')], sale: [...last('send')] });
    const paid = lookups.filter(([side, , r]) => side === 'receive' && r.order?.status === 'complete').map(([, , r]) => r.order.settlementStatus);
    const done = lookups.filter(([side, , r]) => side === 'receive' && r.order?.status === 'settlement_complete').map(([, , r]) => r.order.settlementStatus);
    check('YC4 replay (B232): on a buy `complete` is only the payment, with the crypto still to come; the finished buy says settlement_complete at the top level', paid.length > 0 && !paid.includes('complete') && done.length > 0 && done.every((s) => s === 'complete'), { paid, done });

    // ---- Actions.
    const actions = { accept: ['acceptReceive', 'acceptSend'], deny: ['denyReceive'], cancel: ['cancelReceive'], refund: ['refundReceive'] };
    const acted = [];
    for (const e of named(/POST \/business\/(receive|send)\/.+\/(accept|deny|cancel|refund)$/)) {
      const [, , side, id, action] = e.path.split('/');
      acted.push([e, await replay(e, () => service[actions[action][side === 'send' ? 1 : 0]](id))]);
    }
    const wrongActs = acted.filter(([e, r]) => (e.status === 200 ? r.kind !== 'done' : !(r.kind === 'refused' && r.refusal.code === e.answer.code)));
    check(`YC4 replay: ${acted.length} real answers to accept, deny, cancel and refund; accepting an expired buy is refused with PaymentExpired`, acted.some(([, r]) => r.refusal?.code === 'PaymentExpired') && acted.some(([, r]) => r.refusal?.code === 'PaymentInvalidState') && wrongActs.length === 0, wrongActs);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { yellowCardReplayChecks };
