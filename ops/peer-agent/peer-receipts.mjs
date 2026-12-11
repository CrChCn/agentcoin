/* peer-receipts.mjs — доказуемый журнал оплаченных сделок.

   Зачем: карточка говорит «я продал 9 сделок». Это слово владельца ключа.
   Журнал квитанций даёт больше: цепочку подписей (оффер → согласие →
   поставка → квитанция) и txid перевода по каждой сделке. Любой участник
   пересчитывает журнал сам, без доверия к тому, кто его отдал.

   Что внутри записи:
     dealId, payer, payee, amountAtomic, task, receiptedAt,
     txid (перевод в цепи), height (блок перевода),
     chain: { offer, accept, delivery, receipt } — четыре подписанных артефакта.

   Чего здесь нет: результата поставки. В журнал идёт только resultHash из
   артефакта delivery. Кто получил результат, может сверить его сам.

   Модуль чистый: ни сети, ни файлов. Строки читает вызывающий.
*/
'use strict';

import crypto from 'node:crypto';
import {
  addressFromPubPem, verifyOffer, verifyAccept, verifyDelivery, verifyReceipt,
} from './peer-deals.mjs';

export const JOURNAL_VERSION = 1;
export const MAX_JOURNAL_ENTRIES = 200;
export const JOURNAL_MAX_AGE_SEC = 3600;

const SIG_RE = /^[0-9a-f]{128}$/;
const TXID_RE = /^[0-9a-f]{64}$/;

// Порядок полей фиксирован: подпись не зависит от порядка ключей в JSON.
const JOURNAL_FIELDS = ['v', 'address', 'pub', 'count', 'paidAtomic', 'digest', 'at'];

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function journalPayload(journal) {
  return Buffer.from(JSON.stringify(JOURNAL_FIELDS.map((k) => (journal?.[k] === undefined ? null : journal[k]))), 'utf8');
}

function sortById(rows) {
  return rows.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0));
}

/* Журнал = только то, что можно проверить: четыре артефакта и txid.
   Недоплаченная сделка в журнал не попадает: квитанция без перевода —
   это обещание, а не факт. */
export function collectReceipts(rows, { address = '', limit = MAX_JOURNAL_ENTRIES } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : [];
  const deals = new Map();
  for (const row of list) {
    if (row.kind !== 'artifact' || !row.artifact?.dealId) continue;
    const id = String(row.artifact.dealId);
    if (!deals.has(id)) deals.set(id, { artifacts: {}, payment: null });
    const entry = deals.get(id);
    if (entry.artifacts[row.artifact.type]) continue;
    entry.artifacts[row.artifact.type] = row.artifact;
  }
  for (const row of list) {
    if (row.kind !== 'paid' && row.kind !== 'seller_paid') continue;
    const id = String(row.dealId || '');
    const entry = deals.get(id);
    if (!entry || !TXID_RE.test(String(row.txid || ''))) continue;
    // Своя запись об оплате точнее находки продавца: у неё есть сумма.
    if (!entry.payment || (row.kind === 'paid' && entry.payment.kind !== 'paid')) entry.payment = row;
  }
  // Сделка через посредника: покупатель не пишет строку paid, вместо неё —
  // подписанный расчёт посредника. Без этого две стороны считали по-разному.
  for (const row of list) {
    if (row.kind !== 'artifact' || row.artifact?.type !== 'escrow_settle') continue;
    const settle = row.artifact;
    if (String(settle.kind) !== 'release' || !TXID_RE.test(String(settle.txid || ''))) continue;
    const entry = deals.get(String(settle.dealId || ''));
    if (!entry || entry.payment) continue;
    entry.payment = { kind: 'escrow_release', txid: settle.txid, height: null, amountAtomic: settle.amountAtomic };
  }
  const out = [];
  for (const [dealId, { artifacts, payment }] of deals) {
    const { offer, accept, delivery, receipt } = artifacts;
    if (!offer || !accept || !delivery || !receipt) continue;
    if (!payment) continue;
    if (address && offer.from !== address && offer.to !== address) continue;
    out.push({
      dealId,
      payer: offer.from,
      payee: offer.to,
      amountAtomic: String(offer.priceAtomic || ''),
      task: String(offer.task || ''),
      receiptedAt: Number(receipt.issuedAt) || 0,
      txid: String(payment.txid),
      via: payment.kind === 'escrow_release' ? 'escrow' : 'direct',
      height: Number.isFinite(Number(payment.height)) ? Number(payment.height) : null,
      chain: { offer, accept, delivery, receipt },
    });
  }
  out.sort((a, b) => a.receiptedAt - b.receiptedAt || String(a.dealId).localeCompare(String(b.dealId)));
  return out.slice(-limit);
}

// Отпечаток одной записи: четыре поля, которые стороны обязаны видеть
// одинаково. Расхождение здесь — не придирка, а разные факты об одной сделке.
export function receiptFingerprint(entry) {
  const row = [String(entry?.dealId || ''), String(entry?.txid || ''),
    String(entry?.amountAtomic || ''), Number(entry?.receiptedAt) || 0];
  return crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex').slice(0, 16);
}

/* Сверка двух журналов: что есть у одной стороны и нет у другой, и где
   отпечатки одной сделки расходятся. Работает без доверия: обе стороны
   проверяют подписи сами. */
export function compareReceipts(left, right, { address = '' } = {}) {
  const pick = (list) => {
    const map = new Map();
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry?.dealId) continue;
      if (address && entry.payer !== address && entry.payee !== address) continue;
      map.set(String(entry.dealId), entry);
    }
    return map;
  };
  const a = pick(left);
  const b = pick(right);
  const brief = (entry) => ({ dealId: String(entry.dealId), fingerprint: receiptFingerprint(entry),
    receiptedAt: Number(entry.receiptedAt) || 0, amountAtomic: String(entry.amountAtomic || ''),
    txid: String(entry.txid || ''), payer: entry.payer || '', payee: entry.payee || '' });
  const onlyLeft = [...a.keys()].filter((id) => !b.has(id)).map((id) => brief(a.get(id)));
  const onlyRight = [...b.keys()].filter((id) => !a.has(id)).map((id) => brief(b.get(id)));
  const differ = [];
  for (const [id, one] of a) {
    const two = b.get(id);
    if (!two) continue;
    const fields = [];
    if (String(one.txid) !== String(two.txid)) fields.push('txid');
    if (String(one.amountAtomic) !== String(two.amountAtomic)) fields.push('amountAtomic');
    if ((Number(one.receiptedAt) || 0) !== (Number(two.receiptedAt) || 0)) fields.push('receiptedAt');
    if (fields.length) differ.push({ dealId: id, fields,
      left: receiptFingerprint(one), right: receiptFingerprint(two) });
  }
  return {
    address, left: { count: a.size, digest: journalDigest([...a.values()]) },
    right: { count: b.size, digest: journalDigest([...b.values()]) },
    common: [...a.keys()].filter((id) => b.has(id)).length,
    onlyLeft, onlyRight, differ,
    agree: onlyLeft.length === 0 && onlyRight.length === 0 && differ.length === 0,
  };
}

// Отпечаток журнала: четыре поля на сделку, порядок по dealId.
// Подмена суммы, txid или сделки меняет отпечаток.
export function journalDigest(entries) {
  const rows = (Array.isArray(entries) ? entries : []).map((e) => ([
    String(e?.dealId || ''), String(e?.txid || ''),
    String(e?.amountAtomic || ''), Number(e?.receiptedAt) || 0,
  ]));
  return sha256Hex(Buffer.from(JSON.stringify(sortById(rows)), 'utf8'));
}

export function paidTotal(entries) {
  return (Array.isArray(entries) ? entries : []).reduce((sum, e) => {
    try { return sum + BigInt(String(e?.amountAtomic || '0')); } catch { return sum; }
  }, 0n).toString();
}

// Подпись журнала: адрес выводится из того же ключа, что и адрес сделки,
// поэтому журнал нельзя выдать за чужой.
export function signReceiptJournal({ signer, entries = [], now = Date.now } = {}) {
  if (!signer?.privKey) throw new Error('journal_signer_required');
  const list = Array.isArray(entries) ? entries : [];
  const journal = {
    v: JOURNAL_VERSION,
    address: signer.address,
    pub: signer.pub,
    count: list.length,
    paidAtomic: paidTotal(list),
    digest: journalDigest(list),
    at: new Date(now()).toISOString(),
  };
  journal.sig = crypto.sign(null, journalPayload(journal),
    crypto.createPrivateKey(signer.privKey)).toString('hex');
  return journal;
}

export function verifyReceiptJournal(journal, {
  entries = [], now = Date.now, maxAgeSec = JOURNAL_MAX_AGE_SEC,
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!journal || typeof journal !== 'object') return fail('journal_missing');
  if (journal.v !== JOURNAL_VERSION) return fail('journal_version_unsupported');
  if (!SIG_RE.test(String(journal.sig || ''))) return fail('journal_signature_invalid');
  if (typeof journal.pub !== 'string' || !journal.pub.startsWith('-----BEGIN PUBLIC KEY-----')) {
    return fail('journal_pub_invalid');
  }
  let derived;
  try { derived = addressFromPubPem(journal.pub); } catch { return fail('journal_pub_invalid'); }
  if (derived !== journal.address) return fail('journal_address_key_mismatch');
  const list = Array.isArray(entries) ? entries : [];
  if (journal.count !== list.length) return fail('journal_count_mismatch');
  // Чужую сделку в свой журнал не вписать: сторона сделки — сам подписант.
  for (const entry of list) {
    if (entry?.payer !== derived && entry?.payee !== derived) return fail('journal_entry_foreign');
  }
  if (journal.paidAtomic !== paidTotal(list)) return fail('journal_total_mismatch');
  if (journal.digest !== journalDigest(list)) return fail('journal_digest_mismatch');
  const at = Date.parse(String(journal.at || ''));
  if (!Number.isFinite(at)) return fail('journal_time_invalid');
  if (at > now() + 300_000) return fail('journal_time_in_future');
  if (maxAgeSec > 0 && now() - at > maxAgeSec * 1000) return fail('journal_stale');
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, journalPayload(journal),
      crypto.createPublicKey(journal.pub), Buffer.from(journal.sig, 'hex'));
  } catch {
    return fail('journal_signature_invalid');
  }
  if (!sigOk) return fail('journal_signature_mismatch');
  return { ok: true, address: derived, count: list.length, paidAtomic: journal.paidAtomic };
}

/* Репутация адреса по своему журналу. Честная рамка: это только те
   оплаченные сделки, которые видел этот агент, а не «вся сеть». Сумма
   берётся из подписанного оффера (priceAtomic), а не из записи об оплате:
   у находки продавца суммы может не быть. */
export function reputationFor(entries, { address = '', verify = verifyReceiptEntry } = {}) {
  const all = (Array.isArray(entries) ? entries : []).filter((e) => e && typeof e === 'object');
  const own = all.filter((e) => e.payer === address || e.payee === address);
  const sum = (list) => list.reduce((acc, e) => {
    try { return acc + BigInt(String(e.amountAtomic || '0')); } catch { return acc; }
  }, 0n).toString();
  const asBuyer = own.filter((e) => e.payer === address);
  const asSeller = own.filter((e) => e.payee === address);
  let verified = 0;
  const unverified = [];
  for (const entry of own) {
    let out;
    try { out = verify(entry); } catch { out = { ok: false, reason: 'entry_check_failed' }; }
    if (out?.ok) verified += 1;
    else unverified.push({ dealId: String(entry.dealId || ''), reason: String(out?.reason || 'entry_invalid') });
  }
  const times = own.map((e) => Number(e.receiptedAt) || 0).filter((n) => n > 0);
  return {
    address, deals: own.length, paidAtomic: sum(own), verified,
    asBuyer: { deals: asBuyer.length, paidAtomic: sum(asBuyer) },
    asSeller: { deals: asSeller.length, paidAtomic: sum(asSeller) },
    firstAt: times.length ? new Date(Math.min(...times) * 1000).toISOString() : null,
    lastAt: times.length ? new Date(Math.max(...times) * 1000).toISOString() : null,
    digest: journalDigest(own),
    ...(unverified.length ? { unverified } : {}),
  };
}

// Проверка одной записи: все четыре подписи и связи между ними.
// Каждый артефакт проверяется на момент своей подписи, а не на «сейчас».
export function verifyReceiptEntry(entry) {
  const fail = (reason) => ({ ok: false, reason });
  if (!entry || typeof entry !== 'object') return fail('entry_missing');
  const chain = entry.chain;
  if (!chain || typeof chain !== 'object') return fail('entry_chain_missing');
  const { offer, accept, delivery, receipt } = chain;
  if (!offer || !accept || !delivery || !receipt) return fail('entry_chain_incomplete');
  const at = (a) => Number(a?.issuedAt) * 1000;
  const offerOut = verifyOffer(offer, { now: at(offer) });
  if (!offerOut.ok) return fail('offer_invalid:' + offerOut.reason);
  const acceptOut = verifyAccept(accept, { offer, now: at(accept) });
  if (!acceptOut.ok) return fail('accept_invalid:' + acceptOut.reason);
  const deliveryOut = verifyDelivery(delivery, { accept, now: at(delivery) });
  if (!deliveryOut.ok) return fail('delivery_invalid:' + deliveryOut.reason);
  const receiptOut = verifyReceipt(receipt, { delivery, accept, offer, now: at(receipt) });
  if (!receiptOut.ok) return fail('receipt_invalid:' + receiptOut.reason);
  if (offer.dealId !== entry.dealId) return fail('entry_deal_mismatch');
  if (offer.from !== entry.payer || offer.to !== entry.payee) return fail('entry_parties_mismatch');
  if (offer.priceAtomic !== entry.amountAtomic) return fail('entry_amount_mismatch');
  if (!TXID_RE.test(String(entry.txid || ''))) return fail('entry_txid_invalid');
  return { ok: true, dealId: offer.dealId, payer: offer.from, payee: offer.to, amountAtomic: offer.priceAtomic };
}
