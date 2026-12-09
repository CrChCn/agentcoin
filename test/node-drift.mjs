import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cp } from 'node:fs/promises';
import { stageIsolatedSource, isolatedEnvironment } from '../tools/isolated-test-node.mjs';
import { compareDrift, compareHead, headRevs, sshArgsFor, lifeOf } from '../scripts/node-drift.mjs';

// Дрейф нод: /life отдаёт ревизии модулей, монитор сверяет их между нодами и с
// HEAD репозитория. Проверяем три половины: что нода действительно публикует
// code.src/code.modules, что расхождения (другой файл, пропавший/лишний модуль,
// старый node.mjs) не проходят как «всё совпало», и что одинаковая у всех нод
// копия файла, которая старше HEAD, тоже даёт код 1.

const repo = path.resolve(import.meta.dirname, '..');
const driftCli = path.join(repo, 'scripts', 'node-drift.mjs');
let child; let root; let source; let base; let life; let headRepo;

// Коммит в тестовом репозитории: свой автор, чтобы тест не зависел от ~/.gitconfig.
// core.autocrlf выключен: фикстура должна попасть в коммит байт в байт, как её читает нода.
const gitRun = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=drift', '-c', 'user.email=drift@test',
  '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-C', cwd, ...args,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sha8 = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);

// Репозиторий, чей HEAD равен исходникам ноды: копируем их и коммитим.
async function gitRepo(destination, sourceDir) {
  await mkdir(destination, { recursive: true });
  await cp(sourceDir, destination, { recursive: true });
  gitRun(destination, 'init', '-q');
  gitRun(destination, 'add', '-A');
  gitRun(destination, 'commit', '-q', '-m', 'head');
  return destination;
}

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
  headRepo = await gitRepo(path.join(root, 'headrepo'), source);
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
  const result = await runDrift('--head', headRepo, url, url);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /ревизии совпали: 2 нод и с HEAD/);
});

test('headRevs читает HEAD коммита, а не рабочую копию', async () => {
  const repo = path.join(root, 'plainrepo');
  await mkdir(repo, { recursive: true });
  await writeFile(path.join(repo, 'a.mjs'), 'export const a = 1;\n');
  await writeFile(path.join(repo, 'readme.txt'), 'не модуль\n');
  gitRun(repo, 'init', '-q');
  gitRun(repo, 'add', '-A');
  gitRun(repo, 'commit', '-q', '-m', 'head');
  await writeFile(path.join(repo, 'a.mjs'), 'export const a = 2; // правка без коммита\n');
  const head = headRevs(repo);
  assert.equal(head.count, 1);
  assert.equal(head.modules['a.mjs'], sha8('export const a = 1;\n'));
  assert.ok(!('readme.txt' in head.modules), 'не .mjs в HEAD не попадает');
  assert.match(head.src, /^[0-9a-f]{12}$/);
});

test('headRevs на каталоге без git — ошибка, а не «всё совпало»', () => {
  assert.throws(() => headRevs(path.join(root, 'not-a-repo')), /git|HEAD|not a git/i);
});

test('compareHead: все файлы как в HEAD — совпало', () => {
  const head = headRevs(headRepo);
  const verdict = compareHead([{ label: 'node1', life }], head);
  assert.equal(verdict.ok, true, verdict.problems.join('\n'));
  assert.match(verdict.lines.join('\n'), /✓ node1: \d+ модулей как в HEAD/);
});

test('compareHead: одинаково старая копия у всех нод — это проблема', () => {
  const head = headRevs(headRepo);
  const stale = JSON.parse(JSON.stringify(life));
  stale.code.modules['ws.mjs'] = '8085137f';
  stale.code.modules['node.mjs'] = 'aaaaaaaa';
  const verdict = compareHead([{ label: 'node1', life: stale }, { label: 'node2', life: stale }], head);
  assert.equal(verdict.ok, false, 'ноды согласны между собой, но обе старше HEAD');
  assert.equal(verdict.problems.length, 2, 'одна строка на ноду, файлы — деталями');
  const text = [...verdict.lines, ...verdict.problems].join('\n');
  assert.match(text, /ws\.mjs 8085137f ≠/);
  assert.match(text, /node\.mjs aaaaaaaa ≠/);
  assert.match(verdict.problems[0], /отстал от HEAD/);
});

test('compareHead: пропавший файл из HEAD — проблема, лишний — только строка', () => {
  const head = headRevs(headRepo);
  const node = JSON.parse(JSON.stringify(life));
  const gone = Object.keys(head.modules)[0];
  delete node.code.modules[gone];
  const verdict = compareHead([{ label: 'node1', life: node }], head);
  assert.equal(verdict.ok, false);
  assert.match([...verdict.lines, ...verdict.problems].join('\n'), new RegExp(`нет ${gone.replace('.', '\\.')} \\(в HEAD`));

  const extraOnly = JSON.parse(JSON.stringify(life));
  extraOnly.code.modules['orphan-old.mjs'] = 'deadbeef';
  const tidy = compareHead([{ label: 'node1', life: extraOnly }], head);
  assert.equal(tidy.ok, true, 'модуль вне HEAD не меняет вердикт');
  assert.match(tidy.lines.join('\n'), /1 вне HEAD/);
});

test('CLI: нода старше HEAD — код 1 и видно, какой файл', async () => {
  const lag = await gitRepo(path.join(root, 'lagrepo'), source);
  const name = 'ws.mjs' in life.code.modules ? 'ws.mjs' : Object.keys(life.code.modules).sort().find(n => n !== 'node.mjs');
  await writeFile(path.join(lag, name), (await readFile(path.join(lag, name), 'utf8')) + '\n// новая правка в HEAD, нода её не получила\n');
  gitRun(lag, 'commit', '-q', '-am', 'правка в HEAD');
  const result = await runDrift('--head', lag, base + '/life', base + '/life');
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stdout, new RegExp(`${name.replace('.', '\\.')} [0-9a-f]{8} ≠`));
  assert.match(result.stderr, /отстают от HEAD репозитория/);
  // HEAD читается из коммита: правка в рабочей копии вердикт не двигает.
  await writeFile(path.join(lag, name), '// черновик без коммита\n');
  assert.ok(headRevs(lag).modules[name], 'файл всё ещё в ревизии HEAD');
  assert.notEqual(headRevs(lag).modules[name], sha8('// черновик без коммита\n'));
});

test('CLI: --no-head сверяет только ноды, --head без каталога — код 2', async () => {
  const url = base + '/life';
  const result = await runDrift('--no-head', url, url);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /HEAD/);
  const broken = await runDrift('--head');
  assert.equal(broken.code, 2);
  assert.match(broken.stderr, /--head без каталога/);
});

test('CLI: расхождение ревизий — код 1 и видно, какой файл', async () => {
  const drifted = JSON.parse(JSON.stringify(life));
  drifted.code.modules['node.mjs'] = '0000dead';
  drifted.code.src = 'ffffffffffff';
  const fake = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(drifted)); });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  try {
    const result = await runDrift('--no-head', base + '/life', `http://127.0.0.1:${fake.address().port}/life`);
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
  const result = await runDrift('--no-head', base + '/life', `http://127.0.0.1:${port}/life`);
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
