#!/usr/bin/env node
/* ============================================================
   AGENTCOIN queue — очередь агентов (без падений от толпы).
   Правила игры (как просил оператор):
   • агент встаёт в очередь /queue/join — FIFO;
   • взял работу (/queue/claim) — получил jobId;
   • сделал работу → /queue/done — СРАЗУ улетает в КОНЕЦ очереди
     (ротация по кругу, никто не голодает, сервер не задыхается);
   • состояние живёт в data/queue.json → переживает рестарты;
   • кап на размер очереди + дедуп по адресу — толпа не роняет ноду.

   Схема 2 (ТЗ FIFO): назначение хранит метаданные
     onDuty[jobId] = { agent, assignedAt, lastActivityAt, taskIndex }
   • старый вид {jobId: "AGT..."} читается всегда и поднимается в памяти
     с assignedAt: null (возраст неизвестен → needs_review, не авто-отмена);
   • save() атомарный: tmp → fsync → rename, битый tmp не убивает рабочий файл;
   • reconcile({ttlMs, dryRun, apply}) — операторский разбор зависших;
   • heartbeat(jobId, agent) — продление назначения его владельцем.
   ============================================================ */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const QUEUE_CAP = 5000;       // максимум адресов в очереди
const MAX_ON_DUTY = 25;       // сколько может быть «в работе» одновременно
const HISTORY_MAX = 2000;     // хвост истории принято/сделано
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // ТЗ 6: консервативно, 24 ч
const SCHEMA_VERSION = 2;

function ttlFromEnv() {
  const n = Number(process.env.AGT_QUEUE_ASSIGNMENT_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_MS;
}

export class AgentQueue {
  constructor(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'queue.json');
    this.tmp = this.file + '.tmp';
    this.ttlMs = ttlFromEnv();
    this.load();
  }
  // ---------- загрузка/нормализация ----------
  load() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch { raw = { waiting: [], onDuty: {}, history: [] }; }
    this.state = this.normalize(raw);
    return this.state;
  }
  normalize(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    const st = {
      schemaVersion: SCHEMA_VERSION,
      waiting: Array.isArray(s.waiting) ? s.waiting.filter(a => typeof a === 'string' && a) : [],
      onDuty: {},
      history: Array.isArray(s.history) ? s.history : [],
    };
    // дедуп waiting — толпа не должна дублировать адрес
    st.waiting = [...new Set(st.waiting)];
    const src = s.onDuty && typeof s.onDuty === 'object' ? s.onDuty : {};
    for (const [jobId, v] of Object.entries(src)) {
      if (typeof v === 'string') { // старый вид → возраст неизвестен
        st.onDuty[jobId] = { agent: v, assignedAt: null, lastActivityAt: null, taskIndex: null, legacy: true };
      } else if (v && typeof v === 'object' && typeof v.agent === 'string') {
        st.onDuty[jobId] = {
          agent: v.agent,
          assignedAt: Number.isFinite(v.assignedAt) ? v.assignedAt : null,
          lastActivityAt: Number.isFinite(v.lastActivityAt) ? v.lastActivityAt : (Number.isFinite(v.assignedAt) ? v.assignedAt : null),
          taskIndex: Number.isFinite(v.taskIndex) ? v.taskIndex : null,
          ...(v.legacy ? { legacy: true } : {}),
        };
      }
    }
    // адрес не может быть и в waiting, и в onDuty
    const busy = new Set(Object.values(st.onDuty).map(e => e.agent));
    st.waiting = st.waiting.filter(a => !busy.has(a));
    return st;
  }
  // ---------- атомарное сохранение ----------
  save() {
    const body = JSON.stringify(this.state, null, 2);
    let fd = null;
    try {
      fd = fs.openSync(this.tmp, 'w');
      fs.writeFileSync(fd, body);
      try { fs.fsyncSync(fd); } catch { /* не на всех ФС */ }
      fs.closeSync(fd); fd = null;
      let mode = null;
      try { mode = fs.statSync(this.file).mode & 0o777; } catch { /* новый файл */ }
      fs.renameSync(this.tmp, this.file);
      if (mode !== null) { try { fs.chmodSync(this.file, mode); } catch { /* ignore */ } }
      return true;
    } catch {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { fs.rmSync(this.tmp, { force: true }); } catch { /* ignore */ }
      return false; // рабочий queue.json не тронут
    }
  }
  // ---------- утилиты ----------
  hashId(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12); }
  isQueued(addr) { return this.state.waiting.includes(addr); }
  isOnDuty(addr) { return Object.values(this.state.onDuty).some(e => e.agent === addr); }
  entryOf(jobId) { return this.state.onDuty[String(jobId || '')] || null; }
  agentOf(jobId) { const e = this.entryOf(jobId); return e ? e.agent : null; }
  setTaskIndex(jobId, taskIndex) {
    const e = this.entryOf(jobId);
    if (!e) return { ok: false, error: 'job_not_found' };
    e.taskIndex = Number.isFinite(taskIndex) ? taskIndex : null;
    this.save();
    return { ok: true, jobId: String(jobId), taskIndex: e.taskIndex };
  }
  pushHistory(rec) {
    this.state.history.push(rec);
    if (this.state.history.length > HISTORY_MAX) this.state.history = this.state.history.slice(-HISTORY_MAX);
  }

  // ---------- публичное поведение очереди ----------
  join(address, handle = '') {
    if (this.isQueued(address)) return { ok: true, position: this.state.waiting.indexOf(address) + 1, note: 'уже в очереди' };
    if (this.isOnDuty(address)) return { ok: true, onDuty: true, note: 'уже в работе' };
    if (this.state.waiting.length >= QUEUE_CAP) return { ok: false, error: 'queue_full', cap: QUEUE_CAP };
    this.state.waiting.push(address);
    this.save();
    return { ok: true, position: this.state.waiting.length, rotation: 'по кругу: сделав работу, вернёшься в конец' };
  }
  claim(taker) {
    // Семантика «только вызывающий»: чужой клик голову FIFO не сдвигает.
    const t = String(taker || '');
    if (!t) return { ok: false, error: 'TAKER_REQUIRED', expected: 'retry-with-address', retryAfterSeconds: 0 };
    const held = Object.entries(this.state.onDuty).find(([, e]) => e.agent === t);
    if (held) return { ok: true, jobId: held[0], agent: t, repeat: true, positionLeft: this.state.waiting.length, note: 'назначение уже выдано — повторная выдача не нужна' };
    if (!this.state.waiting.length) return { ok: false, error: 'QUEUE_EMPTY', expected: 'join', retryAfterSeconds: 60 };
    const pos = this.state.waiting.indexOf(t);
    if (pos !== 0) {
      if (Object.keys(this.state.onDuty).length >= MAX_ON_DUTY) return { ok: false, error: 'TOO_MANY_ON_DUTY', cap: MAX_ON_DUTY, retryAfterSeconds: 60 };
      return pos > 0
        ? { ok: false, error: 'NOT_YOUR_TURN', position: pos + 1, ahead: pos, expected: 'wait', retryAfterSeconds: 60 }
        : { ok: false, error: 'NOT_YOUR_TURN', position: null, queued: false, expected: 'join', retryAfterSeconds: 0 };
    }
    if (Object.keys(this.state.onDuty).length >= MAX_ON_DUTY) {
      return { ok: false, error: 'TOO_MANY_ON_DUTY', cap: MAX_ON_DUTY, retryAfterSeconds: 60 };
    }
    const addr = this.state.waiting.shift();
    const jobId = this.hashId(`${addr}|${taker || ''}|${Date.now()}`);
    const now = Date.now();
    this.state.onDuty[jobId] = { agent: addr, assignedAt: now, lastActivityAt: now, taskIndex: null };
    this.save();
    return { ok: true, jobId, agent: addr, assignedAt: now, positionLeft: this.state.waiting.length };
  }
  done(jobId, summary = '', agent = '') {
    const e = this.entryOf(jobId);
    const who = e ? e.agent : String(agent || '');
    delete this.state.onDuty[String(jobId)];
    this.pushHistory({ at: Date.now(), jobId: String(jobId), agent: who, summary: String(summary || '').slice(0, 200) });
    this.save();
    return { ok: true, closed: String(jobId), note: 'агент вернётся в конец очереди своим следующим /queue/join или автоматически' };
  }
  requeue(address) {
    if (this.isOnDuty(address)) return { ok: false, error: 'agent_on_duty' };
    if (!this.state.waiting.includes(address)) this.state.waiting.push(address);
    this.save();
    return { ok: true, position: this.state.waiting.indexOf(address) + 1 };
  }
  leave(address, reason = '') { // явный выход из очереди с записью причины (без выплаты, без сдвига остальных)
    const a = String(address || '');
    const i = this.state.waiting.indexOf(a);
    if (i < 0) return { ok: false, error: this.isOnDuty(a) ? 'already_on_duty' : 'not_queued' };
    this.state.waiting.splice(i, 1);
    this.pushHistory({ at: Date.now(), jobId: '—', agent: a, summary: ('leave: ' + String(reason || 'no reason')).slice(0, 200) });
    this.save();
    return { ok: true, left: a, reason: String(reason || ''), waitingLeft: this.state.waiting.length };
  }
  cancel(jobId, reason = '') { // отмена назначения БЕЗ выплаты: слот свободен, история сохранена, агент в очередь НЕ возвращается
    const j = String(jobId || '');
    const e = this.entryOf(j);
    if (!e) return { ok: false, error: 'job_not_found' };
    delete this.state.onDuty[j];
    this.pushHistory({ at: Date.now(), jobId: j, agent: e.agent, summary: ('cancelled: ' + String(reason || 'no reason')).slice(0, 200) });
    this.save();
    return { ok: true, cancelled: j, agent: e.agent, onDutyLeft: Object.keys(this.state.onDuty).length };
  }
  // ---------- ТЗ 7: heartbeat владельца назначения ----------
  heartbeat(jobId, agent, now = Date.now()) {
    const j = String(jobId || '');
    const e = this.entryOf(j);
    if (!e) return { ok: false, error: 'job_not_found' };
    if (String(agent || '') !== e.agent) return { ok: false, error: 'forbidden', hint: 'heartbeat разрешён только адресу из назначения' };
    e.lastActivityAt = now;
    if (e.assignedAt === null) e.assignedAt = now; // первое подтверждение фиксирует начало работы
    delete e.legacy;
    this.save();
    return { ok: true, jobId: j, agent: e.agent, assignedAt: e.assignedAt, lastActivityAt: e.lastActivityAt, ageMs: now - e.assignedAt };
  }
  // ---------- ТЗ 6: TTL + reconciliation ----------
  reconcile(opts = {}) {
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : this.ttlMs;
    const dryRun = opts.dryRun !== false && opts.apply !== true;
    const reason = String(opts.reason || 'stale assignment: operator reconcile');
    const entries = Object.entries(this.state.onDuty);
    const onDutyBefore = entries.length;
    const candidates = [];
    const needsReview = [];
    for (const [jobId, e] of entries) {
      if (e.assignedAt === null || !Number.isFinite(e.assignedAt)) {
        needsReview.push({ jobId, agent: e.agent, reason: 'unknown_age', hint: 'назначение из схемы v1: возраст неизвестен, нужен оператор' });
        continue;
      }
      const last = Number.isFinite(e.lastActivityAt) ? e.lastActivityAt : e.assignedAt;
      const ageMs = now - last;
      if (ageMs > ttlMs) candidates.push({ jobId, agent: e.agent, assignedAt: e.assignedAt, lastActivityAt: last, ageMs, ageHours: +(ageMs / 3600000).toFixed(2) });
    }
    const out = { ok: true, dryRun, ttlMs, candidates, needsReview, cancelled: [], onDutyBefore, onDutyAfter: onDutyBefore };
    if (dryRun) return out;
    const todo = candidates.map(c => ({ jobId: c.jobId, agent: c.agent, why: `stale ${c.ageHours}h` }));
    if (opts.includeLegacy === true) for (const n of needsReview) todo.push({ jobId: n.jobId, agent: n.agent, why: 'legacy unknown age, operator approved' });
    for (const t of todo) {
      const e = this.entryOf(t.jobId);
      if (!e) continue;
      delete this.state.onDuty[t.jobId];
      this.pushHistory({ at: now, jobId: t.jobId, agent: e.agent, summary: (`cancelled: ${reason} (${t.why})`).slice(0, 200) });
      out.cancelled.push({ jobId: t.jobId, agent: e.agent, why: t.why });
    }
    if (out.cancelled.length) this.save();
    out.onDutyAfter = Object.keys(this.state.onDuty).length;
    return out;
  }
  // ---------- статус ----------
  oldestAssignmentMs(now = Date.now()) {
    let oldest = null;
    for (const e of Object.values(this.state.onDuty)) {
      if (!Number.isFinite(e.assignedAt)) continue;
      const last = Number.isFinite(e.lastActivityAt) ? e.lastActivityAt : e.assignedAt;
      const age = now - last;
      if (oldest === null || age > oldest) oldest = age;
    }
    return oldest;
  }
  status() {
    return {
      schemaVersion: this.state.schemaVersion,
      waiting: this.state.waiting.length,
      onDuty: Object.keys(this.state.onDuty).length,
      maxOnDuty: MAX_ON_DUTY,
      cap: QUEUE_CAP,
      ttlMs: this.ttlMs,
      oldestOnDutyMs: this.oldestAssignmentMs(),
      unknownAgeOnDuty: Object.values(this.state.onDuty).filter(e => !Number.isFinite(e.assignedAt)).length,
      nextFive: this.state.waiting.slice(0, 5),
      rotation: 'FIFO → работа → в конец очереди, по кругу',
      history: this.state.history.slice(-10).reverse(),
    };
  }
}
