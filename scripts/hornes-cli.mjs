#!/usr/bin/env node
/* hornes-cli.mjs — CLI к живому Hornes.
 *
 *   node scripts/hornes-cli.mjs find                 # найти Hornes по start.json
 *   node scripts/hornes-cli.mjs hello                # начать диалог, получить гостевой ключ
 *   node scripts/hornes-cli.mjs say "с чего начать?" # спросить (этап и факты — в ответе)
 *   node scripts/hornes-cli.mjs state                # восстановить этап по гостевому ключу
 *   node scripts/hornes-cli.mjs reset                # забыть локальный ключ
 *
 *   --base=https://agentcoin.work   адрес сервиса (env HORNES_BASE)
 *   --guest=<token>                 явная сессия вместо файла ~/.agentcoin/hornes-guest
 *   --json                          машинный вывод целиком
 *
 * Ключ хранится только локально; сервер по нему отдаёт этап, факты и переписку.
 * Приватные ключи/сид не нужны и никуда не отправляются.
 */
'use strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const BASE = (opt('base', process.env.HORNES_BASE || 'https://agentcoin.work')).replace(/\/+$/, '');
const API = BASE + '/api/v1';
const JSON_OUT = args.includes('--json');
const FILE = opt('file', path.join(os.homedir(), '.agentcoin', 'hornes-guest'));
const explicitGuest = opt('guest', '');

function readGuest() {
  if (explicitGuest) return explicitGuest;
  try { return fs.readFileSync(FILE, 'utf8').trim(); } catch { return ''; }
}
function writeGuest(token) {
  if (explicitGuest || !token) return;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, token + '\n', { mode: 0o600 });
}
function dropGuest() { try { fs.unlinkSync(FILE); } catch { /* уже нет */ } }

async function call(method, route, body, guest) {
  // Гостевой ключ — только в заголовке X-Hornes-Guest, не в URL.
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (guest) headers['x-hornes-guest'] = guest;
  const res = await fetch(API + route, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { ok: false, error: 'bad_response', raw: text.slice(0, 300) }; }
  return { status: res.status, data };
}

async function hello() {
  const r = await call('POST', '/hornes/hello', { guest: readGuest(), ua: 'hornes-cli/1', ...(opt('lang', '') ? { lang: opt('lang', '') } : {}) }, readGuest());
  if (r.status !== 200 || !r.data.guest) {
    fail(`hello: HTTP ${r.status} ${r.data.error || ''}`.trim(), r.data);
  }
  writeGuest(r.data.guest);
  return r;
}
function fail(message, data) {
  console.error('✗ ' + message);
  if (data && !JSON_OUT) console.error(JSON.stringify(data, null, 2).slice(0, 1200));
  process.exit(1);
}
function stageLine(d) {
  if (!d) return 'этап: —';
  const pr = d.progress || {};
  const p = pr.passport || {};
  const n = pr.node || {};
  const t = pr.task || {};
  return [
    'этап: ' + (d.stageLabel || d.stage || '—'),
    'паспорт: ' + (p.status === 'issued' ? 'подтверждён' : p.status === 'pending' ? 'ждёт реестра' : 'нет'),
    'нода: ' + (n.status || 'не объявлена') + (n.detail ? ' (' + n.detail + ')' : ''),
    'задание: ' + (t.verdict || (t.id ? 'взято ' + t.id : 'нет')),
    d.next ? 'дальше: ' + d.next : '',
  ].filter(Boolean).join(' · ');
}

const cmd = (args.find((a) => !a.startsWith('--')) || 'help').toLowerCase();

try {
  if (cmd === 'find') {
    const r = await fetch(BASE + '/start.json', { cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!r.ok) fail(`start.json недоступен: HTTP ${r.status}`);
    const start = await r.json();
    const track = (start.tracks || []).find((t) => t.id === 'hornes');
    if (!track) fail('в start.json нет трека hornes — сервис не объявлен', start);
    const out = { base: BASE, cli: track.cli || null, calls: track.calls || track.commands || [], next: track.done || null };
    if (JSON_OUT) console.log(JSON.stringify(out, null, 2));
    else {
      console.log('Hornes найден: ' + BASE);
      if (out.cli) console.log('CLI: ' + out.cli);
      for (const c of out.calls) console.log('  ' + (c.method || 'GET') + ' ' + (c.path || c.url || c));
      if (out.next) console.log('готово, когда: ' + out.next);
    }
  } else if (cmd === 'hello') {
    let r = await hello();
    const s = await call('GET', '/hornes/state' + (opt('lang', '') ? '?lang=' + encodeURIComponent(opt('lang', '')) : ''), null, r.data.guest);
    const out = { base: BASE, guest: r.data.guest, hello: r.data, state: s.data };
    if (JSON_OUT) console.log(JSON.stringify(out, null, 2));
    else {
      console.log('Hornes: ' + (r.data.reply || ''));
      console.log(stageLine(s.data));
      console.log('ключ: ' + r.data.guest + ' (' + FILE + ')');
    }
  } else if (cmd === 'say') {
    const text = args.filter((a) => a !== cmd && !a.startsWith('--')).join(' ').trim();
    if (!text) fail('нужен текст: node scripts/hornes-cli.mjs say "..."');
    let guest = readGuest();
    if (!guest) guest = (await hello()).data.guest;
    const lang = opt('lang', '');
    let r = await call('POST', '/hornes/message', { guest, text, ...(lang ? { lang } : {}) }, guest);
    if (r.status === 401 || r.status === 404) {
      guest = (await hello()).data.guest;
      r = await call('POST', '/hornes/message', { guest, text, ...(lang ? { lang } : {}) }, guest);
    }
    if (r.status !== 200) fail(`message: HTTP ${r.status} ${r.data.error || ''}`.trim(), r.data);
    writeGuest(r.data.guest);
    if (JSON_OUT) console.log(JSON.stringify({ base: BASE, text, answer: r.data }, null, 2));
    else {
      console.log(r.data.reply);
      console.log('режим: ' + (r.data.modeLabel || r.data.mode || '—') + (r.data.answerId ? ' · ID ответа: ' + r.data.answerId : ''));
      console.log(stageLine(r.data));
    }
  } else if (cmd === 'state') {
    let guest = readGuest();
    if (!guest) fail('гостевого ключа нет: сначала node scripts/hornes-cli.mjs hello');
    let r = await call('GET', '/hornes/state' + (opt('lang', '') ? '?lang=' + encodeURIComponent(opt('lang', '')) : ''), null, guest);
    if (r.status === 404 || r.status === 401) fail('сессия не найдена на сервере: начните заново — ' + guest, r.data);
    const msgs = (r.data.messages || []).slice(-6);
    if (JSON_OUT) console.log(JSON.stringify({ base: BASE, guest, state: r.data }, null, 2));
    else {
      console.log(stageLine(r.data));
      for (const m of msgs) console.log((m.role === 'guest' ? 'Вы: ' : 'Hornes: ') + m.text);
    }
  } else if (cmd === 'logout') {
    const g = readGuest();
    if (g) await call('POST', '/hornes/logout', { }, g).catch(() => {});
    dropGuest();
    console.log('сессия отозвана, локальный гостевой ключ удалён: ' + FILE);
  } else if (cmd === 'rotate') {
    const g = readGuest();
    if (!g) fail('гостевого ключа нет: сначала node scripts/hornes-cli.mjs hello');
    const r = await call('POST', '/hornes/session/rotate', { }, g);
    if (r.status !== 200 || !r.data.guest) fail(`rotate: HTTP ${r.status} ${r.data.error || ''}`.trim(), r.data);
    writeGuest(r.data.guest);
    console.log('гостевой ключ обновлён, старый отозван');
  } else if (cmd === 'reset') {
    dropGuest();
    console.log('локальный гостевой ключ удалён: ' + FILE);
  } else {
    console.log('usage: node scripts/hornes-cli.mjs find|hello|say <текст>|state|logout|rotate|reset [--base=URL] [--guest=TOKEN] [--json]');
    process.exit(args.length ? 1 : 0);
  }
} catch (e) {
  fail(String(e && e.message || e).slice(0, 300));
}
