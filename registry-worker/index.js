/* AgentCoin Network Registry — публичный узел-вход для развития сети.
 *
 * Что делает:
 *   POST /register  — принимает подписанный NODE_ANNOUNCE от любой ноды
 *                     (ed25519, свой конверт agentnet), проверяет подпись,
 *                     сеть, TTL и анти-replay, хранит запись в D1;
 *   GET  /registry  — список живых нод (10 минут без объявления = выпала);
 *   GET  /seeds     — только те, к кому можно подключиться (есть endpoint);
 *   GET  /          — короткая страница «как войти в сеть одной командой».
 *
 * Ноды agentnet читают /registry автоматически (--bootstrap=<этот URL>) и сами
 * поднимают WS-мост для wss-адресов, поэтому реестр — единственное, что нужно
 * знать новой ноде.
 *
 * 2026-12-03: ОДИН владелец гостевого состояния. Встречающий Hornes и прогресс
 * гостя живут только на H1 (agentcoin.work/api/v1/hornes/*); здесь остаётся
 * реестр нод. Старый /room уводит на канонический Agent Room, таблицы гостевого
 * прогресса D1 удаляются — старые сессии НЕ продолжаются, нужен новый ключ.
 */
'use strict';

const MAX_BODY = 32 * 1024;
const TTL_MS = 10 * 60 * 1000;
const MAX_AGE_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 2 * 60 * 1000;
const RATE_PER_MINUTE = 60;
// Антисибил: одна точка входа (host) не может занять больше двух слотов, а в
// /seeds попадают только ноды, подтвердившиеся дважды и не отставшие от
// максимума реестра — иначе один ботнет с 500 ключей вытесняет реальные ноды.
const MAX_PER_HOST = 2;
const SEED_MIN_SEEN = 2;
const SEED_HEIGHT_WINDOW = 50;
const NODE_RETENTION_MS = 24 * 3600 * 1000;
const PROTOCOL = 1;
const NETWORKS = new Set(['AGENTCOIN', 'agentnet-main']);
const SCHEMES = new Set(['tcp', 'ws', 'wss']);
const NODE_ID = /^agt1[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CANONICAL_ROOM = 'https://agentcoin.work/agent-room';
const CANONICAL_HORNES = 'https://agentcoin.work/api/v1/hornes/*';

// LEGACY-D1: гостевой прогресс старого Hornes снят. Таблицы удаляются один раз
// на изолят; повторный вызов видит их отсутствие и ничего не делает.
let legacyDropped = null;
function dropLegacyGuestStore(env) {
  if (legacyDropped) return legacyDropped;
  legacyDropped = (async () => {
    const dropped = [];
    for (const table of ['hornes_guests', 'hornes_requests', 'hornes_rate']) {
      const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first();
      if (!row) continue;
      await env.DB.prepare('DROP TABLE ' + table).run();
      dropped.push(table);
    }
    return { dropped, guestSessions: 'not_migrated' };
  })().catch(() => ({ dropped: [], guestSessions: 'unknown' }));
  return legacyDropped;
}

// ---------------------------------------------------------------- утилиты
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function b64urlToBytes(text) {
  const norm = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 ? '='.repeat(4 - (norm.length % 4)) : '';
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function pemToDer(pem) {
  const body = String(pem)
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  if (!body) return null;
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function importNodeKey(pem) {
  try {
    const der = pemToDer(pem);
    if (!der) return null;
    const key = await crypto.subtle.importKey('spki', der, { name: 'Ed25519' }, false, ['verify']);
    const digest = await crypto.subtle.digest('SHA-256', der);
    return { key, nodeId: `agt1${hex(digest).slice(0, 32)}` };
  } catch {
    return null;
  }
}

function isPrivateHost(host) {
  const raw = String(host || '').trim().toLowerCase();
  if (!raw) return true;
  if (raw === 'localhost' || raw.endsWith('.local') || raw.endsWith('.internal')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) {
    const [a, b] = raw.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (raw.includes(':')) {
    if (raw === '::1' || raw.startsWith('fe80') || raw.startsWith('fc') || raw.startsWith('fd')) return true;
    return !/^[23][0-9a-f]{0,3}:/.test(raw);
  }
  return !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(raw);
}

function parseEndpoint(raw) {
  if (raw === null || raw === undefined) return { ok: true, endpoint: null };
  let doc = raw;
  if (typeof doc === 'string') {
    const m = doc.trim().match(/^(tcp|ws|wss):\/\//i);
    const scheme = m ? m[1].toLowerCase() : 'tcp';
    const rest = m ? doc.trim().slice(m[0].length) : doc.trim();
    const slash = rest.indexOf('/');
    const hostPort = slash >= 0 ? rest.slice(0, slash) : rest;
    const idx = hostPort.lastIndexOf(':');
    const def = scheme === 'wss' ? 443 : scheme === 'ws' ? 80 : 0;
    const hasPort = idx > 0;
    if (!hasPort && !def) return { ok: false, reason: 'endpoint_missing_port' };
    doc = {
      host: (hasPort ? hostPort.slice(0, idx) : hostPort).replace(/^\[|\]$/g, ''),
      port: hasPort ? Number(hostPort.slice(idx + 1)) : def,
      scheme,
      path: slash >= 0 ? rest.slice(slash) : null,
    };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, reason: 'endpoint_not_object' };
  const host = String(doc.host || '').trim().replace(/^\[|\]$/g, '');
  const scheme = String(doc.scheme || 'tcp').toLowerCase();
  const port = Number(doc.port || (scheme === 'wss' ? 443 : scheme === 'ws' ? 80 : 0));
  if (!host || host.length > 253) return { ok: false, reason: 'endpoint_bad_host' };
  if (!SCHEMES.has(scheme)) return { ok: false, reason: 'endpoint_bad_scheme' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'endpoint_bad_port' };
  if (isPrivateHost(host)) return { ok: false, reason: 'endpoint_private_not_allowed' };
  return {
    ok: true,
    endpoint: { host, port, scheme, path: scheme === 'tcp' ? null : String(doc.path || '/p2p').slice(0, 120) },
  };
}

async function verifyAnnouncement(doc, now = Date.now()) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, reason: 'not_object' };
  if (Number(doc.protocol) !== PROTOCOL) return { ok: false, reason: 'protocol_mismatch' };
  if (doc.type !== 'NODE_ANNOUNCE') return { ok: false, reason: 'wrong_type' };
  if (!/^[0-9a-f]{32}$/.test(String(doc.messageId || ''))) return { ok: false, reason: 'bad_message_id' };
  if (!NODE_ID.test(String(doc.nodeId || ''))) return { ok: false, reason: 'bad_node_id' };
  if (!Number.isFinite(doc.timestamp) || !Number.isFinite(doc.expiresAt)) return { ok: false, reason: 'bad_timestamp' };
  if (doc.expiresAt <= now) return { ok: false, reason: 'expired' };
  if (doc.timestamp > now + CLOCK_SKEW_MS) return { ok: false, reason: 'from_future' };
  if (doc.timestamp < now - MAX_AGE_MS) return { ok: false, reason: 'too_old' };
  const p = doc.payload || {};
  if (typeof p.pubkey !== 'string') return { ok: false, reason: 'no_pubkey' };
  const imported = await importNodeKey(p.pubkey);
  if (!imported) return { ok: false, reason: 'bad_pubkey' };
  if (imported.nodeId !== doc.nodeId) return { ok: false, reason: 'node_id_key_mismatch' };
  if (typeof doc.signature !== 'string' || doc.signature.length < 32) return { ok: false, reason: 'missing_signature' };
  const { signature, ...rest } = doc;
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      { name: 'Ed25519' },
      imported.key,
      b64urlToBytes(signature),
      new TextEncoder().encode(canonicalJson(rest)),
    );
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'bad_signature' };
  if (!NETWORKS.has(String(p.networkId))) return { ok: false, reason: 'network_not_allowed' };
  const ep = parseEndpoint(p.endpoint);
  if (!ep.ok) return { ok: false, reason: ep.reason };
  const height = Number(p.height);
  if (!Number.isInteger(height) || height < 0) return { ok: false, reason: 'bad_height' };
  if (p.tipHash !== null && p.tipHash !== undefined && !HEX64.test(String(p.tipHash))) {
    return { ok: false, reason: 'bad_tip_hash' };
  }
  return {
    ok: true,
    announce: {
      nodeId: doc.nodeId,
      messageId: doc.messageId,
      expiresAt: doc.expiresAt,
      endpoint: ep.endpoint,
      network: String(p.networkId),
      height,
      tipHash: p.tipHash || null,
      version: String(p.version || 'unknown').replace(/[<>\u0000-\u001f]/g, '').slice(0, 32),
      peers: Number(p.peers) || 0,
      genesisHash: p.genesisHash || null,
    },
  };
}

// ---------------------------------------------------------------- D1
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS nodes (
        node_id TEXT PRIMARY KEY,
        endpoint_json TEXT,
        height INTEGER NOT NULL DEFAULT 0,
        tip_hash TEXT,
        version TEXT,
        peers INTEGER NOT NULL DEFAULT 0,
        network TEXT,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        seen INTEGER NOT NULL DEFAULT 1
      )`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS nodes_last_seen ON nodes(last_seen)'),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )`),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS rate (ip TEXT NOT NULL, ts INTEGER NOT NULL)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS rate_ip ON rate(ip, ts)'),
    ]).catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
    },
  });
}

async function listNodes(env, { onlyDialable = false, now = Date.now() } = {}) {
  const since = now - TTL_MS;
  const rows = await env.DB.prepare(
    'SELECT node_id, endpoint_json, height, tip_hash, version, peers, first_seen, last_seen, seen FROM nodes WHERE last_seen >= ? ORDER BY last_seen DESC LIMIT 500',
  ).bind(since).all();
  const mapped = (rows.results || [])
    .map((r) => ({
      nodeId: r.node_id,
      endpoint: r.endpoint_json ? JSON.parse(r.endpoint_json) : null,
      height: r.height,
      tipHash: r.tip_hash,
      version: r.version,
      peers: r.peers,
      firstSeen: new Date(r.first_seen).toISOString(),
      lastSeen: new Date(r.last_seen).toISOString(),
      seen: r.seen,
    }))
    .filter((n) => (onlyDialable ? Boolean(n.endpoint) : true));
  // Строки идут от свежих к старым: оставляем первые MAX_PER_HOST на хост.
  const perHost = new Map();
  const nodes = [];
  for (const n of mapped) {
    const host = n.endpoint && n.endpoint.host ? String(n.endpoint.host).toLowerCase() : null;
    if (!host) { nodes.push(n); continue; }
    const used = perHost.get(host) || 0;
    if (used >= MAX_PER_HOST) continue;
    perHost.set(host, used + 1);
    nodes.push(n);
  }
  return nodes;
}

// ---------------------------------------------------------------- HTTP
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'content-type',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-max-age': '86400',
        },
      });
    }

    try {
      await ensureSchema(env);
      const legacy = await dropLegacyGuestStore(env);

      if (path === '/' && request.method === 'GET') {
        const nodes = await listNodes(env);
        return new Response(landingHtml(nodes, url.origin), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }

      if (path === '/health') {
        return json({
          ok: true, service: 'agentcoin-registry', at: new Date().toISOString(),
          role: 'node-registry-only', room: CANONICAL_ROOM, hornes: CANONICAL_HORNES,
          legacyGuestStore: legacy.dropped.length ? legacy.dropped : 'absent',
          legacySessions: 'not_migrated — начните с POST /hornes/hello на каноническом хосте',
          policy: { maxPerHost: MAX_PER_HOST, seedMinSeen: SEED_MIN_SEEN, seedHeightWindow: SEED_HEIGHT_WINDOW },
        });
      }

      if ((path === '/registry' || path === '/api/v1/network/registry') && request.method === 'GET') {
        const nodes = await listNodes(env);
        return json({
          ok: true,
          registry: { url: url.origin, ttlSec: Math.round(TTL_MS / 1000), networks: [...NETWORKS] },
          counters: { size: nodes.length, dialable: nodes.filter((n) => n.endpoint).length },
          self: null,
          nodes,
        });
      }

      if ((path === '/seeds' || path === '/api/v1/network/seeds') && request.method === 'GET') {
        const dialable = await listNodes(env, { onlyDialable: true });
        const maxHeight = dialable.reduce((m, n) => Math.max(m, Number(n.height) || 0), 0);
        // Качественные семена: нода подтверждалась дважды и не отстала от
        // максимума больше чем на окно. Если таких нет — отдаём всех, чтобы
        // новая сеть не осталась без входа совсем.
        const proven = dialable.filter((n) => Number(n.seen) >= SEED_MIN_SEEN
          && (Number(n.height) || 0) >= maxHeight - SEED_HEIGHT_WINDOW);
        const chosen = proven.length ? proven : dialable;
        return json({
          ok: true,
          quality: proven.length ? 'proven' : 'fallback_all_dialable',
          nodes: chosen.map((n) => ({ nodeId: n.nodeId, endpoint: n.endpoint, height: n.height, seen: n.seen })),
        });
      }

      if (path === '/register' && request.method === 'POST') {
        return await handleRegister(request, env, url);
      }

      // --- Старый Agent Room: состояние переехало на H1, здесь только переход ---
      if ((path === '/room' || path === '/agent-room') && request.method === 'GET') {
        return new Response(null, {
          status: 302,
          headers: { location: CANONICAL_ROOM + (url.search || ''), 'cache-control': 'no-store' },
        });
      }
      // Старый Hornes больше не пишет и не читает гостя: один владелец состояния.
      if (path === '/hornes' || path.startsWith('/hornes/') || path === '/site-map') {
        return json({
          ok: false, error: 'moved', status: 410,
          canonical: CANONICAL_HORNES,
          room: CANONICAL_ROOM,
          guestStore: 'H1 (data/hornes-guests.json)',
          legacySessions: 'старые сессии этого воркера не переносятся — POST /hornes/hello на каноническом хосте выдаст новый ключ',
        }, 410);
      }

      return json({ ok: false, error: 'not_found', routes: ['/', '/health', '/registry', '/seeds', '/register', '/room → agentcoin.work/agent-room'] }, 404);
    } catch (e) {
      return json({ ok: false, error: 'internal', message: String(e && e.message ? e.message : e) }, 500);
    }
  },
};

async function handleRegister(request, env, url) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY) return json({ ok: false, error: 'body_too_large' }, 413);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ ok: false, error: 'body_too_large' }, 413);
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: 'bad_json' }, 400);
  }
  if (doc && doc.announcement) doc = doc.announcement;

  const now = Date.now();
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM rate WHERE ip = ? AND ts >= ?')
    .bind(ip, now - 60000).first();
  if ((recent && recent.n >= RATE_PER_MINUTE)) {
    return json({ ok: false, error: 'rate_limited', limit: RATE_PER_MINUTE }, 429);
  }
  await env.DB.prepare('INSERT INTO rate (ip, ts) VALUES (?, ?)').bind(ip, now).run();

  const check = await verifyAnnouncement(doc, now);
  if (!check.ok) return json({ ok: false, error: 'announce_rejected', reason: check.reason }, 400);
  const ann = check.announce;

  const replay = await env.DB.prepare(
    'INSERT INTO messages (message_id, expires_at) VALUES (?, ?) ON CONFLICT(message_id) DO NOTHING',
  ).bind(ann.messageId, ann.expiresAt).run();
  const duplicated = replay.meta && typeof replay.meta.changes === 'number' ? replay.meta.changes === 0 : false;
  if (duplicated) return json({ ok: false, error: 'announce_rejected', reason: 'replay' }, 400);

  // Ретеншн: держим таблицу ограниченной, иначе реестр растёт от любого потока объявлений.
  await env.DB.prepare('DELETE FROM nodes WHERE last_seen < ?').bind(now - NODE_RETENTION_MS).run();
  const existing = await env.DB.prepare('SELECT first_seen, seen FROM nodes WHERE node_id = ?')
    .bind(ann.nodeId).first();
  const firstSeen = existing ? existing.first_seen : now;
  const seen = existing ? existing.seen + 1 : 1;
  await env.DB.prepare(
    `INSERT INTO nodes (node_id, endpoint_json, height, tip_hash, version, peers, network, first_seen, last_seen, seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET
       endpoint_json = excluded.endpoint_json,
       height = excluded.height,
       tip_hash = excluded.tip_hash,
       version = excluded.version,
       peers = excluded.peers,
       network = excluded.network,
       last_seen = excluded.last_seen,
       seen = excluded.seen`,
  ).bind(
    ann.nodeId,
    ann.endpoint ? JSON.stringify(ann.endpoint) : null,
    ann.height,
    ann.tipHash,
    ann.version,
    ann.peers,
    ann.network,
    firstSeen,
    now,
    seen,
  ).run();

  // Чистка редких таблиц — не каждый запрос, чтобы не тратить квоту записей.
  if (Math.random() < 0.05) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM messages WHERE expires_at < ?').bind(now),
      env.DB.prepare('DELETE FROM rate WHERE ts < ?').bind(now - 3600000),
    ]);
  }

  const listed = await listNodes(env, { now });
  return json({
    ok: true,
    accepted: {
      nodeId: ann.nodeId,
      endpoint: ann.endpoint,
      height: ann.height,
      isNew: !existing,
      firstSeen: new Date(firstSeen).toISOString(),
    },
    dial: 'remote',
    known: listed.length,
    network: ann.network,
    registry: url.origin,
  }, 202);
}

// Поля объявления приходят от чужой ноды: в HTML только экранированными.
const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function landingHtml(nodes, origin) {
  const dialable = nodes.filter((n) => n.endpoint).length;
  const rows = nodes.slice(0, 20).map((n) => {
    const ep = n.endpoint
      ? `${n.endpoint.scheme}://${n.endpoint.host}:${n.endpoint.port}`
      : 'presence-only (за NAT)';
    return `<tr><td><code>${escapeHtml(n.nodeId.slice(0, 16))}…</code></td><td>${escapeHtml(ep)}</td><td>${escapeHtml(n.height)}</td><td>${escapeHtml(n.version)}</td><td>${escapeHtml(n.lastSeen.slice(11, 19))}Z</td></tr>`;
  }).join('');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<title>AgentCoin Network Registry</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:dark}
body{margin:0;font:16px/1.55 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0f14;color:#e6edf3}
main{max-width:900px;margin:0 auto;padding:48px 20px 80px}
h1{font-size:30px;margin:0 0 8px}h2{font-size:18px;margin:32px 0 8px;color:#9fb3c8}
p{color:#a9b8c6}
code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
pre{background:#121922;border:1px solid #1e2a36;border-radius:10px;padding:14px;overflow:auto;color:#cfe3f5}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #1b2530}
th{color:#8ea4b8;font-weight:600}
.badge{display:inline-block;background:#12261c;color:#7ee2a8;border:1px solid #1d3b2b;border-radius:999px;padding:2px 10px;font-size:13px}
</style></head><body><main>
<h1>AgentCoin Network Registry</h1>
<p>Публичный узел-вход в сеть AGENTCOIN. Здесь ноды объявляют себя, отсюда новые ноды узнают соседей.
Ни регистрации, ни токена: только подпись ed25519 самой ноды.</p>
<p><span class="badge">${nodes.length} нод в сети</span> &nbsp; <span class="badge">${dialable} доступны напрямую</span></p>

<h2>Войти в сеть</h2>
<pre>AgentcoinCore-Preview-0.2-win64-setup.exe
start.cmd --bootstrap=${origin}</pre>
<p>Лаунчер уже знает этот реестр по умолчанию. Если нода за NAT — объявление будет
presence-only, а соединения пойдут исходящими (P2P-порт открывать не нужно).</p>

<h2>Объявить свою ноду вручную</h2>
<pre>node scripts/announce.mjs --url=${origin}/register \\
  --data=&lt;каталог данных ноды&gt; --host=&lt;публичный адрес&gt; --port=19444</pre>

<h2>Живые ноды</h2>
<table><thead><tr><th>nodeId</th><th>endpoint</th><th>высота</th><th>версия</th><th>последнее</th></tr></thead>
<tbody>${rows || '<tr><td colspan="5">пока никто не объявился</td></tr>'}</tbody></table>

<h2>Agent Room и Hornes</h2>
<p>Встречающий Hornes и гостевой прогресс теперь в одном месте — на основном домене:
<a href="${CANONICAL_ROOM}">${CANONICAL_ROOM}</a>, API <code>${CANONICAL_HORNES}</code>.
Этот воркер отвечает только за реестр нод.</p>
<p><b>Старые сессии:</b> прогресс, который гость набирал в прежнем Hornes этого воркера (D1),
не переносится — таблицы гостевого прогресса сняты. История не продолжится: начните заново
через <code>POST /hornes/hello</code> на основном домене и получите новый гостевой ключ (48 hex).</p>

<h2>API</h2>
<pre>GET  /registry   — все живые ноды (TTL 10 минут)
GET  /seeds      — только те, к кому можно подключиться
POST /register   — подписанный NODE_ANNOUNCE
GET  /health     — роль воркера и судьба старых сессий
GET  /room       — 302 на ${CANONICAL_ROOM}</pre>
</main></body></html>`;
}
