/* Тест приёма сделки по настоящему HTTP: POST /deal без HMAC.

   Проверяем не модуль ленты, а путь целиком: сокет → разбор тела →
   строгий приём (подписи и связи) → запись в файл ленты. Все четыре
   артефакта идут так, как их шлёт чужая нода: без общего секрета.
*/
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../ops/peer-agent/peer-agent-prototype-v5.mjs';
import { createDealLane } from '../ops/peer-agent/peer-deal-lane.mjs';
import {
  addressFromPubPem, createOffer, createAccept, createDelivery, createReceiptFor,
} from '../ops/peer-agent/peer-deals.mjs';

const T0 = Date.UTC(2026, 11, 10, 22, 0, 0);
const PRICE = '1000000';
const TASK = 'верни проверяемые факты своей ноды';

function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return { privKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), pub, address: addressFromPubPem(pub) };
}

function factsPayload(at) {
  return JSON.stringify({ blocks: 98253, chainValid: true, tipAgeSec: 5, at: new Date(at).toISOString() });
}

// Своя лента покупателя за настоящим сервером. Секрета нет: чужой ноде
// он тоже недоступен, значит HMAC в запросах не будет.
async function startDealServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-deal-http-'));
  const buyer = newKey();
  const seller = newKey();
  const file = path.join(dir, 'deals.jsonl');
  const lane = createDealLane({
    file, signer: buyer, peers: [{ address: seller.address, url: 'https://peer-b.example' }],
    priceAtomic: PRICE, task: TASK, buy: false, now: () => T0,
    getFacts: () => ({ blocks: 98253, chainValid: true, tipAgeSec: 5 }),
  });
  const server = createServer({
    name: 'deal-http', secret: '', allowUnsigned: false, adminToken: '', listenHost: '127.0.0.1',
    inbox: path.join(dir, 'inbox.jsonl'),
    receivedIdsFile: path.join(dir, 'ids.jsonl'),
    jobsFile: path.join(dir, 'jobs.jsonl'),
    dealsFile: file,
    getMemory: () => ({ ticks: 1, address: buyer.address, facts: {} }),
    getFacts: () => ({ blocks: 98253, chainValid: true, tipAgeSec: 5 }),
    now: () => T0,
    dealsOn: true,
    getLane: () => lane,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (artifact, payload) => {
    const body = JSON.stringify({ artifact, ...(payload === undefined ? {} : { payload }) });
    const res = await fetch(base + '/deal', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    return { status: res.status, body: await res.json() };
  };
  const rows = () => (fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { lane, buyer, seller, post, rows, stop, base, file };
}

test('все четыре артефакта проходят POST /deal без HMAC и дают квитанцию', async () => {
  const s = await startDealServer();
  try {
    const offer = createOffer({ ...s.buyer, to: s.seller.address, task: TASK, priceAtomic: PRICE, ttlSec: 3600, now: T0 });
    const postedOffer = await s.post(offer);
    assert.equal(postedOffer.status, 200, JSON.stringify(postedOffer.body));
    assert.equal(postedOffer.body.status, 'offered');
    assert.equal(s.rows().length, 1);

    const accept = createAccept(offer, { ...s.seller, now: T0 + 60_000 });
    const postedAccept = await s.post(accept);
    assert.equal(postedAccept.status, 200, JSON.stringify(postedAccept.body));
    assert.equal(postedAccept.body.status, 'accepted');

    const payload = factsPayload(T0 + 120_000);
    const delivery = createDelivery(accept, { payload, ...s.seller, now: T0 + 120_000 });
    const postedDelivery = await s.post(delivery, payload);
    assert.equal(postedDelivery.status, 200, JSON.stringify(postedDelivery.body));
    assert.equal(postedDelivery.body.status, 'delivered');

    const receipt = createReceiptFor(offer, accept, delivery, s.buyer, { payload, now: T0 + 180_000 });
    const postedReceipt = await s.post(receipt);
    assert.equal(postedReceipt.status, 200, JSON.stringify(postedReceipt.body));
    assert.equal(postedReceipt.body.status, 'receipted');

    // Лента видит целую цепочку, а не четыре отдельных файла.
    const status = s.lane.statusOf(offer.dealId);
    assert.equal(status.ok, true, status.reason);
    assert.equal(status.status, 'receipted');
    // Проверка поставки записалась в приёме и прошла: блоки видны в вердикте.
    const check = s.rows().find((r) => r.kind === 'delivery_check');
    assert.equal(check.ok, true);
    assert.equal(check.blocks, 98253);
    // Повтор по сети — дубликат, а не вторая строка.
    const again = await s.post(offer);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(s.rows().length, 5, 'четыре артефакта и вердикт, без дубля');
  } finally {
    await s.stop();
  }
});

test('POST /deal без HMAC: подмена подписи и разрыв цепочки не пишутся', async () => {
  const s = await startDealServer();
  try {
    // Оффер с подменённой ценой: подпись не сходится.
    const offer = createOffer({ ...s.buyer, to: s.seller.address, task: TASK, priceAtomic: PRICE, ttlSec: 3600, now: T0 });
    const forged = { ...offer, priceAtomic: '100' };
    const badOffer = await s.post(forged);
    assert.equal(badOffer.status, 400);
    assert.match(String(badOffer.body.reason), /artifact_signature_mismatch|artifact_address_key_mismatch/);
    assert.equal(s.rows().length, 0, 'отказ не оставляет строк');

    // Согласие без оффера: связи проверить нечем.
    const other = createOffer({ ...s.buyer, to: s.seller.address, task: TASK, priceAtomic: PRICE,
      ttlSec: 3600, now: T0, nonce: 'a'.repeat(32) });
    const orphanAccept = createAccept(other, { ...s.seller, now: T0 + 60_000 });
    const noOffer = await s.post(orphanAccept);
    assert.equal(noOffer.status, 400);
    assert.equal(noOffer.body.reason, 'offer_missing');
    assert.equal(s.rows().length, 0);

    // Поставка с другим телом: хеш результата не совпадает с подписью.
    const postedOffer = await s.post(other);
    assert.equal(postedOffer.status, 200);
    const accept = createAccept(other, { ...s.seller, now: T0 + 60_000 });
    assert.equal((await s.post(accept)).status, 200);
    const payload = factsPayload(T0 + 120_000);
    const delivery = createDelivery(accept, { payload, ...s.seller, now: T0 + 120_000 });
    const tampered = payload.replace('98253', '98254');
    const badDelivery = await s.post(delivery, tampered);
    assert.equal(badDelivery.status, 400);
    assert.match(String(badDelivery.body.reason), /delivery_(result|size)_mismatch/);
    assert.equal(s.rows().length, 2, 'оффер и согласие есть, битой поставки нет');

    // Чужой ключ под нашим адресом не пройдёт даже с верной формой.
    const stranger = newKey();
    const impostor = createOffer({ ...stranger, to: s.seller.address, task: TASK, priceAtomic: PRICE,
      ttlSec: 3600, now: T0 });
    const wrongKey = await s.post({ ...impostor, from: s.buyer.address });
    assert.equal(wrongKey.status, 400);
    assert.equal(wrongKey.body.reason, 'artifact_address_key_mismatch');
  } finally {
    await s.stop();
  }
});

test('GET /reputation/<адрес>: цифры из своего журнала, без пароля', async () => {
  const s = await startDealServer();
  try {
    const offer = createOffer({ ...s.buyer, to: s.seller.address, task: TASK, priceAtomic: PRICE, ttlSec: 3600, now: T0 });
    assert.equal((await s.post(offer)).status, 200);
    const accept = createAccept(offer, { ...s.seller, now: T0 + 60_000 });
    assert.equal((await s.post(accept)).status, 200);
    const payload = factsPayload(T0 + 120_000);
    const delivery = createDelivery(accept, { payload, ...s.seller, now: T0 + 120_000 });
    assert.equal((await s.post(delivery, payload)).status, 200);
    const receipt = createReceiptFor(offer, accept, delivery, s.buyer, { payload, now: T0 + 180_000 });
    assert.equal((await s.post(receipt)).status, 200);

    // До перевода репутации нет: обещание — не оплата.
    const before = await (await fetch(s.base + '/reputation/' + s.buyer.address)).json();
    assert.equal(before.ok, true);
    assert.equal(before.deals, 0);
    assert.equal(before.paidAtomic, '0');
    assert.equal(before.self, true);
    assert.equal(before.source, 'local_receipts');

    fs.appendFileSync(s.file, JSON.stringify({ kind: 'paid', at: T0 + 200_000, dealId: offer.dealId,
      txid: 'ab'.repeat(32), payee: s.seller.address, amountAtomic: PRICE }) + '\n');

    const buyer = await (await fetch(s.base + '/reputation/' + s.buyer.address)).json();
    assert.equal(buyer.deals, 1);
    assert.equal(buyer.paidAtomic, PRICE);
    assert.equal(buyer.verified, 1);
    assert.equal(buyer.asBuyer.deals, 1);
    assert.equal(buyer.asSeller.deals, 0);
    assert.equal(buyer.digest.length, 64);
    // Содержимое поставки не отдаётся даже в репутации.
    assert.equal(JSON.stringify(buyer).includes('98253'), false);

    const seller = await (await fetch(s.base + '/reputation/' + s.seller.address)).json();
    assert.equal(seller.deals, 1);
    assert.equal(seller.self, false);
    assert.equal(seller.asSeller.deals, 1);
    assert.equal(seller.asBuyer.deals, 0);

    // Неизвестный адрес — нули, а не ошибка.
    const stranger = await (await fetch(s.base + '/reputation/AGT' + 'f'.repeat(40))).json();
    assert.equal(stranger.ok, true);
    assert.equal(stranger.deals, 0);

    // Кривой адрес — 400.
    const bad = await fetch(s.base + '/reputation/not-an-address');
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'address_invalid');
  } finally {
    await s.stop();
  }
});

test('GET /deal/<id>/proof: пакет проверяется без пароля, короткий txid виден', async () => {
  const s = await startDealServer();
  try {
    const offer = createOffer({ ...s.buyer, to: s.seller.address, task: TASK, priceAtomic: PRICE, ttlSec: 3600, now: T0 });
    assert.equal((await s.post(offer)).status, 200);
    const accept = createAccept(offer, { ...s.seller, now: T0 + 60_000 });
    assert.equal((await s.post(accept)).status, 200);
    const payload = factsPayload(T0 + 120_000);
    const delivery = createDelivery(accept, { payload, ...s.seller, now: T0 + 120_000 });
    assert.equal((await s.post(delivery, payload)).status, 200);
    const receipt = createReceiptFor(offer, accept, delivery, s.buyer, { payload, now: T0 + 180_000 });
    assert.equal((await s.post(receipt)).status, 200);

    const res = await fetch(s.base + '/deal/' + offer.dealId + '/proof');
    assert.equal(res.status, 200);
    const proof = await res.json();
    assert.equal(proof.ok, true);
    assert.equal(proof.verified, true);
    assert.equal(proof.status, 'receipted');
    assert.equal(proof.dealId, offer.dealId);
    assert.equal(proof.parties.payer, s.buyer.address);
    assert.equal(proof.parties.seller, s.seller.address);
    assert.equal(proof.priceAtomic, PRICE);
    // Залог виден в пакете: в этой сделке его нет.
    assert.deepEqual(proof.bond,
      { requiredAtomic: null, committedAtomic: null, seenTxid: null, paidTo: null });
    assert.equal(proof.chain.offer.dealId, offer.dealId);
    assert.equal(proof.chain.receipt.amountAtomic, PRICE);
    assert.equal(proof.delivery.resultHash, delivery.resultHash);
    assert.equal(proof.delivery.resultSize, Buffer.byteLength(payload));
    // Содержимое поставки наружу не уходит: только хеш и размер.
    assert.equal(JSON.stringify(proof).includes('98253'), false);
    assert.equal(proof.escrow.hold, null);
    assert.equal(proof.payments.length, 0);

    // Нет сделки — 404, а не пустой пакет.
    const missing = await fetch(s.base + '/deal/' + 'a'.repeat(32) + '/proof');
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'deal_not_found');

    // Короткий txid в журнале виден как неполный: /txproof ждёт 64 hex.
    fs.appendFileSync(s.file, JSON.stringify({ kind: 'paid', at: T0, dealId: offer.dealId,
      txid: 'abc123', payee: s.seller.address, amountAtomic: PRICE }) + '\n');
    const short = await (await fetch(s.base + '/deal/' + offer.dealId + '/proof')).json();
    assert.equal(short.payments.length, 1);
    assert.equal(short.payments[0].complete, false);
    assert.equal(short.payments[0].proof, undefined);
    assert.match(String(short.payments[0].hint), /txid_incomplete/);
  } finally {
    await s.stop();
  }
});
