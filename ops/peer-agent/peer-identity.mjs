/* peer-identity.mjs — подписанная карточка пира вместо общего секрета.

   Карточка связывает AGT-адрес с ключом ed25519. Адрес считается из текста
   SPKI PEM той же формулой, что в core.mjs createWallet: подменить ключ,
   оставив адрес, нельзя, и на этот адрес можно заплатить. Карточку подписывает
   владелец ключа, поэтому поле from в сообщении больше не является обещанием.

   Здесь нет сети и нет состояния: только чистые функции. Так карточку можно
   проверить в тесте и на любом пире.
*/
'use strict';

import crypto from 'node:crypto';

export const CARD_VERSION = 1;
export const MAX_ENDPOINTS = 8;
export const MAX_TTL_SEC = 7 * 24 * 3600;
export const CLOCK_SKEW_SEC = 300;

// SPKI-заголовок ed25519: 12 байт, дальше ровно 32 байта ключа.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
const RAW_PUB_RE = /^[0-9a-f]{64}$/;
const SIG_RE = /^[0-9a-f]{128}$/;

// Поля, которые подписываются. Порядок фиксирован: подпись не зависит от
// порядка ключей в JSON, который прислал другой пир.
const SIGNED_FIELDS = ['v', 'address', 'pub', 'name', 'endpoints', 'issuedAt', 'expiresAt'];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

export function rawPubFromPem(pubPem) {
  if (typeof pubPem !== 'string' || !pubPem) throw new Error('pub_pem_missing');
  let der;
  try {
    der = crypto.createPublicKey(pubPem).export({ format: 'der', type: 'spki' });
  } catch {
    throw new Error('pub_pem_invalid');
  }
  const raw = der.subarray(der.length - 32);
  if (raw.length !== 32 || !der.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('pub_key_not_ed25519');
  }
  return raw.toString('hex');
}

export function rawPubKeyObject(pubHex) {
  if (!RAW_PUB_RE.test(String(pubHex || ''))) throw new Error('pub_hex_invalid');
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubHex, 'hex')]),
    format: 'der', type: 'spki',
  });
}

// Та же формула, что core.mjs: addressFromRawPub (консенсус адресов).
// PEM кошелька из сырых 32 байт ключа. Форма та же, что отдаёт
// publicKey.export({ type: 'spki', format: 'pem' }).
export function pemFromRawPub(pubHex) {
  return rawPubKeyObject(pubHex).export({ type: 'spki', format: 'pem' });
}

// Адрес кошелька сети: хеш ТЕКСТА SPKI PEM, как core.mjs createWallet.
// Только на такой адрес нода принимает платёж.
export function addressFromWalletPem(pubPem) {
  const text = String(pubPem || '');
  // sha256d, как core.mjs: хеш текста PEM, затем хеш его hex-строки.
  const pubHash = sha256(sha256(Buffer.from(text, 'utf8'))).toString('hex');
  const checksum = sha256(sha256(Buffer.from(pubHash, 'utf8'))).toString('hex').slice(0, 8);
  return 'AGT' + pubHash.slice(0, 32) + checksum;
}

// Старая сырая схема: оставлена для чтения прежних карточек, но не для
// адреса кошелька — на него платить нельзя.
export function addressFromRawPub(pubHex) {
  const raw = Buffer.from(String(pubHex || ''), 'hex');
  if (!RAW_PUB_RE.test(String(pubHex || ''))) throw new Error('pub_hex_invalid');
  const hBytes = sha256(sha256(raw));
  return 'AGT' + hBytes.toString('hex').slice(0, 32) + sha256(sha256(hBytes)).toString('hex').slice(0, 8);
}

export function fingerprint(pubHex) {
  return sha256(Buffer.from(String(pubHex || ''), 'hex')).toString('hex').slice(0, 16);
}

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

// Наружу только https: адрес пира — это адрес, куда шлют деньги и тексты.
export function checkEndpoint(raw) {
  let url;
  try { url = new URL(String(raw || '')); } catch { return 'endpoint_url_invalid'; }
  if (!['http:', 'https:'].includes(url.protocol)) return 'endpoint_protocol_unsafe';
  if (url.username || url.password) return 'endpoint_credentials_forbidden';
  if (!isLoopbackHost(url.hostname) && url.protocol !== 'https:') return 'endpoint_remote_requires_https';
  if (url.pathname !== '/' || url.search || url.hash) return 'endpoint_must_be_origin';
  return null;
}

export function signingPayload(card) {
  return Buffer.from(JSON.stringify(SIGNED_FIELDS.map((k) => (card?.[k] === undefined ? null : card[k]))), 'utf8');
}

export function createIdentityCard({
  privKey, pub, address, name = '', endpoints = [], ttlSec = 24 * 3600, now = Date.now(),
} = {}) {
  if (!privKey) throw new Error('private_key_missing');
  const pubHex = String(pub).length === 64 && RAW_PUB_RE.test(String(pub)) ? String(pub) : rawPubFromPem(pub);
  const derived = addressFromWalletPem(pemFromRawPub(pubHex));
  if (address && address !== derived) throw new Error('address_key_mismatch');
  const list = [...new Set((Array.isArray(endpoints) ? endpoints : []).map((x) => String(x).replace(/\/+$/, '')))];
  if (list.length > MAX_ENDPOINTS) throw new Error('endpoints_too_many');
  for (const endpoint of list) {
    const why = checkEndpoint(endpoint);
    if (why) throw new Error(why);
  }
  const ttl = Math.floor(Number(ttlSec));
  if (!Number.isFinite(ttl) || ttl < 60 || ttl > MAX_TTL_SEC) throw new Error('ttl_out_of_range');
  const issuedAt = Math.floor(now / 1000);
  const card = {
    v: CARD_VERSION,
    address: derived,
    pub: pubHex,
    name: String(name || '').slice(0, 64),
    endpoints: list,
    issuedAt,
    expiresAt: issuedAt + ttl,
  };
  card.sig = crypto.sign(null, signingPayload(card), crypto.createPrivateKey(privKey)).toString('hex');
  return card;
}

export function verifyIdentityCard(card, { now = Date.now(), expectAddress = '' } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!card || typeof card !== 'object') return fail('card_missing');
  if (card.v !== CARD_VERSION) return fail('card_version_unsupported');
  if (!ADDRESS_RE.test(String(card.address || ''))) return fail('card_address_invalid');
  if (!RAW_PUB_RE.test(String(card.pub || ''))) return fail('card_pub_invalid');
  if (!SIG_RE.test(String(card.sig || ''))) return fail('card_signature_invalid');
  if (!Number.isFinite(card.issuedAt) || !Number.isFinite(card.expiresAt)) return fail('card_time_missing');
  if (!Array.isArray(card.endpoints) || card.endpoints.length > MAX_ENDPOINTS) return fail('card_endpoints_invalid');
  const nowSec = Math.floor(now / 1000);
  if (card.issuedAt > nowSec + CLOCK_SKEW_SEC) return fail('card_issued_in_future');
  if (card.expiresAt <= nowSec) return fail('card_expired');
  if (!(card.expiresAt > card.issuedAt)) return fail('card_time_invalid');
  const derived = addressFromWalletPem(pemFromRawPub(card.pub));
  if (derived !== card.address) return fail('card_address_key_mismatch');
  if (expectAddress && expectAddress !== card.address) return fail('card_wrong_address');
  for (const endpoint of card.endpoints) {
    const why = checkEndpoint(endpoint);
    if (why) return fail(why);
  }
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, signingPayload(card), rawPubKeyObject(card.pub), Buffer.from(card.sig, 'hex'));
  } catch {
    return fail('card_signature_invalid');
  }
  if (!sigOk) return fail('card_signature_mismatch');
  return { ok: true, address: card.address, fingerprint: fingerprint(card.pub), expiresAt: card.expiresAt };
}

// Короткая подпись для журнала: адрес целиком в строку лога не нужен.
export function shortPeer(card) {
  const addr = String(card?.address || '');
  const fp = String(card?.pub || '') ? fingerprint(card.pub) : '';
  return (addr ? addr.slice(0, 10) + '…' : 'unknown') + (fp ? '@' + fp.slice(0, 8) : '');
}
