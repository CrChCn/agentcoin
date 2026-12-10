/* peer-record.mjs — подписанные записи о пирах (AGIP-46, этап C).
   Запись говорит: «узел с ключом nodeId доступен по url в сети chainId/genesisHash».
   • ключ узла Ed25519 — отдельный от кошелька и паспорта;
   • nodeId = sha256(DER SPKI) — адрес узла нельзя назначить произвольно;
   • подпись по canonicalJson всех полей, кроме signature;
   • TTL по умолчанию 24 ч, seq монотонный, url только публичный HTTPS.
   Подпись доказывает автора записи, но не владение URL: адрес проверяется
   отдельно одноразовым challenge (см. peer-gossip.mjs). */
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './a2a-envelope.mjs';
import { isPublicPeerUrl } from './sync.mjs';

export const PEER_RECORD_SCHEMA = 'agentcoin.peer-record/1';
export const PEER_GOSSIP_CAP = 'peer-gossip/1';
export const CHAIN_SYNC_CAP = 'chain-sync/1';
export const MAX_URL_LEN = 512;
export const MAX_KEY_LEN = 512;
export const MAX_SIG_LEN = 256;
export const MAX_RECORD_BYTES = 4096;
export const MAX_RECORD_TTL_MS = 24 * 3600 * 1000;
export const CLOCK_SKEW_MS = 120000;
export const NODE_ID_RE = /^[0-9a-f]{64}$/;
export const DEFAULT_CAPABILITIES = Object.freeze([PEER_GOSSIP_CAP, CHAIN_SYNC_CAP]);
const ALLOWED_CAPS = new Set(DEFAULT_CAPABILITIES);

export function nodeIdOf(publicKeyPem) {
  const key = typeof publicKeyPem === 'string' ? crypto.createPublicKey(publicKeyPem) : publicKeyPem;
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('peer_record:not_ed25519');
  return crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}

/* Строка подписи и хеш записи: одинаковы на всех узлах. */
export function peerRecordPayload(record) {
  const { signature, ...unsigned } = record || {};
  return canonicalJson(unsigned);
}
export function peerRecordHash(record) {
  return crypto.createHash('sha256').update(canonicalJson(record), 'utf8').digest('hex');
}

/* Новая identity узла: ключ живёт только в памяти, пока его не сохранили. */
export function createNodeIdentity({ privateKeyPem = null, publicKeyPem = null } = {}) {
  if (!privateKeyPem) {
    const kp = crypto.generateKeyPairSync('ed25519');
    privateKeyPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    publicKeyPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  }
  const priv = crypto.createPrivateKey(privateKeyPem);
  if (priv.asymmetricKeyType !== 'ed25519') throw new Error('peer_identity:not_ed25519');
  const pub = crypto.createPublicKey(priv);
  const derivedPem = pub.export({ type: 'spki', format: 'pem' }).toString();
  if (publicKeyPem && nodeIdOf(publicKeyPem) !== nodeIdOf(derivedPem)) throw new Error('peer_identity:key_mismatch');
  const identityPub = derivedPem;
  const nodeId = nodeIdOf(identityPub);
  return {
    nodeId,
    identityPub,
    privateKeyPem,
    sign(data) {
      return crypto.sign(null, Buffer.from(String(data), 'utf8'), priv).toString('base64url');
    },
    signRecord(opts) {
      return signPeerRecord({ ...opts, identity: this });
    },
  };
}

/* Постоянная identity узла: файл 0600 в dataDir, не в репозитории и не в логах. */
export function loadOrCreateNodeIdentity(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'peer-identity.json');
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d && typeof d.privateKeyPem === 'string' && d.privateKeyPem) {
      return createNodeIdentity({ privateKeyPem: d.privateKeyPem, publicKeyPem: d.publicKeyPem || null });
    }
  } catch { /* нет файла или он битый — создаём новый */ }
  const id = createNodeIdentity();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({
    schema: 'agentcoin.node-identity/1',
    nodeId: id.nodeId,
    publicKeyPem: id.identityPub,
    privateKeyPem: id.privateKeyPem,
    createdAt: Date.now(),
  }), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* Windows */ }
  fs.renameSync(tmp, file);
  return id;
}

export function signPeerRecord({
  identity, privateKeyPem = null, url, chainId, genesisHash, seq,
  capabilities = DEFAULT_CAPABILITIES, now = Date.now(), ttlMs = MAX_RECORD_TTL_MS,
} = {}) {
  const id = identity || createNodeIdentity({ privateKeyPem });
  if (typeof url !== 'string' || !url || url.length > MAX_URL_LEN) throw new Error('peer_record:bad_url');
  if (typeof chainId !== 'string' || !chainId) throw new Error('peer_record:bad_chain');
  if (typeof genesisHash !== 'string' || !genesisHash) throw new Error('peer_record:bad_genesis');
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('peer_record:bad_seq');
  const ttl = Math.max(1000, Math.min(MAX_RECORD_TTL_MS, Number(ttlMs) || MAX_RECORD_TTL_MS));
  const caps = Array.isArray(capabilities) && capabilities.length ? capabilities : DEFAULT_CAPABILITIES;
  if (caps.length > 8 || caps.some(c => !ALLOWED_CAPS.has(c))) throw new Error('peer_record:bad_capabilities');
  const record = {
    schema: PEER_RECORD_SCHEMA,
    nodeId: id.nodeId,
    identityPub: id.identityPub,
    url,
    chainId,
    genesisHash,
    seq,
    issuedAt: now,
    expiresAt: now + ttl,
    capabilities: caps.slice(),
  };
  record.signature = id.sign(peerRecordPayload(record));
  return record;
}

/* Полная проверка записи. Причина отказа — короткий код, без деталей для атакующего. */
export function verifyPeerRecord(record, {
  now = Date.now(), chainId, genesisHash, isPublicUrl = isPublicPeerUrl, allowInsecure = false,
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!record || typeof record !== 'object' || Array.isArray(record)) return fail('not_object');
  if (record.schema !== PEER_RECORD_SCHEMA) return fail('bad_schema');
  if (typeof record.nodeId !== 'string' || !NODE_ID_RE.test(record.nodeId)) return fail('bad_node_id');
  if (typeof record.identityPub !== 'string' || !record.identityPub || record.identityPub.length > MAX_KEY_LEN) return fail('bad_identity_key');
  if (typeof record.url !== 'string' || !record.url || record.url.length > MAX_URL_LEN) return fail('bad_url');
  if (!chainId || !genesisHash) return fail('no_expected_network');
  if (record.chainId !== chainId || record.genesisHash !== genesisHash) return fail('wrong_network');
  if (!Number.isSafeInteger(record.seq) || record.seq < 1) return fail('bad_seq');
  if (!Number.isFinite(record.issuedAt) || !Number.isFinite(record.expiresAt)) return fail('bad_time');
  if (record.issuedAt > now + CLOCK_SKEW_MS || record.expiresAt <= now) return fail('expired_or_future');
  if (record.expiresAt - record.issuedAt > MAX_RECORD_TTL_MS) return fail('ttl_too_long');
  if (!Array.isArray(record.capabilities) || record.capabilities.length > 8
      || record.capabilities.some(c => !ALLOWED_CAPS.has(c))) return fail('bad_capabilities');

  let url = null;
  let key = null;
  try {
    url = new URL(record.url);
    key = crypto.createPublicKey(record.identityPub);
  } catch { return fail('bad_url_or_key'); }
  if (!allowInsecure) {
    if (url.protocol !== 'https:') return fail('https_required');
    if (url.username || url.password) return fail('userinfo_not_allowed');
    if (!isPublicUrl(record.url)) return fail('non_public_peer_url');
  } else if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    return fail('bad_url');
  }
  if (key.asymmetricKeyType !== 'ed25519') return fail('wrong_identity_key_type');

  const der = key.export({ type: 'spki', format: 'der' });
  const expectedId = crypto.createHash('sha256').update(der).digest('hex');
  if (expectedId !== record.nodeId) return fail('node_id_mismatch');
  if (typeof record.signature !== 'string' || !record.signature || record.signature.length > MAX_SIG_LEN) return fail('bad_signature');
  let valid = false;
  try {
    valid = crypto.verify(null, Buffer.from(peerRecordPayload(record), 'utf8'), key, Buffer.from(record.signature, 'base64url'));
  } catch { return fail('bad_signature'); }
  if (!valid) return fail('bad_signature');
  if (Buffer.byteLength(JSON.stringify(record), 'utf8') > MAX_RECORD_BYTES) return fail('record_too_large');
  return { ok: true };
}
