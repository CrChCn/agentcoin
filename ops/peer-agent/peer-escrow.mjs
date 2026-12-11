/* peer-escrow.mjs — посредник между покупателем и продавцом.

   Зачем: без эскроу продавец отдаёт данные и ждёт перевода. Долг виден,
   но денег нет. С посредником деньги лежат у третьей ноды и уходят только
   по правилу: покупатель подписал «отдай продавцу» — посредник платит;
   срок вышел, подписи нет — посредник возвращает покупателю.

   Три подписанных артефакта:
     escrow_hold    — посредник взял деньги по офферу, называет срок возврата;
     escrow_release — покупатель разрешает платёж: кому и сколько;
     escrow_settle  — посредник заплатил: txid, кому, вид (release/refund).

   Условных счетов в цепи нет, поэтому это обычные переводы:
     покупатель → посредник (memo escrowpay:<16 hex сделки>);
     посредник → продавец   (memo peerpay:<16 hex>, как у прямой оплаты,
                             поэтому продавец находит платёж без изменений);
     посредник → покупатель (возврат, memo peerpay:<16 hex> от escrowrefund).

   Модуль держит файл строк сделки (тот же deals.jsonl) и решает, что сделать
   за шаг. Сеть и деньги снаружи: post() и pay() приходят из v5.
*/
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addressFromPubPem, artifactHash, shortDeal, paymentIntentKey } from './peer-deals.mjs';

export const ESCROW_VERSION = 1;
export const ESCROW_TTL_SEC = 3600;
// Страховка: столько ждём хранения после оффера. Деньги пришли, а хранения
// нет — возврат покупателю без всякой подписи.
export const ESCROW_INSURANCE_SEC = 86_400;
export const ESCROW_MAX_ATOMIC = 1_000_000n; // 0.01 AGT на сделку
// Неснижаемый остаток: столько денег держим сверх уже обещанных. Без него
// возврат по страховке будет нечем платить.
export const ESCROW_RESERVE_ATOMIC = 1_000_000n;


// Порядок полей фиксирован: подпись не зависит от порядка ключей в JSON.
const SIGNED = {
  escrow_hold: ['v', 'type', 'dealId', 'from', 'pub', 'buyer', 'seller', 'amountAtomic', 'refundAt', 'issuedAt'],
  escrow_release: ['v', 'type', 'dealId', 'from', 'pub', 'to', 'amountAtomic', 'issuedAt'],
  escrow_settle: ['v', 'type', 'dealId', 'from', 'pub', 'to', 'amountAtomic', 'txid', 'kind', 'issuedAt'],
  // Залог продавца: посредник видел перевод продавца и называет его txid.
  escrow_bond: ['v', 'type', 'dealId', 'from', 'pub', 'seller', 'buyer', 'amountAtomic', 'txid', 'issuedAt'],
};

const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
const DEAL_ID_RE = /^[0-9a-f]{32}$/;
const TXID_RE = /^[0-9a-f]{64}$/;
const AMOUNT_RE = /^[1-9][0-9]*$/;
const SIG_RE = /^[0-9a-f]{128}$/;
const KINDS = new Set(['release', 'refund']);

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Memo платежа покупателя в адрес посредника. Адаптер ставит
// peerpay:<16 hex от ключа sha256("<UTC-день>:escrow:<id>")> — день входит,
// поэтому платёж после полуночи имеет другой memo. Ищем по всем дням от
// оффера до сегодня, иначе перевод не находится и деньги висят.
export function escrowMemoFor(dealId, day) {
  const id = String(dealId || '');
  if (!DEAL_ID_RE.test(id)) throw new Error('escrow_deal_id_invalid');
  return 'peerpay:' + paymentIntentKey('escrow:' + id, day).slice(0, 16);
}

// Memo залога продавца. Пространство ключей отдельное: иначе поиск оплаты
// продавца нашёл бы залог и счёл его оплатой.
export function escrowBondMemoFor(dealId, day) {
  const id = String(dealId || '');
  if (!DEAL_ID_RE.test(id)) throw new Error('escrow_deal_id_invalid');
  return 'peerpay:' + paymentIntentKey('bond:' + id, day).slice(0, 16);
}

// Дни от оффера до сегодня включительно: старые дни тоже нужны, если оплата
// была до полуночи. Потолок дней — чтобы не листать цепь бесконечно.
export function escrowMemoDays(offer, nowSec, maxDays = 8) {
  const startSec = Math.floor(Number(offer?.issuedAt));
  if (!Number.isSafeInteger(startSec)) throw new Error('escrow_issued_at_invalid');
  const endSec = Math.floor(Number(nowSec));
  const days = [];
  for (let t = startSec; days.length < maxDays; t += 86_400) {
    const day = new Date(t * 1000).toISOString().slice(0, 10);
    if (!days.includes(day)) days.push(day);
    if (t >= endSec) break;
  }
  return days;
}

// Хеш содержания артефакта без подписи: им лента ловит повторы.
export function escrowArtifactHash(artifact) {
  return sha256Hex(payload(artifact));
}

function payload(artifact) {
  const fields = SIGNED[String(artifact?.type || '')];
  if (!fields) throw new Error('escrow_type_unknown');
  return Buffer.from(JSON.stringify(fields.filter((k) => artifact[k] !== undefined).map((k) => artifact[k])), 'utf8');
}

function signArtifact(type, fields, signer) {
  const artifact = { v: ESCROW_VERSION, type, ...fields };
  artifact.sig = crypto.sign(null, payload(artifact), crypto.createPrivateKey(signer.privKey)).toString('hex');
  return artifact;
}

function checkAmount(value) {
  if (typeof value !== 'string' || !AMOUNT_RE.test(value)) return 'escrow_amount_invalid';
  if (BigInt(value) > ESCROW_MAX_ATOMIC) return 'escrow_amount_too_large';
  return null;
}

function verifyCommon(artifact, type, nowMs) {
  const fail = (reason) => ({ ok: false, reason });
  if (!artifact || typeof artifact !== 'object') return fail('escrow_artifact_missing');
  if (artifact.v !== ESCROW_VERSION) return fail('escrow_version_unsupported');
  if (artifact.type !== type) return fail('escrow_type_mismatch');
  if (typeof artifact.pub !== 'string' || !artifact.pub.startsWith('-----BEGIN PUBLIC KEY-----')) {
    return fail('escrow_pub_invalid');
  }
  if (!SIG_RE.test(String(artifact.sig || ''))) return fail('escrow_signature_invalid');
  let derived;
  try { derived = addressFromPubPem(artifact.pub); } catch { return fail('escrow_pub_invalid'); }
  if (derived !== artifact.from) return fail('escrow_address_key_mismatch');
  if (!DEAL_ID_RE.test(String(artifact.dealId || ''))) return fail('escrow_deal_id_invalid');
  if (!Number.isSafeInteger(artifact.issuedAt)) return fail('escrow_issued_at_invalid');
  if (artifact.issuedAt > Math.floor(nowMs / 1000) + 300) return fail('escrow_issued_in_future');
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, payload(artifact), artifact.pub, Buffer.from(artifact.sig, 'hex'));
  } catch { return fail('escrow_signature_invalid'); }
  if (!sigOk) return fail('escrow_signature_mismatch');
  return { ok: true };
}

function checkParties(artifact, offer) {
  if (artifact.dealId !== offer.dealId) return 'escrow_deal_mismatch';
  if (artifact.amountAtomic !== offer.priceAtomic) return 'escrow_amount_mismatch';
  return null;
}

// Посредник взял деньги по офферу и называет срок возврата.
export function createHold({ signer, offer, refundAt, now = Date.now() } = {}) {
  if (!signer?.privKey) throw new Error('escrow_signer_required');
  if (!offer || typeof offer !== 'object') throw new Error('escrow_offer_required');
  if (offer.escrow !== signer.address) throw new Error('escrow_signer_not_escrow');
  if (!ADDRESS_RE.test(String(offer.from || '')) || !ADDRESS_RE.test(String(offer.to || ''))) {
    throw new Error('escrow_offer_parties_invalid');
  }
  const amountWhy = checkAmount(offer.priceAtomic);
  if (amountWhy) throw new Error(amountWhy);
  const refund = Math.floor(Number(refundAt));
  if (!Number.isSafeInteger(refund) || refund <= Math.floor(now / 1000)) throw new Error('escrow_refund_at_invalid');
  return signArtifact('escrow_hold', {
    dealId: offer.dealId, from: signer.address, pub: signer.pub,
    buyer: offer.from, seller: offer.to, amountAtomic: offer.priceAtomic,
    refundAt: refund, issuedAt: Math.floor(now / 1000),
  }, signer);
}

export function verifyHold(hold, { offer, now = Date.now() } = {}) {
  const out = verifyCommon(hold, 'escrow_hold', now);
  if (!out.ok) return out;
  if (!offer) return { ok: false, reason: 'escrow_offer_missing' };
  const why = checkParties(hold, offer);
  if (why) return { ok: false, reason: why };
  if (hold.from !== offer.escrow) return { ok: false, reason: 'escrow_signer_not_escrow' };
  if (hold.buyer !== offer.from || hold.seller !== offer.to) return { ok: false, reason: 'escrow_parties_mismatch' };
  if (!Number.isSafeInteger(hold.refundAt) || hold.refundAt <= hold.issuedAt) {
    return { ok: false, reason: 'escrow_refund_at_invalid' };
  }
  return { ok: true, dealId: hold.dealId, amountAtomic: hold.amountAtomic, refundAt: hold.refundAt };
}

// Покупатель разрешает платёж: продавцу (выпуск) или себе (отмена).
export function createRelease({ signer, offer, to, now = Date.now() } = {}) {
  if (!signer?.privKey) throw new Error('escrow_signer_required');
  if (!offer || typeof offer !== 'object') throw new Error('escrow_offer_required');
  const payee = String(to || '');
  if (payee !== offer.to && payee !== offer.from) throw new Error('escrow_release_payee_invalid');
  if (signer.address !== offer.from) throw new Error('escrow_release_signer_not_buyer');
  const amountWhy = checkAmount(offer.priceAtomic);
  if (amountWhy) throw new Error(amountWhy);
  return signArtifact('escrow_release', {
    dealId: offer.dealId, from: signer.address, pub: signer.pub, to: payee,
    amountAtomic: offer.priceAtomic, issuedAt: Math.floor(now / 1000),
  }, signer);
}

export function verifyRelease(release, { offer, now = Date.now() } = {}) {
  const out = verifyCommon(release, 'escrow_release', now);
  if (!out.ok) return out;
  if (!offer) return { ok: false, reason: 'escrow_offer_missing' };
  const why = checkParties(release, offer);
  if (why) return { ok: false, reason: why };
  if (release.from !== offer.from) return { ok: false, reason: 'escrow_release_signer_not_buyer' };
  if (release.to !== offer.to && release.to !== offer.from) {
    return { ok: false, reason: 'escrow_release_payee_invalid' };
  }
  return { ok: true, dealId: release.dealId, payee: release.to, amountAtomic: release.amountAtomic };
}

// Посредник заплатил: txid и вид движения. Деньги всегда одни и те же.
export function createSettle({ signer, offer, to, txid, kind = 'release', now = Date.now() } = {}) {
  if (!signer?.privKey) throw new Error('escrow_signer_required');
  if (!offer || typeof offer !== 'object') throw new Error('escrow_offer_required');
  if (offer.escrow !== signer.address) throw new Error('escrow_signer_not_escrow');
  if (!KINDS.has(String(kind))) throw new Error('escrow_kind_invalid');
  if (!TXID_RE.test(String(txid || ''))) throw new Error('escrow_txid_invalid');
  if (String(to) !== offer.to && String(to) !== offer.from) throw new Error('escrow_settle_payee_invalid');
  const amountWhy = checkAmount(offer.priceAtomic);
  if (amountWhy) throw new Error(amountWhy);
  return signArtifact('escrow_settle', {
    dealId: offer.dealId, from: signer.address, pub: signer.pub, to: String(to),
    amountAtomic: offer.priceAtomic, txid: String(txid), kind: String(kind),
    issuedAt: Math.floor(now / 1000),
  }, signer);
}

export function verifySettle(settle, { offer, now = Date.now() } = {}) {
  const out = verifyCommon(settle, 'escrow_settle', now);
  if (!out.ok) return out;
  if (!offer) return { ok: false, reason: 'escrow_offer_missing' };
  const why = checkParties(settle, offer);
  if (why) return { ok: false, reason: why };
  if (settle.from !== offer.escrow) return { ok: false, reason: 'escrow_signer_not_escrow' };
  if (!KINDS.has(String(settle.kind))) return { ok: false, reason: 'escrow_kind_invalid' };
  if (!TXID_RE.test(String(settle.txid || ''))) return { ok: false, reason: 'escrow_txid_invalid' };
  if (settle.kind === 'release' && settle.to !== offer.to) return { ok: false, reason: 'escrow_settle_payee_invalid' };
  if (settle.kind === 'refund' && settle.to !== offer.from) return { ok: false, reason: 'escrow_settle_payee_invalid' };
  return { ok: true, dealId: settle.dealId, to: settle.to, txid: settle.txid, kind: settle.kind };
}

// Посредник увидел залог продавца в цепи и подписал это.
export function createBondSeen({ signer, offer, txid, now = Date.now() } = {}) {
  if (!signer?.privKey) throw new Error('escrow_signer_required');
  if (!offer || typeof offer !== 'object') throw new Error('escrow_offer_required');
  if (offer.escrow !== signer.address) throw new Error('escrow_signer_not_escrow');
  const amount = String(offer.bondAtomic ?? '');
  if (!AMOUNT_RE.test(amount)) throw new Error('escrow_bond_invalid');
  if (!TXID_RE.test(String(txid || ''))) throw new Error('escrow_txid_invalid');
  return signArtifact('escrow_bond', {
    dealId: offer.dealId, from: signer.address, pub: signer.pub,
    seller: offer.to, buyer: offer.from, amountAtomic: amount, txid: String(txid),
    issuedAt: Math.floor(now / 1000),
  }, signer);
}

export function verifyBondSeen(bond, { offer, now = Date.now() } = {}) {
  const out = verifyCommon(bond, 'escrow_bond', now);
  if (!out.ok) return out;
  if (!offer) return { ok: false, reason: 'escrow_offer_missing' };
  if (bond.dealId !== offer.dealId) return { ok: false, reason: 'escrow_deal_mismatch' };
  if (bond.from !== offer.escrow) return { ok: false, reason: 'escrow_signer_not_escrow' };
  if (bond.seller !== offer.to || bond.buyer !== offer.from) return { ok: false, reason: 'escrow_parties_mismatch' };
  if (offer.bondAtomic === undefined || String(bond.amountAtomic) !== String(offer.bondAtomic)) {
    return { ok: false, reason: 'escrow_bond_amount_mismatch' };
  }
  if (!TXID_RE.test(String(bond.txid || ''))) return { ok: false, reason: 'escrow_txid_invalid' };
  return { ok: true, dealId: bond.dealId, txid: bond.txid, amountAtomic: bond.amountAtomic };
}

function bondEnough(found, offer) {
  if (found?.amountAtomic == null) return true;
  try { return BigInt(String(found.amountAtomic)) >= BigInt(String(offer.bondAtomic)); } catch { return false; }
}

/* Состояние эскроу по сделке: есть ли хранение, разрешение, расчёт и залог. */
export function escrowState(artifacts) {
  const list = Array.isArray(artifacts) ? artifacts.filter((a) => a && typeof a === 'object') : [];
  const ofType = (t) => list.find((a) => a.type === t);
  return { hold: ofType('escrow_hold') || null, release: ofType('escrow_release') || null,
    settle: ofType('escrow_settle') || null, bond: ofType('escrow_bond') || null };
}

function readRows(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function appendRow(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
}

/* Шаг посредника. Один шаг — одно действие, как у ленты сделок:
   взять на хранение, выпустить продавцу или вернуть покупателю. */
export function createEscrowDesk({
  file, signer, peers = [], post = async () => {},
  pay = async () => ({ submitted: false, reason: 'payment_unavailable' }),
  findPayment = async () => null,
  ttlSec = ESCROW_TTL_SEC, maxAtomic = ESCROW_MAX_ATOMIC, insuranceSec = ESCROW_INSURANCE_SEC,
  reserveAtomic = ESCROW_RESERVE_ATOMIC, getBalance = null, buy = false,
  bondOn = false, findBondPayment = null,
  now = Date.now, journal = () => {},
} = {}) {
  if (!file || typeof file !== 'string') throw new Error('escrow_file_required');
  if (!signer || !ADDRESS_RE.test(String(signer.address || ''))) throw new Error('escrow_signer_required');

  function rows() {
    return readRows(file);
  }

  function peerUrl(address) {
    const list = typeof peers === 'function' ? peers() : peers;
    return (Array.isArray(list) ? list : []).find((p) => p.address === address)?.url || '';
  }

  function append(artifact) {
    // Офферы и прочие артефакты сделки считаем их же хешем: тип может быть
    // любой из известных ленте.
    const hash = SIGNED[String(artifact?.type || '')] ? escrowArtifactHash(artifact) : artifactHash(artifact);
    appendRow(file, { kind: 'artifact', at: now(), hash, dealId: artifact.dealId, type: artifact.type, artifact });
  }

  function has(dealId, type) {
    return rows().some((r) => r.dealId === dealId && r.type === type);
  }

  function offersMine() {
    const map = new Map();
    for (const row of rows()) {
      if (row.kind !== 'artifact' || row.type !== 'offer') continue;
      if (row.artifact?.escrow !== signer.address) continue;
      map.set(row.artifact.dealId, row.artifact);
    }
    return map;
  }

  async function findEscrowPayment(offer) {
    try {
      const days = escrowMemoDays(offer, Math.floor(now() / 1000));
      return await findPayment({ dealId: offer.dealId, days,
        sinceMs: Number(offer.issuedAt) * 1000 - 900_000 });
    } catch { return null; }
  }

  function paidEnough(found, offer) {
    if (found?.amountAtomic == null) return true;
    try { return BigInt(String(found.amountAtomic)) >= BigInt(offer.priceAtomic); } catch { return false; }
  }

  // Возврат покупателю по найденному платежу. Подписи не нужны: деньги его.
  async function refundBuyer({ offer, found, reason }) {
    const dealId = offer.dealId;
    let result;
    try {
      result = await pay({ id: 'escrowrefund:' + dealId, recipient: offer.from, amountAtomic: offer.priceAtomic },
        { dealId, kind: 'refund' });
    } catch { result = { submitted: false, reason: 'escrow_pay_error' }; }
    const txid = TXID_RE.test(String(result?.txid || '')) ? String(result.txid) : '';
    if (!txid) {
      const why = result?.reason || 'escrow_refund_failed';
      journal({ action: 'escrow_refund_blocked', dealId, reason: why });
      return { action: 'escrow_refund_blocked', dealId, short: shortDeal(dealId), reason: why };
    }
    const settleArtifact = createSettle({ signer, offer, to: offer.from, txid, kind: 'refund', now: now() });
    for (const address of [offer.from, offer.to]) {
      const url = peerUrl(address);
      if (!url) continue;
      try { await post(url, settleArtifact); } catch { /* артефакт останется в файле */ }
    }
    append(settleArtifact);
    journal({ action: 'escrow_refunded', dealId, short: shortDeal(dealId), txid, reason,
      paidTxid: found?.txid || null });
    return { action: 'escrow_refunded', dealId, short: shortDeal(dealId), txid, to: offer.from, reason };
  }

  // Свободные деньги посредника: баланс минус уже взятые обязательства минус
  // неснижаемый остаток. Меньше нуля — новые сделки не берём: иначе возврат
  // по страховке будет нечем платить.
  async function funds() {
    let balanceAtomic = null;
    if (typeof getBalance === 'function') {
      try {
        const b = await getBalance();
        const raw = b && b.amountAtomic !== undefined && b.amountAtomic !== null ? String(b.amountAtomic) : '';
        if (/^[0-9]+$/.test(raw)) balanceAtomic = raw;
      } catch { balanceAtomic = null; }
    }
    const all = rows();
    let openAtomic = 0n;
    for (const [dealId] of offersMine()) {
      const { hold, settle } = escrowState(all.filter((r) => r.dealId === dealId).map((r) => r.artifact));
      if (hold && !settle) { try { openAtomic += BigInt(hold.amountAtomic); } catch { /* кривая сумма */ } }
    }
    let reserve = 0n;
    try { const v = BigInt(String(reserveAtomic)); reserve = v > 0n ? v : 0n; } catch { reserve = 0n; }
    let step = 1n;
    try { const v = BigInt(String(maxAtomic)); step = v > 0n ? v : 1n; } catch { step = 1n; }
    let freeAtomic = null;
    let runwayDeals = null;
    let accepting = null;
    if (balanceAtomic !== null) {
      const free = BigInt(balanceAtomic) - openAtomic - reserve;
      const freeSafe = free > 0n ? free : 0n;
      freeAtomic = freeSafe.toString();
      accepting = free > 0n;
      // Пока запас положительный, одну сделку берём всегда: её оплата
      // приходит раньше хранения. Ноль — только когда запас исчерпан.
      runwayDeals = accepting ? Math.max(1, Number(freeSafe / step)) : 0;
    }
    return { balanceAtomic, heldAtomic: openAtomic.toString(), reserveAtomic: reserve.toString(),
      freeAtomic, runwayDeals, accepting, maxAtomic: step.toString() };
  }

  // Залог: возврат продавцу после расчёта по сделке или взыскание в пользу
  // покупателя при возврате. Это отдельный перевод, не цена.
  async function payBond({ offer, to, kind }) {
    const dealId = offer.dealId;
    const amount = String(offer.bondAtomic);
    let result;
    try {
      result = await pay({ id: (kind === 'release' ? 'bondreturn:' : 'bondclaim:') + dealId,
        recipient: to, amountAtomic: amount }, { dealId, kind: 'bond_' + kind });
    } catch { result = { submitted: false, reason: 'escrow_pay_error' }; }
    const txid = TXID_RE.test(String(result?.txid || '')) ? String(result.txid) : '';
    if (!txid) {
      const why = result?.reason || 'escrow_bond_pay_failed';
      journal({ action: 'escrow_bond_blocked', dealId, reason: why, to, amountAtomic: amount });
      return { action: 'escrow_bond_blocked', dealId, short: shortDeal(dealId), reason: why, to, amountAtomic: amount };
    }
    appendRow(file, { kind: 'bond_paid', at: now(), dealId, txid, to, amountAtomic: amount, bondKind: kind });
    journal({ action: 'escrow_bond_paid', dealId, short: shortDeal(dealId), txid, to, amountAtomic: amount, bondKind: kind });
    return { action: 'escrow_bond_paid', dealId, short: shortDeal(dealId), txid, to, amountAtomic: amount, bondKind: kind };
  }

  async function step() {
    const holdLimit = BigInt(String(maxAtomic));
    const nowSec = Math.floor(now() / 1000);
    for (const [dealId, offer] of offersMine()) {
      const all = rows();
      const { hold, release, settle, bond } = escrowState(all.filter((r) => r.dealId === dealId).map((r) => r.artifact));
      // Оффер с залогом: посредник ждёт перевод продавца и подписывает факт.
      const bondRequired = bondOn && offer.bondAtomic !== undefined;
      if (bondRequired && !bond && !settle && typeof findBondPayment === 'function') {
        let found = null;
        try { found = await findBondPayment({ dealId, offer }); } catch { found = null; }
        if (found?.txid && bondEnough(found, offer)) {
          const next = createBondSeen({ signer, offer, txid: found.txid, now: now() });
          for (const address of [offer.from, offer.to]) {
            const url = peerUrl(address);
            if (!url) continue;
            try { await post(url, next); } catch { /* повторим на следующем шаге */ }
          }
          append(next);
          journal({ action: 'escrow_bond_seen', dealId, short: shortDeal(dealId),
            amountAtomic: String(offer.bondAtomic), txid: found.txid });
          return { action: 'escrow_bond_seen', dealId, short: shortDeal(dealId),
            amountAtomic: String(offer.bondAtomic), txid: found.txid };
        }
      }
      if (settle) {
        // Сделка рассчитана: залог возвращается продавцу после выпуска и
        // уходит покупателю при возврате. Один перевод на сделку.
        if (bondRequired && bond && !all.some((r) => r.dealId === dealId && r.kind === 'bond_paid')) {
          const out = await payBond({ offer, to: settle.kind === 'release' ? offer.to : offer.from,
            kind: settle.kind });
          if (out) return out;
        }
        continue;
      }
      if (!hold) {
        // Залог не пришёл к сроку хранения: сделка не состоялась. Деньги
        // покупателю сразу, а не через сутки страховки.
        if (bondRequired && !bond && nowSec >= Number(offer.issuedAt) + ttlSec) {
          const late = await findEscrowPayment(offer);
          if (!late?.txid) continue;
          if (!paidEnough(late, offer)) continue;
          if (BigInt(offer.priceAtomic) > ESCROW_MAX_ATOMIC) continue;
          return await refundBuyer({ offer, found: late, reason: 'bond_missing' });
        }
        // Страховка: деньги у посредника есть, а хранения нет дольше суток.
        // Возвращаем покупателю по найденному платежу, ждать подписи некому.
        if (nowSec >= Number(offer.issuedAt) + insuranceSec) {
          const found = await findEscrowPayment(offer);
          if (!found?.txid) continue;
          if (!paidEnough(found, offer)) {
            journal({ action: 'escrow_refund_short', dealId, amountAtomic: String(found.amountAtomic) });
            continue;
          }
          // Возврат больше потолка модуля не подписываем: такой платёж
          // остаётся видимым в журнале, но автоматически не уходит.
          if (BigInt(offer.priceAtomic) > ESCROW_MAX_ATOMIC) {
            journal({ action: 'escrow_refund_too_large', dealId, amountAtomic: offer.priceAtomic });
            continue;
          }
          return await refundBuyer({ offer, found, reason: 'no_hold_insurance' });
        }
        // Выше потолка на хранение не берём: ждём страховку.
        if (BigInt(offer.priceAtomic) > holdLimit) continue;
        // Без залога продавца на хранение не берём: продавец ещё ничего
        // не поставил на кон.
        if (bondRequired && !bond) continue;
        // Нет свободного запаса — новые сделки не берём. Выпуск и возврат
        // по уже взятым сделкам идут всегда: они про уже обещанные деньги.
        const cash = await funds();
        if (cash.freeAtomic !== null && BigInt(cash.freeAtomic) <= 0n) {
          journal({ action: 'escrow_reserve_low', dealId, short: shortDeal(dealId),
            balanceAtomic: cash.balanceAtomic, heldAtomic: cash.heldAtomic, reserveAtomic: cash.reserveAtomic });
          return { action: 'escrow_hold_blocked', dealId, short: shortDeal(dealId),
            reason: 'escrow_reserve_low', amountAtomic: offer.priceAtomic };
        }
        // Ждём деньги от покупателя и только потом берём на хранение.
        const found = await findEscrowPayment(offer);
        if (!found?.txid) continue;
        if (!paidEnough(found, offer)) continue;
        const next = createHold({ signer, offer, refundAt: Math.floor(now() / 1000) + ttlSec, now: now() });
        for (const address of [offer.from, offer.to]) {
          const url = peerUrl(address);
          if (!url) continue;
          try { await post(url, next); } catch { /* повторим на следующем шаге */ }
        }
        append(next);
        journal({ action: 'escrow_held', dealId, short: shortDeal(dealId), amountAtomic: offer.priceAtomic,
          txid: found.txid });
        return { action: 'escrow_held', dealId, short: shortDeal(dealId), amountAtomic: offer.priceAtomic, txid: found.txid };
      }
      if (release) {
        const check = verifyRelease(release, { offer, now: now() });
        if (!check.ok) {
          journal({ action: 'escrow_release_rejected', dealId, reason: check.reason });
          continue;
        }
        const kind = release.to === offer.to ? 'release' : 'refund';
        const intentId = kind === 'release' ? 'deal:' + dealId : 'escrowrefund:' + dealId;
        let result;
        try {
          result = await pay({ id: intentId, recipient: release.to, amountAtomic: offer.priceAtomic }, { dealId, kind });
        } catch { result = { submitted: false, reason: 'escrow_pay_error' }; }
        // Сверка может вернуть txid с «уже записано»: перевод уже в цепи.
        // Это успех, иначе расчёт не пишется и посредник повторяет вечно.
        const txid = TXID_RE.test(String(result?.txid || '')) ? String(result.txid) : '';
        if (!txid) {
          journal({ action: 'escrow_pay_blocked', dealId, reason: result?.reason || 'escrow_pay_failed' });
          return { action: 'escrow_pay_blocked', dealId, short: shortDeal(dealId), reason: result?.reason || 'escrow_pay_failed' };
        }
        const settleArtifact = createSettle({ signer, offer, to: release.to, txid, kind, now: now() });
        for (const address of [offer.from, offer.to]) {
          const url = peerUrl(address);
          if (!url) continue;
          try { await post(url, settleArtifact); } catch { /* артефакт останется в файле */ }
        }
        append(settleArtifact);
        journal({ action: 'escrow_settled', dealId, short: shortDeal(dealId), kind, txid });
        return { action: kind === 'release' ? 'escrow_released' : 'escrow_refunded', dealId,
          short: shortDeal(dealId), txid, to: release.to };
      }
      // Разрешения нет, срок хранения вышел — возвращаем деньги покупателю.
      if (nowSec >= Number(hold.refundAt)) {
        return await refundBuyer({ offer, found: null, reason: 'hold_expired' });
      }
    }
    if (!buy) return { action: 'idle', reason: 'escrow_idle' };
    return { action: 'idle', reason: 'escrow_idle' };
  }

  function summary() {
    const list = rows();
    const offers = offersMine();
    let held = 0;
    let released = 0;
    let refunded = 0;
    let bondsSeen = 0;
    let bondsPaid = 0;
    let heldAtomic = 0n;
    for (const dealId of offers.keys()) {
      const { hold, settle } = escrowState(list.filter((r) => r.dealId === dealId).map((r) => r.artifact));
      if (hold) {
        held += 1;
        try { heldAtomic += BigInt(hold.amountAtomic); } catch {}
      }
      if (settle?.kind === 'release') released += 1;
      if (settle?.kind === 'refund') refunded += 1;
    }
    for (const row of list) {
      if (row.type === 'escrow_bond') bondsSeen += 1;
      if (row.kind === 'bond_paid') bondsPaid += 1;
    }
    return { held, released, refunded, heldAtomic: heldAtomic.toString(), deals: offers.size,
      bondsSeen, bondsPaid };
  }

  return { detail: { file, address: signer.address, ttlSec, maxAtomic: String(maxAtomic), insuranceSec,
    reserveAtomic: String(reserveAtomic), bondOn }, step, summary, funds, append };
}
