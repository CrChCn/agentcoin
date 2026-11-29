#!/usr/bin/env node
/* Тесты очереди AgentCoin (ТЗ FIFO, п. 9: пункты 1–15 — unit на AgentQueue).
   Запуск: node test/queue-v2.mjs
   Пункты 16–17 (операторские роуты закрыты) проверяются на live-ноде:
     curl -s -o /dev/null -w '%{http_code}' https://agentcoin.work/queue/reconcile            # 403
     curl -s -o /dev/null -w '%{http_code}' -H 'x-admin-token: wrong' https://agentcoin.work/queue/reconcile # 403
     ssh ... curl -s 'http://127.0.0.1:9335/queue/reconcile?dryRun=1'                          # 200
*/
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentQueue } from '../queue.mjs';

const A = 'AGTaaa111', B = 'AGTbbb222', C = 'AGTccc333';
let pass = 0;
const dirs = [];
function fresh(raw = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agtq-'));
  dirs.push(dir);
  if (raw !== null) fs.writeFileSync(path.join(dir, 'queue.json'), JSON.stringify(raw, null, 2));
  return { dir, q: new AgentQueue(dir) };
}
function t(name, fn) { fn(); pass++; console.log('ok ' + pass + ' - ' + name); }

// 1
t('пустая очередь → QUEUE_EMPTY', () => {
  const { q } = fresh();
  const r = q.claim(A);
  assert.equal(r.ok, false); assert.equal(r.error, 'QUEUE_EMPTY');
});

// 2
t('не голова FIFO → NOT_YOUR_TURN', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  const r = q.claim(B);
  assert.equal(r.ok, false); assert.equal(r.error, 'NOT_YOUR_TURN'); assert.equal(r.position, 2);
});

// 3
t('claim головы создаёт назначение с timestamp', () => {
  const { q } = fresh();
  q.join(A);
  const r = q.claim(A);
  assert.equal(r.ok, true);
  const e = q.entryOf(r.jobId);
  assert.equal(e.agent, A);
  assert.ok(Number.isFinite(e.assignedAt));
  assert.ok(Number.isFinite(e.lastActivityAt));
  assert.equal(q.state.onDuty[r.jobId].taskIndex, null);
});

// 4
t('повторный claim своего назначения → тот же jobId', () => {
  const { q } = fresh();
  q.join(A);
  const first = q.claim(A);
  const again = q.claim(A);
  assert.equal(again.ok, true); assert.equal(again.repeat, true); assert.equal(again.jobId, first.jobId);
});

// 5
t('done закрывает job и позволяет вернуть агента в конец', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  const r = q.claim(A);
  q.done(r.jobId, 's'.repeat(50), A);
  assert.equal(q.entryOf(r.jobId), null);
  assert.equal(q.state.history.at(-1).jobId, r.jobId);
  q.requeue(A);
  assert.deepEqual(q.state.waiting, [B, A]);
});

// 6
t('cancel освобождает слот и пишет history', () => {
  const { q } = fresh();
  q.join(A);
  const r = q.claim(A);
  const c = q.cancel(r.jobId, 'test reason');
  assert.equal(c.ok, true);
  assert.equal(q.state.onDuty[r.jobId], undefined);
  const last = q.state.history.at(-1);
  assert.equal(last.jobId, r.jobId);
  assert.match(last.summary, /^cancelled: test reason/);
  assert.equal(q.cancel(r.jobId).ok, false);
});

// 7
t('старый формат onDuty {jobId: "AGT..."} грузится', () => {
  const { q } = fresh({ waiting: [B], onDuty: { job_old: A }, history: [] });
  const e = q.entryOf('job_old');
  assert.equal(e.agent, A);
  assert.equal(e.assignedAt, null);
  assert.equal(e.legacy, true);
  assert.equal(q.isOnDuty(A), true);
  // адрес из onDuty не остаётся в waiting
  assert.deepEqual(q.state.waiting, [B]);
});

// 8
t('старое назначение без возраста → needs_review', () => {
  const { q } = fresh({ waiting: [], onDuty: { job_old: A }, history: [] });
  const r = q.reconcile({ apply: false });
  assert.deepEqual(r.candidates, []);
  assert.equal(r.needsReview.length, 1);
  assert.equal(r.needsReview[0].jobId, 'job_old');
});

// 9
t('свежий job не stale', () => {
  const { q } = fresh();
  q.join(A);
  const r = q.claim(A);
  const rec = q.reconcile({ ttlMs: 24 * 3600_000, apply: false });
  assert.deepEqual(rec.candidates, []);
  assert.equal(rec.onDutyAfter, 1);
  assert.equal(q.entryOf(r.jobId).agent, A);
});

// 10
t('старый job — кандидат только в dry-run', () => {
  const { q } = fresh();
  q.join(A);
  const r = q.claim(A);
  const old = Date.now() - 30 * 24 * 3600_000;
  q.state.onDuty[r.jobId].assignedAt = old;
  q.state.onDuty[r.jobId].lastActivityAt = old;
  const dry = q.reconcile({ ttlMs: 24 * 3600_000, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.candidates.length, 1);
  assert.equal(dry.cancelled.length, 0);
  assert.ok(q.entryOf(r.jobId));
});

// 11
t('dry-run не меняет queue.json', () => {
  const { dir, q } = fresh();
  q.join(A);
  const r = q.claim(A);
  const old = Date.now() - 48 * 3600_000;
  q.state.onDuty[r.jobId].assignedAt = old;
  q.state.onDuty[r.jobId].lastActivityAt = old;
  q.save();
  const before = fs.readFileSync(path.join(dir, 'queue.json'), 'utf8');
  q.reconcile({ ttlMs: 3600_000, dryRun: true });
  assert.equal(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'), before);
});

// 12
t('apply меняет состояние и пишет history', () => {
  const { dir, q } = fresh();
  q.join(A);
  const r = q.claim(A);
  const old = Date.now() - 48 * 3600_000;
  q.state.onDuty[r.jobId].assignedAt = old;
  q.state.onDuty[r.jobId].lastActivityAt = old;
  q.save();
  const res = q.reconcile({ ttlMs: 3600_000, apply: true, reason: 'operator-reviewed stale assignments' });
  assert.equal(res.dryRun, false);
  assert.equal(res.cancelled.length, 1);
  assert.equal(res.onDutyAfter, 0);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'));
  assert.deepEqual(onDisk.onDuty, {});
  assert.match(onDisk.history.at(-1).summary, /^cancelled: operator-reviewed stale assignments/);
  assert.equal(q.state.waiting.length, 0, 'stale-агент не вставляется в голову');
});

// 13
t('битый tmp не уничтожает рабочий queue.json', () => {
  const { dir, q } = fresh();
  q.join(A);
  const before = fs.readFileSync(path.join(dir, 'queue.json'), 'utf8');
  // превращаем tmp в каталог → запись невозможна
  fs.mkdirSync(path.join(dir, 'queue.json.tmp'));
  const ok = q.save();
  assert.equal(ok, false);
  assert.equal(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'), before);
});

// 14
t('перезапуск сохраняет waiting/onDuty/history', () => {
  const { dir, q } = fresh();
  q.join(A); q.join(B);
  const r = q.claim(A);
  q.setTaskIndex(r.jobId, 4);
  const q2 = new AgentQueue(dir);
  assert.deepEqual(q2.state.waiting, [B]);
  assert.equal(q2.agentOf(r.jobId), A);
  assert.equal(q2.entryOf(r.jobId).taskIndex, 4);
  assert.equal(q2.state.schemaVersion, 2);
});

// 15
t('дубли адресов в waiting/onDuty не создаются', () => {
  const { q } = fresh({ waiting: [A, A, B], onDuty: {}, history: [] });
  assert.deepEqual(q.state.waiting, [A, B]);
  q.join(A); q.join(A);
  assert.deepEqual(q.state.waiting, [A, B]);
  const r = q.claim(A);
  q.join(A); // уже в работе
  assert.equal(q.state.waiting.includes(A), false);
  assert.equal(q.state.onDuty[r.jobId].agent, A);
  assert.equal(q.requeue(A).ok, false, 'requeue работающего агента запрещён');
});

// бонус: heartbeat владельца продлевает, чужой — 403-эквивалент
t('heartbeat: только владелец назначения', () => {
  const { q } = fresh();
  q.join(A);
  const r = q.claim(A);
  const t0 = q.entryOf(r.jobId).lastActivityAt;
  const bad = q.heartbeat(r.jobId, B, t0 + 1000);
  assert.equal(bad.ok, false); assert.equal(bad.error, 'forbidden');
  const good = q.heartbeat(r.jobId, A, t0 + 1000);
  assert.equal(good.ok, true);
  assert.equal(q.entryOf(r.jobId).lastActivityAt, t0 + 1000);
});

// ---- ротация простаивающих голов (главная причина стоящей очереди) ----
t('живая голова НЕ ротируется', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  const r = q.claim(B);
  assert.equal(r.ok, false); assert.equal(r.error, 'NOT_YOUR_TURN');
  assert.equal(q.state.waiting[0], A);
  assert.equal(r.rotated, undefined);
});

t('простаивающая голова уезжает в хвост и следующий получает работу', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  q.state.headSince[A] = Date.now() - 2 * 3600_000; // голова молчит 2 часа
  const r = q.claim(B);
  assert.equal(r.ok, true);
  assert.equal(r.agent, B);
  assert.deepEqual(r.rotated, [A]);
  assert.deepEqual(q.state.waiting, [A]);
  assert.ok(q.state.waitSince[A] > 0, 'новая метка поставлена');
  assert.ok(q.state.headSince[A] > 0 && Date.now() - q.state.headSince[A] < 5000, 'ротированная голова вернулась с новым отсчётом');
  assert.match(q.state.history.at(-1).summary, /^rotated: head idle/);
});

t('голова без метки времени (схема v1) тоже ротируется', () => {
  const { q } = fresh({ waiting: [A, B], onDuty: {}, history: [] });
  assert.equal(q.state.waitSince[A], null);
  assert.equal(q.state.headSince[A], null, 'возраст головы неизвестен — тоже повод для ротации');
  const r = q.claim(B);
  assert.equal(r.ok, true);
  assert.deepEqual(r.rotated, [A]);
});

t('join ставит waitSince, claim его снимает', () => {
  const { q } = fresh();
  q.join(A);
  assert.ok(Number.isFinite(q.state.waitSince[A]));
  q.claim(A);
  assert.equal(q.state.waitSince[A], undefined);
});

t('reconcile.waitingStale: dry-run не трогает, expireWaiting удаляет с history', () => {
  const { dir, q } = fresh();
  q.join(A); q.join(B, '');
  q.state.waitSince[A] = Date.now() - 10 * 24 * 3600_000;
  q.save();
  const before = fs.readFileSync(path.join(dir, 'queue.json'), 'utf8');
  const dry = q.reconcile({ dryRun: true, waitingTtlMs: 7 * 24 * 3600_000 });
  assert.equal(dry.waitingStale.length, 1);
  assert.equal(dry.waitingStale[0].agent, A);
  assert.equal(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'), before);
  const applied = q.reconcile({ apply: true, expireWaiting: true, waitingTtlMs: 7 * 24 * 3600_000, reason: 'test waiting ttl' });
  assert.equal(applied.waitingAfter, 1);
  assert.deepEqual(q.state.waiting, [B]);
  assert.match(q.state.history.at(-1).summary, /^expired: test waiting ttl/);
});

// ---- простой головы считается с момента, когда она стала головой ----
t('живой агент, долго стоявший в очереди, не ротируется, когда доходит до головы', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  q.join('AGTccc444');
  const r1 = q.claim(B); // B не голова → ротации нет
  assert.equal(r1.ok, false);
  q.claim(A); // A походила и ушла в работу → голова B
  assert.equal(q.state.waiting[0], B);
  q.state.waitSince[B] = Date.now() - 3 * 3600_000; // B в очереди уже 3 часа
  const r2 = q.claim('AGTccc444');
  assert.equal(r2.ok, false);
  assert.equal(r2.error, 'NOT_YOUR_TURN');
  assert.equal(r2.rotated, undefined, 'B только что стала головой — её не трогаем');
  assert.equal(q.state.waiting[0], B);
});

t('голова сидит без claim дольше idleMs → ротируется', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  q.state.headSince[A] = Date.now() - 31 * 60_000;
  const r = q.claim(B);
  assert.equal(r.ok, true);
  assert.equal(r.agent, B);
  assert.deepEqual(r.rotated, [A]);
  assert.match(q.state.history.at(-1).summary, /rotated: head idle \(31m idle\)/);
});

t('смена головы ставит новый отсчёт (leave и claim)', () => {
  const { q } = fresh();
  q.join(A); q.join(B); q.join('AGTccc555');
  const old = Date.now() - 5 * 3600_000;
  q.state.headSince[A] = old;
  q.leave(A, 'test');
  assert.equal(q.state.waiting[0], B);
  assert.ok(Date.now() - q.state.headSince[B] < 5000, 'B получила свежий отсчёт');
  assert.equal(q.state.headSince[A], undefined);
  const r = q.claim(B);
  assert.equal(r.ok, true);
  assert.ok(Date.now() - q.state.headSince['AGTccc555'] < 5000, 'новая голова после claim — свежая');
});

t('headSince переживает перезапуск и не сбрасывается join-ом стоящих сзади', () => {
  const { dir, q } = fresh();
  q.join(A); q.join(B);
  q.state.headSince[A] = Date.now() - 20 * 60_000;
  q.save();
  const q2 = new AgentQueue(dir);
  const before = q2.headIdleMs(A);
  assert.ok(before >= 19 * 60_000, 'возраст головы сохранён');
  q2.join('AGTccc666');
  assert.ok(q2.headIdleMs(A) >= before, 'join новичка не омолаживает голову');
  assert.equal(q2.state.headSince[A] <= Date.now() - 19 * 60_000, true);
});

// ---- призраки в waiting уходят сами, без оператора ----
t('claim чистит призраков: неактивный > waitingTtlMs вылетает с history', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  q.state.lastSeen[A] = Date.now() - 8 * 24 * 3600_000;
  const r = q.claim(B);
  assert.equal(r.ok, true);
  assert.deepEqual(r.expired, [A]);
  assert.deepEqual(q.state.waiting, [], 'B ушла в работу, A вычищена');
  assert.match(q.state.history.at(-1).summary, /^expired: no activity in waiting \(192h\)/);
  assert.equal(q.state.lastSeen[A], undefined);
});

t('join чистит призраков: новичок получает позицию 1, а не 12-ю', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  const old = Date.now() - 12 * 24 * 3600_000;
  q.state.lastSeen[A] = old; q.state.lastSeen[B] = old;
  const r = q.join('AGTccc777');
  assert.equal(r.position, 1);
  assert.deepEqual(q.state.waiting, ['AGTccc777']);
  assert.equal(q.state.waitingLive, undefined);
  assert.equal(q.status().waitingLive, 1);
});

t('живой агент не выпадает: попытка claim обновляет lastSeen', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  const old = Date.now() - 6.9 * 24 * 3600_000;
  q.state.lastSeen[A] = old; q.state.lastSeen[B] = old;
  const r = q.claim(B);
  assert.equal(r.ok, false); assert.equal(r.error, 'NOT_YOUR_TURN');
  assert.ok(Date.now() - q.state.lastSeen[B] < 5000, 'B проявилась — её не выкинут');
  assert.equal(q.state.waiting.length, 2, 'A ещë в пределах TTL, никто не вылетел');
});

t('lastSeen переживает перезапуск, status.waitingLive честный', () => {
  const { dir, q } = fresh();
  q.join(A); q.join(B);
  q.state.lastSeen[A] = Date.now() - 20 * 24 * 3600_000;
  q.save();
  const q2 = new AgentQueue(dir);
  assert.ok(q2.state.lastSeen[A] > 0);
  assert.equal(q2.status().waitingLive, 1);
  const r = q2.claim(B);
  assert.equal(r.ok, true);
  assert.deepEqual(r.expired, [A]);
  assert.equal(q2.status().waiting, 0);
});

t('ротация не омолаживает waitSince — иначе призрак не вычистится', () => {
  const { q } = fresh();
  q.join(A); q.join(B);
  const joined = Date.now() - 3 * 24 * 3600_000; // в пределах TTL, но голова спит > 30 мин
  q.state.waitSince[A] = joined; q.state.lastSeen[A] = joined;
  q.state.headSince[A] = Date.now() - 2 * 3600_000;
  const r = q.claim(B);
  assert.equal(r.ok, true);
  assert.deepEqual(r.rotated, [A]);
  assert.equal(q.state.waitSince[A], joined, 'время входа не переписано ротацией');
  assert.ok(q.state.lastSeen[A] === joined, 'живость не подделана ротацией');
});

for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
console.log(`\n${pass} тестов прошли`);
