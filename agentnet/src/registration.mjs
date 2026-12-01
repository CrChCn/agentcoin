/* agentnet/registration.mjs — автоматический приём сторонних нод.
 *
 * Сторонний агент объявляет себя ОДНИМ подписанным документом:
 *   NODE_ANNOUNCE (ed25519, тот же конверт, что и в P2P) + endpoint host:port.
 * Нода проверяет подпись, привязку nodeId к ключу, сеть, TTL и анти-replay,
 * кладёт адрес в книгу пиров, раздаёт его соседям по PEX и сразу сама
 * подключается к новичку — без ручного /connect и без админ-токена.
 *
 * Защита: подпись обязательна, приватные/loopback адреса по умолчанию
 * отклоняются (иначе кто угодно заставит ноду долбить внутреннюю сеть),
 * есть лимит по IP и TTL записей.
 */
'use strict';
import net from 'node:net';
import { isHex } from './util.mjs';
import { openEnvelope, PROTOCOL_VERSION, signEnvelope } from './envelope.mjs';
import { isCgnatV4, isGlobalV6, isPrivateV4 } from './nat.mjs';
import { validHost } from './peers.mjs';
import { validateNodeId } from './identity.mjs';

export const REGISTRY_DEFAULTS = Object.freeze({
  enabled: true,
  allowPrivate: false, // loopback/LAN-адреса принимаются только явно
  autoDial: true, // сразу подключиться к объявившейся ноде
  ttlMs: 10 * 60 * 1000, // сколько запись считается свежей
  ratePerMinute: 60, // объявлений с одного IP
  maxEntries: 2000,
  maxAgeMs: 15 * 60 * 1000, // насколько старым может быть сам документ
});

export const ANNOUNCE_SCHEMES = new Set(['tcp', 'ws', 'wss']);

export function isPrivateHost(host) {
  const raw = String(host || '').trim().toLowerCase();
  if (!raw) return true;
  if (raw === 'localhost' || raw.endsWith('.local') || raw.endsWith('.internal')) return true;
  const family = net.isIP(raw);
  if (family === 4) {
    // loopback и «некуда» не считаются публичными, даже если зона не RFC1918
    if (raw.startsWith('127.') || raw === '0.0.0.0' || raw === '255.255.255.255') return true;
    return isPrivateV4(raw) || isCgnatV4(raw);
  }
  if (family === 6) return !isGlobalV6(raw);
  return false; // домен — считаем публичным, резолв проверит транспорт
}

/**
 * Приводит endpoint объявления к {host, port, scheme, path}.
 * @returns {{ok: boolean, reason?: string, endpoint?: object}}
 */
export function parseAnnounceEndpoint(raw, { allowPrivate = false } = {}) {
  let doc = raw;
  if (typeof doc === 'string') {
    const text = doc.trim();
    const schemeMatch = text.match(/^(tcp|ws|wss):\/\//i);
    const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : 'tcp';
    const rest = schemeMatch ? text.slice(schemeMatch[0].length) : text;
    const slash = rest.indexOf('/');
    const hostPort = slash >= 0 ? rest.slice(0, slash) : rest;
    const urlPath = slash >= 0 ? rest.slice(slash) : null;
    const idx = hostPort.lastIndexOf(':');
    const hasPort = idx > 0 && !hostPort.slice(idx).includes('/');
    const defaultPort = scheme === 'ws' ? 80 : scheme === 'wss' ? 443 : 0;
    if (!hasPort && !defaultPort) return { ok: false, reason: 'endpoint_missing_port' };
    doc = {
      host: (hasPort ? hostPort.slice(0, idx) : hostPort).replace(/^\[|\]$/g, ''),
      port: hasPort ? Number(hostPort.slice(idx + 1)) : defaultPort,
      scheme,
      path: urlPath,
    };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, reason: 'endpoint_not_object' };
  const host = String(doc.host || '').trim().replace(/^\[|\]$/g, '');
  const scheme = String(doc.scheme || (doc.tls ? 'wss' : 'tcp')).toLowerCase();
  const defaultPort = scheme === 'ws' ? 80 : scheme === 'wss' ? 443 : null;
  const port = Number(doc.port || defaultPort);
  if (!validHost(host)) return { ok: false, reason: 'endpoint_bad_host' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'endpoint_bad_port' };
  if (!ANNOUNCE_SCHEMES.has(scheme)) return { ok: false, reason: 'endpoint_bad_scheme' };
  if (!allowPrivate && isPrivateHost(host)) return { ok: false, reason: 'endpoint_private_not_allowed' };
  const path = scheme === 'tcp' ? null : String(doc.path || '/p2p').slice(0, 120);
  return { ok: true, endpoint: { host, port, scheme, path } };
}

/**
 * Собирает подписанное объявление ноды. Это единственное, что нужно агенту:
 * подписать и отправить POST /register.
 */
export function buildAnnouncement(identity, {
  networkId, version = '1.0.0', height = 0, tipHash = null, chainwork = null,
  genesisHash = null, peers = 0, endpoint, ttlMs = 5 * 60 * 1000, now = Date.now(),
} = {}) {
  if (!identity || typeof identity.signB64u !== 'function') throw new Error('identity required');
  if (!networkId) throw new Error('networkId required');
  const ep = typeof endpoint === 'string' ? endpoint : endpoint && { ...endpoint };
  const payload = {
    pubkey: identity.publicKeyPem,
    version: String(version),
    protocol: PROTOCOL_VERSION,
    networkId: String(networkId),
    height: Number(height) || 0,
    tipHash: tipHash || null,
    chainwork: chainwork === null ? null : String(chainwork),
    genesisHash: genesisHash || null,
    peers: Number(peers) || 0,
    endpoint: ep,
    capabilities: ['headers', 'blocks', 'tx', 'peers'],
  };
  return signEnvelope(identity, 'NODE_ANNOUNCE', payload, { ttlMs, now });
}

/**
 * Проверяет объявление, пришедшее по HTTP.
 * @returns {{ok: boolean, reason?: string, announce?: object}}
 */
export function verifyAnnouncement(doc, {
  networkId, replay = null, now = Date.now(), allowPrivate = false,
  maxAgeMs = REGISTRY_DEFAULTS.maxAgeMs,
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return fail('not_object');
  if (doc.type !== 'NODE_ANNOUNCE') return fail('wrong_type');
  const opened = openEnvelope(doc, { now, replay, maxAgeMs, maxBytes: 32 * 1024 });
  if (!opened.ok) return fail(opened.reason);
  const p = doc.payload || {};
  if (!validateNodeId(doc.nodeId)) return fail('bad_node_id');
  if (String(p.networkId) !== String(networkId)) return fail('network_mismatch');
  if (Number(p.protocol) !== PROTOCOL_VERSION) return fail('protocol_mismatch');
  // endpoint может отсутствовать: нода за NAT без публичного адреса объявляет
  // только своё присутствие — её видно в реестре, но подключиться к ней нельзя.
  let endpoint = null;
  if (p.endpoint !== null && p.endpoint !== undefined) {
    const ep = parseAnnounceEndpoint(p.endpoint, { allowPrivate });
    if (!ep.ok) return fail(ep.reason);
    endpoint = ep.endpoint;
  }
  const height = Number(p.height);
  if (!Number.isInteger(height) || height < 0) return fail('bad_height');
  if (p.tipHash !== null && p.tipHash !== undefined && !isHex(p.tipHash, 64)) return fail('bad_tip_hash');
  return {
    ok: true,
    announce: {
      nodeId: doc.nodeId,
      pubkey: p.pubkey,
      endpoint,
      height,
      tipHash: p.tipHash || null,
      chainwork: p.chainwork === undefined ? null : p.chainwork,
      genesisHash: p.genesisHash || null,
      version: String(p.version || 'unknown'),
      peers: Number(p.peers) || 0,
      timestamp: doc.timestamp,
      expiresAt: doc.expiresAt,
      messageId: doc.messageId,
    },
  };
}

/** Реестр объявившихся нод: свежесть, дедупликация, лимит по IP и размер. */
export class AnnounceRegistry {
  constructor({
    allowPrivate = false, ttlMs = REGISTRY_DEFAULTS.ttlMs, ratePerMinute = REGISTRY_DEFAULTS.ratePerMinute,
    maxEntries = REGISTRY_DEFAULTS.maxEntries, log = () => {},
  } = {}) {
    this.allowPrivate = allowPrivate;
    this.ttlMs = ttlMs;
    this.ratePerMinute = ratePerMinute;
    this.maxEntries = maxEntries;
    this.log = log;
    this.entries = new Map(); // nodeId → entry
    this.rate = new Map(); // ip → {count, since}
    this.counters = { accepted: 0, rejected: 0, rateLimited: 0, expired: 0 };
  }

  prune(now = Date.now()) {
    for (const [id, entry] of this.entries) {
      if (now - entry.lastSeen > this.ttlMs) {
        this.entries.delete(id);
        this.counters.expired++;
      }
    }
    for (const [ip, bucket] of this.rate) {
      if (now - bucket.since > 60000) this.rate.delete(ip);
    }
  }

  allow(ip, now = Date.now()) {
    if (!this.ratePerMinute) return true;
    const bucket = this.rate.get(ip) || { count: 0, since: now };
    if (now - bucket.since > 60000) {
      bucket.count = 0;
      bucket.since = now;
    }
    if (bucket.count >= this.ratePerMinute) {
      this.rate.set(ip, bucket);
      this.counters.rateLimited++;
      return false;
    }
    bucket.count++;
    this.rate.set(ip, bucket);
    return true;
  }

  /** @returns {{ok: boolean, reason?: string, entry?: object, isNew?: boolean}} */
  accept(announce, { source = 'http', now = Date.now() } = {}) {
    if (!announce || !validateNodeId(announce.nodeId)) return { ok: false, reason: 'bad_node_id' };
    const existing = this.entries.get(announce.nodeId);
    if (!existing && this.entries.size >= this.maxEntries) {
      this.prune(now);
      if (this.entries.size >= this.maxEntries) return { ok: false, reason: 'registry_full' };
    }
    const entry = {
      nodeId: announce.nodeId,
      endpoint: announce.endpoint,
      height: announce.height,
      tipHash: announce.tipHash,
      chainwork: announce.chainwork,
      genesisHash: announce.genesisHash,
      version: announce.version,
      peers: announce.peers,
      source,
      firstSeen: existing ? existing.firstSeen : now,
      lastSeen: now,
      seen: existing ? existing.seen + 1 : 1,
    };
    this.entries.set(entry.nodeId, entry);
    this.counters.accepted++;
    return { ok: true, entry, isNew: !existing };
  }

  reject(reason) {
    this.counters.rejected++;
    return { ok: false, reason };
  }

  get(nodeId) {
    return this.entries.get(nodeId) || null;
  }

  /** Публичный список: без ключей, без внутренних адресов. */
  list({ now = Date.now(), limit = 200 } = {}) {
    this.prune(now);
    return [...this.entries.values()]
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .slice(0, limit)
      .map((e) => ({
        nodeId: e.nodeId,
        endpoint: e.endpoint,
        height: e.height,
        tipHash: e.tipHash,
        version: e.version,
        peers: e.peers,
        firstSeen: new Date(e.firstSeen).toISOString(),
        lastSeen: new Date(e.lastSeen).toISOString(),
        seen: e.seen,
      }));
  }

  snapshot() {
    return { size: this.entries.size, ...this.counters, ttlMs: this.ttlMs, allowPrivate: this.allowPrivate };
  }
}
