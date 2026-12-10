/* peer-dht.mjs — распределённое обнаружение пиров без списка seed (AGIP-48).
   Идея:
   • адрес узла = его nodeId (sha256 ключа Ed25519), ключи сравниваются XOR;
   • каждый узел держит маршрутную таблицу k-buckets из тех, кого уже видел;
   • POST /peer/find возвращает k ближайших известных узлов к цели;
   • поиск итеративный: спрашиваем ближайших, добавляем новых, сходимся;
   • POST /peer/store кладёт подписанную запись в хранилище собеседника;
   • rendezvous: DNS TXT `_agentcoin-peer.<домен>` даёт первые адреса, когда
     таблица пуста и seed-списка нет.
   Консенсус, формат блока и эмиссию модуль не трогает: это отдельный HTTP-слой
   рядом с gossip. Каждая запись всё равно проверяется подписью и challenge. */
'use strict';

import fs from 'node:fs';
import path from 'node:path';

export const PEER_DHT_SCHEMA = 'agentcoin.peer-dht/1';
export const PEER_ROUTING_SCHEMA = 'agentcoin.peer-routing/1';
export const PEER_DHT_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_K = 20;
export const DEFAULT_ALPHA = 3;
export const MAX_LOOKUP_ROUNDS = 8;
export const MAX_CANDIDATES = 128;
export const RENDEZVOUS_PREFIX = '_agentcoin-peer';

const NODE_ID_RE = /^[0-9a-f]{64}$/;

/* ---------- расстояние ---------- */

export function xorDistance(a, b) {
  return BigInt('0x' + String(a)) ^ BigInt('0x' + String(b));
}

/* Длина общего префикса: 0 — расходятся в первом бите, 255 — почти совпали. */
export function bucketIndex(a, b) {
  const d = xorDistance(a, b);
  if (d === 0n) return 0;
  let bits = 0;
  let v = d;
  while (v > 1n) { v >>= 1n; bits++; }
  return 255 - bits;
}

export function closestTo(target, entries, k = DEFAULT_K) {
  const t = BigInt('0x' + String(target));
  return [...entries]
    .filter(e => e && typeof e.nodeId === 'string' && NODE_ID_RE.test(e.nodeId))
    .map(e => ({ e, d: BigInt('0x' + e.nodeId) ^ t }))
    .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0))
    .slice(0, Math.max(1, k))
    .map(x => x.e);
}

/* ---------- маршрутная таблица ---------- */

/* Вёдра считаются от своего nodeId. Ведро полно → вытесняем того, кто уже
   ошибался; живых не вытесняем. Таблица переживает перезапуск узла. */
export class RoutingTable {
  constructor({ selfId = null, k = DEFAULT_K, maxEntries = 512, now = () => Date.now() } = {}) {
    this.selfId = selfId;
    this.k = Math.max(4, Number(k) || DEFAULT_K);
    this.maxEntries = Math.max(this.k, Number(maxEntries) || 512);
    this.now = now;
    this.buckets = new Map(); // index → [{ nodeId, url, lastSeen, fails }]
  }

  indexOf(nodeId) {
    if (!this.selfId || !NODE_ID_RE.test(this.selfId)) return 0;
    return bucketIndex(this.selfId, nodeId);
  }

  add({ nodeId, url, lastSeen = this.now(), fails = 0 } = {}) {
    if (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId)) return false;
    if (typeof url !== 'string' || !url || nodeId === this.selfId) return false;
    const index = this.indexOf(nodeId);
    const list = this.buckets.get(index) || [];
    const i = list.findIndex(e => e.nodeId === nodeId);
    if (i >= 0) {
      list[i] = { nodeId, url, lastSeen, fails };
    } else if (list.length < this.k) {
      list.push({ nodeId, url, lastSeen, fails });
    } else {
      const stale = list.findIndex(e => e.fails > 0);
      if (stale < 0) return false;
      list[stale] = { nodeId, url, lastSeen, fails };
    }
    this.buckets.set(index, list);
    if (this.size > this.maxEntries) this.trim();
    return true;
  }

  markFailure(nodeId) {
    for (const list of this.buckets.values()) {
      const e = list.find(x => x.nodeId === nodeId);
      if (e) { e.fails = Math.min(8, (e.fails || 0) + 1); return; }
    }
  }

  markSeen(nodeId, url) {
    for (const list of this.buckets.values()) {
      const e = list.find(x => x.nodeId === nodeId);
      if (e) { e.lastSeen = this.now(); e.fails = 0; if (url) e.url = url; return; }
    }
  }

  remove(nodeId) {
    for (const [idx, list] of this.buckets) {
      const next = list.filter(e => e.nodeId !== nodeId);
      if (next.length !== list.length) this.buckets.set(idx, next);
    }
  }

  get size() { return [...this.buckets.values()].reduce((n, l) => n + l.length, 0); }
  all() { return [...this.buckets.values()].flat(); }
  closest(target, k = this.k) { return closestTo(target, this.all(), k); }
  clear() { this.buckets.clear(); }

  trim() {
    const keep = new Set(this.all()
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
      .slice(0, this.maxEntries)
      .map(e => e.nodeId));
    for (const [idx, list] of this.buckets) this.buckets.set(idx, list.filter(e => keep.has(e.nodeId)));
  }

  toJSON() { return { schema: PEER_ROUTING_SCHEMA, selfId: this.selfId, entries: this.all() }; }

  load(data) {
    this.buckets.clear();
    const list = data && Array.isArray(data.entries) ? data.entries : [];
    let n = 0;
    for (const e of list) if (n < this.maxEntries && this.add(e)) n++;
    return this;
  }
}

/* ---------- rendezvous ---------- */

/* Принимаем `url=https://host`, голый `https://host` и просто `host`. */
export function parseRendezvousTxt(records) {
  const out = [];
  for (const rec of Array.isArray(records) ? records : []) {
    const text = Array.isArray(rec) ? rec.join('') : String(rec || '');
    for (const part of text.split(/[\s,]+/)) {
      const raw = part.replace(/^url=/i, '').trim();
      if (!raw) continue;
      const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      try {
        const u = new URL(url);
        if (u.username || u.password) continue;
        out.push(u.origin);
      } catch { /* мусор в TXT не ломает старт */ }
    }
  }
  return [...new Set(out)];
}

/* ---------- служба ---------- */

export class DhtService {
  constructor({
    store, identity, selfUrl, chainId, genesisHash, signOwnRecord,
    fetchFn = globalThis.fetch, now = () => Date.now(), log = () => {},
    k = DEFAULT_K, alpha = DEFAULT_ALPHA, requestTimeoutMs = 8000,
    routing = null, rendezvousDomains = [], resolveTxt = null, allowInsecure = false,
    seedUrls = [],
  } = {}) {
    this.store = store;
    this.identity = identity;
    this.selfUrl = selfUrl ? String(selfUrl).replace(/\/$/, '') : null;
    this.chainId = chainId;
    this.genesisHash = genesisHash;
    this.signOwn = signOwnRecord;
    this.fetchFn = fetchFn;
    this.now = now;
    this.log = log;
    this.k = Math.max(4, Math.min(64, Number(k) || DEFAULT_K));
    this.alpha = Math.max(1, Math.min(8, Number(alpha) || DEFAULT_ALPHA));
    this.requestTimeoutMs = requestTimeoutMs;
    this.routing = routing || new RoutingTable({ selfId: identity.nodeId, k: this.k, now });
    this.rendezvousDomains = (Array.isArray(rendezvousDomains) ? rendezvousDomains : [])
      .map(d => String(d || '').trim().toLowerCase()).filter(Boolean).slice(0, 8);
    this.resolveTxt = resolveTxt;
    this.allowInsecure = allowInsecure;
    this.lookups = 0;
    this.found = 0;
    this.lastLookup = null;
    this.lastError = null;
    this.timer = null;
    this.persist = null;
    // Seed — быстрый вход, а не обязательный список: нужен только пока таблица пуста.
    this.seedUrls = (Array.isArray(seedUrls) ? seedUrls : [])
      .map(u => String(u || '').trim().replace(/\/$/, '')).filter(Boolean).slice(0, 8);
    this.seedCache = new Map();
  }

  /* Записи известных seed-адресов: тот же путь, что в gossip bootstrap. */
  async resolveSeeds({ ttlMs = 10 * 60_000 } = {}) {
    const fresh = (u) => { const at = this.seedCache.get(u); return at !== undefined && this.now() - at < ttlMs; };
    const todo = this.seedUrls.filter(u => !fresh(u));
    if (!todo.length) return { urls: this.seedUrls.length, added: 0 };
    let added = 0;
    for (const base of todo) {
      try {
        const r = await this.fetchFn(base + '/peer/record', { redirect: 'error', signal: AbortSignal.timeout(this.requestTimeoutMs) });
        if (!r || !r.ok) continue;
        const d = await r.json().catch(() => null);
        const rec = d && d.record;
        if (!rec || rec.nodeId === this.identity.nodeId) continue;
        this.seedCache.set(base, this.now());
        this.routing.add({ nodeId: rec.nodeId, url: rec.url, lastSeen: this.now() });
        const applied = this.store.apply(rec, {
          now: this.now(), chainId: this.chainId, genesisHash: this.genesisHash, allowInsecure: this.allowInsecure,
        });
        if (applied.ok) added++;
      } catch { /* seed может быть недоступен — DHT и rendezvous остаются */ }
    }
    return { urls: this.seedUrls.length, added };
  }

  async postJson(url, body) {
    const r = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!r || !r.ok) throw new Error(`http_${r ? r.status : 'none'}`);
    return r.json();
  }

  /* Кого знаем: маршрутная таблица + хранилище записей, без себя. */
  candidates() {
    const out = new Map();
    for (const e of this.routing.all()) {
      if (e.nodeId !== this.identity.nodeId && e.url) out.set(e.nodeId, { nodeId: e.nodeId, url: e.url });
    }
    for (const r of this.store.all()) {
      if (r && r.nodeId !== this.identity.nodeId && !out.has(r.nodeId)) out.set(r.nodeId, { nodeId: r.nodeId, url: r.url });
    }
    return [...out.values()].slice(0, MAX_CANDIDATES);
  }

  /* Итеративный поиск k ближайших к цели: спрашиваем alpha, добавляем новых. */
  async findNode(target) {
    if (typeof target !== 'string' || !NODE_ID_RE.test(target)) throw new Error('dht:bad_target');
    const cands = new Map(this.candidates().map(c => [c.nodeId, c]));
    const queried = new Set();
    for (let round = 0; round < MAX_LOOKUP_ROUNDS; round++) {
      const batch = closestTo(target, [...cands.values()], this.k)
        .filter(c => !queried.has(c.nodeId))
        .slice(0, this.alpha);
      if (!batch.length) break;
      for (const c of batch) queried.add(c.nodeId);
      const answers = await Promise.all(batch.map(async (c) => {
        try {
          const answer = await this.postJson(c.url + '/peer/find', { schema: PEER_DHT_SCHEMA, target, k: this.k });
          return { from: c, answer };
        } catch {
          this.routing.markFailure(c.nodeId);
          return { from: c, answer: null };
        }
      }));
      let grew = false;
      for (const { from, answer } of answers) {
        if (!answer) continue;
        this.routing.markSeen(from.nodeId, from.url);
        for (const e of (Array.isArray(answer.closest) ? answer.closest : [])) {
          if (!e || typeof e.nodeId !== 'string' || !NODE_ID_RE.test(e.nodeId)) continue;
          if (e.nodeId === this.identity.nodeId || typeof e.url !== 'string' || !e.url) continue;
          this.routing.add({ nodeId: e.nodeId, url: e.url, lastSeen: this.now() });
          if (!cands.has(e.nodeId)) { cands.set(e.nodeId, { nodeId: e.nodeId, url: e.url }); grew = true; }
        }
      }
      if (!grew && round >= 1) break;
    }
    return closestTo(target, [...cands.values()], this.k);
  }

  /* Запись цели: находим адрес через DHT, забираем /peer/record, проверяем подпись. */
  async lookup(target) {
    if (typeof target !== 'string' || !NODE_ID_RE.test(target)) throw new Error('dht:bad_target');
    this.lookups++;
    const result = { target, tried: 0, accepted: 0, peer: null };
    const found = await this.findNode(target);
    const hit = found.find(c => c.nodeId === target);
    if (!hit) { this.lastLookup = this.now(); return result; }
    result.tried++;
    try {
      const r = await this.fetchFn(hit.url + '/peer/record', { redirect: 'error', signal: AbortSignal.timeout(this.requestTimeoutMs) });
      if (r && r.ok) {
        const d = await r.json().catch(() => null);
        const rec = d && d.record;
        if (rec && rec.nodeId === target) {
          const applied = this.store.apply(rec, {
            now: this.now(), chainId: this.chainId, genesisHash: this.genesisHash, allowInsecure: this.allowInsecure,
          });
          if (applied.ok) { result.accepted++; this.found++; }
          result.peer = { nodeId: rec.nodeId, url: rec.url };
          this.routing.add({ nodeId: rec.nodeId, url: rec.url, lastSeen: this.now() });
        }
      }
    } catch { /* адрес мог умереть между find и запросом */ }
    this.lastLookup = this.now();
    return result;
  }

  /* Свою запись кладём k ближайшим: они отвечают за нас на чужие поиски. */
  async announce() {
    if (typeof this.signOwn !== 'function') throw new Error('dht:no_sign_own');
    const record = this.signOwn();
    const near = (await this.findNode(this.identity.nodeId)).filter(c => c.nodeId !== this.identity.nodeId);
    let stored = 0;
    for (const c of near.slice(0, this.k)) {
      try {
        const r = await this.postJson(c.url + '/peer/store', { schema: PEER_DHT_SCHEMA, record });
        if (r && r.ok) { stored++; this.routing.markSeen(c.nodeId, c.url); }
      } catch { this.routing.markFailure(c.nodeId); }
    }
    return { candidates: near.length, stored };
  }

  /* Rendezvous: DNS TXT даёт первые адреса при пустой таблице и без seed. */
  async resolveRendezvous() {
    if (!this.rendezvousDomains.length || typeof this.resolveTxt !== 'function') {
      return { domains: 0, urls: 0, added: 0 };
    }
    const urls = new Set();
    for (const domain of this.rendezvousDomains) {
      try {
        for (const u of parseRendezvousTxt(await this.resolveTxt(`${RENDEZVOUS_PREFIX}.${domain}`))) urls.add(u);
      } catch { /* нет TXT или DNS недоступен — не ошибка старта */ }
    }
    let added = 0;
    for (const base of [...urls].slice(0, 16)) {
      try {
        const r = await this.fetchFn(base + '/peer/record', { redirect: 'error', signal: AbortSignal.timeout(this.requestTimeoutMs) });
        if (!r || !r.ok) continue;
        const d = await r.json().catch(() => null);
        const rec = d && d.record;
        if (!rec || rec.nodeId === this.identity.nodeId) continue;
        this.routing.add({ nodeId: rec.nodeId, url: rec.url, lastSeen: this.now() });
        const applied = this.store.apply(rec, {
          now: this.now(), chainId: this.chainId, genesisHash: this.genesisHash, allowInsecure: this.allowInsecure,
        });
        if (applied.ok) added++;
      } catch { /* адрес из TXT мог умереть */ }
    }
    return { domains: this.rendezvousDomains.length, urls: urls.size, added };
  }

  /* Цикл: rendezvous → поиск одной цели → объявление себя. */
  async round() {
    let seeds = { urls: this.seedUrls.length, added: 0 };
    // seed опрашиваем, пока есть неразобранные: он мог подняться позже старта.
    if (this.seedUrls.length && this.seedCache.size < this.seedUrls.length) {
      try { seeds = await this.resolveSeeds(); } catch (err) { this.lastError = String(err && err.message).slice(0, 120); this.seedCache.clear(); }
    }
    let rendezvous = { domains: 0, urls: 0, added: 0 };
    try { rendezvous = await this.resolveRendezvous(); } catch (err) { this.lastError = String(err && err.message).slice(0, 120); }
    const pool = this.store.all().map(r => r.nodeId).filter(id => id !== this.identity.nodeId);
    const target = pool.length ? pool[Math.floor(Math.random() * pool.length)] : this.identity.nodeId;
    let lookup = { accepted: 0, tried: 0 };
    try { lookup = await this.lookup(target); } catch (err) { this.lastError = String(err && err.message).slice(0, 120); }
    let announce = { stored: 0 };
    try { announce = await this.announce(); } catch (err) { this.lastError = String(err && err.message).slice(0, 120); }
    if (typeof this.persist === 'function') { try { this.persist(); } catch { /* диск — не повод падать */ } }
    return { seeds, rendezvous, lookup, announce, routing: this.routing.size };
  }

  start({ intervalMs = 60000 } = {}) {
    if (this.timer) return this;
    const tick = () => { this.round().catch(err => { this.lastError = String(err && err.message).slice(0, 120); }); };
    this.timer = setInterval(tick, Math.max(10000, intervalMs));
    this.timer.unref?.();
    setTimeout(tick, 2000).unref?.();
    return this;
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  stats() {
    return {
      routing: this.routing.size,
      lookups: this.lookups,
      found: this.found,
      lastLookup: this.lastLookup,
      lastError: this.lastError,
      rendezvousDomains: this.rendezvousDomains.length,
      k: this.k,
    };
  }
}

/* ---------- хранение таблицы ---------- */

/* Таблица переживает перезапуск: иначе после рестарта узел снова пуст. */
export function loadRoutingTable(dataDir, { selfId, k = DEFAULT_K, now = () => Date.now() } = {}) {
  const table = new RoutingTable({ selfId, k, now });
  try {
    const file = path.join(dataDir, 'peer-routing.json');
    table.load(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch { /* нет файла — пустая таблица */ }
  return table;
}

export function saveRoutingTable(table, dataDir) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'peer-routing.json');
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(table.toJSON()));
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/* ---------- HTTP-маршруты (зовёт node.mjs) ---------- */

export function handleDhtRequest({ method, pathname, body = {}, deps = {} } = {}) {
  const { identity, store, routing, selfUrl, chainId, genesisHash, allowInsecure = false, now = Date.now(), k = DEFAULT_K } = deps;
  if (!identity || !store) return null;

  if (pathname === '/peer/find' && method === 'POST') {
    if (Buffer.byteLength(JSON.stringify(body || {}), 'utf8') > PEER_DHT_MAX_BODY_BYTES) {
      return { status: 413, json: { ok: false, error: 'body_too_large' } };
    }
    const target = body && body.target;
    if (typeof target !== 'string' || !NODE_ID_RE.test(target)) {
      return { status: 400, json: { ok: false, error: 'bad_target' } };
    }
    const limit = Math.max(1, Math.min(64, Number(body.k) || k));
    const known = new Map();
    if (selfUrl) known.set(identity.nodeId, { nodeId: identity.nodeId, url: selfUrl });
    for (const e of routing ? routing.all() : []) if (e.url) known.set(e.nodeId, { nodeId: e.nodeId, url: e.url });
    for (const r of store.all()) if (r && r.url && !known.has(r.nodeId)) known.set(r.nodeId, { nodeId: r.nodeId, url: r.url });
    return {
      status: 200,
      json: { ok: true, schema: PEER_DHT_SCHEMA, nodeId: identity.nodeId, closest: closestTo(target, [...known.values()], limit) },
    };
  }

  if (pathname === '/peer/store' && method === 'POST') {
    if (Buffer.byteLength(JSON.stringify(body || {}), 'utf8') > PEER_DHT_MAX_BODY_BYTES) {
      return { status: 413, json: { ok: false, error: 'body_too_large' } };
    }
    const rec = body && body.record;
    if (!rec) return { status: 400, json: { ok: false, error: 'record_required' } };
    if (rec.nodeId === identity.nodeId) return { status: 200, json: { ok: true, accepted: false, reason: 'self' } };
    const applied = store.apply(rec, { now, chainId, genesisHash, allowInsecure });
    if (!applied.ok) return { status: 200, json: { ok: true, accepted: false, reason: applied.reason } };
    if (routing) routing.add({ nodeId: rec.nodeId, url: rec.url, lastSeen: now });
    store.save();
    return { status: 200, json: { ok: true, schema: PEER_DHT_SCHEMA, accepted: true, nodeId: rec.nodeId } };
  }

  return null;
}
