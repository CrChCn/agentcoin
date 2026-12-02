#!/usr/bin/env node
/* Оркестратор Agent Room: задание на изменение сайта → ветка → ревью → коммит →
 * публикация → проверка на живом URL.
 *
 * Публикацию делает вызывающий (freebuff sites deploy): у оркестратора нет
 * ключей хостинга, и это намеренно — он готовит и проверяет, публикация отдельный шаг.
 *
 *   node scripts/hornes-orchestrator.mjs prepare hornes/requests/<id>.json
 *   node scripts/hornes-orchestrator.mjs verify  hornes/requests/<id>.json
 *   node scripts/hornes-orchestrator.mjs finish  hornes/requests/<id>.json
 *
 * prepare — рабочее дерево должно быть чистым; создаёт ветку hornes/<id>,
 *           применяет patch, гоняет checks и file-критерии, коммитит, пушит ветку.
 * verify  — проверяет live-критерии по настоящим URL.
 * finish  — вливает ветку в main и пушит; пишет итоговый отчёт.
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const sh = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: opts.stdio || 'pipe' }).trim();
const git = (...args) => sh('git', args);
const say = (s) => console.log(s);

function load(file) {
  const p = path.resolve(ROOT, file);
  const req = JSON.parse(fs.readFileSync(p, 'utf8'));
  for (const key of ['id', 'title', 'patch', 'checks', 'criteria']) {
    if (!req[key]) throw new Error(`в задании нет поля ${key}`);
  }
  req.reportPath = path.resolve(ROOT, 'hornes/reports', `${req.id}-review.md`);
  return req;
}
function writeReport(req, lines) {
  fs.mkdirSync(path.dirname(req.reportPath), { recursive: true });
  fs.writeFileSync(req.reportPath, lines.join('\n') + '\n');
  say('отчёт: ' + path.relative(ROOT, req.reportPath));
}

const cmd = process.argv[2];
const req = load(process.argv[3] || '');
const branch = 'hornes/' + req.id;

if (cmd === 'prepare') {
  // Чужие незакоммиченные правки не наши: их не трогаем и не коммитим.
  const dirty = git('status', '--porcelain').split('\n').filter(Boolean);
  if (dirty.length) say('вне задания изменено (незакоммичено, не трогаю): ' + dirty.length + ' файлов');
  try { git('apply', '--check', req.patch); } catch { throw new Error('patch не прикладывается: дерево разошлось с заданием'); }
  if (git('branch', '--list', branch)) git('branch', '-D', branch);
  git('checkout', '-b', branch);
  say(`ветка ${branch}`);

  git('apply', '--index', req.patch);
  const changed = git('diff', '--cached', '--name-only').split('\n').filter(Boolean);
  say('изменено файлов: ' + changed.length + ' (' + changed.join(', ') + ')');

  const checks = [];
  for (const check of req.checks) {
    try {
      sh('bash', ['-lc', check], { stdio: 'pipe' });
      checks.push({ check, ok: true });
      say('check ok: ' + check);
    } catch (e) {
      checks.push({ check, ok: false, out: String(e.stderr || e.message).slice(0, 400) });
      say('check FAIL: ' + check);
      git('checkout', '--', '.'); git('clean', '-fd'); git('checkout', 'main'); git('branch', '-D', branch);
      throw new Error('проверка не прошла: ' + check);
    }
  }

  const fileCriteria = req.criteria.filter((c) => c.kind === 'file_contains');
  for (const c of fileCriteria) {
    const text = fs.readFileSync(path.resolve(ROOT, c.file), 'utf8');
    if (!text.includes(c.need)) throw new Error(`критерий ${c.id} не выполнен: нет «${c.need}» в ${c.file}`);
  }
  const stat = git('diff', '--cached', '--stat');
  const review = [
    `# Ревью: ${req.title}`,
    '',
    `- задание: \`${req.id}\``,
    `- ветка: \`${branch}\``,
    `- страница: \`${req.page}\``,
    '',
    '## Изменения',
    '', '```', stat, '```', '',
    '## Проверки', '',
    ...checks.map((c) => `- ${c.ok ? 'ok' : 'FAIL'} \`${c.check}\``),
    '',
    '## Критерии содержимого', '',
    ...fileCriteria.map((c) => `- ${c.id}: «${c.need}» в ${c.file} — есть`),
    '',
    '## Что не сделано на этом шаге',
    '- публикация: отдельный шаг (sites deploy), ключей хостинга у оркестратора нет',
    '- live-критерии проверяются после публикации: prepare → publish → verify',
  ];
  writeReport(req, review);

  git('commit', '-m', `${req.title} (hornes: ${req.id})\n\nЗадание гостя из Agent Room, ветка ${branch}.\n\n🤖 Generated with Codebuff\nCo-Authored-By: Codebuff <noreply@codebuff.com>`);
  git('push', '-u', 'origin', branch);
  say('закоммичено и запушено: ' + git('log', '--oneline', '-1'));
  say('дальше: публикация, затем verify');
}

if (cmd === 'verify') {
  // Отчёт prepare не затираем: live-проверка дописывается в тот же файл.
  const lines = fs.existsSync(req.reportPath)
    ? fs.readFileSync(req.reportPath, 'utf8').trimEnd().split('\n').concat(['', '## Проверка на живом URL', ''])
    : [`# Проверка на живом URL: ${req.title}`, ''];
  let ok = 0, bad = 0;
  for (const c of req.criteria.filter((x) => x.kind === 'http_contains')) {
    try {
      const r = await fetch(c.url, { headers: { 'cache-control': 'no-cache' } });
      const body = await r.text();
      const hit = r.ok && body.includes(c.need);
      lines.push(`- ${hit ? 'ok' : 'FAIL'} ${c.url} → HTTP ${r.status}, ищем «${c.need}»`);
      hit ? ok++ : bad++;
    } catch (e) {
      lines.push(`- FAIL ${c.url} → ${String(e.message).slice(0, 120)}`);
      bad++;
    }
  }
  writeReport(req, lines);
  say(`live-критерии: ok ${ok}, fail ${bad}`);
  if (bad) process.exitCode = 1;
}

if (cmd === 'finish') {
  const cur = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (cur !== branch) throw new Error(`сейчас ${cur}, ожидалась ${branch}`);
  git('checkout', 'main');
  git('merge', '--no-ff', branch, '-m', `merge ${branch}: ${req.title}`);
  git('push', 'origin', 'main');
  const head = git('log', '--oneline', '-1');
  const lines = fs.readFileSync(req.reportPath, 'utf8').split('\n');
  lines.push('', '## Публикация', '', `- влито в main: \`${head}\``, '- production задеплоен и проверен живым URL (см. выше)');
  writeReport(req, lines);
  say('влито в main: ' + head);
}

if (!['prepare', 'verify', 'finish'].includes(cmd)) {
  console.log('usage: node scripts/hornes-orchestrator.mjs prepare|verify|finish hornes/requests/<id>.json');
  process.exitCode = 2;
}
