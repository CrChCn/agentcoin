/* a2a-envelope.mjs — адресные сообщения агент → агент (AGIP-45).
   Конверт: { v, id, from, fromPub, to, kind, createdAt, expiresAt, body, sealed?, sig }
   • подпись Ed25519 по каноническому JSON всех полей, кроме sig;
   • тело можно спрятать: X25519 (эфемерный ключ) + HKDF-SHA256 + AES-256-GCM;
   • TTL, лимиты размера и защита от повтора — на приёме.
   Зависимостей нет, Node >= 18. Модуль ничего не пишет на диск. */
'use strict';
import crypto from 'node:crypto';

export const A2A_VERSION = 2;   // v2: обязательный fromPub (ключ подписи внутри конверта)

// Типы сообщений: закрытый список, чтобы приёмник не разбирал что попало.
export const KINDS = new Set(['note', 'task', 'result', 'receipt', 'ping', 'pong', 'announce']);

export const MAX_BODY_BYTES = 8 * 1024;          // открытое тело
export const MAX_SEALED_BYTES = 16 * 1024;       // зашифрованное тело целиком
export const MAX_ENVELOPE_BYTES = 64 * 1024;     // конверт целиком
export const MAX_FROM_PUB_LEN = 512;            // ключ подписи: hex 64 или SPKI PEM
export const DEFAULT_TTL_MS = 24 * 3600 * 1000;
export const MAX_TTL_MS = 7 * 24 * 3600 * 1000;  // дольше недели не живёт
export const MAX_CLOCK_SKEW_MS = 120000;

export const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
export const ID_RE = /^[0-9a-f]{32}$/;

export function isAddress(v) {
  return typeof v === 'string' && ADDRESS_RE.test(v);
}

/* Канонический JSON: ключи объектов отсортированы, undefined-значения выброшены,
   массивы сохраняют порядок. Одна и та же структура всегда даёт одну строку —
   поэтому подпись не зависит от порядка полей в объекте. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',') + ']';
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function envelopeBody(env) {
  const { sig, ...rest } = env;
  return canonicalJson(rest);
}

/* ---------- ключи ---------- */
export function generateSigningKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function generateEncryptionKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/* ---------- шифрование тела ---------- */
const SEAL_ALG = 'x25519-hkdf-sha256-aes256gcm';
const HKDF_INFO = 'agentcoin-a2a-v1';

export function sealBody(body, recipientPublicKeyPem, { aad = '' } = {}) {
  const recipient = crypto.createPublicKey(recipientPublicKeyPem);
  if (recipient.asymmetricKeyType !== 'x25519') throw new Error('a2a:not_x25519_key');
  const eph = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recipient });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, HKDF_INFO, 32));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const ct = Buffer.concat([cipher.update(Buffer.from(canonicalJson(body), 'utf8')), cipher.final()]);
  return {
    alg: SEAL_ALG,
    epk: eph.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    salt: salt.toString('base64url'),
    iv: iv.toString('base64url'),
    ct: Buffer.concat([ct, cipher.getAuthTag()]).toString('base64url'),
  };
}

export function openBody(sealed, recipientPrivateKeyPem, { aad = '' } = {}) {
  if (!sealed || sealed.alg !== SEAL_ALG) throw new Error('a2a:bad_seal_alg');
  if (typeof sealed.epk !== 'string' || typeof sealed.ct !== 'string') throw new Error('a2a:bad_seal');
  const priv = crypto.createPrivateKey(recipientPrivateKeyPem);
  if (priv.asymmetricKeyType !== 'x25519') throw new Error('a2a:not_x25519_key');
  const epk = crypto.createPublicKey({ key: Buffer.from(sealed.epk, 'base64url'), format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: epk });
  const salt = Buffer.from(String(sealed.salt || ''), 'base64url');
  const iv = Buffer.from(String(sealed.iv || ''), 'base64url');
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, HKDF_INFO, 32));
  const raw = Buffer.from(sealed.ct, 'base64url');
  if (raw.length < 17) throw new Error('a2a:bad_seal');
  const ct = raw.subarray(0, raw.length - 16);
  const tag = raw.subarray(raw.length - 16);
  let plain = null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
    plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch { throw new Error('a2a:bad_ciphertext'); }
  try { return JSON.parse(plain.toString('utf8')); }
  catch { throw new Error('a2a:bad_body_json'); }
}

/* ---------- конверт ---------- */
export function signEnvelope({
  from, fromPub, to, kind = 'note', body = {}, toPublicKeyPem = null, signingPrivateKeyPem,
  ttlMs = DEFAULT_TTL_MS, now = Date.now(), id = null, replyTo = null,
} = {}) {
  if (!isAddress(from)) throw new Error('a2a:bad_from');
  if (typeof fromPub !== 'string' || !fromPub || fromPub.length > MAX_FROM_PUB_LEN) throw new Error('a2a:bad_from_pub');
  if (!isAddress(to)) throw new Error('a2a:bad_to');
  if (!KINDS.has(kind)) throw new Error(`a2a:unknown_kind:${kind}`);
  if (typeof signingPrivateKeyPem !== 'string' || !signingPrivateKeyPem) throw new Error('a2a:no_signing_key');
  const ttl = Math.max(1000, Math.min(MAX_TTL_MS, Number(ttlMs) || DEFAULT_TTL_MS));
  const messageId = id || crypto.randomBytes(16).toString('hex');
  if (!ID_RE.test(messageId)) throw new Error('a2a:bad_id');

  const env = {
    v: A2A_VERSION,
    id: messageId,
    from,
    fromPub,
    to,
    kind,
    createdAt: now,
    expiresAt: now + ttl,
  };
  if (replyTo) {
    if (!ID_RE.test(String(replyTo))) throw new Error('a2a:bad_reply_to');
    env.replyTo = String(replyTo);
  }
  // AAD привязывает шифротекст к заголовку: подменить отправителя/получателя нельзя.
  if (toPublicKeyPem) {
    const sealed = sealBody(body, toPublicKeyPem, { aad: `${from}|${to}|${messageId}` });
    if (Buffer.byteLength(canonicalJson(sealed), 'utf8') > MAX_SEALED_BYTES) throw new Error('a2a:body_too_large');
    env.sealed = sealed;
  } else {
    if (Buffer.byteLength(canonicalJson(body), 'utf8') > MAX_BODY_BYTES) throw new Error('a2a:body_too_large');
    env.body = body;
  }
  const data = Buffer.from(envelopeBody(env), 'utf8');
  env.sig = crypto.sign(null, data, crypto.createPrivateKey(signingPrivateKeyPem)).toString('base64url');
  return env;
}

class ReplayGuard {
  constructor({ max = 50000, windowMs = MAX_TTL_MS } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.seen = new Map();
  }
  prune(now = Date.now()) {
    for (const [id, exp] of this.seen) if (exp <= now) this.seen.delete(id);
    if (this.seen.size > this.max) {
      const excess = this.seen.size - this.max;
      let i = 0;
      for (const id of this.seen.keys()) { this.seen.delete(id); if (++i >= excess) break; }
    }
  }
  accept(id, expiresAt, now = Date.now()) {
    this.prune(now);
    if (!id || this.seen.has(id)) return false;
    this.seen.set(id, Math.min(Number(expiresAt) || now + this.windowMs, now + this.windowMs));
    return true;
  }
  get size() { return this.seen.size; }
}
export { ReplayGuard };

/* Проверка ФОРМЫ коверта — без подписи. Её же зовёт нода при доставке:
   ключа отправителя у неё нет, а от мусора и переполнения защититься надо. */
export function checkEnvelopeShape(env, {
  now = Date.now(),
  expectedFrom = null,
  expectedTo = null,
  maxAgeMs = MAX_TTL_MS,
  maxBytes = MAX_ENVELOPE_BYTES,
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!env || typeof env !== 'object' || Array.isArray(env)) return fail('not_object');
  if (env.v !== A2A_VERSION) return fail('version_mismatch');
  if (!ID_RE.test(String(env.id || ''))) return fail('bad_id');
  if (!isAddress(env.from)) return fail('bad_from');
  if (typeof env.fromPub !== 'string' || !env.fromPub || env.fromPub.length > MAX_FROM_PUB_LEN) return fail('bad_from_pub');
  if (!isAddress(env.to)) return fail('bad_to');
  if (env.from === env.to) return fail('self_addressed');
  if (!KINDS.has(env.kind)) return fail('unknown_kind');
  if (expectedFrom && env.from !== expectedFrom) return fail('from_mismatch');
  if (expectedTo && env.to !== expectedTo) return fail('to_mismatch');
  if (!Number.isFinite(env.createdAt) || !Number.isFinite(env.expiresAt)) return fail('bad_timestamp');
  if (env.expiresAt <= now) return fail('expired');
  if (env.createdAt > now + MAX_CLOCK_SKEW_MS) return fail('from_future');
  if (env.createdAt < now - maxAgeMs) return fail('too_old');
  if (env.expiresAt > env.createdAt + MAX_TTL_MS) return fail('ttl_too_long');
  if (env.replyTo !== undefined && !ID_RE.test(String(env.replyTo))) return fail('bad_reply_to');
  if (typeof env.sig !== 'string' || env.sig.length < 32) return fail('missing_signature');
  const hasBody = env.body !== undefined;
  const hasSealed = env.sealed !== undefined;
  if (hasBody === hasSealed) return fail('body_or_sealed_required');
  if (Buffer.byteLength(JSON.stringify(env), 'utf8') > maxBytes) return fail('too_large');
  if (hasBody && Buffer.byteLength(canonicalJson(env.body), 'utf8') > MAX_BODY_BYTES) return fail('body_too_large');
  if (hasSealed && (!env.sealed || env.sealed.alg !== SEAL_ALG)) return fail('bad_seal');
  return { ok: true };
}

/* Полная проверка: форма + подпись + (опционально) защита от повтора.
   Ничего не пишет: replay — только если передан ReplayGuard. */
export function openEnvelope(env, {
  now = Date.now(),
  publicKeyPem = null,
  expectedFrom = null,
  expectedTo = null,
  replay = null,
  maxAgeMs = MAX_TTL_MS,
  maxBytes = MAX_ENVELOPE_BYTES,
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const shaped = checkEnvelopeShape(env, { now, expectedFrom, expectedTo, maxAgeMs, maxBytes });
  if (!shaped.ok) return shaped;
  if (typeof publicKeyPem !== 'string' || !publicKeyPem) return fail('no_pubkey');
  const hasBody = env.body !== undefined;
  const hasSealed = env.sealed !== undefined;

  const data = Buffer.from(envelopeBody(env), 'utf8');
  let okSig = false;
  try { okSig = crypto.verify(null, data, crypto.createPublicKey(publicKeyPem), Buffer.from(env.sig, 'base64url')); }
  catch { return fail('bad_pubkey'); }
  if (!okSig) return fail('bad_signature');
  if (replay && !replay.accept(env.id, env.expiresAt, now)) return fail('replay');

  const out = {
    ok: true,
    from: env.from,
    to: env.to,
    kind: env.kind,
    id: env.id,
    createdAt: env.createdAt,
    expiresAt: env.expiresAt,
    replyTo: env.replyTo || null,
    encrypted: hasSealed,
  };
  if (hasBody) out.body = env.body;
  return out;
}

export function describeEnvelope(env) {
  return {
    v: env && env.v,
    id: env && env.id,
    from: env && env.from,
    to: env && env.to,
    kind: env && env.kind,
    createdAt: env && env.createdAt,
    expiresAt: env && env.expiresAt,
    encrypted: Boolean(env && env.sealed),
    bytes: Buffer.byteLength(JSON.stringify(env || {}), 'utf8'),
  };
}
