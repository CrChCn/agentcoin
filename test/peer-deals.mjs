import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createOffer, verifyOffer, createAccept, verifyAccept, createDelivery, verifyDelivery,
  createReceiptFor, verifyReceipt, dealStatus, receiptIntent, dealIdFor, hashPayload,
  artifactHash, artifactPayload, signerFromWallet, addressFromPubPem, shortDeal, paymentMemoFor,
} from '../ops/peer-agent/peer-deals.mjs';
import { addressFromPub } from '../core.mjs';

function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return { privKey, pub, address: addressFromPubPem(pub) };
}

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const TASK = 'проверь высоту цепи и свежесть верхнего блока';
const PRICE = '1000000';

function chain({ now = NOW, ttlSec = 3600 } = {}) {
  const buyer = newKey();
  const seller = newKey();
  const offer = createOffer({
    ...buyer, to: seller.address, task: TASK, priceAtomic: PRICE, ttlSec, now, nonce: 'ab'.repeat(16),
  });
  const accept = createAccept(offer, { ...seller, now: now + 1_000 });
  const payload = JSON.stringify({ blocks: 97303, chainValid: true, tipAgeSec: 12 });
  const delivery = createDelivery(accept, { payload, ...seller, now: now + 2_000 });
  const receipt = createReceiptFor(offer, accept, delivery, buyer, { payload, now: now + 3_000 });
  return { buyer, seller, offer, accept, delivery, receipt, payload };
}

// Продавец ищет оплату по тому же memo, что ставит платёжный адаптер:
// peerpay:<16 hex от sha256("<UTC-день>:deal:<id>")>.
test('memo оплаты сделки совпадает с memo платёжного адаптера', () => {
  const { offer } = chain();
  const day = '2026-12-10';
  const expected = 'peerpay:' + crypto.createHash('sha256')
    .update(`${day}:deal:${offer.dealId}`, 'utf8').digest('hex').slice(0, 16);
  assert.equal(paymentMemoFor(offer.dealId, day), expected);
  assert.match(paymentMemoFor(offer.dealId, day), /^peerpay:[0-9a-f]{16}$/);
  assert.throws(() => paymentMemoFor('not-a-deal', day), /deal_id_invalid/);
  assert.throws(() => paymentMemoFor(offer.dealId, '10.12.2026'), /day_invalid/);
});

test('сделка проходит всю цепочку и даёт намерение платежа', () => {
  const c = chain();
  assert.equal(c.offer.dealId, dealIdFor(c.offer));
  assert.equal(verifyOffer(c.offer, { now: NOW }).ok, true);
  assert.equal(verifyAccept(c.accept, { offer: c.offer, now: NOW }).ok, true);
  assert.equal(verifyDelivery(c.delivery, { accept: c.accept, payload: c.payload, now: NOW }).ok, true);
  assert.equal(verifyReceipt(c.receipt, {
    delivery: c.delivery, accept: c.accept, offer: c.offer, now: NOW,
  }).ok, true);

  const status = dealStatus([c.offer, c.accept, c.delivery, c.receipt], { now: NOW + 4_000 });
  assert.equal(status.ok, true);
  assert.equal(status.status, 'receipted');
  assert.equal(status.dealId, c.offer.dealId);

  const out = receiptIntent(c.receipt, {
    offer: c.offer, accept: c.accept, delivery: c.delivery, payload: c.payload, now: NOW + 4_000,
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.intent, { id: 'deal:' + c.offer.dealId, recipient: c.seller.address, amountAtomic: PRICE });
  assert.equal(out.payee, c.seller.address);
  assert.equal(shortDeal(c.offer.dealId).length, 17);
});

test('статус сделки виден на каждом шаге и по сроку', () => {
  const c = chain();
  assert.equal(dealStatus([c.offer], { now: NOW }).status, 'offered');
  assert.equal(dealStatus([c.offer, c.accept], { now: NOW }).status, 'accepted');
  assert.equal(dealStatus([c.offer, c.accept, c.delivery], { now: NOW }).status, 'delivered');
  const late = NOW + 4_000 + 3_600_000;
  assert.equal(dealStatus([c.offer, c.accept], { now: late }).status, 'expired');
  assert.equal(dealStatus([c.offer], { now: nowSec(c.offer) }).status, 'offered');
  assert.equal(dealStatus([], { now: NOW }).reason, 'deal_offer_missing');
  assert.equal(dealStatus([c.offer, { ...c.accept }, c.accept], { now: NOW }).reason, 'deal_accept_duplicated');
});

function nowSec(offer) { return (offer.issuedAt + 10) * 1000; }

test('подмена цены, задачи и связей ломает проверку', () => {
  const c = chain();
  // цена вне подписи
  const cheaper = { ...c.offer, priceAtomic: '1' };
  assert.equal(verifyOffer(cheaper, { now: NOW }).reason, 'artifact_signature_mismatch');
  // та же подпись, но номер сделки не выводится из условий
  const wrongId = { ...c.offer, task: 'другая задача' };
  assert.equal(verifyOffer(wrongId, { now: NOW }).reason, 'artifact_signature_mismatch');

  const other = chain();
  assert.equal(verifyAccept({ ...c.accept, offerHash: artifactHash(other.offer) }, { offer: c.offer, now: NOW }).ok, false);
  assert.equal(verifyDelivery({ ...c.delivery, acceptHash: artifactHash(other.accept) }, {
    accept: c.accept, payload: c.payload, now: NOW,
  }).reason, 'artifact_signature_mismatch');
  assert.equal(verifyReceipt(other.receipt, {
    delivery: c.delivery, accept: c.accept, offer: c.offer, now: NOW,
  }).reason, 'receipt_deal_mismatch');
});

test('поставку проверяют по байтам результата', () => {
  const c = chain();
  const fake = JSON.stringify({ blocks: 1, chainValid: true, tipAgeSec: 1 });
  assert.equal(verifyDelivery(c.delivery, { accept: c.accept, payload: fake, now: NOW }).reason,
    'delivery_size_mismatch');
  const same = fake.padEnd(c.payload.length, ' ');
  assert.equal(verifyDelivery(c.delivery, { accept: c.accept, payload: same, now: NOW }).reason,
    'delivery_result_mismatch');
  assert.throws(() => createReceiptFor(c.offer, c.accept, c.delivery, c.buyer, {
    payload: same, now: NOW + 3_000,
  }), /receipt_delivery_invalid/);
  const out = receiptIntent(c.receipt, {
    offer: c.offer, accept: c.accept, delivery: c.delivery, payload: fake, now: NOW + 3_000,
  });
  assert.equal(out.reason, 'delivery_size_mismatch');
});

test('чужой ключ и чужая сторона не подписывают шаг', () => {
  const c = chain();
  const stranger = newKey();
  assert.throws(() => createAccept(c.offer, { ...stranger, now: NOW }), /accept_signer_not_seller/);
  assert.throws(() => createDelivery(c.accept, {
    payload: '{}', ...stranger, now: NOW,
  }), /delivery_signer_not_seller/);
  assert.throws(() => createReceiptFor(c.offer, c.accept, c.delivery, stranger, {
    payload: c.payload, now: NOW,
  }), /receipt_signer_not_payer/);
  const resold = newKey();
  assert.equal(verifyOffer(c.offer, { now: NOW, expectTo: resold.address }).reason, 'offer_wrong_seller');
  assert.throws(() => createOffer({ ...newKey(), to: 'AGT' + 'a'.repeat(40), task: TASK, priceAtomic: '0' }),
    /amount_invalid/);
});

test('квитанция на другую сумму не разрешает платёж', () => {
  const c = chain();
  const smaller = {
    v: 1, type: 'receipt', dealId: c.offer.dealId, from: c.buyer.address,
    pub: c.buyer.pub, to: c.seller.address,
    deliveryHash: artifactHash(c.delivery), amountAtomic: '1', issuedAt: NOW / 1000 + 4,
  };
  smaller.sig = crypto.sign(null, artifactPayload(smaller), crypto.createPrivateKey(c.buyer.privKey)).toString('hex');
  assert.equal(verifyReceipt(smaller, {
    delivery: c.delivery, accept: c.accept, offer: c.offer, now: NOW + 5_000,
  }).reason, 'receipt_amount_mismatch');
  assert.equal(receiptIntent(smaller, {
    offer: c.offer, accept: c.accept, delivery: c.delivery, now: NOW + 5_000,
  }).reason, 'receipt_amount_mismatch');
});

test('сроки: просроченный оффер, поздняя поставка, закрытое окно платежа', () => {
  const c = chain({ ttlSec: 120 });
  assert.equal(verifyOffer(c.offer, { now: NOW }).ok, true);
  assert.equal(verifyOffer(c.offer, { now: NOW + 121_000 }).reason, 'offer_expired');
  assert.equal(verifyAccept(c.accept, { offer: c.offer, now: NOW + 121_000 }).reason, 'accept_expired');

  const late = chain();
  const lateDeliveryNow = (late.accept.expiresAt + 301) * 1000;
  const lateDelivery = createDelivery(late.accept, {
    payload: late.payload, ...late.seller, now: lateDeliveryNow,
  });
  assert.equal(verifyDelivery(lateDelivery, { accept: late.accept, payload: late.payload, now: lateDeliveryNow }).reason,
    'delivery_after_deadline');

  // Квитанция даёт сутки на платёж: дневной лимит успевает сброситься.
  assert.equal(receiptIntent(c.receipt, {
    offer: c.offer, accept: c.accept, delivery: c.delivery,
    now: (c.accept.expiresAt + 3600) * 1000,
  }).ok, true);
  const closed = (c.receipt.expiresAt + 1) * 1000;
  assert.equal(receiptIntent(c.receipt, {
    offer: c.offer, accept: c.accept, delivery: c.delivery, now: closed,
  }).reason, 'deal_payment_window_closed');
  assert.throws(() => createOffer({ ...newKey(), to: newKey().address, task: TASK, priceAtomic: PRICE, ttlSec: 30 }),
    /ttl_out_of_range/);
  assert.throws(() => createOffer({ ...newKey(), to: newKey().address, task: ' ', priceAtomic: PRICE }),
    /task_required/);
});

test('залог продавца: требование в оффере, подпись в согласии', () => {
  const buyer = newKey();
  const seller = newKey();
  const BOND = '500000';
  const offer = createOffer({ ...buyer, to: seller.address, task: TASK, priceAtomic: PRICE,
    ttlSec: 3600, now: NOW, bondAtomic: BOND });
  assert.equal(offer.bondAtomic, BOND);
  assert.equal(verifyOffer(offer, { now: NOW }).ok, true);

  // Залог входит в подпись: подмена суммы ломает оффер.
  assert.equal(verifyOffer({ ...offer, bondAtomic: '1' }, { now: NOW }).reason, 'artifact_signature_mismatch');

  // Продавец подтверждает залог подписью, по умолчанию — требуемый.
  const accept = createAccept(offer, { ...seller, now: NOW + 1_000 });
  assert.equal(accept.bondAtomic, BOND);
  assert.equal(verifyAccept(accept, { offer, now: NOW + 1_000 }).ok, true);

  // Старая нода не знает поля: её согласие подписано верно, но залога нет.
  const signAccept = (fields) => {
    const body = { v: offer.v, type: 'accept', dealId: offer.dealId, from: seller.address, pub: seller.pub,
      to: offer.from, offerHash: artifactHash(offer), issuedAt: accept.issuedAt, expiresAt: accept.expiresAt, ...fields };
    body.sig = crypto.sign(null, artifactPayload(body), crypto.createPrivateKey(seller.privKey)).toString('hex');
    return body;
  };
  assert.equal(verifyAccept(signAccept({}), { offer, now: NOW + 1_000 }).reason, 'accept_bond_missing');
  assert.equal(verifyAccept(signAccept({ bondAtomic: '1' }), { offer, now: NOW + 1_000 }).reason, 'accept_bond_low');
  assert.equal(verifyAccept(signAccept({ bondAtomic: '500000' }), { offer, now: NOW + 1_000 }).ok, true);

  // Без требования залога старый путь не меняется.
  const plain = chain();
  assert.equal(plain.offer.bondAtomic, undefined);
  assert.equal(plain.accept.bondAtomic, undefined);
  assert.equal(verifyAccept(plain.accept, { offer: plain.offer, now: NOW + 1_000 }).ok, true);

  // Залог больше цены — не залог, а второй платёж.
  assert.throws(() => createOffer({ ...newKey(), to: seller.address, task: TASK, priceAtomic: '100',
    ttlSec: 3600, now: NOW, bondAtomic: '101' }), /offer_bond_too_large/);
  assert.throws(() => createOffer({ ...newKey(), to: seller.address, task: TASK, priceAtomic: PRICE,
    ttlSec: 3600, now: NOW, bondAtomic: '0' }), /offer_bond_amount_invalid/);
});

test('кошелёк агента даёт тот же адрес и ключ', () => {
  const k = newKey();
  // Адрес сделки обязан совпадать с адресом кошелька сети (core.createWallet).
  assert.equal(addressFromPubPem(k.pub), addressFromPub(k.pub));
  const signer = signerFromWallet({ address: k.address, pub: k.pub, privKey: k.privKey });
  assert.equal(signer.address, k.address);
  assert.match(signer.pub, /^-----BEGIN PUBLIC KEY-----/);
  const derived = signerFromWallet({ address: k.address, privKey: k.privKey });
  assert.equal(derived.address, k.address);
  assert.throws(() => signerFromWallet({ address: newKey().address, privKey: k.privKey, pub: k.pub }),
    /wallet_address_key_mismatch/);
  assert.throws(() => signerFromWallet({ address: k.address }), /wallet_private_key_missing/);
  assert.equal(hashPayload('abc'), crypto.createHash('sha256').update('abc').digest('hex'));
});
