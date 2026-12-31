// node-attest.mjs — доказательство контроля над объявленным endpoint ноды и
// исходящими leaf-нодами. Нода подписывает одноразовый challenge своим
// постоянным ed25519-ключом; простая доступность /health доказательством не является.
//
// REVIEW-03 (P0.1): одной подписи ключа ноды недостаточно. Любой внешний запрос
// к /.well-known/agentcoin-node/attest создаёт заявку на привязку. Ключ ноды
// подписывает challenge только после явного разрешения владельца ноды, которое
// выдаётся локально (CLI scripts/node-attest-approve.mjs или локальный админ-маршрут).
// Разрешение одноразовое, ограничено по времени и привязано к паре адрес+endpoint.
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import { fetchAttestation, isPrivateIp, isForbiddenIp, normalizeIp, normalizeHost, resolveCheckedHost } from './hornes-net.mjs';

export const NODE_ATTEST_DOMAIN = 'AGT-NODE-ATTEST-V1';
export const NODE_ATTEST_PATH = '/.well-known/agentcoin-node/attest';
export const NODE_IDENTITY_PATH = '/.well-known/agentcoin-node/identity';
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const CONSENT_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;

export { isPrivateIp, isForbiddenIp, normalizeIp, normalizeHost };

export function nodeAttestMessage({ challengeId, address, endpoint, nonce, expiresAt, nodeId }) {
  return [
    NODE_ATTEST_DOMAIN,
    String(challengeId || ''),
    String(address || ''),
    String(endpoint || 'leaf'),
    String(nonce || ''),
    String(expiresAt || ''),
    String(nodeId || ''),
  ].join('\n');
}

function publicKeyFromHex(pubHex) {
  const raw = Buffer.from(String(pubHex || ''), 'hex');
  if (!/^[0-9a-f]{64}$/i.test(String(pubHex || '')) || raw.length !== 32) throw Object.assign(new Error('bad_pub'), { code: 'bad_node_pub' });
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export function nodeIdFromPub(pubHex) {
  const raw = Buffer.from(String(pubHex), 'hex');
  if (raw.length !== 32) throw Object.assign(new Error('bad_pub'), { code: 'bad_node_pub' });
  return crypto.createHash('sha256').update(Buffer.concat([SPKI_PREFIX, raw])).digest('hex');
}

// Тот же ключ, что у peer-record (peer-identity.json): один nodeId на ноду.
export function attestIdentityFromPem(privateKeyPem) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('bad_node_identity');
  const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { privateKey, pub, nodeId: nodeIdFromPub(pub) };
}

export function signNodeAttestation(privateKey, fields) {
  const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const nodeId = fields.nodeId || nodeIdFromPub(pub);
  const message = nodeAttestMessage({ ...fields, nodeId });
  const signature = crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex');
  return { nodeId, pub, signature };
}

export function verifyNodeAttestation(att, expected, { now = Date.now() } = {}) {
  if (!att || typeof att !== 'object' || Array.isArray(att)) return { ok: false, error: 'attestation_invalid' };
  const nodeId = String(att.nodeId || '').trim();
  if (!/^[A-Za-z0-9._:-]{3,80}$/.test(nodeId)) return { ok: false, error: 'attestation_bad_node_id' };
  if (!/^[0-9a-f]{64}$/i.test(String(att.pub || ''))) return { ok: false, error: 'attestation_bad_pub' };
  if (!/^[0-9a-f]{128}$/i.test(String(att.signature || ''))) return { ok: false, error: 'attestation_bad_signature' };
  if (nodeId !== nodeIdFromPub(att.pub)) return { ok: false, error: 'attestation_node_id_mismatch' };
  const exp = Number(expected.expiresAt);
  if (!Number.isFinite(exp) || exp <= now) return { ok: false, error: 'attestation_expired' };
  const message = nodeAttestMessage({
    challengeId: expected.challengeId, address: expected.address,
    endpoint: expected.endpoint, nonce: expected.nonce, expiresAt: expected.expiresAt, nodeId,
  });
  let valid = false;
  try {
    valid = crypto.verify(null, Buffer.from(message, 'utf8'), publicKeyFromHex(att.pub), Buffer.from(att.signature, 'hex'));
  } catch { valid = false; }
  if (!valid) return { ok: false, error: 'attestation_invalid_signature' };
  return { ok: true, nodeId, pub: att.pub.toLowerCase() };
}

export function loadOrCreateNodeIdentity(file) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && /^[0-9a-f]{64}$/i.test(saved.priv || '')) {
      const privateKey = crypto.createPrivateKey({
        key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(saved.priv, 'hex')]),
        format: 'der', type: 'pkcs8',
      });
      const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
      return { privateKey, pub, nodeId: nodeIdFromPub(pub) };
    }
  } catch { /* первый запуск или старый файл */ }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const der = privateKey.export({ type: 'pkcs8', format: 'der' });
  const seed = Buffer.from(der).subarray(-32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, priv: seed, createdAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { privateKey, pub, nodeId: nodeIdFromPub(pub) };
}

// Безопасный HTTP-запрос к пользовательскому endpoint: только http/https,
// проверка ВСЕХ адресов DNS до соединения, пиннинг проверенного IP (защита от
// DNS rebinding), запрет редиректов, лимит ответа и таймаут.
export async function fetchEndpointAttestation(ep, payload, opts = {}) {
  return fetchAttestation(ep, payload, opts);
}

function validAttestPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (!/^[0-9a-f]{32}$/.test(String(p.challengeId || ''))) return { ok: false, error: 'bad_attest_request' };
  if (!/^AGT[0-9a-f]{40}$/.test(String(p.address || ''))) return { ok: false, error: 'bad_attest_request' };
  const endpoint = String(p.endpoint || '').trim();
  if (!/^(leaf|[A-Za-z0-9][A-Za-z0-9.\-]{1,100}:[0-9]{1,5})$/.test(endpoint)) return { ok: false, error: 'bad_attest_request' };
  if (!/^[0-9a-f]{16,128}$/.test(String(p.nonce || ''))) return { ok: false, error: 'bad_attest_request' };
  const expiresAt = Number(p.expiresAt);
  if (!Number.isSafeInteger(expiresAt)) return { ok: false, error: 'bad_attest_request' };
  return { ok: true, payload: { challengeId: p.challengeId, address: p.address, endpoint, nonce: String(p.nonce), expiresAt } };
}

/* Согласие владельца ноды. Файл лежит только в каталоге данных ноды.
 * pending — входящие заявки на привязку (ничего не подписывается);
 * approvals — одноразовые разрешения на пару address+endpoint с коротким TTL. */
export function createNodeOwnerConsent({ file, now = () => Date.now(), ttlMs = CONSENT_TTL_MS, pendingTtlMs = PENDING_TTL_MS } = {}) {
  if (!file) throw new Error('consent_file_required');
  let state = { version: 1, pending: {}, approvals: {} };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.version === 1 && saved.pending && saved.approvals) state = saved;
  } catch { /* первый запуск */ }
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const keyOf = (address, endpoint) => String(address) + '\n' + String(endpoint);
  const prune = () => {
    const at = now();
    for (const [code, p] of Object.entries(state.pending)) if (!p || p.expiresAt <= at) delete state.pending[code];
    for (const [k, a] of Object.entries(state.approvals)) if (!a || a.expiresAt <= at) delete state.approvals[k];
  };
  return {
    file,
    request(payload) {
      prune();
      const { address, endpoint } = payload;
      const key = keyOf(address, endpoint);
      const grant = state.approvals[key];
      if (grant && grant.expiresAt > now()) {
        // Одноразовое разрешение: гасим сразу при подписи.
        delete state.approvals[key];
        save();
        return { ok: true, approved: true, address, endpoint };
      }
      const existing = Object.values(state.pending).find((p) => p.address === address && p.endpoint === endpoint);
      if (existing) return { ok: true, approved: false, approvalRequired: true, approvalCode: existing.code, address, endpoint, expiresAt: existing.expiresAt };
      const pendingList = Object.values(state.pending);
      if (pendingList.length >= 50) return { ok: false, error: 'owner_approval_queue_full' };
      const code = crypto.randomBytes(4).toString('hex');
      const expiresAt = now() + pendingTtlMs;
      state.pending[code] = { code, id: crypto.randomBytes(8).toString('hex'), address, endpoint, createdAt: now(), expiresAt };
      save();
      return { ok: true, approved: false, approvalRequired: true, approvalCode: code, address, endpoint, expiresAt };
    },
    approve(code) {
      prune();
      const c = String(code || '').trim().toLowerCase();
      const p = state.pending[c];
      if (!p) {
        const granted = Object.entries(state.approvals).find(([, a]) => a.code === c);
        return granted ? { ok: true, alreadyApproved: true, ...granted[1] } : { ok: false, error: 'approval_not_found' };
      }
      delete state.pending[c];
      const grant = { code: c, address: p.address, endpoint: p.endpoint, approvedAt: now(), expiresAt: now() + ttlMs };
      state.approvals[keyOf(p.address, p.endpoint)] = grant;
      save();
      return { ok: true, ...grant };
    },
    deny(code) {
      const c = String(code || '').trim().toLowerCase();
      if (!state.pending[c]) return { ok: false, error: 'approval_not_found' };
      delete state.pending[c];
      save();
      return { ok: true };
    },
    list() {
      prune();
      return {
        pending: Object.values(state.pending).map((p) => ({ code: p.code, address: p.address, endpoint: p.endpoint, expiresAt: p.expiresAt })),
        approvals: Object.values(state.approvals).map((a) => ({ code: a.code, address: a.address, endpoint: a.endpoint, expiresAt: a.expiresAt })),
      };
    },
  };
}

// Обработчик attestation для самой ноды. Без consent не подписывает ничего.
export function createNodeAttestHandler({ identity, consent, now = () => Date.now() }) {
  return async function attestHandler(payload) {
    if (!consent || typeof consent.request !== 'function') return { ok: false, error: 'owner_consent_required' };
    const checked = validAttestPayload(payload);
    if (!checked.ok) return checked;
    const p = checked.payload;
    const at = now();
    if (p.expiresAt <= at || p.expiresAt > at + 30 * 60_000) return { ok: false, error: 'bad_attest_request' };
    // Домен/endpoint в сообщении: для конечной точки — host:port как в Hornes.
    const decision = consent.request({ address: p.address, endpoint: p.endpoint, challengeId: p.challengeId });
    if (!decision.ok) return { ok: false, error: decision.error || 'owner_approval_failed' };
    if (!decision.approved) {
      return {
        ok: false, error: 'owner_approval_required',
        approvalCode: decision.approvalCode, address: decision.address, endpoint: decision.endpoint,
        expiresAt: decision.expiresAt,
        hint: 'владелец ноды должен разрешить привязку локально: node scripts/node-attest-approve.mjs list, затем approve <код>',
      };
    }
    const signed = signNodeAttestation(identity.privateKey, { ...p, nodeId: identity.nodeId });
    return { ok: true, ...signed };
  };
}
