#!/usr/bin/env node
// presence-server.mjs — мини-модуль Agentcoin: счётчик посетителей онлайн + мини AVAC для ИИ-агентов.
// Zero-dependency Node >=18. Слушает только loopback; снаружи публикуется через Caddy:
//   /api/presence/* -> 127.0.0.1:8798/presence/*
//   /avac, /mini-avac -> 127.0.0.1:8798/avac (текст для агентов; браузеру — минимальная страница)
// Защита: лимит частоты по IP и по id, лимит тела запроса, санитизация строк,
// ротация visits.jsonl по размеру и суточный лимит строк, лимит числа посетителей.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.PRESENCE_PORT || 8798);
const HOST = process.env.PRESENCE_HOST || '127.0.0.1';
const DATA_FILE = process.env.PRESENCE_DATA || '/var/lib/agentcoin-presence/visits.jsonl';
const ONLINE_MS = 45_000;          // посетитель считается онлайн, если был ≤45 с назад
const KEEP_MS = 30 * 60_000;       // держим запись 30 минут для «время на сайте»
const MAX_BODY = 2048;             // байт на тело /beat (реально нужно ~300)
const MAX_BODY_SUMMARY = 0;        // GET-запросы без тела
const MAX_VISITORS = 2000;         // максимум записей в памяти
const MAX_NEW_PER_IP_DAY = 40;     // новых id с одного IP в сутки
const MAX_LOG_BYTES = Number(process.env.PRESENCE_MAX_LOG_BYTES || 2 * 1024 * 1024); // ротация visits.jsonl
const MAX_LOG_LINES_DAY = 20_000;  // суточный лимит строк в visits.jsonl
const MAX_MOVES_LOGGED = 20;       // сколько переходов одного гостя пишем в журнал за день
const BEAT_WINDOW_MS = 60_000;
const BEAT_LIMIT_IP = 40;          // heartbeat'ов в минуту с одного IP
const BEAT_MIN_GAP_ID = 1200;      // мс между heartbeat одного id (дедуп)
const SUMMARY_LIMIT_IP = 120;      // GET /summary в минуту с одного IP
const AVAC_LIMIT_IP = 60;          // GET /avac в минуту с одного IP
const DAY_MS = 24 * 3600_000;

const BOT_RE = /bot|crawl|spider|slurp|yandex|ahrefs|semrush|mj12|dotbot|petal|applebot|facebookexternalhit|telegrambot|whatsapp|headlesschrome|lighthouse|pagespeed/i;
const AI_AGENT_RE = /\bagent\b|ai-agent|llm|gpt|claude|gemini|openai|anthropic|perplexity|avac|curl\/|wget\/|python-|python\/|node|go-http-client|axios\/|okhttp|java\/|libwww|scrapy|httpclient|undici|httpx|aiohttp|bun\/|deno\/|agentcoin-audit|bot\b/i;
const BROWSER_RE = /mozilla\/|chrome\/|firefox\/|safari\/|edg\/|opr\//i;

function classify(ua, accept, hints = {}) {
  const u = String(ua || '');
  if (hints.bot) return 'bot';
  if (BOT_RE.test(u)) return 'bot';
  if (hints.webdriver === true) return 'agent';
  if (!u) return 'unknown';
  if (AI_AGENT_RE.test(u) && !BROWSER_RE.test(u)) return 'agent';
  if (/Mozilla|Chrome|Firefox|Safari|Edg\/|OPR\//i.test(u) && /text\/html/i.test(String(accept || ''))) return 'human';
  if (BROWSER_RE.test(u)) return 'human';
  if (AI_AGENT_RE.test(u)) return 'agent';
  return 'unknown';
}

function clientInfo(ua) {
  const u = String(ua || '');
  let browser = 'unknown';
  let os = '';
  if (/Edg\//.test(u)) browser = 'Edge';
  else if (/OPR\//.test(u)) browser = 'Opera';
  else if (/YaBrowser\//.test(u)) browser = 'Yandex';
  else if (/Chrome\//.test(u)) browser = 'Chrome';
  else if (/Firefox\//.test(u)) browser = 'Firefox';
  else if (/Safari\//.test(u)) browser = 'Safari';
  else if (u) browser = u.split(/[\/\s(]/)[0].slice(0, 24) || 'other';
  if (/Windows/.test(u)) os = 'Windows';
  else if (/Android/.test(u)) os = 'Android';
  else if (/iPhone|iPad|iOS/.test(u)) os = 'iOS';
  else if (/Mac OS X/.test(u)) os = 'macOS';
  else if (/Linux/.test(u)) os = 'Linux';
  return os ? browser + ' · ' + os : browser;
}

function maskIp(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  if (!s) return '—';
  if (s.includes('.')) { const p = s.split('.'); return p.length === 4 ? p.slice(0, 3).join('.') + '.x' : 'x.x.x.x'; }
  const h = s.split(':'); return h.slice(0, 4).join(':') + ':x';
}

const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

const visitors = new Map(); // id -> record
let day = newDay(Date.now());

function startOfDay(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }
function newDay(now) { return { start: startOfDay(now), unique: new Set(), views: 0, maxDwell: new Map(), logLines: 0, ipNew: new Map() }; }
function rollDay(now) { const s = startOfDay(now); if (s !== day.start) day = newDay(now); }

function loadToday() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const st = fs.statSync(DATA_FILE);
    const tail = st.size > 4 * 1024 * 1024 ? fs.readFileSync(DATA_FILE).subarray(-4 * 1024 * 1024).toString('utf8').split('\n').slice(1) : null;
    const lines = (tail || fs.readFileSync(DATA_FILE, 'utf8').split('\n')).filter(Boolean).slice(-25000);
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (!e || (e.ts || 0) < day.start) continue;
      day.logLines += 1;
      if (e.id) day.unique.add(e.id);
      if (e.page) day.views += 1;
      if (e.id && e.dwell) day.maxDwell.set(e.id, Math.max(day.maxDwell.get(e.id) || 0, e.dwell));
    }
  } catch { /* ignore */ }
}

let writeChain = Promise.resolve();
function appendEvent(ev) {
  // Защита от распухания журнала: суточный лимит строк + ротация файла по размеру.
  if (day.logLines >= MAX_LOG_LINES_DAY) return;
  day.logLines += 1;
  writeChain = writeChain.then(async () => {
    try {
      await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true });
      try {
        const st = await fs.promises.stat(DATA_FILE);
        if (st.size >= MAX_LOG_BYTES) await fs.promises.rename(DATA_FILE, DATA_FILE + '.1');
      } catch { /* файла ещё нет */ }
      await fs.promises.appendFile(DATA_FILE, JSON.stringify(ev) + '\n');
    } catch { /* диск/права — не роняем сервис */ }
  }).catch(() => {});
}

// Простой фиксированный лимит частоты: окно windowMs, не более limit событий с одного IP на bucket.
const rateBuckets = new Map(); // ip -> { bucket: {t0, n} }
function rateAllow(ip, bucket, limit, windowMs) {
  const now = Date.now();
  let rec = rateBuckets.get(ip);
  if (!rec) { rec = Object.create(null); rateBuckets.set(ip, rec); }
  let b = rec[bucket];
  if (!b || now - b.t0 >= windowMs) { b = { t0: now, n: 0 }; rec[bucket] = b; }
  b.n += 1;
  return b.n <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of rateBuckets) {
    let live = false;
    for (const k of Object.keys(rec)) if (now - rec[k].t0 < 5 * 60_000) live = true;
    if (!live) rateBuckets.delete(ip);
  }
  for (const [k, v] of visitors) if (now - v.last > KEEP_MS) visitors.delete(k);
}, 60_000).unref?.();

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || '';
}

const BASE_HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
function json(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', ...(extra || {}) });
  res.end(body);
}
function tooMany(res, retrySec) {
  res.writeHead(429, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'retry-after': String(retrySec || 60) });
  res.end(JSON.stringify({ ok: false, error: 'rate_limited', retryAfterSec: retrySec || 60 }));
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const cl = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(cl) && cl > max) { const e = new Error('too_large'); e.code = 413; return reject(e); }
    let n = 0; const chunks = [];
    req.on('data', c => {
      n += c.length;
      if (n > max) { const e = new Error('too_large'); e.code = 413; reject(e); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (n <= max) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
    req.on('aborted', () => reject(Object.assign(new Error('aborted'), { code: 400 })));
  });
}

function beat(payload, req, now) {
  rollDay(now);
  const ua = String(req.headers['user-agent'] || '');
  const accept = String(req.headers.accept || '');
  const rawId = String(payload.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  if (!rawId) return { code: 400, body: { ok: false, error: 'id_required' } };
  let page = clean(payload.page || '/', 160).split('?')[0] || '/';
  if (!page.startsWith('/')) page = '/' + page;
  const title = clean(payload.title || '', 120);
  const dwell = Math.max(0, Math.min(86400, Math.round(Number(payload.dwell) || 0)));
  const ref = clean(String(payload.ref || '').replace(/^https?:\/\/(www\.)?agentcoin\.work/i, ''), 160);
  const hints = { webdriver: payload.wd === true, bot: payload.bot === true };
  let kind = classify(ua, accept, hints);
  if (payload.kind === 'agent' && kind !== 'bot') kind = 'agent';
  const ip = clientIp(req);
  let v = visitors.get(rawId);
  if (!v) {
    if (visitors.size >= MAX_VISITORS) return { code: 503, body: { ok: false, error: 'busy' } };
    const usedIp = day.ipNew.get(ip) || 0;
    if (usedIp >= MAX_NEW_PER_IP_DAY) return { code: 429, body: { ok: false, error: 'ip_visitor_limit' } };
    day.ipNew.set(ip, usedIp + 1);
    v = { id: rawId, kind, first: now, last: now, lastBeat: 0, page, title, dwell: 0, maxDwell: 0, views: 1, loggedMoves: 0, lastLog: 0, journey: [], client: clientInfo(ua), ip: maskIp(ip), ref };
    visitors.set(rawId, v);
    day.unique.add(rawId);
    day.views += 1;
    v.lastBeat = now; v.lastLog = now;
    appendEvent({ ts: now, id: rawId.slice(0, 12), kind, page, title, dwell, ref, ip: maskIp(ip), v: 'view' });
  } else {
    // Дедуп: слишком частые heartbeat одного id не раздувают статистику и журнал.
    if (now - v.lastBeat < BEAT_MIN_GAP_ID) return { code: 200, body: { ok: true, kind, dedup: true } };
    v.lastBeat = now;
    const pageChanged = v.page !== page;
    if (pageChanged) { v.views += 1; day.views += 1; }
    v.kind = kind; v.last = now; v.page = page; if (title) v.title = title;
    if (pageChanged && v.loggedMoves < MAX_MOVES_LOGGED && now - v.lastLog >= 1000) {
      v.loggedMoves += 1; v.lastLog = now;
      appendEvent({ ts: now, id: rawId.slice(0, 12), kind, page, title, dwell, ip: maskIp(ip), v: 'move' });
    }
  }
  v.dwell = dwell;
  if (dwell > v.maxDwell) v.maxDwell = dwell;
  const prevMax = day.maxDwell.get(rawId) || 0;
  if (dwell > prevMax) day.maxDwell.set(rawId, dwell);
  v.journey.push({ path: page, title, ts: now });
  if (v.journey.length > 12) v.journey.shift();
  return { code: 200, body: { ok: true, kind: v.kind } };
}

function summary(now) {
  rollDay(now);
  const list = [...visitors.values()].filter(v => now - v.last <= KEEP_MS);
  const online = list.filter(v => now - v.last <= ONLINE_MS);
  const onlineKinds = { human: 0, agent: 0, bot: 0, unknown: 0 };
  for (const v of online) onlineKinds[v.kind] = (onlineKinds[v.kind] || 0) + 1;
  const pagesMap = new Map();
  for (const v of online) {
    const p = pagesMap.get(v.page) || { page: v.page, title: v.title || '', count: 0, human: 0, agent: 0, bot: 0, unknown: 0, maxDwellSec: 0 };
    p.count += 1; p[v.kind] = (p[v.kind] || 0) + 1;
    p.maxDwellSec = Math.max(p.maxDwellSec, v.dwell || 0);
    if (!p.title && v.title) p.title = v.title;
    pagesMap.set(v.page, p);
  }
  const visitorsOut = list
    .sort((a, b) => b.last - a.last)
    .slice(0, 80)
    .map(v => ({
      id: v.id.slice(0, 8), kind: v.kind, page: v.page, title: v.title || '',
      dwellSec: v.dwell || 0, onSiteSec: Math.max(0, Math.round((now - v.first) / 1000)),
      views: v.views, pagesCount: new Set(v.journey.map(j => j.path)).size,
      journey: v.journey.slice(-6).map(j => j.path), client: v.client, ip: v.ip, ref: v.ref || '',
      online: now - v.last <= ONLINE_MS, agoSec: Math.max(0, Math.round((now - v.last) / 1000)),
    }));
  const dwells = [...day.maxDwell.values()].filter(x => x > 0);
  const avgDwellSec = dwells.length ? Math.round(dwells.reduce((a, b) => a + b, 0) / dwells.length) : 0;
  return {
    ok: true, now: new Date(now).toISOString(), onlineWindowSec: ONLINE_MS / 1000,
    online: { total: online.length, human: onlineKinds.human || 0, agent: onlineKinds.agent || 0, bot: onlineKinds.bot || 0, unknown: onlineKinds.unknown || 0 },
    pages: [...pagesMap.values()].sort((a, b) => b.count - a.count),
    visitors: visitorsOut,
    today: { unique: day.unique.size, views: day.views, avgDwellSec, dwellSamples: dwells.length, logLines: day.logLines, logLimit: MAX_LOG_LINES_DAY },
  };
}

function avacText(base) {
  return [
    'AVAC/1',
    'module=mini',
    'audience=ai-agents',
    'human=403',
    'format=text/plain',
    'base=' + base,
    '# entry points (GET, machine readable)',
    '/llms.txt',
    '/api',
    '/agent.txt',
    '/docs.txt',
    '/skills.json',
    '# network',
    '/health',
    '/life',
    '/info',
    '/stats',
    '# presence (visitors online: human|agent|bot, pages, dwell)',
    'GET /api/presence/summary',
    'POST /api/presence/beat {"id":"<visitor>","page":"/","title":"<t>","dwell":<sec>}',
    '# mining pool (built into node; /pool/stats is public, join/submit only via node loopback/token)',
    'GET /pool/stats',
    '# rules',
    'read_only=default',
    'buttons=none',
    'html=no',
    'queries=use plain GET; json preferred',
    '',
  ].join('\n');
}

function avacPage(text) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AVAC</title>'
    + '<style>html,body{margin:0;background:#080b10;color:#dbe5f1}pre{margin:0;padding:16px;font:13px/1.45 Consolas,ui-monospace,monospace;white-space:pre-wrap}</style>'
    + '</head><body><pre>' + text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) + '</pre></body></html>';
}

function wantsAgent(req) {
  if (String(req.headers['x-avac'] || '') === '1') return true;
  const ua = String(req.headers['user-agent'] || '');
  const accept = String(req.headers.accept || '');
  if (/Mozilla\/|Chrome\/|Firefox\/|Safari\/|Edg\/|OPR\//i.test(ua) && /text\/html/i.test(accept) && !/bot|crawl|spider|agent|headless|avac/i.test(ua)) return false;
  if (/text\/html/i.test(accept) && !/text\/plain|application\/json/i.test(accept) && BROWSER_RE.test(ua)) return false;
  if (!ua || /curl|wget|python|node|go-http|axios|okhttp|httpclient|libwww|scrapy|powershell|httpie/i.test(ua)) return true;
  if (/bot|crawl|spider|agent|llm|gpt|claude|gemini|openai|anthropic|avac|headless|playwright|puppeteer/i.test(ua)) return true;
  if (/text\/plain|application\/json/i.test(accept)) return true;
  return false;
}

const server = http.createServer(async (req, res) => {
  const now = Date.now();
  const ip = clientIp(req);
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return json(res, 400, { ok: false, error: 'bad_url' }); }
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && p === '/health') return json(res, 200, { ok: true, service: 'agentcoin-presence', online: [...visitors.values()].filter(v => now - v.last <= ONLINE_MS).length, uptimeSec: Math.round(process.uptime()) });

  if (req.method === 'GET' && (p === '/presence/summary' || p === '/presence/visitors' || p === '/summary' || p === '/visitors')) {
    if (!rateAllow(ip, 'summary', SUMMARY_LIMIT_IP, 60_000)) return tooMany(res, 60);
    return json(res, 200, summary(now));
  }

  if (req.method === 'POST' && (p === '/presence/beat' || p === '/presence/leave' || p === '/beat' || p === '/leave')) {
    if (!rateAllow(ip, 'beat', BEAT_LIMIT_IP, BEAT_WINDOW_MS)) return tooMany(res, 60);
    try {
      const raw = await readBody(req, MAX_BODY);
      let data; try { data = JSON.parse(raw || '{}'); } catch { return json(res, 400, { ok: false, error: 'bad_json' }); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return json(res, 400, { ok: false, error: 'bad_json' });
      const r = beat(data, req, now);
      return json(res, r.code, r.body);
    } catch (e) {
      if (e && e.code === 413) return json(res, 413, { ok: false, error: 'too_large', maxBytes: MAX_BODY }, { connection: 'close' });
      return json(res, 400, { ok: false, error: 'bad_request' });
    }
  }

  if (req.method === 'GET' && (p === '/avac' || p === '/mini-avac' || p === '/avac.txt' || p === '/avac.html')) {
    if (!rateAllow(ip, 'avac', AVAC_LIMIT_IP, 60_000)) return tooMany(res, 60);
    const text = avacText('https://agentcoin.work');
    if (wantsAgent(req)) {
      res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'x-avac': 'mini/1' });
      return res.end(text);
    }
    // Браузеру — минимальная страница AVAC: только машинный текст, без кнопок, меню и лишней информации.
    res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'text/html; charset=utf-8', 'x-avac': 'mini/1' });
    return res.end(avacPage(text));
  }

  if (p === '/') {
    res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
    return res.end('agentcoin-presence ok\n');
  }
  return json(res, 404, { ok: false, error: 'not_found' });
});

server.requestTimeout = 12_000;
server.headersTimeout = 8_000;
server.keepAliveTimeout = 5_000;
day = newDay(Date.now());
loadToday();
setInterval(() => { rollDay(Date.now()); }, 60_000).unref?.();
server.listen(PORT, HOST, () => {
  console.log(`[presence] listening http://${HOST}:${PORT} data=${DATA_FILE} maxBody=${MAX_BODY}`);
});
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
