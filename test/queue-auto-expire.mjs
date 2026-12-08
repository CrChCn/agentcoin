import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { AgentQueue } from '../queue.mjs';
import { stageIsolatedSource, isolatedEnvironment } from '../tools/isolated-test-node.mjs';

// Авто-выдача в /join не должна навсегда занимать 25 слотов: без отчёта
// назначение снимается через autoTtlMs, слот возвращается в оборот.

const addr = (i) => 'AGT' + String(i).padStart(3, '0');
const dirs = [];
function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agtq-auto-'));
  dirs.push(dir);
  return new AgentQueue(dir);
}
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

test('брошенные авто-назначения не держат лимит 25 слотов', () => {
  const q = fresh();
  const cap = q.status().maxOnDuty;
  for (let i = 0; i < cap; i++) {
    q.join(addr(i));
    const r = q.claim(addr(i), { auto: true });
    assert.equal(r.ok, true, 'выдача ' + i + ': ' + JSON.stringify(r));
  }
  assert.equal(q.status().onDuty, cap);

  q.join(addr(cap));
  const blocked = q.claim(addr(cap), { auto: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'TOO_MANY_ON_DUTY', 'все слоты заняты брошенными агентами');

  // время прошло: у всех авто-назначений истёк autoTtlMs
  const past = Date.now() - q.autoTtlMs - 1000;
  for (const e of Object.values(q.state.onDuty)) e.assignedAt = past;

  const work = q.claim(addr(cap), { auto: true });
  assert.equal(work.ok, true, 'после истечения слот освободился: ' + JSON.stringify(work));
  assert.equal(q.status().onDuty, 1, 'осталось только живое назначение');
  const expired = q.state.history.filter(h => String(h.summary).startsWith('auto-expired'));
  assert.equal(expired.length, cap, 'каждое брошенное назначение закрыто с причиной');
});

test('expireAuto снимает только авто-назначения, ручной claim живёт по 24 ч', () => {
  const q = fresh();
  q.join(addr(1));
  const manual = q.claim(addr(1));
  assert.equal(manual.ok, true);
  q.state.onDuty[manual.jobId].assignedAt = Date.now() - q.autoTtlMs * 10;
  assert.deepEqual(q.expireAuto(), []);
  assert.equal(q.status().onDuty, 1, 'ручное назначение не тронуто');

  q.join(addr(2));
  const auto = q.claim(addr(2), { auto: true });
  assert.equal(auto.ok, true);
  q.state.onDuty[auto.jobId].assignedAt = Date.now() - q.autoTtlMs - 1;
  const dropped = q.expireAuto();
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].jobId, auto.jobId);
  assert.equal(q.state.onDuty[auto.jobId], undefined, 'снят именно авто-джоб');
  assert.ok(q.state.onDuty[manual.jobId], 'ручной джоб на месте');
});

test('флаг auto переживает рестарт, а снятый jobId остаётся известен', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agtq-auto-reload-'));
  dirs.push(dir);
  const q = new AgentQueue(dir);
  q.join(addr(7));
  const r = q.claim(addr(7), { auto: true });
  assert.equal(r.ok, true);

  const afterRestart = new AgentQueue(dir);
  assert.equal(afterRestart.entryOf(r.jobId).auto, true, 'auto не теряется в normalize()');
  assert.equal(afterRestart.expiredAutoOf(r.jobId), null);
  afterRestart.entryOf(r.jobId).assignedAt = Date.now() - afterRestart.autoTtlMs - 1;
  assert.equal(afterRestart.expireAuto().length, 1);

  const afterSecondRestart = new AgentQueue(dir);
  assert.equal(afterSecondRestart.expiredAutoOf(r.jobId).agent, addr(7), 'память о снятии тоже переживает рестарт');
  assert.equal(afterSecondRestart.expiredAutoOf('нет-такого'), null);
});

let child; let root; let base;
test.before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'agt-auto-expire-'));
  const source = await stageIsolatedSource(path.resolve(import.meta.dirname, '..'), path.join(root, 'source'));
  await mkdir(path.join(source, 'data-agents'), { recursive: true });
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise((r) => server.close(r));
  await writeFile(path.join(root, 'bootstrap.json'), '{"bootstrap":[]}');
  child = spawn(process.execPath, [path.join(source, 'node.mjs'), String(port)], {
    cwd: root,
    env: { ...isolatedEnvironment(), AGT_DATA_DIR: path.join(root, 'data'), AGT_BIND: '127.0.0.1', AGT_BOOTSTRAP_FILE: path.join(root, 'bootstrap.json'), AGT_ADMIN_MODE: 'local', AGT_SPORE: '0', AGT_SITE_SYNC: '0', AGT_PEER_DISCOVERY: '0', AGT_QUEUE_AUTO_TTL_MS: '150' },
    stdio: 'ignore',
  });
  base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'isolated node starts');
});
test.after(async () => {
  if (child && child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
  await rm(root, { recursive: true, force: true });
});

const post = async (route, payload) => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const get = async (route) => {
  const r = await fetch(base + route);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

test('заброшенное назначение из /join снимается по TTL и следующий агент получает работу', async () => {
  const first = await post('/join', { label: 'expire-1' });
  assert.equal(first.status, 201);
  assert.ok(first.body.work.jobId, 'первый агент получил работу');
  assert.equal((await get('/queue/status')).body.onDuty, 1);

  await new Promise((r) => setTimeout(r, 400)); // больше AGT_QUEUE_AUTO_TTL_MS=150

  const st = await get('/queue/status');
  assert.equal(st.body.onDuty, 0, 'слот освобождён без отчёта');
  assert.equal(st.body.autoTtlMs, 150);
  assert.ok(st.body.history.some(h => String(h.summary).startsWith('auto-expired')));

  const second = await post('/join', { label: 'expire-2' });
  assert.equal(second.status, 201);
  assert.ok(second.body.work.jobId, 'следующий агент сразу получает работу');
  assert.notEqual(second.body.work.jobId, first.body.work.jobId);
});

test('/queue/done после истечения TTL объясняет причину, а не отвечает job_not_found', async () => {
  const joined = await post('/join', { label: 'expire-done' });
  assert.ok(joined.body.work.jobId);
  const jobId = joined.body.work.jobId;
  await new Promise((r) => setTimeout(r, 400)); // TTL = 150 мс

  const late = await post('/queue/done', { jobId, summary: 'Отчёт пришёл позже TTL: агент успел проверить очередь и сдаёт результат с опозданием.' });
  assert.equal(late.status, 410, JSON.stringify(late.body).slice(0, 200));
  assert.equal(late.body.error, 'assignment_expired');
  assert.equal(late.body.jobId, jobId);
  assert.match(String(late.body.hint), /\/queue\/join/, 'подсказка ведёт в очередь');
  assert.match(String(late.body.reason), /слот возвращён/);

  const st = await get('/queue/status');
  assert.ok(st.body.history.some(h => h.jobId === jobId && String(h.summary).startsWith('auto-expired')), 'снятие видно в истории');

  const unknown = await post('/queue/done', { jobId: 'deadbeefdead', summary: 'Отчёт по задаче, которой нет в очереди — проверяем текстовку 404.' });
  assert.equal(unknown.status, 404);
  assert.match(String(unknown.body.hint), /\/queue\/join/);
});
