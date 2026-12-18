// Simple in-memory per-IP rate limit for public gateway JSON-RPC endpoints.
// Caddy is the only public proxy; the node itself listens on loopback.
export function requestIp(req) {
  const headers = (req && req.headers) || {};
  const xff = String(headers['x-forwarded-for'] || '').split(',')[0].trim();
  const xri = String(headers['x-real-ip'] || '').trim();
  const remote = (req && req.socket && req.socket.remoteAddress) || '';
  return xff || xri || remote || 'unknown';
}

export function createIpRateLimit({ limit = 120, windowMs = 60_000, maxEntries = 5000, now = Date.now } = {}) {
  const hits = new Map();
  let lastPrune = 0;

  function prune(t) {
    for (const [key, rec] of hits) {
      if (t - rec.start >= windowMs) hits.delete(key);
    }
    lastPrune = t;
  }

  function check(ip) {
    const t = now();
    const key = String(ip || 'unknown');
    if (hits.size > maxEntries || t - lastPrune >= windowMs) prune(t);
    let rec = hits.get(key);
    if (!rec || t - rec.start >= windowMs) {
      rec = { start: t, count: 0 };
      hits.set(key, rec);
    }
    rec.count++;
    if (rec.count > limit) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((rec.start + windowMs - t) / 1000)) };
    }
    return { ok: true };
  }

  return { check, reset() { hits.clear(); lastPrune = 0; } };
}
