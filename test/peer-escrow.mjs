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
import { createDealLane } from '../ops/peer-agent/peer-deal-lane.mjs';
import {
  createEscrowDesk, escrowState, escrowMemoFor, createRelease, verifyRelease, verifyHold,
} from '../ops/peer-agent/peer-escrow.mjs';
import { addressFromPubPem, createOffer } from '../ops/peer-agent/peer-deals.mjs';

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
function makEset({ credit = true } = {}) {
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
    ttlSec: 3600, maxAtomic: PRICE, now,
    post: async (url, artifact) => {
      if (url === 'https://buyer.example') await toBuyer(url, artifact);
      else await toSeller(url, artifact);
    },
    pay: async (intent, meta) => { escrowPays.push({ intent, meta }); return { submitted: true, txid: TX_OUT }; },
    findPayment: async ({ dealId }) => (funded.has(dealId)
      ? { txid: TX_PAY, amountAtomic: PRICE, height: 98254 } : null),
  });
  laneA = createDealLane({
    file: path.join(dir, 'buyer.jsonl'), signer: buyer, peers: [{ address: seller.address, url: 'https://seller.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, now, getFacts: () => facts,
    escrowAddress: escrow.address,
    pay: async () => ({ submitted: true, txid: TX_PAY }),
    post: toSeller, postEscrow: toDesk,
  });
  laneB = createDealLane({
    file: path.join(dir, 'seller.jsonl'), signer: seller, peers: [{ address: buyer.address, url: 'https://buyer.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, buy: false, now, getFacts: () => facts,
    pay: async () => ({ submitted: false, reason: 'seller_never_pays' }),
    post: toBuyer,
  });
  const stop = () => fs.rmSync(dir, { recursive: true, force: true });
  return { dir, buyer, seller, escrow, clock, laneA, laneB, desk, deskRows, escrowPays, funded, stop, credit };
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
    s.funded.set(offered.dealId, true);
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
    s.funded.set(offered.dealId, true);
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
    s.funded.set(offered.dealId, true);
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
    s.funded.set(big.dealId, true);
    const bigOut = await s.desk.step();
    assert.notEqual(bigOut.action, 'escrow_held');
    assert.equal(s.escrowPays.length, 0);
    // Посредник не может быть продавцом, а адрес — мусором.
    assert.throws(() => createOffer({ ...s.buyer, to: s.seller.address, task: TASK,
      priceAtomic: PRICE, ttlSec: 3600, now: T0, escrow: s.seller.address }), /offer_escrow/);
    assert.throws(() => createOffer({ ...s.buyer, to: s.seller.address, task: TASK,
      priceAtomic: PRICE, ttlSec: 3600, now: T0, escrow: 'AGT' + 'z'.repeat(40) }), /offer_escrow/);
    assert.equal(escrowMemoFor(offer.dealId).startsWith('escrowpay:'), true);
  } finally {
    s.stop();
  }
});
