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
const MAX_KEYS_PER_ADDRESS = 5;
const MAX_KEYS_TOTAL = 2000;
const PROOF_WINDOW_MS = 5 * 60_000;
const KEY_PREFIX = { golden: 'avac_gold_', api: 'avac_api_' };
const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'forwarded', 'x-via'];
const PROXY_SECRET = String(process.env.PRESENCE_PROXY_SECRET || '');
const PROXY_SECRET_HEADER = 'x-presence-proxy';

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
const access = { version: 1, module: { enabled: true }, keys: [], usedProofs: [], blockedVisitors: [], blockedIps: [] };
let keyIndex = new Map();
let blockedVisitorSet = new Set();
let blockedIpSet = new Set();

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
    return true;
  } catch (e) {
    console.log('[presence] access store save failed:', e.message);
    return false;
  }
}

// ===== AVAC audit: кто, что и когда сделал; без ключей, хешей и подписей =====
const auditEntries = [];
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
function loadAudit() {
  try {
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean).slice(-AUDIT_MEMORY_LIMIT);
    for (const line of lines) {
      try { const e = JSON.parse(line); if (e && typeof e === 'object' && !Array.isArray(e)) auditEntries.push(e); } catch { /* битая строка */ }
    }
  } catch { /* журнала ещё нет */ }
}
function writeAuditFile(entry) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(AUDIT_FILE).size >= AUDIT_MAX_BYTES) {
        fs.rmSync(AUDIT_FILE + '.1', { force: true });
        fs.renameSync(AUDIT_FILE, AUDIT_FILE + '.1');
      }
    } catch { /* файла ещё нет или ротация не удалась */ }
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (e) {
    console.log('[presence] audit write failed:', e.message);
  }
}
function goldenActor(rec) {
  return { actor: 'golden:' + rec.id, role: 'golden', keyId: rec.id, address: rec.address || null };
}
function appendAudit(action, req, actor = {}, target = {}, details = {}) {
  const ts = Date.now();
  const entry = {
    ts,
    time: new Date(ts).toISOString(),
    action,
    actor: actor.actor || 'unknown',
    actorRole: actor.role || null,
    actorKeyId: actor.keyId || null,
    actorAddress: actor.address || null,
    ip: maskIp(clientIp(req)),
    target: auditSafe(target),
    details: auditSafe(details),
  };
  auditEntries.push(entry);
  if (auditEntries.length > AUDIT_MEMORY_LIMIT) auditEntries.splice(0, auditEntries.length - AUDIT_MEMORY_LIMIT);
  writeAuditFile(entry);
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
function authKey(req) {
  const raw = keyFromReq(req);
  if (!raw) return null;
  const rec = keyIndex.get(hashKey(raw));
  if (!rec || !rec.active) return null;
  const now = Date.now();
  if (now - (rec.lastUsedAt || 0) > 60_000) rec.lastUsedAt = now;
  return rec;
}
function issueKey(role, { address = null, label = '', issuedBy = 'api' } = {}) {
  const plain = KEY_PREFIX[role] + crypto.randomBytes(32).toString('hex');
  const rec = {
    id: 'key_' + crypto.randomBytes(6).toString('hex'), role, hash: hashKey(plain), prefix: plain.slice(0, 16),
    address: address || null, label: clean(label, 60), createdAt: Date.now(), active: true,
    revokedAt: null, lastUsedAt: 0, issuedBy,
  };
  access.keys.push(rec);
  rebuildAccessIndexes();
  if (!saveAccess()) { access.keys.pop(); rebuildAccessIndexes(); return null; }
  return { record: rec, key: plain };
}
function keyMeta(k) {
  return { id: k.id, role: k.role, prefix: k.prefix, address: k.address || null, label: k.label || '',
    createdAt: k.createdAt, active: !!k.active, revokedAt: k.revokedAt || null, lastUsedAt: k.lastUsedAt || 0, issuedBy: k.issuedBy || null };
}
const AUTH_FAIL_LIMIT_PER_MIN = 30;
function auditAuthFailure(req, action, actor, reason) {
  const ip = clientIp(req);
  // лимит, чтобы перебор ключей не забил журнал
  if (!rateAllow(ip, 'audit_fail', AUTH_FAIL_LIMIT_PER_MIN, 60_000)) return null;
  const pathOnly = clean(String(req.url || '').split('?')[0], 120);
  return appendAudit(action, req, actor, { type: 'avac_api', method: String(req.method || '').slice(0, 8), path: pathOnly }, { reason });
}
function requireKey(req, res) {
  const raw = keyFromReq(req);
  const rec = raw ? keyIndex.get(hashKey(raw)) : null;
  if (!rec || !rec.active) {
    const reason = !raw ? 'missing_key' : !rec ? 'unknown_key' : 'revoked_key';
    auditAuthFailure(req, 'auth.failed', { actor: 'anonymous', role: null }, reason);
    json(res, 401, { ok: false, error: 'key_required', hint: 'передай X-AVAC-Key или Authorization: Bearer <key>' });
    return null;
  }
  const now = Date.now();
  if (now - (rec.lastUsedAt || 0) > 60_000) rec.lastUsedAt = now;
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
  if (blockedVisitorSet.has(sha256Hex(Buffer.from(rawId, 'utf8'))) || blockedIpSet.has(ipHash)) return { code: 403, body: { ok: false, error: 'blocked' } };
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
    'POST /api/presence/avac/keys/generate',
    'GET /api/presence/avac/api/status (X-AVAC-Key: <key>)',
    'GET /api/presence/avac/admin/status (golden)',
    'POST /api/presence/avac/admin/module {"enabled":true|false} (golden)',
    'POST /api/presence/avac/admin/moderate {"action":"ban_visitor|unban_visitor|remove_visitor|ban_ip|unban_ip",...} (golden)',
    'GET /api/presence/avac/admin/audit?limit=100&action=<action> (golden)',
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
#auditGo{padding:10px 14px;border-radius:8px;border:0;background:#2a7dd4;color:#fff;font-size:15px}
#auditGo:disabled{opacity:.6}
#auditErr{color:#ff9f9f;margin-top:8px;white-space:pre-wrap}
#auditOut{margin-top:10px;display:flex;flex-direction:column;gap:6px}
.ev{border:1px solid #1d2937;border-radius:8px;padding:8px 10px;background:#0c1118;word-break:break-word}
.ev b{color:#9fd4ff}
.ev .m{color:#8fa3b8;font-size:12px}
</style></head><body><pre>${safe}</pre><section id="audit"><h2>Журнал действий (golden-ключ)</h2><form class="row" id="auditForm" autocomplete="off"><input id="auditKey" type="password" placeholder="golden-ключ" autocomplete="off" autocapitalize="off" spellcheck="false"><button id="auditGo" type="submit">Показать</button></form><div id="auditErr"></div><div id="auditOut"></div></section><script>
(function(){
  var f=document.getElementById('auditForm'),k=document.getElementById('auditKey'),e=document.getElementById('auditErr'),o=document.getElementById('auditOut'),b=document.getElementById('auditGo');
  function add(parent,tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;parent.appendChild(n);return n;}
  f.addEventListener('submit',function(ev){ev.preventDefault();e.textContent='';o.textContent='';var key=k.value.trim();if(!key){e.textContent='Введите golden-ключ';return;}
    b.disabled=true;
    fetch('/api/presence/avac/admin/audit?limit=100',{headers:{'X-AVAC-Key':key}}).then(function(r){return r.json().then(function(j){return {s:r.status,j:j};});}).then(function(x){
      b.disabled=false;
      if(x.s!==200||!x.j||!x.j.ok){e.textContent='Ошибка '+((x.j&&x.j.error)||x.s)+(x.s===403?' — нужен golden-ключ':'');return;}
      var list=x.j.entries||[];
      if(!list.length){e.textContent='Событий пока нет';return;}
      for(var i=list.length-1;i>=0;i--){var it=list[i];var d=add(o,'div','ev');
        add(d,'b','',it.action||'');
        add(d,'div','m',(it.time||'')+' · '+(it.actor||'')+' · IP '+(it.ip||'—'));
        if(it.target||it.details)add(d,'div','m',JSON.stringify({target:it.target,details:it.details}));
      }
    }).catch(function(err){b.disabled=false;e.textContent='Сеть: '+err;});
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
    if (role === 'golden') {
      const gold = requireGolden(req, res);
      if (!gold) return;
      if (address && !isCanonicalAddress(address)) return json(res, 400, { ok: false, error: 'canonical_wallet_address_required' });
      if (access.keys.length >= MAX_KEYS_TOTAL) return json(res, 409, { ok: false, error: 'key_capacity_reached' });
      const issued = issueKey('golden', { address: address || null, label, issuedBy: 'golden' });
      if (!issued) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('key.generate', req, goldenActor(gold), { type: 'key', keyId: issued.record.id, role: 'golden', address: address || null, label }, { issuedBy: 'golden' });
      return json(res, 201, { ok: true, ...keyMeta(issued.record), key: issued.key, warning: 'сохраните ключ: сервер хранит только хеш' });
    }
    if (!isCanonicalAddress(address)) return json(res, 400, { ok: false, error: 'canonical_wallet_address_required' });
    if (!auth && keyFromReq(req)) auditAuthFailure(req, 'auth.failed', { actor: 'anonymous', role: null }, 'invalid_key');
    let proof = null;
    if (!isGoldenActor) {
      proof = verifyWalletProof(body, address, label, now);
      if (!proof.ok) return json(res, proof.code || 401, { ok: false, error: proof.error, ...(proof.code === 401 ? { hint: 'sign: AVAC access request\\naddress:<address>\\nlabel:<label>\\nts:<ms>' } : {}) });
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
    const issued = issueKey('api', { address, label, issuedBy: isGoldenActor ? 'golden' : 'wallet' });
    if (!issued) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
    const actor = isGoldenActor ? goldenActor(auth) : { actor: 'wallet:' + address, role: 'wallet', address };
    appendAudit('key.generate', req, actor, { type: 'key', keyId: issued.record.id, role: issued.record.role, address, label }, { issuedBy: issued.record.issuedBy, balance });
    return json(res, 201, { ok: true, ...keyMeta(issued.record), key: issued.key, balance, warning: 'сохраните ключ: сервер хранит только хеш' });
  }
  if (req.method === 'GET' && p === '/avac/keys') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireGolden(req, res)) return;
    return json(res, 200, { ok: true, keys: access.keys.map(keyMeta) });
  }
  if (req.method === 'POST' && p === '/avac/keys/revoke') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    const gold = requireGolden(req, res);
    if (!gold) return;
    const body = await parseBody(req, res);
    if (!body) return;
    const id = String(body.id || '').trim();
    const prefix = String(body.prefix || '').trim();
    const rec = access.keys.find(k => k.id === id || (prefix && k.prefix === prefix));
    if (!rec) return json(res, 404, { ok: false, error: 'key_not_found' });
    if (rec.active && rec.role === 'golden' && access.keys.filter(k => k.active && k.role === 'golden').length <= 1) {
      return json(res, 409, { ok: false, error: 'last_golden_protected', hint: 'нельзя отозвать последний активный golden-ключ' });
    }
    rec.active = false;
    rec.revokedAt = now;
    rebuildAccessIndexes();
    if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
    appendAudit('key.revoke', req, goldenActor(gold), { type: 'key', keyId: rec.id, role: rec.role, address: rec.address || null, label: rec.label || '' });
    return json(res, 200, { ok: true, revoked: keyMeta(rec) });
  }
  if (req.method === 'GET' && p === '/avac/admin/status') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireGolden(req, res)) return;
    const apiKeys = access.keys.filter(k => k.role === 'api');
    return json(res, 200, {
      ok: true,
      module: { enabled: access.module.enabled },
      minBalance: MIN_BALANCE,
      keys: { total: access.keys.length, active: access.keys.filter(k => k.active).length, golden: access.keys.filter(k => k.role === 'golden').length, api: apiKeys.length, apiActive: apiKeys.filter(k => k.active).length },
      blocked: { visitors: access.blockedVisitors.length, ips: access.blockedIps.length },
      visitors: { total: visitors.size, online: onlineCount(now) },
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
    const gold = requireGolden(req, res);
    if (!gold) return;
    const body = await parseBody(req, res);
    if (!body) return;
    const action = String(body.action || '');
    if (action === 'ban_visitor' || action === 'unban_visitor' || action === 'remove_visitor') {
      const id = sanitizeId(body.id);
      if (!id) return json(res, 400, { ok: false, error: 'id_required' });
      const h = sha256Hex(Buffer.from(id, 'utf8'));
      if (action === 'ban_visitor') {
        if (!access.blockedVisitors.includes(h)) access.blockedVisitors.push(h);
        visitors.delete(id);
      } else if (action === 'unban_visitor') {
        access.blockedVisitors = access.blockedVisitors.filter(x => x !== h);
      } else {
        const removed = visitors.delete(id);
        appendAudit('moderation.remove_visitor', req, goldenActor(gold), { type: 'visitor', id }, { removed });
        return json(res, 200, { ok: true, action, id, removed });
      }
      rebuildAccessIndexes();
      if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('moderation.' + action, req, goldenActor(gold), { type: 'visitor', id });
      return json(res, 200, { ok: true, action, id, blockedVisitors: access.blockedVisitors.length });
    }
    if (action === 'ban_ip' || action === 'unban_ip') {
      const rawIp = String(body.ip || '').trim();
      if (!rawIp || rawIp.length > 64) return json(res, 400, { ok: false, error: 'ip_required' });
      const h = sha256Hex(Buffer.from(rawIp, 'utf8'));
      if (action === 'ban_ip') {
        if (!access.blockedIps.includes(h)) access.blockedIps.push(h);
        for (const [k, v] of visitors) if (v.ipHash === h) visitors.delete(k);
      } else {
        access.blockedIps = access.blockedIps.filter(x => x !== h);
      }
      rebuildAccessIndexes();
      if (!saveAccess()) return json(res, 500, { ok: false, error: 'access_store_write_failed' });
      appendAudit('moderation.' + action, req, goldenActor(gold), { type: 'ip', ipMasked: maskIp(rawIp) });
      return json(res, 200, { ok: true, action, blockedIps: access.blockedIps.length });
    }
    return json(res, 400, { ok: false, error: 'unknown_action' });
  }
  if (req.method === 'GET' && p === '/avac/admin/audit') {
    if (accessError) return json(res, 503, { ok: false, error: 'access_store_unavailable' });
    if (!requireGolden(req, res)) return;
    const rawLimit = Number(url.searchParams.get('limit') || 100);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 100;
    const action = clean(url.searchParams.get('action') || '', 80);
    const list = action ? auditEntries.filter(e => e && e.action === action) : auditEntries;
    return json(res, 200, { ok: true, entries: list.slice(-limit), total: list.length, limit });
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
loadAudit();
setInterval(() => { rollDay(Date.now()); }, 60_000).unref();
server.listen(PORT, HOST, () => {
  console.log(`[presence] listening http://${HOST}:${PORT} data=${DATA_FILE} maxBody=${MAX_BODY}`);
});
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
