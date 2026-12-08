import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stageIsolatedSource, isolatedEnvironment } from '../tools/isolated-test-node.mjs';
import { compareDrift, sshArgsFor, lifeOf } from '../scripts/node-drift.mjs';

// Дрейф нод: /life отдаёт ревизии модулей, монитор сверяет их между нодами.
// Проверяем обе половины: что нода действительно публикует code.src/code.modules,
// и что расхождения (другой файл, пропавший/лишний модуль, старый node.mjs)
// не проходят как «всё совпало».

const repo = path.resolve(import.meta.dirname, '..');
const driftCli = path.join(repo, 'scripts', 'node-drift.mjs');
let child; let root; let source; let base; let life;

test.before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'agt-drift-'));
  source = await stageIsolatedSource(repo, path.join(root, 'source'));
  await mkdir(path.join(source, 'data-agents'), { recursive: true });
  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
  await writeFile(path.join(root, 'bootstrap.json'), '{"bootstrap":[]}');
  child = spawn(process.execPath, [path.join(source, 'node.mjs'), String(port)], {
    cwd: root,
    env: { ...isolatedEnvironment(), AGT_DATA_DIR: path.join(root, 'data'), AGT_BIND: '127.0.0.1', AGT_BOOTSTRAP_FILE: path.join(root, 'bootstrap.json'), AGT_ADMIN_MODE: 'local', AGT_SPORE: '0', AGT_SITE_SYNC: '0', AGT_PEER_DISCOVERY: '0' },
    stdio: 'ignore',
  });
  base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'isolated node starts');
  const res = await fetch(base + '/life');
  assert.equal(res.status, 200);
  life = await res.json();
});

test.after(async () => {
  if (child && child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
  if (root) await rm(root, { recursive: true, force: true });
});

const runDrift = (...args) => new Promise((resolve) => {
  const proc = spawn(process.execPath, [driftCli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  proc.stdout.on('data', b => { stdout += b; });
  proc.stderr.on('data', b => { stderr += b; });
  proc.on('exit', code => resolve({ code, stdout, stderr }));
});

test('/life отдаёт code.src и ревизию каждого .mjs рядом с node.mjs', async () => {
  assert.ok(life.code, 'в /life есть code');
  assert.match(life.code.src, /^[0-9a-f]{12}$/);
  const names = (await readdir(source)).filter(n => n.endsWith('.mjs'));
  assert.equal(life.code.count, names.length);
  assert.deepEqual(Object.keys(life.code.modules).sort(), names.sort());
  assert.equal(life.code.modules['node.mjs'], crypto.createHash('sha256').update(await readFile(path.join(source, 'node.mjs'))).digest('hex').slice(0, 8));
  assert.ok(!('bip39-english.txt' in life.code.modules), 'не .mjs в ревизии не попадает');
});

test('две ноды с одной пачкой: дрейфа нет', () => {
  const verdict = compareDrift([{ label: 'node1', life }, { label: 'node2', life: JSON.parse(JSON.stringify(life)) }]);
  assert.equal(verdict.ok, true);
  assert.match(verdict.lines.join('\n'), /✓ node2: src/);
});

test('другой node.mjs, пропавший и лишний модуль — это дрейф', () => {
  const other = JSON.parse(JSON.stringify(life));
  delete other.code.modules['ws.mjs'];
  other.code.modules['extra.mjs'] = 'aaaaaaaa';
  other.code.modules['node.mjs'] = 'bbbbbbbb';
  other.code.src = '0123456789ab';
  const verdict = compareDrift([{ label: 'node1', life }, { label: 'node2', life: other }]);
  assert.equal(verdict.ok, false);
  const text = [...verdict.lines, ...verdict.problems].join('\n');
  assert.match(text, /нет ws\.mjs/);
  assert.match(text, /лишний extra\.mjs \(aaaaaaaa\)/);
  assert.match(text, /node\.mjs bbbbbbbb ≠/);
  assert.match(text, /node2: src 0123456789ab ≠/);
  assert.equal(verdict.problems.length, 1, 'одна строка на ноду, файлы — деталями');
});

test('/life без code (старый node.mjs) не считается совпадением', () => {
  const verdict = compareDrift([{ label: 'old', life: { alive: true } }, { label: 'new', life }]);
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems[0], /old: в \/life нет code\.src/);
});

test('ssh-цель читает /life через curl на самой ноде, а не снаружи', () => {
  assert.deepEqual(sshArgsFor('root@10.0.0.1', { key: '/k/id' }), [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-i', '/k/id',
    'root@10.0.0.1', 'curl -s -m 8 http://127.0.0.1:9335/life',
  ]);
  assert.deepEqual(sshArgsFor('root@10.0.0.1'), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'root@10.0.0.1', 'curl -s -m 8 http://127.0.0.1:9335/life']);
});

test('CLI: две одинаковые цели — код 0', async () => {
  const url = base + '/life';
  const result = await runDrift(url, url);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /ревизии совпали: 2 нод/);
});

test('CLI: расхождение ревизий — код 1 и видно, какой файл', async () => {
  const drifted = JSON.parse(JSON.stringify(life));
  drifted.code.modules['node.mjs'] = '0000dead';
  drifted.code.src = 'ffffffffffff';
  const fake = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(drifted)); });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  try {
    const result = await runDrift(base + '/life', `http://127.0.0.1:${fake.address().port}/life`);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /node\.mjs 0000dead ≠/);
    assert.match(result.stderr, /ноды на разных ревизиях/);
  } finally {
    await new Promise((resolve) => fake.close(resolve));
  }
});

test('CLI: недоступная цель — код 2, а не «совпало»', async () => {
  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
  const result = await runDrift(base + '/life', `http://127.0.0.1:${port}/life`);
  assert.equal(result.code, 2, result.stdout);
  assert.match(result.stderr, /не прочитал \/life/);
});

test('CLI без целей подсказывает запуск', async () => {
  const result = await runDrift();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /usage: node scripts\/node-drift\.mjs/);
});

test('lifeOf по http читает то же, что отдаёт нода', async () => {
  const parsed = await lifeOf(base + '/life');
  assert.equal(parsed.code.src, life.code.src);
});
