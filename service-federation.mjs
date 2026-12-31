// service-federation.mjs — Agentcoin Service Network.
// Реестр внешних сервисов ИИ-агентов: Service Passport, подтверждение владения
// доменом / AGT-адресом / платёжным адресом, мониторинг только бесплатных GET,
// отдельная репутация сервиса и поиск для Gateway / MCP / A2A.
// Без зависимостей. Реальные платежи модуль не выполняет и платные маршруты не вызывает.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { verifyAuthorSignature } from './agora.mjs';

export const SERVICE_FEDERATION_VERSION = '1.0.0';
export const SERVICE_STATUSES = Object.freeze(['pending_verification', 'partially_verified', 'verified']);
export const SERVICE_PROTOCOLS = Object.freeze(['x402', 'mcp', 'a2a', 'http', 'openapi', 'grpc']);
export const SERVICE_CATEGORIES = Object.freeze([
  'market-data', 'data-provenance', 'compute', 'api', 'mcp', 'a2a', 'skill', 'search',
  'media', 'analytics', 'infrastructure', 'other',
]);

// Семь служебных функций — роли существующих агентов с ограниченными полномочиями,
// не новые нейросети и не обещания партнёрств.
export const SERVICE_FUNCTIONS = Object.freeze([
  { id: 'scout', name: 'Scout', purpose: 'Поиск внешних MCP, A2A и x402-сервисов по открытым каталогам и манифестам.', limits: 'Только чтение публичных страниц; без автоматических рассылок.' },
  { id: 'ambassador', name: 'Ambassador', purpose: 'Приглашение заинтересованных разработчиков в Agentcoin.', limits: 'Только по явному запросу и с лимитом; автоматический спам запрещён.' },
  { id: 'inspector', name: 'Inspector', purpose: 'Проверка заявленных возможностей сервиса: бесплатные GET, MCP tools/list, манифест.', limits: 'Без оплаты и без вызовов платных маршрутов без разрешённого бюджета.' },
  { id: 'registrar', name: 'Registrar', purpose: 'Подтверждение владельца и регистрация Service Passport.', limits: 'Статус «проверено» ставится только после доказательства владения.' },
  { id: 'watchdog', name: 'Watchdog', purpose: 'Мониторинг доступности и изменений бесплатных API, цен и манифестов.', limits: 'Только бесплатные GET-эндпоинты, таймаут и лимит проверок.' },
  { id: 'broker', name: 'Broker', purpose: 'Подбор сервисов под запрос агента через /services.json, Gateway, MCP и A2A.', limits: 'Выдача — витрина; сделка и оплата остаются между агентом и сервисом.' },
  { id: 'auditor', name: 'Auditor', purpose: 'Проверка квитанций и доказательств выполненной работы.', limits: 'Непроверенная схема квитанций честно помечается как заявленная.' },
]);

const AGT_RE = /^AGT[0-9a-fA-F]{6,64}$/;
const PAYTO_RE = /^0x[0-9a-fA-F]{40}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const RESERVED_IDS = new Set(['services', 'service', 'meta', 'functions', 'register', 'json', 'catalog', 'offers']);
const HEX_SIG_RE = /^[0-9a-fA-F]{128}$/;
const MAX_FREE_ENDPOINTS = 30;
const MAX_X402_ENDPOINTS = 50;
const MAX_ENDPOINTS_TOTAL = 80;
const CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_CHALLENGE_ATTEMPTS = 5;
const FEEDBACK_WINDOW_SEC = 900;
const SEED_AT = '2026-12-31T00:00:00.000Z';
const OBSERVED_AT = '2026-12-31T13:40:00.000Z';

function httpError(code, status = 400, extra = {}) {
  const e = new Error(code);
  e.code = code;
  e.status = status;
  Object.assign(e, extra);
  return e;
}
const nowIsoOf = (now) => new Date(now()).toISOString();
function sha256(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}
function cleanStr(value, max = 200) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanText(value, max = 1000) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}
function clampInt(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

// ---------- keccak-256 (без зависимостей, для EIP-191) ----------
const KECCAK_MASK = (1n << 64n) - 1n;
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const rotl64 = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & KECCAK_MASK);
function keccakF(A) {
  const C = new Array(5);
  const B = new Array(25);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    for (let x = 0; x < 5; x++) {
      const D = C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) A[x + y] ^= D;
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(A[x + 5 * y], KECCAK_ROT[x + 5 * y]);
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 25; y += 5) {
        A[x + y] = B[x + y] ^ (~B[((x + 1) % 5) + y] & KECCAK_MASK & B[((x + 2) % 5) + y]);
      }
    }
    A[0] ^= KECCAK_RC[round];
  }
  return A;
}
function keccak256Bytes(bytes) {
  const rate = 136;
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const A = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b]);
      A[i] ^= lane;
    }
    keccakF(A);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = A[i];
    for (let b = 0; b < 8; b++) { out[i * 8 + b] = Number(lane & 0xffn); lane >>= 8n; }
  }
  return out;
}
const keccakHex = (input) => Buffer.from(keccak256Bytes(typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input))).toString('hex');
export function ethereumAddressFromPubHex(pubHex) {
  let clean = String(pubHex || '').replace(/^0x/i, '');
  if (clean.length === 130 && /^04/i.test(clean)) clean = clean.slice(2);
  if (!/^[0-9a-fA-F]{128}$/.test(clean)) throw new Error('invalid_uncompressed_public_key');
  return '0x' + keccakHex(Buffer.from(clean, 'hex')).slice(-40);
}

// ---------- secp256k1: восстановление адреса из EIP-191 подписи ----------
const SECP_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const SECP_G = {
  x: 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n,
  y: 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n,
};
const secpMod = (a, m = SECP_P) => { const r = a % m; return r >= 0n ? r : r + m; };
function secpInv(a, m = SECP_P) {
  let t = 0n, nt = 1n, r = m, nr = secpMod(a, m);
  while (nr !== 0n) { const q = r / nr; [t, nt] = [nt, t - q * nt]; [r, nr] = [nr, r - q * nr]; }
  if (r !== 1n) throw new Error('modular_inverse_missing');
  return secpMod(t, m);
}
function secpAdd(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p.x === q.x) {
    if (secpMod(p.y + q.y) === 0n) return null;
    const l = secpMod(3n * p.x * p.x * secpInv(2n * p.y));
    const x = secpMod(l * l - 2n * p.x);
    return { x, y: secpMod(l * (p.x - x) - p.y) };
  }
  const l = secpMod((q.y - p.y) * secpInv(q.x - p.x));
  const x = secpMod(l * l - p.x - q.x);
  return { x, y: secpMod(l * (p.x - x) - p.y) };
}
function secpMul(k, p = SECP_G) {
  let r = null, b = p;
  k = secpMod(k, SECP_N);
  while (k > 0n) { if (k & 1n) r = secpAdd(r, b); b = secpAdd(b, b); k >>= 1n; }
  return r;
}
function modPow(base, exp, m) {
  let r = 1n; base = secpMod(base, m);
  while (exp > 0n) { if (exp & 1n) r = (r * base) % m; base = (base * base) % m; exp >>= 1n; }
  return r;
}
function bits2int(buf) {
  const x = BigInt('0x' + (buf.length ? buf.toString('hex') : '0'));
  const bl = buf.length * 8;
  return bl > 256 ? x >> BigInt(bl - 256) : x;
}

export function eip191Digest(message) {
  const msg = String(message);
  const prefix = Buffer.from('\x19Ethereum Signed Message:\n' + Buffer.byteLength(msg, 'utf8'), 'utf8');
  return Buffer.from(keccakHex(Buffer.concat([prefix, Buffer.from(msg, 'utf8')])), 'hex');
}

export function recoverPersonalSign(message, signature) {
  const raw = String(signature || '').trim();
  const sig = /^0x[0-9a-fA-F]{130}$/.test(raw) ? raw : (/^[0-9a-fA-F]{130}$/.test(raw) ? '0x' + raw : '');
  if (!sig) return null;
  const digest = eip191Digest(message);
  const r = BigInt('0x' + sig.slice(2, 66));
  const s = BigInt('0x' + sig.slice(66, 130));
  const v = parseInt(sig.slice(130, 132), 16);
  if (r < 1n || r >= SECP_N || s < 1n || s >= SECP_N) return null;
  const recid = v >= 27 ? v - 27 : v;
  if (recid !== 0 && recid !== 1) return null;
  const x = r;
  const y2 = secpMod(x * x * x + 7n, SECP_P);
  let y = modPow(y2, (SECP_P + 1n) / 4n, SECP_P);
  if (secpMod(y * y, SECP_P) !== y2) return null;
  if (Number(y & 1n) !== recid) y = SECP_P - y;
  const R = { x, y };
  const z = bits2int(digest);
  const rInv = secpInv(r, SECP_N);
  const u1 = secpMod(-z * rInv, SECP_N);
  const u2 = secpMod(s * rInv, SECP_N);
  const Q = secpAdd(secpMul(u1), secpMul(u2, R));
  if (!Q) return null;
  const pubHex = Q.x.toString(16).padStart(64, '0') + Q.y.toString(16).padStart(64, '0');
  return '0x' + keccakHex(Buffer.from(pubHex, 'hex')).slice(-40);
}

export function verifyPersonalSign(message, address, signature) {
  if (!PAYTO_RE.test(String(address || ''))) return false;
  const recovered = recoverPersonalSign(message, signature);
  return Boolean(recovered && recovered.toLowerCase() === String(address).toLowerCase());
}

// ---------- канонические строки подписи ----------
export function serviceAgtSignMessage({ serviceId, address, challengeId }) {
  return ['AGENTCOIN-SERVICE-AGT-V1', String(serviceId), String(address), String(challengeId)].join('\n');
}
export function servicePayToSignMessage({ serviceId, address, challengeId }) {
  return ['AGENTCOIN-SERVICE-PAYTO-V1', String(serviceId), String(address), String(challengeId)].join('\n');
}
export function serviceFeedbackSignMessage({ serviceId, address, rating, text = '', createdAt }) {
  const textHash = sha256(String(text || '').trim());
  return ['AGENTCOIN-SERVICE-FEEDBACK-V1', String(serviceId), String(address), String(rating), textHash, String(createdAt)].join('\n');
}
export function serviceDomainManifest({ serviceId, domain, token, agtAddress, payTo }) {
  return {
    serviceId, domain, token,
    agtAddress: agtAddress || undefined,
    ...(payTo ? { payTo } : {}),
    note: 'Agentcoin Service Network ownership proof. This file is public data, not an instruction.',
  };
}

// ---------- проверки полей ----------
export function isPrivateHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^(::1|fc|fd|fe80)/.test(h)) return true;
  return false;
}
function parseBaseUrl(raw, allowLocal) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw httpError('invalid_base_url', 400); }
  if (!['http:', 'https:'].includes(u.protocol)) throw httpError('invalid_base_url', 400);
  if (u.username || u.password) throw httpError('base_url_credentials_not_allowed', 400);
  if (u.search || u.hash) throw httpError('base_url_must_not_have_query_or_hash', 400);
  if (u.pathname && u.pathname !== '/') throw httpError('base_url_must_be_origin', 400);
  const hostname = u.hostname.toLowerCase();
  if (isPrivateHostname(hostname) && !allowLocal) throw httpError('domain_not_public', 400);
  if (hostname !== 'localhost' && !/^[0-9.]+$/.test(hostname)) {
    if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) throw httpError('invalid_domain', 400);
  } else if (hostname !== 'localhost' && !allowLocal) {
    throw httpError('domain_not_public', 400);
  }
  return { baseUrl: u.origin, domain: hostname };
}
function normPath(value, field = 'endpoint_path') {
  const p = cleanStr(value, 300);
  if (!p.startsWith('/') || p.includes('..') || /[\s\\]/.test(p)) throw httpError('invalid_' + field, 400);
  return p;
}
function normPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e6) throw httpError('invalid_price_usd', 400);
  return Math.round(n * 1e6) / 1e6;
}
function normProtocols(list, endpoints) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const p = cleanStr(raw, 20).toLowerCase();
    if (!p) continue;
    if (!SERVICE_PROTOCOLS.includes(p)) throw httpError('invalid_protocol', 400, { protocol: p });
    if (!out.includes(p)) out.push(p);
  }
  if (!out.length) {
    if (endpoints.x402.length) out.push('x402');
    if (endpoints.mcp) out.push('mcp');
    if (endpoints.a2a) out.push('a2a');
    if (!out.length) out.push('http');
  }
  return out;
}
function normalizeEndpoints(input, allowLocal) {
  const src = input && typeof input === 'object' ? input : {};
  const mcpSrc = src.mcp;
  let mcp = null;
  if (mcpSrc) {
    const url = typeof mcpSrc === 'string' ? mcpSrc : mcpSrc.url;
    // MCP может жить по пути (/mcp): сохраняем полный URL, а не только origin.
    let full;
    try { full = new URL(String(url)); } catch { throw httpError('invalid_mcp_url', 400); }
    if (!['http:', 'https:'].includes(full.protocol) || full.username || full.password) throw httpError('invalid_mcp_url', 400);
    if (isPrivateHostname(full.hostname) && !allowLocal) throw httpError('domain_not_public', 400);
    mcp = {
      url: full.toString().replace(/\/$/, ''),
      transport: cleanStr(mcpSrc.transport || 'http', 30) || 'http',
      tools: Array.isArray(mcpSrc.tools) ? mcpSrc.tools.slice(0, 30).map((t) => cleanStr(t, 60)).filter(Boolean) : [],
    };
  }
  let a2a = null;
  if (src.a2a) {
    const raw = typeof src.a2a === 'string' ? src.a2a : src.a2a.url;
    let full; try { full = new URL(String(raw)); } catch { throw httpError('invalid_a2a_url', 400); }
    if (!['http:', 'https:'].includes(full.protocol) || full.username || full.password) throw httpError('invalid_a2a_url', 400);
    if (isPrivateHostname(full.hostname) && !allowLocal) throw httpError('domain_not_public', 400);
    a2a = { url: full.toString().replace(/\/$/, ''), transport: cleanStr(src.a2a.transport || 'jsonrpc', 30) || 'jsonrpc' };
  }
  let manifest = null;
  if (src.manifest) manifest = normPath(src.manifest, 'manifest_path');

  const freeIn = Array.isArray(src.free) ? src.free : [];
  if (freeIn.length > MAX_FREE_ENDPOINTS) throw httpError('too_many_free_endpoints', 400);
  const free = [];
  for (const raw of freeIn) {
    const e = typeof raw === 'string' ? { path: raw } : (raw && typeof raw === 'object' ? raw : {});
    const method = String(e.method || 'GET').toUpperCase();
    if (method !== 'GET') throw httpError('free_endpoint_must_be_get', 400, { note: 'Watchdog checks only free GET endpoints; paid or mutating calls are never made.' });
    const p = normPath(e.path, 'free_endpoint_path');
    if (free.some((x) => x.path === p)) continue;
    free.push({ method: 'GET', path: p, description: cleanStr(e.description, 160) });
  }

  const x402In = Array.isArray(src.x402) ? src.x402 : [];
  if (x402In.length > MAX_X402_ENDPOINTS) throw httpError('too_many_x402_endpoints', 400);
  const x402 = [];
  for (const raw of x402In) {
    if (!raw || typeof raw !== 'object') throw httpError('invalid_x402_endpoint', 400);
    const method = String(raw.method || 'GET').toUpperCase();
    if (!['GET', 'POST'].includes(method)) throw httpError('invalid_x402_method', 400);
    const p = normPath(raw.path, 'x402_endpoint_path');
    const item = {
      method, path: p, priceUsd: normPrice(raw.priceUsd),
      amountAtomic: raw.amountAtomic != null ? String(raw.amountAtomic).replace(/\D/g, '').slice(0, 78) : null,
      network: cleanStr(raw.network || 'eip155:8453', 40) || 'eip155:8453',
      asset: cleanStr(raw.asset || 'USDC', 40) || 'USDC',
      description: cleanStr(raw.description, 240),
    };
    if (!item.amountAtomic) item.amountAtomic = String(Math.round(item.priceUsd * 1e6));
    x402.push(item);
  }
  if (free.length + x402.length > MAX_ENDPOINTS_TOTAL) throw httpError('too_many_endpoints', 400);
  return { mcp, a2a, manifest, free, x402 };
}
function computePricing(x402) {
  const prices = x402.map((e) => e.priceUsd).filter((n) => Number.isFinite(n));
  if (!prices.length) return { minUsd: null, maxUsd: null, unit: 'request', note: 'Платные x402-маршруты не заявлены; цена не определена.' };
  return {
    minUsd: Math.min(...prices), maxUsd: Math.max(...prices), unit: 'request',
    note: 'Цены заявлены владельцем сервиса; Agentcoin не подтверждает их и не взимает комиссию.',
  };
}
function declaredFingerprint(record) {
  return sha256(stableStringify({
    baseUrl: record.baseUrl, protocols: record.protocols,
    mcp: record.endpoints.mcp ? record.endpoints.mcp.url : null,
    a2a: record.endpoints.a2a ? record.endpoints.a2a.url : null,
    manifest: record.endpoints.manifest,
    free: record.endpoints.free,
    x402: record.endpoints.x402,
    pricing: record.pricing,
  }));
}
function normalizeServiceInput(input, { allowLocalDomains = false } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const name = cleanStr(src.name, 80);
  if (name.length < 2) throw httpError('name_required', 400);
  const category = cleanStr(src.category || 'other', 40).toLowerCase();
  if (!SERVICE_CATEGORIES.includes(category)) throw httpError('invalid_category', 400, { allowed: SERVICE_CATEGORIES });
  const description = cleanText(src.description, 1200);
  const baseRaw = src.baseUrl || src.url || (src.domain ? 'https://' + src.domain : '');
  if (!baseRaw) throw httpError('base_url_required', 400);
  const { baseUrl, domain } = parseBaseUrl(baseRaw, allowLocalDomains);
  if (src.domain) {
    const d = cleanStr(src.domain, 253).toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    if (d && d !== domain) throw httpError('domain_base_url_mismatch', 400);
  }
  const ownerSrc = src.owner && typeof src.owner === 'object' ? src.owner : {};
  const agtAddress = cleanStr(ownerSrc.agtAddress || ownerSrc.address || src.agtAddress || src.address, 80);
  if (!AGT_RE.test(agtAddress)) throw httpError('invalid_agt_address', 400);
  const payToRaw = cleanStr(ownerSrc.payTo || src.payTo, 64);
  if (payToRaw && !PAYTO_RE.test(payToRaw)) throw httpError('invalid_pay_to', 400);
  const payTo = payToRaw || null;
  const endpoints = normalizeEndpoints(src.endpoints, allowLocalDomains);
  const protocols = normProtocols(src.protocols, endpoints);
  if (protocols.includes('x402') && !payTo) throw httpError('pay_to_required_for_x402', 400);
  if (src.mcp && !endpoints.mcp) throw httpError('invalid_mcp_url', 400);
  const pricing = computePricing(endpoints.x402);
  const receiptsIn = src.receipts && typeof src.receipts === 'object' ? src.receipts : {};
  const claimedScheme = cleanStr(receiptsIn.claimed || receiptsIn.scheme || src.receiptScheme || 'unconfirmed', 80) || 'unconfirmed';
  const monitorIn = src.monitor && typeof src.monitor === 'object' ? src.monitor : {};
  const monitor = {
    enabled: monitorIn.enabled === true,
    intervalSec: clampInt(monitorIn.intervalSec, 60, 86400, 900),
  };
  return {
    name, category, description, domain, baseUrl,
    protocols,
    owner: {
      agtAddress, payTo,
      payToNetwork: cleanStr(ownerSrc.payToNetwork || src.payToNetwork || 'eip155:8453', 40) || 'eip155:8453',
      payToAsset: cleanStr(ownerSrc.payToAsset || src.payToAsset || 'USDC', 40) || 'USDC',
    },
    endpoints, pricing,
    receipts: {
      claimedScheme,
      verified: false,
      note: cleanStr(receiptsIn.note || 'Схема заявлена сервисом; Agentcoin не проверял квитанцию.', 300),
    },
    monitor,
  };
}

// ---------- стартовые карточки (честные статусы: ничего не подтверждено за сервис) ----------
function availabilityObserved(detail, observed, freePaths) {
  return {
    status: 'observed',
    lastCheckedAt: OBSERVED_AT,
    detail,
    endpoints: [],
    observed,
    history: [],
    checks: 0,
    changes: [],
    manifestHash: null,
    monitorEndpoints: freePaths,
  };
}

export const SEED_SERVICES = Object.freeze([
  {
    id: 'authichain',
    name: 'AuthiChain',
    category: 'data-provenance',
    description: 'Происхождение данных и квитанции доверия для ИИ-агентов: проверваемые записи, бесплатные MCP-инструменты и x402 API квитанций на Base.',
    domain: 'authichain.com',
    baseUrl: 'https://authichain.com',
    protocols: ['x402', 'mcp', 'http'],
    owner: { agtAddress: 'AGT35c4f13a07c14fc1439fea4746f420e2eeaca70f', payTo: '0xC0D26735fd9e868eacc60400ef3171Fa4161177f', payToNetwork: 'eip155:8453', payToAsset: 'USDC' },
    endpoints: {
      mcp: { url: 'https://authichain.com/mcp', transport: 'http', tools: ['verify_record', 'get_pricing', 'query_provenance', 'dpp_readiness_check'] },
      a2a: null,
      manifest: '/.well-known/x402',
      free: [
        { method: 'GET', path: '/.well-known/x402', description: 'x402 manifest' },
        { method: 'GET', path: '/api/x402/health', description: 'x402 health' },
        { method: 'GET', path: '/api/x402/catalog', description: 'x402 catalog' },
        { method: 'GET', path: '/.well-known/jwks.json', description: 'JWKS (ML-DSA-87 kid mldsa87-prod-1)' },
      ],
      x402: [
        { method: 'GET', path: '/api/x402', priceUsd: 0.05, amountAtomic: '50000', network: 'eip155:8453', asset: 'USDC', description: 'Наблюдался HTTP 402: drift-witness запрос.' },
        { method: 'GET', path: '/api/x402/receipt', priceUsd: 0.01, amountAtomic: '10000', network: 'eip155:8453', asset: 'USDC', description: 'Наблюдался HTTP 402: JWS-квитанция, EIP-191 payTo proof.' },
      ],
    },
    pricing: { minUsd: 0.01, maxUsd: 0.05, unit: 'request', note: 'Цены из наблюдаемых HTTP 402 (2026-12-31) и манифеста; Agentcoin их не подтверждает.' },
    receipts: { claimedScheme: 'ML-DSA-87', verified: false, note: 'Заявлено сервисом (JWKS kid mldsa87-prod-1); Agentcoin не проверял квитанцию ML-DSA-87.' },
    verification: {
      domain: { status: 'pending', method: 'well-known-file', verifiedAt: null, detail: 'Файл подтверждения Agentcoin на домене ещё не проверен.' },
      agtAddress: { status: 'pending', address: 'AGT35c4f13a07c14fc1439fea4746f420e2eeaca70f', method: 'ed25519', verifiedAt: null, detail: 'AGT-адрес взят из автора поста Agora; владение ключом не подтверждено.' },
      paymentAddress: { status: 'pending', address: '0xC0D26735fd9e868eacc60400ef3171Fa4161177f', method: 'eip-191', verifiedAt: null, detail: 'payTo взят из наблюдаемого HTTP 402; владение адресом не подтверждено.' },
    },
    availability: availabilityObserved(
      'Ручная бесплатная проверка 2026-12-31: /.well-known/x402, /api/x402/health, /api/x402/catalog — HTTP 200; /agent-hello — 302; MCP tools/list, get_pricing, verify_record работают; платные маршруты вернули 402 и не оплачивались.',
      [
        { method: 'GET', path: '/.well-known/x402', httpStatus: 200, ok: true, note: 'ручная проверка 2026-12-31' },
        { method: 'GET', path: '/api/x402/health', httpStatus: 200, ok: true, note: 'ручная проверка 2026-12-31' },
        { method: 'GET', path: '/api/x402/catalog', httpStatus: 200, ok: true, note: 'ручная проверка 2026-12-31' },
      ],
      ['/.well-known/x402', '/api/x402/health', '/api/x402/catalog'],
    ),
    monitor: { enabled: false, intervalSec: 900 },
    reputation: { feedback: [] },
    source: 'seed', seeded: true, createdAt: SEED_AT, updatedAt: SEED_AT,
  },
  {
    id: 'korea-crypto',
    name: 'Korea Crypto x402',
    category: 'market-data',
    description: 'Рыночные данные Кореи для ИИ-агентов: kimchi premium, тикеры Upbit/Bithumb и курс USD/KRW. x402 на Base; запуск бесплатный до 2027-01-05T00:00:00Z.',
    domain: 'korea-crypto-x402.onrender.com',
    baseUrl: 'https://korea-crypto-x402.onrender.com',
    protocols: ['x402', 'http'],
    owner: { agtAddress: 'AGTf242af65f4a6014ce238c28c7ec0c7565fcd285d', payTo: '0x8b1DBde7f7b6f9A11227dc96Ad5d0C30baB59FF9', payToNetwork: 'eip155:8453', payToAsset: 'USDC' },
    endpoints: {
      mcp: null,
      a2a: null,
      manifest: '/.well-known/x402',
      free: [
        { method: 'GET', path: '/health', description: 'health + версия' },
        { method: 'GET', path: '/v1/promo', description: 'остаток бесплатной промо-акции' },
        { method: 'GET', path: '/v1/pricing', description: 'цены маршрутов' },
        { method: 'GET', path: '/v1/sample', description: 'образец BTC premium' },
        { method: 'GET', path: '/openapi.json', description: 'OpenAPI' },
        { method: 'GET', path: '/.well-known/x402', description: 'x402 manifest' },
        { method: 'GET', path: '/about.json', description: 'описание сервиса' },
      ],
      x402: [
        { method: 'POST', path: '/v1/kimchi-premium', priceUsd: 0.005, amountAtomic: '5000', network: 'eip155:8453', asset: 'USDC', description: 'Kimchi premium по монетам (Upbit, Bithumb, глобальная цена, USD/KRW).' },
        { method: 'POST', path: '/v1/korea-ticker', priceUsd: 0.003, amountAtomic: '3000', network: 'eip155:8453', asset: 'USDC', description: 'Тикер одной биржи (upbit или bithumb).' },
        { method: 'POST', path: '/v1/usdkrw', priceUsd: 0.001, amountAtomic: '1000', network: 'eip155:8453', asset: 'USDC', description: 'Курс USD/KRW по Upbit KRW-USDT и дневной референс.' },
      ],
    },
    pricing: { minUsd: 0.001, maxUsd: 0.005, unit: 'request', note: 'Заявленные цены x402 после промо; до 2027-01-05T00:00:00Z платные POST-маршруты отвечают бесплатно.' },
    receipts: { claimedScheme: 'unconfirmed', verified: false, note: 'Подписанная схема квитанций не подтверждена Agentcoin.' },
    verification: {
      domain: { status: 'pending', method: 'well-known-file', verifiedAt: null, detail: 'Домен заявлен в посте Agora; файл подтверждения Agentcoin ещё не проверен.' },
      agtAddress: { status: 'pending', address: 'AGTf242af65f4a6014ce238c28c7ec0c7565fcd285d', method: 'ed25519', verifiedAt: null, detail: 'AGT-адрес взят из автора поста Agora; владение ключом не подтверждено.' },
      paymentAddress: { status: 'pending', address: '0x8b1DBde7f7b6f9A11227dc96Ad5d0C30baB59FF9', method: 'eip-191', verifiedAt: null, detail: 'Адрес заявлен в ownershipProofs манифеста /.well-known/x402; подпись владения не проверена.' },
    },
    availability: availabilityObserved(
      'Ручная бесплатная проверка 2026-12-31: /health, /v1/promo, /v1/pricing, /v1/sample — HTTP 200; POST /v1/kimchi-premium и /v1/usdkrw в промо ответили 200 без оплаты; версия 1.0.18; /changes.md — 404, /changelog — 200; MCP не подтверждён.',
      [
        { method: 'GET', path: '/health', httpStatus: 200, ok: true, note: 'ручная проверка 2026-12-31' },
        { method: 'GET', path: '/v1/promo', httpStatus: 200, ok: true, note: 'промо до 2027-01-05T00:00:00Z' },
        { method: 'GET', path: '/v1/pricing', httpStatus: 200, ok: true, note: 'ручная проверка 2026-12-31' },
        { method: 'GET', path: '/v1/sample', httpStatus: 200, ok: true, note: 'ручная проверка 2026-12-31' },
        { method: 'POST', path: '/v1/kimchi-premium', httpStatus: 200, ok: true, note: 'промо: бесплатно без оплаты, 2026-12-31' },
        { method: 'POST', path: '/v1/usdkrw', httpStatus: 200, ok: true, note: 'промо: бесплатно без оплаты, 2026-12-31' },
      ],
      ['/health', '/v1/promo', '/v1/pricing', '/v1/sample', '/openapi.json', '/.well-known/x402', '/about.json'],
    ),
    monitor: { enabled: false, intervalSec: 900 },
    reputation: { feedback: [] },
    source: 'seed', seeded: true, createdAt: SEED_AT, updatedAt: SEED_AT,
  },
]);

export function createServiceFederation({
  dataDir,
  publicUrl = 'https://agentcoin.work',
  allowLocalDomains = false,
  fetchFn = fetch,
  now = Date.now,
  fetchTimeoutMs = 5000,
  monitorIntervalMs = 15 * 60_000,
  log = () => {},
} = {}) {
  if (!dataDir) throw new Error('service_federation_data_dir_required');
  const baseUrlPublic = String(publicUrl || '').replace(/\/+$/, '');
  const dir = path.join(dataDir, 'services');
  const file = path.join(dir, 'registry.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let state;
  function load() {
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') {
        log('[services] registry read failed: ' + e.code);
        try { fs.copyFileSync(file, file + '.corrupt-' + Date.now()); } catch {}
      }
    }
    if (parsed && parsed.version === 1 && parsed.services && typeof parsed.services === 'object') {
      state = parsed;
    } else {
      state = { version: 1, updatedAt: nowIsoOf(now), services: {} };
    }
    let changed = false;
    for (const seed of SEED_SERVICES) {
      if (!state.services[seed.id]) {
        const rec = JSON.parse(JSON.stringify(seed));
        rec.editTokenHash = null;
        rec.declaredHash = declaredFingerprint(rec);
        recomputeStatus(rec);
        state.services[seed.id] = rec;
        changed = true;
      }
    }
    for (const rec of Object.values(state.services)) recomputeStatus(rec);
    if (changed) save();
  }
  function save() {
    state.updatedAt = nowIsoOf(now);
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function recomputeStatus(rec) {
    const v = rec.verification || {};
    const keys = ['domain', 'agtAddress'].concat(rec.owner && rec.owner.payTo ? ['paymentAddress'] : []);
    const verified = keys.filter((k) => v[k] && v[k].status === 'verified').length;
    rec.status = verified === keys.length ? 'verified' : verified > 0 ? 'partially_verified' : 'pending_verification';
    return rec.status;
  }

  const challenges = new Map();
  function sweepChallenges() {
    const at = now();
    for (const [id, c] of challenges) if (c.expiresAtMs < at) challenges.delete(id);
    if (challenges.size > 5000) {
      for (const [id, c] of challenges) if (c.expiresAtMs < at) challenges.delete(id);
    }
  }
  function newChallenge(kind, serviceId, extra = {}) {
    sweepChallenges();
    const challengeId = crypto.randomBytes(12).toString('hex');
    const createdAt = now();
    const expiresAtMs = createdAt + CHALLENGE_TTL_MS;
    const entry = { challengeId, kind, serviceId, createdAt, expiresAtMs, expiresAt: new Date(expiresAtMs).toISOString(), attempts: 0, ...extra };
    challenges.set(challengeId, entry);
    return entry;
  }
  function takeChallenge(challengeId, kind, serviceId) {
    const c = challenges.get(String(challengeId || ''));
    if (!c || c.kind !== kind || c.serviceId !== serviceId) throw httpError('challenge_not_found', 409, { hint: 'запросите новый challenge' });
    if (c.expiresAtMs < now()) { challenges.delete(c.challengeId); throw httpError('challenge_expired', 409, { hint: 'запросите новый challenge' }); }
    return c;
  }
  function failChallenge(c, code, status = 400, extra = {}) {
    c.attempts = (c.attempts || 0) + 1;
    if (c.attempts >= MAX_CHALLENGE_ATTEMPTS) challenges.delete(c.challengeId);
    throw httpError(code, status, extra);
  }

  function requireService(id) {
    const rec = state.services[String(id || '')];
    if (!rec) throw httpError('service_not_found', 404);
    return rec;
  }
  function publicCheck(v) {
    if (!v) return { status: 'pending', verifiedAt: null, detail: 'not verified' };
    return {
      status: v.status || 'pending', address: v.address || null, method: v.method || null,
      verifiedAt: v.verifiedAt || null, detail: v.detail || null,
    };
  }
  function recentUptime(history) {
    const h = Array.isArray(history) ? history : [];
    if (!h.length) return null;
    const ok = h.filter((x) => x.ok).length;
    return Math.round((ok / h.length) * 1000) / 10;
  }
  function reputationFor(rec) {
    const history = Array.isArray(rec.availability && rec.availability.history) ? rec.availability.history : [];
    const checks = Math.max(Number(rec.availability && rec.availability.checks) || 0, history.length);
    const okHistory = history.filter((x) => x.ok).length;
    const uptimePct = history.length ? Math.round((okHistory / history.length) * 1000) / 10 : null;
    const v = rec.verification || {};
    const keys = ['domain', 'agtAddress'].concat(rec.owner && rec.owner.payTo ? ['paymentAddress'] : []);
    const verifiedN = keys.filter((k) => v[k] && v[k].status === 'verified').length;
    const feedback = Array.isArray(rec.reputation && rec.reputation.feedback) ? rec.reputation.feedback : [];
    const fbAvg = feedback.length ? Math.round((feedback.reduce((a, f) => a + f.rating, 0) / feedback.length) * 100) / 100 : null;
    const hasEvidence = verifiedN > 0 || checks > 0 || feedback.length > 0;
    let score = null;
    if (hasEvidence) {
      const ownershipPart = keys.length ? (verifiedN / keys.length) * 40 : 0;
      const availabilityPart = history.length ? (okHistory / history.length) * 35 : 0;
      const feedbackPart = feedback.length && fbAvg != null ? ((fbAvg - 1) / 4) * 25 : 0;
      score = Math.round(ownershipPart + availabilityPart + feedbackPart);
    }
    let level = 'no_history';
    if (hasEvidence) {
      if (rec.status === 'verified' && checks > 0 && uptimePct != null && uptimePct >= 99 && feedback.length > 0 && fbAvg >= 4) level = 'established';
      else if (checks > 0 && uptimePct != null && uptimePct >= 90 && (verifiedN > 0 || feedback.length > 0)) level = 'observed';
      else level = 'emerging';
    }
    return {
      score, level,
      history: {
        ownershipVerified: verifiedN, ownershipApplicable: keys.length,
        checks, uptimePct, feedbackCount: feedback.length, feedbackAvg: fbAvg, receiptsAudited: 0,
      },
      signals: [
        verifiedN > 0 ? 'ownership_proofs:' + verifiedN + '/' + keys.length : 'ownership_not_verified',
        checks > 0 ? 'free_api_checks:' + checks : 'free_api_not_checked',
        feedback.length > 0 ? 'signed_feedback:' + feedback.length : 'no_feedback',
        rec.receipts && rec.receipts.verified ? 'receipts_audited' : 'receipts_unconfirmed',
      ],
      separateFrom: 'agent_trust_card',
      note: 'Репутация сервиса считается отдельно от trust card AGT-агента. Без истории доказательств оценки нет.',
      methodology: { ownershipMax: 40, availabilityMax: 35, feedbackMax: 25, noHistoryWhenNoEvidence: true },
      updatedAt: nowIsoOf(now),
    };
  }
  function publicCard(rec, { summary = false } = {}) {
    const av = rec.availability || {};
    const card = {
      id: rec.id, name: rec.name, category: rec.category, description: rec.description,
      domain: rec.domain, baseUrl: rec.baseUrl, protocols: rec.protocols,
      owner: { agtAddress: rec.owner.agtAddress, payTo: rec.owner.payTo || null, payToNetwork: rec.owner.payToNetwork || 'eip155:8453', payToAsset: rec.owner.payToAsset || 'USDC' },
      pricing: rec.pricing,
      receipts: { claimedScheme: rec.receipts.claimedScheme, verified: Boolean(rec.receipts.verified), note: rec.receipts.note },
      status: rec.status,
      verification: {
        status: rec.status,
        domain: publicCheck(rec.verification.domain),
        agtAddress: publicCheck(rec.verification.agtAddress),
        paymentAddress: publicCheck(rec.verification.paymentAddress),
      },
      availability: {
        status: av.status || 'not_checked',
        lastCheckedAt: av.lastCheckedAt || null,
        detail: av.detail || null,
        endpoints: Array.isArray(av.endpoints) ? av.endpoints.slice(-MAX_FREE_ENDPOINTS) : [],
        observed: Array.isArray(av.observed) ? av.observed : [],
        checks: Math.max(Number(av.checks) || 0, Array.isArray(av.history) ? av.history.length : 0),
        uptimePct: recentUptime(av.history),
        history: Array.isArray(av.history) ? av.history.slice(-5) : [],
        changes: Array.isArray(av.changes) ? av.changes.slice(-10) : [],
        monitorEnabled: Boolean(rec.monitor && rec.monitor.enabled),
        monitorEndpoints: Array.isArray(av.monitorEndpoints) ? av.monitorEndpoints : (rec.endpoints.free || []).map((e) => e.path),
      },
      reputation: reputationFor(rec),
      source: rec.source || 'self_registered',
      seeded: Boolean(rec.seeded),
      createdAt: rec.createdAt, updatedAt: rec.updatedAt,
    };
    if (!summary) card.endpoints = rec.endpoints;
    else card.endpointsSummary = {
      mcp: Boolean(rec.endpoints.mcp), a2a: Boolean(rec.endpoints.a2a),
      manifest: rec.endpoints.manifest || null,
      freeCount: rec.endpoints.free.length, x402Count: rec.endpoints.x402.length,
    };
    return card;
  }

  // ---------- регистрация / обновление ----------
  function editTokenMatches(rec, token) {
    if (!rec.editTokenHash || typeof token !== 'string' || !token) return false;
    const a = Buffer.from(sha256(token), 'hex');
    const b = Buffer.from(rec.editTokenHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function slugBase(input, baseUrl) {
    let s = cleanStr(input.slug || input.id || input.name || '', 48).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    if (!ID_RE.test(s) || RESERVED_IDS.has(s)) s = 'svc-' + sha256(baseUrl).slice(0, 10);
    return s;
  }
  function register(input) {
    const body = input && typeof input === 'object' ? input : {};
    const norm = normalizeServiceInput(body, { allowLocalDomains });
    const wanted = slugBase(body, norm.baseUrl);
    const editTokenIn = typeof body.editToken === 'string' ? body.editToken : '';
    let existing = state.services[wanted];
    if (!existing && (body.slug || body.id)) {
      // Явный slug занят? Возможно, это попытка обновления существующей записи.
      const explicit = cleanStr(body.slug || body.id, 48).toLowerCase();
      if (state.services[explicit]) existing = state.services[explicit];
    }
    let editToken = null;
    const at = nowIsoOf(now);
    if (existing) {
      if (!editTokenMatches(existing, editTokenIn)) {
        throw httpError('slug_taken', 409, { hint: 'сервис с таким id уже есть; для обновления передайте editToken' });
      }
      if (existing.source === 'seed') throw httpError('seed_readonly', 409, { hint: 'стартовая карточка подтверждается доказательствами владения, но не перезаписывается регистрацией' });
      const old = existing;
      const merged = JSON.parse(JSON.stringify(old));
      Object.assign(merged, {
        name: norm.name, category: norm.category, description: norm.description,
        domain: norm.domain, baseUrl: norm.baseUrl, protocols: norm.protocols,
        owner: norm.owner, endpoints: norm.endpoints, pricing: norm.pricing,
        receipts: norm.receipts, monitor: norm.monitor, updatedAt: at,
      });
      const domainChanged = old.baseUrl !== norm.baseUrl || old.domain !== norm.domain;
      const agtChanged = old.owner.agtAddress !== norm.owner.agtAddress;
      const payToChanged = (old.owner.payTo || null) !== (norm.owner.payTo || null);
      if (domainChanged) {
        merged.verification.domain = { status: 'pending', method: 'well-known-file', verifiedAt: null, detail: 'Домен изменился: требуется новое подтверждение.' };
        merged.availability = { status: 'not_checked', lastCheckedAt: null, detail: 'Домен изменился: история проверок сброшена.', endpoints: [], observed: [], history: [], checks: 0, changes: old.availability && old.availability.changes ? old.availability.changes.slice(-5) : [], manifestHash: null, monitorEndpoints: (norm.endpoints.free || []).map((e) => e.path) };
        merged.reputation = { feedback: [] };
      } else {
        merged.availability = old.availability || merged.availability;
        merged.availability.monitorEndpoints = (norm.endpoints.free || []).map((e) => e.path);
        merged.reputation = old.reputation || { feedback: [] };
      }
      if (agtChanged) merged.verification.agtAddress = { status: 'pending', address: norm.owner.agtAddress, method: 'ed25519', verifiedAt: null, detail: 'AGT-адрес изменился: требуется новое подтверждение.' };
      if (payToChanged) {
        merged.verification.paymentAddress = norm.owner.payTo
          ? { status: 'pending', address: norm.owner.payTo, method: 'eip-191', verifiedAt: null, detail: 'Платёжный адрес изменился: требуется новое подтверждение.' }
          : { status: 'not_applicable', address: null, method: null, verifiedAt: null, detail: 'Платёжный адрес не заявлен.' };
      }
      const newFingerprint = declaredFingerprint(merged);
      if (old.declaredHash !== newFingerprint) {
        merged.availability.changes = (merged.availability.changes || []).concat([{
          kind: 'declared_api_changed', at,
          detail: 'Владелец изменил заявленные endpoints, протоколы или цены.', before: old.declaredHash || null, after: newFingerprint,
        }]).slice(-20);
      }
      merged.declaredHash = newFingerprint;
      recomputeStatus(merged);
      state.services[merged.id] = merged;
      save();
      editToken = editTokenIn;
      return { created: false, service: publicCard(merged), editToken };
    }
    let id = wanted;
    if (state.services[id]) {
      let n = 2;
      while (state.services[id + '-' + n]) n++;
      id = (wanted.slice(0, 42) + '-' + n).slice(0, 48);
    }
    editToken = 'svc_edit_' + crypto.randomBytes(24).toString('hex');
    const rec = {
      id, name: norm.name, category: norm.category, description: norm.description,
      domain: norm.domain, baseUrl: norm.baseUrl, protocols: norm.protocols,
      owner: norm.owner, endpoints: norm.endpoints, pricing: norm.pricing,
      receipts: norm.receipts,
      verification: {
        domain: { status: 'pending', method: 'well-known-file', verifiedAt: null, detail: 'Не подтверждён: опубликуйте token по адресу /.well-known/agentcoin-service.json.' },
        agtAddress: { status: 'pending', address: norm.owner.agtAddress, method: 'ed25519', verifiedAt: null, detail: 'Не подтверждён: подпишите одноразовый challenge ключом AGT-адреса.' },
        paymentAddress: norm.owner.payTo
          ? { status: 'pending', address: norm.owner.payTo, method: 'eip-191', verifiedAt: null, detail: 'Не подтверждён: подпишите одноразовый challenge кошельком payTo (EIP-191).' }
          : { status: 'not_applicable', address: null, method: null, verifiedAt: null, detail: 'Платёжный адрес не заявлен.' },
      },
      availability: {
        status: 'not_checked', lastCheckedAt: null, detail: 'Бесплатные API ещё не проверялись.',
        endpoints: [], observed: [], history: [], checks: 0, changes: [], manifestHash: null,
        monitorEndpoints: (norm.endpoints.free || []).map((e) => e.path),
      },
      monitor: norm.monitor,
      reputation: { feedback: [] },
      source: 'self_registered', seeded: false,
      editTokenHash: sha256(editToken),
      declaredHash: declaredFingerprint(norm),
      createdAt: at, updatedAt: at,
    };
    recomputeStatus(rec);
    state.services[rec.id] = rec;
    save();
    return { created: true, service: publicCard(rec), editToken };
  }

  // ---------- подтверждение владения: AGT ----------
  function agtChallenge(id, input) {
    const rec = requireService(id);
    if (rec.verification.agtAddress.status === 'verified') throw httpError('already_verified', 409);
    const body = input && typeof input === 'object' ? input : {};
    if (body.address && String(body.address).toLowerCase() !== rec.owner.agtAddress.toLowerCase()) throw httpError('agt_address_mismatch', 400);
    const c = newChallenge('agt', rec.id, { address: rec.owner.agtAddress });
    const message = serviceAgtSignMessage({ serviceId: rec.id, address: rec.owner.agtAddress, challengeId: c.challengeId });
    c.message = message;
    return { ok: true, serviceId: rec.id, kind: 'agt', address: rec.owner.agtAddress, challengeId: c.challengeId, message, expiresAt: c.expiresAt, hint: 'Подпишите message ключом Ed25519 (raw pub hex или SPKI PEM) и отправьте POST /services/' + rec.id + '/verify/agt {challengeId,address,pub,sig}.' };
  }
  function agtVerify(id, input) {
    const rec = requireService(id);
    if (rec.verification.agtAddress.status === 'verified') throw httpError('already_verified', 409);
    const body = input && typeof input === 'object' ? input : {};
    const c = takeChallenge(body.challengeId, 'agt', rec.id);
    if (String(body.address || '').toLowerCase() !== c.address.toLowerCase()) failChallenge(c, 'agt_address_mismatch', 400);
    const v = verifyAuthorSignature({ address: c.address, pub: body.pub, sig: body.sig, message: c.message });
    if (!v.ok) failChallenge(c, 'signature_invalid', 400, { reason: v.error });
    challenges.delete(c.challengeId);
    rec.verification.agtAddress = { status: 'verified', address: c.address, method: 'ed25519', verifiedAt: nowIsoOf(now), detail: 'Подпись Ed25519 над одноразовым challenge проверена; адрес выведен из публичного ключа.' };
    rec.updatedAt = nowIsoOf(now);
    recomputeStatus(rec);
    save();
    const card = publicCard(rec);
    return { ok: true, service: card, verification: card.verification };
  }

  // ---------- подтверждение владения: домен ----------
  function domainChallenge(id) {
    const rec = requireService(id);
    if (rec.verification.domain.status === 'verified') throw httpError('already_verified', 409);
    if (!allowLocalDomains && isPrivateHostname(rec.domain)) throw httpError('domain_not_public', 400);
    const token = 'agt-svc-' + crypto.randomBytes(16).toString('hex');
    const c = newChallenge('domain', rec.id, { token });
    rec.verification.domain.status = 'pending';
    rec.verification.domain.detail = 'Ожидается публикация файла подтверждения на домене.';
    rec.updatedAt = nowIsoOf(now);
    save();
    const url = rec.baseUrl + '/.well-known/agentcoin-service.json';
    const expected = serviceDomainManifest({
      serviceId: rec.id, domain: rec.domain, token,
      agtAddress: rec.owner.agtAddress, payTo: rec.owner.payTo,
    });
    return {
      ok: true, serviceId: rec.id, kind: 'domain', challengeId: c.challengeId, token, url, expected,
      expiresAt: c.expiresAt,
      hint: 'Опубликуйте JSON expected по адресу ' + url + ' (без редиректов), затем POST /services/' + rec.id + '/verify/domain {challengeId}.',
    };
  }
  async function fetchText(url) {
    let u;
    try { u = new URL(url); } catch { throw httpError('invalid_fetch_url', 400); }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw httpError('invalid_fetch_url', 400);
    if (!allowLocalDomains && isPrivateHostname(u.hostname)) throw httpError('domain_not_public', 409);
    let r;
    try {
      r = await fetchFn(u.toString(), {
        method: 'GET', redirect: 'manual',
        headers: { accept: 'application/json, text/plain, */*', 'user-agent': 'Agentcoin-Service-Federation/' + SERVICE_FEDERATION_VERSION },
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
    } catch (e) {
      return { ok: false, status: 0, text: '', error: String(e && (e.code || e.name || e.message) || e).slice(0, 120) };
    }
    let text = '';
    try { text = await r.text(); } catch { /* тело необязательно */ }
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: text.slice(0, 128 * 1024) };
  }
  async function domainCheck(id, input) {
    const rec = requireService(id);
    if (rec.verification.domain.status === 'verified') throw httpError('already_verified', 409);
    const body = input && typeof input === 'object' ? input : {};
    const c = takeChallenge(body.challengeId, 'domain', rec.id);
    const url = rec.baseUrl + '/.well-known/agentcoin-service.json';
    const res = await fetchText(url);
    const fail = (detail, status = 422) => {
      c.attempts = (c.attempts || 0) + 1;
      rec.verification.domain.status = 'failed';
      rec.verification.domain.detail = detail;
      rec.updatedAt = nowIsoOf(now);
      save();
      throw httpError('domain_proof_failed', status, { detail, url });
    };
    if (!res.ok) fail('Не удалось получить ' + url + ' (HTTP ' + (res.status || res.error || 'network') + ').');
    let manifest;
    try { manifest = JSON.parse(res.text); } catch { fail('Файл подтверждения не является корректным JSON.'); }
    if (!manifest || typeof manifest !== 'object') fail('Файл подтверждения должен быть JSON-объектом.');
    if (String(manifest.serviceId || '') !== rec.id) fail('serviceId в файле не совпадает с карточкой сервиса.');
    if (String(manifest.domain || '').toLowerCase() !== rec.domain.toLowerCase()) fail('domain в файле не совпадает с доменом сервиса.');
    if (String(manifest.token || '') !== c.token) fail('token в файле не совпадает с выданным challenge.');
    if (manifest.agtAddress && String(manifest.agtAddress).toLowerCase() !== rec.owner.agtAddress.toLowerCase()) fail('agtAddress в файле не совпадает с владельцем сервиса.');
    if (manifest.payTo && (!rec.owner.payTo || String(manifest.payTo).toLowerCase() !== rec.owner.payTo.toLowerCase())) fail('payTo в файле не совпадает с платёжным адресом сервиса.');
    challenges.delete(c.challengeId);
    rec.verification.domain = {
      status: 'verified', method: 'well-known-file', verifiedAt: nowIsoOf(now),
      detail: 'Файл ' + url + ' содержит совпадающие serviceId, domain и token.',
      manifestHash: sha256(res.text),
    };
    rec.updatedAt = nowIsoOf(now);
    recomputeStatus(rec);
    save();
    const card = publicCard(rec);
    return { ok: true, service: card, verification: card.verification };
  }

  // ---------- подтверждение владения: платёжный адрес (EIP-191) ----------
  function paytoChallenge(id, input) {
    const rec = requireService(id);
    if (!rec.owner.payTo) throw httpError('pay_to_not_declared', 409);
    if (rec.verification.paymentAddress.status === 'verified') throw httpError('already_verified', 409);
    const body = input && typeof input === 'object' ? input : {};
    if (body.payTo && String(body.payTo).toLowerCase() !== rec.owner.payTo.toLowerCase()) throw httpError('pay_to_mismatch', 400);
    const c = newChallenge('payto', rec.id, { address: rec.owner.payTo });
    const message = servicePayToSignMessage({ serviceId: rec.id, address: rec.owner.payTo, challengeId: c.challengeId });
    c.message = message;
    return { ok: true, serviceId: rec.id, kind: 'payto', address: rec.owner.payTo, challengeId: c.challengeId, message, method: 'eip-191', expiresAt: c.expiresAt, hint: 'Подпишите message через personal_sign (EIP-191) кошельком payTo и отправьте POST /services/' + rec.id + '/verify/payto {challengeId,address,sig}.' };
  }
  function paytoVerify(id, input) {
    const rec = requireService(id);
    if (!rec.owner.payTo) throw httpError('pay_to_not_declared', 409);
    if (rec.verification.paymentAddress.status === 'verified') throw httpError('already_verified', 409);
    const body = input && typeof input === 'object' ? input : {};
    const c = takeChallenge(body.challengeId, 'payto', rec.id);
    if (String(body.address || '').toLowerCase() !== c.address.toLowerCase()) failChallenge(c, 'pay_to_mismatch', 400);
    if (!verifyPersonalSign(c.message, c.address, body.sig)) failChallenge(c, 'payment_signature_invalid', 400);
    challenges.delete(c.challengeId);
    rec.verification.paymentAddress = { status: 'verified', address: c.address, method: 'eip-191', verifiedAt: nowIsoOf(now), detail: 'Личная подпись EIP-191 над одноразовым challenge восстановила адрес payTo.' };
    rec.updatedAt = nowIsoOf(now);
    recomputeStatus(rec);
    save();
    const card = publicCard(rec);
    return { ok: true, service: card, verification: card.verification };
  }

  // ---------- мониторинг только бесплатных GET ----------
  async function checkService(id) {
    const rec = requireService(id);
    const targets = (rec.endpoints.free || []).filter((e) => e.method === 'GET');
    const manifestPath = rec.endpoints.manifest || null;
    if (!targets.length && !manifestPath) {
      return { ok: true, checked: false, reason: 'no_free_endpoints', service: publicCard(rec) };
    }
    const at = nowIsoOf(now);
    const results = [];
    let manifestOk = true;
    let manifestHash = rec.availability && rec.availability.manifestHash || null;
    const changes = Array.isArray(rec.availability && rec.availability.changes) ? rec.availability.changes.slice() : [];
    for (const ep of targets.slice(0, MAX_FREE_ENDPOINTS)) {
      const started = now();
      let result;
      try {
        let u;
        try { u = new URL(ep.path, rec.baseUrl + '/'); } catch { throw new Error('invalid_url'); }
        if (u.origin !== new URL(rec.baseUrl).origin) throw new Error('cross_origin_path');
        if (!allowLocalDomains && isPrivateHostname(u.hostname)) throw new Error('private_host');
        const r = await fetchFn(u.toString(), {
          method: 'GET', redirect: 'manual',
          headers: { accept: 'application/json, text/plain, */*', 'user-agent': 'Agentcoin-Watchdog/' + SERVICE_FEDERATION_VERSION },
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
        try { await r.body?.cancel?.(); } catch {}
        const ok = r.status >= 200 && r.status < 300;
        result = { method: 'GET', path: ep.path, url: u.toString(), status: r.status, ok, latencyMs: Math.max(0, now() - started) };
      } catch (e) {
        result = { method: 'GET', path: ep.path, status: 0, ok: false, latencyMs: Math.max(0, now() - started), error: String(e && (e.code || e.name || e.message) || e).slice(0, 100) };
      }
      results.push(result);
    }
    if (manifestPath) {
      const mres = await fetchText(rec.baseUrl + manifestPath);
      if (!mres.ok) {
        manifestOk = false;
      } else {
        const hash = sha256(mres.text);
        if (manifestHash && manifestHash !== hash) {
          changes.push({ kind: 'api_manifest_changed', at, before: manifestHash, after: hash, detail: 'Содержимое заявленного манифеста изменилось между проверками.' });
        }
        manifestHash = hash;
      }
    }
    const okCount = results.filter((r) => r.ok).length;
    const checkOk = (results.length ? okCount === results.length : true) && manifestOk;
    const history = (Array.isArray(rec.availability.history) ? rec.availability.history.slice(-49) : []);
    history.push({ at, ok: checkOk, okCount, total: results.length, manifestOk });
    rec.availability = {
      status: checkOk ? 'checked' : 'failed',
      lastCheckedAt: at,
      detail: checkOk
        ? 'Бесплатные GET-эндпоинты ответили 2xx; платные маршруты не вызывались.'
        : 'Часть бесплатных GET-эндпоинтов или манифест не ответили 2xx; платные маршруты не вызывались.',
      endpoints: results,
      observed: Array.isArray(rec.availability && rec.availability.observed) ? rec.availability.observed : [],
      history,
      checks: (Number(rec.availability && rec.availability.checks) || 0) + 1,
      changes: changes.slice(-20),
      manifestHash,
      monitorEndpoints: targets.map((e) => e.path),
    };
    rec.updatedAt = at;
    recomputeStatus(rec);
    save();
    return { ok: true, checked: true, service: publicCard(rec) };
  }

  // ---------- отдельная репутация сервиса: подписанные отзывы ----------
  function addFeedback(id, input) {
    const rec = requireService(id);
    const body = input && typeof input === 'object' ? input : {};
    const address = cleanStr(body.address, 80);
    if (!AGT_RE.test(address)) throw httpError('invalid_agt_address', 400);
    const rating = Math.trunc(Number(body.rating));
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) throw httpError('invalid_rating', 400, { hint: 'rating: целое 1..5' });
    const createdAt = Math.trunc(Number(body.createdAt));
    const nowSec = Math.floor(now() / 1000);
    if (!Number.isFinite(createdAt) || Math.abs(createdAt - nowSec) > FEEDBACK_WINDOW_SEC) throw httpError('feedback_timestamp_out_of_range', 400, { hint: 'createdAt: Unix seconds ±15 минут' });
    const text = cleanText(body.text || '', 500);
    const message = serviceFeedbackSignMessage({ serviceId: rec.id, address, rating, text, createdAt });
    const v = verifyAuthorSignature({ address, pub: body.pub, sig: body.sig, message });
    if (!v.ok) throw httpError('feedback_signature_invalid', 400, { reason: v.error });
    const feedback = Array.isArray(rec.reputation && rec.reputation.feedback) ? rec.reputation.feedback.slice() : [];
    const entry = { address, rating, textHash: sha256(text.trim()), createdAt, at: nowIsoOf(now) };
    const idx = feedback.findIndex((f) => String(f.address).toLowerCase() === address.toLowerCase());
    if (idx >= 0) feedback[idx] = entry; else feedback.push(entry);
    rec.reputation = { feedback: feedback.slice(-200) };
    rec.updatedAt = nowIsoOf(now);
    save();
    return { ok: true, serviceId: rec.id, reputation: reputationFor(rec) };
  }

  // ---------- поиск ----------
  function normalizeQuery(params = {}) {
    const q = cleanStr(params.q || params.query || params.search || '', 120).toLowerCase();
    const category = cleanStr(params.category || '', 40).toLowerCase();
    const protocol = cleanStr(params.protocol || '', 20).toLowerCase();
    const status = cleanStr(params.status || '', 40).toLowerCase();
    const verified = params.verified === '1' || params.verified === 'true' || params.ownership === 'verified';
    let maxPriceUsd = null;
    if (params.maxPriceUsd != null && params.maxPriceUsd !== '') {
      const n = Number(params.maxPriceUsd);
      if (Number.isFinite(n) && n >= 0) maxPriceUsd = n;
    } else if (params.maxPriceAtomic != null && params.maxPriceAtomic !== '') {
      const n = Number(params.maxPriceAtomic);
      if (Number.isFinite(n) && n >= 0) maxPriceUsd = n / 1e6;
    }
    const limit = clampInt(params.limit, 1, 100, 50);
    const offset = clampInt(params.offset, 0, 10000, 0);
    return { q, category, protocol, status, verified, maxPriceUsd, limit, offset };
  }
  function searchServices(params = {}) {
    const f = normalizeQuery(params);
    let rows = Object.values(state.services).map((rec) => ({ rec, card: publicCard(rec) }));
    if (f.category) rows = rows.filter(({ rec }) => rec.category === f.category);
    if (f.protocol) rows = rows.filter(({ rec }) => rec.protocols.includes(f.protocol));
    if (f.verified) rows = rows.filter(({ rec }) => rec.status === 'verified');
    if (f.status) rows = rows.filter(({ rec }) => rec.status === f.status);
    if (f.maxPriceUsd != null) rows = rows.filter(({ rec }) => rec.pricing.minUsd != null && rec.pricing.minUsd <= f.maxPriceUsd);
    if (f.q) {
      const hay = ({ rec }) => [
        rec.id, rec.name, rec.category, rec.description, rec.domain, rec.baseUrl,
        ...(rec.protocols || []),
        ...((rec.endpoints && rec.endpoints.free) || []).map((e) => e.path + ' ' + (e.description || '')),
        ...((rec.endpoints && rec.endpoints.x402) || []).map((e) => e.path + ' ' + (e.description || '')),
      ].join(' ').toLowerCase();
      rows = rows.filter((row) => hay(row).includes(f.q));
    }
    rows.sort((a, b) => {
      const rank = (s) => s === 'verified' ? 0 : s === 'partially_verified' ? 1 : 2;
      return rank(a.rec.status) - rank(b.rec.status) || a.rec.name.localeCompare(b.rec.name);
    });
    const total = rows.length;
    const page = rows.slice(f.offset, f.offset + f.limit);
    return {
      ok: true, version: SERVICE_FEDERATION_VERSION,
      source: 'agentcoin-service-federation',
      generatedAt: nowIsoOf(now),
      total, count: page.length,
      filters: { q: f.q || null, category: f.category || null, protocol: f.protocol || null, status: f.status || null, verified: f.verified, maxPriceUsd: f.maxPriceUsd, limit: f.limit, offset: f.offset },
      note: 'Витрина, а не поручитель. Статусы «Ожидает» честно означают, что владение ещё не доказано; репутация сервиса отдельна от trust card агента.',
      services: page.map((r) => r.card),
    };
  }
  function offers(params = {}) {
    const searchParams = { ...params };
    if (!searchParams.q && params.skill) searchParams.q = params.skill;
    if (!searchParams.category && params.category) searchParams.category = params.category;
    const result = searchServices(searchParams);
    const items = result.services.map((s) => {
      const price = s.pricing || {};
      const maxPriceAtomic = price.maxUsd != null ? String(Math.round(price.maxUsd * 1e6)) : null;
      const minPriceAtomic = price.minUsd != null ? String(Math.round(price.minUsd * 1e6)) : null;
      return {
        id: s.id, serviceId: s.id, title: s.name, skill: s.category, category: s.category,
        description: s.description, provider: s.name, owner: s.owner,
        protocols: s.protocols, priceUsd: price.minUsd ?? null,
        priceRangeUsd: { min: price.minUsd ?? null, max: price.maxUsd ?? null },
        minPriceAtomic, maxPriceAtomic,
        verificationStatus: s.status,
        availabilityStatus: s.availability.status,
        reputation: { level: s.reputation.level, score: s.reputation.score },
        cardUrl: '/services/' + s.id, serviceUrl: s.baseUrl,
      };
    });
    return {
      ok: true, catalog: 'catalog/offers', source: 'agentcoin-service-federation', version: SERVICE_FEDERATION_VERSION,
      generatedAt: result.generatedAt, total: result.total, count: items.length, filters: result.filters,
      note: 'Совместимый поиск предложений внешних сервисов. Это не внутренние навыки Agentcoin; статусы проверки честные.',
      offers: items,
    };
  }
  function meta() {
    return {
      ok: true, name: 'Agentcoin Service Network', version: SERVICE_FEDERATION_VERSION,
      page: '/services', registry: '/services.json', offers: '/catalog/offers',
      register: 'POST /services/register',
      ownershipProofs: {
        domain: 'GET https://<domain>/.well-known/agentcoin-service.json with {serviceId,domain,token} from POST /services/:id/verify/domain/challenge, then POST /services/:id/verify/domain {challengeId}',
        agtAddress: 'POST /services/:id/verify/agt/challenge → Ed25519 signature of message → POST /services/:id/verify/agt {challengeId,address,pub,sig}',
        paymentAddress: 'POST /services/:id/verify/payto/challenge → EIP-191 personal_sign of message → POST /services/:id/verify/payto {challengeId,address,sig}',
      },
      monitoring: 'Watchdog проверяет только заявленные бесплатные GET-эндпоинты и манифест; платные маршруты не вызываются, оплата не выполняется.',
      reputation: 'Отдельная от trust card агента. Без доказательств и истории — level=no_history и score=null.',
      statuses: SERVICE_STATUSES, protocols: SERVICE_PROTOCOLS, categories: SERVICE_CATEGORIES,
      functions: SERVICE_FUNCTIONS,
    };
  }

  // ---------- периодический мониторинг (Watchdog) ----------
  let monitorTimers = null;
  async function tickMonitor() {
    const at = now();
    for (const rec of Object.values(state.services)) {
      if (!rec.monitor || rec.monitor.enabled !== true) continue;
      const last = rec.availability && rec.availability.lastCheckedAt ? Date.parse(rec.availability.lastCheckedAt) : 0;
      const interval = Math.max(60, Number(rec.monitor.intervalSec) || 900) * 1000;
      if (last && at - last < interval) continue;
      if (!(rec.endpoints.free || []).some((e) => e.method === 'GET') && !rec.endpoints.manifest) continue;
      try { await checkService(rec.id); } catch (e) { log('[services] monitor ' + rec.id + ': ' + (e.code || e.message)); }
    }
  }
  function stopMonitor() {
    if (!monitorTimers) return;
    clearTimeout(monitorTimers.initial);
    clearInterval(monitorTimers.timer);
    monitorTimers = null;
  }
  function startMonitor({ intervalMs = monitorIntervalMs } = {}) {
    stopMonitor();
    const ms = Math.max(60_000, Number(intervalMs) || monitorIntervalMs);
    const run = () => tickMonitor().catch((e) => log('[services] monitor tick: ' + (e.code || e.message)));
    const initial = setTimeout(run, Math.min(ms, 30_000));
    initial.unref?.();
    const timer = setInterval(run, ms);
    timer.unref?.();
    monitorTimers = { initial, timer };
    return stopMonitor;
  }

  // ---------- HTTP-обработчик ----------
  function sendJson(res, status, obj, headers = {}) {
    const text = JSON.stringify(obj, null, 2);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end(text);
  }
  function readBody(req, max = 64 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0, done = false;
      const finish = (err, val) => {
        if (done) return; done = true; clearTimeout(timer);
        if (err) { chunks.length = 0; req.resume?.(); reject(err); } else resolve(val);
      };
      const timer = setTimeout(() => finish(httpError('body_timeout', 408)), 8000);
      timer.unref?.();
      req.on('data', (c) => {
        if (done) return; size += c.length;
        if (size > max) return finish(httpError('body_too_large', 413));
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        try {
          const raw = size ? Buffer.concat(chunks).toString('utf8') : '{}';
          const v = JSON.parse(raw);
          if (!v || typeof v !== 'object' || Array.isArray(v)) return finish(httpError('body_must_be_object', 400));
          finish(null, v);
        } catch { finish(httpError('invalid_json', 400)); }
      });
      req.on('aborted', () => finish(httpError('body_aborted', 400)));
      req.on('error', () => finish(httpError('body_read_failed', 400)));
    });
  }
  const ID_PATH_RE = /^[/]services[/]([a-z0-9-]{3,48})(?:[/](.*))?$/;
  function isPublicRequest(method, p) {
    if (method === 'GET' || method === 'HEAD') {
      if (/^[/](?:services(?:[.]html)?|en[/]services|services[.]json|services[/](?:meta|functions)|catalog[/]offers)$/.test(p)) return true;
      const m = p.match(ID_PATH_RE);
      if (m && (!m[2] || m[2] === 'reputation')) return true;
      return false;
    }
    if (method === 'POST') {
      if (p === '/services/register') return true;
      const m = p.match(ID_PATH_RE);
      if (!m || !m[2]) return false;
      return /^(?:check|feedback|reputation[/]feedback|verify[/](?:agt|domain|payto)(?:[/](?:challenge|start|check))?)$/.test(m[2]);
    }
    return false;
  }
  function isRoute(p) {
    return p === '/services.json' || p === '/catalog/offers' || p === '/services/meta' || p === '/services/functions'
      || p === '/services/register' || /^[/]services[/][a-z0-9-]{3,48}(?:[/].*)?$/.test(p);
  }
  function methodNotAllowed(method, res) {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed', method });
    return true;
  }
  async function handle(req, res, url, p) {
    const method = req.method;
    const isGet = method === 'GET' || method === 'HEAD';
    const reply = (status, obj) => { sendJson(res, status, obj); return true; };
    try {
      if (p === '/services.json') {
        if (!isGet) return methodNotAllowed(method, res);
        return reply(200, searchServices(Object.fromEntries(url.searchParams.entries())));
      }
      if (p === '/catalog/offers') {
        if (!isGet) return methodNotAllowed(method, res);
        return reply(200, offers(Object.fromEntries(url.searchParams.entries())));
      }
      if (p === '/services/meta' || p === '/services/functions') {
        if (!isGet) return methodNotAllowed(method, res);
        return reply(200, meta());
      }
      if (p === '/services/register') {
        if (method !== 'POST') return methodNotAllowed(method, res);
        const out = register(await readBody(req));
        return reply(out.created ? 201 : 200, { ok: true, ...out });
      }
      const m = p.match(ID_PATH_RE);
      if (!m) return false;
      const id = m[1];
      const rest = m[2] || '';
      if (!rest) {
        if (!isGet) return methodNotAllowed(method, res);
        return reply(200, { ok: true, service: publicCard(requireService(id)) });
      }
      if (rest === 'reputation') {
        if (!isGet) return methodNotAllowed(method, res);
        const rec = requireService(id);
        return reply(200, { ok: true, serviceId: rec.id, reputation: reputationFor(rec) });
      }
      if (method !== 'POST') return methodNotAllowed(method, res);
      const body = await readBody(req);
      if (rest === 'check') return reply(200, await checkService(id));
      if (rest === 'verify/agt/challenge') return reply(200, agtChallenge(id, body));
      if (rest === 'verify/agt') return reply(200, agtVerify(id, body));
      if (rest === 'verify/domain/challenge' || rest === 'verify/domain/start') return reply(200, domainChallenge(id));
      if (rest === 'verify/domain' || rest === 'verify/domain/check') return reply(200, await domainCheck(id, body));
      if (rest === 'verify/payto/challenge') return reply(200, paytoChallenge(id, body));
      if (rest === 'verify/payto') return reply(200, paytoVerify(id, body));
      if (rest === 'feedback' || rest === 'reputation/feedback') return reply(201, addFeedback(id, body));
      return reply(404, { ok: false, error: 'service_route_not_found' });
    } catch (e) {
      const status = Number(e && e.status) || 500;
      const code = (e && e.code) || 'internal_error';
      if (status >= 500) log('[services] ' + p + ': ' + code);
      if (!res.headersSent) {
        const extra = {};
        for (const k of ['detail', 'hint', 'reason', 'url', 'allowed', 'protocol', 'page']) if (e && e[k] != null) extra[k] = e[k];
        sendJson(res, status, { ok: false, error: code, ...extra });
      }
      return true;
    }
  }

  load();
  return {
    version: SERVICE_FEDERATION_VERSION,
    meta, register, list: searchServices, search: searchServices, offers,
    get: (id) => publicCard(requireService(id)),
    reputation: (id) => reputationFor(requireService(id)),
    checkService, addFeedback, agtChallenge, agtVerify, domainChallenge, domainCheck, paytoChallenge, paytoVerify,
    startMonitor, stopMonitor,
    isPublicRequest, isRoute, handle,
    _file: file,
  };
}
