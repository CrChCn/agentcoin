// Shared colony protocol: signatures, limits, payload validation and task catalog.
// Used by node1 colony service and the Cloudflare Worker (no Node-only imports).

export const COLONY_VERSION = 1;
export const COLONY_PREFIX = '/api/colony/v1';
export const COLONY_PATHS = Object.freeze({
  register: `${COLONY_PREFIX}/register`,
  heartbeat: `${COLONY_PREFIX}/heartbeat`,
  receipts: `${COLONY_PREFIX}/receipts`,
  jobs: `${COLONY_PREFIX}/jobs`,
  nodes: `${COLONY_PREFIX}/nodes`,
});
export const SIGNING_PREFIX = 'AGT-COLONY-V1';
export const MICRO_AGT = 1_000_000_000n; // 1 AGT = 1e9 units, same scale as core.mjs MGNT_SCALE.

export const BASE_SEPOLIA = 'eip155:84532';
export const BASE_MAINNET = 'eip155:8453';
export const USDC_BY_NETWORK = Object.freeze({
  [BASE_SEPOLIA]: {
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    name: 'USD Coin',
    version: '2',
  },
  [BASE_MAINNET]: {
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    name: 'USD Coin',
    version: '2',
  },
});

// Skills of an AI colony node. `priceAgt` is an internal accounting price in whole AGT.
export const TASKS = Object.freeze({
  summarize: Object.freeze({ priceAgt: 5, ai: true, kind: 'text', model: 'fast', title: 'Краткий разбор текста' }),
  translate: Object.freeze({ priceAgt: 10, ai: true, kind: 'text', model: 'fast', title: 'Перевод текста' }),
  post_draft: Object.freeze({ priceAgt: 20, ai: true, kind: 'text', model: 'fast', title: 'Черновик поста' }),
  assistant: Object.freeze({ priceAgt: 40, ai: true, kind: 'text', model: 'fast', title: 'Короткий ответ на вопрос' }),
  ad_copy: Object.freeze({ priceAgt: 50, ai: true, kind: 'text', model: 'fast', title: 'Рекламный текст' }),
  code_review: Object.freeze({ priceAgt: 80, ai: true, kind: 'text', model: 'fast', title: 'Разбор кода' }),
  video_script: Object.freeze({ priceAgt: 100, ai: true, kind: 'text', model: 'fast', title: 'Сценарий короткого ролика' }),
  image: Object.freeze({ priceAgt: 200, ai: true, kind: 'image', model: 'image', title: 'Генерация изображения' }),
  status: Object.freeze({ priceAgt: 0, ai: false, kind: 'status', model: 'none', title: 'Статус ноды' }),
});

export const DEFAULT_LIMITS = Object.freeze({
  network: BASE_SEPOLIA,
  spawnPriceAtomic: '2000000', // 2 USDC (6 decimals)
  maxNodes: 2,
  maxChildrenPerNode: 1,
  maxDepth: 1,
  heartbeatSec: 60,
  offlineSec: 300,
  spawnLockTtlMs: 15 * 60_000,
  bodyBytes: 16 * 1024,
  workPerMinute: 10,
  workPerDay: 200,
  aiDailyCalls: 200,
  maxInputChars: 4000,
  maxOutputChars: 2000,
  aiMaxTokens: 200,
  aiImageMaxOutputChars: 2_000_000,
  aiTimeoutMs: 8000,
  receiptsPerBatch: 20,
  maxReceiptsOutbox: 100,
  authFailuresPerMinute: 10,
  authBlockSec: 300,
  clockSkewSec: 300,
  nonceTtlSec: 600,
  parentShareBps: 7000,
  protocolShareBps: 3000,
  agtRewardBudgetMicro: (1000n * MICRO_AGT).toString(),
});

export class ColonyError extends Error {
  constructor(code, status = 400, extra = {}) {
    super(code);
    this.name = 'ColonyError';
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function hasExactKeys(value, allowed, required = []) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((k) => !allowed.includes(k))) return false;
  return required.every((k) => Object.prototype.hasOwnProperty.call(value, k));
}

export function assertInt(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ColonyError(`invalid_${name}`, 400);
  }
  return value;
}

export function assertString(value, name, min = 1, max = 4000) {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new ColonyError(`invalid_${name}`, 400);
  }
  return value;
}

export function validateNodeId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{2,39}$/.test(value)) {
    throw new ColonyError('invalid_node_id', 400);
  }
  return value;
}

export function validateName(value) {
  if (typeof value !== 'string') throw new ColonyError('invalid_name', 400);
  const name = value.trim();
  if (name.length < 1 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new ColonyError('invalid_name', 400);
  }
  return name;
}

export function validateNonce(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(value)) {
    throw new ColonyError('invalid_nonce', 400);
  }
  return value;
}

export function validateTimestamp(value) {
  if (!Number.isSafeInteger(value) || value < 1_000_000_000 || value > 9_999_999_999) {
    throw new ColonyError('invalid_timestamp', 400);
  }
  return value;
}

export function validatePublicKeyJwk(jwk) {
  if (!isPlainObject(jwk) || jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    throw new ColonyError('invalid_public_key', 400);
  }
  if (Object.keys(jwk).some((k) => !['kty', 'crv', 'x', 'y', 'ext', 'key_ops'].includes(k))) {
    throw new ColonyError('invalid_public_key', 400);
  }
  for (const c of ['x', 'y']) {
    if (typeof jwk[c] !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(jwk[c])) {
      throw new ColonyError('invalid_public_key', 400);
    }
  }
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}

export function validateApiBase(value) {
  let u;
  try { u = new URL(String(value)); } catch { throw new ColonyError('invalid_api_base', 400); }
  if (u.username || u.password || u.hash) throw new ColonyError('invalid_api_base', 400);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname))) {
    throw new ColonyError('invalid_api_base', 400);
  }
  if (u.href.length > 300) throw new ColonyError('invalid_api_base', 400);
  return u.href.replace(/\/+$/, '');
}

export function validateServices(services) {
  if (!Array.isArray(services) || services.length < 1 || services.length > 10) {
    throw new ColonyError('invalid_services', 400);
  }
  const seen = new Set();
  const out = [];
  for (const item of services) {
    if (!hasExactKeys(item, ['id', 'priceAgt'], ['id', 'priceAgt'])) {
      throw new ColonyError('invalid_services', 400);
    }
    if (typeof item.id !== 'string' || !Object.prototype.hasOwnProperty.call(TASKS, item.id)) {
      throw new ColonyError('invalid_services', 400);
    }
    if (seen.has(item.id)) throw new ColonyError('invalid_services', 400);
    assertInt(item.priceAgt, 'price_agt', 0, 1_000_000);
    seen.add(item.id);
    out.push({ id: item.id, priceAgt: item.priceAgt });
  }
  return out;
}

export function defaultServices() {
  return Object.entries(TASKS).map(([id, task]) => ({ id, priceAgt: task.priceAgt }));
}

export function validatePaymentRef(value) {
  if (typeof value !== 'string' || value.length < 4 || value.length > 200 || !/^[A-Za-z0-9:._-]+$/.test(value)) {
    throw new ColonyError('invalid_payment_ref', 400);
  }
  return value;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export function validateSpawnPayment(spawn) {
  if (!hasExactKeys(spawn, ['paymentRef', 'network', 'amountMicroUsdc', 'payer', 'asset', 'payTo'], ['paymentRef', 'network', 'amountMicroUsdc'])) {
    throw new ColonyError('invalid_spawn_payment', 400);
  }
  const paymentRef = validatePaymentRef(spawn.paymentRef);
  if (typeof spawn.network !== 'string' || !/^eip155:\d+$/.test(spawn.network)) {
    throw new ColonyError('invalid_spawn_network', 400);
  }
  if (typeof spawn.amountMicroUsdc !== 'string' || !/^[0-9]{1,20}$/.test(spawn.amountMicroUsdc)) {
    throw new ColonyError('invalid_spawn_amount', 400);
  }
  const out = { paymentRef, network: spawn.network, amountMicroUsdc: spawn.amountMicroUsdc };
  for (const key of ['payer', 'asset', 'payTo']) {
    if (spawn[key] === undefined || spawn[key] === null || spawn[key] === '') continue;
    if (typeof spawn[key] !== 'string' || !ADDRESS_RE.test(spawn[key])) {
      throw new ColonyError(`invalid_spawn_${key}`, 400);
    }
    out[key] = spawn[key];
  }
  return out;
}

export function validateRegisterPayload(payload) {
  const allowed = ['v', 'type', 'nodeId', 'parentId', 'name', 'publicKey', 'apiBase', 'services', 'spawn', 'ts', 'nonce'];
  if (!hasExactKeys(payload, allowed, ['v', 'type', 'nodeId', 'parentId', 'name', 'publicKey', 'apiBase', 'services', 'spawn', 'ts', 'nonce'])) {
    throw new ColonyError('invalid_register_payload', 400);
  }
  if (payload.v !== COLONY_VERSION || payload.type !== 'register') throw new ColonyError('invalid_register_payload', 400);
  const nodeId = validateNodeId(payload.nodeId);
  const parentId = payload.parentId === null ? null : validateNodeId(payload.parentId);
  if (parentId === nodeId) throw new ColonyError('invalid_parent', 400);
  const name = validateName(payload.name);
  const publicKey = validatePublicKeyJwk(payload.publicKey);
  const apiBase = validateApiBase(payload.apiBase);
  const services = validateServices(payload.services);
  const spawn = payload.spawn === null ? null : validateSpawnPayment(payload.spawn);
  const ts = validateTimestamp(payload.ts);
  const nonce = validateNonce(payload.nonce);
  if (parentId !== null && spawn === null) throw new ColonyError('spawn_payment_required', 400);
  if (parentId === null && spawn !== null) throw new ColonyError('root_spawn_payment_forbidden', 400);
  return { v: COLONY_VERSION, type: 'register', nodeId, parentId, name, publicKey, apiBase, services, spawn, ts, nonce };
}

export function validateHeartbeatPayload(payload) {
  if (!hasExactKeys(payload, ['v', 'type', 'nodeId', 'status', 'stats', 'ts', 'nonce'], ['v', 'type', 'nodeId', 'status', 'ts', 'nonce'])) {
    throw new ColonyError('invalid_heartbeat_payload', 400);
  }
  if (payload.v !== COLONY_VERSION || payload.type !== 'heartbeat' || payload.status !== 'online') {
    throw new ColonyError('invalid_heartbeat_payload', 400);
  }
  const stats = payload.stats === undefined ? {} : payload.stats;
  if (!isPlainObject(stats) || Object.keys(stats).length > 8) throw new ColonyError('invalid_heartbeat_stats', 400);
  const cleanStats = {};
  for (const [k, v] of Object.entries(stats)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(k) || !Number.isFinite(v)) throw new ColonyError('invalid_heartbeat_stats', 400);
    cleanStats[k] = v;
  }
  return {
    v: COLONY_VERSION,
    type: 'heartbeat',
    nodeId: validateNodeId(payload.nodeId),
    status: 'online',
    stats: cleanStats,
    ts: validateTimestamp(payload.ts),
    nonce: validateNonce(payload.nonce),
  };
}

export function validateReceiptsPayload(payload) {
  if (!hasExactKeys(payload, ['v', 'type', 'nodeId', 'receipts', 'ts', 'nonce'], ['v', 'type', 'nodeId', 'receipts', 'ts', 'nonce'])) {
    throw new ColonyError('invalid_receipts_payload', 400);
  }
  if (payload.v !== COLONY_VERSION || payload.type !== 'receipts') throw new ColonyError('invalid_receipts_payload', 400);
  if (!Array.isArray(payload.receipts) || payload.receipts.length < 1 || payload.receipts.length > DEFAULT_LIMITS.receiptsPerBatch) {
    throw new ColonyError('invalid_receipts_payload', 400);
  }
  const receipts = payload.receipts.map((r) => {
    if (!hasExactKeys(r, ['receiptId', 'task', 'units', 'priceAgt', 'resultHash', 'jobId', 'ts'], ['receiptId', 'task', 'units', 'priceAgt', 'resultHash', 'ts'])) {
      throw new ColonyError('invalid_receipt', 400);
    }
    if (typeof r.receiptId !== 'string' || !/^rcpt_[A-Za-z0-9_-]{6,80}$/.test(r.receiptId)) throw new ColonyError('invalid_receipt_id', 400);
    if (typeof r.task !== 'string' || !Object.prototype.hasOwnProperty.call(TASKS, r.task)) throw new ColonyError('invalid_task', 400);
    assertInt(r.units, 'units', 1, 100);
    assertInt(r.priceAgt, 'price_agt', 0, 1_000_000);
    if (typeof r.resultHash !== 'string' || !/^[0-9a-f]{64}$/.test(r.resultHash)) throw new ColonyError('invalid_result_hash', 400);
    if (r.jobId !== undefined && r.jobId !== null && r.jobId !== '') {
      if (typeof r.jobId !== 'string' || !/^[A-Za-z0-9_.:-]{3,80}$/.test(r.jobId)) throw new ColonyError('invalid_job_id', 400);
    }
    const ts = validateTimestamp(r.ts);
    const out = { receiptId: r.receiptId, task: r.task, units: r.units, priceAgt: r.priceAgt, resultHash: r.resultHash, ts };
    if (r.jobId) out.jobId = r.jobId;
    return out;
  });
  return {
    v: COLONY_VERSION,
    type: 'receipts',
    nodeId: validateNodeId(payload.nodeId),
    receipts,
    ts: validateTimestamp(payload.ts),
    nonce: validateNonce(payload.nonce),
  };
}

export function validateWorkRequest(body, limits = DEFAULT_LIMITS) {
  if (!hasExactKeys(body, ['task', 'input', 'jobId'], ['task'])) throw new ColonyError('invalid_work_body', 400);
  if (typeof body.task !== 'string' || !Object.prototype.hasOwnProperty.call(TASKS, body.task)) {
    throw new ColonyError('unsupported_task', 400);
  }
  const task = TASKS[body.task];
  let text = '';
  if (body.input !== undefined) {
    if (!isPlainObject(body.input) || Object.keys(body.input).some((k) => k !== 'text')) {
      throw new ColonyError('invalid_input', 400);
    }
    if (body.input.text !== undefined) {
      if (typeof body.input.text !== 'string' || !body.input.text.trim() || body.input.text.length > limits.maxInputChars) {
        throw new ColonyError('invalid_input', 400);
      }
      text = body.input.text;
    }
  }
  if (task.ai && !text) throw new ColonyError('input_required', 400);
  if (task.ai && containsSecret(text)) throw new ColonyError('secrets_not_allowed', 400);
  let jobId = null;
  if (body.jobId !== undefined && body.jobId !== null && body.jobId !== '') {
    if (typeof body.jobId !== 'string' || !/^[A-Za-z0-9_.:-]{3,80}$/.test(body.jobId)) throw new ColonyError('invalid_job_id', 400);
    jobId = body.jobId;
  }
  return { task: body.task, input: { text }, jobId };
}

export function agtToMicro(value) {
  const s = typeof value === 'string' ? value.trim() : (Number.isFinite(value) ? String(value) : '');
  if (!/^\d+(\.\d{1,9})?$/.test(s)) throw new ColonyError('invalid_agt_amount', 400);
  const [whole, frac = ''] = s.split('.');
  const micro = BigInt(whole) * MICRO_AGT + BigInt((frac + '000000000').slice(0, 9));
  if (micro <= 0n) throw new ColonyError('invalid_agt_amount', 400);
  return micro;
}

export function validateJobRequest(body) {
  if (!hasExactKeys(body, ['jobId', 'nodeId', 'task', 'rewardAgt', 'paymentRef'], ['jobId', 'nodeId', 'task', 'rewardAgt', 'paymentRef'])) {
    throw new ColonyError('invalid_job_payload', 400);
  }
  if (typeof body.jobId !== 'string' || !/^[A-Za-z0-9_.:-]{3,80}$/.test(body.jobId)) throw new ColonyError('invalid_job_id', 400);
  if (typeof body.task !== 'string' || !Object.prototype.hasOwnProperty.call(TASKS, body.task)) throw new ColonyError('invalid_task', 400);
  const rewardAgtMicro = agtToMicro(body.rewardAgt);
  if (rewardAgtMicro > 10_000n * MICRO_AGT) throw new ColonyError('reward_too_large', 400);
  return {
    jobId: body.jobId,
    nodeId: validateNodeId(body.nodeId),
    task: body.task,
    rewardAgtMicro: rewardAgtMicro.toString(),
    paymentRef: validatePaymentRef(body.paymentRef),
  };
}

// A guard against accidental secret disclosure, not a complete detector.
export function containsSecret(text) {
  const s = String(text || '');
  return /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----/i.test(s)
    || /(?:private[ _-]?key|mnemonic|seed[ _-]?phrase|password|парол[ья]|приватн\S*\s+ключ|секретн\S*\s+ключ)\s*[=:]\s*\S+/i.test(s)
    || /\b[0-9a-f]{64,}\b/i.test(s);
}

export function bytesToBase64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid_base64url');
  const pad = '='.repeat((4 - (value.length % 4)) % 4);
  const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function randomHex(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomNonce() {
  return `n_${randomHex(16)}`;
}

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function publicJwk(jwk) {
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}

export async function generateNodeKeypair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicKey: publicJwk(pub), privateKey: priv };
}

export async function requestSigningString({ method, path, body, ts, nonce, nodeId }) {
  const bodyHash = await sha256Hex(typeof body === 'string' ? body : '');
  return [SIGNING_PREFIX, String(method || '').toUpperCase(), String(path || ''), bodyHash, String(ts), String(nonce), String(nodeId)].join('\n');
}

export async function signRequest({ privateKeyJwk, nodeId, method, path, body = '', ts, nonce }) {
  const key = await crypto.subtle.importKey(
    'jwk',
    privateKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const message = await requestSigningString({ method, path, body, ts, nonce, nodeId });
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(message));
  return bytesToBase64url(new Uint8Array(signature));
}

export async function verifyRequestSignature({ publicKeyJwk, nodeId, method, path, body = '', ts, nonce, sig, nowSec, maxSkewSec = DEFAULT_LIMITS.clockSkewSec }) {
  try {
    const tsNum = Number(ts);
    if (!Number.isSafeInteger(tsNum) || Math.abs(nowSec - tsNum) > maxSkewSec) return { ok: false, reason: 'timestamp_skew' };
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return { ok: false, reason: 'invalid_nonce' };
    if (typeof sig !== 'string') return { ok: false, reason: 'invalid_signature' };
    const jwk = validatePublicKeyJwk(publicKeyJwk);
    const key = await crypto.subtle.importKey(
      'jwk',
      { ...jwk, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const signature = base64urlToBytes(sig);
    if (signature.length !== 64) return { ok: false, reason: 'invalid_signature' };
    const message = await requestSigningString({ method, path, body, ts: tsNum, nonce, nodeId });
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, new TextEncoder().encode(message));
    return ok ? { ok: true } : { ok: false, reason: 'invalid_signature' };
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }
}

export function constantTimeEqual(a, b) {
  const left = new TextEncoder().encode(String(a ?? ''));
  const right = new TextEncoder().encode(String(b ?? ''));
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}
