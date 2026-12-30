// node-attest.mjs — доказательство контроля над объявленным endpoint ноды и
// исходящими leaf-нодами. Нода подписывает одноразовый challenge своим
// постоянным ed25519-ключом; простая доступность /health доказательством не является.
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';

export const NODE_ATTEST_DOMAIN = 'AGT-NODE-ATTEST-V1';
export const NODE_ATTEST_PATH = '/.well-known/agentcoin-node/attest';
export const NODE_IDENTITY_PATH = '/.well-known/agentcoin-node/identity';
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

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

export function isPrivateIp(ip) {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/) || s.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c] = v4.slice(1).map(Number);
    if ([a, b, c, Number(v4[4])].some((n) => n > 255)) return true;
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (s === '::' || s === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(s)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(s)) return true;
  if (/^(0{0,4}:){2,}0{0,4}:?0{0,4}1$/.test(s)) return true;
  if (/^64:ff9b:/i.test(s) || /^100::/i.test(s) || /^2001:db8:/i.test(s)) return true;
  return false;
}

// Безопасный HTTP-запрос к пользовательскому endpoint: только http/https,
// проверка ВСЕХ адресов DNS до соединения, пиннинг проверенного IP (защита от
// DNS rebinding), запрет редиректов, лимит ответа и таймаут.
export async function fetchEndpointAttestation(ep, payload, { timeoutMs = 5000, maxBytes = 32 * 1024, lookup = dns.promises.lookup } = {}) {
  if (!ep || !['http', 'https'].includes(ep.scheme)) return { ok: false, error: 'endpoint_attestation_requires_http' };
  if (!ep.host || /^[\d.]+$|:/.test(ep.host) || ep.host.toLowerCase() === 'localhost') return { ok: false, error: 'endpoint_private' };
  let addrs;
  try { addrs = await lookup(ep.host, { all: true, verbatim: true }); } catch { return { ok: false, error: 'endpoint_dns_failed' }; }
  if (!Array.isArray(addrs) || !addrs.length) return { ok: false, error: 'endpoint_dns_failed' };
  if (addrs.some((a) => isPrivateIp(a.address))) return { ok: false, error: 'endpoint_private' };
  const chosen = addrs[0];
  const body = Buffer.from(JSON.stringify(payload || {}), 'utf8');
  if (body.length > 8 * 1024) return { ok: false, error: 'attestation_payload_too_large' };
  const mod = ep.scheme === 'https' ? https : http;
  return await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = mod.request({
        hostname: ep.host, port: ep.port, path: NODE_ATTEST_PATH, method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length, accept: 'application/json' },
        timeout: timeoutMs,
        lookup: (hostname, opts, cb) => cb(null, chosen.address, chosen.family || (chosen.address.includes(':') ? 6 : 4)),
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

export function createNodeAttestHandler({ identity }) {
  return async function attestHandler(payload) {
    const { challengeId, address, endpoint, nonce, expiresAt } = payload || {};
    if (!/^[0-9a-f]{32}$/.test(String(challengeId || '')) || !address || !nonce || !Number.isFinite(Number(expiresAt))) {
      return { ok: false, error: 'bad_attest_request' };
    }
    const signed = signNodeAttestation(identity.privateKey, {
      challengeId, address, endpoint: endpoint || 'leaf', nonce, expiresAt, nodeId: identity.nodeId,
    });
    return { ok: true, ...signed };
  };
}
