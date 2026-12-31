/* hornes-net.mjs — единый защищённый сетевой механизм Hornes.
 * Используется для доступности ноды, attestation и диагностики.
 * Правила:
 * - нормализация IPv4/IPv6 (включая встроенные IPv4, NAT64, 6to4, mapped);
 * - запрет внутренних, служебных, multicast и документационных адресов;
 * - проверка всех адресов DNS до соединения и пиннинг выбранного адреса
 *   (защита от DNS rebinding);
 * - только разрешённые протоколы: http/https и tcp/tls/ws/wss;
 * - таймаут соединения, лимит размера ответа, лимит числа запросов;
 * - перенаправления запрещены.
 */
'use strict';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { domainToASCII } from 'node:url';

function parseIpv4(s) {
  const m = String(s || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  if (b.some((n) => n > 255)) return null;
  return b;
}

// Полный разбор IPv6 (включая :: и встроенный IPv4) в 16 байт.
export function parseIpv6(value) {
  let s = String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!s || !s.includes(':')) return null;
  // Встроенный IPv4 в конце: ::ffff:127.0.0.1
  const dot = s.lastIndexOf('.');
  if (dot >= 0) {
    const colon = s.lastIndexOf(':');
    const v4 = parseIpv4(s.slice(colon + 1));
    if (!v4) return null;
    s = s.slice(0, colon + 1) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length > 7) return null;
  const groups = [...left, ...Array(halves.length === 2 ? 8 - left.length - right.length : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    out.push((n >> 8) & 255, n & 255);
  }
  return out;
}

export function normalizeIp(value) {
  const raw = String(value || '').trim().toLowerCase();
  const v4 = parseIpv4(raw.replace(/^\[|\]$/g, ''));
  if (v4) return v4.join('.');
  const v6 = parseIpv6(raw);
  if (v6) return v6.map((b) => b.toString(16).padStart(2, '0')).join('');
  return null;
}

function forbiddenV4(b) {
  const [a, c, d, e] = b;
  if (a === 0 || a === 10 || a === 127) return true; // this-network, private, loopback
  if (a === 100 && c >= 64 && c <= 127) return true; // CGNAT
  if (a === 169 && c === 254) return true; // link-local
  if (a === 172 && c >= 16 && c <= 31) return true;
  if (a === 192 && c === 0 && (d === 0 || d === 2)) return true; // reserved, TEST-NET-1
  if (a === 192 && c === 88 && d === 99) return true; // 6to4 relay anycast
  if (a === 192 && c === 168) return true;
  if (a === 198 && (c === 18 || c === 19)) return true; // benchmarking
  if (a === 198 && c === 51 && d === 100) return true; // TEST-NET-2
  if (a === 203 && c === 0 && d === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

export function isForbiddenIp(value) {
  const s = String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const v4 = parseIpv4(s);
  if (v4) return forbiddenV4(v4);
  const v6 = parseIpv6(s);
  if (!v6) return true; // не IP — считать небезопасным
  const allZero = v6.every((x) => x === 0);
  if (allZero) return true; // ::
  if (v6.slice(0, 15).every((x) => x === 0) && v6[15] === 1) return true; // ::1
  // IPv4-mapped ::ffff:0:0/96, IPv4-translated ::ffff:0:0:0/96
  const mapped = v6.slice(0, 10).every((x) => x === 0) && v6[10] === 0xff && v6[11] === 0xff;
  if (mapped) return forbiddenV4(v6.slice(12));
  // NAT64 64:ff9b::/96
  if (v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b && v6.slice(4, 12).every((x) => x === 0)) return forbiddenV4(v6.slice(12));
  // 6to4 2002::/16 — встроенный IPv4
  if (v6[0] === 0x20 && v6[1] === 0x02) return forbiddenV4(v6.slice(2, 6));
  // Teredo, ORCHID, benchmarking, AMT: 2001::/23
  if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] < 0x02) return true;
  // документация 2001:db8::/32 и 3fff::/20
  if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x0d && v6[3] === 0xb8) return true;
  if (v6[0] === 0x3f && v6[1] === 0xff && v6[2] < 0x10) return true;
  if ((v6[0] & 0xfe) === 0xfc) return true; // unique local fc00::/7
  if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) return true; // link-local fe80::/10
  if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0xc0) return true; // site-local fec0::/10
  if (v6[0] === 0xff) return true; // multicast
  if (v6[0] === 0x01 && v6[1] === 0x00 && v6.slice(2, 8).every((x) => x === 0)) return true; // discard 100::/64
  if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x00 && v6[3] < 0x02) return true; // IETF protocol assignments
  return false;
}

// Совместимость с прежним именем.
export function isPrivateIp(value) { return isForbiddenIp(value); }

// Нормализация имени узла: punycode, нижний регистр, без точки в конце.
export function normalizeHost(value) {
  let h = String(value || '').trim().toLowerCase();
  if (!h) return null;
  h = h.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h.length < 3 || h.length > 253) return null;
  if (/[\s/@\\?#]/.test(h)) return null;
  const ipv6 = parseIpv6(h);
  if (ipv6) return isForbiddenIp(h) ? null : { host: h, ip: h, literal: true };
  if (/^[0-9.]+$/.test(h)) {
    const v4 = parseIpv4(h);
    return v4 && !isForbiddenIp(h) ? { host: h, ip: h, literal: true } : null;
  }
  if (/^[0-9]+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return null; // decimal/hex IP
  try {
    h = domainToASCII(h);
  } catch { return null; }
  if (!h || !/^[a-z0-9.-]{3,253}$/.test(h) || h.startsWith('.') || h.includes('..')) return null;
  if (h === 'localhost' || /\.(localhost|local|internal|home\.arpa|lan)$/.test(h)) return null;
  if (/^(metadata|instance-data)\./.test(h)) return null;
  return { host: h, ip: null, literal: false };
}

// Бюджет исходящих проверок: окно 60 с, лимит на весь процесс и на цель.
export function createNetBudget({ windowMs = 60_000, perWindow = 120, perTarget = 20, now = () => Date.now() } = {}) {
  const all = [];
  const byTarget = new Map();
  return function allow(target, cost = 1) {
    const at = now();
    while (all.length && at - all[0] >= windowMs) all.shift();
    const key = String(target || '').toLowerCase();
    const list = (byTarget.get(key) || []).filter((t) => at - t < windowMs);
    if (list.length >= perTarget) { byTarget.set(key, list); return false; }
    // Общий бюджет тоже обновляем: чистим старые цели лениво.
    if (all.length + cost > perWindow) return false;
    for (let i = 0; i < cost; i++) { all.push(at); list.push(at); }
    byTarget.set(key, list);
    return true;
  };
}

const defaultBudget = createNetBudget();

// Проверка DNS: вернуть проверенный список адресов или ошибку.
export async function resolveCheckedHost(host, { lookup = dns.promises.lookup } = {}) {
  const nh = normalizeHost(host);
  if (!nh) return { ok: false, error: 'endpoint_bad_host' };
  if (nh.literal) {
    if (isForbiddenIp(nh.ip)) return { ok: false, error: 'endpoint_private' };
    return { ok: true, host: nh.host, pinned: [{ address: nh.ip, family: parseIpv4(nh.ip) ? 4 : 6 }] };
  }
  let addrs;
  try { addrs = await lookup(nh.host, { all: true, verbatim: true }); }
  catch { return { ok: false, error: 'endpoint_dns_failed' }; }
  if (!Array.isArray(addrs) || !addrs.length) return { ok: false, error: 'endpoint_dns_failed' };
  const pinned = [];
  for (const a of addrs) {
    const addr = String(a && a.address || '');
    if (isForbiddenIp(addr)) return { ok: false, error: 'endpoint_private' };
    pinned.push({ address: addr, family: a.family || (addr.includes(':') ? 6 : 4) });
  }
  return { ok: true, host: nh.host, pinned };
}

function pinnedLookup(pinned) {
  return (hostname, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (opts && opts.all) cb(null, pinned);
    else cb(null, pinned[0].address, pinned[0].family);
  };
}

const HTTP_ATTEST_PATH = '/.well-known/agentcoin-node/attest';
const ALLOWED_HTTP = new Set(['http', 'https']);
const ALLOWED_DIAL = new Set(['tcp', 'tls', 'ws', 'wss', 'http', 'https']);

// Единая защищённая HTTP-отправка attestation-запроса.
export async function fetchAttestation(ep, payload, { timeoutMs = 5000, maxBytes = 32 * 1024, lookup = dns.promises.lookup, budget = defaultBudget, now } = {}) {
  if (!ep || !ALLOWED_HTTP.has(ep.scheme)) return { ok: false, error: 'endpoint_attestation_requires_http' };
  const port = Number(ep.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'endpoint_bad_port' };
  const hostCheck = normalizeHost(ep.host);
  if (!hostCheck) return { ok: false, error: 'endpoint_private' };
  if (!budget('attest:' + hostCheck.host)) return { ok: false, error: 'endpoint_rate_limited' };
  const resolved = await resolveCheckedHost(hostCheck.host, { lookup });
  if (!resolved.ok) return resolved;
  const body = Buffer.from(JSON.stringify(payload || {}), 'utf8');
  if (body.length > 8 * 1024) return { ok: false, error: 'attestation_payload_too_large' };
  const mod = ep.scheme === 'https' ? https : http;
  const chosen = resolved.pinned[0];
  return await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = mod.request({
        hostname: resolved.host, port, path: HTTP_ATTEST_PATH, method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length, accept: 'application/json', 'user-agent': 'agentcoin-node-attest/1' },
        timeout: timeoutMs,
        lookup: pinnedLookup([chosen]),
        agent: false,
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return done({ ok: false, error: 'endpoint_attest_http_' + res.statusCode }); }
        let size = 0; const chunks = [];
        res.on('data', (c) => { size += c.length; if (size > maxBytes) { res.destroy(); done({ ok: false, error: 'endpoint_attest_too_large' }); } else chunks.push(c); });
        res.on('end', () => {
          if (settled) return;
          try { done({ ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
          catch { done({ ok: false, error: 'endpoint_attest_bad_json' }); }
        });
        res.on('error', () => done({ ok: false, error: 'endpoint_attest_read_failed' }));
      });
    } catch { return done({ ok: false, error: 'endpoint_attest_failed' }); }
    req.on('timeout', () => { req.destroy(); done({ ok: false, error: 'endpoint_attest_timeout' }); });
    req.on('error', () => done({ ok: false, error: 'endpoint_attest_failed' }));
    req.end(body);
  });
}

// Единая защищённая проверка доступности endpoint с пиннингом IP.
export async function safeEndpointDial(ep, { timeoutMs = 4000, lookup = dns.promises.lookup, budget = defaultBudget, tlsOptions = {} } = {}) {
  if (!ep || !ALLOWED_DIAL.has(ep.scheme)) return { ok: false, detail: 'протокол не разрешён' };
  const port = Number(ep.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, detail: 'неверный порт' };
  const resolved = await resolveCheckedHost(ep.host, { lookup });
  if (!resolved.ok) return { ok: false, detail: resolved.error || 'адрес запрещён' };
  if (!budget('dial:' + resolved.host)) return { ok: false, detail: 'лимит проверок исчерпан' };
  const chosen = resolved.pinned[0];
  if (ep.scheme === 'ws' || ep.scheme === 'wss' || ep.scheme === 'http' || ep.scheme === 'https') {
    const useTls = ep.scheme === 'wss' || ep.scheme === 'https';
    const mod = useTls ? https : http;
    return await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      let req;
      try {
        req = mod.request({
          hostname: resolved.host, port, path: (ep.path && String(ep.path).startsWith('/') ? ep.path : '/'), method: 'GET', timeout: timeoutMs,
          headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': crypto.randomBytes(16).toString('base64'), 'user-agent': 'agentcoin-node-dial/1' },
          lookup: pinnedLookup([chosen]), agent: false, ...tlsOptions,
        }, (res) => { res.resume(); done({ ok: true, detail: 'HTTP ' + res.statusCode + ' на ' + resolved.host + ':' + port }); });
      } catch { return done({ ok: false, detail: 'dial_failed' }); }
      req.on('timeout', () => { req.destroy(); done({ ok: false, detail: 'таймаут соединения' }); });
      req.on('error', (e) => done({ ok: false, detail: String(e.code || e.message).slice(0, 60) }));
      req.on('upgrade', (res, socket) => { socket.destroy(); done({ ok: true, detail: 'WebSocket upgrade принят' }); });
      req.end();
    });
  }
  return await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const opts = { host: chosen.address, port, timeout: timeoutMs };
    const onConnect = (sock, label) => { sock.destroy(); done({ ok: true, detail: label }); };
    let sock;
    try {
      sock = ep.scheme === 'tls'
        ? tls.connect({ ...tlsOptions, host: chosen.address, port, servername: net.isIP(resolved.host) ? undefined : resolved.host })
        : net.connect(opts);
    } catch (e) { return done({ ok: false, detail: String(e.code || e.message).slice(0, 60) }); }
    sock.setTimeout(timeoutMs);
    sock.once(ep.scheme === 'tls' ? 'secureConnect' : 'connect', () => onConnect(sock, ep.scheme === 'tls' ? 'TLS соединение установлено' : 'TCP соединение установлено'));
    sock.once('timeout', () => { sock.destroy(); done({ ok: false, detail: 'таймаут соединения' }); });
    sock.once('error', (e) => done({ ok: false, detail: String(e.code || e.message).slice(0, 60) }));
  });
}

export function safeFetchJson(url, timeoutMs = 4000, { maxBytes = 1024 * 1024, allowLoopback = false } = {}) {
  return (async () => {
    let u;
    try { u = new URL(String(url)); } catch { throw new Error('bad_url'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad_protocol');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (allowLoopback && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const r = await fetch(u, { signal: ctl.signal, redirect: 'error', headers: { accept: 'application/json' } });
        if (!r.ok) throw new Error('http_' + r.status);
        const text = await r.text();
        if (text.length > maxBytes) throw new Error('response_too_large');
        return JSON.parse(text);
      } finally { clearTimeout(timer); }
    }
    const nh = normalizeHost(host);
    if (!nh) throw new Error('forbidden_host');
    if (!defaultBudget('json:' + nh.host)) throw new Error('rate_limited');
    const resolved = await resolveCheckedHost(nh.host);
    if (!resolved.ok) throw new Error(resolved.error);
    const mod = u.protocol === 'https:' ? https : http;
    const chosen = resolved.pinned[0];
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    return await new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, v) => { if (!settled) { settled = true; ok ? resolve(v) : reject(v); } };
      let req;
      try {
        req = mod.request({
          hostname: nh.host, port, path: u.pathname + u.search, method: 'GET', timeout: timeoutMs,
          headers: { accept: 'application/json', 'user-agent': 'agentcoin-hornes/1' },
          lookup: pinnedLookup([chosen]), agent: false,
        }, (res) => {
          if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); return done(false, new Error('http_' + res.statusCode)); }
          let size = 0; const chunks = [];
          res.on('data', (c) => { size += c.length; if (size > maxBytes) { res.destroy(); done(false, new Error('response_too_large')); } else chunks.push(c); });
          res.on('end', () => { try { done(true, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { done(false, new Error('bad_json')); } });
          res.on('error', () => done(false, new Error('read_failed')));
        });
      } catch { return done(false, new Error('request_failed')); }
      req.on('timeout', () => { req.destroy(); done(false, new Error('timeout')); });
      req.on('error', () => done(false, new Error('request_failed')));
      req.end();
    });
  })();
}
