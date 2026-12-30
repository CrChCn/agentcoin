// Устойчивый журнал состояний платежей Gateway (x402).
// Единый авторитетный источник состояния между процессами/перезапусками:
// append-only JSONL в paymentDir (по умолчанию DATA_DIR/gateway), блокировка
// операции отдельным lock-файлом на paymentKey. Журнал не обрезается по 5000:
// записи оплаченных операций сохраняются для восстановления и повторной выдачи.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PAYMENT_STATES = Object.freeze({
  CREATED: 'CREATED',
  VERIFIED: 'VERIFIED',
  PREPARED: 'PREPARED',
  SETTLEMENT_PENDING: 'SETTLEMENT_PENDING',
  SETTLED: 'SETTLED',
  DELIVERY_PENDING: 'DELIVERY_PENDING',
  DELIVERED: 'DELIVERED',
  FAILED: 'FAILED',
  RECONCILIATION_REQUIRED: 'RECONCILIATION_REQUIRED',
  REFUNDED: 'REFUNDED',
});

export const TERMINAL_STATES = new Set([
  PAYMENT_STATES.DELIVERED,
  PAYMENT_STATES.FAILED,
  PAYMENT_STATES.REFUNDED,
]);

const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const LOCK_STALE_MS = 45_000;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

export function createPaymentJournal({ dir, now = Date.now, log = () => {} } = {}) {
  if (!dir) throw new Error('payment_journal_dir_required');
  ensureDir(dir);
  const file = path.join(dir, 'payment-journal.jsonl');
  const lockDir = path.join(dir, 'locks');
  ensureDir(lockDir);
  const records = new Map();
  let loadedSize = -1;
  let lastByteNewline = true;
  let appendsSinceCheck = 0;
  let corruptLines = 0;

  function journalFiles() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    return names
      .filter(n => /^payment-journal(?:-[0-9TZ.-]+)?\.jsonl$/.test(n))
      .sort()
      .map(n => path.join(dir, n));
  }

  function readJournalLines(target) {
    let text = '';
    try { text = fs.readFileSync(target, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') log('[payments] read ' + e.code); return; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec !== 'object' || !rec.key || !rec.state) { corruptLines++; continue; }
        const prev = records.get(rec.key) || {};
        const next = { ...prev, ...rec };
        // История состояний сохраняется в записи, последнее состояние — итоговое.
        if (rec.stateHistory) next.stateHistory = rec.stateHistory;
        records.set(rec.key, next);
      } catch { corruptLines++; }
    }
  }

  function loadAll() {
    records.clear();
    corruptLines = 0;
    for (const f of journalFiles()) readJournalLines(f);
    if (corruptLines) log(`[payments] skipped corrupt journal lines: ${corruptLines}`);
    try {
      loadedSize = fs.statSync(file).size;
      lastByteNewline = true;
      if (loadedSize > 0) {
        const fd = fs.openSync(file, 'r');
        try {
          const b = Buffer.alloc(1);
          fs.readSync(fd, b, 0, 1, loadedSize - 1);
          lastByteNewline = b[0] === 0x0a;
        } finally { fs.closeSync(fd); }
      }
    } catch { loadedSize = -1; lastByteNewline = true; }
  }

  function refresh() {
    let size = -1;
    try { size = fs.statSync(file).size; } catch { size = -1; }
    if (size !== loadedSize) loadAll();
  }

  function rotateIfNeeded() {
    appendsSinceCheck++;
    if (appendsSinceCheck < 256) return;
    appendsSinceCheck = 0;
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < MAX_JOURNAL_BYTES) return;
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const archive = path.join(dir, `payment-journal-${stamp}.jsonl`);
    try { fs.renameSync(file, archive); loadedSize = 0; lastByteNewline = true; } catch (e) { log('[payments] rotate ' + e.code); }
  }

  function appendLine(rec) {
    ensureDir(dir);
    rotateIfNeeded();
    // Если прошлая запись оборвалась без перевода строки, начинаем новую строку.
    if (loadedSize > 0 && !lastByteNewline) {
      fs.appendFileSync(file, '\n', { mode: 0o600 });
      loadedSize += 1;
    }
    const line = JSON.stringify(rec) + '\n';
    fs.appendFileSync(file, line, { mode: 0o600 });
    loadedSize = (loadedSize >= 0 ? loadedSize : 0) + Buffer.byteLength(line);
    lastByteNewline = true;
  }

  function save(record) {
    if (!record || !record.key || !record.state) throw new Error('invalid_payment_record');
    refresh();
    const prev = records.get(record.key) || {};
    const history = Array.isArray(prev.stateHistory) ? prev.stateHistory.slice() : [];
    if (prev.state !== record.state || !history.length) {
      history.push({ state: record.state, at: new Date(now()).toISOString() });
      if (history.length > 64) history.splice(0, history.length - 64);
    }
    const next = { ...prev, ...record, stateHistory: history, updatedAt: new Date(now()).toISOString() };
    appendLine({ ...next, at: new Date(now()).toISOString() });
    records.set(next.key, next);
    return next;
  }

  function get(key) {
    refresh();
    return records.get(key) || null;
  }

  function list() {
    refresh();
    return Array.from(records.values());
  }

  function listPending() {
    return list().filter(r => !TERMINAL_STATES.has(r.state));
  }

  function findRefundCount() {
    return list().filter(r => r.state === PAYMENT_STATES.REFUNDED && r.refund && r.refund.verified === true).length;
  }

  // Межпроцессная блокировка операции. Возвращает объект с release() или null.
  function acquire(key, { staleMs = LOCK_STALE_MS, waitMs = 0 } = {}) {
    ensureDir(lockDir);
    const name = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 40) + '.lock';
    const lockFile = path.join(lockDir, name);
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, 'wx', 0o600);
        try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), key: String(key) })); } finally { fs.closeSync(fd); }
        let released = false;
        return {
          file: lockFile,
          release() {
            if (released) return;
            released = true;
            try { fs.unlinkSync(lockFile); } catch {}
          },
        };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > staleMs) { fs.unlinkSync(lockFile); continue; }
        } catch { continue; }
        if (Date.now() < deadline) { sleepSync(10); continue; }
        return null;
      }
    }
  }

  // REFUNDED фиксируется только при доказанной операции возврата.
  function markRefunded(key, proof) {
    const valid = proof && typeof proof === 'object' && proof.verified === true &&
      typeof (proof.txHash || proof.transaction) === 'string' && String(proof.txHash || proof.transaction).length >= 16;
    if (!valid) throw new Error('refund_proof_required');
    const rec = get(key);
    if (!rec) throw new Error('payment_not_found');
    return save({ ...rec, state: PAYMENT_STATES.REFUNDED, refund: proof });
  }

  loadAll();
  return {
    file, lockDir, states: PAYMENT_STATES, save, get, list, listPending, findRefundCount, acquire, markRefunded, refresh,
    corruptLines: () => corruptLines,
  };
}
