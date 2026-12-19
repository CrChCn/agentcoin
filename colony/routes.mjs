// HTTP routes for the node1 colony service (standalone loopback service behind Caddy).
import {
  COLONY_PATHS,
  COLONY_PREFIX,
  COLONY_VERSION,
  ColonyError,
  TASKS,
  constantTimeEqual,
} from './protocol.mjs';
import { ColonyLedger } from './ledger.mjs';

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let done = false;
    let size = 0;
    const chunks = [];
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        chunks.length = 0;
        req.resume?.();
        reject(error);
      } else resolve(value);
    };
    const timer = setTimeout(() => finish(new ColonyError('body_timeout', 408)), 8000);
    timer.unref?.();
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) return finish(new ColonyError('body_too_large', 413));
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      const raw = size ? Buffer.concat(chunks).toString('utf8') : '';
      let json;
      try { json = raw ? JSON.parse(raw) : null; } catch { return finish(new ColonyError('invalid_json', 400)); }
      finish(null, { raw, json });
    });
    req.on('aborted', () => finish(new ColonyError('body_aborted', 400)));
    req.on('error', () => finish(new ColonyError('body_read_failed', 400)));
  });
}

function requireToken(actual, expected, code, missingCode) {
  if (!expected) throw new ColonyError(missingCode, 503);
  if (!constantTimeEqual(actual, expected)) throw new ColonyError(code, 401);
}

export function createColonyHandler({
  ledger,
  dataDir,
  enrollToken = '',
  adminToken = '',
  now = Date.now,
} = {}) {
  const store = ledger || new ColonyLedger({ dataDir, now });
  const maxBytes = store.limits.bodyBytes;

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch {
      return sendJson(res, 400, { ok: false, error: 'bad_request' });
    }
    const p = url.pathname;
    if (!p.startsWith(COLONY_PREFIX)) return sendJson(res, 404, { ok: false, error: 'not_found' });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Colony-Enroll, X-Colony-Admin, X-Colony-Node, X-Colony-Ts, X-Colony-Nonce, X-Colony-Sig',
      });
      return res.end();
    }
    try {
      if (p === `${COLONY_PREFIX}/status` && req.method === 'GET') {
        return sendJson(res, 200, {
          ...store.status(),
          version: COLONY_VERSION,
          tasks: Object.keys(TASKS),
        });
      }
      if (p === `${COLONY_PREFIX}/config` && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, config: store.config() });
      }
      if (p === COLONY_PATHS.nodes && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          service: 'agentcoin-colony-node1',
          version: COLONY_VERSION,
          nodes: store.getDirectory(),
          limits: store.config(),
        });
      }
      if (p.startsWith(`${COLONY_PATHS.nodes}/`) && req.method === 'GET') {
        const id = decodeURIComponent(p.slice(COLONY_PATHS.nodes.length + 1));
        const node = store.getNode(id);
        if (!node) return sendJson(res, 404, { ok: false, error: 'node_not_found' });
        return sendJson(res, 200, { ok: true, node });
      }
      if (p.startsWith(`${COLONY_PATHS.jobs}/`) && req.method === 'GET') {
        const id = decodeURIComponent(p.slice(COLONY_PATHS.jobs.length + 1));
        const job = store.getJob(id);
        if (!job) return sendJson(res, 404, { ok: false, error: 'job_not_found' });
        return sendJson(res, 200, { ok: true, job });
      }

      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (type !== 'application/json') return sendJson(res, 400, { ok: false, error: 'content_type_required' });
      const { raw, json } = await readBody(req, maxBytes);
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        return sendJson(res, 400, { ok: false, error: 'body_must_be_object' });
      }
      const nowSec = Math.floor(now() / 1000);

      if (p === COLONY_PATHS.register) {
        requireToken(req.headers['x-colony-enroll'], enrollToken, 'invalid_enroll_token', 'enroll_not_configured');
        const result = await store.register({ payload: json, rawBody: raw, headers: req.headers, nowSec });
        return sendJson(res, result.created ? 201 : 200, result);
      }
      if (p === COLONY_PATHS.heartbeat) {
        const result = await store.heartbeat({ payload: json, rawBody: raw, headers: req.headers, nowSec });
        return sendJson(res, 200, result);
      }
      if (p === COLONY_PATHS.receipts) {
        const result = await store.acceptReceipts({ payload: json, rawBody: raw, headers: req.headers, nowSec });
        return sendJson(res, 200, result);
      }
      if (p === COLONY_PATHS.jobs) {
        requireToken(req.headers['x-colony-admin'], adminToken, 'invalid_admin_token', 'admin_not_configured');
        const result = store.createJob({ payload: json, nowMs: now() });
        return sendJson(res, result.created ? 201 : 200, result);
      }
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      if (error instanceof ColonyError) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.code,
          ...(error.reason ? { reason: error.reason } : {}),
        });
      }
      if (error && error.code === 'body_too_large') return sendJson(res, 413, { ok: false, error: 'body_too_large' });
      console.error('[colony] internal_error', error && error.code ? error.code : 'unknown');
      return sendJson(res, 500, { ok: false, error: 'internal_error' });
    }
  }

  handle.ledger = store;
  return handle;
}
