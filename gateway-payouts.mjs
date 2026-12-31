// Постоянный индекс выплат AGT из казны Agentcoin (REVIEW-03 P0-5).
// paymentId/payoutId → payoutId → txid → подписанная транзакция.
// - подписанная транзакция сохраняется с fsync ДО отправки в сеть;
// - повтор отправляет ту же самую транзакцию (тот же txid/nonce);
// - получатель и сумма ранее найденной выплаты проверяются;
// - выпадение из мемпула: та же транзакция отправляется заново;
// - реорганизация цепи: подтверждение снимается, статус возвращается в PAYOUT_SENT,
//   та же транзакция переотправляется и снова подтверждается в новом блоке;
// - статусы разделены: PAYOUT_SIGNED, PAYOUT_SENT, PAYOUT_CONFIRMED (+ DROPPED/FAILED).
// Индекс лежит в общем каталоге платежей (paymentDir), поэтому переживает
// перезапуск и доступен другим нодам, а не ограничен мемпулом или 5000 блоками.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { acquireFileLock } from './gateway-payments.mjs';

export const PAYOUT_STATES = Object.freeze({
  SIGNED: 'PAYOUT_SIGNED',
  SENT: 'PAYOUT_SENT',
  CONFIRMED: 'PAYOUT_CONFIRMED',
  DROPPED: 'PAYOUT_DROPPED',
  FAILED: 'PAYOUT_FAILED',
});

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
function fsyncDir(dir) {
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch {}
}
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

export function createPayoutIndex({ dir, file = 'gateway-payouts.jsonl', now = Date.now, log = () => {}, fsync = true } = {}) {
  if (!dir) throw new Error('payout_index_dir_required');
  ensureDir(dir);
  const target = path.join(dir, file);
  const lockDir = path.join(dir, 'locks');
  ensureDir(lockDir);
  const records = new Map();
  let loadedSize = -1;

  function loadAll() {
    records.clear();
    let text = '';
    try { text = fs.readFileSync(target, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') log('[payouts] read ' + (e.code || e)); }
    let corrupt = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec !== 'object' || !rec.payoutId || !rec.txid) { corrupt++; continue; }
        const prev = records.get(rec.payoutId) || {};
        records.set(rec.payoutId, { ...prev, ...rec });
      } catch { corrupt++; }
    }
    if (corrupt) log(`[payouts] повреждённые строки индекса выплат: ${corrupt}`);
    try { loadedSize = fs.statSync(target).size; } catch { loadedSize = 0; }
  }
  function refresh() {
    let size = -1;
    try { size = fs.statSync(target).size; } catch { size = -1; }
    if (size !== loadedSize) loadAll();
  }
  function appendRecord(rec) {
    const exists = fs.existsSync(target);
    const line = JSON.stringify(rec) + '\n';
    const fd = fs.openSync(target, 'a', 0o600);
    try { fs.writeSync(fd, line); if (fsync) fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (!exists) fsyncDir(dir);
    loadedSize = (loadedSize >= 0 ? loadedSize : 0) + Buffer.byteLength(line);
  }
  function withPayoutLock(payoutId, fn) {
    const lockFile = path.join(lockDir, 'payout-' + sha256(payoutId).slice(0, 32) + '.lock');
    const lock = acquireFileLock(lockFile, { key: 'payout:' + payoutId, ttlMs: 15_000, waitMs: 3000, now, log });
    if (!lock) {
      const e = new Error('payout_index_busy');
      e.code = 'payout_index_busy'; e.status = 503;
      throw e;
    }
    try { refresh(); return fn(); } finally { try { lock.release(); } catch {} }
  }
  function sameTarget(rec, { to, amount, memo }) {
    if (!rec) return false;
    if (String(rec.to || '').toLowerCase() !== String(to || '').toLowerCase()) return false;
    if (Number(rec.amount) !== Number(amount)) return false;
    if (memo != null && String(rec.memo || '') !== String(memo)) return false;
    return true;
  }
  function findByMemo(memo) {
    refresh();
    for (const rec of records.values()) if (rec.memo && rec.memo === memo) return rec;
    return null;
  }
  function findByTxid(txid) {
    refresh();
    const want = String(txid || '').toLowerCase();
    for (const rec of records.values()) if (String(rec.txid || '').toLowerCase() === want) return rec;
    return null;
  }
  function findByPaymentId(paymentId) {
    refresh();
    for (const rec of records.values()) if (rec.paymentId && rec.paymentId === paymentId) return rec;
    return null;
  }

  // Создание новой записи о подписанной транзакции. Конфликт получателя/суммы
  // с уже существующей выплатой по payoutId/memo запрещён.
  function createSigned(rec) {
    const payoutId = String(rec.payoutId || '');
    if (!payoutId || !rec.txid) throw new Error('payout_record_invalid');
    return withPayoutLock(payoutId, () => {
      const existing = records.get(payoutId) || (rec.memo ? findByMemo(rec.memo) : null);
      if (existing) {
        if (!sameTarget(existing, rec)) {
          const e = new Error('payout_conflict');
          e.code = 'payout_conflict'; e.status = 409;
          throw e;
        }
        return { created: false, record: existing };
      }
      if (rec.memo) {
        const byMemo = findByMemo(rec.memo);
        if (byMemo && byMemo.payoutId !== payoutId) {
          const e = new Error('payout_conflict');
          e.code = 'payout_conflict'; e.status = 409;
          throw e;
        }
      }
      const record = {
        payoutId, state: PAYOUT_STATES.SIGNED,
        createdAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(),
        ...rec,
      };
      appendRecord({ ...record, at: record.updatedAt });
      records.set(payoutId, { ...record });
      return { created: true, record };
    });
  }

  function update(payoutId, patch) {
    return withPayoutLock(payoutId, () => {
      const cur = records.get(payoutId);
      if (!cur) return null;
      const next = { ...cur, ...patch, updatedAt: new Date(now()).toISOString() };
      appendRecord({ ...next, at: next.updatedAt });
      records.set(payoutId, next);
      return next;
    });
  }

  function get(payoutId) { refresh(); return records.get(payoutId) || null; }
  function list() { refresh(); return Array.from(records.values()); }
  function listUnconfirmed() {
    return list().filter(r => [PAYOUT_STATES.SIGNED, PAYOUT_STATES.SENT, PAYOUT_STATES.DROPPED].includes(r.state));
  }

  loadAll();
  return {
    file: target, states: PAYOUT_STATES, createSigned, update, get, byPayoutId: get, list, listUnconfirmed,
    byMemo: findByMemo, byTxid: findByTxid, byPaymentId: findByPaymentId, refresh,
  };
}

// Сервис выплаты AGT поверх индекса и адаптеров цепи. Отделён от node.mjs, чтобы
// его можно было проверить на изолированной модели цепи (без реальных средств).
export function createPayoutService({
  index, saleAddress, maxAgt = 5000, now = Date.now, log = () => {},
  getBalance = async () => 0, getMempool = async () => [], addTx = async () => ({ ok: false, reason: 'not_configured' }),
  signTx = () => { throw new Error('sign_not_configured'); }, findInChain = async () => null,
  chainLength = async () => 0, findLegacyByMemo = async () => null, validateAddress = () => true,
} = {}) {
  const err = (code, status, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });
  const sale = String(saleAddress || '').trim();
  const mempoolFromSale = (mempool) => (Array.isArray(mempool) ? mempool : [])
    .filter(t => t && String(t.from || '').toLowerCase() === sale.toLowerCase());

  async function availableAgt() {
    if (!sale) throw err('agt_sale_unavailable', 503);
    const balance = Number(await getBalance());
    if (!Number.isFinite(balance)) throw err('agt_sale_unavailable', 503);
    const mempool = await getMempool();
    const inMem = new Set(mempoolFromSale(mempool).map(t => String(t.txid || '').toLowerCase()));
    let pending = mempoolFromSale(mempool).reduce((a, t) => a + (Number(t.amount) || 0), 0);
    for (const rec of index.listUnconfirmed()) {
      if (String(rec.from || sale).toLowerCase() !== sale.toLowerCase()) continue;
      if (inMem.has(String(rec.txid || '').toLowerCase())) continue; // уже учтено в мемпуле
      pending += Number(rec.amount) || 0;
    }
    return Math.max(0, balance - pending);
  }

  async function confirm(txid) {
    const want = String(txid || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) return { confirmed: false, confirmations: 0, height: null, blockHash: null, reorg: false };
    const rec = index.byTxid(want);
    const chain = await findInChain(want);
    const mempool = await getMempool();
    const inMempool = (Array.isArray(mempool) ? mempool : []).some(t => t && String(t.txid || '').toLowerCase() === want);
    if (chain && chain.confirmed !== false) {
      const blockHash = chain.blockHash || null;
      const height = chain.height ?? null;
      const confirmations = Number(chain.confirmations) || 0;
      let reorg = false;
      if (rec) {
        if (rec.state === PAYOUT_STATES.CONFIRMED && rec.blockHash && blockHash && String(rec.blockHash) !== String(blockHash)) {
          // Подтверждение пришло в другом блоке после реорганизации.
          reorg = true;
          index.update(rec.payoutId, {
            state: PAYOUT_STATES.CONFIRMED, blockHash, height, confirmedAt: new Date(now()).toISOString(),
            reorgCount: (Number(rec.reorgCount) || 0) + 1, reorgAt: new Date(now()).toISOString(),
            previousBlockHash: rec.blockHash, reorgedFromHeight: rec.height ?? null,
          });
        } else if (rec.state !== PAYOUT_STATES.CONFIRMED) {
          index.update(rec.payoutId, {
            state: PAYOUT_STATES.CONFIRMED, blockHash, height, confirmedAt: new Date(now()).toISOString(),
            ...(rec.state === PAYOUT_STATES.DROPPED || rec.reorgAt ? { recoveredAt: new Date(now()).toISOString() } : {}),
          });
        } else if ((rec.height ?? null) !== height || (rec.confirmations ?? null) !== confirmations) {
          index.update(rec.payoutId, { height, blockHash, confirmations });
        }
      }
      return { confirmed: true, height, blockHash, confirmations, reorg };
    }
    // Транзакции нет в цепи.
    if (rec) {
      if (rec.state === PAYOUT_STATES.CONFIRMED) {
        // Реорганизация: блок с подтверждением заменён.
        index.update(rec.payoutId, {
          state: inMempool ? PAYOUT_STATES.SENT : PAYOUT_STATES.DROPPED,
          height: null, blockHash: null, confirmations: 0,
          reorgCount: (Number(rec.reorgCount) || 0) + 1, reorgAt: new Date(now()).toISOString(),
          reorgedFromHeight: rec.height ?? null, previousBlockHash: rec.blockHash || null,
        });
        log(`[payouts] реорганизация цепи: ${rec.payoutId} (${want.slice(0, 16)}…) снято подтверждение`);
        return { confirmed: false, confirmations: 0, height: null, blockHash: null, reorg: true, mempool: inMempool };
      }
      if (inMempool && rec.state !== PAYOUT_STATES.SENT) {
        index.update(rec.payoutId, { state: PAYOUT_STATES.SENT, height: null, blockHash: null });
      } else if (!inMempool && [PAYOUT_STATES.SENT, PAYOUT_STATES.SIGNED].includes(rec.state)) {
        index.update(rec.payoutId, { state: PAYOUT_STATES.DROPPED, droppedAt: new Date(now()).toISOString() });
      }
    }
    return { confirmed: false, confirmations: 0, height: null, blockHash: null, reorg: false, mempool: inMempool };
  }

  async function payoutAgt({ to, amount, memo, payoutId, paymentKey = null, paymentId = null } = {}) {
    if (!sale) throw err('agt_sale_unavailable', 503);
    if (!validateAddress(to)) throw err('invalid_address', 400);
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0 || amt > maxAgt) throw err('bad_agt_amount', 400);
    if (typeof memo !== 'string' || !memo.startsWith('x402:agt-sale:') || memo.length > 160) throw err('bad_payout_memo', 400);
    const pid = String(payoutId || memo.slice('x402:agt-sale:'.length) || '');
    if (!pid) throw err('bad_payout_id', 400);
    if (memo !== 'x402:agt-sale:' + pid) throw err('bad_payout_id', 400);

    let rec = index.get(pid) || index.byMemo(memo);
    if (rec && !index.get(pid)) {
      // Запись с тем же memo под другим payoutId — конфликт.
      if (rec.payoutId !== pid) throw err('payout_conflict', 409);
    }
    if (rec && !(String(rec.to).toLowerCase() === String(to).toLowerCase() && Number(rec.amount) === amt && String(rec.memo || '') === memo)) {
      throw err('payout_conflict', 409);
    }
    if (!rec) {
      // Совместимость: выплата могла быть сделана до появления индекса.
      let legacy = null;
      try { legacy = await findLegacyByMemo(memo); } catch { legacy = null; }
      if (legacy && legacy.txid) {
        if (legacy.to != null && String(legacy.to).toLowerCase() !== String(to).toLowerCase()) throw err('payout_conflict', 409);
        if (legacy.amount != null && Number(legacy.amount) !== amt) throw err('payout_conflict', 409);
        const created = index.createSigned({
          payoutId: pid, paymentId: paymentId || pid, paymentKey, txid: String(legacy.txid), from: sale,
          to, amount: amt, memo, tx: null, adopted: true, legacyStatus: legacy.status || null,
        });
        rec = created.record;
        const conf = await confirm(rec.txid);
        return { txid: rec.txid, from: sale, to, amount: amt, status: conf.confirmed ? 'confirmed' : 'sent', payoutId: pid, memo, reused: true, confirmed: conf.confirmed, confirmations: conf.confirmations, blockHash: conf.blockHash, height: conf.height };
      }
      // Новая выплата: проверка остатка казны с учётом исходящих неподтверждённых.
      const available = await availableAgt();
      if (!(available >= amt)) throw err('sale_wallet_insufficient', 503, { available: Math.max(0, available) });
      const nonce = now() * 1000 + (crypto.randomInt(0, 1000));
      const tx = signTx({ from: sale, to, amount: amt, nonce, memo, ts: Math.floor(now() / 1000) });
      if (!tx || !tx.txid || !tx.signature) throw err('sale_wallet_not_found', 503);
      const created = index.createSigned({
        payoutId: pid, paymentId: paymentId || pid, paymentKey, txid: String(tx.txid), from: sale,
        to, amount: amt, memo, nonce, ts: tx.ts, tx,
      });
      rec = created.record;
      if (!created.created) return payoutAgt({ to, amount, memo, payoutId: pid, paymentKey, paymentId });
    }

    // Уже есть запись: сначала проверяем фактическое состояние.
    const conf = await confirm(rec.txid);
    rec = index.get(pid) || rec;
    if (conf.confirmed) {
      return { txid: rec.txid, from: sale, to: rec.to, amount: Number(rec.amount), status: 'confirmed', payoutId: pid, memo, reused: true, confirmed: true, confirmations: conf.confirmations, blockHash: conf.blockHash, height: conf.height };
    }
    if (rec.tx) {
      const mempool = await getMempool();
      const inMempool = (Array.isArray(mempool) ? mempool : []).some(t => t && String(t.txid || '').toLowerCase() === String(rec.txid).toLowerCase());
      if (!inMempool) {
        // Транзакция исчезла из мемпула (или реорганизация): отправляем ту же подписанную транзакцию.
        const r = await addTx(rec.tx);
        if (r && r.ok) {
          index.update(pid, { state: PAYOUT_STATES.SENT, resentAt: new Date(now()).toISOString(), resentCount: (Number(rec.resentCount) || 0) + 1 });
        } else {
          index.update(pid, { state: PAYOUT_STATES.DROPPED, lastError: (r && r.reason) || 'resubmit_failed' });
          throw err('payout_tx_dropped', 503, { txid: rec.txid, reason: (r && r.reason) || 'resubmit_failed' });
        }
      } else if (rec.state !== PAYOUT_STATES.SENT) {
        index.update(pid, { state: PAYOUT_STATES.SENT });
      }
      return { txid: rec.txid, from: sale, to: rec.to, amount: Number(rec.amount), status: 'sent', payoutId: pid, memo, reused: true, confirmed: false, confirmations: 0 };
    }
    // Запись без подписанной транзакции (например, из старой цепи без tx): подтверждаем факт в цепи.
    return { txid: rec.txid, from: sale, to: rec.to, amount: Number(rec.amount), status: 'sent', payoutId: pid, memo, reused: true, confirmed: false, confirmations: 0 };
  }

  async function findAgtPayout({ memo, payoutId } = {}) {
    const rec = (payoutId && index.get(payoutId)) || (memo && index.byMemo(memo)) || null;
    if (rec) return { txid: rec.txid, from: rec.from || sale, to: rec.to, amount: Number(rec.amount), memo: rec.memo, payoutId: rec.payoutId, status: rec.state, confirmed: rec.state === PAYOUT_STATES.CONFIRMED, blockHash: rec.blockHash || null, height: rec.height ?? null };
    if (memo) {
      try {
        const legacy = await findLegacyByMemo(memo);
        if (legacy && legacy.txid) {
          if (legacy.to != null && rec && String(legacy.to).toLowerCase() !== String(rec.to).toLowerCase()) return null;
          return { txid: legacy.txid, from: legacy.from || sale, to: legacy.to, amount: legacy.amount, memo, status: legacy.status || 'chain', legacy: true };
        }
      } catch {}
    }
    return null;
  }

  return { availableAgt, payoutAgt, findAgtPayout, confirmAgtPayout: confirm, saleAddress: sale };
}
