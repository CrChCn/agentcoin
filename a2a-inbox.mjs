/* a2a-inbox.mjs — доставка и ящик адресных сообщений (AGIP-45, §10).
   Нода хранит конверты как есть: подпись проверяет получатель, у ноды ключа
   отправителя нет. Что делает нода:
   • форма и лимиты конверта (checkEnvelopeShape) — мусор не копится;
   • кап на адрес и общий кап — диск не зальют;
   • TTL — старые сообщения уходят сами;
   • чужой ящик не читается: нужен одноразовый nonce и подпись владельца адреса.
   Ключи и приватные данные на диск не пишутся: ящик хранит только конверты. */
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isAddress, checkEnvelopeShape } from './a2a-envelope.mjs';
import { addressOfPub, isRawPubHex, rawPubKeyObject } from './core.mjs';

export const A2A_INBOX_SCHEMA = 'agentcoin.a2a-inbox/1';
export const CHALLENGE_TTL_MS = 120000;      // 2 минуты на подпись запроса
export const MAX_CHALLENGES_PER_ADDRESS = 5;

const DEFAULT_CAP_PER_ADDRESS = 50;
const DEFAULT_CAP_TOTAL = 5000;
const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const KEY_SCHEMA = 'agentcoin.a2a-keys/1';
export const MAX_XPUB_LEN = 256;

/* Что именно подписывает владелец ящика. Строка одна и та же у клиента и у ноды. */
export function inboxAuthPayload(address, nonce, ts) {
  return `a2a-inbox|${address}|${nonce}|${ts}`;
}
/* Строка для публикации ключа шифрования: xpub привязан к подписи. */
export function keyAuthPayload(address, nonce, ts, xpub) {
  return `a2a-key|${address}|${nonce}|${ts}|${xpub}`;
}

/* Общая часть: ключ из запроса обязан выводить ровно запрошенный адрес. */
function verifySignedByAddress({ address, payload, pub, sig }) {
  if (typeof sig !== 'string' || sig.length < 32) return { ok: false, reason: 'missing_signature' };
  if (typeof pub !== 'string' || !pub) return { ok: false, reason: 'missing_pub' };
  let derived = null;
  try { derived = addressOfPub(pub); } catch { return { ok: false, reason: 'bad_pub' }; }
  if (String(derived).toLowerCase() !== String(address).toLowerCase()) return { ok: false, reason: 'address_pub_mismatch' };
  let key = null;
  try { key = isRawPubHex(pub) ? rawPubKeyObject(pub) : crypto.createPublicKey(pub); }
  catch { return { ok: false, reason: 'bad_pub' }; }
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(sig, 'base64url')); } catch { ok = false; }
  return ok ? { ok: true } : { ok: false, reason: 'bad_signature' };
}

/* Проверка подписи запроса на чтение ящика. */
export function verifyInboxProof({ address, nonce, ts, pub, sig }, { now = Date.now(), maxSkewMs = CHALLENGE_TTL_MS } = {}) {
  if (!isAddress(address)) return { ok: false, reason: 'bad_address' };
  if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) return { ok: false, reason: 'bad_nonce' };
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) return { ok: false, reason: 'bad_ts' };
  return verifySignedByAddress({ address, payload: inboxAuthPayload(address, nonce, ts), pub, sig });
}

/* Проверка публикации ключа X25519: тот же nonce, ключ внутри подписанной строки. */
export function verifyKeyProof({ address, nonce, ts, pub, sig, xpub }, { now = Date.now(), maxSkewMs = CHALLENGE_TTL_MS } = {}) {
  if (!isAddress(address)) return { ok: false, reason: 'bad_address' };
  if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) return { ok: false, reason: 'bad_nonce' };
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) return { ok: false, reason: 'bad_ts' };
  if (typeof xpub !== 'string' || !xpub || xpub.length > MAX_XPUB_LEN) return { ok: false, reason: 'bad_xpub' };
  return verifySignedByAddress({ address, payload: keyAuthPayload(address, nonce, ts, xpub), pub, sig });
}

export class A2AInbox {
  constructor(dataDir, opts = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'a2a-inbox.json');
    this.tmp = this.file + '.tmp';
    this.capPerAddress = opts.capPerAddress || envInt('AGT_A2A_CAP_PER_ADDRESS', DEFAULT_CAP_PER_ADDRESS);
    this.capTotal = opts.capTotal || envInt('AGT_A2A_CAP_TOTAL', DEFAULT_CAP_TOTAL);
    this.ttlMs = opts.ttlMs || envInt('AGT_A2A_TTL_MS', DEFAULT_TTL_MS);
    this.messages = [];        // [{ to, from, id, receivedAt, env }]
    this.challenges = new Map(); // address → [{ nonce, ts, expiresAt }] — только в памяти
    this.sendWindow = new Map(); // address → { start, n } — антиспам, только в памяти
    this.sendPerMinute = opts.sendPerMinute || envInt('AGT_A2A_SEND_PER_MINUTE', 20);
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.messages = Array.isArray(d.messages)
        ? d.messages.filter(m => m && m.env && typeof m.to === 'string' && typeof m.id === 'string')
        : [];
    } catch { this.messages = []; }
    return this.messages;
  }

  save() {
    let fd = null;
    try {
      fd = fs.openSync(this.tmp, 'w');
      fs.writeFileSync(fd, JSON.stringify({ schema: A2A_INBOX_SCHEMA, messages: this.messages }));
      try { fs.fsyncSync(fd); } catch { /* не на всех ФС */ }
      fs.closeSync(fd); fd = null;
      fs.renameSync(this.tmp, this.file);
      return true;
    } catch {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { fs.rmSync(this.tmp, { force: true }); } catch { /* ignore */ }
      return false;
    }
  }

  prune(now = Date.now()) {
    const before = this.messages.length;
    this.messages = this.messages.filter(m => Number.isFinite(m.receivedAt) && now - m.receivedAt <= this.ttlMs);
    if (this.messages.length > this.capTotal) this.messages = this.messages.slice(-this.capTotal);
    return before - this.messages.length;
  }

  has(id) { return this.messages.some(m => m.id === id); }

  /* Антиспам: счётчик отправок на адрес в минуту. Только память, без записи. */
  allowSend(address, now = Date.now()) {
    const key = String(address || '').toLowerCase();
    if (!key) return false;
    if (this.sendWindow.size > 5000) {
      for (const [k, w] of this.sendWindow) if (now - w.start > 60000) this.sendWindow.delete(k);
    }
    const w = this.sendWindow.get(key);
    if (!w || now - w.start >= 60000) { this.sendWindow.set(key, { start: now, n: 1 }); return true; }
    if (w.n >= this.sendPerMinute) return false;
    w.n++;
    return true;
  }

  send(env, { now = Date.now() } = {}) {
    const shaped = checkEnvelopeShape(env, { now });
    if (!shaped.ok) return { ok: false, error: shaped.reason };
    if (this.has(env.id)) return { ok: true, duplicate: true, id: env.id };
    if (!this.allowSend(env.from, now)) {
      return { ok: false, error: 'rate_limited', limitPerMinute: this.sendPerMinute, retryAfterSeconds: 60 };
    }
    this.prune(now);
    this.messages.push({ to: env.to, from: env.from, id: env.id, receivedAt: now, env });
    const key = String(env.to).toLowerCase();
    const same = this.messages.filter(m => String(m.to).toLowerCase() === key);
    if (same.length > this.capPerAddress) {
      const drop = new Set(same.slice(0, same.length - this.capPerAddress).map(m => m.id));
      this.messages = this.messages.filter(m => !drop.has(m.id));
    }
    this.save();
    const queued = this.messages.filter(m => String(m.to).toLowerCase() === key).length;
    return { ok: true, id: env.id, to: env.to, queued, cap: this.capPerAddress };
  }

  inbox(address, { now = Date.now() } = {}) {
    if (!isAddress(address)) return { ok: false, error: 'bad_address' };
    this.prune(now);
    const key = String(address).toLowerCase();
    const list = this.messages
      .filter(m => String(m.to).toLowerCase() === key)
      .sort((a, b) => a.receivedAt - b.receivedAt)
      .map(m => ({ receivedAt: m.receivedAt, envelope: m.env }));
    return { ok: true, address, count: list.length, messages: list };
  }

  challenge(address, { now = Date.now() } = {}) {
    if (!isAddress(address)) return { ok: false, error: 'bad_address' };
    const key = String(address).toLowerCase();
    const list = (this.challenges.get(key) || []).filter(c => c.expiresAt > now);
    if (list.length >= MAX_CHALLENGES_PER_ADDRESS) {
      return { ok: false, error: 'too_many_challenges', retryAfterSeconds: 60 };
    }
    const c = { nonce: crypto.randomBytes(16).toString('hex'), ts: now, expiresAt: now + CHALLENGE_TTL_MS };
    list.push(c);
    this.challenges.set(key, list);
    return {
      ok: true,
      address,
      nonce: c.nonce,
      ts: c.ts,
      expiresAt: c.expiresAt,
      sign: inboxAuthPayload(address, c.nonce, c.ts),
      read: 'GET /a2a/inbox?address=&nonce=&ts=&pub=&sig=',
    };
  }

  /* Одноразовость: nonce сгорает даже при неверной подписи. */
  consumeChallenge(address, nonce, now = Date.now()) {
    const key = String(address || '').toLowerCase();
    const list = this.challenges.get(key) || [];
    const i = list.findIndex(c => c.nonce === nonce);
    if (i < 0) return false;
    const [c] = list.splice(i, 1);
    if (list.length) this.challenges.set(key, list); else this.challenges.delete(key);
    return c.expiresAt > now;
  }
}

/* Публикация ключа шифрования X25519 (ТЗ: закрыть пробел §8).
   Ключ открытый; зарегистрировать его может только владелец адреса — с подписью.
   Реестр у каждой ноды свой: адрес может быть опубликован на одной и не на другой,
   поэтому ответ несёт updatedAt, а клиент волен проверить ключ у нескольких нод. */
export class A2AKeyring {
  constructor(dataDir, opts = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'a2a-keys.json');
    this.tmp = this.file + '.tmp';
    this.capTotal = opts.capTotal || envInt('AGT_A2A_KEY_CAP', 5000);
    this.keys = {};
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.keys = d && d.keys && typeof d.keys === 'object' ? d.keys : {};
    } catch { this.keys = {}; }
    return this.keys;
  }

  save() {
    let fd = null;
    try {
      fd = fs.openSync(this.tmp, 'w');
      fs.writeFileSync(fd, JSON.stringify({ schema: KEY_SCHEMA, keys: this.keys }));
      try { fs.fsyncSync(fd); } catch { /* не на всех ФС */ }
      fs.closeSync(fd); fd = null;
      fs.renameSync(this.tmp, this.file);
      return true;
    } catch {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { fs.rmSync(this.tmp, { force: true }); } catch { /* ignore */ }
      return false;
    }
  }

  publish(address, xpub, now = Date.now()) {
    if (!isAddress(address)) return { ok: false, error: 'bad_address' };
    if (typeof xpub !== 'string' || !xpub || xpub.length > MAX_XPUB_LEN) return { ok: false, error: 'bad_xpub' };
    const key = String(address).toLowerCase();
    this.keys[key] = { address, xpub, updatedAt: now };
    const all = Object.keys(this.keys);
    if (all.length > this.capTotal) {
      for (const k of all.slice(0, all.length - this.capTotal)) if (k !== key) delete this.keys[k];
    }
    this.save();
    return { ok: true, address, xpub, updatedAt: now };
  }

  get(address) {
    if (!isAddress(address)) return { ok: false, error: 'bad_address' };
    const r = this.keys[String(address).toLowerCase()];
    return { ok: true, address, xpub: r ? r.xpub : null, updatedAt: r ? r.updatedAt : null };
  }
}
