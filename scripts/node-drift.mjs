#!/usr/bin/env node
// node-drift.mjs — сверка ревизий модулей между нодами Agentcoin.
//
// /life каждой ноды отдаёт code.src (общий хеш набора .mjs) и code.modules
// (по файлу). Скрипт берёт первую цель за эталон и показывает, чем остальные
// отличаются: другой node.mjs, пропавший или лишний модуль, изменённый файл.
// Так дрейф виден до того, как он превратится в «на node2 другой ws.mjs».
//
// Цель — http(s)://…/life либо ssh-хост: порт ноды слушает 127.0.0.1, поэтому
// снаружи /life читается curl-ом на самой ноде, через ssh.
//
//   node scripts/node-drift.mjs --ssh-key ~/.ssh/agentcoin-deploy \
//        root@2.31.145.160 root@91.99.191.236 root@64.225.104.125
//   node scripts/node-drift.mjs http://127.0.0.1:9335/life http://127.0.0.1:9336/life
//
// Код возврата: 0 — ревизии совпали, 1 — расхождения (в том числе /life без
// code — значит, там ещё старый node.mjs), 2 — цель не ответила или флаги не те.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIFE_ROUTE = 'http://127.0.0.1:9335/life';
const TIMEOUT_MS = 8000;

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

const USAGE = [
  'usage: node scripts/node-drift.mjs [--ssh-key FILE] <target> <target> [...]',
  '  target — http(s)://host/life либо ssh-хост: curl выполняется на самой ноде',
  '  первая цель — эталон; код возврата 1 = ноды разошлись',
].join('\n');

export async function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  const targets = [];
  let key = process.env.NODE_DRIFT_SSH_KEY || '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ssh-key') { key = argv[++i] || ''; continue; }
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
  if (!verdict.ok) {
    // Если code нет нигде — это не «разные ревизии», а ещё не раскатанный node.mjs.
    if (!verdict.problems.every(line => line.includes('нет code.src'))) {
      io.error('  ноды на разных ревизиях: доложи на отстающую одну и ту же пачку');
    }
    return 1;
  }
  io.log(`✓ ревизии совпали: ${nodes.length} нод`);
  return 0;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().then(code => { process.exitCode = code; }, (e) => { console.error(`✗ ${e && e.stack || e}`); process.exitCode = 2; });
}
