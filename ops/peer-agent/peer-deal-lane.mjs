/* peer-deal-lane.mjs — один шаг сделки за тик.

   Модуль держит файл артефактов (deals.jsonl) и решает, что сделать сейчас:
   оплатить готовую квитанцию, принять оффер и поставить результат, подписать
   квитанцию на принятую поставку или предложить новую сделку пиру.
   Один тик — одно действие: так платёж не смешивается с болтовнёй и виден в
   журнале отдельной строкой.

   Сеть и деньги снаружи: post(url, artifact, payload) и pay(intent) приходят
   из v5. Здесь нет ключей в логах и нет обращений к модели.

   Подписи и правила — в peer-deals.mjs; тут только порядок шагов и хранение.
*/
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import {
  createOffer, createAccept, createDelivery, createReceiptFor, dealStatus, receiptIntent,
  verifyOffer, verifyAccept, verifyDelivery, verifyReceipt, verifyIou, createIou, dealPayBy,
  artifactHash, shortDeal, RECEIPT_PAY_GRACE_SEC,
} from './peer-deals.mjs';
import { checkEndpoint } from './peer-identity.mjs';
import {
  createRelease, verifyHold, verifyRelease, verifySettle, escrowArtifactHash,
} from './peer-escrow.mjs';

export const DEFAULT_TASK = 'верни проверяемые факты своей ноды: blocks, chainValid, tipAgeSec, at';
export const MAX_ROWS = 4000;
export const MAX_RETRY_ATTEMPTS = 3;
export const PAYMENT_RETRY_MS = 900_000;
// Временные запреты: лимит дня, интервал, запас, мемпул. Они проходят сами,
// поэтому не считаются попытками — иначе сделка умирает от чужого лимита.
export const SOFT_BLOCK_REASONS = new Set([
  'submission_uncertain_reconcile_before_retry', 'submission_still_uncertain',
  'payment_too_soon', 'hourly_payment_limit_exceeded', 'daily_limit_exceeded',
  'recipient_daily_limit_exceeded', 'minimum_reserve_would_be_breached',
  'insufficient_balance', 'balance_missing_or_stale', 'ledger_locked', 'payment_unavailable',
]);
export const MAX_RESULT_AGE_SEC = 600;

function utcDay(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;

// Пиры для сделок: "AGT…@https://host". Адрес нужен, чтобы платить только
// своим, URL — чтобы отправить артефакт.
export function parseDealPeers(spec) {
  const out = [];
  const seen = new Set();
  for (const raw of String(spec || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const at = raw.indexOf('@');
    if (at < 0) continue;
    const address = raw.slice(0, at);
    const url = raw.slice(at + 1).replace(/\/+$/, '');
    if (!ADDRESS_RE.test(address) || seen.has(address)) continue;
    if (checkEndpoint(url)) continue;
    seen.add(address);
    out.push({ address, url });
  }
  return out.slice(0, 8);
}

export function resultFromFacts(facts = {}, { at = new Date().toISOString() } = {}) {
  return JSON.stringify({
    blocks: Number.isSafeInteger(facts.blocks) ? facts.blocks : null,
    chainValid: typeof facts.chainValid === 'boolean' ? facts.chainValid : null,
    tipAgeSec: typeof facts.tipAgeSec === 'number' && Number.isFinite(facts.tipAgeSec) ? Math.round(facts.tipAgeSec) : null,
    at,
  });
}

// Покупатель платит только за то, что может проверить сам.
export function checkResultPayload(payload, { maxTipAgeSec = 300, maxAgeSec = MAX_RESULT_AGE_SEC, now = Date.now() } = {}) {
  if (typeof payload !== 'string' || !payload) return { ok: false, reason: 'result_missing' };
  let body;
  try { body = JSON.parse(payload); } catch { return { ok: false, reason: 'result_not_json' }; }
  if (!body || typeof body !== 'object') return { ok: false, reason: 'result_not_object' };
  if (!Number.isSafeInteger(body.blocks) || body.blocks < 0) return { ok: false, reason: 'result_blocks_invalid' };
  if (body.chainValid !== true) return { ok: false, reason: 'result_chain_not_valid' };
  if (!Number.isFinite(body.tipAgeSec) || body.tipAgeSec < 0 || body.tipAgeSec > maxTipAgeSec) {
    return { ok: false, reason: 'result_tip_stale' };
  }
  const stamp = Date.parse(String(body.at || ''));
  if (!Number.isFinite(stamp) || Math.abs(now - stamp) > maxAgeSec * 1000) {
    return { ok: false, reason: 'result_time_invalid' };
  }
  return { ok: true, blocks: body.blocks, tipAgeSec: Math.round(body.tipAgeSec) };
}

// Приём с открытого адреса: подписи и связи проверяем до записи, чтобы
// чужой хост не мог забить журнал мусором. Свой шаг ленты пишет без этой
// проверки — он создаёт артефакты сам.
function verifyIncoming(artifact, payload, list, nowMs) {
  const type = String(artifact?.type || '');
  const ofDeal = (kind) => list.find((r) => r.dealId === artifact.dealId && r.type === kind)?.artifact;
  if (type === 'offer') return verifyOffer(artifact, { now: nowMs });
  if (type === 'accept') return verifyAccept(artifact, { offer: ofDeal('offer'), now: nowMs });
  if (type === 'delivery') return verifyDelivery(artifact, { accept: ofDeal('accept'), payload, now: nowMs });
  if (type === 'receipt') {
    return verifyReceipt(artifact, { delivery: ofDeal('delivery'), accept: ofDeal('accept'),
      offer: ofDeal('offer'), now: nowMs });
  }
  if (type === 'iou') {
    return verifyIou(artifact, { offer: ofDeal('offer'), delivery: ofDeal('delivery'), now: nowMs });
  }
  if (type === 'escrow_hold') return verifyHold(artifact, { offer: ofDeal('offer'), now: nowMs });
  if (type === 'escrow_release') return verifyRelease(artifact, { offer: ofDeal('offer'), now: nowMs });
  if (type === 'escrow_settle') return verifySettle(artifact, { offer: ofDeal('offer'), now: nowMs });
  return { ok: false, reason: 'artifact_type_unknown' };
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

export function createDealLane({
  file, signer, peers = [], priceAtomic = '1000000', task = DEFAULT_TASK,
  ttlSec = 3600, offerIntervalMs = 1_800_000, maxTipAgeSec = 300, maxResultAgeSec = MAX_RESULT_AGE_SEC,
  buy = true, escrowAddress = '', escrowMaxAtomic = '1000000',
  bondAtomic = '0', maxBondAtomic = '', bondEscrow = '',
  post = async () => {}, postEscrow = async () => {}, getFacts = () => ({}), txHeight = null,
  pay = async () => ({ submitted: false, reason: 'payment_unavailable' }),
  findPayment = async () => null,
  journal = () => {}, now = Date.now,
} = {}) {
  if (!file || typeof file !== 'string') throw new Error('deal_file_required');
  if (!signer || !ADDRESS_RE.test(String(signer.address || ''))) throw new Error('deal_signer_required');
  if (!Array.isArray(peers) && typeof peers !== 'function') throw new Error('deal_peers_invalid');

  let hashes = null;

  function rows() {
    return readJsonl(file);
  }

  // Пиры могут меняться без перезапуска: обнаружение дописывает карточки,
  // а лента читает список заново на каждом шаге.
  function peerList() {
    const list = typeof peers === 'function' ? peers() : peers;
    return Array.isArray(list) ? list : [];
  }

  function append(row) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
  }

  function knownHashes() {
    if (!hashes) hashes = new Set(rows().filter((r) => r.kind === 'artifact').map((r) => r.hash));
    return hashes;
  }

  function artifactsOf(list) {
    return list.filter((r) => r.kind === 'artifact').map((r) => r.artifact);
  }

  function group(list) {
    const map = new Map();
    for (const row of list) {
      if (row.kind !== 'artifact' || !row.artifact?.dealId) continue;
      if (!map.has(row.artifact.dealId)) map.set(row.artifact.dealId, []);
      map.get(row.artifact.dealId).push(row);
    }
    return map;
  }

  function statusOf(dealId) {
    return dealStatus(artifactsOf(rows().filter((r) => r.dealId === dealId)), { now: now() });
  }

  function ingest({ artifact, payload, strict = false } = {}) {
    if (!artifact || typeof artifact !== 'object') return { ok: false, reason: 'artifact_missing' };
    const type = String(artifact.type || '');
    if (!['offer', 'accept', 'delivery', 'receipt', 'iou',
      'escrow_hold', 'escrow_release', 'escrow_settle'].includes(type)) {
      return { ok: false, reason: 'artifact_type_unknown' };
    }
    let hash;
    try {
      hash = type.startsWith('escrow_') ? escrowArtifactHash(artifact) : artifactHash(artifact);
    } catch { return { ok: false, reason: 'artifact_malformed' }; }
    if (knownHashes().has(hash)) {
      return { ok: true, duplicate: true, type, dealId: artifact.dealId || null };
    }
    if (rows().length >= MAX_ROWS) return { ok: false, reason: 'deal_store_full' };
    if (payload !== undefined && payload !== null) {
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > 4096) {
        return { ok: false, reason: 'deal_payload_invalid' };
      }
    }
    if (strict) {
      const check = verifyIncoming(artifact, payload, rows(), now());
      if (!check.ok) {
        return { ok: false, reason: check.reason, dealId: artifact.dealId || null };
      }
    }
    append({
      kind: 'artifact', at: now(), hash, dealId: String(artifact.dealId || ''), type,
      artifact, ...(typeof payload === 'string' && payload ? { payload } : {}),
    });
    knownHashes().add(hash);
    // Свежесть результата проверяем при приёме, а не позже: между поставкой и
    // шагом ленты может пройти больше окна (рестарт, длинный тик). Иначе
    // честная поставка получает отказ по возрасту, хотя пришла вовремя.
    if (type === 'delivery' && artifact.to === signer.address) {
      const list = rows();
      const accept = list.find((r) => r.dealId === artifact.dealId && r.type === 'accept')?.artifact;
      if (accept) {
        const bytes = verifyDelivery(artifact, { accept, payload, now: now() });
        const check = bytes.ok
          ? checkResultPayload(payload, { maxTipAgeSec, maxAgeSec: maxResultAgeSec, now: now() })
          : bytes;
        append({ kind: 'delivery_check', at: now(), dealId: String(artifact.dealId || ''),
          hash, ok: check.ok, reason: check.ok ? null : check.reason, blocks: check.blocks ?? null });
      }
    }
    const status = statusOf(String(artifact.dealId || ''));
    return { ok: true, type, dealId: artifact.dealId, status: status.ok ? status.status : status.reason };
  }

  async function deliverTo(url, artifact, payload) {
    await post(url, artifact, payload);
  }

  function skipReason(list, dealId, kind) {
    return list.some((r) => r.dealId === dealId && r.kind === kind);
  }

  function openOwnOffer(list) {
    const own = list.filter((r) => r.kind === 'artifact' && r.type === 'offer' && r.artifact.from === signer.address);
    if (!own.length) return 0;
    return Math.max(...own.map((r) => Number(r.artifact.issuedAt) || 0)) * 1000;
  }

  // Высота блока своей оплаты: сразу после отправки её ещё нет. Функция
  // возвращает null, а строка paid_height появляется, когда перевод в цепи.
  // Один запрос за шаг, только для строк старше двух минут.
  async function fillPaidHeights() {
    if (typeof txHeight !== 'function') return null;
    const all = rows();
    const known = new Set(all.filter((r) => r.kind === 'paid_height').map((r) => r.txid));
    const age = (r) => now() - Number(r.at || 0);
    const row = all.filter((r) => r.kind === 'paid' && typeof r.txid === 'string' && r.txid &&
      !known.has(r.txid) && age(r) > 120_000 && age(r) < 86_400_000).at(-1);
    if (!row) return null;
    let height = null;
    try { height = await txHeight(row.txid); } catch { height = null; }
    if (!Number.isSafeInteger(height) || height <= 0) return null;
    append({ kind: 'paid_height', at: now(), dealId: row.dealId, txid: row.txid, height });
    return height;
  }

  async function step() {
    await fillPaidHeights();
    const list = rows();
    const byDeal = group(list);
    const entries = [...byDeal.entries()];
    const statuses = entries.map(([dealId, dealRows]) => ({
      dealId, dealRows, rows: dealRows, status: dealStatus(artifactsOf(dealRows), { now: now() }),
    }));

    // 0. Продавец сам смотрит цепь: пришёл ли перевод с memo этой сделки.
    // Так продавец знает об оплате без сообщения от покупателя.
    for (const { dealId, status } of statuses) {
      if (!status.ok) continue;
      if (status.seller !== signer.address) continue;
      // Искать перевод имеет смысл только после квитанции.
      if (status.status !== 'receipted') continue;
      if (!skipReason(list, dealId, 'seller_paid')) {
        const days = [utcDay(status.receipt.issuedAt * 1000), utcDay(now())];
        // Время квитанции — нижняя граница поиска: цепь листаем от него, а не
        // последние 100 блоков, иначе поздняя оплата выпадает из окна.
        const sinceMs = status.receipt.issuedAt * 1000;
        let found = null;
        try { found = await findPayment({ dealId, days, sinceMs }); } catch { found = null; }
        const txid = String(found?.txid || '');
        if (/^[0-9a-f]{64}$/.test(txid)) {
          let amountOk = true;
          if (found.amountAtomic !== undefined && found.amountAtomic !== null) {
            try { amountOk = BigInt(String(found.amountAtomic)) >= BigInt(String(status.priceAtomic)); }
            catch { amountOk = false; }
          }
          if (!amountOk) {
            if (!skipReason(list, dealId, 'seller_amount_mismatch')) {
              append({ kind: 'seller_amount_mismatch', at: now(), dealId, txid,
                amountAtomic: String(found.amountAtomic), priceAtomic: status.priceAtomic });
            }
          } else {
            // height — глубина находки: видно, что поиск шёл по высоте, а не по хвосту
            const height = Number.isFinite(Number(found?.height)) ? Number(found.height) : null;
            append({ kind: 'seller_paid', at: now(), dealId, txid, height,
              sinceMs, amountAtomic: String(status.priceAtomic) });
            return { action: 'deal_payment_seen', dealId, short: shortDeal(dealId), txid, height,
              amountAtomic: String(status.priceAtomic) };
          }
        }
      }
    }

    // 0.5. Эскроу: покупатель платит посреднику сразу после оффера.
    // Продавец получает деньги от посредника, а не от покупателя.
    for (const { dealId, status } of statuses) {
      if (!status.ok || !status.offer?.escrow) continue;
      if (status.payer !== signer.address) continue;
      if (list.some((r) => r.dealId === dealId && r.kind === 'escrow_paid')) continue;
      if (list.some((r) => r.dealId === dealId && r.kind === 'paid')) continue;
      let result;
      try {
        result = await pay({ id: 'escrow:' + dealId, recipient: status.offer.escrow,
          amountAtomic: status.priceAtomic }, { dealId, escrow: true });
      } catch { result = { submitted: false, reason: 'payment_error' }; }
      // Сверка может вернуть txid с «уже записано»: перевод уже в цепи.
      // Это успех, иначе шаг повторяется вечно и до квитанции не доходит.
      const txid = typeof result?.txid === 'string' && /^[0-9a-f]{64}$/.test(result.txid) ? result.txid : null;
      const ok = Boolean(result?.submitted) || Boolean(txid);
      append({ kind: ok ? 'escrow_paid' : 'escrow_blocked', at: now(), dealId,
        txid, reason: ok ? null : (result?.reason || 'payment_blocked'),
        payee: status.offer.escrow, amountAtomic: status.priceAtomic });
      return {
        action: ok ? 'deal_escrow_paid' : 'deal_escrow_blocked', dealId, short: shortDeal(dealId),
        txid, reason: ok ? null : (result?.reason || 'payment_blocked'),
        payee: status.offer.escrow, amountAtomic: status.priceAtomic,
      };
    }

    // 1. Платёж по подписанной квитанции. Только покупатель, только один раз.
    for (const { dealId, dealRows, status } of statuses) {
      if (!status.ok || status.status !== 'receipted') continue;
      if (status.payer !== signer.address) continue;
      // При эскроу платит посредник: покупатель уже отдал деньги ему.
      if (status.offer?.escrow) continue;
      // Залог продавца обязателен, если он в оффере: без подписанного залога
      // деньги не уходят. Проверка согласия это уже гарантирует — здесь второй
      // затвор на случай старых путей.
      if (status.offer?.bondAtomic !== undefined) {
        let enough = false;
        try { enough = BigInt(String(status.accept?.bondAtomic ?? '0')) >= BigInt(String(status.offer.bondAtomic)); } catch { enough = false; }
        if (!enough) continue;
      }
      // Отметку об оплате ищем по номеру сделки, а не только среди артефактов:
      // иначе оплаченная сделка платилась бы каждый тик.
      const paid = list.filter((r) => r.dealId === dealId && r.kind === 'paid');
      if (paid.length) continue;
      // Срок вышел: платить поздно, этим займётся шаг долга (1.5).
      if (Math.floor(now() / 1000) > dealPayBy(status.receipt, status.accept)) continue;
      const attempts = list.filter((r) => r.dealId === dealId && r.kind === 'payment_blocked');
      // Неясная отправка и временные лимиты не тратят попытки: перевод может
      // лежать в мемпуле, а лимит дня кончается сам.
      const hard = attempts.filter((r) => !SOFT_BLOCK_REASONS.has(r.reason));
      if (hard.length >= MAX_RETRY_ATTEMPTS) continue;
      const last = attempts.at(-1);
      if (last && now() - Number(last.at || 0) < PAYMENT_RETRY_MS) continue;
      const deliveryRow = dealRows.find((r) => r.kind === 'artifact' && r.type === 'delivery');
      const out = receiptIntent(status.receipt, {
        offer: status.offer, accept: status.accept, delivery: status.delivery,
        payload: deliveryRow?.payload, now: now(),
      });
      if (!out.ok) {
        append({ kind: 'payment_blocked', at: now(), dealId, reason: out.reason });
        return { action: 'deal_payment_blocked', dealId, reason: out.reason, short: shortDeal(dealId) };
      }
      let result;
      try {
        result = await pay(out.intent, { dealId });
      } catch {
        result = { submitted: false, reason: 'payment_error' };
      }
      // Первая отправка легла в мемпул и осталась неясной. На повторе сверка
      // находит txid и платёж уже записан: это оплата, а не отказ.
      if (!result?.submitted && result?.reason === 'intent_already_recorded' &&
          typeof result.txid === 'string' && result.txid) {
        result = { submitted: true, txid: result.txid, alreadyRecorded: true };
      }
      const row = {
        kind: result?.submitted ? 'paid' : 'payment_blocked', at: now(), dealId,
        txid: result?.txid || null, reason: result?.submitted ? null : (result?.reason || 'payment_blocked'),
        payee: out.payee, amountAtomic: out.amountAtomic,
      };
      append(row);
      return {
        action: result?.submitted ? 'deal_paid' : 'deal_payment_blocked', dealId, short: shortDeal(dealId),
        txid: row.txid, reason: row.reason, payee: out.payee, amountAtomic: out.amountAtomic,
      };
    }

    // 1.5. Срок квитанции вышел, а перевода нет: продавец отдал данные
    // даром. Платёж без квитанции запрещён, поэтому долг пишется
    // подписанной распиской и уходит продавцу. Так он не теряется.
    for (const { dealId, status } of statuses) {
      if (!status.ok || status.status !== 'receipted') continue;
      if (status.payer !== signer.address) continue;
      // Эскроу платит посредник: долг покупателя здесь не возникает.
      if (status.offer?.escrow) continue;
      if (list.some((r) => r.dealId === dealId && r.kind === 'paid')) continue;
      if (list.some((r) => r.dealId === dealId && r.kind === 'seller_paid')) continue;
      if (list.some((r) => r.dealId === dealId && r.type === 'iou')) continue;
      if (Math.floor(now() / 1000) <= dealPayBy(status.receipt, status.accept)) continue;
      const payee = peerList().find((p) => p.address === status.seller);
      if (!payee) continue;
      let iou;
      try {
        iou = createIou({ ...signer, to: status.seller, dealId, amountAtomic: status.priceAtomic,
          deliveryHash: artifactHash(status.delivery), reason: 'payment_window_closed', now: now() });
      } catch (e) {
        return { action: 'deal_debt_failed', dealId, short: shortDeal(dealId),
          reason: String(e?.message || 'iou_failed').slice(0, 120) };
      }
      try {
        await deliverTo(payee.url, iou);
      } catch (e) {
        return { action: 'deal_debt_failed', dealId, short: shortDeal(dealId),
          reason: String(e?.message || 'post_failed').slice(0, 120) };
      }
      ingest({ artifact: iou });
      return { action: 'deal_debt_recorded', dealId, short: shortDeal(dealId),
        to: status.seller, amountAtomic: status.priceAtomic };
    }

    // 2. Оффер нам: принять и поставить проверяемый результат.
    for (const { dealId, dealRows, status } of statuses) {
      if (!status.ok || status.status !== 'offered') continue;
      if (status.seller !== signer.address) continue;
      if (skipReason(list, dealId, 'offer_ignored')) continue;
      const payer = peerList().find((p) => p.address === status.payer);
      if (!payer) {
        append({ kind: 'offer_ignored', at: now(), dealId, reason: 'offer_payer_not_trusted' });
        return { action: 'deal_offer_ignored', dealId, short: shortDeal(dealId), reason: 'offer_payer_not_trusted' };
      }
      // Залог продавца: выше своего потолка не обещаем. По умолчанию потолок —
      // цена сделки.
      if (status.offer.bondAtomic !== undefined) {
        let cap = 0n;
        let need = null;
        try { cap = BigInt(maxBondAtomic || status.priceAtomic); } catch { cap = 0n; }
        try { need = BigInt(String(status.offer.bondAtomic)); } catch { need = null; }
        if (need === null || need > cap) {
          append({ kind: 'offer_ignored', at: now(), dealId, reason: 'offer_bond_too_big' });
          return { action: 'deal_offer_ignored', dealId, short: shortDeal(dealId), reason: 'offer_bond_too_big' };
        }
      }
      // Залог с эскроу — настоящие деньги: продавец сам отправляет его
      // посреднику до согласия. Без этого посредник не возьмёт на хранение.
      // Адрес посредника берём только свой, проверенный: оффер пишет
      // покупатель, и чужой адрес в нём увёл бы залог мошеннику.
      if (status.offer.bondAtomic !== undefined) {
        const trustedBondEscrow = bondEscrow || escrowAddress;
        if (!trustedBondEscrow || status.offer.escrow !== trustedBondEscrow) {
          append({ kind: 'offer_ignored', at: now(), dealId, reason: 'offer_escrow_not_trusted' });
          return { action: 'deal_offer_ignored', dealId, short: shortDeal(dealId),
            reason: 'offer_escrow_not_trusted' };
        }
        // Считаем только удачную отправку: строка без txid — это отказ,
        // и согласие без залога давать нельзя.
        const sent = list.some((r) => r.dealId === dealId && r.kind === 'bond_sent' && r.txid);
        if (!sent) {
          let bondOut;
          try {
            bondOut = await pay({ id: 'bond:' + dealId, recipient: status.offer.escrow,
              amountAtomic: String(status.offer.bondAtomic) }, { dealId, bond: true });
          } catch { bondOut = { submitted: false, reason: 'payment_error' }; }
          const bondTxid = typeof bondOut?.txid === 'string' && /^[0-9a-f]{64}$/.test(bondOut.txid)
            ? bondOut.txid : null;
          const why = bondTxid ? null : (bondOut?.reason || 'payment_blocked');
          append({ kind: 'bond_sent', at: now(), dealId, txid: bondTxid, reason: why,
            payee: status.offer.escrow, amountAtomic: String(status.offer.bondAtomic) });
          if (!bondTxid) return { action: 'deal_bond_blocked', dealId, short: shortDeal(dealId), reason: why };
          return { action: 'deal_bond_sent', dealId, short: shortDeal(dealId), txid: bondTxid,
            amountAtomic: String(status.offer.bondAtomic), payee: status.offer.escrow };
        }
      }
      let accept;
      let delivery;
      const payload = resultFromFacts(getFacts(), { at: new Date(now()).toISOString() });
      try {
        accept = createAccept(status.offer, { ...signer, now: now() });
        delivery = createDelivery(accept, { payload, ...signer, now: now() });
      } catch (e) {
        return { action: 'deal_accept_failed', dealId, short: shortDeal(dealId),
          reason: String(e?.message || 'accept_failed').slice(0, 120) };
      }
      try {
        await deliverTo(payer.url, accept);
        await deliverTo(payer.url, delivery, payload);
      } catch (e) {
        return { action: 'deal_delivery_failed', dealId, short: shortDeal(dealId),
          reason: String(e?.message || 'post_failed').slice(0, 120) };
      }
      ingest({ artifact: accept });
      ingest({ artifact: delivery, payload });
      return { action: 'deal_delivered', dealId, short: shortDeal(dealId), payer: status.payer,
        priceAtomic: status.priceAtomic };
    }

    // 3. Поставка нам: проверить результат и подписать квитанцию.
    for (const { dealId, dealRows, status } of statuses) {
      if (!status.ok || status.status !== 'delivered') continue;
      if (status.payer !== signer.address) continue;
      if (skipReason(list, dealId, 'delivery_rejected')) continue;
      const seller = peerList().find((p) => p.address === status.seller);
      if (!seller) continue;
      const deliveryRow = dealRows.find((r) => r.kind === 'artifact' && r.type === 'delivery');
      const payload = deliveryRow?.payload;
      // Вердикт по этой поставке уже записан при приёме. Берём его: время
      // проверки тогда — время прихода, а не время шага.
      // Служебные строки (не артефакты) лежат в общем списке, а не в dealRows.
      const verdict = list.filter((r) => r.dealId === dealId && r.kind === 'delivery_check' &&
        r.hash === artifactHash(status.delivery)).at(-1);
      if (verdict && !verdict.ok) {
        append({ kind: 'delivery_rejected', at: now(), dealId, reason: verdict.reason || 'delivery_rejected' });
        return { action: 'deal_delivery_rejected', dealId, short: shortDeal(dealId), reason: verdict.reason || 'delivery_rejected' };
      }
      // Сначала байты против подписи продавца, потом содержимое. Принятый
      // при приёме вердикт второй раз не выносим.
      const check = verdict?.ok
        ? { ok: true, blocks: verdict.blocks }
        : (() => {
          const bytes = verifyDelivery(status.delivery, { accept: status.accept, payload, now: now() });
          return bytes.ok
            ? checkResultPayload(payload, { maxTipAgeSec, maxAgeSec: maxResultAgeSec, now: now() })
            : bytes;
        })();
      if (!check.ok) {
        append({ kind: 'delivery_rejected', at: now(), dealId, reason: check.reason });
        return { action: 'deal_delivery_rejected', dealId, short: shortDeal(dealId), reason: check.reason };
      }
      const receipt = createReceiptFor(status.offer, status.accept, status.delivery, signer, { payload, now: now() });
      try {
        await deliverTo(seller.url, receipt);
      } catch (e) {
        return { action: 'deal_receipt_failed', dealId, short: shortDeal(dealId),
          reason: String(e?.message || 'post_failed').slice(0, 120) };
      }
      ingest({ artifact: receipt });
      // Эскроу: покупатель сразу разрешает платёж продавцу. Без этой подписи
      // посредник деньги не отдаст, а по сроку вернёт покупателю.
      if (status.offer?.escrow) {
        try {
          const release = createRelease({ signer, offer: status.offer, to: status.seller, now: now() });
          await postEscrow(release, status.offer.escrow);
          ingest({ artifact: release });
        } catch (e) {
          return { action: 'deal_escrow_release_failed', dealId, short: shortDeal(dealId),
            reason: String(e?.message || 'release_failed').slice(0, 120) };
        }
      }
      return { action: 'deal_receipted', dealId, short: shortDeal(dealId), payee: status.seller,
        amountAtomic: status.priceAtomic, blocks: check.blocks, escrow: Boolean(status.offer?.escrow) };
    }

    // 4. Новый оффер: не чаще интервала и только своим пирам.
    if (!buy) return { action: 'idle', reason: 'deal_buy_disabled' };
    // Посредник — не продавец: ему офферы не шлём. Иначе сделка уходит тому,
    // кто сам держит деньги, и залог некуда ставить.
    const peerListNow = peerList().filter((p) => !escrowAddress || p.address !== escrowAddress);
    if (!peerListNow.length) return { action: 'idle', reason: 'deal_peers_not_configured' };
    const lastOwn = openOwnOffer(list);
    if (lastOwn && now() - lastOwn < offerIntervalMs) return { action: 'idle', reason: 'deal_offer_wait' };
    const count = list.filter((r) => r.kind === 'artifact' && r.type === 'offer' && r.artifact.from === signer.address).length;
    const target = peerListNow[count % peerListNow.length];
    let offer;
    try {
      // Выше потолка эскроу не включаем: посредник всё равно не возьмёт
      // такую сделку на хранение. Тогда платёж идёт напрямую.
      const useEscrow = Boolean(escrowAddress) && target.address !== escrowAddress &&
        BigInt(priceAtomic) <= BigInt(escrowMaxAtomic);
      const bond = String(bondAtomic || '0');
      let bondOk = false;
      try { bondOk = /^[1-9][0-9]*$/.test(bond) && BigInt(bond) > 0n && BigInt(bond) <= BigInt(priceAtomic); } catch { bondOk = false; }
      offer = createOffer({
        ...signer, to: target.address, task, priceAtomic, ttlSec, now: now(),
        ...(useEscrow ? { escrow: escrowAddress } : {}),
        // Залог работает и с эскроу: посредник сам проверит перевод залога
        // и вернёт его после расчёта. Без эскроу это подписанное обещание.
        ...(bondOk ? { bondAtomic: bond } : {}),
      });
    } catch (e) {
      return { action: 'deal_offer_failed', reason: String(e?.message || 'offer_failed').slice(0, 120) };
    }
    try {
      await deliverTo(target.url, offer);
      // Посреднику тот же оффер: без него он не знает, кому и за что платить.
      if (escrowAddress) await postEscrow(offer, escrowAddress);
    } catch (e) {
      return { action: 'deal_offer_failed', to: target.address,
        reason: String(e?.message || 'post_failed').slice(0, 120) };
    }
    ingest({ artifact: offer });
    return { action: 'deal_offered', dealId: offer.dealId, short: shortDeal(offer.dealId),
      to: target.address, priceAtomic };
  }

  function summary() {
    const list = rows();
    const byDeal = group(list);
    const counts = { deals: byDeal.size, offered: 0, accepted: 0, delivered: 0, receipted: 0, paid: 0, blocked: 0 };
    for (const [, dealRows] of byDeal) {
      const status = dealStatus(artifactsOf(dealRows), { now: now() });
      if (status.ok && counts[status.status] !== undefined) counts[status.status] += 1;
    }
    counts.paid = list.filter((r) => r.kind === 'paid').length;
    counts.blocked = list.filter((r) => r.kind === 'payment_blocked').length;
    counts.seen = list.filter((r) => r.kind === 'seller_paid').length;
    // История для карточки: отдельно продажи и покупки. Покупатель видит,
    // сколько сделок мы продали и сколько из них оплачено.
    const paidRows = list.filter((r) => r.kind === 'paid');
    const seenIds = new Set(list.filter((r) => r.kind === 'seller_paid').map((r) => r.dealId));
    const paidIds = new Set(paidRows.map((r) => r.dealId));
    let sold = 0;
    let soldPaid = 0;
    let bought = 0;
    let boughtPaid = 0;
    // Квитанция есть, поставка принята, а перевода нет и срок оплаты вышел:
    // такую сделку продавец отдал даром. Счётчик нужен, чтобы это не было
    // тишиной в журнале.
    let unpaid = 0;
    const nowSec = Math.floor(now() / 1000);
    // Расписка превращает потерю в долг: такая сделка больше не «unpaid».
    const iouIds = new Set(list.filter((r) => r.type === 'iou').map((r) => r.dealId));
    let debtAtomic = 0n;
    let owedAtomic = 0n;
    let debts = 0;
    let credits = 0;
    for (const row of list) {
      if (row.type !== 'iou' || !row.artifact) continue;
      const amount = (() => { try { return BigInt(String(row.artifact.amountAtomic)); } catch { return 0n; } })();
      if (row.artifact.from === signer.address) { debts += 1; debtAtomic += amount; }
      else if (row.artifact.to === signer.address) { credits += 1; owedAtomic += amount; }
    }
    for (const [dealId, dealRows] of byDeal) {
      const status = dealStatus(artifactsOf(dealRows), { now: now() });
      if (!status.ok) continue;
      if (status.status === 'receipted' && !status.offer?.escrow &&
        !paidIds.has(dealId) && !seenIds.has(dealId) && !iouIds.has(dealId)) {
        const payBy = Number.isSafeInteger(status.receipt?.expiresAt)
          ? status.receipt.expiresAt : status.accept.expiresAt + RECEIPT_PAY_GRACE_SEC;
        if (nowSec > payBy) unpaid += 1;
      }
      if (status.seller === signer.address) {
        sold += 1;
        if (seenIds.has(dealId) || paidIds.has(dealId)) soldPaid += 1;
      } else if (status.payer === signer.address) {
        bought += 1;
        if (paidIds.has(dealId)) boughtPaid += 1;
      }
    }
    counts.sold = sold;
    counts.soldPaid = soldPaid;
    counts.bought = bought;
    counts.boughtPaid = boughtPaid;
    counts.unpaid = unpaid;
    counts.debts = debts;
    counts.credits = credits;
    counts.debtAtomic = debtAtomic.toString();
    counts.owedAtomic = owedAtomic.toString();
    // Последняя оплата — своя или найденная: продавец тоже должен дать
    // покупателю txid, который можно проверить в цепи.
    const evidence = [...paidRows, ...list.filter((r) => r.kind === 'seller_paid')]
      .filter((r) => typeof r.txid === 'string' && r.txid)
      .sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    counts.lastPaidTxid = evidence.at(-1)?.txid || null;
    const offers = list.filter((r) => r.kind === 'artifact' && r.type === 'offer');
    counts.lastDealId = offers.at(-1)?.dealId || null;
    return counts;
  }

  return { detail: { file, address: signer.address, peers: peerList().map((p) => p.address), buy },
    ingest, step, summary, statusOf };
}
