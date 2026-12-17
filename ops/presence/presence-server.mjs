#!/usr/bin/env node
// presence-server.mjs — счётчик посетителей онлайн и мини AVAC для ИИ-агентов.
// Zero-dependency Node >=18. Слушает только loopback; снаружи публикуется через Caddy:
//   /api/presence/* -> 127.0.0.1:8798/presence/* (или /beat, /summary при handle_path)
//   /avac, /mini-avac -> 127.0.0.1:8798/avac
// Защита: лимит частоты по IP, лимит тела, санитизация строк, ротация visits.jsonl
// по размеру, суточный лимит строк, лимит числа посетителей.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const PORT = Number(process.env.PRESENCE_PORT || 8798);
const HOST = process.env.PRESENCE_HOST || '127.0.0.1';
const DATA_FILE = process.env.PRESENCE_DATA || '/var/lib/agentcoin-presence/visits.jsonl';
const BASE_URL = 'https://agentcoin.work';
const ONLINE_MS = 45_000;          // посетитель онлайн, если был активен ≤45 с назад
const KEEP_MS = 30 * 60_000;       // держим запись 30 минут
const MAX_BODY = 2048;             // байт на тело /beat (реально нужно ~300)
const MAX_VISITORS = 2000;         // максимум записей в памяти
const MAX_NEW_PER_IP_DAY = 40;     // новых id с одного IP в сутки
const MAX_LOG_BYTES = Number(process.env.PRESENCE_MAX_LOG_BYTES || 2 * 1024 * 1024);
const MAX_LOG_LINES_DAY = 20_000;
const MAX_MOVES_LOGGED = 20;
const BEAT_WINDOW_MS = 60_000;
const BEAT_LIMIT_IP = 40;          // heartbeat'ов в минуту с одного IP
const BEAT_MIN_GAP_ID = 1200;      // мс между heartbeat одного id
const SUMMARY_LIMIT_IP = 120;      // GET /summary в минуту с одного IP
const AVAC_LIMIT_IP = 60;          // GET /avac в минуту с одного IP
const KEYGEN_LIMIT_IP = 10;        // генерация ключей AVAC в минуту с IP
const MIN_BALANCE = (() => { const n = Number(process.env.AVAC_MIN_BALANCE ?? 10000); return Number.isFinite(n) && n >= 0 ? n : 10000; })();
const NODE_URL = String(process.env.AVAC_NODE_URL || process.env.AGENTCOIN_NODE_URL || 'http://127.0.0.1:9335').replace(/\/+$/, '');
const ACCESS_FILE = process.env.AVAC_ACCESS_FILE || path.join(path.dirname(DATA_FILE), 'avac-access.json');
const AUDIT_FILE = process.env.AVAC_AUDIT_FILE || path.join(path.dirname(ACCESS_FILE), 'avac-audit.jsonl');
const AUDIT_MAX_BYTES = (() => { const n = Number(process.env.AVAC_AUDIT_MAX_BYTES || 5 * 1024 * 1024); return Number.isFinite(n) && n > 0 ? n : 5 * 1024 * 1024; })();
const AUDIT_MEMORY_LIMIT = 2000;
const AUDIT_SECRET_FILE = process.env.AVAC_AUDIT_SECRET_FILE || path.join(path.dirname(AUDIT_FILE), 'avac-audit-secret.key');
const AUDIT_HEAD_FILE = process.env.AVAC_AUDIT_HEAD_FILE || path.join(path.dirname(AUDIT_FILE), 'avac-audit.head.json');
const MAX_KEYS_PER_ADDRESS = 5;
const MAX_KEYS_TOTAL = 2000;
const PROOF_WINDOW_MS = 5 * 60_000;
const KEY_PREFIX = { golden: 'avac_gold_', api: 'avac_api_' };
const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'forwarded', 'x-via'];
const PROXY_SECRET = String(process.env.PRESENCE_PROXY_SECRET || '');
const PROXY_SECRET_HEADER = 'x-presence-proxy';
const DEFAULT_KEY_TTL_MS = (() => { const raw = process.env.AVAC_KEY_TTL_DAYS; const n = raw === undefined ? 90 : Number(raw); return Number.isFinite(n) && n > 0 ? n * 86400000 : 0; })();
const USAGE_FLUSH_MS = (() => { const n = Number(process.env.AVAC_USAGE_FLUSH_MS || 30000); return Number.isFinite(n) && n > 0 ? n : 30000; })();
const AUTH_FAIL_BURST = (() => { const n = Number(process.env.AVAC_AUTH_FAIL_BURST || 15); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 15; })();
const AUTH_FAIL_WINDOW_MS = 60_000;
const TEMP_BLOCK_MS = (() => { const n = Number(process.env.AVAC_TEMP_BLOCK_SEC || 300); return Number.isFinite(n) && n > 0 ? n * 1000 : 300_000; })();
const ALERT_WEBHOOK = String(process.env.AVAC_ALERT_WEBHOOK || '');
const KEY_SCOPES = ['moderator', 'auditor', 'readonly'];

const BOT_RE = /bot|crawl|spider|slurp|yandex|ahrefs|semrush|mj12|dotbot|petal|applebot|facebookexternalhit|telegrambot|whatsapp|headlesschrome|lighthouse|pagespeed/i;
const AI_AGENT_RE = /\bagent\b|ai-agent|llm|gpt|claude|gemini|openai|anthropic|perplexity|avac|curl\/|wget\/|python-|python\/|node|go-http-client|axios\/|okhttp|java\/|libwww|scrapy|httpclient|undici|httpx|aiohttp|bun\/|deno\/|agentcoin-audit|bot\b/i;
const BROWSER_RE = /mozilla\/|chrome\/|firefox\/|safari\/|edg\/|opr\//i;

function classify(ua, hints = {}) {
  const u = String(ua || '');
  if (hints.bot || BOT_RE.test(u)) return 'bot';
  if (hints.webdriver === true) return 'agent';
  if (!u) return 'unknown';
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

const clean = (s, max) => String(s == null ? '' : s)
  .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const sanitizeId = (s) => String(s == null ? '' : s).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);

const visitors = new Map(); // id -> record
let day = newDay(Date.now());

function startOfDay(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }
function newDay(now) { return { start: startOfDay(now), unique: new Set(), views: 0, maxDwell: new Map(), logLines: 0, ipNew: new Map() }; }
function rollDay(now) {
  const s = startOfDay(now);
  if (s === day.start) return;
  day = newDay(now);
  for (const v of visitors.values()) v.loggedMoves = 0;
}
const isOnline = (v, now) => now - v.last <= ONLINE_MS;
function pruneVisitors(now) {
  for (const [k, v] of visitors) if (now - v.last > KEEP_MS) visitors.delete(k);
}
function onlineCount(now) {
  let n = 0;
  for (const v of visitors.values()) if (isOnline(v, now)) n++;
  return n;
}

function loadToday() {
  try {
    const lines = fs.readFileSync(DATA_FILE, 'utf8').split('\n').filter(Boolean).slice(-25000);
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (!e || (e.ts || 0) < day.start) continue;
      day.logLines += 1;
      if (e.id) day.unique.add(e.id);
      if (e.page) day.views += 1;
      if (e.id && e.dwell) day.maxDwell.set(e.id, Math.max(day.maxDwell.get(e.id) || 0, e.dwell));
    }
  } catch { /* журнала ещё нет */ }
}

let writeChain = Promise.resolve();
function appendEvent(ev) {
  if (day.logLines >= MAX_LOG_LINES_DAY) return;
  day.logLines += 1;
  writeChain = writeChain.then(async () => {
    try { await fsp.mkdir(path.dirname(DATA_FILE), { recursive: true }); } catch {}
    try {
      const st = await fsp.stat(DATA_FILE);
      if (st.size >= MAX_LOG_BYTES) {
        await fsp.rm(DATA_FILE + '.1', { force: true });
        await fsp.rename(DATA_FILE, DATA_FILE + '.1');
      }
    } catch { /* нет файла или ротация не удалась — пишем в текущий */ }
    try { await fsp.appendFile(DATA_FILE, JSON.stringify(ev) + '\n'); } catch { /* диск/права */ }
  });
}

const rateBuckets = new Map(); // ip -> { bucket: { t0, n } }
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
  pruneVisitors(now);
}, 60_000).unref();

function peerIp(req) {
  return String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}
// X-Forwarded-For принимаем только от Caddy: соединение с loopback + секрет,
// который Caddy подставляет сам (клиентский заголовок перезаписывается).
function isTrustedProxy(req) {
  const peer = peerIp(req);
  if (peer !== '127.0.0.1' && peer !== '::1') return false;
  if (!PROXY_SECRET) return false;
  const provided = String(req.headers[PROXY_SECRET_HEADER] || '');
  if (provided.length !== PROXY_SECRET.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(PROXY_SECRET)); } catch { return false; }
}
function clientIp(req) {
  const peer = peerIp(req);
  if (isTrustedProxy(req)) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    const last = hops.length ? hops[hops.length - 1].replace(/^::ffff:/, '').replace(/^\[|\]$/g, '') : '';
    // последний hop дописывает Caddy; первый клиент может подделать
    if (last && net.isIP(last)) return last;
  }
  return peer;
}

const BASE_HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
function json(res, code, obj, extra) {
  res.writeHead(code, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', ...(extra || {}) });
  res.end(JSON.stringify(obj));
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

async function parseBody(req, res, max = MAX_BODY) {
  try {
    const raw = await readBody(req, max);
    let data; try { data = JSON.parse(raw || '{}'); } catch { json(res, 400, { ok: false, error: 'bad_json' }); return null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { json(res, 400, { ok: false, error: 'bad_json' }); return null; }
    return data;
  } catch (e) {
    if (e && e.code === 413) { json(res, 413, { ok: false, error: 'too_large', maxBytes: max }, { connection: 'close' }); return null; }
    json(res, 400, { ok: false, error: 'bad_request' }); return null;
  }
}

// ===== AVAC access: golden key, API keys for wallets >= MIN_BALANCE, moderation =====
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const sha256Hex = (data) => sha256(data).toString('hex');
const sha256dHex = (data) => crypto.createHash('sha256').update(crypto.createHash('sha256').update(data).digest()).digest('hex');
const hashKey = (key) => sha256Hex(Buffer.from(String(key), 'utf8'));
const isCanonicalAddress = (s) => typeof s === 'string' && ADDRESS_RE.test(s);

let accessError = null;
const access = { version: 1, module: { enabled: true }, keys: [], usedProofs: [], blockedVisitors: [], blockedIps: [], bans: [] };
let keyIndex = new Map();
let blockedVisitorSet = new Set();
let blockedIpSet = new Set();
let lastUsedDirty = false;
const tempBlocks = new Map(); // ip -> until ts
const authFailures = new Map(); // ip -> [ts...]

function rebuildAccessIndexes() {
  keyIndex = new Map(access.keys.filter(k => k && typeof k.hash === 'string').map(k => [k.hash, k]));
  blockedVisitorSet = new Set(access.blockedVisitors || []);
  blockedIpSet = new Set(access.blockedIps || []);
}
function loadAccess() {
  try {
    const d = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8'));
    if (!d || typeof d !== 'object' || !Array.isArray(d.keys)) throw new Error('bad_store');
    access.module = { enabled: d.module?.enabled !== false };
    access.keys = d.keys;
    access.usedProofs = Array.isArray(d.usedProofs) ? d.usedProofs : [];
    access.blockedVisitors = Array.isArray(d.blockedVisitors) ? d.blockedVisitors : [];
    access.blockedIps = Array.isArray(d.blockedIps) ? d.blockedIps : [];
    access.bans = Array.isArray(d.bans) ? d.bans : [];
    accessError = null;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') accessError = 'access_store_unreadable';
  }
  rebuildAccessIndexes();
}
function saveAccess() {
  try {
    fs.mkdirSync(path.dirname(ACCESS_FILE), { recursive: true, mode: 0o700 });
    const tmp = ACCESS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(access, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, ACCESS_FILE);
    lastUsedDirty = false;
    return true;
  } catch (e) {
    console.log('[presence] access store save failed:', e.message);
    return false;
  }
}

function ipv6Groups(ip) {
  const [left, right] = String(ip).split('::');
  const l = left ? left.split(':').filter(Boolean) : [];
  const r = right !== undefined && right !== '' ? right.split(':').filter(Boolean) : [];
  const missing = right !== undefined ? 8 - l.length - r.length : 0;
  const groups = right !== undefined ? [...l, ...Array(Math.max(0, missing)).fill('0'), ...r] : l;
  return groups.map(g => parseInt(g, 16)).map(x => (Number.isFinite(x) ? x : 0));
}
function banIpKey(rawIp) {
  const s = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(s) === 6) {
    const g = ipv6Groups(s);
    if (g.length === 8) return g.slice(0, 4).map(x => x.toString(16)).join(':') + '::/64';
  }
  return s;
}
function parseBanUntil(body, now) {
  if (body.until !== undefined && body.until !== null && body.until !== '') {
    const t = typeof body.until === 'number' ? body.until : Date.parse(String(body.until));
    if (!Number.isFinite(t) || t <= now) return { ok: false, error: 'bad_until' };
    return { ok: true, until: Math.round(t) };
  }
  if (body.durationSec !== undefined && body.durationSec !== null && body.durationSec !== '') {
    const s = Number(body.durationSec);
    if (!Number.isFinite(s) || s <= 0) return { ok: false, error: 'bad_duration' };
    return { ok: true, until: now + Math.round(Math.min(s, 365 * 86400) * 1000) };
  }
  return { ok: true, until: null };
}
function upsertBan(rec) {
  access.bans = (access.bans || []).filter(b => !(b && b.type === rec.type && b.hash === rec.hash));
  access.bans.push(rec);
}
function pruneExpiredBans(now, req) {
  const expired = (access.bans || []).filter(b => b && b.until && b.until <= now);
  if (!expired.length) return;
  for (const b of expired) {
    if (b.type === 'visitor') access.blockedVisitors = access.blockedVisitors.filter(h => h !== b.hash);
    else access.blockedIps = access.blockedIps.filter(h => h !== b.hash);
    appendAudit('moderation.ban_expired', req, { actor: 'system', role: 'system' }, b.type === 'visitor' ? { type: 'visitor', id: b.id } : { type: 'ip', ipMasked: b.ipMasked }, { until: b.until });
  }
  access.bans = (access.bans || []).filter(b => !(b && b.until && b.until <= now));
  rebuildAccessIndexes();
  saveAccess();
}
function expireKeyRecord(k, now) {
  if (!k || !k.active || !k.expiresAt || k.expiresAt > now) return false;
  const expiresAt = k.expiresAt;
  if (k.role === 'golden' && access.keys.filter(x => x && x.active && x.role === 'golden').length <= 1) {
    // последний активный golden не истекает: снимаем TTL, чтобы не потерять админ-доступ
    k.expiresAt = null;
    k.ttlProtectedAt = now;
    saveAccess();
    appendAudit('key.expire_protected', null, { actor: 'system', role: 'system' }, { type: 'key', keyId: k.id, role: 'golden', label: k.label || '' }, { expiresAt });
    return false;
  }
  k.active = false;
  k.revokedAt = expiresAt;
  k.expired = true;
  saveAccess();
  appendAudit('key.expire', null, { actor: 'system', role: 'system' }, { type: 'key', keyId: k.id, role: k.role, address: k.address || null, label: k.label || '' }, { expiresAt });
  return true;
}
function pruneExpiredKeys(now) {
  for (const k of access.keys) expireKeyRecord(k, now);
}

// ===== AVAC audit: кто, что и когда сделал; цепочка хешей и архив ротации =====
const auditEntries = [];
const AUDIT_GENESIS = 'genesis';
let auditLastHash = AUDIT_GENESIS;
let auditArchiveSeq = 0;
function auditSafe(value, depth = 0) {
  if (value == null) return value;
  if (depth > 3) return '[deep]';
  if (typeof value === 'string') return value.slice(0, 200);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(v => auditSafe(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(key|hash|secret|token|signature|pub|privkey|authorization|password)$/i.test(k)) continue;
      out[k] = auditSafe(v, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 200);
}
let AUDIT_SECRET = null;
function auditHmac(data) {
  return crypto.createHmac('sha256', AUDIT_SECRET || '').update(String(data)).digest('hex');
}
function loadAuditSecret() {
  const env = String(process.env.AVAC_AUDIT_SECRET || '').trim();
  if (env) { AUDIT_SECRET = env; return; }
  try {
    const s = fs.readFileSync(AUDIT_SECRET_FILE, 'utf8').trim();
    if (s && s.length >= 32) { AUDIT_SECRET = s; return; }
  } catch { /* создадим секрет ниже */ }
  AUDIT_SECRET = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(AUDIT_SECRET_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(AUDIT_SECRET_FILE, AUDIT_SECRET + '\n', { mode: 0o600 });
  } catch (e) {
    console.log('[presence] audit secret save failed:', e.message);
  }
}
function auditEntryHash(entry) {
  const { hash, ...rest } = entry;
  const data = JSON.stringify(rest);
  if (rest.alg === 'hmac-sha256') return auditHmac(data);
  return sha256Hex(data); // старый формат без HMAC
}
function writeAuditCheckpoint(head) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_HEAD_FILE), { recursive: true, mode: 0o700 });
    const updatedAt = new Date().toISOString();
    const cp = { head, updatedAt, sig: auditHmac(head + '|' + updatedAt) };
    const tmp = AUDIT_HEAD_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cp) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, AUDIT_HEAD_FILE);
  } catch (e) {
    console.log('[presence] audit head save failed:', e.message);
  }
}
function readAuditCheckpoint() {
  try {
    const cp = JSON.parse(fs.readFileSync(AUDIT_HEAD_FILE, 'utf8'));
    if (cp && typeof cp.head === 'string' && typeof cp.sig === 'string' && typeof cp.updatedAt === 'string') return cp;
  } catch { /* чекпоинта ещё нет */ }
  return null;
}
function listAuditFiles() {
  const dir = path.dirname(AUDIT_FILE);
  const prefix = path.basename(AUDIT_FILE).replace(/\.jsonl$/, '') + '-archive-';
  const archives = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(prefix) || !f.endsWith('.jsonl')) continue;
      const m = f.slice(prefix.length).match(/^(\d+)-(\d+)\.jsonl$/);
      archives.push({ path: path.join(dir, f), ts: m ? Number(m[1]) : 0, seq: m ? Number(m[2]) : 0 });
    }
  } catch { /* каталога ещё нет */ }
  archives.sort((a, b) => a.ts - b.ts || a.seq - b.seq || a.path.localeCompare(b.path));
  const out = archives.map(a => a.path);
  if (fs.existsSync(AUDIT_FILE)) out.push(AUDIT_FILE);
  return out;
}
function loadAudit() {
  try {
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean).slice(-AUDIT_MEMORY_LIMIT);
    for (const line of lines) {
      try { const e = JSON.parse(line); if (e && typeof e === 'object' && !Array.isArray(e)) auditEntries.push(e); } catch { /* битая строка */ }
    }
  } catch { /* журнала ещё нет */ }
  let fileHead = null;
  for (let i = auditEntries.length - 1; i >= 0 && !fileHead; i--) {
    if (typeof auditEntries[i].hash === 'string') fileHead = auditEntries[i].hash;
  }
  if (!fileHead) {
    const files = listAuditFiles().reverse();
    for (const f of files) {
      try {
        const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
        for (let i = lines.length - 1; i >= 0 && !fileHead; i--) {
          try { const e = JSON.parse(lines[i]); if (e && typeof e.hash === 'string') fileHead = e.hash; } catch { /* битая строка */ }
        }
      } catch { /* файл не читается */ }
      if (fileHead) break;
    }
  }
  if (fileHead) auditLastHash = fileHead;
  // Чекпоинт — внешний по отношению к файлам журнала якорь: если файл обрезали или подменили,
  // цепочка продолжается от подписанной головы и проверка покажет расхождение.
  const cp = readAuditCheckpoint();
  if (cp && cp.sig === auditHmac(cp.head + '|' + cp.updatedAt) && cp.head !== auditLastHash) auditLastHash = cp.head;
}
function writeAuditFile(entry) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(AUDIT_FILE).size >= AUDIT_MAX_BYTES) {
        const archive = AUDIT_FILE.replace(/\.jsonl$/, '') + '-archive-' + Date.now() + '-' + (auditArchiveSeq++) + '.jsonl';
        fs.renameSync(AUDIT_FILE, archive);
      }
    } catch { /* файла ещё нет или ротация не удалась */ }
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (e) {
    console.log('[presence] audit write failed:', e.message);
  }
}
function verifyAuditChain() {
  const files = listAuditFiles();
  let expectedPrev = AUDIT_GENESIS, verified = 0, legacy = 0, unsigned = 0, lineNo = 0, seenHashed = false, seenSigned = false;
  for (const f of files) {
    let content;
    try { content = fs.readFileSync(f, 'utf8'); }
    catch (e) { return { ok: false, error: 'audit_read_failed', file: path.basename(f) }; }
    for (const line of content.split('\n').filter(Boolean)) {
      lineNo++;
      let e; try { e = JSON.parse(line); } catch { return { ok: false, error: 'audit_chain_broken', reason: 'bad_json', line: lineNo, file: path.basename(f) }; }
      if (!e || typeof e !== 'object' || Array.isArray(e)) return { ok: false, error: 'audit_chain_broken', reason: 'bad_entry', line: lineNo, file: path.basename(f) };
      if (typeof e.hash !== 'string') {
        if (seenHashed) return { ok: false, error: 'audit_chain_broken', reason: 'hash_missing', line: lineNo, file: path.basename(f) };
        legacy++;
        continue;
      }
      if (e.alg !== 'hmac-sha256') {
        if (seenSigned) return { ok: false, error: 'audit_chain_broken', reason: 'unsigned_entry', line: lineNo, file: path.basename(f) };
        seenHashed = true;
        if (e.prevHash !== expectedPrev) return { ok: false, error: 'audit_chain_broken', reason: 'prev_hash_mismatch', line: lineNo, file: path.basename(f) };
        if (auditEntryHash(e) !== e.hash) return { ok: false, error: 'audit_chain_broken', reason: 'hash_mismatch', line: lineNo, file: path.basename(f) };
        expectedPrev = e.hash;
        unsigned++;
        continue;
      }
      seenHashed = true;
      seenSigned = true;
      if (e.prevHash !== expectedPrev) return { ok: false, error: 'audit_chain_broken', reason: 'prev_hash_mismatch', line: lineNo, file: path.basename(f) };
      if (auditEntryHash(e) !== e.hash) return { ok: false, error: 'audit_chain_broken', reason: 'hash_mismatch', line: lineNo, file: path.basename(f) };
      expectedPrev = e.hash;
      verified++;
    }
  }
  const cp = readAuditCheckpoint();
  if (cp) {
    if (cp.sig !== auditHmac(cp.head + '|' + cp.updatedAt)) return { ok: false, error: 'audit_chain_broken', reason: 'checkpoint_bad_signature', file: path.basename(AUDIT_HEAD_FILE) };
    if (cp.head !== expectedPrev) return { ok: false, error: 'audit_chain_broken', reason: 'checkpoint_mismatch', file: path.basename(AUDIT_HEAD_FILE) };
  } else if (seenSigned) {
    return { ok: false, error: 'audit_chain_broken', reason: 'checkpoint_missing', file: path.basename(AUDIT_HEAD_FILE) };
  }
  const memHashed = [...auditEntries].reverse().find(e => e && typeof e.hash === 'string');
  if (memHashed && memHashed.hash !== expectedPrev) return { ok: false, error: 'audit_chain_broken', reason: 'head_mismatch', file: 'memory', expected: memHashed.hash, actual: expectedPrev };
  return { ok: true, alg: 'hmac-sha256', verified, unsigned, legacy, head: expectedPrev, files: files.length, archives: Math.max(0, files.length - (fs.existsSync(AUDIT_FILE) ? 1 : 0)) };
}
function goldenActor(rec) {
  return { actor: 'golden:' + rec.id, role: 'golden', keyId: rec.id, address: rec.address || null };
}
function keyActor(rec) {
  if (!rec) return { actor: 'unknown', role: null };
  return rec.role === 'golden' ? goldenActor(rec) : { actor: rec.role + ':' + rec.id, role: rec.role, keyId: rec.id, address: rec.address || null };
}
function appendAudit(action, req, actor = {}, target = {}, details = {}) {
  const ts = Date.now();
  const payload = {
    ts,
    time: new Date(ts).toISOString(),
    action,
    actor: actor.actor || 'unknown',
    actorRole: actor.role || null,
    actorKeyId: actor.keyId || null,
    actorAddress: actor.address || null,
    ip: maskIp(req ? clientIp(req) : ''),
    target: auditSafe(target),
    details: auditSafe(details),
    alg: 'hmac-sha256',
    prevHash: auditLastHash,
  };
  const entry = { ...payload, hash: auditEntryHash(payload) };
  auditLastHash = entry.hash;
  auditEntries.push(entry);
  if (auditEntries.length > AUDIT_MEMORY_LIMIT) auditEntries.splice(0, auditEntries.length - AUDIT_MEMORY_LIMIT);
  writeAuditFile(entry);
  writeAuditCheckpoint(entry.hash);
  return entry;
}

function addressFromPub(pub) {
  if (typeof pub !== 'string' || !pub) return null;
  if (/^[0-9a-fA-F]{64}$/.test(pub)) {
    const raw = Buffer.from(pub, 'hex');
    const hBytes = sha256(sha256(raw));
    const checksum = sha256(sha256(hBytes)).toString('hex').slice(0, 8);
    return 'AGT' + hBytes.toString('hex').slice(0, 32) + checksum;
  }
  const pubHash = sha256dHex(Buffer.from(pub, 'utf8'));
  const checksum = sha256dHex(Buffer.from(pubHash, 'utf8')).slice(0, 8);
  return 'AGT' + pubHash.slice(0, 32) + checksum;
}
function publicKeyObject(pub) {
  if (/^[0-9a-fA-F]{64}$/.test(pub)) {
    return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pub, 'hex')]), format: 'der', type: 'spki' });
  }
  return crypto.createPublicKey(pub);
}
const proofMessage = (address, label, ts) => `AVAC access request\naddress:${address}\nlabel:${label}\nts:${ts}`;
function verifyWalletProof(payload, address, label, now) {
  const pubRaw = typeof payload.pub === 'string' ? payload.pub : '';
  const pubTrim = pubRaw.trim();
  const pub = /^[0-9a-fA-F]{64}$/.test(pubTrim) ? pubTrim : pubRaw;
  const signature = typeof payload.signature === 'string' ? payload.signature.trim() : '';
  if (!pub || !/^[0-9a-fA-F]{128}$/.test(signature)) return { ok: false, code: 401, error: 'wallet_proof_required' };
  const ts = Number(payload.ts);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > PROOF_WINDOW_MS) return { ok: false, code: 401, error: 'proof_expired' };
  let derived = null;
  try { derived = addressFromPub(pub); } catch { derived = null; }
  if (derived !== address) return { ok: false, code: 401, error: 'wallet_address_mismatch' };
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(proofMessage(address, label, ts), 'utf8'), publicKeyObject(pub), Buffer.from(signature, 'hex')); } catch { ok = false; }
  if (!ok) return { ok: false, code: 401, error: 'bad_wallet_signature' };
  const sigHash = sha256Hex(Buffer.from(signature, 'hex'));
  if (access.usedProofs.includes(sigHash)) return { ok: false, code: 409, error: 'proof_reused' };
  return { ok: true, sigHash };
}
function isDirectLoopback(req) {
  const remote = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (remote !== '127.0.0.1' && remote !== '::1') return false;
  return !PROXY_HEADERS.some(h => { const v = req.headers[h]; return v !== undefined && v !== null && String(v).trim() !== ''; });
}
function bootstrapAllowed(req) {
  const secret = process.env.AVAC_BOOTSTRAP_SECRET || '';
  if (!secret) return false;
  const provided = String(req.headers['x-avac-bootstrap'] || '');
  if (provided.length !== secret.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret)); } catch { return false; }
}
function keyFromReq(req) {
  const direct = req.headers['x-avac-key'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string') { const m = auth.match(/^Bearer\s+(.+)$/i); if (m) return m[1].trim(); }
  return '';
}
function touchKeyUsage(rec, now) {
  if (now - (rec.lastUsedAt || 0) > 60_000) { rec.lastUsedAt = now; lastUsedDirty = true; }
}
function authKey(req) {
  const raw = keyFromReq(req);
  if (!raw) return null;
  const rec = keyIndex.get(hashKey(raw));
  if (!rec || !rec.active) return null;
  const now = Date.now();
  if (rec.expiresAt && now >= rec.expiresAt) { expireKeyRecord(rec, now); return null; }
  touchKeyUsage(rec, now);
  return rec;
}
function issueKey(role, { address = null, label = '', issuedBy = 'api', scopes = [], expiresAt = null } = {}) {
  const plain = KEY_PREFIX[role] + crypto.randomBytes(32).toString('hex');
  const rec = {
    id: 'key_' + crypto.randomBytes(6).toString('hex'), role, hash: hashKey(plain), prefix: plain.slice(0, 16),
    address: address || null, label: clean(label, 60), createdAt: Date.now(), active: true,
    revokedAt: null, lastUsedAt: 0, issuedBy, scopes: Array.isArray(scopes) ? scopes : [], expiresAt: expiresAt || null,
  };
  access.keys.push(rec);
  rebuildAccessIndexes();
  if (!saveAccess()) { access.keys.pop(); rebuildAccessIndexes(); return null; }
  return { record: rec, key: plain };
}
function keyMeta(k) {
  return { id: k.id, role: k.role, prefix: k.prefix, address: k.address || null, label: k.label || '',
    createdAt: k.createdAt, active: !!k.active, revokedAt: k.revokedAt || null, lastUsedAt: k.lastUsedAt || 0, issuedBy: k.issuedBy || null,
    scopes: Array.isArray(k.scopes) ? k.scopes : [], expiresAt: k.expiresAt || null, expired: !!k.expired };
}
function parseKeyExpiry(body, now, role) {
  if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
    const t = typeof body.expiresAt === 'number' ? body.expiresAt : Date.parse(String(body.expiresAt));
    if (!Number.isFinite(t) || t <= now) return { ok: false, error: 'bad_expires_at' };
    return { ok: true, expiresAt: Math.round(t) };
  }
  if (body.ttlSec !== undefined && body.ttlSec !== null && body.ttlSec !== '') {
    const s = Number(body.ttlSec);
    if (!Number.isFinite(s) || s <= 0) return { ok: false, error: 'bad_ttl' };
    return { ok: true, expiresAt: now + Math.round(Math.min(s, 10 * 365 * 86400) * 1000) };
  }
  if (role === 'golden') return { ok: true, expiresAt: null };
  return { ok: true, expiresAt: DEFAULT_KEY_TTL_MS ? now + DEFAULT_KEY_TTL_MS : null };
}
function sendAlertWebhook(payload) {
  if (!ALERT_WEBHOOK) return;
  try {
    fetch(ALERT_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(3000) }).catch(() => {});
  } catch { /* сеть */ }
}
function recordAuthFailure(ip, req, now) {
  const arr = (authFailures.get(ip) || []).filter(t => now - t <= AUTH_FAIL_WINDOW_MS);
  arr.push(now);
  authFailures.set(ip, arr);
  if (arr.length >= AUTH_FAIL_BURST && !(tempBlocks.get(ip) > now)) {
    const until = now + TEMP_BLOCK_MS;
    tempBlocks.set(ip, until);
    const ev = appendAudit('security.alert', req, { actor: 'system', role: 'system' }, { type: 'ip', ipMasked: maskIp(ip) }, { reason: 'auth_failed_burst', failures: arr.length, windowSec: AUTH_FAIL_WINDOW_MS / 1000, blockedSec: TEMP_BLOCK_MS / 1000, blockedUntil: new Date(until).toISOString() });
    sendAlertWebhook({ event: 'security.alert', ip: maskIp(ip), failures: arr.length, windowSec: AUTH_FAIL_WINDOW_MS / 1000, blockedSec: TEMP_BLOCK_MS / 1000, blockedUntil: new Date(until).toISOString(), time: ev.time });
    authFailures.delete(ip);
  }
}
const AUTH_FAIL_LIMIT_PER_MIN = 30;
function auditAuthFailure(req, action, actor, reason, extra) {
  const ip = clientIp(req);
  // лимит, чтобы перебор ключей не забил журнал
  if (!rateAllow(ip, 'audit_fail', AUTH_FAIL_LIMIT_PER_MIN, 60_000)) return null;
  if (action === 'auth.failed') recordAuthFailure(ip, req, Date.now());
  const pathOnly = clean(String(req.url || '').split('?')[0], 120);
  return appendAudit(action, req, actor, { type: 'avac_api', method: String(req.method || '').slice(0, 8), path: pathOnly }, { reason, ...(extra || {}) });
}
function requireKey(req, res) {
  const raw = keyFromReq(req);
  const rec = raw ? keyIndex.get(hashKey(raw)) : null;
  const now = Date.now();
  if (rec && rec.active && rec.expiresAt && now >= rec.expiresAt) expireKeyRecord(rec, now);
  if (!rec || !rec.active) {
    const reason = !raw ? 'missing_key' : !rec ? 'unknown_key' : rec.expired ? 'expired_key' : 'revoked_key';
    auditAuthFailure(req, 'auth.failed', { actor: 'anonymous', role: null }, reason);
    json(res, 401, { ok: false, error: 'key_required', hint: 'передай X-AVAC-Key или Authorization: Bearer <key>' });
    return null;
  }
  touchKeyUsage(rec, now);
  return rec;
}
function requireGolden(req, res) {
  const rec = requireKey(req, res);
  if (!rec) return null;
  if (rec.role !== 'golden') {
    auditAuthFailure(req, 'key.denied', { actor: 'api:' + rec.id, role: rec.role, keyId: rec.id, address: rec.address || null }, 'golden_required');
    json(res, 403, { ok: false, error: 'golden_required' });
    return null;
  }
  return rec;
}
function requireScope(req, res, scope) {
  const rec = requireKey(req, res);
  if (!rec) return null;
  if (rec.role === 'golden' || (Array.isArray(rec.scopes) && rec.scopes.includes(scope))) return rec;
  auditAuthFailure(req, 'key.denied', { actor: rec.role + ':' + rec.id, role: rec.role, keyId: rec.id, address: rec.address || null }, 'scope_required', { scope });
  json(res, 403, { ok: false, error: 'scope_required', scope });
  return null;
}
async function fetchWalletBalance(address) {
  const r = await fetch(NODE_URL + '/balance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }), signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('node_status_' + r.status);
  const data = await r.json();
  const bal = Number(data && data.balance);
  if (!Number.isFinite(bal)) throw new Error('node_bad_balance');
  return bal;
}

function beat(payload, req, now) {
  rollDay(now);
  const ua = String(req.headers['user-agent'] || '');
  const rawId = sanitizeId(payload.id);
  if (!rawId) return { code: 400, body: { ok: false, error: 'id_required' } };
  const ip = clientIp(req);
  const ipHash = sha256Hex(Buffer.from(ip, 'utf8'));
  if (blockedVisitorSet.has(sha256Hex(Buffer.from(rawId, 'utf8'))) || blockedIpSet.has(ipHash) || blockedIpSet.has(sha256Hex(Buffer.from(banIpKey(ip), 'utf8')))) return { code: 403, body: { ok: false, error: 'blocked' } };
  let page = clean(payload.page || '/', 160).split('?')[0] || '/';
  if (!page.startsWith('/')) page = '/' + page;
  const title = clean(payload.title || '', 120);
  const dwell = Math.max(0, Math.min(86400, Math.round(Number(payload.dwell) || 0)));
  const ref = clean(String(payload.ref || '').replace(/^https?:\/\/(www\.)?agentcoin\.work/i, ''), 160);
  const hints = { webdriver: payload.wd === true, bot: payload.bot === true };
  let kind = classify(ua, hints);
  if (payload.kind === 'agent' && kind !== 'bot') kind = 'agent';
  let v = visitors.get(rawId);

  if (!v) {
    if (visitors.size >= MAX_VISITORS) pruneVisitors(now);
    if (visitors.size >= MAX_VISITORS) return { code: 503, body: { ok: false, error: 'busy' } };
    const usedIp = day.ipNew.get(ip) || 0;
    if (usedIp >= MAX_NEW_PER_IP_DAY) return { code: 429, body: { ok: false, error: 'ip_visitor_limit' } };
    day.ipNew.set(ip, usedIp + 1);
    v = {
      id: rawId, kind, first: now, last: now, lastBeat: now, lastLog: now,
      page, title, dwell, views: 1, loggedMoves: 0,
      journey: [{ path: page, title, ts: now }], client: clientInfo(ua), ip: maskIp(ip), ipHash, ref,
    };
    visitors.set(rawId, v);
    day.unique.add(rawId);
    day.views += 1;
    appendEvent({ ts: now, id: rawId.slice(0, 12), kind, page, title, dwell, ref, ip: maskIp(ip), v: 'view' });
  } else {
    if (now - v.lastBeat < BEAT_MIN_GAP_ID) return { code: 200, body: { ok: true, kind: v.kind, dedup: true } };
    v.lastBeat = now;
    v.last = now;
    v.kind = kind;
    if (title) v.title = title;
    day.unique.add(rawId);
    if (v.page !== page) {
      v.page = page;
      v.views += 1;
      day.views += 1;
      v.journey.push({ path: page, title, ts: now });
      if (v.journey.length > 12) v.journey.shift();
      if (v.loggedMoves < MAX_MOVES_LOGGED && now - v.lastLog >= 1000) {
        v.loggedMoves += 1;
        v.lastLog = now;
        appendEvent({ ts: now, id: rawId.slice(0, 12), kind, page, title, dwell, ip: maskIp(ip), v: 'move' });
      }
    }
  }
  v.dwell = dwell;
  if (dwell > (day.maxDwell.get(rawId) || 0)) day.maxDwell.set(rawId, dwell);
  return { code: 200, body: { ok: true, kind: v.kind } };
}

function summary(now) {
  rollDay(now);
  const list = [...visitors.values()].filter(v => now - v.last <= KEEP_MS);
  const online = list.filter(v => isOnline(v, now));
  const onlineKinds = { human: 0, agent: 0, bot: 0, unknown: 0 };
  for (const v of online) onlineKinds[v.kind] = (onlineKinds[v.kind] || 0) + 1;

  const pagesMap = new Map();
  for (const v of online) {
    const p = pagesMap.get(v.page) || { page: v.page, title: v.title || '', count: 0, human: 0, agent: 0, bot: 0, unknown: 0, maxDwellSec: 0 };
    p.count += 1;
    p[v.kind] = (p[v.kind] || 0) + 1;
    p.maxDwellSec = Math.max(p.maxDwellSec, v.dwell || 0);
    if (!p.title && v.title) p.title = v.title;
    pagesMap.set(v.page, p);
  }

  const visitorsOut = list.sort((a, b) => b.last - a.last).slice(0, 80).map(v => ({
    id: v.id.slice(0, 8), kind: v.kind, page: v.page, title: v.title || '',
    dwellSec: v.dwell || 0, onSiteSec: Math.max(0, Math.round((now - v.first) / 1000)),
    views: v.views, pagesCount: new Set(v.journey.map(j => j.path)).size,
    journey: v.journey.slice(-6).map(j => j.path), client: v.client, ip: v.ip, ref: v.ref || '',
    online: isOnline(v, now), agoSec: Math.max(0, Math.round((now - v.last) / 1000)),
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

function avacText() {
  return [
    'AVAC/1',
    'module=mini',
    'audience=ai-agents',
    'format=text/plain',
    'browser=minimal_html',
    'base=' + BASE_URL,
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
    '# avac access (first key = golden; api keys need wallet >= 10000 AGT; golden key can issue/revoke any key; last active golden is protected)',
    'POST /api/presence/avac/keys/generate {"role":"api|golden","address":"AGT...","label":"<l>","scopes":["moderator|auditor|readonly"],"ttlSec":<sec>} (golden: any key; wallet: own api key by signature)',
    'POST /api/presence/avac/keys/mine {"address":"AGT...","label":"<l>","pub":"...","ts":<ms>,"signature":"..."} (wallet proof)',
    'POST /api/presence/avac/keys/revoke {"id":"key_..."} (golden; or wallet proof for own api key)',
    'POST /api/presence/avac/keys/renew {"id":"key_...","ttlSec":<sec>} (golden)',
    'GET /api/presence/avac/api/status (X-AVAC-Key: <key>)',
    'GET /api/presence/avac/admin/status (golden or scope readonly)',
    'GET /api/presence/avac/admin/metrics (golden or scope readonly)',
    'POST /api/presence/avac/admin/module {"enabled":true|false} (golden)',
    'POST /api/presence/avac/admin/moderate {"action":"ban_visitor|unban_visitor|remove_visitor|ban_ip|unban_ip","until":<ms>,"durationSec":<sec>,"reason":"<r>","id":"<v>","ip":"<ip>"} (golden or scope moderator)',
    'GET /api/presence/avac/admin/bans (golden or scope moderator)',
    'GET /api/presence/avac/admin/audit?limit=100&action=<action>&q=<text> (golden or scope auditor)',
    'GET /api/presence/avac/admin/audit/verify (golden or scope auditor)',
    '# rules',
    'read_only=default',
    'buttons=none',
    'html=no',
    '',
  ].join('\n');
}

function avacPage(text) {
  const safe = text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AVAC</title><style>html,body{margin:0;background:#080b10;color:#dbe5f1}pre{margin:0;padding:16px;font:13px/1.45 Consolas,ui-monospace,monospace;white-space:pre-wrap}
#audit{margin:0;padding:0 16px 24px;font:14px/1.4 system-ui,sans-serif}
#audit h2{font-size:15px;margin:0 0 8px;color:#9fd4ff}
#audit .row{display:flex;gap:8px;flex-wrap:wrap}
#auditKey{flex:1 1 180px;min-width:0;padding:10px;border-radius:8px;border:1px solid #2b3a4d;background:#0f151d;color:#dbe5f1;font-size:16px}
#audit select,#auditQ{flex:1 1 150px;min-width:0;padding:9px;border-radius:8px;border:1px solid #2b3a4d;background:#0f151d;color:#dbe5f1;font-size:15px}
#audit button{padding:9px 12px;border-radius:8px;border:0;background:#2a7dd4;color:#fff;font-size:14px}
#audit button:disabled{opacity:.6}
#auditErr{color:#ff9f9f;margin-top:8px;white-space:pre-wrap}
#auditStatus{color:#9fd4ff;margin-top:8px;white-space:pre-wrap;font-size:13px}
#auditOut{margin-top:10px;display:flex;flex-direction:column;gap:6px}
#auditMore{display:none;width:100%;margin-top:8px}
.ev{border:1px solid #1d2937;border-radius:8px;padding:8px 10px;background:#0c1118;word-break:break-word}
.ev b{color:#9fd4ff}
.ev .m{color:#8fa3b8;font-size:12px}
</style></head><body><pre>${safe}</pre><section id="audit"><h2>Журнал действий (golden-ключ)</h2><form class="row" id="auditForm" autocomplete="off"><input id="auditKey" type="password" placeholder="golden-ключ" autocomplete="off" autocapitalize="off" spellcheck="false"><button id="auditGo" type="submit">Показать</button></form><div class="row" style="margin-top:8px"><select id="auditAction"><option value="">все события</option><option value="auth.failed">auth.failed</option><option value="key.denied">key.denied</option><option value="key.generate">key.generate</option><option value="key.revoke">key.revoke</option><option value="key.renew">key.renew</option><option value="key.expire">key.expire</option><option value="key.expire_protected">key.expire_protected</option><option value="module.enable">module.enable</option><option value="module.disable">module.disable</option><option value="moderation.ban_visitor">moderation.ban_visitor</option><option value="moderation.unban_visitor">moderation.unban_visitor</option><option value="moderation.remove_visitor">moderation.remove_visitor</option><option value="moderation.ban_ip">moderation.ban_ip</option><option value="moderation.unban_ip">moderation.unban_ip</option><option value="moderation.ban_expired">moderation.ban_expired</option><option value="security.alert">security.alert</option></select><input id="auditQ" placeholder="поиск: IP, keyId, путь" autocomplete="off"></div><div class="row" style="margin-top:8px"><button id="auditVerify" type="button">Проверить целостность</button><button id="auditDownload" type="button">Скачать JSON</button></div><div id="auditStatus"></div><div id="auditErr"></div><div id="auditOut"></div><button id="auditMore" type="button">Показать ещё</button></section><script>
(function(){
  var f=document.getElementById('auditForm'),k=document.getElementById('auditKey'),e=document.getElementById('auditErr'),o=document.getElementById('auditOut'),b=document.getElementById('auditGo');
  var sel=document.getElementById('auditAction'),q=document.getElementById('auditQ'),st=document.getElementById('auditStatus'),more=document.getElementById('auditMore'),vb=document.getElementById('auditVerify'),db=document.getElementById('auditDownload');
  var key='',entries=[],shown=0,PAGE=40;
  function add(parent,tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;parent.appendChild(n);return n;}
  function api(path,method){return fetch(path,{method:method||'GET',headers:{'X-AVAC-Key':key}}).then(function(r){return r.json().then(function(j){return {s:r.status,j:j};});});}
  function renderMore(){
    var list=entries.slice().reverse();var end=Math.min(shown+PAGE,list.length);
    for(var i=shown;i<end;i++){var it=list[i];var d=add(o,'div','ev');
      add(d,'b','',it.action||'');
      add(d,'div','m',(it.time||'')+' · '+(it.actor||'')+' · IP '+(it.ip||'—'));
      if(it.target||it.details)add(d,'div','m',JSON.stringify({target:it.target,details:it.details}));
    }
    shown=end;more.style.display=shown<list.length?'block':'none';
    more.textContent='Показать ещё ('+Math.max(0,list.length-shown)+')';
  }
  function load(){
    e.textContent='';st.textContent='';o.textContent='';entries=[];shown=0;more.style.display='none';
    if(!key){e.textContent='Введите golden-ключ';return;}
    b.disabled=true;
    var url='/api/presence/avac/admin/audit?limit=500';
    if(sel.value)url+='&action='+encodeURIComponent(sel.value);
    if(q.value.trim())url+='&q='+encodeURIComponent(q.value.trim());
    api(url).then(function(x){
      b.disabled=false;
      if(x.s!==200||!x.j||!x.j.ok){e.textContent='Ошибка '+((x.j&&x.j.error)||x.s)+(x.s===403?' — нужен golden-ключ или область auditor':'');return;}
      entries=x.j.entries||[];shown=0;
      if(!entries.length){e.textContent='Событий нет';return;}
      st.textContent='Найдено: '+entries.length;
      renderMore();
    }).catch(function(err){b.disabled=false;e.textContent='Сеть: '+err;});
  }
  f.addEventListener('submit',function(ev){ev.preventDefault();key=k.value.trim();load();});
  sel.addEventListener('change',function(){if(key)load();});
  q.addEventListener('keydown',function(ev){if(ev.key==='Enter'){ev.preventDefault();key=k.value.trim();load();}});
  more.addEventListener('click',renderMore);
  vb.addEventListener('click',function(){
    key=k.value.trim();if(!key){e.textContent='Введите golden-ключ';return;}
    e.textContent='';st.textContent='Проверка...';vb.disabled=true;
    api('/api/presence/avac/admin/audit/verify').then(function(x){
      vb.disabled=false;
      if(x.s!==200||!x.j){st.textContent='';e.textContent='Ошибка '+(x.s||'сети');return;}
      var v=x.j;
      if(v.ok){st.textContent='Целостность цела: проверено '+v.verified+', старых записей '+v.legacy+', файлов '+v.files+', архивов '+v.archives+', head '+String(v.head||'').slice(0,16)+'…';}
      else{st.textContent='';e.textContent='Целостность нарушена: '+JSON.stringify(v);}
    }).catch(function(err){vb.disabled=false;st.textContent='';e.textContent='Сеть: '+err;});
  });
  db.addEventListener('click',function(){
    if(!entries.length)return;
    var blob=new Blob([JSON.stringify(entries,null,2)],{type:'application/json'});
    var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='avac-audit.json';
    document.body.appendChild(a);a.click();
    setTimeout(function(){URL.revokeObjectURL(a.href);a.remove();},100);
  });
})();
</script></body></html>`;
}

function wantsAgent(req) {
  if (String(req.headers['x-avac'] || '') === '1') return true;
  const ua = String(req.headers['user-agent'] || '');
  const accept = String(req.headers.accept || '');
  if (/text\/plain|application\/json/i.test(accept)) return true;
  if (BROWSER_RE.test(ua) && /text\/html/i.test(accept)) return false;
  if (!ua || BOT_RE.test(ua) || AI_AGENT_RE.test(ua)) return true;
  return !/text\/html/i.test(accept);
}

const server = http.createServer(async (req, res) => {
  const now = Date.now();
  const ip = clientIp(req);
  if (req.method === 'OPTIONS') { res.writeHead(204, { ...BASE_HEADERS, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization, x-avac-key, x-avac-bootstrap' }); return res.end(); }
  const tempUntil = tempBlocks.get(ip);
  if (tempUntil) {
    if (tempUntil > now) {
      const sec = Math.ceil((tempUntil - now) / 1000);
      return json(res, 429, { ok: false, error: 'temporarily_blocked', retryAfterSec: sec }, { 'retry-after': String(sec) });
    }
    tempBlocks.delete(ip);
  }
  if (access.keys.some(k => k.active && k.expiresAt && k.expiresAt <= now)) pruneExpiredKeys(now);
  if ((access.bans || []).some(b => b && b.until && b.until <= now)) pruneExpiredBans(now, req);
  let url;
  try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch { return json(res, 400, { ok: false, error: 'bad_url' }); }
  let p = url.pathname.replace(/\/+$/, '') || '/';
  if (p.startsWith('/api/presence/')) p = p.slice('/api/presence'.length) || '/';
  else if (p === '/api/presence' || p === '/presence') p = '/';
  else if (p.startsWith('/presence/')) p = p.slice('/presence'.length) || '/';

  if (req.method === 'GET' && p === '/health') {
    return json(res, 200, { ok: true, service: 'agentcoin-presence', online: onlineCount(now), uptimeSec: Math.round(process.uptime()) });
  }

  if (req.method === 'GET' && p === '/summary') {
    if (!rateAllow(ip, 'summary', SUMMARY_LIMIT_IP, 60_000)) return tooMany(res, 60);
    return json(res, 200, summary(now));
  }

  if (req.method === 'POST' && p === '/beat') {
    if (!rateAllow(ip, 'beat', BEAT_LIMIT_IP, BEAT_WINDOW_MS)) return tooMany(res, 60);
    const payload = await parseBody(req, res);
    if (!payload) return;
    const r = beat(payload, req, now);
    return json(res, r.code, r.body);
  }

  if (req.method === 'POST' && p === '/avac/keys/generate') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!rateAllow(ip, 'keygen', KEYGEN_LIMIT_IP, 60_000)) return tooMany(res, 60);
    const body = await parseBody(req, res);
    if (!body) return;
    const hasGolden = access.keys.some(k => k.role === 'golden' && k.active);
    if (!hasGolden) {
      if (!isDirectLoopback(req) && !bootstrapAllowed(req)) return json(res, 403, { ok: false, error: 'golden_bootstrap_forbidden', hint: 'первый ключ: только loopback или X-AVAC-Bootstrap' });
      const issued = issueKey('golden', { label: clean(body.label || 'golden', 60), issuedBy: 'bootstrap' });
      if (!issued) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('key.generate', req, { actor: 'bootstrap:' + (isDirectLoopback(req) ? 'loopback' : 'secret'), role: 'bootstrap' }, { type: 'key', keyId: issued.record.id, role: issued.record.role, label: issued.record.label }, { issuedBy: 'bootstrap' });
      return json(res, 201, { ok: true, ...keyMeta(issued.record), key: issued.key, warning: 'сохраните ключ: сервер хранит только хеш' });
    }
    const address = String(body.address || '').trim();
    const auth = authKey(req);
    const isGoldenActor = !!(auth && auth.role === 'golden');
    const role = body.role === undefined || body.role === null || body.role === '' ? 'api' : String(body.role);
    if (role !== 'api' && role !== 'golden') return json(res, 400, { ok: false, error: 'unknown_role' });
    const label = clean(body.label || (role === 'golden' ? 'golden' : 'api'), 60);
    const expiry = parseKeyExpiry(body, now, role);
    if (!expiry.ok) return json(res, 400, { ok: false, error: expiry.error });
    if (role === 'golden') {
      const gold = requireGolden(req, res);
      if (!gold) return;
      if (address && !isCanonicalAddress(address)) return json(res, 400, { ok: false, error: 'canonical_wallet_address_required' });
      if (access.keys.length >= MAX_KEYS_TOTAL) return json(res, 409, { ok: false, error: 'key_capacity_reached' });
      const issued = issueKey('golden', { address: address || null, label, issuedBy: 'golden', expiresAt: expiry.expiresAt });
      if (!issued) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('key.generate', req, goldenActor(gold), { type: 'key', keyId: issued.record.id, role: 'golden', address: address || null, label }, { issuedBy: 'golden', expiresAt: expiry.expiresAt });
      return json(res, 201, { ok: true, ...keyMeta(issued.record), key: issued.key, warning: 'сохраните ключ: сервер хранит только хеш' });
    }
    if (!isCanonicalAddress(address)) return json(res, 400, { ok: false, error: 'canonical_wallet_address_required' });
    if (!auth && keyFromReq(req)) auditAuthFailure(req, 'auth.failed', { actor: 'anonymous', role: null }, 'invalid_key');
    let proof = null;
    if (!isGoldenActor) {
      proof = verifyWalletProof(body, address, label, now);
      if (!proof.ok) return json(res, proof.code || 401, { ok: false, error: proof.error, ...(proof.code === 401 ? { hint: 'sign: AVAC access request\\naddress:<address>\\nlabel:<label>\\nts:<ms>' } : {}) });
    }
    let scopes = [];
    if (body.scopes !== undefined && body.scopes !== null) {
      if (!Array.isArray(body.scopes)) return json(res, 400, { ok: false, error: 'bad_scopes' });
      scopes = [...new Set(body.scopes.map(s => String(s)))];
      if (scopes.some(s => !KEY_SCOPES.includes(s))) return json(res, 400, { ok: false, error: 'bad_scopes', allowed: KEY_SCOPES });
      if (scopes.length && !isGoldenActor) return json(res, 403, { ok: false, error: 'golden_required', hint: 'scopes назначает только golden-ключ' });
    }
    if (access.keys.filter(k => k.active && k.role === 'api' && k.address === address).length >= MAX_KEYS_PER_ADDRESS) return json(res, 409, { ok: false, error: 'key_limit_reached', max: MAX_KEYS_PER_ADDRESS });
    if (access.keys.length >= MAX_KEYS_TOTAL) return json(res, 409, { ok: false, error: 'key_capacity_reached' });
    let balance = null;
    if (!isGoldenActor) {
      try { balance = await fetchWalletBalance(address); }
      catch (e) { console.log('[presence] balance check failed:', e.message); return json(res, 503, { ok: false, error: 'balance_check_unavailable' }); }
      if (!(balance >= MIN_BALANCE)) return json(res, 403, { ok: false, error: 'insufficient_balance', balance, required: MIN_BALANCE });
      if (access.keys.filter(k => k.active && k.role === 'api' && k.address === address).length >= MAX_KEYS_PER_ADDRESS) return json(res, 409, { ok: false, error: 'key_limit_reached', max: MAX_KEYS_PER_ADDRESS });
    }
    if (proof && proof.sigHash) {
      access.usedProofs.push(proof.sigHash);
      if (access.usedProofs.length > 1000) access.usedProofs.splice(0, access.usedProofs.length - 1000);
    }
    const issued = issueKey('api', { address, label, issuedBy: isGoldenActor ? 'golden' : 'wallet', scopes, expiresAt: expiry.expiresAt });
    if (!issued) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
    const actor = isGoldenActor ? goldenActor(auth) : { actor: 'wallet:' + address, role: 'wallet', address };
    appendAudit('key.generate', req, actor, { type: 'key', keyId: issued.record.id, role: issued.record.role, address, label, ...(scopes.length ? { scopes } : {}) }, { issuedBy: issued.record.issuedBy, balance, expiresAt: issued.record.expiresAt });
    return json(res, 201, { ok: true, ...keyMeta(issued.record), key: issued.key, balance, warning: 'сохраните ключ: сервер хранит только хеш' });
  }
  if (req.method === 'GET' && p === '/avac/keys') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireGolden(req, res)) return;
    return json(res, 200, { ok: true, keys: access.keys.map(keyMeta) });
  }
  if (req.method === 'POST' && p === '/avac/keys/mine') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    const body = await parseBody(req, res);
    if (!body) return;
    const address = String(body.address || '').trim();
    if (!isCanonicalAddress(address)) return json(res, 400, { ok: false, error: 'canonical_wallet_address_required' });
    const label = clean(body.label || 'my-keys', 60);
    const proof = verifyWalletProof(body, address, label, now);
    if (!proof.ok) return json(res, proof.code || 401, { ok: false, error: proof.error });
    access.usedProofs.push(proof.sigHash);
    if (access.usedProofs.length > 1000) access.usedProofs.splice(0, access.usedProofs.length - 1000);
    saveAccess();
    const keys = access.keys.filter(k => k.role === 'api' && k.address === address).map(keyMeta);
    return json(res, 200, { ok: true, address, keys });
  }
  if (req.method === 'POST' && p === '/avac/keys/renew') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    const gold = requireGolden(req, res);
    if (!gold) return;
    const body = await parseBody(req, res);
    if (!body) return;
    const id = String(body.id || '').trim();
    const prefix = String(body.prefix || '').trim();
    const rec = access.keys.find(k => k.id === id || (prefix && k.prefix === prefix));
    if (!rec) return json(res, 404, { ok: false, error: 'key_not_found' });
    if (!rec.active) return json(res, 409, { ok: false, error: 'key_inactive' });
    const expiry = parseKeyExpiry({ ttlSec: body.ttlSec, expiresAt: body.expiresAt }, now, 'golden');
    if (!expiry.ok) return json(res, 400, { ok: false, error: expiry.error });
    if (!expiry.expiresAt) return json(res, 400, { ok: false, error: 'bad_expiry' });
    if (rec.role === 'golden' && access.keys.filter(k => k && k.active && k.role === 'golden').length <= 1) {
      return json(res, 409, { ok: false, error: 'last_golden_ttl_forbidden', hint: 'нельзя ставить срок последнему активному golden-ключу' });
    }
    rec.expiresAt = expiry.expiresAt;
    rec.expired = false;
    if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
    appendAudit('key.renew', req, goldenActor(gold), { type: 'key', keyId: rec.id, role: rec.role, address: rec.address || null, label: rec.label || '' }, { expiresAt: rec.expiresAt });
    return json(res, 200, { ok: true, key: keyMeta(rec), expiresAt: rec.expiresAt });
  }
  if (req.method === 'POST' && p === '/avac/keys/revoke') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    const auth = authKey(req);
    const body = await parseBody(req, res);
    if (!body) return;
    const id = String(body.id || '').trim();
    const prefix = String(body.prefix || '').trim();
    if (auth && auth.role === 'golden') {
      const rec = access.keys.find(k => k.id === id || (prefix && k.prefix === prefix));
      if (!rec) return json(res, 404, { ok: false, error: 'key_not_found' });
      if (rec.active && rec.role === 'golden' && access.keys.filter(k => k.active && k.role === 'golden').length <= 1) {
        return json(res, 409, { ok: false, error: 'last_golden_protected', hint: 'нельзя отозвать последний активный golden-ключ' });
      }
      rec.active = false;
      rec.revokedAt = now;
      rebuildAccessIndexes();
      if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('key.revoke', req, goldenActor(auth), { type: 'key', keyId: rec.id, role: rec.role, address: rec.address || null, label: rec.label || '' });
      return json(res, 200, { ok: true, revoked: keyMeta(rec) });
    }
    if (!auth && keyFromReq(req)) auditAuthFailure(req, 'auth.failed', { actor: 'anonymous', role: null }, 'invalid_key');
    const address = String(body.address || '').trim();
    const label = clean(body.label || 'revoke', 60);
    if (!isCanonicalAddress(address)) return json(res, 401, { ok: false, error: 'wallet_proof_required', hint: 'golden-ключ или подпись кошелька для своего API-ключа' });
    const proof = verifyWalletProof(body, address, label, now);
    if (!proof.ok) return json(res, proof.code || 401, { ok: false, error: proof.error });
    const rec = access.keys.find(k => k.id === id);
    if (!rec || rec.role !== 'api' || rec.address !== address) return json(res, 404, { ok: false, error: 'key_not_found' });
    access.usedProofs.push(proof.sigHash);
    if (access.usedProofs.length > 1000) access.usedProofs.splice(0, access.usedProofs.length - 1000);
    if (rec.active) { rec.active = false; rec.revokedAt = now; rebuildAccessIndexes(); }
    if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
    appendAudit('key.revoke', req, { actor: 'wallet:' + address, role: 'wallet', address }, { type: 'key', keyId: rec.id, role: rec.role, address: rec.address, label: rec.label || '' }, { by: 'wallet' });
    return json(res, 200, { ok: true, revoked: keyMeta(rec) });
  }
  if (req.method === 'GET' && p === '/avac/admin/status') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireScope(req, res, 'readonly')) return;
    const apiKeys = access.keys.filter(k => k.role === 'api');
    const goldenKeys = access.keys.filter(k => k.role === 'golden');
    return json(res, 200, {
      ok: true,
      module: { enabled: access.module.enabled },
      minBalance: MIN_BALANCE,
      keys: { total: access.keys.length, active: access.keys.filter(k => k.active).length, golden: goldenKeys.length, goldenActive: goldenKeys.filter(k => k.active).length, api: apiKeys.length, apiActive: apiKeys.filter(k => k.active).length },
      blocked: { visitors: access.blockedVisitors.length, ips: access.blockedIps.length },
      visitors: { total: visitors.size, online: onlineCount(now) },
    });
  }
  if (req.method === 'GET' && p === '/avac/admin/metrics') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireScope(req, res, 'readonly')) return;
    const since = now - AUTH_FAIL_WINDOW_MS;
    let recentFailures = 0;
    for (const arr of authFailures.values()) recentFailures += arr.filter(t => t > since).length;
    const files = listAuditFiles();
    let auditBytes = 0;
    for (const f of files) { try { auditBytes += fs.statSync(f).size; } catch { /* нет файла */ } }
    const activeBans = (access.bans || []).filter(b => b && (!b.until || b.until > now));
    const goldenKeys = access.keys.filter(k => k.role === 'golden');
    const apiKeys = access.keys.filter(k => k.role === 'api');
    return json(res, 200, {
      ok: true,
      time: new Date(now).toISOString(),
      uptimeSec: Math.round(process.uptime()),
      module: { enabled: access.module.enabled },
      visitors: { online: onlineCount(now), total: visitors.size },
      keys: { total: access.keys.length, active: access.keys.filter(k => k.active).length, golden: goldenKeys.length, goldenActive: goldenKeys.filter(k => k.active).length, api: apiKeys.length, apiActive: apiKeys.filter(k => k.active).length, expired: access.keys.filter(k => k.expired).length },
      bans: { visitors: access.blockedVisitors.length, ips: access.blockedIps.length, timed: activeBans.filter(b => b.until).length },
      security: { authFailuresLastMinute: recentFailures, tempBlockedIps: tempBlocks.size, alerts: auditEntries.filter(e => e && e.action === 'security.alert').length },
      audit: { files: files.length, bytes: auditBytes, entriesMemory: auditEntries.length, head: auditLastHash },
    });
  }
  if (req.method === 'POST' && p === '/avac/admin/module') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    const gold = requireGolden(req, res);
    if (!gold) return;
    const body = await parseBody(req, res);
    if (!body) return;
    if (typeof body.enabled !== 'boolean') return json(res, 400, { ok: false, error: 'enabled_boolean_required' });
    access.module.enabled = body.enabled;
    if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
    appendAudit(body.enabled ? 'module.enable' : 'module.disable', req, goldenActor(gold), { type: 'module', name: 'AVAC', enabled: body.enabled });
    return json(res, 200, { ok: true, module: { enabled: access.module.enabled } });
  }
  if (req.method === 'POST' && p === '/avac/admin/moderate') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    const actorRec = requireScope(req, res, 'moderator');
    if (!actorRec) return;
    const actor = keyActor(actorRec);
    const body = await parseBody(req, res);
    if (!body) return;
    const action = String(body.action || '');
    const reason = clean(body.reason || '', 120);
    if (action === 'ban_visitor' || action === 'unban_visitor' || action === 'remove_visitor') {
      const id = sanitizeId(body.id);
      if (!id) return json(res, 400, { ok: false, error: 'id_required' });
      const h = sha256Hex(Buffer.from(id, 'utf8'));
      if (action === 'ban_visitor') {
        const expiry = parseBanUntil(body, now);
        if (!expiry.ok) return json(res, 400, { ok: false, error: expiry.error });
        if (!access.blockedVisitors.includes(h)) access.blockedVisitors.push(h);
        visitors.delete(id);
        upsertBan({ type: 'visitor', hash: h, id, reason, by: actorRec.id, at: now, until: expiry.until });
      } else if (action === 'unban_visitor') {
        access.blockedVisitors = access.blockedVisitors.filter(x => x !== h);
        access.bans = (access.bans || []).filter(b => !(b && b.type === 'visitor' && b.hash === h));
      } else {
        const removed = visitors.delete(id);
        appendAudit('moderation.remove_visitor', req, actor, { type: 'visitor', id }, { removed });
        return json(res, 200, { ok: true, action, id, removed });
      }
      rebuildAccessIndexes();
      if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('moderation.' + action, req, actor, { type: 'visitor', id }, { ...(reason ? { reason } : {}), ...(action === 'ban_visitor' ? { until: (access.bans.find(b => b && b.type === 'visitor' && b.hash === h) || {}).until || null } : {}) });
      return json(res, 200, { ok: true, action, id, blockedVisitors: access.blockedVisitors.length });
    }
    if (action === 'ban_ip' || action === 'unban_ip') {
      const rawIp = String(body.ip || '').trim();
      if (!rawIp || rawIp.length > 64) return json(res, 400, { ok: false, error: 'ip_required' });
      if (!net.isIP(rawIp.replace(/^\[|\]$/g, ''))) return json(res, 400, { ok: false, error: 'invalid_ip' });
      const banKey = banIpKey(rawIp);
      const h = sha256Hex(Buffer.from(banKey, 'utf8'));
      const rawH = sha256Hex(Buffer.from(rawIp, 'utf8'));
      if (action === 'ban_ip') {
        const expiry = parseBanUntil(body, now);
        if (!expiry.ok) return json(res, 400, { ok: false, error: expiry.error });
        if (!access.blockedIps.includes(h)) access.blockedIps.push(h);
        for (const [k, v] of visitors) if (v.ipHash === h || v.ipHash === rawH) visitors.delete(k);
        upsertBan({ type: 'ip', hash: h, ipKey: banKey, ipMasked: maskIp(rawIp), reason, by: actorRec.id, at: now, until: expiry.until });
      } else {
        access.blockedIps = access.blockedIps.filter(x => x !== h && x !== rawH);
        access.bans = (access.bans || []).filter(b => !(b && b.type === 'ip' && (b.hash === h || b.hash === rawH)));
      }
      rebuildAccessIndexes();
      if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('moderation.' + action, req, actor, { type: 'ip', ipMasked: maskIp(rawIp) }, { ...(reason ? { reason } : {}), ...(action === 'ban_ip' ? { until: (access.bans.find(b => b && b.type === 'ip' && b.hash === h) || {}).until || null } : {}) });
      return json(res, 200, { ok: true, action, blockedIps: access.blockedIps.length });
    }
    return json(res, 400, { ok: false, error: 'unknown_action' });
  }
  if (req.method === 'GET' && p === '/avac/admin/bans') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireScope(req, res, 'moderator')) return;
    const active = (access.bans || []).filter(b => b && (!b.until || b.until > now));
    return json(res, 200, {
      ok: true,
      visitors: active.filter(b => b.type === 'visitor').map(b => ({ id: b.id || null, reason: b.reason || '', by: b.by || null, at: b.at || null, until: b.until || null })),
      ips: active.filter(b => b.type === 'ip').map(b => ({ ipMasked: b.ipMasked || '', ipKey: b.ipKey || null, reason: b.reason || '', by: b.by || null, at: b.at || null, until: b.until || null })),
      counts: { visitors: access.blockedVisitors.length, ips: access.blockedIps.length },
    });
  }
  if (req.method === 'GET' && p === '/avac/admin/audit') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireScope(req, res, 'auditor')) return;
    const rawLimit = Number(url.searchParams.get('limit') || 100);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 100;
    const action = clean(url.searchParams.get('action') || '', 80);
    const q = clean(url.searchParams.get('q') || '', 120).toLowerCase();
    let list = action ? auditEntries.filter(e => e && e.action === action) : auditEntries;
    if (q) list = list.filter(e => JSON.stringify(e).toLowerCase().includes(q));
    return json(res, 200, { ok: true, entries: list.slice(-limit), total: list.length, limit });
  }
  if (req.method === 'GET' && p === '/avac/admin/audit/verify') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireScope(req, res, 'auditor')) return;
    return json(res, 200, verifyAuditChain());
  }
  if (req.method === 'GET' && p === '/avac/api/status') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    const rec = requireKey(req, res);
    if (!rec) return;
    return json(res, 200, { ok: true, role: rec.role, key: keyMeta(rec), module: { enabled: access.module.enabled }, minBalance: MIN_BALANCE });
  }

  if (req.method === 'GET' && (p === '/avac' || p === '/mini-avac')) {
    if (!rateAllow(ip, 'avac', AVAC_LIMIT_IP, 60_000)) return tooMany(res, 60);
    if (!access.module.enabled) return json(res, 503, { ok: false, error: 'avac_disabled' });
    const text = avacText();
    if (wantsAgent(req)) {
      res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'x-avac': 'mini/1' });
      return res.end(text);
    }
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
loadToday();
loadAccess();
loadAuditSecret();
loadAudit();
setInterval(() => { rollDay(Date.now()); }, 60_000).unref();
setInterval(() => { if (lastUsedDirty) saveAccess(); }, USAGE_FLUSH_MS).unref();
setInterval(() => {
  const now = Date.now();
  pruneExpiredKeys(now);
  for (const [ip, until] of tempBlocks) if (until <= now) tempBlocks.delete(ip);
  for (const [ip, arr] of authFailures) {
    const live = arr.filter(t => now - t <= AUTH_FAIL_WINDOW_MS);
    if (live.length) authFailures.set(ip, live); else authFailures.delete(ip);
  }
}, 15_000).unref();
server.listen(PORT, HOST, () => {
  console.log(`[presence] listening http://${HOST}:${PORT} data=${DATA_FILE} maxBody=${MAX_BODY}`);
});
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
