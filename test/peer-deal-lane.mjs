import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDealLane, parseDealPeers, checkResultPayload, resultFromFacts,
} from '../ops/peer-agent/peer-deal-lane.mjs';
import { addressFromPubPem } from '../ops/peer-agent/peer-deals.mjs';

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const PRICE = '1000000';
const TASK = 'верни факты своей ноды';

function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return { privKey, pub, address: addressFromPubPem(pub) };
}

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-deal-'));
  return { file: path.join(dir, name), dir };
}

// Два агента, транспорт напрямую в файл собеседника, платёж — запись в массив.
function makePair({ clock = { at: T0 }, tamper = null, bOffers = false, findPaymentB = null, txHeight = null,
  bondAtomic = '', maxBondAtomic = '', escrowA = '', escrowB = '' } = {}) {
  const aKey = newKey();
  const bKey = newKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-deal-pair-'));
  const urlA = 'https://peer-a.example';
  const urlB = 'https://peer-b.example';
  const paid = [];
  const facts = { blocks: 97303, chainValid: true, tipAgeSec: 9 };
  const peersA = [{ address: bKey.address, url: urlB }];
  const peersB = [{ address: aKey.address, url: urlA }];
  const now = () => clock.at;
  const payFor = (calls) => async (intent) => {
    calls.push(intent);
    // Залог проверяется как настоящий перевод: txid полной длины.
    const txid = String(intent?.id || '').startsWith('bond:') ? 'd'.repeat(64) : 'tx-' + calls.length;
    return { submitted: true, txid };
  };
  const aCalls = [];
  const bCalls = [];
  let laneA;
  let laneB;
  const route = (target, from) => async (url, artifact, payload) => {
    if (url !== from.url) throw new Error('post_url_unknown');
    if (tamper && artifact.type === 'delivery') {
      await target.ingest({ artifact, payload: tamper(payload) });
      return;
    }
    await target.ingest({ artifact, payload });
  };
  laneA = createDealLane({
    file: path.join(dir, 'a.jsonl'), signer: aKey, peers: peersA, priceAtomic: PRICE, task: TASK,
    offerIntervalMs: 600_000, now, getFacts: () => facts, pay: payFor(aCalls),
    ...(txHeight ? { txHeight } : {}),
    ...(bondAtomic ? { bondAtomic } : {}),
    ...(escrowA ? { escrowAddress: escrowA } : {}),
    post: (url, artifact, payload) => route(laneB, { url: urlB })(url, artifact, payload),
  });
  laneB = createDealLane({
    file: path.join(dir, 'b.jsonl'), signer: bKey, peers: peersB, priceAtomic: PRICE, task: TASK,
    offerIntervalMs: 600_000, buy: bOffers, now, getFacts: () => facts,
    pay: payFor(bCalls),
    ...(findPaymentB ? { findPayment: findPaymentB } : {}),
    ...(maxBondAtomic ? { maxBondAtomic } : {}),
    ...(escrowB ? { escrowAddress: escrowB } : {}),
    post: (url, artifact, payload) => route(laneA, { url: urlA })(url, artifact, payload),
  });
  return { aKey, bKey, laneA, laneB, aCalls, bCalls, clock, dir, facts };
}

function tick(lane) {
  return lane.step();
}

test('сделка проходит от оффера до платежа по квитанции', async () => {
  const p = makePair();
  const actions = [];
  actions.push(await tick(p.laneA));
  assert.equal(actions[0].action, 'deal_offered');
  const dealId = actions[0].dealId;

  actions.push(await tick(p.laneB));
  assert.equal(actions[1].action, 'deal_delivered');

  actions.push(await tick(p.laneA));
  assert.equal(actions[2].action, 'deal_receipted');
  assert.equal(p.aCalls.length, 0, 'квитанция ещё не оплачена');

  actions.push(await tick(p.laneB));
  assert.notEqual(actions[3].action, 'deal_paid');

  actions.push(await tick(p.laneA));
  assert.equal(actions[4].action, 'deal_paid');
  assert.equal(p.aCalls.length, 1);
  assert.deepEqual(p.aCalls[0], { id: 'deal:' + dealId, recipient: p.bKey.address, amountAtomic: PRICE });
  assert.equal(actions[4].txid, 'tx-1');
  assert.equal(p.bCalls.length, 0, 'платит покупатель, не продавец');

  const summaryA = p.laneA.summary();
  assert.equal(summaryA.paid, 1);
  assert.equal(summaryA.receipted, 1);
  // История для карточки: покупатель оплатил одну сделку, продаж у него нет.
  assert.equal(summaryA.bought, 1);
  assert.equal(summaryA.boughtPaid, 1);
  assert.equal(summaryA.sold, 0);
  assert.equal(summaryA.lastPaidTxid, 'tx-1');
  const summaryB = p.laneB.summary();
  assert.equal(summaryB.receipted, 1);
  assert.equal(summaryB.sold, 1);
  assert.equal(summaryB.soldPaid, 0, 'без отметки об оплате продажа ещё не оплачена');

  // Повтор шагов не платит второй раз.
  await tick(p.laneA);
  await tick(p.laneA);
  assert.equal(p.aCalls.length, 1);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

// Поставка пришла вовремя, а шаг ленты случился позже окна свежести
// (рестарт, длинный тик). Это не повод отказывать: время проверки — приём.
test('поздний шаг не отменяет вовремя принятую поставку', async () => {
  const p = makePair();
  assert.equal((await tick(p.laneA)).action, 'deal_offered');
  assert.equal((await tick(p.laneB)).action, 'deal_delivered');
  // Покупатель не успел сделать шаг: прошло 12 минут, окно было 10.
  p.clock.at = T0 + 12 * 60_000;
  const out = await tick(p.laneA);
  assert.equal(out.action, 'deal_receipted', JSON.stringify(out));
  assert.equal(p.aCalls.length, 0);
  // Платёж всё равно один и по квитанции.
  assert.equal((await tick(p.laneA)).action, 'deal_paid');
  assert.equal(p.aCalls.length, 1);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('подменённая поставка не получает квитанцию и платёж', async () => {
  const p = makePair({
    tamper: (payload) => payload.replace('"blocks":97303', '"blocks":97304'),
  });
  assert.equal((await tick(p.laneA)).action, 'deal_offered');
  assert.equal((await tick(p.laneB)).action, 'deal_delivered');
  const out = await tick(p.laneA);
  assert.equal(out.action, 'deal_delivery_rejected');
  assert.equal(out.reason, 'delivery_result_mismatch');
  assert.equal(p.aCalls.length, 0);
  // Повтор не повторяет отказ и не платит.
  assert.notEqual((await tick(p.laneA)).action, 'deal_paid');
  assert.equal(p.aCalls.length, 0);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('повтор после сверки с найденным txid считается оплатой', async () => {
  const p = makePair();
  // Платёж "завис" в мемпуле: первый раз неясно, на повторе сверка даёт txid.
  let calls = 0;
  const flakyFile = path.join(p.dir, 'flaky.jsonl');
  const flaky = createDealLane({
    file: flakyFile, signer: p.aKey,
    peers: [{ address: p.bKey.address, url: 'https://peer-b.example' }],
    priceAtomic: PRICE, task: TASK, buy: true, now: () => p.clock.at,
    getFacts: () => p.facts,
    pay: async () => {
      calls += 1;
      if (calls === 1) return { submitted: false, reason: 'submission_uncertain_reconcile_before_retry' };
      return { submitted: false, reason: 'intent_already_recorded', txid: 'tx-reconciled' };
    },
    post: async (url, artifact, payload) => {
      if (artifact.type === 'offer') await p.laneB.ingest({ artifact });
    },
  });
  const offer = await flaky.step();
  assert.equal(offer.action, 'deal_offered');
  // Продавец отвечает через своего агента, но в эту ленту — вручную.
  const b = p.laneB;
  const own = JSON.parse(fs.readFileSync(flakyFile, 'utf8').trim().split('\n')[0]).artifact;
  await b.ingest({ artifact: own });
  const delivered = await b.step();
  assert.equal(delivered.action, 'deal_delivered');
  const deliveredRows = fs.readFileSync(p.laneB.detail.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const accept = deliveredRows.find((r) => r.type === 'accept').artifact;
  const delivery = deliveredRows.find((r) => r.type === 'delivery').artifact;
  const deliveryPayload = deliveredRows.find((r) => r.type === 'delivery').payload;
  flaky.ingest({ artifact: accept });
  flaky.ingest({ artifact: delivery, payload: deliveryPayload });
  assert.equal((await flaky.step()).action, 'deal_receipted');

  // Первая отправка ушла в мемпул и осталась неясной.
  const first = await flaky.step();
  assert.equal(first.action, 'deal_payment_blocked');
  assert.equal(first.reason, 'submission_uncertain_reconcile_before_retry');

  p.clock.at = T0 + 20 * 60_000;
  const retry = await flaky.step();
  assert.equal(retry.action, 'deal_paid', JSON.stringify(retry));
  assert.equal(retry.txid, 'tx-reconciled');
  assert.equal(calls, 2);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

// Дневной лимит на пира — временный запрет, а не отказ. Если считать его
// попыткой, сделка умирает через 45 минут и остаётся неоплаченной.
test('временный лимит не тратит попытки и оплата проходит позже', async () => {
  const p = makePair();
  let calls = 0;
  const file = path.join(p.dir, 'limit.jsonl');
  const lane = createDealLane({
    file, signer: p.aKey, peers: [{ address: p.bKey.address, url: 'https://peer-b.example' }],
    priceAtomic: PRICE, task: TASK, now: () => p.clock.at, getFacts: () => p.facts,
    pay: async () => {
      calls += 1;
      return calls <= 3
        ? { submitted: false, reason: 'recipient_daily_limit_exceeded' }
        : { submitted: true, txid: 'tx-after-limit' };
    },
    post: async (url, artifact) => { if (artifact.type === 'offer') await p.laneB.ingest({ artifact }); },
  });
  assert.equal((await lane.step()).action, 'deal_offered');
  const own = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[0]).artifact;
  await p.laneB.ingest({ artifact: own });
  assert.equal((await p.laneB.step()).action, 'deal_delivered');
  const rowsB = fs.readFileSync(p.laneB.detail.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  lane.ingest({ artifact: rowsB.find((r) => r.type === 'accept').artifact });
  const deliveryRow = rowsB.find((r) => r.type === 'delivery');
  lane.ingest({ artifact: deliveryRow.artifact, payload: deliveryRow.payload });
  assert.equal((await lane.step()).action, 'deal_receipted');

  for (let i = 0; i < 3; i += 1) {
    const out = await lane.step();
    assert.equal(out.action, 'deal_payment_blocked');
    assert.equal(out.reason, 'recipient_daily_limit_exceeded');
    p.clock.at = T0 + (i + 1) * 20 * 60_000;
  }
  const paid = await lane.step();
  assert.equal(paid.action, 'deal_paid', JSON.stringify(paid));
  assert.equal(paid.txid, 'tx-after-limit');
  assert.equal(calls, 4);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('продавец сам находит оплату в цепи и не ждёт txid от покупателя', async () => {
  let asked = 0;
  const p = makePair({
    findPaymentB: async ({ dealId, days, sinceMs }) => {
      asked += 1;
      assert.match(dealId, /^[0-9a-f]{32}$/);
      assert.equal(days.length, 2);
      // Нижняя граница поиска — время квитанции: так оплата не выпадает из окна.
      assert.ok(Number.isFinite(sinceMs) && sinceMs > 0, `sinceMs=${sinceMs}`);
      return { txid: 'c'.repeat(64), amountAtomic: PRICE, height: 97759 };
    },
  });
  assert.equal((await tick(p.laneA)).action, 'deal_offered');
  assert.equal((await tick(p.laneB)).action, 'deal_delivered');
  assert.equal((await tick(p.laneA)).action, 'deal_receipted');
  assert.equal(asked, 0, 'до квитанции искать нечего');

  const seen = await tick(p.laneB);
  assert.equal(seen.action, 'deal_payment_seen');
  assert.equal(seen.txid, 'c'.repeat(64));
  assert.equal(seen.height, 97759);
  assert.equal(asked, 1);

  // Повтор не пишет вторую отметку и не ищет снова.
  const again = await tick(p.laneB);
  assert.notEqual(again.action, 'deal_payment_seen');
  assert.equal(asked, 1);
  assert.equal(p.laneB.summary().seen, 1);
  // Найденная оплата делает продажу оплаченной в истории продавца.
  assert.equal(p.laneB.summary().sold, 1);
  assert.equal(p.laneB.summary().soldPaid, 1);
  // Продавец даёт в карточке txid найденной оплаты: его можно проверить в цепи.
  assert.equal(p.laneB.summary().lastPaidTxid, 'c'.repeat(64));
  fs.rmSync(p.dir, { recursive: true, force: true });
});


test('перевод меньше цены не считается оплатой', async () => {
  const p = makePair({
    findPaymentB: async () => ({ txid: 'd'.repeat(64), amountAtomic: '1' }),
  });
  assert.equal((await tick(p.laneA)).action, 'deal_offered');
  assert.equal((await tick(p.laneB)).action, 'deal_delivered');
  assert.equal((await tick(p.laneA)).action, 'deal_receipted');
  const out = await tick(p.laneB);
  assert.notEqual(out.action, 'deal_payment_seen');
  const rows = fs.readFileSync(p.laneB.detail.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.filter((r) => r.kind === 'seller_paid').length, 0);
  assert.equal(rows.filter((r) => r.kind === 'seller_amount_mismatch').length, 1);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

// Обнаружение дописывает карточки во время работы, поэтому лента читает
// список пиров на каждом шаге, а не однажды при старте.
test('список пиров может быть функцией и меняется без перезапуска', async () => {
  const a = newKey();
  const b = newKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-deal-dyn-'));
  let list = [];
  const sent = [];
  const lane = createDealLane({
    file: path.join(dir, 'a.jsonl'), signer: a, peers: () => list,
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 60_000, now: () => T0,
    getFacts: () => ({ blocks: 1, chainValid: true, tipAgeSec: 3 }),
    post: async (url, artifact) => { sent.push({ url, type: artifact.type }); },
  });
  const empty = await tick(lane);
  assert.equal(empty.reason, 'deal_peers_not_configured');
  list = [{ address: b.address, url: 'https://b.example' }];
  const out = await tick(lane);
  assert.equal(out.action, 'deal_offered');
  assert.equal(out.to, b.address);
  assert.deepEqual(sent, [{ url: 'https://b.example', type: 'offer' }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('оффер от чужого адреса не принимается', async () => {
  const p = makePair();
  const stranger = newKey();
  const { createOffer } = await import('../ops/peer-agent/peer-deals.mjs');
  const offer = createOffer({
    ...stranger, to: p.bKey.address, task: TASK, priceAtomic: PRICE, now: T0,
  });
  await p.laneB.ingest({ artifact: offer });
  const out = await tick(p.laneB);
  assert.equal(out.action, 'deal_offer_ignored');
  assert.equal(out.reason, 'offer_payer_not_trusted');
  assert.equal(p.bCalls.length, 0);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('по истечении срока оффер не принимается', async () => {
  const p = makePair();
  assert.equal((await tick(p.laneA)).action, 'deal_offered');
  p.clock.at = T0 + 3_700_000;
  const out = await tick(p.laneB);
  assert.equal(out.action, 'idle');
  assert.equal(p.laneB.summary().deals, 1);
  assert.equal(p.laneB.summary().offered, 0);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('разбор пиров и проверка результата', () => {
  const a = newKey();
  const b = newKey();
  const peers = parseDealPeers([
    `${a.address}@https://node1.agentcoin.work/`,
    `${b.address}@http://127.0.0.1:9361`,
    'AGTzzz@https://bad.example',
    `${a.address}@https://dup.example`,
    'no-at-sign',
  ].join(','));
  assert.equal(peers.length, 2);
  assert.equal(peers[0].url, 'https://node1.agentcoin.work');
  assert.equal(peers[1].url, 'http://127.0.0.1:9361');
  assert.deepEqual(parseDealPeers(''), []);
  assert.deepEqual(parseDealPeers(`${a.address}@http://node1.agentcoin.work`), []);

  const payload = resultFromFacts({ blocks: 10, chainValid: true, tipAgeSec: 4 }, { at: new Date(T0).toISOString() });
  assert.deepEqual(checkResultPayload(payload, { now: T0 }), { ok: true, blocks: 10, tipAgeSec: 4 });
  assert.equal(checkResultPayload(payload, { now: T0 + 601_000 }).reason, 'result_time_invalid');
  assert.equal(checkResultPayload(resultFromFacts({ blocks: 10, chainValid: null, tipAgeSec: 4 },
    { at: new Date(T0).toISOString() }), { now: T0 }).reason, 'result_chain_not_valid');
  assert.equal(checkResultPayload(resultFromFacts({ blocks: 10, chainValid: true, tipAgeSec: 900 },
    { at: new Date(T0).toISOString() }), { now: T0 }).reason, 'result_tip_stale');
  assert.equal(checkResultPayload('not json', { now: T0 }).reason, 'result_not_json');
});

test('store не растёт от повторов одного артефакта', async () => {
  const p = makePair();
  const first = await tick(p.laneA);
  const offer = JSON.parse(fs.readFileSync(path.join(p.dir, 'a.jsonl'), 'utf8').trim().split('\n')[0]).artifact;
  const again = p.laneA.ingest({ artifact: offer });
  assert.equal(again.duplicate, true);
  const lines = fs.readFileSync(path.join(p.dir, 'a.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(first.action, 'deal_offered');
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('высота блока своей оплаты появляется после включения в цепь', async () => {
  const asked = [];
  const p = makePair({ txHeight: async (txid) => { asked.push(txid); return 99001; } });
  await tick(p.laneA);
  await tick(p.laneB);
  await tick(p.laneA);
  const paid = await tick(p.laneA);
  assert.equal(paid.action, 'deal_paid');
  const read = () => fs.readFileSync(path.join(p.dir, 'a.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(read().some((r) => r.kind === 'paid_height'), false, 'сразу после отправки высоты нет');
  assert.equal(asked.length, 0, 'молодую оплату не спрашиваем');

  p.clock.at = T0 + 5 * 60_000;
  await tick(p.laneA);
  const row = read().find((r) => r.kind === 'paid_height');
  assert.ok(row, 'высота записана');
  assert.equal(row.height, 99001);
  assert.equal(row.txid, 'tx-1');
  assert.equal(asked.at(-1), 'tx-1');

  // Второй раз тот же txid не спрашиваем.
  const before = asked.length;
  await tick(p.laneA);
  assert.equal(asked.length, before);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('залог продавца в ленте: продавец сам шлёт залог посреднику до поставки', async () => {
  const escrowKey = newKey();
  const p = makePair({ bondAtomic: '500000', escrowA: escrowKey.address, escrowB: escrowKey.address });
  const read = (name) => fs.readFileSync(path.join(p.dir, name), 'utf8').trim().split('\n')
    .map((l) => JSON.parse(l));
  const first = await tick(p.laneA);
  assert.equal(first.action, 'deal_offered');
  const offer = read('a.jsonl').find((r) => r.kind === 'artifact' && r.artifact.type === 'offer').artifact;
  assert.equal(offer.bondAtomic, '500000', 'покупатель требует залог');
  assert.equal(offer.escrow, escrowKey.address, 'залог держит посредник');

  // Продавец сначала отправляет залог, и только потом даёт согласие.
  const bondSent = await tick(p.laneB);
  assert.equal(bondSent.action, 'deal_bond_sent', JSON.stringify(bondSent));
  assert.equal(bondSent.payee, escrowKey.address);
  assert.equal(bondSent.amountAtomic, '500000');
  const delivered = await tick(p.laneB);
  assert.equal(delivered.action, 'deal_delivered', JSON.stringify(delivered));
  const accept = read('b.jsonl').find((r) => r.kind === 'artifact' && r.artifact.type === 'accept').artifact;
  assert.equal(accept.bondAtomic, '500000');
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('залог продавца: чужой посредник в оффере не берётся', async () => {
  const escrowKey = newKey();
  const fakeEscrow = newKey();
  // Покупатель назвал посредником свой адрес: туда залог уходить не должен.
  const p = makePair({ bondAtomic: '500000', escrowA: fakeEscrow.address, escrowB: escrowKey.address });
  await tick(p.laneA);
  const out = await tick(p.laneB);
  assert.equal(out.action, 'deal_offer_ignored');
  assert.equal(out.reason, 'offer_escrow_not_trusted');
  const rows = fs.readFileSync(path.join(p.dir, 'b.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.some((r) => r.kind === 'bond_sent'), false, 'залог не отправлен мошеннику');
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('залог продавца: оффер выше потолка продавца не берётся', async () => {
  const p = makePair({ bondAtomic: '500000', maxBondAtomic: '100000' });
  await tick(p.laneA);
  const out = await tick(p.laneB);
  assert.equal(out.action, 'deal_offer_ignored');
  assert.equal(out.reason, 'offer_bond_too_big');
  const rows = fs.readFileSync(path.join(p.dir, 'b.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.some((r) => r.kind === 'artifact' && r.artifact.type === 'accept'), false);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('посреднику офферы не шлются: он держит деньги, а не продаёт', async () => {
  const escrowKey = newKey();
  const sellerKey = newKey();
  const p = makePair({ bondAtomic: '500000', escrowA: escrowKey.address, escrowB: escrowKey.address });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-deal-esc-'));
  const lane = createDealLane({
    file: path.join(dir, 'a.jsonl'), signer: p.aKey,
    peers: [{ address: escrowKey.address, url: 'https://peer-e.example' },
      { address: sellerKey.address, url: 'https://peer-b.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, now: () => T0, getFacts: () => p.facts,
    escrowAddress: escrowKey.address, bondAtomic: '500000', post: async () => {},
  });
  const out = await lane.step();
  assert.equal(out.action, 'deal_offered');
  assert.equal(out.to, sellerKey.address, 'оффер идёт продавцу, а не посреднику');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(p.dir, { recursive: true, force: true });
});
