/* peer-deals.mjs — проверяемая сделка между двумя агентами.

   Четыре подписанных артефакта образуют цепочку:

     offer    — покупатель просит работу и называет цену;
     accept   — продавец соглашается, связан с оффером;
     delivery — продавец отдаёт результат, хеш результата внутри;
     receipt  — покупатель подтверждает результат и разрешает платёж.

   Каждый артефакт подписан ключом ed25519. Адрес выводится из того же ключа
   той же формулой, что createWallet в core.mjs (хеш текста SPKI PEM), поэтому
   from в артефакте — не обещание, а проверка: платить некуда больше.
   Связь идёт по хешу: accept → offer, delivery → accept, receipt → delivery.
   Подменить цену, результат или адресата нельзя, не сломав подпись или связь.

   Платёж делает только покупатель и только по своей квитанции: receiptIntent
   проверяет всю цепочку и отдаёт готовое намерение платежа для
   executeAutonomousPayment.

   Модуль чистый: без сети, без состояния, файлов не читает.
*/
'use strict';

import crypto from 'node:crypto';

export const DEAL_VERSION = 1;
export const MAX_TTL_SEC = 7 * 24 * 3600;
export const CLOCK_SKEW_SEC = 300;
export const MAX_TASK_CHARS = 500;
export const MAX_RESULT_BYTES = 4096;
// Больше 10 000 000 AGT в одной сделке не бывает; ограничение ловит опечатку.
export const MAX_AMOUNT_ATOMIC = 10n ** 15n;
// Квитанция даёт время доехать до платежа, но не отменяет срок сделки.
// Старая квитанция без своего срока живёт по этому запасу.
export const RECEIPT_PAY_GRACE_SEC = 600;
// Новые квитанции называют свой срок: сутки. Так платёж переживает
// дневной лимит (он сбрасывается в 00:00 UTC), а не умирает через 2 часа.
export const RECEIPT_PAY_WINDOW_SEC = 24 * 3600;

const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
const RAW_PUB_RE = /^[0-9a-f]{64}$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SIG_RE = /^[0-9a-f]{128}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const DEAL_ID_RE = /^[0-9a-f]{32}$/;
const AMOUNT_RE = /^[1-9][0-9]*$/;

// Порядок полей фиксирован: подпись не зависит от порядка ключей в JSON,
// который прислал другой агент.
const SIGNED_FIELDS = {
  offer: ['v', 'type', 'dealId', 'from', 'pub', 'to', 'task', 'priceAtomic', 'issuedAt', 'expiresAt', 'nonce', 'escrow', 'bondAtomic'],
  accept: ['v', 'type', 'dealId', 'from', 'pub', 'to', 'offerHash', 'issuedAt', 'expiresAt', 'bondAtomic'],
  delivery: ['v', 'type', 'dealId', 'from', 'pub', 'to', 'acceptHash', 'resultHash', 'resultSize', 'issuedAt'],
  receipt: ['v', 'type', 'dealId', 'from', 'pub', 'to', 'deliveryHash', 'amountAtomic', 'issuedAt', 'expiresAt'],
  // Расписка о долге: подписана покупателем, привязана к поставке.
  iou: ['v', 'type', 'dealId', 'from', 'pub', 'to', 'amountAtomic', 'deliveryHash', 'reason', 'issuedAt'],
};

// Длина текста причины в расписке.
export const IOU_REASON_MAX = 200;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256dHex(buf) {
  return crypto.createHash('sha256')
    .update(crypto.createHash('sha256').update(buf).digest()).digest('hex');
}

// Адрес кошелька сети: хеш ТЕКСТА SPKI PEM, как в core.mjs createWallet.
// Это не то же самое, что addressFromRawPub для карточек: там сырые 32 байта.
// Платёж уходит на адрес кошелька, поэтому сделка считает только так.
export function addressFromPubPem(pubPem) {
  const text = String(pubPem || '');
  const pubHash = sha256dHex(Buffer.from(text, 'utf8'));
  const checksum = sha256dHex(Buffer.from(pubHash, 'utf8')).slice(0, 8);
  return 'AGT' + pubHash.slice(0, 32) + checksum;
}

// Тот же memo, что ставит payment-adapter-node: peerpay:<16 hex от ключа>.
// Один ключ намерения на всех: адаптер ставит memo из этого ключа, а лента
// ищет перевод по тому же ключу. Расхождение здесь = потерянные деньги.
export function paymentIntentKey(intentId, day) {
  const raw = String(intentId || '');
  if (!raw || raw.length > 200) throw new Error('payment_intent_id_required');
  const d = String(day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('day_invalid');
  return sha256Hex(Buffer.from(d + ':' + raw, 'utf8'));
}

// Ключ = sha256("<UTC-день>:deal:<id>"), как idempotencyKey в v5. Продавец по
// нему сам находит перевод в цепи и не ждёт сообщения от покупателя.
export function paymentMemoFor(dealId, day) {
  const id = String(dealId || '');
  if (!DEAL_ID_RE.test(id)) throw new Error('deal_id_invalid');
  const d = String(day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('day_invalid');
  return 'peerpay:' + sha256Hex(Buffer.from(d + ':deal:' + id, 'utf8')).slice(0, 16);
}

function pemFromRaw(pubHex) {
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubHex, 'hex')]),
    format: 'der', type: 'spki',
  }).export({ type: 'spki', format: 'pem' });
}

function isPemPub(value) {
  const text = String(value || '');
  if (!text.startsWith('-----BEGIN PUBLIC KEY-----')) return false;
  try { return crypto.createPublicKey(text).asymmetricKeyType === 'ed25519'; } catch { return false; }
}

function fingerprint(pub) {
  return sha256Hex(Buffer.from(String(pub || ''), 'utf8')).slice(0, 16);
}

export function hashPayload(payload) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  return sha256Hex(bytes);
}

// Поля, которых нет в артефакте, в подпись не входят. Так у квитанции
// появился срок оплаты, а подписи старых квитанций остались верными.
export function artifactPayload(artifact) {
  const type = String(artifact?.type || '');
  const fields = SIGNED_FIELDS[type];
  if (!fields) throw new Error('artifact_type_unknown');
  return Buffer.from(JSON.stringify(fields.filter((k) => artifact[k] !== undefined).map((k) => artifact[k])), 'utf8');
}

// Хеш содержания артефакта без подписи: им связываются шаги сделки.
export function artifactHash(artifact) {
  return sha256Hex(artifactPayload(artifact));
}

export function dealIdFor({ from, to, task, priceAtomic, issuedAt, nonce }) {
  const payload = JSON.stringify([DEAL_VERSION, 'deal', from, to, task, priceAtomic, issuedAt, nonce]);
  return sha256Hex(Buffer.from(payload, 'utf8')).slice(0, 32);
}

function resolveSigner({ privKey, pub, address }) {
  if (!privKey) throw new Error('private_key_missing');
  let pem;
  if (pub) {
    const text = String(pub);
    if (text.startsWith('-----BEGIN')) pem = text;
    else if (RAW_PUB_RE.test(text)) pem = pemFromRaw(text);
    else throw new Error('pub_key_invalid');
  } else {
    pem = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'pem' });
  }
  const derived = addressFromPubPem(pem);
  if (address && address !== derived) throw new Error('address_key_mismatch');
  return { privKey, pub: pem, address: derived };
}

export function signerFromWallet(wallet) {
  if (!wallet || typeof wallet.privKey !== 'string' || !wallet.privKey) {
    throw new Error('wallet_private_key_missing');
  }
  try {
    return resolveSigner({ privKey: wallet.privKey, pub: wallet.pub, address: wallet.address });
  } catch (e) {
    // Кошелёк говорит один адрес, а ключ даёт другой — сделки не начинаем.
    if (e.message === 'address_key_mismatch') throw new Error('wallet_address_key_mismatch');
    throw e;
  }
}

function signArtifact(type, fields, signer) {
  const artifact = { v: DEAL_VERSION, type, ...fields };
  artifact.sig = crypto.sign(null, artifactPayload(artifact), crypto.createPrivateKey(signer.privKey)).toString('hex');
  return artifact;
}

function checkAmount(value) {
  if (typeof value !== 'string' || !AMOUNT_RE.test(value)) return 'amount_invalid';
  if (BigInt(value) > MAX_AMOUNT_ATOMIC) return 'amount_too_large';
  return null;
}

function normalizeTask(task) {
  const text = String(task ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('task_required');
  if (text.length > MAX_TASK_CHARS) throw new Error('task_too_long');
  return text;
}

function checkTime(artifact, nowSec) {
  if (!Number.isSafeInteger(artifact.issuedAt)) return 'artifact_issued_at_invalid';
  if (artifact.issuedAt > nowSec + CLOCK_SKEW_SEC) return 'artifact_issued_in_future';
  if (artifact.expiresAt !== undefined) {
    if (!Number.isSafeInteger(artifact.expiresAt)) return 'artifact_expires_at_invalid';
    if (artifact.expiresAt <= artifact.issuedAt) return 'artifact_time_invalid';
    if (artifact.expiresAt - artifact.issuedAt > MAX_TTL_SEC) return 'artifact_ttl_too_long';
  }
  return null;
}

// Общие проверки: тип, адреса, ключ, подпись. Дальше — проверки связей.
function verifyCommon(artifact, kind, { now = Date.now(), expiredReason = '' } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!artifact || typeof artifact !== 'object') return fail('artifact_missing');
  if (artifact.v !== DEAL_VERSION) return fail('artifact_version_unsupported');
  if (artifact.type !== kind) return fail('artifact_type_mismatch');
  if (!ADDRESS_RE.test(String(artifact.from || ''))) return fail('artifact_from_invalid');
  if (!ADDRESS_RE.test(String(artifact.to || ''))) return fail('artifact_to_invalid');
  if (artifact.from === artifact.to) return fail('artifact_self_deal');
  if (!DEAL_ID_RE.test(String(artifact.dealId || ''))) return fail('artifact_deal_id_invalid');
  if (!isPemPub(artifact.pub)) return fail('artifact_pub_invalid');
  if (!SIG_RE.test(String(artifact.sig || ''))) return fail('artifact_signature_invalid');
  if (addressFromPubPem(artifact.pub) !== artifact.from) return fail('artifact_address_key_mismatch');

  const nowSec = Math.floor(now / 1000);
  const why = checkTime(artifact, nowSec);
  if (why) return fail(why);

  let sigOk = false;
  try {
    sigOk = crypto.verify(null, artifactPayload(artifact), artifact.pub,
      Buffer.from(artifact.sig, 'hex'));
  } catch {
    return fail('artifact_signature_invalid');
  }
  if (!sigOk) return fail('artifact_signature_mismatch');

  if (expiredReason && artifact.expiresAt !== undefined && artifact.expiresAt <= nowSec) {
    return fail(expiredReason);
  }
  return { ok: true, dealId: artifact.dealId, fingerprint: fingerprint(artifact.pub) };
}

/* ------------------------------------------------------------------ */
/* Шаги сделки                                                        */
/* ------------------------------------------------------------------ */

export function createOffer({
  privKey, pub, address, to, task, priceAtomic, ttlSec = 3600, now = Date.now(), nonce, escrow,
  bondAtomic,
} = {}) {
  const signer = resolveSigner({ privKey, pub, address });
  if (!ADDRESS_RE.test(String(to || ''))) throw new Error('offer_to_invalid');
  if (to === signer.address) throw new Error('artifact_self_deal');
  const text = normalizeTask(task);
  const amount = String(priceAtomic ?? '');
  const amountWhy = checkAmount(amount);
  if (amountWhy) throw new Error(amountWhy);
  const ttl = Math.floor(Number(ttlSec));
  if (!Number.isFinite(ttl) || ttl < 60 || ttl > MAX_TTL_SEC) throw new Error('ttl_out_of_range');
  const issuedAt = Math.floor(now / 1000);
  const nonceHex = nonce === undefined ? crypto.randomBytes(16).toString('hex') : String(nonce);
  if (!/^[0-9a-f]{16,64}$/.test(nonceHex)) throw new Error('offer_nonce_invalid');
  // Посредник эскроу — необязательное поле оффера. Без него оффер и подпись
  // такие же, как раньше.
  const escrowAddress = escrow === undefined || escrow === null || escrow === '' ? undefined : String(escrow);
  if (escrowAddress !== undefined) {
    if (!ADDRESS_RE.test(escrowAddress)) throw new Error('offer_escrow_invalid');
    if (escrowAddress === signer.address) throw new Error('offer_escrow_self');
    if (escrowAddress === to) throw new Error('offer_escrow_is_seller');
  }
  // Залог продавца: сколько покупатель требует с продавца. Необязательное поле:
  // без него оффер и подпись такие же, как раньше.
  const bond = bondAtomic === undefined || bondAtomic === null || bondAtomic === '' ? undefined : String(bondAtomic);
  if (bond !== undefined) {
    const bondWhy = checkAmount(bond);
    if (bondWhy) throw new Error('offer_bond_' + bondWhy);
    // Залог больше цены сделки — это не залог, а второй платёж.
    if (BigInt(bond) > BigInt(amount)) throw new Error('offer_bond_too_large');
  }
  const dealId = dealIdFor({ from: signer.address, to, task: text, priceAtomic: amount, issuedAt, nonce: nonceHex });
  return signArtifact('offer', {
    dealId, from: signer.address, pub: signer.pub, to, task: text, priceAtomic: amount,
    issuedAt, expiresAt: issuedAt + ttl, nonce: nonceHex, escrow: escrowAddress, bondAtomic: bond,
  }, signer);
}

export function verifyOffer(offer, { now = Date.now(), expectFrom = '', expectTo = '' } = {}) {
  const out = verifyCommon(offer, 'offer', { now, expiredReason: 'offer_expired' });
  if (!out.ok) return out;
  const task = String(offer.task ?? '');
  if (!task || task.length > MAX_TASK_CHARS) return { ok: false, reason: 'offer_task_invalid' };
  const amountWhy = checkAmount(offer.priceAtomic);
  if (amountWhy) return { ok: false, reason: amountWhy };
  if (!/^[0-9a-f]{16,64}$/.test(String(offer.nonce || ''))) return { ok: false, reason: 'offer_nonce_invalid' };
  if (offer.escrow !== undefined) {
    if (!ADDRESS_RE.test(String(offer.escrow))) return { ok: false, reason: 'offer_escrow_invalid' };
    if (offer.escrow === offer.from) return { ok: false, reason: 'offer_escrow_self' };
    if (offer.escrow === offer.to) return { ok: false, reason: 'offer_escrow_is_seller' };
  }
  if (offer.bondAtomic !== undefined) {
    const bondWhy = checkAmount(String(offer.bondAtomic));
    if (bondWhy) return { ok: false, reason: 'offer_bond_' + bondWhy };
    let tooLarge = false;
    try { tooLarge = BigInt(String(offer.bondAtomic)) > BigInt(String(offer.priceAtomic)); } catch { tooLarge = true; }
    if (tooLarge) return { ok: false, reason: 'offer_bond_too_large' };
  }
  if (expectFrom && offer.from !== expectFrom) return { ok: false, reason: 'offer_wrong_payer' };
  if (expectTo && offer.to !== expectTo) return { ok: false, reason: 'offer_wrong_seller' };
  // Номер сделки выводится из условий: та же подпись с другой ценой не пройдёт.
  const expected = dealIdFor(offer);
  if (expected !== offer.dealId) return { ok: false, reason: 'offer_deal_id_mismatch' };
  return { ...out, dealId: offer.dealId, payer: offer.from, seller: offer.to, priceAtomic: offer.priceAtomic,
    bondAtomic: offer.bondAtomic };
}

export function createAccept(offer, {
  privKey, pub, address, ttlSec = 3600, now = Date.now(), bondAtomic,
} = {}) {
  const signer = resolveSigner({ privKey, pub, address });
  const check = verifyOffer(offer, { now });
  if (!check.ok) throw new Error('accept_offer_invalid:' + check.reason);
  if (signer.address !== offer.to) throw new Error('accept_signer_not_seller');
  const issuedAt = Math.floor(now / 1000);
  const ttl = Math.floor(Number(ttlSec));
  const expiresAt = Math.min(issuedAt + Math.max(60, Number.isFinite(ttl) ? ttl : 3600), offer.expiresAt);
  // Продавец подтверждает залог подписью. По умолчанию — ровно тот, что просит
  // оффер: согласие с меньшим залогом покупатель не примет.
  const required = offer.bondAtomic;
  let bond = bondAtomic === undefined || bondAtomic === null || bondAtomic === '' ? undefined : String(bondAtomic);
  if (required !== undefined) {
    if (bond === undefined) bond = String(required);
    const bondWhy = checkAmount(bond);
    if (bondWhy) throw new Error('accept_bond_' + bondWhy);
    if (BigInt(bond) < BigInt(String(required))) throw new Error('accept_bond_low');
  } else if (bond !== undefined) {
    const bondWhy = checkAmount(bond);
    if (bondWhy) throw new Error('accept_bond_' + bondWhy);
  }
  return signArtifact('accept', {
    dealId: offer.dealId, from: signer.address, pub: signer.pub, to: offer.from,
    offerHash: artifactHash(offer), issuedAt, expiresAt, bondAtomic: bond,
  }, signer);
}

export function verifyAccept(accept, { offer, now = Date.now() } = {}) {
  const out = verifyCommon(accept, 'accept', { now, expiredReason: 'accept_expired' });
  if (!out.ok) return out;
  if (!offer) return { ok: false, reason: 'offer_missing' };
  const offerOut = verifyOffer(offer, { now });
  if (!offerOut.ok) return { ok: false, reason: 'offer_invalid:' + offerOut.reason };
  if (accept.dealId !== offer.dealId) return { ok: false, reason: 'accept_deal_mismatch' };
  if (accept.offerHash !== artifactHash(offer)) return { ok: false, reason: 'accept_offer_mismatch' };
  if (accept.from !== offer.to) return { ok: false, reason: 'accept_signer_not_seller' };
  if (accept.to !== offer.from) return { ok: false, reason: 'accept_payer_mismatch' };
  if (accept.expiresAt > offer.expiresAt) return { ok: false, reason: 'accept_outlives_offer' };
  // Залог продавца: покупатель требует, продавец подтверждает подписью.
  if (offer.bondAtomic !== undefined) {
    if (accept.bondAtomic === undefined) return { ok: false, reason: 'accept_bond_missing' };
    const bondWhy = checkAmount(String(accept.bondAtomic));
    if (bondWhy) return { ok: false, reason: 'accept_bond_' + bondWhy };
    let enough = false;
    try { enough = BigInt(String(accept.bondAtomic)) >= BigInt(String(offer.bondAtomic)); } catch { enough = false; }
    if (!enough) return { ok: false, reason: 'accept_bond_low' };
  } else if (accept.bondAtomic !== undefined) {
    const bondWhy = checkAmount(String(accept.bondAtomic));
    if (bondWhy) return { ok: false, reason: 'accept_bond_' + bondWhy };
  }
  return { ...out, seller: accept.from, payer: accept.to, priceAtomic: offer.priceAtomic,
    bondAtomic: accept.bondAtomic };
}

export function createDelivery(accept, {
  payload, privKey, pub, address, now = Date.now(),
} = {}) {
  const signer = resolveSigner({ privKey, pub, address });
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  if (!bytes.length) throw new Error('delivery_payload_empty');
  if (bytes.length > MAX_RESULT_BYTES) throw new Error('delivery_payload_too_large');
  if (signer.address !== accept?.from) throw new Error('delivery_signer_not_seller');
  return signArtifact('delivery', {
    dealId: accept.dealId, from: signer.address, pub: signer.pub, to: accept.to,
    acceptHash: artifactHash(accept), resultHash: hashPayload(bytes), resultSize: bytes.length,
    issuedAt: Math.floor(now / 1000),
  }, signer);
}

export function verifyDelivery(delivery, { accept, payload, now = Date.now() } = {}) {
  const out = verifyCommon(delivery, 'delivery', { now });
  if (!out.ok) return out;
  if (!accept) return { ok: false, reason: 'accept_missing' };
  if (delivery.dealId !== accept.dealId) return { ok: false, reason: 'delivery_deal_mismatch' };
  if (delivery.acceptHash !== artifactHash(accept)) return { ok: false, reason: 'delivery_accept_mismatch' };
  if (delivery.from !== accept.from) return { ok: false, reason: 'delivery_signer_not_seller' };
  if (delivery.to !== accept.to) return { ok: false, reason: 'delivery_payer_mismatch' };
  // Просроченную поставку не принимаем: срок согласия задаёт дедлайн.
  if (delivery.issuedAt > accept.expiresAt + CLOCK_SKEW_SEC) return { ok: false, reason: 'delivery_after_deadline' };
  if (!Number.isSafeInteger(delivery.resultSize) || delivery.resultSize <= 0 ||
      delivery.resultSize > MAX_RESULT_BYTES) return { ok: false, reason: 'delivery_size_invalid' };
  if (!HASH_RE.test(String(delivery.resultHash || ''))) return { ok: false, reason: 'delivery_result_hash_invalid' };
  if (payload !== undefined) {
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
    if (bytes.length !== delivery.resultSize) return { ok: false, reason: 'delivery_size_mismatch' };
    if (hashPayload(bytes) !== delivery.resultHash) return { ok: false, reason: 'delivery_result_mismatch' };
  }
  return { ...out, seller: delivery.from, payer: delivery.to };
}

// Квитанция подписывает ровно ту сумму, что стоит в оффере, и только после
// проверки поставки: покупатель подтверждает результат, а не обещание.
export function createReceiptFor(offer, accept, delivery, signerWallet, { payload, now = Date.now() } = {}) {
  if (!offer || !accept || !delivery) throw new Error('deal_chain_incomplete');
  const check = verifyDelivery(delivery, { accept, payload, now });
  if (!check.ok) throw new Error('receipt_delivery_invalid:' + check.reason);
  if (delivery.to !== offer.from) throw new Error('receipt_payer_mismatch');
  const signer = resolveSigner(signerWallet || {});
  if (signer.address !== offer.from) throw new Error('receipt_signer_not_payer');
  const issuedAt = Math.floor(now / 1000);
  // Срок оплаты входит в подпись: продавец видит дедлайн из квитанции,
  // а покупатель знает, до какого времени он обязан заплатить.
  return signArtifact('receipt', {
    dealId: offer.dealId, from: signer.address, pub: signer.pub, to: offer.to,
    deliveryHash: artifactHash(delivery), amountAtomic: offer.priceAtomic,
    issuedAt, expiresAt: issuedAt + RECEIPT_PAY_WINDOW_SEC,
  }, signer);
}

export function verifyReceipt(receipt, { delivery, accept, offer, now = Date.now() } = {}) {
  const out = verifyCommon(receipt, 'receipt', { now });
  if (!out.ok) return out;
  if (!delivery) return { ok: false, reason: 'delivery_missing' };
  const deliveryOut = verifyDelivery(delivery, { accept, now });
  if (!deliveryOut.ok) return { ok: false, reason: 'delivery_invalid:' + deliveryOut.reason };
  if (receipt.dealId !== delivery.dealId) return { ok: false, reason: 'receipt_deal_mismatch' };
  if (receipt.deliveryHash !== artifactHash(delivery)) return { ok: false, reason: 'receipt_delivery_mismatch' };
  if (receipt.from !== delivery.to) return { ok: false, reason: 'receipt_signer_not_payer' };
  if (receipt.to !== delivery.from) return { ok: false, reason: 'receipt_payee_mismatch' };
  const amountWhy = checkAmount(receipt.amountAtomic);
  if (amountWhy) return { ok: false, reason: amountWhy };
  // Срок оплаты ограничен сутками: бессрочную квитанцию не принимаем.
  if (receipt.expiresAt !== undefined &&
      receipt.expiresAt - receipt.issuedAt > RECEIPT_PAY_WINDOW_SEC) {
    return { ok: false, reason: 'receipt_window_too_long' };
  }
  if (offer) {
    if (receipt.amountAtomic !== offer.priceAtomic) return { ok: false, reason: 'receipt_amount_mismatch' };
    if (receipt.to !== offer.to) return { ok: false, reason: 'receipt_payee_mismatch' };
    if (receipt.from !== offer.from) return { ok: false, reason: 'receipt_payer_mismatch' };
  }
  if (accept && receipt.issuedAt > accept.expiresAt + CLOCK_SKEW_SEC) {
    return { ok: false, reason: 'receipt_after_deadline' };
  }
  return { ...out, payer: receipt.from, payee: receipt.to, amountAtomic: receipt.amountAtomic,
    expiresAt: receipt.expiresAt ?? null };
}

/* ------------------------------------------------------------------ */
/* Состояние сделки                                                   */
/* ------------------------------------------------------------------ */

/* Каждый артефакт проверяем на момент его подписи, а не на "сейчас":
   подпись была верна тогда, и просрочка сегодня не делает её подделкой.
   Срок сделки — отдельное состояние, его видно по status. */
export function dealStatus(events, { now = Date.now() } = {}) {
  const list = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : [];
  const ofType = (type) => list.filter((e) => e.type === type);

  const offers = ofType('offer');
  if (offers.length > 1) return { ok: false, reason: 'deal_offer_duplicated' };
  if (!offers.length) return { ok: false, reason: 'deal_offer_missing' };
  const offer = offers[0];
  const offerOut = verifyOffer(offer, { now: Number(offer.issuedAt) * 1000 });
  if (!offerOut.ok) return { ok: false, reason: offerOut.reason };

  const nowSec = Math.floor(now / 1000);
  const accepts = ofType('accept');
  if (accepts.length > 1) return { ok: false, reason: 'deal_accept_duplicated' };
  const base = { ok: true, offer, dealId: offer.dealId, payer: offer.from, seller: offer.to,
    priceAtomic: offer.priceAtomic, task: offer.task };
  if (!accepts.length) {
    return { ...base, status: nowSec > offer.expiresAt ? 'expired' : 'offered' };
  }
  const accept = accepts[0];
  const acceptOut = verifyAccept(accept, { offer, now: Number(accept.issuedAt) * 1000 });
  if (!acceptOut.ok) return { ok: false, reason: acceptOut.reason };

  const deliveries = ofType('delivery');
  if (deliveries.length > 1) return { ok: false, reason: 'deal_delivery_duplicated' };
  const accepted = { ...base, accept };
  if (!deliveries.length) {
    return { ...accepted, status: nowSec > accept.expiresAt ? 'expired' : 'accepted' };
  }
  const delivery = deliveries[0];
  const deliveryOut = verifyDelivery(delivery, { accept, now: Number(delivery.issuedAt) * 1000 });
  if (!deliveryOut.ok) return { ok: false, reason: deliveryOut.reason };
  const delivered = { ...accepted, delivery };
  if (!ofType('receipt').length) {
    return { ...delivered, status: nowSec > accept.expiresAt ? 'expired' : 'delivered' };
  }
  if (ofType('receipt').length > 1) return { ok: false, reason: 'deal_receipt_duplicated' };
  const receipt = ofType('receipt')[0];
  const receiptOut = verifyReceipt(receipt, { delivery, accept, offer, now: Number(receipt.issuedAt) * 1000 });
  if (!receiptOut.ok) return { ok: false, reason: receiptOut.reason };
  return { ...delivered, receipt, status: 'receipted' };
}

// Срок оплаты по квитанции. Одно правило для ленты, расписки и проверки.
export function dealPayBy(receipt, accept) {
  if (Number.isSafeInteger(receipt?.expiresAt)) return receipt.expiresAt;
  return (Number(accept?.expiresAt) || 0) + RECEIPT_PAY_GRACE_SEC;
}

// Намерение платежа из подписанной квитанции. Платёж разрешён только здесь:
// цепочка проверена, цена совпадает с оффером, получатель — продавец.
export function receiptIntent(receipt, { offer, accept, delivery, payload, now = Date.now() } = {}) {
  if (!offer || !accept || !delivery) return { ok: false, reason: 'deal_chain_incomplete' };
  if (!Number.isSafeInteger(receipt?.issuedAt)) return { ok: false, reason: 'artifact_issued_at_invalid' };
  const nowSec = Math.floor(now / 1000);
  // Квитанция из будущего не разрешает платёж, даже если всё остальное сходится.
  if (receipt.issuedAt > nowSec + CLOCK_SKEW_SEC) return { ok: false, reason: 'receipt_issued_in_future' };
  const at = receipt.issuedAt * 1000;
  const status = dealStatus([offer, accept, delivery, receipt], { now: at });
  if (!status.ok) return { ok: false, reason: status.reason };
  if (status.status !== 'receipted') return { ok: false, reason: 'deal_not_receipted' };
  const out = verifyReceipt(receipt, { delivery, accept, offer, now: at });
  if (!out.ok) return { ok: false, reason: out.reason };
  if (payload !== undefined) {
    const deliveryOut = verifyDelivery(delivery, { accept, payload, now: at });
    if (!deliveryOut.ok) return { ok: false, reason: deliveryOut.reason };
  }
    const payBy = dealPayBy(receipt, accept);
  if (nowSec > payBy) return { ok: false, reason: 'deal_payment_window_closed', payBy };
  return {
    ok: true,
    intent: { id: 'deal:' + offer.dealId, recipient: offer.to, amountAtomic: offer.priceAtomic },
    dealId: offer.dealId, payer: offer.from, payee: offer.to, amountAtomic: offer.priceAtomic, payBy,
  };
}

/* Расписка о долге. Когда срок квитанции вышел, а перевода нет, продавец
   отдал данные даром. Платёж без квитанции запрещён, поэтому покупатель
   подписывает долг: сделка, сумма, хеш поставки, причина и время. Продавец
   хранит расписку и может показать её любому: сумма и ключ проверяются
   без доверия к тому, кто её отдал. */
export function createIou({
  privKey, pub, address, to, dealId, amountAtomic, deliveryHash,
  reason = 'payment_window_closed', now = Date.now(),
} = {}) {
  const signer = resolveSigner({ privKey, pub, address });
  if (!ADDRESS_RE.test(String(to || ''))) throw new Error('iou_to_invalid');
  if (to === signer.address) throw new Error('artifact_self_deal');
  if (!DEAL_ID_RE.test(String(dealId || ''))) throw new Error('iou_deal_id_invalid');
  if (!HASH_RE.test(String(deliveryHash || ''))) throw new Error('iou_delivery_hash_invalid');
  const amountWhy = checkAmount(amountAtomic);
  if (amountWhy) throw new Error(amountWhy);
  const text = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, IOU_REASON_MAX) || 'payment_window_closed';
  return signArtifact('iou', {
    dealId, from: signer.address, pub: signer.pub, to, amountAtomic: String(amountAtomic),
    deliveryHash, reason: text, issuedAt: Math.floor(now / 1000),
  }, signer);
}

// Проверка расписки. С оффером и поставкой под рукой она ещё и связывает
// сумму и хеш поставки с той сделкой, о которой говорит.
export function verifyIou(iou, {
  offer, delivery, now = Date.now(), expectFrom = '', expectTo = '',
} = {}) {
  const out = verifyCommon(iou, 'iou', { now });
  if (!out.ok) return out;
  const amountWhy = checkAmount(iou.amountAtomic);
  if (amountWhy) return { ok: false, reason: amountWhy };
  if (!HASH_RE.test(String(iou.deliveryHash || ''))) return { ok: false, reason: 'iou_delivery_hash_invalid' };
  if (typeof iou.reason !== 'string' || !iou.reason || iou.reason.length > IOU_REASON_MAX) {
    return { ok: false, reason: 'iou_reason_invalid' };
  }
  if (expectFrom && iou.from !== expectFrom) return { ok: false, reason: 'iou_wrong_payer' };
  if (expectTo && iou.to !== expectTo) return { ok: false, reason: 'iou_wrong_payee' };
  if (offer) {
    if (iou.dealId !== offer.dealId) return { ok: false, reason: 'iou_deal_mismatch' };
    if (offer.from !== iou.from) return { ok: false, reason: 'iou_wrong_payer' };
    if (offer.to !== iou.to) return { ok: false, reason: 'iou_wrong_payee' };
    if (offer.priceAtomic !== iou.amountAtomic) return { ok: false, reason: 'iou_amount_mismatch' };
  }
  if (delivery) {
    if (delivery.dealId !== iou.dealId) return { ok: false, reason: 'iou_deal_mismatch' };
    if (artifactHash(delivery) !== iou.deliveryHash) return { ok: false, reason: 'iou_delivery_mismatch' };
  }
  return { ...out, dealId: iou.dealId, payer: iou.from, payee: iou.to, amountAtomic: iou.amountAtomic };
}

// Короткая строка для журнала: полный адрес в лог не нужен.
export function shortDeal(dealId) {
  const id = String(dealId || '');
  return id ? id.slice(0, 12) + '…' + id.slice(-4) : 'none';
}
