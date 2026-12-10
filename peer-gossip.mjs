/* peer-gossip.mjs — обмен подписанными записями пиров (AGIP-46, этап C).
   Схема:
   • узел отдаёт свою запись на GET /peer/record;
   • GET /peer/challenge доказывает, что URL принадлежит ключу записи;
   • POST /peer/gossip с digest → ответ: свой digest + записи, которых у нас нет;
   • POST /peer/gossip с records → приём до 64 записей, с проверкой каждой.
   Хранилище ограничено (256 записей), seq монотонный, TTL 24 ч, ошибки
   подключения дают backoff с jitter, но запись сразу не стирается.
   Автообновление кода и консенсус этот модуль не трогает. */
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  verifyPeerRecord, peerRecordHash, signPeerRecord, PEER_RECORD_SCHEMA,
} from './peer-record.mjs';

export const PEER_STORE_SCHEMA = 'agentcoin.peer-records/1';
export const PEER_GOSSIP_SCHEMA = 'agentcoin.peer-gossip/1';
export const PEER_CHALLENGE_SCHEMA = 'agentcoin.peer-challenge/1';
export const MAX_STORE_RECORDS = 256;
export const MAX_RECORDS_PER_ROUND = 64;
export const MAX_DIGEST_ENTRIES = 512;
export const MAX_GOSSIP_BODY_BYTES = 128 * 1024;
export const CHALLENGE_MAX_SKEW_MS = 120000;
export const DEFAULT_INTERVAL_MS = 45000;
export const DEFAULT_FANOUT = 3;
export const DEFAULT_MAX_PER_DOMAIN = 8;

/* Грубая защита от одного оператора: группируем записи по домену (две последние
   метки). Это не Sybil-защита, а ограничитель разнообразия. */
export function domainOf(url) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    const parts = host.split('.');
    if (parts.length <= 2) return host;
    return parts.slice(-2).join('.');
  } catch { return ''; }
}

export function endpointChallengeText(nodeId, nonce, ts) {
  return `peer-endpoint|${nodeId}|${nonce}|${ts}`;
}

export function signEndpointChallenge(identity, { now = Date.now() } = {}) {
  const nonce = crypto.randomBytes(16).toString('hex');
  return {
    schema: PEER_CHALLENGE_SCHEMA,
    nodeId: identity.nodeId,
    nonce,
    ts: now,
    sig: identity.sign(endpointChallengeText(identity.nodeId, nonce, now)),
  };
}

/* Проверка доказательства адреса: подпись тем же ключом, что в записи. */
export function verifyEndpointChallenge(msg, { identityPub, nodeId, now = Date.now() } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!msg || msg.schema !== PEER_CHALLENGE_SCHEMA) return fail('bad_schema');
  if (msg.nodeId !== nodeId) return fail('node_id_mismatch');
  if (typeof msg.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(msg.nonce)) return fail('bad_nonce');
  if (!Number.isFinite(msg.ts) || Math.abs(now - msg.ts) > CHALLENGE_MAX_SKEW_MS) return fail('stale_challenge');
  if (typeof msg.sig !== 'string' || !msg.sig) return fail('bad_signature');
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(endpointChallengeText(msg.nodeId, msg.nonce, msg.ts), 'utf8'),
      crypto.createPublicKey(identityPub), Buffer.from(msg.sig, 'base64url'));
  } catch { return fail('bad_identity_key'); }
  return ok ? { ok: true } : fail('bad_signature');
}

/* ---------- хранилище ---------- */
export class PeerStore {
  constructor(dataDir, { maxRecords = MAX_STORE_RECORDS, maxPerDomain = DEFAULT_MAX_PER_DOMAIN, now = () => Date.now() } = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'peer-records.json');
    this.tmp = this.file + '.tmp';
    this.maxRecords = Math.max(1, Number(maxRecords) || MAX_STORE_RECORDS);
    this.maxPerDomain = Math.max(1, Number(maxPerDomain) || DEFAULT_MAX_PER_DOMAIN);
    this.now = now;
    this.records = new Map(); // nodeId → record
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const list = d && Array.isArray(d.records) ? d.records : [];
      this.records = new Map();
      for (const r of list) {
        if (!r || r.schema !== PEER_RECORD_SCHEMA) continue;
        if (typeof r.nodeId !== 'string' || !/^[0-9a-f]{64}$/.test(r.nodeId)) continue;
        this.records.set(r.nodeId, r);
      }
    } catch { this.records = new Map(); }
    this.prune();
    return this.records;
  }

  save() {
    let fd = null;
    try {
      fd = fs.openSync(this.tmp, 'w');
      fs.writeFileSync(fd, JSON.stringify({ schema: PEER_STORE_SCHEMA, records: [...this.records.values()] }));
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

  prune(now = this.now()) {
    let dropped = 0;
    for (const [id, r] of this.records) {
      if (!Number.isFinite(r.expiresAt) || r.expiresAt <= now) { this.records.delete(id); dropped++; }
    }
    if (this.records.size > this.maxRecords) {
      const byAge = [...this.records.entries()].sort((a, b) => (a[1].issuedAt || 0) - (b[1].issuedAt || 0));
      const excess = this.records.size - this.maxRecords;
      for (let i = 0; i < excess; i++) { this.records.delete(byAge[i][0]); dropped++; }
    }
    return dropped;
  }

  get(nodeId) { return this.records.get(nodeId) || null; }
  get size() { return this.records.size; }
  all() { return [...this.records.values()]; }

  digest() {
    return this.all()
      .slice(0, MAX_DIGEST_ENTRIES)
      .map(r => ({ nodeId: r.nodeId, seq: r.seq, hash: peerRecordHash(r) }));
  }

  /* Что запросить у собеседника: записи, которых нет или они старее его. */
  wants(digestEntries) {
    if (!Array.isArray(digestEntries)) return [];
    const want = [];
    for (const e of digestEntries.slice(0, MAX_DIGEST_ENTRIES)) {
      if (!e || typeof e.nodeId !== 'string' || !/^[0-9a-f]{64}$/.test(e.nodeId)) continue;
      if (!Number.isSafeInteger(e.seq) || e.seq < 1) continue;
      const have = this.records.get(e.nodeId);
      if (!have || have.seq < e.seq) want.push(e.nodeId);
    }
    return want;
  }

  recordsFor(nodeIds) {
    const out = [];
    for (const id of (Array.isArray(nodeIds) ? nodeIds : []).slice(0, MAX_RECORDS_PER_ROUND)) {
      const r = this.records.get(id);
      if (r) out.push(r);
    }
    return out;
  }

  /* Монотонный seq: равный или меньший не заменяет сохранённую запись. */
  upsert(record) {
    const have = this.records.get(record.nodeId);
    if (have && have.seq >= record.seq) return { ok: false, reason: 'stale_seq' };
    if (!have) {
      const domain = domainOf(record.url);
      let same = 0;
      for (const r of this.records.values()) if (r.nodeId !== record.nodeId && domainOf(r.url) === domain) same++;
      if (same >= this.maxPerDomain) return { ok: false, reason: 'domain_cap' };
    }
    this.records.set(record.nodeId, record);
    this.prune();
    this.save();
    return { ok: true, nodeId: record.nodeId, seq: record.seq };
  }

  apply(record, { now = this.now(), chainId, genesisHash, allowInsecure = false } = {}) {
    const v = verifyPeerRecord(record, { now, chainId, genesisHash, allowInsecure });
    if (!v.ok) return v;
    return this.upsert(record);
  }
}

/* ---------- сеть ---------- */
export class GossipService {
  constructor({
    store, identity, selfUrl, chainId, genesisHash,
    fetchFn = globalThis.fetch, intervalMs = DEFAULT_INTERVAL_MS, fanout = DEFAULT_FANOUT,
    allowInsecure = false, now = () => Date.now(), log = () => {}, requestTimeoutMs = 8000,
    seedUrls = [],
  } = {}) {
    this.store = store;
    this.identity = identity;
    this.selfUrl = selfUrl ? String(selfUrl).replace(/\/$/, '') : null;
    this.chainId = chainId;
    this.genesisHash = genesisHash;
    this.fetchFn = fetchFn;
    this.intervalMs = Math.max(5000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    this.fanout = Math.max(1, Math.min(8, Number(fanout) || DEFAULT_FANOUT));
    this.allowInsecure = allowInsecure;
    this.now = now;
    this.log = log;
    this.requestTimeoutMs = requestTimeoutMs;
    this.seedUrls = Array.isArray(seedUrls) ? seedUrls.filter(Boolean).slice(0, 8) : [];
    this.failures = new Map(); // nodeId → { count, until }
    this.lastRoundAt = null;
    this.lastError = null;
    this.rounds = 0;
    this.timer = null;
    this.verified = new Set();
  }

  ownRecord() {
    const seq = Math.max(1, Math.floor(this.now() / 1000));
    return signPeerRecord({
      identity: this.identity, url: this.selfUrl, chainId: this.chainId,
      genesisHash: this.genesisHash, seq, now: this.now(),
    });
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

  /* Адрес принадлежит узлу: challenge подписан тем же ключом, что в записи. */
  async verifyEndpoint(record) {
    const url = String(record.url).replace(/\/$/, '') + '/peer/challenge';
    const r = await this.fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(this.requestTimeoutMs) });
    if (!r || !r.ok) return { ok: false, reason: `http_${r ? r.status : 'none'}` };
    const msg = await r.json().catch(() => null);
    const v = verifyEndpointChallenge(msg, { identityPub: record.identityPub, nodeId: record.nodeId, now: this.now() });
    if (v.ok) this.verified.add(record.nodeId);
    return v;
  }

  /* Холодный старт: список seed-адресов — только источник кандидатов.
     Каждая запись всё равно проходит подпись и challenge адреса. */
  async bootstrap(urls = this.seedUrls) {
    let added = 0;
    for (const raw of (Array.isArray(urls) ? urls : []).slice(0, 8)) {
      try {
        const base = String(raw).replace(/\/$/, '');
        const r = await this.fetchFn(base + '/peer/record', { redirect: 'error', signal: AbortSignal.timeout(this.requestTimeoutMs) });
        if (!r || !r.ok) continue;
        const d = await r.json().catch(() => null);
        const rec = d && d.record;
        if (!rec || rec.nodeId === this.identity.nodeId) continue;
        const proof = await this.verifyEndpoint(rec);
        if (!proof.ok) continue;
        const applied = this.store.apply(rec, {
          now: this.now(), chainId: this.chainId, genesisHash: this.genesisHash, allowInsecure: this.allowInsecure,
        });
        if (applied.ok) added++;
      } catch { /* seed недоступен — не ошибка старта */ }
    }
    return { added, seeds: (Array.isArray(urls) ? urls : []).length };
  }

  pickTargets() {
    const now = this.now();
    const ready = this.store.all().filter(r => {
      if (!r || r.nodeId === this.identity.nodeId) return false;
      const f = this.failures.get(r.nodeId);
      return !f || f.until <= now;
    });
    for (let i = ready.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [ready[i], ready[j]] = [ready[j], ready[i]];
    }
    return ready.slice(0, this.fanout);
  }

  /* Один обмен: splиваем digest, забираем недостающее, отдаём своё новое. */
  async exchange(record) {
    const base = String(record.url).replace(/\/$/, '');
    const answer = await this.postJson(base + '/peer/gossip', { schema: PEER_GOSSIP_SCHEMA, digest: this.store.digest() });
    if (!answer || answer.schema !== PEER_GOSSIP_SCHEMA || !Array.isArray(answer.records)) {
      throw new Error('bad_gossip_answer');
    }
    const incoming = answer.records.slice(0, MAX_RECORDS_PER_ROUND);
    let accepted = 0;
    for (const rec of incoming) {
      if (!rec || rec.nodeId === this.identity.nodeId) continue;
      const known = this.store.get(rec.nodeId);
      if (!known || known.seq < rec.seq) {
        const proof = await this.verifyEndpoint(rec).catch(err => ({ ok: false, reason: String(err && err.message) }));
        if (!proof.ok) continue;
      }
      const applied = this.store.apply(rec, {
        now: this.now(), chainId: this.chainId, genesisHash: this.genesisHash, allowInsecure: this.allowInsecure,
      });
      if (applied.ok) accepted++;
    }

    const theirDigest = Array.isArray(answer.digest) ? answer.digest : [];
    const wants = this.store.wants(theirDigest);
    const mine = this.store.recordsFor(wants).filter(r => r.nodeId !== this.identity.nodeId);
    // Свою запись отдаём сами: иначе узел с одним seed не узнает того, кто к нему пришёл.
    const theirsSeen = new Map();
    for (const e of theirDigest.slice(0, MAX_DIGEST_ENTRIES)) {
      if (e && typeof e.nodeId === 'string' && Number.isSafeInteger(e.seq)) theirsSeen.set(e.nodeId, e.seq);
    }
    const ownSeq = Math.max(1, Math.floor(this.now() / 1000));
    const seenOwn = theirsSeen.get(this.identity.nodeId);
    if (seenOwn === undefined || seenOwn < ownSeq) mine.push(this.ownRecord());
    let sent = 0;
    if (mine.length) {
      const r = await this.postJson(base + '/peer/gossip', { schema: PEER_GOSSIP_SCHEMA, records: mine.slice(0, MAX_RECORDS_PER_ROUND) });
      if (r && r.ok) sent = mine.slice(0, MAX_RECORDS_PER_ROUND).length;
    }
    return { peer: record.nodeId, received: incoming.length, accepted, sent };
  }

  async round() {
    this.store.prune(this.now());
    const targets = this.pickTargets();
    const result = { peers: targets.length, accepted: 0, sent: 0, failed: 0 };
    for (const target of targets) {
      try {
        const r = await this.exchange(target);
        result.accepted += r.accepted;
        result.sent += r.sent;
        this.failures.delete(target.nodeId);
        if (r.accepted || r.sent) {
          this.log(`exchange ${target.nodeId.slice(0, 12)}… accepted=${r.accepted} sent=${r.sent}`);
        }
      } catch (err) {
        result.failed++;
        const prev = this.failures.get(target.nodeId);
        const count = Math.min((prev ? prev.count : 0) + 1, 8);
        const backoff = Math.min(30 * 60_000, 30_000 * 2 ** (count - 1));
        const until = this.now() + backoff + crypto.randomInt(0, 5000);
        this.failures.set(target.nodeId, { count, until });
        this.lastError = err && err.message ? String(err.message).slice(0, 120) : 'error';
      }
    }
    this.rounds++;
    this.lastRoundAt = this.now();
    this.store.save();
    return result;
  }

  start() {
    if (this.timer) return this;
    const tick = () => { this.round().catch(err => { this.lastError = String(err && err.message).slice(0, 120); }); };
    this.timer = setInterval(tick, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    setTimeout(tick, 5000).unref?.();
    return this;
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  stats() {
    return {
      records: this.store.size,
      verified: this.verified.size,
      rounds: this.rounds,
      lastRoundAt: this.lastRoundAt,
      lastError: this.lastError,
      backoff: this.failures.size,
      intervalMs: this.intervalMs,
      fanout: this.fanout,
    };
  }
}

/* ---------- HTTP-маршруты (зовёт node.mjs только при AGT_PEER_GOSSIP=1) ---------- */
export function handlePeerRequest({ method, pathname, body = {}, deps = {} } = {}) {
  const { identity, store, selfRecord, chainId, genesisHash, allowInsecure = false, now = Date.now() } = deps;
  if (!identity || !store) return null;
  if (pathname === '/peer/challenge' && method === 'GET') {
    return { status: 200, json: signEndpointChallenge(identity, { now }) };
  }
  if (pathname === '/peer/record' && method === 'GET') {
    return { status: 200, json: { ok: true, record: selfRecord ? selfRecord() : null } };
  }
  if (pathname === '/peer/gossip' && method === 'POST') {
    if (Buffer.byteLength(JSON.stringify(body || {}), 'utf8') > MAX_GOSSIP_BODY_BYTES) {
      return { status: 413, json: { ok: false, error: 'body_too_large' } };
    }
    if (Array.isArray(body.records) && body.records.length) {
      let accepted = 0;
      const rejected = [];
      for (const rec of body.records.slice(0, MAX_RECORDS_PER_ROUND)) {
        if (rec && rec.nodeId === identity.nodeId) { rejected.push({ nodeId: rec.nodeId, reason: 'self' }); continue; }
        const r = store.apply(rec, { now, chainId, genesisHash, allowInsecure });
        if (r.ok) accepted++; else rejected.push({ nodeId: rec && rec.nodeId, reason: r.reason });
      }
      store.save();
      return { status: 200, json: { ok: true, schema: PEER_GOSSIP_SCHEMA, accepted, rejected, digest: store.digest() } };
    }
    if (Array.isArray(body.digest)) {
      // Отдаём то, чего нет у собеседника: его digest против нашего хранилища.
      const theirs = new Map();
      for (const e of body.digest.slice(0, MAX_DIGEST_ENTRIES)) {
        if (!e || typeof e.nodeId !== 'string' || !/^[0-9a-f]{64}$/.test(e.nodeId)) continue;
        if (!Number.isSafeInteger(e.seq) || e.seq < 1) continue;
        theirs.set(e.nodeId, e.seq);
      }
      const records = store.all()
        .filter(r => r.nodeId !== identity.nodeId)
        .filter(r => { const seq = theirs.get(r.nodeId); return seq === undefined || seq < r.seq; })
        .slice(0, MAX_RECORDS_PER_ROUND);
      return {
        status: 200,
        json: { ok: true, schema: PEER_GOSSIP_SCHEMA, nodeId: identity.nodeId, digest: store.digest(), records },
      };
    }
    return { status: 400, json: { ok: false, error: 'digest_or_records_required' } };
  }
  return { status: 404, json: { ok: false, error: 'not_found' } };
}
