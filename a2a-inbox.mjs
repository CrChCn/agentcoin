/* a2a-inbox.mjs — доставка и ящик адресных сообщений (AGIP-45, §10).
   Конверт v2 несёт fromPub; нода проверяет ключ и подпись ДО записи в ящик:
   • форма и лимиты конверта (checkEnvelopeShape) — мусор не копится;
   • fromPub выводит ровно env.from и подтверждает подпись Ed25519;
   • кап на адрес и общий кап — диск не зальют;
   • TTL — старые сообщения уходят сами;
   • постоянный replay-индекс — повтор id не проходит и после рестарта;
   • чужой ящик не читается: нужен одноразовый nonce и подпись владельца адреса.
   Ключи и приватные данные на диск не пишутся: ящик хранит только конверты. */
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isAddress, checkEnvelopeShape, openEnvelope, MAX_FROM_PUB_LEN } from './a2a-envelope.mjs';
import { addressOfPub, isRawPubHex, rawPubKeyObject } from './core.mjs';

export const A2A_INBOX_SCHEMA = 'agentcoin.a2a-inbox/1';
export const CHALLENGE_TTL_MS = 120000;      // 2 минуты на подпись запроса
export const MAX_CHALLENGES_PER_ADDRESS = 5;

const DEFAULT_CAP_PER_ADDRESS = 50;
const DEFAULT_CAP_TOTAL = 5000;
// Квота хранения на один IP: лимит скорости не мешает одному адресу забить
// общий кап 5000 и вытеснить чужие сообщения. 250 = 5% общего капа.
const DEFAULT_CAP_PER_IP = 250;
const DEFAULT_IP_PER_MINUTE = 30;      // один IP
const DEFAULT_GLOBAL_PER_MINUTE = 300; // вся нода
const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const KEY_SCHEMA = 'agentcoin.a2a-keys/1';
export const MAX_XPUB_LEN = 256;
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

/* Проверка, что опубликованная строка — открытый ключ X25519, а не что попало.
   Сырые 32 байта в hex не несут типа контейнера, поэтому проверяем длину и то,
   что они собираются в валидный SPKI X25519. PEM проверяется по типу ключа. */
function checkX25519PublicKey(xpub) {
  if (typeof xpub !== 'string' || !xpub || xpub.length > MAX_XPUB_LEN) return { ok: false, reason: 'bad_xpub' };
  if (/PRIVATE KEY/.test(xpub)) return { ok: false, reason: 'private_key_not_allowed' };
  if (/^[0-9a-fA-F]{64}$/.test(xpub)) {
    try { crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(xpub, 'hex')]), format: 'der', type: 'spki' }); }
    catch { return { ok: false, reason: 'bad_xpub' }; }
    return { ok: true };
  }
  let key = null;
  try { key = crypto.createPublicKey(xpub); } catch { return { ok: false, reason: 'bad_xpub' }; }
  if (key.asymmetricKeyType !== 'x25519') return { ok: false, reason: 'xpub_not_x25519' };
  return { ok: true };
}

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
  const typed = checkX25519PublicKey(xpub);
  if (!typed.ok) return typed;
  return verifySignedByAddress({ address, payload: keyAuthPayload(address, nonce, ts, xpub), pub, sig });
}

/* Полная проверка отправителя ДО записи в ящик: ключ из конверта выводит ровно
   env.from и подтверждает подпись. Чужой ключ не может отправить сообщение от
   имени жертвы, даже если подпись сама по себе «валидна». */
export function verifySenderEnvelope(env, { now = Date.now() } = {}) {
  if (!env || typeof env !== 'object') return { ok: false, reason: 'not_object' };
  if (typeof env.fromPub !== 'string' || !env.fromPub || env.fromPub.length > MAX_FROM_PUB_LEN) {
    return { ok: false, reason: 'bad_from_pub' };
  }
  let key = null;
  try { key = isRawPubHex(env.fromPub) ? rawPubKeyObject(env.fromPub) : crypto.createPublicKey(env.fromPub); }
  catch { return { ok: false, reason: 'bad_from_pub' }; }
  if (key.asymmetricKeyType !== 'ed25519') return { ok: false, reason: 'wrong_sender_key_type' };
  try {
    if (addressOfPub(env.fromPub).toLowerCase() !== String(env.from).toLowerCase()) return { ok: false, reason: 'from_pub_mismatch' };
  } catch { return { ok: false, reason: 'bad_from_pub' }; }
  const publicKeyPem = key.export({ type: 'spki', format: 'pem' }).toString();
  return openEnvelope(env, { now, publicKeyPem, expectedFrom: env.from, expectedTo: env.to });
}

export class A2AInbox {
  constructor(dataDir, opts = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'a2a-inbox.json');
    this.tmp = this.file + '.tmp';
    this.capPerAddress = opts.capPerAddress || envInt('AGT_A2A_CAP_PER_ADDRESS', DEFAULT_CAP_PER_ADDRESS);
    this.capTotal = opts.capTotal || envInt('AGT_A2A_CAP_TOTAL', DEFAULT_CAP_TOTAL);
    this.capPerIp = opts.capPerIp || envInt('AGT_A2A_CAP_PER_IP', DEFAULT_CAP_PER_IP);
    this.ttlMs = opts.ttlMs || envInt('AGT_A2A_TTL_MS', DEFAULT_TTL_MS);
    this.messages = [];        // [{ to, from, id, receivedAt, env }]
    this.replay = new Map();   // id → expiresAt: защита от повтора переживает рестарт
    this.replayCap = opts.replayCap || envInt('AGT_A2A_REPLAY_CAP', 20000);
    this.challenges = new Map(); // address → [{ nonce, ts, expiresAt }] — только в памяти
    this.sendWindow = new Map(); // address → { start, n } — антиспам, только в памяти
    this.sendPerMinute = opts.sendPerMinute || envInt('AGT_A2A_SEND_PER_MINUTE', 20);
    this.ipPerMinute = opts.ipPerMinute || envInt('AGT_A2A_IP_PER_MINUTE', DEFAULT_IP_PER_MINUTE);
    this.globalPerMinute = opts.globalPerMinute || envInt('AGT_A2A_GLOBAL_PER_MINUTE', DEFAULT_GLOBAL_PER_MINUTE);
    this.ipWindow = new Map();          // ip → { start, n } — только память
    this.globalWindow = { start: 0, n: 0 };
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.messages = Array.isArray(d.messages)
        ? d.messages.filter(m => m && m.env && typeof m.to === 'string' && typeof m.id === 'string')
        : [];
      this.replay = new Map();
      const now = Date.now();
      if (d && d.replay && typeof d.replay === 'object') {
        for (const [id, exp] of Object.entries(d.replay)) {
          if (!/^[0-9a-f]{32}$/.test(id) || !Number.isFinite(exp) || exp <= now) continue;
          this.replay.set(id, exp);
        }
      }
    } catch { this.messages = []; this.replay = new Map(); }
    return this.messages;
  }

  save() {
    let fd = null;
    try {
      fd = fs.openSync(this.tmp, 'w');
      fs.writeFileSync(fd, JSON.stringify({
        schema: A2A_INBOX_SCHEMA,
        messages: this.messages,
        replay: Object.fromEntries(this.replay),
      }));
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

  /* Индекс повторов: хранится на диске, чистится по expiresAt, ограничен по размеру. */
  pruneReplay(now = Date.now()) {
    for (const [id, exp] of this.replay) if (exp <= now) this.replay.delete(id);
    if (this.replay.size > this.replayCap) {
      const excess = this.replay.size - this.replayCap;
      let i = 0;
      for (const id of this.replay.keys()) { this.replay.delete(id); if (++i >= excess) break; }
    }
  }

  /* Лимит до проверки подписи: IP и общий на ноду. Дешёвый отказ до криптографии. */
  allowIp(ip, now = Date.now()) {
    const key = String(ip || 'unknown').slice(0, 64);
    if (this.ipWindow.size > 5000) {
      for (const [k, w] of this.ipWindow) if (now - w.start > 60000) this.ipWindow.delete(k);
    }
    const w = this.ipWindow.get(key);
    if (!w || now - w.start >= 60000) {
      this.ipWindow.set(key, { start: now, n: 1 });
    } else if (w.n >= this.ipPerMinute) {
      return { ok: false, error: 'rate_limited', scope: 'ip', retryAfterSeconds: Math.ceil((w.start + 60000 - now) / 1000) };
    } else {
      w.n++;
    }
    const g = this.globalWindow;
    if (now - g.start >= 60000) {
      this.globalWindow = { start: now, n: 1 };
    } else if (g.n >= this.globalPerMinute) {
      return { ok: false, error: 'rate_limited', scope: 'global', retryAfterSeconds: Math.ceil((g.start + 60000 - now) / 1000) };
    } else {
      g.n++;
    }
    return { ok: true };
  }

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

  /* Вытеснение по квоте IP: у одного адреса остаются только новые capPerIp
     сообщений, старые уходят первыми. Чужие записи не трогаются. */
  evictByIp(ip, now = Date.now()) {
    if (!ip) return 0;
    const key = String(ip).slice(0, 64);
    const mine = this.messages.filter(m => m.ip === key);
    if (mine.length <= this.capPerIp) return 0;
    const drop = new Set(mine.slice(0, mine.length - this.capPerIp).map(m => m.id));
    this.messages = this.messages.filter(m => !drop.has(m.id));
    return drop.size;
  }

  /* Порядок: форма → подпись/адрес → replay → квота отправителя → запись.
     Ошибка подписи не расходует квоту и не меняет очередь.
     ip — адрес клиента: по нему работает квота хранения. */
  send(env, { now = Date.now(), ip = null } = {}) {
    const shaped = checkEnvelopeShape(env, { now });
    if (!shaped.ok) return { ok: false, status: 400, error: 'bad_envelope', reason: shaped.reason };
    const verified = verifySenderEnvelope(env, { now });
    if (!verified.ok) {
      const status = verified.reason === 'from_pub_mismatch' ? 403
        : verified.reason === 'bad_signature' ? 401 : 400;
      return { ok: false, status, error: status === 400 ? 'bad_envelope' : verified.reason, reason: verified.reason };
    }
    this.pruneReplay(now);
    if (this.has(env.id) || this.replay.has(env.id)) {
      return { ok: false, status: 409, error: 'replay_or_duplicate', duplicate: true, id: env.id };
    }
    if (!this.allowSend(env.from, now)) {
      return { ok: false, status: 429, error: 'rate_limited', limitPerMinute: this.sendPerMinute, retryAfterSeconds: 60 };
    }
    const beforeMessages = this.messages;
    const beforeReplay = new Map(this.replay);
    this.prune(now);
    const ipKey = ip ? String(ip).slice(0, 64) : null;
    this.messages.push({ to: env.to, from: env.from, id: env.id, receivedAt: now, ip: ipKey, env });
    const key = String(env.to).toLowerCase();
    const same = this.messages.filter(m => String(m.to).toLowerCase() === key);
    if (same.length > this.capPerAddress) {
      const drop = new Set(same.slice(0, same.length - this.capPerAddress).map(m => m.id));
      this.messages = this.messages.filter(m => !drop.has(m.id));
    }
    const evicted = this.evictByIp(ipKey, now);
    this.replay.set(env.id, Math.min(Number(env.expiresAt) || now + this.ttlMs, now + this.ttlMs));
    if (!this.save()) {
      this.messages = beforeMessages;
      this.replay = beforeReplay;
      return { ok: false, status: 503, error: 'inbox_persist_failed' };
    }
    const queued = this.messages.filter(m => String(m.to).toLowerCase() === key).length;
    const ipQueued = ipKey ? this.messages.filter(m => m.ip === ipKey).length : null;
    return {
      ok: true, id: env.id, to: env.to, queued, cap: this.capPerAddress,
      ipQueued, ipCap: this.capPerIp, evicted,
    };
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
    const typed = checkX25519PublicKey(xpub);
    if (!typed.ok) return { ok: false, error: typed.reason };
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
