// Устойчивый журнал состояний платежей Gateway (x402).
// Единый авторитетный источник состояния между процессами/перезапусками:
// append-only JSONL в paymentDir (по умолчанию DATA_DIR/gateway).
//
// Правила надёжности (REVIEW-03):
// - каждая критическая запись пишется с fsync (файл и каталог при создании/ротации);
// - блокировка операции — отдельный lock-файл с уникальным владельцем, продлением
//   срока работающим процессом и запретом удаления чужой блокировки;
// - ротация журнала сериализована отдельной блокировкой и меняет версию журнала
//   (payment-journal.meta.json), а не только размер файла;
// - при повреждении критических записей журнал переходит в состояние degraded:
//   новые платные операции останавливаются до восстановления (repair()).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const PAYMENT_STATES = Object.freeze({
  CREATED: 'CREATED',
  VERIFIED: 'VERIFIED',
  PREPARED: 'PREPARED',
  SETTLEMENT_PENDING: 'SETTLEMENT_PENDING',
  USDC_CONFIRMING: 'USDC_CONFIRMING',
  AUTHORIZATION_USED: 'AUTHORIZATION_USED',
  SETTLED: 'SETTLED',
  PAYOUT_SENT: 'PAYOUT_SENT',
  PAYOUT_CONFIRMED: 'PAYOUT_CONFIRMED',
  DELIVERY_PENDING: 'DELIVERY_PENDING',
  DELIVERED: 'DELIVERED',
  FAILED: 'FAILED',
  RECONCILIATION_REQUIRED: 'RECONCILIATION_REQUIRED',
  AUTHORIZATION_EXPIRED: 'AUTHORIZATION_EXPIRED',
  MANUAL_RECOVERY: 'MANUAL_RECOVERY',
  REFUNDED: 'REFUNDED',
});

export const TERMINAL_STATES = new Set([
  PAYMENT_STATES.DELIVERED,
  PAYMENT_STATES.FAILED,
  PAYMENT_STATES.REFUNDED,
]);

const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_LOCK_TTL_MS = 45_000;
const REAP_LOCK_STALE_MS = 5000;
// Повреждённый (нечитаемый) lock-файл считается брошенным после короткой паузы:
// за это время владелец успевает записать JSON после атомарного open('wx').
const CORRUPT_LOCK_GRACE_MS = 300;
// Внутрипроцессные держатели блокировки координатора (allowSameProcess).
const sameProcessLocks = new Map();

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* Windows не поддерживает fsync каталога — файл уже синхронизирован */ }
}

// На Windows rename поверх существующего файла может временно падать (EPERM/EBUSY:
// антивирус, индексатор) — повторяем с короткой паузой вместо потери версии/ключа.
export function renameWithRetry(from, to) {
  for (let i = 0; i < 40; i++) {
    try { fs.renameSync(from, to); return; }
    catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(e.code) || i === 39) throw e;
      sleepSync(5 + Math.min(50, i * 3));
    }
  }
}

function writeFileDurable(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  renameWithRetry(tmp, file);
  fsyncDir(path.dirname(file));
}

// Межпроцессная блокировка файла с уникальным владельцем и продлением срока.
// Захват атомарен (O_CREAT|O_EXCL). Просроченная блокировка снимается только под
// отдельной reap-блокировкой и только если её содержимое всё ещё просрочено.
// release() удаляет файл только если владелец совпадает.
export function acquireFileLock(lockFile, {
  key = '', ttlMs = DEFAULT_LOCK_TTL_MS, waitMs = 0, renewMs = null, now = Date.now, log = () => {}, onLost = null, allowSameProcess = false,
} = {}) {
  ensureDir(path.dirname(lockFile));
  const owner = `${process.pid}:${os.hostname()}:${crypto.randomUUID()}`;
  const reapFile = lockFile + '.reap';
  const deadline = now() + Math.max(0, waitMs);
  const readRaw = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
  const parseLock = (text) => { try { const o = JSON.parse(text); return o && typeof o === 'object' ? o : null; } catch { return null; } };
  const readLock = () => parseLock(readRaw(lockFile));

  function withReapGuard(fn) {
    let fd = null;
    let held = false;
    try {
      fd = fs.openSync(reapFile, 'wx', 0o600);
      held = true;
      try { fs.writeSync(fd, String(now())); } finally { fs.closeSync(fd); fd = null; }
      return fn();
    } catch (e) {
      if (e.code === 'EEXIST') {
        try {
          const st = fs.statSync(reapFile);
          if (now() - st.mtimeMs > REAP_LOCK_STALE_MS) fs.unlinkSync(reapFile);
        } catch {}
      }
      return undefined;
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      // Удаляем reap-файл только если он наш: чужую reap-блокировку не трогаем.
      if (held) { try { fs.unlinkSync(reapFile); } catch {} }
    }
  }

  const pidAlive = (pid) => {
    if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return false;
    try { process.kill(Number(pid), 0); return true; }
    catch (e) { return e.code === 'EPERM'; }
  };
  const lockIsStale = (info) => {
    if (!info) return false;
    if (Number(info.expiresAt) <= now()) return true;
    // Аварийное завершение процесса на этой же машине: владелец мёртв — блокировка снимается сразу.
    if (info.host === os.hostname() && info.pid && !pidAlive(info.pid)) return true;
    return false;
  };
  // Повреждённый lock-файл (пустой или не JSON): снимаем только после короткой паузы,
  // чтобы не отобрать блокировку у процесса, который ещё пишет её содержимое.
  const corruptGrace = CORRUPT_LOCK_GRACE_MS;
  const corruptLockStale = () => {
    let text = null;
    try { text = fs.readFileSync(lockFile, 'utf8'); } catch { return false; }
    if (text === null) return false;
    const parsed = parseLock(text);
    if (parsed) return false;
    try {
      const st = fs.statSync(lockFile);
      return now() - st.mtimeMs > corruptGrace;
    } catch { return false; }
  };
  function reapIfExpired() {
    const cur = readLock();
    if (!cur) {
      if (fs.existsSync(lockFile)) { if (!corruptLockStale()) return false; }
      else return false;
    } else if (!lockIsStale(cur)) return false;
    const done = withReapGuard(() => {
      const inside = readLock();
      const insideCorrupt = !inside && corruptLockStale();
      if (inside ? !lockIsStale(inside) : !insideCorrupt) return false;
      const tomb = `${lockFile}.stale.${crypto.randomBytes(6).toString('hex')}`;
      try { fs.renameSync(lockFile, tomb); } catch { return false; }
      try {
        const moved = parseLock(readRaw(tomb));
        if (inside && moved && moved.owner !== inside.owner) {
          // Между проверкой и переносом файл пересоздал другой владелец — возвращаем его.
          try { fs.linkSync(tomb, lockFile); } catch {}
        } else if (inside ? (inside.key || key) : true) {
          log(`[payments] снята недействительная блокировка ${(inside && inside.key) || key || 'corrupt'} (owner ${inside ? String(inside.owner).slice(0, 12) + '…' : 'corrupted'})`);
        }
      } catch {}
      try { fs.unlinkSync(tomb); } catch {}
      return true;
    });
    return done === true || !fs.existsSync(lockFile);
  }

  for (;;) {
    if (allowSameProcess) {
      const lockPath = path.resolve(lockFile);
      const reg = sameProcessLocks.get(lockPath);
      if (reg) {
        if (!reg.lock.isLost()) {
          reg.refs++;
          const base = reg.lock;
          let releasedShared = false;
          return {
            file: lockFile, key: base.key, owner: base.owner, info: base.info, shared: true,
            isLost: () => base.isLost(),
            assertHeld() { if (base.isLost()) { const e = new Error('lock_lost'); e.code = 'lock_lost'; e.status = 409; throw e; } return true; },
            renew: () => base.renew(),
            release() {
              if (releasedShared) return false;
              releasedShared = true;
              reg.refs = Math.max(0, reg.refs - 1);
              if (reg.refs === 0) { sameProcessLocks.delete(lockPath); return base.release(); }
              return true;
            },
          };
        }
        sameProcessLocks.delete(lockPath);
      }
    }
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      const at = now();
      const info = { owner, pid: process.pid, host: os.hostname(), key: String(key), acquiredAt: at, renewedAt: at, expiresAt: at + ttlMs };
      try { fs.writeSync(fd, JSON.stringify(info)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fsyncDir(path.dirname(lockFile));
      let lost = false;
      let released = false;
      let interval = null;
      const stop = () => { if (interval) { clearInterval(interval); interval = null; } };
      const renew = () => {
        if (lost || released) return false;
        const ok = withReapGuard(() => {
          const cur = readLock();
          if (!cur || cur.owner !== owner) return false;
          const next = { ...cur, renewedAt: now(), expiresAt: now() + ttlMs };
          writeFileDurable(lockFile, JSON.stringify(next));
          return true;
        });
        if (ok === false || readLock()?.owner !== owner) {
          lost = true; stop();
          try { if (typeof onLost === 'function') onLost(); } catch {}
          return false;
        }
        return true;
      };
      const intervalMs = renewMs != null ? Number(renewMs) : Math.max(25, Math.floor(ttlMs / 3));
      if (intervalMs > 0) {
        interval = setInterval(renew, intervalMs);
        if (typeof interval.unref === 'function') interval.unref();
      }
      const baseLock = {
        file: lockFile, key: String(key), owner, info,
        isLost: () => lost || readLock()?.owner !== owner,
        assertHeld() { if (lost || readLock()?.owner !== owner) { const e = new Error('lock_lost'); e.code = 'lock_lost'; e.status = 409; throw e; } return true; },
        renew,
        release() {
          if (released) return false;
          released = true;
          stop();
          const cur = readLock();
          if (!cur || cur.owner !== owner) return false; // чужую блокировку не удаляем
          try { fs.unlinkSync(lockFile); return true; } catch { return false; }
        },
      };
      if (allowSameProcess) {
        const lockPath = path.resolve(lockFile);
        sameProcessLocks.set(lockPath, { lock: baseLock, refs: 1 });
        const baseRelease = baseLock.release;
        baseLock.release = function () {
          const r = baseRelease.call(baseLock);
          try { const reg = sameProcessLocks.get(lockPath); if (reg && reg.lock === baseLock) sameProcessLocks.delete(lockPath); } catch {}
          return r;
        };
      }
      return baseLock;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Просроченная чужая блокировка снимается; после снятия сразу пробуем захватить снова.
      if (reapIfExpired()) continue;
      if (now() < deadline) { sleepSync(10); continue; }
      return null;
    }
  }
}

export function createPaymentJournal({
  dir, now = Date.now, log = () => {}, fsync = true, maxBytes = MAX_JOURNAL_BYTES, lockTtlMs = DEFAULT_LOCK_TTL_MS,
} = {}) {
  if (!dir) throw new Error('payment_journal_dir_required');
  ensureDir(dir);
  const file = path.join(dir, 'payment-journal.jsonl');
  const metaFile = path.join(dir, 'payment-journal.meta.json');
  const lockDir = path.join(dir, 'locks');
  ensureDir(lockDir);
  // Проверка атомарности операций файловой системы (P0-2): exclusive create и rename.
  // Если общий каталог (NFS/SMB) не даёт этих гарантий — платные операции блокируются.
  function probeFilesystem() {
    const a = path.join(lockDir, `probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const b = a + '.renamed';
    try {
      const fd = fs.openSync(a, 'wx', 0o600);
      try { fs.writeSync(fd, 'probe'); if (fsync) fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      let exclusiveOk = false;
      try { const fd2 = fs.openSync(a, 'wx', 0o600); fs.closeSync(fd2); } catch (e) { exclusiveOk = e.code === 'EEXIST'; }
      if (!exclusiveOk) throw new Error('exclusive_create_not_atomic');
      renameWithRetry(a, b);
      if (fs.existsSync(a) || !fs.existsSync(b)) throw new Error('rename_not_atomic');
      fs.unlinkSync(b);
      return { ok: true };
    } catch (e) {
      try { fs.unlinkSync(a); } catch {}
      try { fs.unlinkSync(b); } catch {}
      return { ok: false, error: e.code || String(e.message || e) };
    }
  }
  const fsProbe = probeFilesystem();
  if (!fsProbe.ok) log('[payments] каталог платежей не обеспечивает атомарность файловых операций: ' + fsProbe.error);
  const records = new Map();
  let loadedSize = -1;
  let loadedVersion = 0;
  let lastByteNewline = true;
  let corruptLines = 0;
  let corruptDetail = [];
  let degraded = false;
  let tornTail = null;

  function archiveFiles() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    return names
      .filter(n => /^payment-journal-v\d+-.*\.jsonl$/.test(n))
      .map(n => ({ n, v: Number((/^payment-journal-v(\d+)-/.exec(n) || [])[1]) || 0 }))
      .sort((a, b) => a.v - b.v || a.n.localeCompare(b.n))
      .map(x => path.join(dir, x.n));
  }
  function journalFiles() {
    const list = archiveFiles();
    if (fs.existsSync(file)) list.push(file);
    return list;
  }

  function readMeta() {
    try {
      const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (m && typeof m === 'object' && Number.isFinite(Number(m.version))) return m;
    } catch {}
    return null;
  }
  function writeMeta(meta) {
    writeFileDurable(metaFile, JSON.stringify(meta, null, 2));
  }
  function statActive() {
    try { return fs.statSync(file).size; } catch { return -1; }
  }

  function parseLines(target, text, { isActive = false } = {}) {
    const lines = text.split('\n');
    const lastIdx = lines.length - 1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const isTrailing = i === lastIdx;
      let rec = null;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && parsed.key && parsed.state) rec = parsed;
      } catch { rec = null; }
      if (!rec) {
        if (isActive && isTrailing) {
          // Оборванная последняя запись (например, отключение питания): безопасно
          // отрезаем хвост до последнего перевода строки, остальные записи целы.
          tornTail = { file: target, bytes: Buffer.byteLength(line) };
          try {
            const keep = text.slice(0, text.length - line.length);
            const fd = fs.openSync(target, 'r+');
            try { fs.ftruncateSync(fd, Buffer.byteLength(keep)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            log(`[payments] оборванный хвост журнала отрезан (${tornTail.bytes} байт)`);
          } catch (e) { log('[payments] torn tail truncate: ' + (e.code || e)); degraded = true; }
          continue;
        }
        corruptLines++;
        corruptDetail.push({ file: target, line: i + 1 });
        degraded = true;
        continue;
      }
      const prev = records.get(rec.key) || {};
      const next = { ...prev, ...rec };
      if (rec.stateHistory) next.stateHistory = rec.stateHistory;
      records.set(rec.key, next);
    }
  }

  function loadAll() {
    records.clear();
    corruptLines = 0;
    corruptDetail = [];
    degraded = false;
    tornTail = null;
    const meta = readMeta();
    loadedVersion = meta ? Number(meta.version) || 0 : 0;
    const files = journalFiles();
    for (const f of files) {
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') { log('[payments] read ' + e.code); degraded = true; } continue; }
      parseLines(f, text, { isActive: f === file });
    }
    if (corruptLines) log(`[payments] повреждённые строки журнала: ${corruptLines}; новые платные операции остановлены до восстановления`);
    loadedSize = statActive();
    if (loadedSize < 0) loadedSize = 0;
    lastByteNewline = true;
    if (loadedSize > 0) {
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const b = Buffer.alloc(1);
          fs.readSync(fd, b, 0, 1, loadedSize - 1);
          lastByteNewline = b[0] === 0x0a;
        } finally { fs.closeSync(fd); }
      } catch { lastByteNewline = true; }
    }
  }

  function refresh() {
    const meta = readMeta();
    const version = meta ? Number(meta.version) || 0 : 0;
    const size = statActive();
    if (version !== loadedVersion || size !== loadedSize) loadAll();
  }

  function rotateIfNeeded() {
    if (loadedSize >= 0 && loadedSize < maxBytes) return;
    const lock = acquireFileLock(path.join(lockDir, 'journal-rotate.lock'), {
      key: 'journal-rotate', ttlMs: 10_000, waitMs: 5000, now, log,
    });
    if (!lock) return;
    try {
      const size = statActive();
      if (size < 0 || size < maxBytes) { loadedSize = Math.max(0, size); return; }
      const meta = readMeta() || { v: 1, version: 0 };
      // Версия никогда не повторяется: учитываем и версии уже существующих архивов.
      let diskVersion = Number(meta.version) || 0;
      for (const a of archiveFiles()) {
        const m = /^payment-journal-v(\d+)-/.exec(path.basename(a));
        if (m) diskVersion = Math.max(diskVersion, Number(m[1]) || 0);
      }
      const nextVersion = diskVersion + 1;
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      const rand = crypto.randomBytes(4).toString('hex');
      const archive = path.join(dir, `payment-journal-v${String(nextVersion).padStart(6, '0')}-${stamp}-${rand}.jsonl`);
      renameWithRetry(file, archive);
      fsyncDir(dir);
      writeMeta({ v: 1, version: nextVersion, active: 'payment-journal.jsonl', rotatedAt: new Date(now()).toISOString() });
      loadedSize = 0;
      loadedVersion = nextVersion;
      lastByteNewline = true;
    } catch (e) { log('[payments] rotate ' + (e.code || e)); } finally { try { lock.release(); } catch {} }
  }

  function appendLine(rec) {
    ensureDir(dir);
    const exists = fs.existsSync(file);
    const needsNewline = loadedSize > 0 && !lastByteNewline;
    const line = (needsNewline ? '\n' : '') + JSON.stringify(rec) + '\n';
    const fd = fs.openSync(file, 'a', 0o600);
    try {
      fs.writeSync(fd, line);
      if (fsync) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!exists) fsyncDir(dir);
    loadedSize = (loadedSize >= 0 ? loadedSize : 0) + Buffer.byteLength(line);
    lastByteNewline = true;
  }

  function corruptedError() {
    const e = new Error('payment_journal_corrupt');
    e.code = 'payment_journal_corrupt';
    e.status = 503;
    e.corruptLines = corruptLines;
    return e;
  }

  function fsError() {
    const e = new Error('payment_journal_fs_unreliable');
    e.code = 'payment_journal_fs_unreliable';
    e.status = 503;
    return e;
  }

  function save(record) {
    if (!record || !record.key || !record.state) throw new Error('invalid_payment_record');
    if (!fsProbe.ok) throw fsError();
    refresh();
    if (degraded) throw corruptedError();
    rotateIfNeeded();
    refresh();
    if (degraded) throw corruptedError();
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

  // Межпроцессная блокировка операции. Владелец уникален, срок продлевается
  // работающим процессом; чужая блокировка не удаляется.
  function acquire(key, { ttlMs = lockTtlMs, waitMs = 0, renewMs = null, onLost = null, allowSameProcess = false } = {}) {
    const name = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 40) + '.lock';
    return acquireFileLock(path.join(lockDir, name), { key: String(key), ttlMs, waitMs, renewMs, now, log, onLost, allowSameProcess });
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

  // Восстановление после повреждения: валидные записи сохраняются, повреждённые
  // строки переносятся в отдельный файл-карантин (не удаляются).
  function repair() {
    const lock = acquireFileLock(path.join(lockDir, 'journal-repair.lock'), { key: 'journal-repair', ttlMs: 10_000, waitMs: 5000, now, log });
    if (!lock) { const e = new Error('journal_busy'); e.code = 'journal_busy'; throw e; }
    try {
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      const quarantine = path.join(dir, `payment-journal-corrupt-${stamp}.jsonl`);
      let quarantined = 0;
      for (const f of journalFiles()) {
        let text = '';
        try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        const good = [];
        const bad = [];
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object' && parsed.key && parsed.state) { good.push(line); continue; }
          } catch {}
          bad.push(line); quarantined++;
        }
        if (!bad.length) continue;
        if (bad.length) fs.appendFileSync(quarantine, bad.join('\n') + '\n', { mode: 0o600 });
        writeFileDurable(f, good.length ? good.join('\n') + '\n' : '');
      }
      loadAll();
      return { repaired: true, quarantined, quarantine: quarantined ? quarantine : null };
    } finally { try { lock.release(); } catch {} }
  }

  loadAll();
  return {
    file, metaFile, lockDir, states: PAYMENT_STATES, save, get, list, listPending, findRefundCount, acquire, markRefunded, refresh, repair,
    corruptLines: () => corruptLines,
    fsProbe: () => ({ ...fsProbe }),
    degraded: () => degraded || !fsProbe.ok,
    corruptDetail: () => corruptDetail.slice(),
    journalVersion: () => loadedVersion,
    tornTail: () => tornTail,
    healthy: () => !degraded,
  };
}
