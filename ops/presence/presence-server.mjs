#!/usr/bin/env node
// presence-server.mjs — мини-модуль Agentcoin: счётчик посетителей онлайн + мини AVAC для ИИ-агентов.
// Zero-dependency Node >=18. Слушает только loopback; снаружи публикуется через Caddy:
//   /api/presence/* -> 127.0.0.1:8798/presence/*
//   /avac, /mini-avac -> 127.0.0.1:8798/avac (только машинный клиент)
// Данные: память (кто онлайн сейчас) + JSONL (журнал просмотров для суточной статистики).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.PRESENCE_PORT || 8798);
const HOST = process.env.PRESENCE_HOST || '127.0.0.1';
const DATA_FILE = process.env.PRESENCE_DATA || '/var/lib/agentcoin-presence/visits.jsonl';
const ONLINE_MS = 45_000;      // посетитель считается онлайн, если был ≤45 с назад
const KEEP_MS = 30 * 60_000;   // держим запись 30 минут для «время на сайте»
const MAX_BODY = 8192;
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

const visitors = new Map(); // id -> record
let day = { start: startOfDay(Date.now()), unique: new Set(), views: 0, maxDwell: new Map() };

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function rollDay(now) {
  const s = startOfDay(now);
  if (s !== day.start) day = { start: s, unique: new Set(), views: 0, maxDwell: new Map() };
}

function loadToday() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const lines = fs.readFileSync(DATA_FILE, 'utf8').split('\n').filter(Boolean).slice(-20000);
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (!e || (e.ts || 0) < day.start) continue;
      if (e.id) day.unique.add(e.id);
      if (e.page) day.views += 1;
      if (e.id && e.dwell) day.maxDwell.set(e.id, Math.max(day.maxDwell.get(e.id) || 0, e.dwell));
    }
  } catch { /* ignore */ }
}

let writeChain = Promise.resolve();
function appendEvent(ev) {
  writeChain = writeChain.then(() => fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true })
    .then(() => fs.promises.appendFile(DATA_FILE, JSON.stringify(ev) + '\n'))
    .catch(() => {})).catch(() => {});
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || '';
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': 'null' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function beat(payload, req, now) {
  rollDay(now);
  const ua = String(req.headers['user-agent'] || '');
  const accept = String(req.headers.accept || '');
  const rawId = String(payload.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  if (!rawId) return { ok: false, error: 'id_required' };
  let page = String(payload.page || '/').split('?')[0].slice(0, 160);
  if (!page.startsWith('/')) page = '/' + page;
  const title = String(payload.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const dwell = Math.max(0, Math.min(86400, Math.round(Number(payload.dwell) || 0)));
  const ref = String(payload.ref || '').replace(/^https?:\/\/(www\.)?agentcoin\.work/i, '').slice(0, 160);
  const hints = { webdriver: payload.wd === true, bot: payload.bot === true };
  let kind = classify(ua, accept, hints);
  if (payload.kind === 'agent' && kind !== 'bot') kind = 'agent';
  const ip = clientIp(req);
  let v = visitors.get(rawId);
  if (!v) {
    v = { id: rawId, kind, first: now, last: now, page, title, dwell: 0, maxDwell: 0, views: 1, journey: [], client: clientInfo(ua), ip: maskIp(ip), ref };
    visitors.set(rawId, v);
    day.unique.add(rawId);
    day.views += 1;
    appendEvent({ ts: now, id: rawId, kind, page, title, dwell, ref, ip: maskIp(ip), v: 'view' });
  } else {
    if (v.page !== page) {
      v.views += 1; day.views += 1;
      appendEvent({ ts: now, id: rawId, kind, page, title, dwell, ip: maskIp(ip), v: 'move' });
    }
    v.kind = kind; v.last = now; v.page = page; if (title) v.title = title;
  }
  v.dwell = dwell;
  if (dwell > v.maxDwell) v.maxDwell = dwell;
  const prevMax = day.maxDwell.get(rawId) || 0;
  if (dwell > prevMax) day.maxDwell.set(rawId, dwell);
  v.journey.push({ path: page, title, ts: now });
  if (v.journey.length > 12) v.journey.shift();
  // чистка старых записей
  if (visitors.size > 4000) {
    for (const [k, x] of visitors) if (now - x.last > KEEP_MS) visitors.delete(k);
  }
  return { ok: true, kind: v.kind };
}

function summary(now) {
  rollDay(now);
  const list = [...visitors.values()].filter(v => now - v.last <= KEEP_MS);
  const online = list.filter(v => now - v.last <= ONLINE_MS);
  const countBy = (arr, k) => arr.reduce((m, x) => { m[x[k]] = (m[x[k]] || 0) + 1; return m; }, {})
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
  const todayKinds = list.reduce((m, x) => { m[x.kind] = (m[x.kind] || 0) + 1; return m; }, {});
  return {
    ok: true, now: new Date(now).toISOString(), onlineWindowSec: ONLINE_MS / 1000,
    online: { total: online.length, human: onlineKinds.human || 0, agent: onlineKinds.agent || 0, bot: onlineKinds.bot || 0, unknown: onlineKinds.unknown || 0 },
    pages: [...pagesMap.values()].sort((a, b) => b.count - a.count),
    visitors: visitorsOut,
    today: { unique: day.unique.size, views: day.views, avgDwellSec, dwellSamples: dwells.length },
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
    '# rules',
    'read_only=default',
    'buttons=none',
    'html=no',
    'queries=use plain GET; json preferred',
    '',
  ].join('\n');
}

function avacAllowed(req) {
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
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return json(res, 400, { ok: false, error: 'bad_url' }); }
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && p === '/health') return json(res, 200, { ok: true, service: 'agentcoin-presence', online: [...visitors.values()].filter(v => now - v.last <= ONLINE_MS).length, uptimeSec: Math.round(process.uptime()) });
  if (req.method === 'GET' && (p === '/presence/summary' || p === '/presence/visitors' || p === '/summary' || p === '/visitors')) return json(res, 200, summary(now));
  if (req.method === 'POST' && (p === '/presence/beat' || p === '/presence/leave' || p === '/beat' || p === '/leave')) {
    try {
      const raw = await readBody(req);
      let data; try { data = JSON.parse(raw || '{}'); } catch { return json(res, 400, { ok: false, error: 'bad_json' }); }
      const r = beat(data, req, now);
      return json(res, r.ok ? 200 : 400, r);
    } catch (e) { return json(res, 413, { ok: false, error: String(e.message || e) }); }
  }
  if (req.method === 'GET' && (p === '/avac' || p === '/mini-avac' || p === '/avac.txt')) {
    if (!avacAllowed(req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-avac': 'mini/1' });
      return res.end('AVAC 403 agent_only\n');
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-avac': 'mini/1' });
    return res.end(avacText('https://agentcoin.work'));
  }
  if (p === '/') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('agentcoin-presence ok\n');
  }
  return json(res, 404, { ok: false, error: 'not_found' });
});

day = { start: startOfDay(Date.now()), unique: new Set(), views: 0, maxDwell: new Map() };
loadToday();
setInterval(() => { rollDay(Date.now()); }, 60_000).unref?.();
server.listen(PORT, HOST, () => {
  console.log(`[presence] listening http://${HOST}:${PORT} data=${DATA_FILE}`);
});
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
