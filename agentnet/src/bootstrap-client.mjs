/* agentnet/bootstrap-client.mjs — вход в сеть без квеста.
 *
 * Новой ноде достаточно ОДНОЙ ссылки на узел сети (по умолчанию вшита в
 * лаунчер). Дальше клиент сам:
 *   1) читает GET <url>/registry — список объявившихся нод;
 *   2) для TCP-адресов просто подключается;
 *   3) для wss-адресов поднимает локальный WS-мост и подключается через него
 *      (это путь для нод за NAT, где входящий порт открыть нельзя);
 *   4) публикует своё объявление POST <url>/register — сеть узнаёт о ноде
 *      автоматически, даже если у неё нет публичного адреса (presence-only).
 *
 * Ни ручных сидов, ни правки peers.txt, ни админ-токена.
 */
'use strict';

export const BOOTSTRAP_DEFAULTS = Object.freeze({
  urls: [],
  intervalMs: 60000,
  announce: true,
  maxUrls: 8,
  timeoutMs: 8000,
});

function trimBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** GET <base>/registry (или уже готовый /registry). */
export async function fetchRegistry(url, { timeoutMs = BOOTSTRAP_DEFAULTS.timeoutMs, fetchImpl = fetch } = {}) {
  const base = trimBase(url);
  if (!base) return { ok: false, error: 'empty_url', nodes: [] };
  const target = /\/(registry|seeds)$/.test(base) ? base : `${base}/registry`;
  try {
    const res = await fetchImpl(target, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status, error: `http_${res.status}`, nodes: [] };
    const doc = await res.json();
    const nodes = Array.isArray(doc?.nodes) ? doc.nodes : [];
    return { ok: true, status: res.status, nodes, self: doc?.self || null, counters: doc?.counters || null };
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? 'timeout' : e.message, nodes: [] };
  }
}

/** POST <base>/register с подписанным объявлением. */
export async function announceTo(url, announcement, { timeoutMs = BOOTSTRAP_DEFAULTS.timeoutMs, fetchImpl = fetch } = {}) {
  const base = trimBase(url);
  const target = /\/register$/.test(base) ? base : `${base}/register`;
  try {
    const res = await fetchImpl(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(announcement),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let doc = null;
    try { doc = await res.json(); } catch { /* тело не обязательно */ }
    return { ok: res.ok, status: res.status, doc };
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? 'timeout' : e.message };
  }
}

/**
 * Превращает запись реестра в адрес, к которому можно подключиться.
 * @returns {{kind: 'tcp'|'ws', host?: string, port?: number, url?: string}|null}
 */
export function endpointOfNode(node) {
  const ep = node && node.endpoint;
  if (!ep || !ep.host) return null;
  if (ep.scheme === 'ws' || ep.scheme === 'wss') {
    const port = ep.port ? `:${ep.port}` : '';
    return { kind: 'ws', url: `${ep.scheme}://${ep.host}${port}${ep.path || '/p2p'}` };
  }
  if (!Number.isInteger(Number(ep.port))) return null;
  return { kind: 'tcp', host: String(ep.host), port: Number(ep.port) };
}

/**
 * Фоновый цикл: читает реестры, отдаёт найденные адреса наверх и публикует
 * собственное объявление. Ошибки сети не фатальны — повтор на следующем тике.
 */
export class BootstrapLoop {
  constructor({
    urls = [], intervalMs = BOOTSTRAP_DEFAULTS.intervalMs, announce = true,
    buildAnnouncement = null, onPeer = null, log = () => {}, fetchImpl = fetch,
  } = {}) {
    this.urls = [...new Set(urls.map(trimBase).filter(Boolean))].slice(0, BOOTSTRAP_DEFAULTS.maxUrls);
    this.intervalMs = Math.max(5000, intervalMs);
    this.announce = announce;
    this.buildAnnouncement = buildAnnouncement;
    this.onPeer = onPeer || (() => {});
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.timer = null;
    this.stopped = false;
    this.state = { ticks: 0, discovered: 0, dialed: 0, announced: 0, lastAt: null, lastError: null };
  }

  start() {
    if (this.timer || this.urls.length === 0) return this;
    this.stopped = false;
    const kick = setTimeout(() => this.tick().catch(() => {}), 1500);
    if (kick.unref) kick.unref();
    this.timer = setInterval(() => this.tick().catch(() => {}), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.log(`[bootstrap] вход в сеть через ${this.urls.join(', ')} (каждые ${Math.round(this.intervalMs / 1000)} с)`);
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async tick() {
    if (this.stopped) return this.state;
    this.state.ticks++;
    this.state.lastAt = new Date().toISOString();
    for (const url of this.urls) {
      const res = await fetchRegistry(url, { timeoutMs: BOOTSTRAP_DEFAULTS.timeoutMs, fetchImpl: this.fetchImpl });
      if (!res.ok) {
        this.state.lastError = `${url}: ${res.error || res.status}`;
        continue;
      }
      this.state.lastError = null;
      // Сам узел-вход идёт первым: это и есть «подключиться к сети по ссылке».
      const entries = res.self ? [res.self, ...res.nodes] : res.nodes;
      for (const node of entries) {
        const addr = endpointOfNode(node);
        if (!addr) continue;
        this.state.discovered++;
        try {
          const dialed = await this.onPeer(addr, node);
          if (dialed) this.state.dialed++;
        } catch (e) {
          this.log(`[bootstrap] ${node.nodeId}: ${e.message}`);
        }
      }
    }
    await this.announceNow({ force: true });
    return this.state;
  }

  /** Публикация объявления сейчас (например, когда выросла высота). */
  async announceNow({ force = false, minGapMs = 10000 } = {}) {
    if (!this.announce || !this.buildAnnouncement) return { ok: false, reason: 'disabled' };
    const now = Date.now();
    if (!force && now - (this.lastAnnounceAt || 0) < minGapMs) return { ok: false, reason: 'throttled' };
    this.lastAnnounceAt = now;
    const doc = this.buildAnnouncement();
    if (!doc) return { ok: false, reason: 'no_doc' };
    for (const url of this.urls) {
      const r = await announceTo(url, doc, { timeoutMs: BOOTSTRAP_DEFAULTS.timeoutMs, fetchImpl: this.fetchImpl });
      if (r.ok) {
        this.state.announced++;
        return { ok: true, status: r.status, doc: r.doc };
      }
      this.state.lastError = `${url}: announce ${r.error || r.status}`;
    }
    return { ok: false, reason: 'all_failed' };
  }

  snapshot() {
    return { ...this.state, urls: this.urls, intervalMs: this.intervalMs, announce: this.announce };
  }
}
