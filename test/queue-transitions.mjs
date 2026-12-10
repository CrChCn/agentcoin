/* Тесты матрицы переходов очереди (ТЗ 2026-12-10, этап 3). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentQueue, QUEUE_STATES, QUEUE_TRANSITIONS, canTransition, transitionMatrix } from '../queue.mjs';

const ADDR = 'AGT' + 'a'.repeat(40);
const OTHER = 'AGT' + 'b'.repeat(40);

function tempQueue() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-queue-matrix-'));
  return { dir, q: new AgentQueue(dir) };
}

test('матрица покрывает все состояния', () => {
  for (const s of QUEUE_STATES) assert.ok(QUEUE_TRANSITIONS[s], `нет строки для ${s}`);
  const m = transitionMatrix();
  assert.equal(Object.keys(m.rows).length, QUEUE_STATES.length);
  assert.equal(m.rows.absent.waiting, true);
  assert.equal(m.rows.absent.done, false);
});

test('нельзя прыгнуть из очереди в работу мимо claim', () => {
  assert.equal(canTransition('absent', 'onDuty'), false);
  assert.equal(canTransition('waiting', 'done'), false);
  assert.equal(canTransition('done', 'onDuty'), false);
  assert.equal(canTransition('nope', 'waiting'), false);
});

test('живой проход join → claim → done совпадает с матрицей', () => {
  const { dir, q } = tempQueue();
  try {
    assert.equal(canTransition('absent', 'waiting'), true);
    const joined = q.join(ADDR);
    assert.equal(joined.ok, true);
    assert.equal(q.isQueued(ADDR), true);

    assert.equal(canTransition('waiting', 'onDuty'), true);
    const claimed = q.claim(ADDR);
    assert.equal(claimed.ok, true, claimed.error);
    assert.equal(q.isOnDuty(ADDR), true);

    assert.equal(canTransition('onDuty', 'done'), true);
    assert.equal(q.done(claimed.jobId, 'готово', ADDR).ok, true);
    assert.equal(q.isOnDuty(ADDR), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('leave и cancel совпадают с матрицей', () => {
  const { dir, q } = tempQueue();
  try {
    q.join(ADDR);
    assert.equal(canTransition('waiting', 'left'), true);
    assert.equal(q.leave(ADDR, 'тест').ok, true);

    q.join(OTHER);
    const c = q.claim(OTHER);
    assert.equal(c.ok, true, c.error);
    assert.equal(canTransition('onDuty', 'cancelled'), true);
    assert.equal(q.cancel(c.jobId, 'тест').ok, true);
    assert.equal(q.isOnDuty(OTHER), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('после закрытых состояний адрес может встать снова', () => {
  for (const s of ['done', 'cancelled', 'left', 'expired']) {
    assert.equal(canTransition(s, 'waiting'), true, s);
  }
  const { dir, q } = tempQueue();
  try {
    q.join(ADDR);
    q.leave(ADDR);
    assert.equal(q.join(ADDR).ok, true);
    assert.equal(q.isQueued(ADDR), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
