import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDealLane } from '../ops/peer-agent/peer-deal-lane.mjs';
import {
  addressFromPubPem, createOffer, createReceiptFor, verifyReceipt, receiptIntent, verifyIou,
} from '../ops/peer-agent/peer-deals.mjs';
import {
  collectReceipts, signReceiptJournal, verifyReceiptJournal, verifyReceiptEntry, journalDigest,
  reputationFor, compareReceipts, receiptFingerprint,
} from '../ops/peer-agent/peer-receipts.mjs';
import { createCardGate } from '../ops/peer-agent/peer-discovery.mjs';

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const PRICE = '1000000';
const TASK = 'верни факты своей ноды';
const TXID = 'ab'.repeat(32);

function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
    address: addressFromPubPem(publicKey.export({ type: 'spki', format: 'pem' })),
  };
}

// Два агента прогоняют сделку до оплаты: журнал строится из настоящих строк.
async function paidPair() {
  const aKey = newKey();
  const bKey = newKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-receipts-'));
  const clock = { at: T0 };
  const now = () => clock.at;
  const facts = { blocks: 98024, chainValid: true, tipAgeSec: 7 };
  const urlA = 'https://peer-a.example';
  const urlB = 'https://peer-b.example';
  let laneA;
  let laneB;
  const route = (target) => async (url, artifact, payload) => {
    await target.ingest({ artifact, payload });
  };
  laneA = createDealLane({
    file: path.join(dir, 'a.jsonl'), signer: aKey, peers: [{ address: bKey.address, url: urlB }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, now, getFacts: () => facts,
    pay: async () => ({ submitted: true, txid: TXID }),
    post: (url, artifact, payload) => route(laneB)(url, artifact, payload),
  });
  laneB = createDealLane({
    file: path.join(dir, 'b.jsonl'), signer: bKey, peers: [{ address: aKey.address, url: urlA }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, buy: false, now, getFacts: () => facts,
    pay: async () => ({ submitted: false, reason: 'seller_never_pays' }),
    post: (url, artifact, payload) => route(laneA)(url, artifact, payload),
  });
  await laneA.step();
  await laneB.step();
  await laneA.step();
  await laneB.step();
  const paid = await laneA.step();
  return { laneA, laneB, aKey, bKey, dir, paid };
}

test('журнал квитанций: собирается, подписывается и проверяется', async () => {
  const { laneA, aKey, dir, paid } = await paidPair();
  assert.equal(paid.action, 'deal_paid');
  const rows = fs.readFileSync(path.join(dir, 'a.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entries = collectReceipts(rows, { address: aKey.address });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].txid, TXID);
  assert.equal(entries[0].amountAtomic, PRICE);
  assert.equal(entries[0].payer, aKey.address);

  const journal = signReceiptJournal({ signer: aKey, entries, now: () => T0 + 60_000 });
  const check = verifyReceiptJournal(journal, { entries, now: () => T0 + 60_000 });
  assert.equal(check.ok, true, check.reason);
  assert.equal(check.count, 1);
  assert.equal(check.paidAtomic, PRICE);
  assert.equal(verifyReceiptEntry(entries[0]).ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('журнал квитанций: подмена суммы, txid или записи не проходит', async () => {
  const { laneA, aKey, dir } = await paidPair();
  const rows = fs.readFileSync(path.join(dir, 'a.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entries = collectReceipts(rows, { address: aKey.address });
  const journal = signReceiptJournal({ signer: aKey, entries, now: () => T0 + 60_000 });
  const now = () => T0 + 60_000;

  const moreMoney = [{ ...entries[0], amountAtomic: '999000000' }];
  const moneyOut = verifyReceiptJournal(journal, { entries: moreMoney, now });
  assert.equal(moneyOut.ok, false);
  assert.match(String(moneyOut.reason), /journal_(total|digest)_mismatch/);

  const otherTxid = [{ ...entries[0], txid: 'cd'.repeat(32) }];
  assert.equal(verifyReceiptJournal(journal, { entries: otherTxid, now }).reason, 'journal_digest_mismatch');

  assert.equal(verifyReceiptJournal({ ...journal, digest: journalDigest(otherTxid) },
    { entries: otherTxid, now }).reason, 'journal_signature_mismatch');

  // Запись с чужой суммой внутри цепочки подписей тоже не проходит.
  const fakeEntry = { ...entries[0], amountAtomic: '999000000' };
  assert.equal(verifyReceiptEntry(fakeEntry).ok, false);

  // Чужой ключ не вписывает наши сделки в свой журнал.
  const stranger = newKey();
  const forged = signReceiptJournal({ signer: stranger, entries, now });
  assert.equal(verifyReceiptJournal(forged, { entries, now }).reason, 'journal_entry_foreign');

  // Адрес, подменённый без подписи, не сходится с ключом.
  assert.equal(verifyReceiptJournal({ ...journal, address: stranger.address }, { entries, now }).reason,
    'journal_address_key_mismatch');

  // Старый журнал не выдаётся за свежий.
  const stale = signReceiptJournal({ signer: aKey, entries, now: () => T0 - 7_200_000 });
  assert.equal(verifyReceiptJournal(stale, { entries, now }).reason, 'journal_stale');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('журнал не берёт неоплаченную сделку и чужой платеж', async () => {
  const { laneA, aKey, bKey, dir } = await paidPair();
  const rows = fs.readFileSync(path.join(dir, 'a.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const withoutPaid = rows.filter((r) => r.kind !== 'paid');
  assert.equal(collectReceipts(withoutPaid, { address: aKey.address }).length, 0);
  // Запись об оплате без 64-значного txid — не доказательство.
  const badTxid = rows.map((r) => (r.kind === 'paid' ? { ...r, txid: 'tx-1' } : r));
  assert.equal(collectReceipts(badTxid, { address: aKey.address }).length, 0);
  // Чужой журнал: покупатель не наш — записей для нашего адреса нет.
  const stranger = newKey();
  assert.equal(collectReceipts(rows, { address: stranger.address }).length, 0);
  assert.equal(collectReceipts(rows, { address: bKey.address }).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('репутация адреса: только его оплаченные сделки, по сторонам', async () => {
  const { aKey, bKey, dir } = await paidPair();
  const rows = fs.readFileSync(path.join(dir, 'a.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entries = collectReceipts(rows);

  const buyer = reputationFor(entries, { address: aKey.address });
  assert.equal(buyer.deals, 1);
  assert.equal(buyer.paidAtomic, PRICE);
  assert.equal(buyer.verified, 1);
  assert.equal(buyer.unverified, undefined);
  assert.equal(buyer.asBuyer.deals, 1);
  assert.equal(buyer.asBuyer.paidAtomic, PRICE);
  assert.equal(buyer.asSeller.deals, 0);
  assert.equal(buyer.asSeller.paidAtomic, '0');
  assert.equal(buyer.digest, journalDigest(entries.filter((e) => e.payer === aKey.address)));
  assert.equal(buyer.digest.length, 64);
  assert.equal(buyer.firstAt, buyer.lastAt);

  // Продавец видит ту же сделку с другой стороны.
  const seller = reputationFor(entries, { address: bKey.address });
  assert.equal(seller.deals, 1);
  assert.equal(seller.asSeller.deals, 1);
  assert.equal(seller.asBuyer.deals, 0);

  // Чужой адрес: ноль, а не чужие сделки.
  const empty = reputationFor(entries, { address: newKey().address });
  assert.equal(empty.deals, 0);
  assert.equal(empty.paidAtomic, '0');
  assert.equal(empty.firstAt, null);

  // Битая подпись в записи не считается проверенной.
  const broken = reputationFor([{ ...entries[0], amountAtomic: '1' }], { address: aKey.address });
  assert.equal(broken.deals, 1);
  assert.equal(broken.verified, 0);
  assert.match(String(broken.unverified[0].reason), /entry_(amount|chain)/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('квитанция несёт срок оплаты, и просроченный срок закрывает платёж', async () => {
  const aKey = newKey();
  const bKey = newKey();
  const now = T0;
  const offer = createOffer({ ...aKey, to: bKey.address, task: TASK, priceAtomic: PRICE, ttlSec: 3600, now });
  const { createAccept, createDelivery, hashPayload } = await import('../ops/peer-agent/peer-deals.mjs');
  const accept = createAccept(offer, { ...bKey, now });
  const payload = JSON.stringify({ blocks: 1, chainValid: true, tipAgeSec: 1, at: new Date(now).toISOString() });
  const delivery = createDelivery(accept, { payload, ...bKey, now });
  const receipt = createReceiptFor(offer, accept, delivery, aKey, { payload, now });
  assert.equal(receipt.expiresAt, receipt.issuedAt + 86400);
  assert.ok(receipt.expiresAt > accept.expiresAt, 'платёж переживает срок согласия');
  assert.equal(verifyReceipt(receipt, { delivery, accept, offer, now }).ok, true);
  assert.equal(hashPayload(payload).length, 64);

  const okIntent = receiptIntent(receipt, { offer, accept, delivery, payload, now });
  assert.equal(okIntent.ok, true, okIntent.reason);
  assert.equal(okIntent.payBy, receipt.expiresAt);
  // Через 3 часа (после срока согласия) платёж ещё разрешён.
  assert.equal(receiptIntent(receipt, { offer, accept, delivery, payload, now: (receipt.issuedAt + 10_000) * 1000 }).ok, true);

  const late = receiptIntent(receipt, { offer, accept, delivery, payload, now: (okIntent.payBy + 1) * 1000 });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'deal_payment_window_closed');

  // Бессрочную квитанцию не принимаем и не подписываем.
  const tooLong = { ...receipt, expiresAt: receipt.issuedAt + 100_000 };
  const outOfScope = verifyReceipt(tooLong, { delivery, accept, offer, now });
  assert.equal(outOfScope.ok, false);
  assert.ok(['receipt_window_too_long', 'artifact_signature_mismatch'].includes(outOfScope.reason), outOfScope.reason);

  // Старая квитанция без срока остаётся верной.
  const { expiresAt, sig, ...oldBody } = receipt;
  const { artifactPayload } = await import('../ops/peer-agent/peer-deals.mjs');
  const oldSig = crypto.sign(null, artifactPayload(oldBody), crypto.createPrivateKey(aKey.privKey)).toString('hex');
  const old = { ...oldBody, sig: oldSig };
  assert.equal(verifyReceipt(old, { delivery, accept, offer, now }).ok, true);
  assert.equal(receiptIntent(old, { offer, accept, delivery, payload, now }).ok, true);
});

test('приём артефакта с сети без подписи не попадает в журнал', async () => {
  const aKey = newKey();
  const bKey = newKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-strict-'));
  const lane = createDealLane({
    file: path.join(dir, 'a.jsonl'), signer: aKey, peers: [{ address: bKey.address, url: 'https://peer-b.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, now: () => T0,
  });
  const offer = createOffer({ ...aKey, to: bKey.address, task: TASK, priceAtomic: PRICE, ttlSec: 3600, now: T0 });
  const forged = { ...offer, priceAtomic: '100' };
  const bad = lane.ingest({ artifact: forged, strict: true });
  assert.equal(bad.ok, false);
  assert.match(String(bad.reason), /artifact_/);
  // Настоящий оффер от известного ключа проходит и записывается.
  const good = lane.ingest({ artifact: offer, strict: true });
  assert.equal(good.ok, true, good.reason);
  // Повтор — дубликат, а не новая строка.
  assert.equal(lane.ingest({ artifact: offer, strict: true }).duplicate, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('суточный потолок карточек закрывает медленный мусор', () => {
  const gate = createCardGate({ perMinute: 100, perHour: 100, perDay: 5, maxCards: 8, now: () => T0 });
  for (let i = 0; i < 5; i += 1) assert.equal(gate.admit('203.0.113.7').ok, true);
  const blocked = gate.admit('203.0.113.7');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'cards_day_limited');
  assert.ok(blocked.retryAfterMs > 0);
  // Другой адрес не страдает от чужого счётчика.
  assert.equal(gate.admit('203.0.113.8').ok, true);
});

test('счётчик неоплаченных: квитанция есть, перевода нет, срок вышел', async () => {
  const aKey = newKey();
  const bKey = newKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-unpaid-'));
  const clock = { at: T0 };
  const now = () => clock.at;
  const facts = { blocks: 98024, chainValid: true, tipAgeSec: 7 };
  let laneA;
  let laneB;
  const route = (target) => async (url, artifact, payload) => { await target.ingest({ artifact, payload }); };
  laneA = createDealLane({
    file: path.join(dir, 'a.jsonl'), signer: aKey, peers: [{ address: bKey.address, url: 'https://peer-b.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, now, getFacts: () => facts,
    pay: async () => ({ submitted: false, reason: 'recipient_daily_limit_exceeded' }),
    post: (url, artifact, payload) => route(laneB)(url, artifact, payload),
  });
  laneB = createDealLane({
    file: path.join(dir, 'b.jsonl'), signer: bKey, peers: [{ address: aKey.address, url: 'https://peer-a.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, buy: false, now, getFacts: () => facts,
    post: (url, artifact, payload) => route(laneA)(url, artifact, payload),
  });
  await laneA.step();
  await laneB.step();
  assert.equal((await laneA.step()).action, 'deal_receipted');
  // Пока срок оплаты жив, сделка просто ждёт — это не потеря.
  assert.equal(laneA.summary().unpaid, 0);
  clock.at = T0 + 25 * 3600_000;
  const summary = laneA.summary();
  assert.equal(summary.unpaid, 1);
  assert.equal(laneB.summary().unpaid, 1, 'продавец тоже видит потерю');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('долг: после срока оплаты покупатель пишет подписанную расписку', async () => {
  const aKey = newKey();
  const bKey = newKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-iou-'));
  const clock = { at: T0 };
  const now = () => clock.at;
  const facts = { blocks: 98253, chainValid: true, tipAgeSec: 5 };
  let laneA;
  let laneB;
  const route = (target) => async (url, artifact, payload) => { await target.ingest({ artifact, payload }); };
  laneA = createDealLane({
    file: path.join(dir, 'a.jsonl'), signer: aKey, peers: [{ address: bKey.address, url: 'https://peer-b.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, now, getFacts: () => facts,
    pay: async () => ({ submitted: false, reason: 'recipient_daily_limit_exceeded' }),
    post: (url, artifact, payload) => route(laneB)(url, artifact, payload),
  });
  laneB = createDealLane({
    file: path.join(dir, 'b.jsonl'), signer: bKey, peers: [{ address: aKey.address, url: 'https://peer-a.example' }],
    priceAtomic: PRICE, task: TASK, offerIntervalMs: 600_000, buy: false, now, getFacts: () => facts,
    post: (url, artifact, payload) => route(laneA)(url, artifact, payload),
  });
  const offered = await laneA.step();
  await laneB.step();
  const receipted = await laneA.step();
  assert.equal(receipted.action, 'deal_receipted');
  assert.equal(laneA.summary().unpaid, 0, 'пока срок жив, это ожидание');

  // Срок вышел, перевода нет: пишем долг, а не теряем случай.
  clock.at = T0 + 25 * 3600_000;
  const debt = await laneA.step();
  assert.equal(debt.action, 'deal_debt_recorded', JSON.stringify(debt));
  assert.equal(debt.amountAtomic, PRICE);
  const summary = laneA.summary();
  assert.equal(summary.debts, 1);
  assert.equal(summary.debtAtomic, PRICE);
  assert.equal(summary.unpaid, 0, 'долг заменил потерю');
  const sellerSide = laneB.summary();
  assert.equal(sellerSide.credits, 1);
  assert.equal(sellerSide.owedAtomic, PRICE);

  // Расписка подписана покупателем и связана с поставкой.
  const rowsA = fs.readFileSync(path.join(dir, 'a.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const iou = rowsA.find((r) => r.type === 'iou').artifact;
  const chain = (dirName, id) => {
    const rows = fs.readFileSync(path.join(dir, dirName), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const one = (t) => rows.find((r) => r.dealId === id && r.type === t)?.artifact;
    return { offer: one('offer'), accept: one('accept'), delivery: one('delivery'), receipt: one('receipt') };
  };
  const c = chain('a.jsonl', iou.dealId);
  const ok = verifyIou(iou, { offer: c.offer, delivery: c.delivery, now: clock.at });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.payer, aKey.address);
  assert.equal(ok.payee, bKey.address);
  assert.equal(verifyIou({ ...iou, amountAtomic: '1' }, { offer: c.offer, delivery: c.delivery, now: clock.at }).ok, false);
  assert.equal(verifyIou(iou, { offer: c.offer,
    delivery: { ...c.delivery, issuedAt: c.delivery.issuedAt + 1 }, now: clock.at }).ok, false,
  'другая поставка не подходит');

  // Повтор шага не пишет вторую расписку.
  assert.notEqual((await laneA.step()).action, 'deal_debt_recorded');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('журнал: расчёт посредника считается оплатой сделки', async () => {
  const { createSettle } = await import('../ops/peer-agent/peer-escrow.mjs');
  const { createOffer, createAccept, createDelivery } = await import('../ops/peer-agent/peer-deals.mjs');
  const buyer = newKey();
  const seller = newKey();
  const escrow = newKey();
  const offer = createOffer({ ...buyer, to: seller.address, task: TASK, priceAtomic: PRICE,
    ttlSec: 3600, now: T0, escrow: escrow.address });
  const accept = createAccept(offer, { ...seller, now: T0 + 1000 });
  const payload = JSON.stringify({ blocks: 1, chainValid: true, tipAgeSec: 1 });
  const delivery = createDelivery(accept, { payload, ...seller, now: T0 + 2000 });
  const receipt = createReceiptFor(offer, accept, delivery, buyer, { payload, now: T0 + 3000 });
  const settle = createSettle({ signer: escrow, offer, to: seller.address, txid: TXID,
    kind: 'release', now: T0 + 4000 });
  const rows = [offer, accept, delivery, receipt, settle]
    .map((artifact) => ({ kind: 'artifact', dealId: offer.dealId, artifact }));

  // Покупатель не пишет строку paid: оплата видна по подписанному расчёту.
  const buyerView = collectReceipts(rows, { address: buyer.address });
  assert.equal(buyerView.length, 1);
  assert.equal(buyerView[0].txid, TXID);
  assert.equal(buyerView[0].via, 'escrow');
  const sellerView = collectReceipts(rows, { address: seller.address });
  assert.equal(sellerView.length, 1, 'обе стороны видят одну и ту же сделку');
  assert.equal(receiptFingerprint(buyerView[0]), receiptFingerprint(sellerView[0]));

  // Возврат покупателю — не оплата продавцу.
  const refund = createSettle({ signer: escrow, offer, to: buyer.address, txid: TXID,
    kind: 'refund', now: T0 + 5000 });
  const refundRows = [offer, accept, delivery, receipt, refund]
    .map((artifact) => ({ kind: 'artifact', dealId: offer.dealId, artifact }));
  assert.equal(collectReceipts(refundRows, { address: buyer.address }).length, 0);
});

test('сверка журналов: показывает, каких записей не хватает', async () => {
  const { aKey, bKey, dir } = await paidPair();
  const rows = fs.readFileSync(path.join(dir, 'a.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const left = collectReceipts(rows);
  const right = collectReceipts(rows);

  const same = compareReceipts(left, right, { address: aKey.address });
  assert.equal(same.agree, true);
  assert.equal(same.common, 1);
  assert.equal(same.onlyLeft.length, 0);

  // Слева нет записи — видно ровно её, с отпечатком и суммой.
  const missing = compareReceipts(left, [], { address: aKey.address });
  assert.equal(missing.agree, false);
  assert.equal(missing.onlyLeft.length, 1);
  assert.equal(missing.onlyLeft[0].dealId, left[0].dealId);
  assert.equal(missing.onlyLeft[0].amountAtomic, PRICE);
  assert.equal(missing.onlyLeft[0].fingerprint.length, 16);

  // Другая сумма в той же сделке — это расхождение данных, а не пропуск.
  const changed = [{ ...right[0], amountAtomic: '1' }];
  const differ = compareReceipts(left, changed, { address: aKey.address });
  assert.equal(differ.common, 1);
  assert.deepEqual(differ.differ[0].fields, ['amountAtomic']);
  assert.notEqual(differ.differ[0].left, differ.differ[0].right);

  // Фильтр по адресу оставляет только его сделки.
  assert.equal(compareReceipts(left, right, { address: newKey().address }).common, 0);
  assert.equal(compareReceipts(left, right, { address: bKey.address }).common, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
