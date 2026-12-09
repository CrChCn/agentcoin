#!/usr/bin/env node
// node-drift.mjs — сверка ревизий модулей нод Agentcoin между собой и с HEAD.
//
// /life каждой ноды отдаёт code.src (общий хеш набора .mjs) и code.modules
// (по файлу). Скрипт берёт первую цель за эталон и показывает, чем остальные
// отличаются: другой node.mjs, пропавший или лишний модуль, изменённый файл.
// Затем каждый модуль ноды сверяется с содержимым HEAD репозитория: одинаковая
// дырка у всех трёх нод (ws.mjs, api-gateway.mjs …) — это тоже отставание.
//
// Цель — http(s)://…/life либо ssh-хост: порт ноды слушает 127.0.0.1, поэтому
// снаружи /life читается curl-ом на самой ноде, через ssh.
//
//   node scripts/node-drift.mjs --ssh-key ~/.ssh/agentcoin-deploy \
//        root@2.31.145.160 root@91.99.191.236 root@64.225.104.125
//   node scripts/node-drift.mjs http://127.0.0.1:9335/life http://127.0.0.1:9336/life
//   node scripts/node-drift.mjs --head ../agentcoin root@… root@…   (другой репозиторий)
//   node scripts/node-drift.mjs --no-head root@… root@…             (только ноды)
//
// Код возврата: 0 — ревизии совпали, 1 — расхождения (в том числе /life без
// code — значит, там ещё старый node.mjs), 2 — цель не ответила или флаги не те.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIFE_ROUTE = 'http://127.0.0.1:9335/life';
const TIMEOUT_MS = 8000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HEAD_REPO = path.resolve(SCRIPT_DIR, '..');

export function sshArgsFor(host, { key } = {}) {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8'];
  if (key) args.push('-i', key);
  args.push(host, `curl -s -m 8 ${LIFE_ROUTE}`);
  return args;
}

export function labelOf(target) {
  if (/^https?:\/\//i.test(target)) {
    try { return new URL(target).host; } catch { return target; }
  }
  return target;
}

export async function lifeOf(target, options = {}) {
  if (/^https?:\/\//i.test(target)) {
    const res = await fetch(target, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  const out = execFileSync(options.ssh || process.env.NODE_DRIFT_SSH || 'ssh', sshArgsFor(target, options), {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: TIMEOUT_MS + 4000,
  });
  const text = String(out).trim();
  if (!text) throw new Error('пустой ответ от curl через ssh');
  return JSON.parse(text);
}

const codeOf = (life) => (life && typeof life === 'object' && life.code
  && typeof life.code.src === 'string' && life.code.modules && typeof life.code.modules === 'object' && !Array.isArray(life.code.modules))
  ? life.code : null;

// Ревизии файлов верхнего уровня .mjs из HEAD, в том же виде, что moduleRevs()
// отдаёт нода: sha256 содержимого, первые 8 символов. Читается git, а не
// рабочая копия: локальные правки не должны выглядеть как «нода отстала».
export function headRevs(repoDir, { git = 'git' } = {}) {
  const listed = execFileSync(git, ['-C', repoDir, 'ls-tree', '--name-only', 'HEAD'], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const names = String(listed).split('\n').map(s => s.trim()).filter(n => n.endsWith('.mjs')).sort();
  if (!names.length) return { src: null, count: 0, modules: {} };
  const buffer = execFileSync(git, ['-C', repoDir, 'cat-file', '--batch'], {
    input: names.map(n => `HEAD:${n}`).join('\n') + '\n', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const modules = {};
  let at = 0;
  for (const name of names) {
    const lineEnd = buffer.indexOf(0x0a, at);
    if (lineEnd < 0) break;
    const header = buffer.subarray(at, lineEnd).toString('utf8');
    const found = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    at = lineEnd + 1;
    if (!found) continue; // «HEAD:x missing» — файла в коммите нет
    const size = Number(found[1]);
    modules[name] = crypto.createHash('sha256').update(buffer.subarray(at, at + size)).digest('hex').slice(0, 8);
    at += size + 1; // перевод строки после содержимого
  }
  const names2 = Object.keys(modules).sort();
  const src = crypto.createHash('sha256').update(names2.map(n => `${n}:${modules[n]}`).join('\n')).digest('hex').slice(0, 12);
  return { src, count: names2.length, modules };
}

// Сверка уже прочитанных /life: { label, life }[]. Эталон — первая нода.
// lines — что показать человеку, problems — из-за чего код возврата 1.
export function compareDrift(nodes) {
  const lines = [];
  const problems = [];
  const missing = nodes.filter(n => !codeOf(n.life));
  for (const n of missing) problems.push(`${n.label}: в /life нет code.src/code.modules — там старый node.mjs, обнови его`);
  if (missing.length) return { ok: false, lines, problems };

  const base = nodes[0];
  const b = codeOf(base.life);
  lines.push(`✓ ${base.label}: src ${b.src}, модулей ${Object.keys(b.modules).length}`);

  for (const n of nodes.slice(1)) {
    const c = codeOf(n.life);
    const diff = [];
    for (const name of Object.keys(b.modules).sort()) {
      if (!(name in c.modules)) diff.push(`нет ${name}`);
      else if (c.modules[name] !== b.modules[name]) diff.push(`${name} ${c.modules[name]} ≠ ${b.modules[name]}`);
    }
    for (const name of Object.keys(c.modules).sort()) {
      if (!(name in b.modules)) diff.push(`лишний ${name} (${c.modules[name]})`);
    }
    if (!diff.length && c.src === b.src) { lines.push(`✓ ${n.label}: src ${c.src}`); continue; }
    problems.push(`${n.label}: src ${c.src}${c.src === b.src ? ' (тот же src)' : ` ≠ ${b.src}`}, расхождений ${diff.length}`);
    for (const line of diff) lines.push(`    ${line}`);
  }
  return { ok: problems.length === 0, lines, problems };
}

// Сверка /life с HEAD репозитория: файл из HEAD пропал или другой — нода
// отстала от репозитория, даже если все ноды одинаково старые. Модуль, которого
// в HEAD нет, только называется в строке: вердикт он не меняет.
export function compareHead(nodes, head, { limit = 8 } = {}) {
  const lines = [];
  const problems = [];
  if (!head || !head.count) return { ok: true, lines, problems, skipped: true };
  const headNames = Object.keys(head.modules).sort();
  for (const n of nodes) {
    const c = codeOf(n.life);
    if (!c) continue; // про отсутствие code уже сказал compareDrift
    const diff = [];
    for (const name of headNames) {
      if (!(name in c.modules)) diff.push(`нет ${name} (в HEAD ${head.modules[name]})`);
      else if (c.modules[name] !== head.modules[name]) diff.push(`${name} ${c.modules[name]} ≠ ${head.modules[name]}`);
    }
    const extra = Object.keys(c.modules).sort().filter(name => !(name in head.modules));
    if (!diff.length) {
      lines.push(`✓ ${n.label}: ${headNames.length} модулей как в HEAD${extra.length ? `, ${extra.length} вне HEAD` : ''}`);
      continue;
    }
    problems.push(`${n.label}: отстал от HEAD (${headNames.length} модулей в HEAD), расхождений ${diff.length}`);
    for (const line of diff.slice(0, limit)) lines.push(`    ${line}`);
    if (diff.length > limit) lines.push(`    … и ещё ${diff.length - limit} модулей отстают от HEAD`);
    if (extra.length) {
      lines.push(`    ${extra.length} модулей на ноде нет в HEAD: ${extra.slice(0, 3).join(', ')}${extra.length > 3 ? ', …' : ''}`);
    }
  }
  return { ok: problems.length === 0, lines, problems };
}

const USAGE = [
  'usage: node scripts/node-drift.mjs [--ssh-key FILE] [--head DIR | --no-head] <target> <target> [...]',
  '  target — http(s)://host/life либо ssh-хост: curl выполняется на самой ноде',
  '  первая цель — эталон; --head DIR сверяет модули с HEAD этого репозитория',
  '  (по умолчанию репозиторий этого скрипта), --no-head сверяет только ноды',
  '  код возврата 1 = ноды разошлись или отстали от HEAD',
].join('\n');

export async function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  const targets = [];
  let key = process.env.NODE_DRIFT_SSH_KEY || '';
  let headRepo = DEFAULT_HEAD_REPO;
  let checkHead = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ssh-key') { key = argv[++i] || ''; continue; }
    if (arg === '--head') { headRepo = argv[++i] || ''; if (!headRepo) { io.error(`✗ --head без каталога\n${USAGE}`); return 2; } continue; }
    if (arg === '--no-head') { checkHead = false; continue; }
    if (arg.startsWith('-')) { io.error(`✗ неизвестный флаг ${arg}\n${USAGE}`); return 2; }
    targets.push(arg);
  }
  if (targets.length < 2) { io.error(USAGE); return 2; }

  const nodes = [];
  const unreachable = [];
  for (const target of targets) {
    try { nodes.push({ target, label: labelOf(target), life: await lifeOf(target, { key }) }); }
    catch (e) { unreachable.push(`${labelOf(target)}: не прочитал /life (${e.message})`); }
  }
  if (unreachable.length) {
    for (const line of unreachable) io.error(`✗ ${line}`);
    return 2;
  }

  const verdict = compareDrift(nodes);
  for (const line of verdict.lines) io.log(line);
  for (const line of verdict.problems) io.error(`✗ ${line}`);

  let head = null;
  let headNote = '';
  if (checkHead) {
    try {
      head = headRevs(path.resolve(headRepo));
      if (!head.count) headNote = `в HEAD нет .mjs (${path.resolve(headRepo)})`;
    } catch (e) {
      headNote = `${path.resolve(headRepo)}: ${String(e.stderr || e.message).split('\n')[0].trim()}`;
    }
  }
  const headVerdict = (checkHead && !headNote) ? compareHead(nodes, head) : { ok: true, lines: [], problems: [] };
  if (checkHead) {
    if (headNote) io.log(`? сверка с HEAD пропущена: ${headNote}`);
    else {
      for (const line of headVerdict.lines) io.log(line);
      for (const line of headVerdict.problems) io.error(`✗ ${line}`);
    }
  }

  let code = 0;
  if (!verdict.ok) {
    code = 1;
    // Если code нет нигде — это не «разные ревизии», а ещё не раскатанный node.mjs.
    if (!verdict.problems.every(line => line.includes('нет code.src'))) {
      io.error('  ноды на разных ревизиях: доложи на отстающую одну и ту же пачку');
    }
  }
  if (!headVerdict.ok) {
    code = 1;
    io.error('  ноды отстают от HEAD репозитория: доложи файлы из git show HEAD:<file> и перезапусти ноду');
  }
  if (!code) io.log(`✓ ревизии совпали: ${nodes.length} нод${checkHead && !headNote ? ' и с HEAD' : ''}`);
  return code;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().then(code => { process.exitCode = code; }, (e) => { console.error(`✗ ${e && e.stack || e}`); process.exitCode = 2; });
}
