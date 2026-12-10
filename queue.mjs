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

   Схема 2 (ТЗ FIFO):
     onDuty[jobId] = { agent, assignedAt, lastActivityAt, taskIndex }
     waiting = [AGT...] + waitSince[AGT] = ms | null
   • старый вид {jobId: "AGT..."} читается всегда и поднимается в памяти
     с assignedAt: null (возраст неизвестен → needs_review, не авто-отмена);
   • save() атомарный: tmp → fsync → rename, битый tmp не убивает файл;
   • reconcile({ttlMs, dryRun, apply}) — операторский разбор зависших;
   • heartbeat(jobId, agent) — продление назначения его владельцем;
   • РОТАЦИЯ ПРОСТАИВАЮЩИХ ГОЛОВ: если голова waiting не брала работу
     дольше idleMs (или её время вставания неизвестно), она уезжает в
     хвост с записью history `rotated: head idle`. Без этого одна мёртвая
     голова блокировала FIFO навсегда.
   ============================================================ */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const QUEUE_CAP = 5000;       // максимум адресов в очереди
const MAX_ON_DUTY = 25;       // сколько может быть «в работе» одновременно
const HISTORY_MAX = 2000;     // хвост истории принято/сделано
const EXPIRED_AUTO_MAX = 500; // память о снятых авто-назначениях: по ней /queue/done отвечает причиной
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;        // назначение: 24 ч (ТЗ 6)
const DEFAULT_IDLE_MS = 30 * 60 * 1000;            // голова без claim: 30 мин
const DEFAULT_WAITING_TTL_MS = 7 * 24 * 3600_000;  // ожидание в очереди: 7 дней
const DEFAULT_AUTO_TTL_MS = 5 * 60 * 1000;         // авто-выдача из /join: 5 минут без отчёта
const SCHEMA_VERSION = 2;

/* ТЗ 2026-12-10, этап 3: матрица переходов очереди — в одном месте.
   Состояния взяты из реального поведения (/queue/join, /claim, /done, /leave,
   операторские /cancel и /reconcile, авто-TTL), а не придуманы для схемы.
   'absent' = адреса нет ни в waiting, ни в onDuty. */
export const QUEUE_STATES = Object.freeze(['absent', 'waiting', 'onDuty', 'done', 'cancelled', 'left', 'expired']);

export const QUEUE_TRANSITIONS = Object.freeze({
  absent: Object.freeze(['waiting']),                 // /queue/join
  waiting: Object.freeze(['onDuty', 'left', 'expired']), // /claim; /leave; TTL ожидания
  onDuty: Object.freeze(['done', 'cancelled', 'expired']), // /done; /cancel; TTL назначения
  done: Object.freeze(['waiting']),                   // закрытая сдача: снова в очередь
  cancelled: Object.freeze(['waiting']),              // слот свободен, адрес не забанен
  left: Object.freeze(['waiting']),                   // вышел сам — может вернуться
  expired: Object.freeze(['waiting']),                // снят по TTL — может вернуться
});

/** Можно ли перейти from → to. Неизвестное состояние — false. */
export function canTransition(from, to) {
  const list = QUEUE_TRANSITIONS[from];
  return Array.isArray(list) ? list.includes(to) : false;
}

/** Матрица для документов и тестов: строки — откуда, столбцы — куда. */
export function transitionMatrix() {
  const states = QUEUE_STATES.slice();
  const rows = {};
  for (const from of states) {
    rows[from] = {};
    for (const to of states) rows[from][to] = canTransition(from, to);
  }
  return { states, rows, note: 'extra: done/cancelled/left/expired → waiting только через новый /queue/join или requeue' };
}

function envMs(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export class AgentQueue {
  constructor(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'queue.json');
    this.tmp = this.file + '.tmp';
    this.ttlMs = envMs('AGT_QUEUE_ASSIGNMENT_TTL_MS', DEFAULT_TTL_MS);
    this.idleMs = envMs('AGT_QUEUE_HEAD_IDLE_MS', DEFAULT_IDLE_MS);
    this.waitingTtlMs = envMs('AGT_QUEUE_WAITING_TTL_MS', DEFAULT_WAITING_TTL_MS);
    this.autoTtlMs = envMs('AGT_QUEUE_AUTO_TTL_MS', DEFAULT_AUTO_TTL_MS);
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
      waitSince: {},
      lastSeen: {},
      headSince: {},
      onDuty: {},
      history: Array.isArray(s.history) ? s.history : [],
      expiredAuto: {},
    };
    // дедуп waiting — толпа не должна дублировать адрес
    st.waiting = [...new Set(st.waiting)];
    const ws = s.waitSince && typeof s.waitSince === 'object' ? s.waitSince : {};
    for (const a of st.waiting) st.waitSince[a] = Number.isFinite(ws[a]) ? ws[a] : null; // null = возраст неизвестен (v1)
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
          ...(v.auto ? { auto: true } : {}), // флаг обязан переживать рестарт, иначе TTL не сработает
          ...(v.legacy ? { legacy: true } : {}),
        };
      }
    }
    // адрес не может быть и в waiting, и в onDuty
    const busy = new Set(Object.values(st.onDuty).map(e => e.agent));
    st.waiting = st.waiting.filter(a => !busy.has(a));
    for (const a of Object.keys(st.waitSince)) if (!st.waiting.includes(a)) delete st.waitSince[a];
    // живость: когда адрес последний раз проявлялся (join/claim/requeue); пусто = тянем из waitSince
    const ls = s.lastSeen && typeof s.lastSeen === 'object' ? s.lastSeen : {};
    for (const a of st.waiting) st.lastSeen[a] = Number.isFinite(ls[a]) ? ls[a] : (Number.isFinite(st.waitSince[a]) ? st.waitSince[a] : null);
    // часы головы: не с момента join, а с момента, когда агент стал головой
    const hs = s.headSince && typeof s.headSince === 'object' ? s.headSince : {};
    const head = st.waiting[0];
    st.headSince = {};
    if (head) st.headSince[head] = Number.isFinite(hs[head]) ? hs[head] : (Number.isFinite(st.waitSince[head]) ? st.waitSince[head] : null);
    // память о снятых авто-назначениях: по jobId /queue/done объясняет, почему отчёт уже некуда деть
    const xa = s.expiredAuto && typeof s.expiredAuto === 'object' ? s.expiredAuto : {};
    for (const [jobId, v] of Object.entries(xa)) {
      if (v && typeof v === 'object' && typeof v.agent === 'string') st.expiredAuto[jobId] = { agent: v.agent, at: Number.isFinite(v.at) ? v.at : null };
    }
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
  expiredAutoOf(jobId) { return this.state.expiredAuto[String(jobId || '')] || null; }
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
  // ---------- авто-выдача без отчёта: слот возвращается, агент не возвращается ----------
  expireAuto(now = Date.now()) {
    const dropped = [];
    for (const [jobId, e] of Object.entries(this.state.onDuty)) {
      if (!e || !e.auto) continue; // ручной claim живёт по общему ttlMs (24 ч)
      const at = Number.isFinite(e.assignedAt) ? e.assignedAt : null;
      if (at === null || now - at <= this.autoTtlMs) continue;
      delete this.state.onDuty[jobId];
      this.state.expiredAuto[jobId] = { agent: e.agent, at: now }; // чтобы /queue/done сказал причину автора отчёта
      this.pushHistory({ at: now, jobId, agent: e.agent, summary: `auto-expired: нет отчёта за ${Math.round((now - at) / 60000)}m` });
      dropped.push({ jobId, agent: e.agent });
    }
    if (dropped.length) {
      const keys = Object.keys(this.state.expiredAuto);
      if (keys.length > EXPIRED_AUTO_MAX) for (const k of keys.slice(0, keys.length - EXPIRED_AUTO_MAX)) delete this.state.expiredAuto[k];
      this.save();
    }
    return dropped;
  }
  // ---------- живость waiting: призраки уходят сами ----------
  touch(address, now = Date.now()) {
    const a = String(address || '');
    if (a && this.state.waiting.includes(a)) this.state.lastSeen[a] = now;
  }
  // выкидывает тех, кто в очереди дольше waitingTtlMs и ни разу не проявился
  sweepWaiting(now = Date.now()) {
    const dropped = [];
    for (const a of [...this.state.waiting]) {
      const seen = Number.isFinite(this.state.lastSeen[a]) ? this.state.lastSeen[a] : this.state.waitSince[a];
      const age = Number.isFinite(seen) ? now - seen : null;
      if (age === null || age <= this.waitingTtlMs) continue; // неизвестный возраст не удаляем — его ротирует claim
      const i = this.state.waiting.indexOf(a);
      if (i >= 0) this.state.waiting.splice(i, 1);
      delete this.state.waitSince[a];
      delete this.state.lastSeen[a];
      this.pushHistory({ at: now, jobId: '—', agent: a, summary: `expired: no activity in waiting (${age === null ? 'unknown age' : Math.round(age / 3600000) + 'h'})` });
      dropped.push(a);
    }
    if (dropped.length) { this.markHead(now); this.save(); }
    return dropped;
  }
  // отсчёт простоя головы: с момента, когда она стала головой (не с join!)
  markHead(now = Date.now()) {
    const head = this.state.waiting[0] || null;
    if (!head) { this.state.headSince = {}; return; }
    const prev = this.state.headSince || {};
    this.state.headSince = { [head]: Object.prototype.hasOwnProperty.call(prev, head) ? prev[head] : now };
  }
  // насколько голова простаивает; null = неизвестно (схема v1)
  headIdleMs(head, now = Date.now()) {
    if (!head) return null;
    if (this.state.headSince && Object.prototype.hasOwnProperty.call(this.state.headSince, head)) {
      const since = this.state.headSince[head];
      return Number.isFinite(since) ? now - since : null;
    }
    const since = this.state.waitSince[head];
    return Number.isFinite(since) ? now - since : null;
  }
  // Позиция с учётом ротации простаивающих голов — БЕЗ изменения состояния.
  // Нужна для /agent-state: клиент, который верит nextAction, иначе ждёт мёртвую голову вечно,
  // хотя claim уже сдвинул бы её сам.
  previewPosition(address, now = Date.now()) {
    const a = String(address || '');
    const order = this.state.waiting.slice();
    const rotated = [];
    for (let guard = 0; guard < order.length; guard++) {
      const head = order[0];
      if (!head || head === a) break;
      const idle = this.headIdleMs(head, now);
      if (idle !== null && idle <= this.idleMs) break; // живая голова — очередь честно ждёт
      order.shift();
      order.push(head);
      rotated.push(head);
    }
    const pos = order.indexOf(a);
    return { position: pos >= 0 ? pos + 1 : null, head: order[0] || null, rotated };
  }
  // ---------- ротация простаивающих голов ----------
  // Возвращает список адресов, которых переставили в хвост.
  rotateIdleHeads(taker, now = Date.now()) {
    const rotated = [];
    const len = this.state.waiting.length;
    for (let guard = 0; guard < len; guard++) {
      const head = this.state.waiting[0];
      if (!head || head === taker) break;
      const idle = this.headIdleMs(head, now);
      if (idle !== null && idle <= this.idleMs) break; // голова живая — ждём её
      this.state.waiting.shift();
      this.state.waiting.push(head);
      // waitSince не трогаем: это время входа в очередь, по нему работает TTL ожидания;
      // часы простоя головы живут отдельно в headSince
      const why = idle === null ? 'unknown age' : `${Math.round(idle / 60000)}m idle`;
      this.pushHistory({ at: now, jobId: '—', agent: head, summary: `rotated: head idle (${why})` });
      rotated.push(head);
    }
    this.markHead(now); // новая голова получает свои 30 минут с этого момента
    return rotated;
  }

  // ---------- публичное поведение очереди ----------
  join(address, handle = '') {
    if (this.isQueued(address)) return { ok: true, position: this.state.waiting.indexOf(address) + 1, note: 'уже в очереди' };
    if (this.isOnDuty(address)) return { ok: true, onDuty: true, note: 'уже в работе' };
    this.sweepWaiting(); // призраки не должны стоять перед новичком
    if (this.state.waiting.length >= QUEUE_CAP) return { ok: false, error: 'queue_full', cap: QUEUE_CAP };
    this.state.waiting.push(address);
    this.state.waitSince[address] = Date.now();
    this.state.lastSeen[address] = Date.now();
    this.markHead();
    this.save();
    return { ok: true, position: this.state.waiting.length, rotation: 'по кругу: сделав работу, вернёшься в конец' };
  }
  claim(taker, opts = {}) {
    // Семантика «только вызывающий»: чужой клик голову FIFO не сдвигает.
    // opts.auto — назначение выдано сразу в /join: без отчёта оно снимается
    // через autoTtlMs, иначе брошенные агенты навсегда держат все 25 слотов.
    const t = String(taker || '');
    if (!t) return { ok: false, error: 'TAKER_REQUIRED', expected: 'retry-with-address', retryAfterSeconds: 0 };
    const now = Date.now();
    this.expireAuto(now); // до проверки «уже выдано»: иначе брошенное авто-назначение блокирует агента навсегда
    const held = Object.entries(this.state.onDuty).find(([, e]) => e.agent === t);
    if (held) return { ok: true, jobId: held[0], agent: t, repeat: true, positionLeft: this.state.waiting.length, note: 'назначение уже выдано — повторная выдача не нужна' };
    this.touch(t, now); // попытка claim — это признак жизни (до чистки, чтобы живого не выкинуло)
    const swept = this.sweepWaiting(now); // мёртвые адреса не должны держать очередь
    if (!this.state.waiting.length) return { ok: false, error: 'QUEUE_EMPTY', expected: 'join', retryAfterSeconds: 60, ...(swept.length ? { expired: swept } : {}) };
    const rotated = this.rotateIdleHeads(t, now);
    const pos = this.state.waiting.indexOf(t);
    if (pos !== 0) {
      if (rotated.length) this.save();
      if (Object.keys(this.state.onDuty).length >= MAX_ON_DUTY) return { ok: false, error: 'TOO_MANY_ON_DUTY', cap: MAX_ON_DUTY, retryAfterSeconds: 60, rotated };
      return pos > 0
        ? { ok: false, error: 'NOT_YOUR_TURN', position: pos + 1, ahead: pos, expected: 'wait', retryAfterSeconds: 60, ...(rotated.length ? { rotated } : {}) }
        : { ok: false, error: 'NOT_YOUR_TURN', position: null, queued: false, expected: 'join', retryAfterSeconds: 0, ...(rotated.length ? { rotated } : {}) };
    }
    if (Object.keys(this.state.onDuty).length >= MAX_ON_DUTY) {
      if (rotated.length) this.save();
      return { ok: false, error: 'TOO_MANY_ON_DUTY', cap: MAX_ON_DUTY, retryAfterSeconds: 60, rotated };
    }
    const addr = this.state.waiting.shift();
    delete this.state.waitSince[addr];
    delete this.state.lastSeen[addr];
    this.markHead(now);
    const jobId = this.hashId(`${addr}|${taker || ''}|${now}`);
    this.state.onDuty[jobId] = { agent: addr, assignedAt: now, lastActivityAt: now, taskIndex: null, ...(opts.auto ? { auto: true } : {}) };
    this.save();
    return { ok: true, jobId, agent: addr, assignedAt: now, positionLeft: this.state.waiting.length, ...(rotated.length ? { rotated } : {}), ...(swept.length ? { expired: swept } : {}) };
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
    this.state.waitSince[address] = Date.now();
    this.state.lastSeen[address] = Date.now();
    this.markHead();
    this.save();
    return { ok: true, position: this.state.waiting.indexOf(address) + 1 };
  }
  leave(address, reason = '') { // явный выход из очереди с записью причины (без выплаты, без сдвига остальных)
    const a = String(address || '');
    const i = this.state.waiting.indexOf(a);
    if (i < 0) return { ok: false, error: this.isOnDuty(a) ? 'already_on_duty' : 'not_queued' };
    this.state.waiting.splice(i, 1);
    delete this.state.waitSince[a];
    delete this.state.lastSeen[a];
    this.markHead();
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
    const waitingTtlMs = Number.isFinite(opts.waitingTtlMs) && opts.waitingTtlMs > 0 ? opts.waitingTtlMs : this.waitingTtlMs;
    const dryRun = opts.dryRun !== false && opts.apply !== true;
    const reason = String(opts.reason || 'stale assignment: operator reconcile');
    const entries = Object.entries(this.state.onDuty);
    const onDutyBefore = entries.length;
    const candidates = [];
    const needsReview = [];
    const waitingStale = [];
    const waitingUnknown = [];
    for (const [jobId, e] of entries) {
      if (e.assignedAt === null || !Number.isFinite(e.assignedAt)) {
        needsReview.push({ jobId, agent: e.agent, reason: 'unknown_age', hint: 'назначение из схемы v1: возраст неизвестен, нужен оператор' });
        continue;
      }
      const last = Number.isFinite(e.lastActivityAt) ? e.lastActivityAt : e.assignedAt;
      const ageMs = now - last;
      if (ageMs > ttlMs) candidates.push({ jobId, agent: e.agent, assignedAt: e.assignedAt, lastActivityAt: last, ageMs, ageHours: +(ageMs / 3600000).toFixed(2) });
    }
    for (const a of this.state.waiting) {
      const since = this.state.waitSince[a];
      if (!Number.isFinite(since)) { waitingUnknown.push({ agent: a, reason: 'unknown_wait_age' }); continue; }
      const ageMs = now - since;
      if (ageMs > waitingTtlMs) waitingStale.push({ agent: a, since, ageHours: +(ageMs / 3600000).toFixed(2) });
    }
    const out = { ok: true, dryRun, ttlMs, waitingTtlMs, candidates, needsReview, waitingStale, waitingUnknown,
      cancelled: [], rotated: [], onDutyBefore, onDutyAfter: onDutyBefore, waitingBefore: this.state.waiting.length, waitingAfter: this.state.waiting.length };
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
    if (opts.expireWaiting === true) {
      const drop = new Set(waitingStale.map(w => w.agent));
      if (opts.includeLegacyWaiting === true) for (const w of waitingUnknown) drop.add(w.agent);
      for (const a of [...drop]) {
        const i = this.state.waiting.indexOf(a);
        if (i < 0) continue;
        this.state.waiting.splice(i, 1);
        delete this.state.waitSince[a];
        this.pushHistory({ at: now, jobId: '—', agent: a, summary: (`expired: ${reason} (no claim in waiting)`).slice(0, 200) });
        out.rotated.push({ agent: a, why: 'expired' });
      }
      this.markHead(now);
    }
    if (out.cancelled.length || out.rotated.length) this.save();
    out.onDutyAfter = Object.keys(this.state.onDuty).length;
    out.waitingAfter = this.state.waiting.length;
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
    const now = Date.now();
    this.expireAuto(now); // цифры onDuty не должны включать брошенные авто-назначения
    const head = this.state.waiting[0] || null;
    return {
      schemaVersion: this.state.schemaVersion,
      waiting: this.state.waiting.length,
      onDuty: Object.keys(this.state.onDuty).length,
      maxOnDuty: MAX_ON_DUTY,
      cap: QUEUE_CAP,
      ttlMs: this.ttlMs,
      idleMs: this.idleMs,
      waitingTtlMs: this.waitingTtlMs,
      autoTtlMs: this.autoTtlMs,
      oldestOnDutyMs: this.oldestAssignmentMs(now),
      unknownAgeOnDuty: Object.values(this.state.onDuty).filter(e => !Number.isFinite(e.assignedAt)).length,
      waitingLive: this.state.waiting.filter(a => {
        const seen = Number.isFinite(this.state.lastSeen[a]) ? this.state.lastSeen[a] : this.state.waitSince[a];
        return Number.isFinite(seen) && now - seen <= this.waitingTtlMs;
      }).length,
      head: head ? { agent: head, idleMs: this.headIdleMs(head, now) } : null,
      nextFive: this.state.waiting.slice(0, 5),
      rotation: 'FIFO → работа → в конец очереди, по кругу; простаивающая голова уезжает в хвост',
      history: this.state.history.slice(-10).reverse(),
    };
  }
}
