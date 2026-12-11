/* Тесты эскроу-посредника: три роли на трёх лентах.

   Покупатель платит посреднику, продавец отдаёт данные, посредник платит
   продавцу только по подписи покупателя; без подписи — возврат по сроку.
   Сеть и деньги подменены функциями: проверяем правила, а не сокеты.
*/
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createDealLane } from '../ops/peer-agent/peer-deal-lane.mjs';
import {
  createEscrowDesk, escrowState, escrowMemoFor, escrowMemoDays, createRelease, verifyRelease, verifyHold,
  verifyBondSeen,
} from '../ops/peer-agent/peer-escrow.mjs';
import { addressFromPubPem, createOffer, paymentIntentKey } from '../ops/peer-agent/peer-deals.mjs';
import { createPaymentAdapter } from '../ops/peer-agent/payment-adapter-node.mjs';

const T0 = Date.UTC(2026, 11, 11, 1, 0, 0);
const PRICE = '1000000';
const TASK = 'верни проверяемые факты своей ноды';
const TX_PAY = 'b'.repeat(64);
const TX_OUT = 'c'.repeat(64);

function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return { privKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), pub, address: addressFromPubPem(pub) };
}

// Три роли на одном столе: три файла, обмен через вызовы функций.
function makEset({ credit = true, payResult = null, deskPay = null, deskMaxAtomic = PRICE,
  getBalance = null, reserveAtomic = undefined, bondOn = false, bond = '', bondTx = null,
  bondPaidAtomic = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-escrow-'));
  const buyer = newKey();
  const seller = newKey();
  const escrow = newKey();
  const clock = { at: T0 };
  const now = () => clock.at;
  const facts = { blocks: 98253, chainValid: true, tipAgeSec: 5 };
  const escrowFile = path.join(dir, 'escrow.jsonl');
  const deskRows = () => (fs.existsSync(escrowFile)
    ? fs.readFileSync(escrowFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  const funded = new Map();
  const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);
  const fund = (dealId, day, amountAtomic = PRICE) => funded.set(dealId,
    { memo: escrowMemoFor(dealId, day), txid: TX_PAY, amountAtomic });
  const escrowPays = [];
  let laneA;
  let laneB;
  let desk;
  const toDesk = async (artifact) => { desk.append(artifact); };
  const toSeller = async (url, artifact, payload) => { await laneB.ingest({ artifact, payload }); };
  const toBuyer = async (url, artifact, payload) => { await laneA.ingest({ artifact, payload }); };
  desk = createEscrowDesk({
    file: escrowFile, signer: escrow, peers: [{ address: buyer.address, url: 'https://buyer.example' },
      { address: seller.address, url: 'https://seller.example' }],
    ttlSec: 3600, maxAtomic: deskMaxAtomic, reserveAtomic, getBalance, now,
    bondOn,
    findBondPayment: bondTx
      ? async () => ({ txid: bondTx, amountAtomic: bondPaidAtomic || bond, height: 98254 })
      : null,
    post: async (url, artifact) => {
      if (url === 'https://buyer.example') await toBuyer(url, artifact);
      else await toSeller(url, artifact);
    },
    pay: async (intent, meta) => {
      escrowPays.push({ intent, meta });
      return deskPay || { submitted: true, txid: TX_OUT };
    },
    // Находим только тот перевод, чей memo совпадает с одним из запрошенных
    // дней: так тест ловит расхождение правила memo.
    findPayment: async ({ dealId, days }) => {
      const rec = funded.get(dealId);
      if (!rec) return null;
      const hit = (days || []).some((d) => escrowMemoFor(dealId, d) === rec.memo);
      return hit ? { txid: rec.txid, amountAtomic: rec.amountAtomic, height: 98254 } : null;
    },
  });
  laneA = createDealLane({
    file: path.join(dir, 'buyer.jsonl'), signer: buyer, peers: [{ address: seller.address, url: 'https://seller.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, now, getFacts: () => facts,
    escrowAddress: escrow.address,
    ...(bond ? { bondAtomic: bond } : {}),
    pay: async () => payResult || ({ submitted: true, txid: TX_PAY }),
    post: toSeller, postEscrow: toDesk,
  });
  laneB = createDealLane({
    file: path.join(dir, 'seller.jsonl'), signer: seller, peers: [{ address: buyer.address, url: 'https://buyer.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, buy: false, now, getFacts: () => facts,
    escrowAddress: escrow.address,
    // Продавец платит только залог: цена — дело покупателя.
    pay: async (intent) => (String(intent?.id || '').startsWith('bond:')
      ? { submitted: true, txid: 'f'.repeat(64) }
      : { submitted: false, reason: 'seller_never_pays' }),
    post: toBuyer,
  });
  const stop = () => fs.rmSync(dir, { recursive: true, force: true });
  const aRows = () => (fs.existsSync(path.join(dir, 'buyer.jsonl'))
    ? fs.readFileSync(path.join(dir, 'buyer.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  return { dir, buyer, seller, escrow, clock, laneA, laneB, desk, deskRows, escrowPays, funded, fund,
    dayOf, stop, credit, aRows };
}

// Полный путь до выпуска продавцу.
test('эскроу: оффер → хранение → поставка → квитанция → выпуск продавцу', async () => {
  const s = makEset();
  try {
    const offered = await s.laneA.step();
    assert.equal(offered.action, 'deal_offered');
    const offerRow = s.deskRows().find((r) => r.type === 'offer');
    assert.ok(offerRow, 'посредник получил оффер');
    assert.equal(offerRow.artifact.escrow, s.escrow.address, 'посредник назван в оффере');

    // Пока денег нет, на хранение не берём.
    assert.equal((await s.desk.step()).action, 'idle');
    const paidIn = await s.laneA.step();
    assert.equal(paidIn.action, 'deal_escrow_paid', JSON.stringify(paidIn));
    assert.equal(paidIn.payee, s.escrow.address, 'деньги идут посреднику');
    assert.equal(paidIn.amountAtomic, PRICE);

    // Деньги пришли — сделку берём на хранение.
    s.fund(offered.dealId, s.dayOf(T0));
    const held = await s.desk.step();
    assert.equal(held.action, 'escrow_held', JSON.stringify(held));
    assert.equal(held.amountAtomic, PRICE);
    const hold = s.deskRows().find((r) => r.type === 'escrow_hold').artifact;
    assert.equal(hold.from, s.escrow.address);
    assert.equal(verifyHold(hold, { offer: offerRow.artifact, now: s.clock.at }).ok, true);
    assert.equal(hold.refundAt, Math.floor(T0 / 1000) + 3600);

    // Продавец работает как обычно, без изменений.
    const delivered = await s.laneB.step();
    assert.equal(delivered.action, 'deal_delivered');
    const receipted = await s.laneA.step();
    assert.equal(receipted.action, 'deal_receipted', JSON.stringify(receipted));
    assert.equal(receipted.escrow, true);
    const releaseRow = s.deskRows().find((r) => r.type === 'escrow_release');
    assert.ok(releaseRow, 'посредник получил разрешение покупателя');
    assert.equal(verifyRelease(releaseRow.artifact, { offer: offerRow.artifact, now: s.clock.at }).ok, true);

    // Выпуск: посредник платит продавцу с тем memo, который тот ищет.
    const released = await s.desk.step();
    assert.equal(released.action, 'escrow_released', JSON.stringify(released));
    assert.equal(released.to, s.seller.address);
    assert.equal(s.escrowPays.length, 1);
    assert.equal(s.escrowPays[0].intent.id, 'deal:' + offered.dealId);
    assert.equal(s.escrowPays[0].intent.recipient, s.seller.address);
    const settle = s.deskRows().find((r) => r.type === 'escrow_settle').artifact;
    assert.equal(settle.kind, 'release');
    assert.equal(settle.txid, TX_OUT);

    // Второй шаг не платит второй раз.
    const again = await s.desk.step();
    assert.equal(again.action, 'idle');
    assert.equal(s.escrowPays.length, 1);
    const summary = s.desk.summary();
    assert.equal(summary.held, 1);
    assert.equal(summary.released, 1);
    assert.equal(summary.refunded, 0);
  } finally {
    s.stop();
  }
});

test('эскроу: без подписи покупателя деньги возвращаются по сроку', async () => {
  const s = makEset();
  try {
    const offered = await s.laneA.step();
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    assert.equal((await s.desk.step()).action, 'escrow_held');
    assert.equal((await s.laneB.step()).action, 'deal_delivered');

    // Срок хранения вышел, квитанции нет: возврат покупателю.
    s.clock.at = T0 + 3660_000;
    const refunded = await s.desk.step();
    assert.equal(refunded.action, 'escrow_refunded', JSON.stringify(refunded));
    assert.equal(refunded.to, s.buyer.address);
    assert.equal(s.escrowPays[0].intent.id, 'escrowrefund:' + offered.dealId);
    const settle = s.deskRows().find((r) => r.type === 'escrow_settle').artifact;
    assert.equal(settle.kind, 'refund');
    assert.equal(settle.to, s.buyer.address);
    assert.equal((await s.desk.step()).action, 'idle', 'второй возврат не нужен');
  } finally {
    s.stop();
  }
});

test('эскроу: чужое разрешение не проходит, лимит на сделку держится', async () => {
  const s = makEset();
  try {
    const offered = await s.laneA.step();
    await s.laneA.step();
    s.fund(offered.dealId, s.dayOf(T0));
    assert.equal((await s.desk.step()).action, 'escrow_held');
    const offer = s.deskRows().find((r) => r.type === 'offer').artifact;
    const { escrowState: state } = await import('../ops/peer-agent/peer-escrow.mjs');
    assert.equal(state(s.deskRows().map((r) => r.artifact)).settle, null);

    // Продавец не может разрешить платёж сам себе.
    const stranger = newKey();
    const forged = createRelease({ signer: { ...stranger }, offer: { ...offer, from: stranger.address }, to: s.seller.address, now: T0 });
    s.desk.append({ ...forged, dealId: offer.dealId });
    const out = await s.desk.step();
    assert.notEqual(out.action, 'escrow_released');
    assert.equal(s.escrowPays.length, 0, 'чужой подписи мало');

    // Сделка выше потолка на хранение не берётся, даже если оффер подписан.
    const big = createOffer({ ...s.buyer, to: s.seller.address, task: TASK,
      priceAtomic: '2000000', ttlSec: 3600, now: T0, escrow: s.escrow.address });
    s.desk.append(big);
    s.fund(big.dealId, s.dayOf(T0));
    const bigOut = await s.desk.step();
    assert.notEqual(bigOut.action, 'escrow_held');
    assert.equal(s.escrowPays.length, 0);
    // Посредник не может быть продавцом, а адрес — мусором.
    assert.throws(() => createOffer({ ...s.buyer, to: s.seller.address, task: TASK,
      priceAtomic: PRICE, ttlSec: 3600, now: T0, escrow: s.seller.address }), /offer_escrow/);
    assert.throws(() => createOffer({ ...s.buyer, to: s.seller.address, task: TASK,
      priceAtomic: PRICE, ttlSec: 3600, now: T0, escrow: 'AGT' + 'z'.repeat(40) }), /offer_escrow/);
    assert.equal(escrowMemoFor(offer.dealId, s.dayOf(T0)).startsWith('peerpay:'), true);
  } finally {
    s.stop();
  }
});

// Сверка с настоящим адаптером: посредник ищет ровно тот memo, который
// адаптер пишет в транзакцию. Раньше здесь было escrowpay: без дня,
// и перевод не находился никогда.
test('memo эскроу совпадает с memo настоящего адаптера платежа', async () => {
  const memos = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const route = String(req.url || '').split('?')[0];
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (route === '/balance') return send(200, { balance: 1 });
      if (route === '/blocks') return send(200, { blocks: [] });
      if (route === '/mempool') return send(200, { txs: [] });
      if (route === '/tx/sign') { memos.push(body.memo); return send(200, { signed: body }); }
      if (route === '/tx') return send(201, { ok: true });
      return send(404, { error: 'not_found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const seller = newKey();
    const buyer = newKey();
    const dealId = 'a'.repeat(32);
    const day = '2026-12-11';
    const adapter = createPaymentAdapter({
      wallet: { address: buyer.address }, nodeUrl: `http://127.0.0.1:${server.address().port}`,
    });
    await adapter.transfer({ recipient: seller.address, amountAtomic: PRICE,
      idempotencyKey: paymentIntentKey('escrow:' + dealId, day) });
    assert.equal(memos.length, 1, 'адаптер один раз подписал перевод');
    assert.equal(memos[0], escrowMemoFor(dealId, day), 'посредник ищет этот memo');
    assert.equal(memos[0].startsWith('peerpay:'), true);
    // Другой день — другой memo: поиск обязан перебрать дни.
    assert.notEqual(escrowMemoFor(dealId, '2026-12-12'), memos[0]);
    assert.deepEqual(escrowMemoDays({ issuedAt: T0 / 1000 }, T0 / 1000 + 3 * 86_400),
      ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14']);
  } finally {
    server.close();
  }
});

test('эскроу находит оплату, пришедшую после полуночи', async () => {
  const s = makEset();
  try {
    // Оффер в 23:54, деньги уходят в 00:05 следующего дня: memo другого дня.
    s.clock.at = Date.UTC(2026, 11, 10, 23, 54, 0);
    const offered = await s.laneA.step();
    assert.equal(offered.action, 'deal_offered');
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');

    s.clock.at = Date.UTC(2026, 11, 11, 0, 5, 0);
    s.fund(offered.dealId, s.dayOf(s.clock.at));
    s.clock.at = Date.UTC(2026, 11, 11, 0, 15, 0);
    const held = await s.desk.step();
    assert.equal(held.action, 'escrow_held', JSON.stringify(held));
    const hold = s.deskRows().find((r) => r.type === 'escrow_hold').artifact;
    // Срок возврата считает от момента, когда взял на хранение.
    assert.equal(hold.refundAt, Math.floor(s.clock.at / 1000) + 3600);
  } finally {
    s.stop();
  }
});

// Живая сделка выявила: сверка вернула txid с «уже записано», шаг считал это
// отказом и повторялся вечно, до квитанции дело не доходило.
test('эскроу: сверка с txid считается оплатой и не зацикливается', async () => {
  const s = makEset({ payResult: { submitted: false, reason: 'intent_already_recorded', txid: TX_PAY } });
  try {
    const offered = await s.laneA.step();
    assert.equal(offered.action, 'deal_offered');
    const paid = await s.laneA.step();
    assert.equal(paid.action, 'deal_escrow_paid', JSON.stringify(paid));
    assert.equal(paid.txid, TX_PAY);
    assert.equal(s.aRows().filter((r) => r.kind === 'escrow_paid').length, 1);
    assert.equal(s.aRows().filter((r) => r.kind === 'escrow_blocked').length, 0);

    // Дальше сделка идёт обычным путём: продавец отдаёт, покупатель квитует.
    s.fund(offered.dealId, s.dayOf(T0));
    assert.equal((await s.desk.step()).action, 'escrow_held');
    assert.equal((await s.laneB.step()).action, 'deal_delivered');
    const receipted = await s.laneA.step();
    assert.equal(receipted.action, 'deal_receipted', JSON.stringify(receipted));

    // Через сутки с лишним долг покупателю не пишется: платил посредник.
    s.clock.at = T0 + 25 * 3600_000;
    await s.laneA.step();
    assert.equal(s.aRows().some((r) => r.type === 'iou'), false, 'долга нет');
    const sum = s.laneA.summary();
    assert.equal(sum.debts, 0);
    assert.equal(sum.unpaid, 0, 'эскроу-сделка не считается неоплаченной');
  } finally {
    s.stop();
  }
});

// Живая сделка выявила и это: посредник заплатил продавцу, сверка вернула
// txid с «уже записано», а расчёт не записывался.
test('эскроу: выпуск по сверке пишет расчёт с txid', async () => {
  const s = makEset({ deskPay: { submitted: false, reason: 'intent_already_recorded', txid: TX_OUT } });
  try {
    const offered = await s.laneA.step();
    await s.laneA.step();
    s.fund(offered.dealId, s.dayOf(T0));
    assert.equal((await s.desk.step()).action, 'escrow_held');
    await s.laneB.step();
    assert.equal((await s.laneA.step()).action, 'deal_receipted');

    const released = await s.desk.step();
    assert.equal(released.action, 'escrow_released', JSON.stringify(released));
    assert.equal(released.txid, TX_OUT);
    const settle = s.deskRows().find((r) => r.type === 'escrow_settle').artifact;
    assert.equal(settle.txid, TX_OUT);
    assert.equal(settle.kind, 'release');
    assert.equal((await s.desk.step()).action, 'idle');
    assert.equal(s.escrowPays.length, 1);
    assert.equal(s.desk.summary().released, 1);
  } finally {
    s.stop();
  }
});

// Страховка: деньги пришли, а хранения нет. Через сутки посредник сам
// возвращает их покупателю по найденному платежу, без чьей-либо подписи.
test('страховка: платёж есть, хранения нет сутки — возврат без подписи', async () => {
  // Потолок посредника ниже цены: на хранение такую сделку не берём.
  const s = makEset({ deskMaxAtomic: '500000' });
  try {
    const offer = createOffer({ ...s.buyer, to: s.seller.address, task: TASK,
      priceAtomic: PRICE, ttlSec: 7200, now: T0, escrow: s.escrow.address });
    s.desk.append(offer);
    s.fund(offer.dealId, s.dayOf(T0));

    // Меньше суток — ждём, деньги не трогаем.
    s.clock.at = T0 + 86_400_000 - 60_000;
    assert.equal((await s.desk.step()).action, 'idle');
    assert.equal(s.escrowPays.length, 0);

    // Сутки вышли: платёж найден, хранения нет — возврат покупателю.
    s.clock.at = T0 + 86_400_000 + 60_000;
    const out = await s.desk.step();
    assert.equal(out.action, 'escrow_refunded', JSON.stringify(out));
    assert.equal(out.to, s.buyer.address);
    assert.equal(out.reason, 'no_hold_insurance');
    assert.equal(s.escrowPays[0].intent.id, 'escrowrefund:' + offer.dealId);
    assert.equal(s.escrowPays[0].intent.recipient, s.buyer.address);
    const settle = s.deskRows().find((r) => r.type === 'escrow_settle').artifact;
    assert.equal(settle.kind, 'refund');
    assert.equal(settle.to, s.buyer.address);
    assert.equal(settle.txid, TX_OUT);

    // Второй раз не платит.
    assert.equal((await s.desk.step()).action, 'idle');
    assert.equal(s.escrowPays.length, 1);
    assert.equal(s.desk.summary().refunded, 1);
  } finally {
    s.stop();
  }
});

test('запас: без свободных денег посредник новые сделки не берёт', async () => {
  // Баланс равен неснижаемому остатку: свободных денег нет.
  const s = makEset({ getBalance: async () => ({ amountAtomic: '1000000' }), reserveAtomic: '1000000' });
  try {
    const offered = await s.laneA.step();
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    const out = await s.desk.step();
    assert.equal(out.action, 'escrow_hold_blocked', JSON.stringify(out));
    assert.equal(out.reason, 'escrow_reserve_low');
    const funds = await s.desk.funds();
    assert.equal(funds.balanceAtomic, '1000000');
    assert.equal(funds.freeAtomic, '0');
    assert.equal(funds.accepting, false);
    assert.equal(funds.runwayDeals, 0);
    assert.equal(s.deskRows().some((r) => r.type === 'escrow_hold'), false, 'без запаса хранения нет');
  } finally {
    s.stop();
  }
});

test('запас: с деньгами хранение берётся, funds показывает остаток', async () => {
  const s = makEset({ getBalance: async () => ({ amountAtomic: '3000000' }), reserveAtomic: '1000000' });
  try {
    const offered = await s.laneA.step();
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    const before = await s.desk.funds();
    assert.equal(before.freeAtomic, '2000000');
    assert.equal(before.runwayDeals, 2);
    assert.equal(before.accepting, true);
    assert.equal((await s.desk.step()).action, 'escrow_held');
    // Взятое на хранение не считается свободным.
    const after = await s.desk.funds();
    assert.equal(after.heldAtomic, PRICE);
    assert.equal(after.freeAtomic, '1000000');
    assert.equal(after.runwayDeals, 1);
  } finally {
    s.stop();
  }
});

test('страховка: без найденного платежа возврата нет', async () => {
  const s = makEset({ deskMaxAtomic: '500000' });
  try {
    const offer = createOffer({ ...s.buyer, to: s.seller.address, task: TASK,
      priceAtomic: PRICE, ttlSec: 7200, now: T0, escrow: s.escrow.address });
    s.desk.append(offer);
    s.clock.at = T0 + 86_400_000 + 60_000;
    assert.equal((await s.desk.step()).action, 'idle');
    assert.equal(s.escrowPays.length, 0, 'возврат только по найденному переводу');
    assert.equal(s.deskRows().some((r) => r.type === 'escrow_settle'), false);
  } finally {
    s.stop();
  }
});

test('залог продавца: без перевода залога хранения нет', async () => {
  const s = makEset({ bondOn: true, bond: '250000' });
  try {
    const offered = await s.laneA.step();
    assert.equal(offered.action, 'deal_offered');
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    // Деньги покупателя у посредника, залога нет — на хранение не берём.
    assert.equal((await s.desk.step()).action, 'idle');
    assert.equal(s.deskRows().some((r) => r.type === 'escrow_hold'), false);
  } finally {
    s.stop();
  }
});

test('залог продавца: перевод найден, после выпуска залог возвращается продавцу', async () => {
  const BOND = '250000';
  const BOND_TX = 'd'.repeat(64);
  const s = makEset({ bondOn: true, bond: BOND, bondTx: BOND_TX });
  try {
    const offered = await s.laneA.step();
    const offer = s.deskRows().find((r) => r.type === 'offer').artifact;
    assert.equal(offer.bondAtomic, BOND, 'залог стоит в оффере вместе с эскроу');

    // Посредник видит залог в цепи и подписывает факт.
    const seen = await s.desk.step();
    assert.equal(seen.action, 'escrow_bond_seen', JSON.stringify(seen));
    const bond = s.deskRows().find((r) => r.type === 'escrow_bond').artifact;
    assert.equal(bond.txid, BOND_TX);
    assert.equal(bond.amountAtomic, BOND);
    assert.equal(verifyBondSeen(bond, { offer, now: s.clock.at }).ok, true);

    // Путь сделки не изменился: оплата, хранение, поставка, квитанция, выпуск.
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    assert.equal((await s.desk.step()).action, 'escrow_held');
    // Продавец сначала отправляет залог, потом соглашается и поставляет.
    const bondSent = await s.laneB.step();
    assert.equal(bondSent.action, 'deal_bond_sent', JSON.stringify(bondSent));
    assert.equal(bondSent.payee, s.escrow.address);
    assert.equal(bondSent.amountAtomic, BOND);
    assert.equal((await s.laneB.step()).action, 'deal_delivered');
    assert.equal((await s.laneA.step()).action, 'deal_receipted');
    assert.equal((await s.desk.step()).action, 'escrow_released');

    // Залог вернулся продавцу, и только один раз.
    const returned = await s.desk.step();
    assert.equal(returned.action, 'escrow_bond_paid', JSON.stringify(returned));
    assert.equal(returned.to, s.seller.address);
    assert.equal(returned.amountAtomic, BOND);
    assert.equal(s.escrowPays.at(-1).intent.id, 'bondreturn:' + offered.dealId);
    assert.equal((await s.desk.step()).action, 'idle');
    assert.equal(s.deskRows().filter((r) => r.kind === 'bond_paid').length, 1);
    const summary = s.desk.summary();
    assert.equal(summary.bondsSeen, 1);
    assert.equal(summary.bondsPaid, 1);
  } finally {
    s.stop();
  }
});

test('залог продавца: при возврате покупателю залог уходит покупателю', async () => {
  const BOND = '250000';
  const s = makEset({ bondOn: true, bond: BOND, bondTx: 'e'.repeat(64) });
  try {
    const offered = await s.laneA.step();
    assert.equal((await s.desk.step()).action, 'escrow_bond_seen');
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    assert.equal((await s.desk.step()).action, 'escrow_held');
    assert.equal((await s.laneB.step()).action, 'deal_bond_sent');
    assert.equal((await s.laneB.step()).action, 'deal_delivered');

    // Срок вышел, квитанции нет: возврат цены покупателю и взыскание залога.
    s.clock.at = T0 + 3660_000;
    assert.equal((await s.desk.step()).action, 'escrow_refunded');
    const claimed = await s.desk.step();
    assert.equal(claimed.action, 'escrow_bond_paid', JSON.stringify(claimed));
    assert.equal(claimed.to, s.buyer.address);
    assert.equal(s.escrowPays.at(-1).intent.id, 'bondclaim:' + offered.dealId);
    assert.equal(s.deskRows().filter((r) => r.kind === 'bond_paid').length, 1);
  } finally {
    s.stop();
  }
});

test('залог продавца: залог меньше требуемого не считается', async () => {
  const s = makEset({ bondOn: true, bond: '250000', bondTx: 'a'.repeat(64), bondPaidAtomic: '100000' });
  try {
    const offered = await s.laneA.step();
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    // Перевод есть, но сумма меньше требуемой: залог не подписан, хранения нет.
    assert.equal((await s.desk.step()).action, 'idle');
    assert.equal(s.deskRows().some((r) => r.type === 'escrow_bond'), false);
    assert.equal(s.deskRows().some((r) => r.type === 'escrow_hold'), false);
  } finally {
    s.stop();
  }
});

test('залог продавца: залог не пришёл к сроку — деньги покупателю, не ждём суток', async () => {
  const s = makEset({ bondOn: true, bond: '250000' });
  try {
    const offered = await s.laneA.step();
    assert.equal((await s.laneA.step()).action, 'deal_escrow_paid');
    s.fund(offered.dealId, s.dayOf(T0));
    assert.equal((await s.desk.step()).action, 'idle', 'залога нет — хранения нет');

    // Через час залога всё ещё нет: возврат покупателю и конец сделке.
    s.clock.at = T0 + 3660_000;
    const back = await s.desk.step();
    assert.equal(back.action, 'escrow_refunded', JSON.stringify(back));
    assert.equal(back.reason, 'bond_missing');
    assert.equal(back.to, s.buyer.address);
    assert.equal(s.deskRows().some((r) => r.kind === 'bond_paid'), false, 'залога не было — платить нечего');
  } finally {
    s.stop();
  }
});
