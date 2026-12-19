// HTTP API and loopback server for the AGT-payable VPN service.
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { VpnService, VpnError, planList, VPN_PLANS } from './service.mjs';
import { ExecWireGuardBackend } from './wireguard.mjs';
import { createNodePaymentVerifier } from './payment.mjs';

function json(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(text);
}

function clientIp(req) {
  const remote = String(req.socket?.remoteAddress || '');
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (loopback) {
    const forwarded = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const candidate = forwarded[forwarded.length - 1];
    if (candidate && /^[0-9a-fA-F:.]+$/.test(candidate)) return candidate.slice(0, 64);
  }
  return remote || 'unknown';
}

async function readJson(req, maxBytes = 8192) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new VpnError('content_type_required', 400);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new VpnError('body_too_large', 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new VpnError('invalid_json', 400); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new VpnError('body_must_be_object', 400);
  return value;
}

export function createVpnHandler({ service }) {
  if (!service) throw new Error('service_required');
  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      const method = req.method.toUpperCase();
      if (method === 'GET' && (p === '/api/vpn/v1/status' || p === '/api/vpn/v1/plans')) {
        if (p.endsWith('/plans')) return json(res, 200, { ok: true, plans: planList() });
        return json(res, 200, service.status());
      }
      if (method === 'POST' && p === '/api/vpn/v1/orders') {
        const body = await readJson(req);
        if (Object.keys(body).some((key) => !['planId', 'devices', 'buyerAddress'].includes(key))) {
          throw new VpnError('invalid_order_body', 400);
        }
        const order = await service.createOrder({ ...body, clientIp: clientIp(req) });
        return json(res, 201, { ok: true, ...order, network: 'AGENTCOIN' });
      }
      const confirmMatch = p.match(/^\/api\/vpn\/v1\/orders\/([a-z0-9_]+)\/confirm$/);
      if (method === 'POST' && confirmMatch) {
        const body = await readJson(req);
        if (Object.keys(body).some((key) => key !== 'txid')) throw new VpnError('invalid_confirm_body', 400);
        const token = req.headers['x-vpn-order-token'];
        const order = await service.confirmOrder({ orderId: confirmMatch[1], token, txid: body.txid, clientIp: clientIp(req) });
        return json(res, 200, { ok: true, ...order });
      }
      const orderMatch = p.match(/^\/api\/vpn\/v1\/orders\/([a-z0-9_]+)$/);
      if (method === 'GET' && orderMatch) {
        const token = req.headers['x-vpn-order-token'];
        const order = await service.getOrder({ orderId: orderMatch[1], token });
        return json(res, 200, { ok: true, ...order });
      }
      if (method === 'GET' && p === '/api/vpn/v1/admin/orders') {
        const result = await service.adminOrders({ adminToken: req.headers['x-vpn-admin'] || '' });
        return json(res, 200, result);
      }
      if (method === 'POST' && p === '/api/vpn/v1/admin/revoke') {
        const body = await readJson(req);
        if (Object.keys(body).some((key) => key !== 'peerId')) throw new VpnError('invalid_revoke_body', 400);
        const result = await service.revokePeer({ peerId: body.peerId, adminToken: req.headers['x-vpn-admin'] || '' });
        return json(res, 200, result);
      }
      if (method === 'POST' && p === '/api/vpn/v1/admin/cleanup') {
        const adminToken = req.headers['x-vpn-admin'] || '';
        service._requireAdmin(adminToken);
        const result = await service.cleanupExpired();
        return json(res, 200, { ok: true, ...result });
      }
      return json(res, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      if (error instanceof VpnError) {
        const headers = error.retryAfterSec ? { 'retry-after': String(error.retryAfterSec) } : {};
        return json(res, error.status || 400, {
          ok: false,
          error: error.code,
          ...(error.reason ? { reason: error.reason } : {}),
          ...(error.retryAfterSec ? { retryAfterSec: error.retryAfterSec } : {}),
        }, headers);
      }
      return json(res, 500, { ok: false, error: 'internal_error' });
    }
  };
}

export function createVpnServer({ dataDir, env = process.env, now = Date.now, backend, paymentVerifier, service } = {}) {
  const resolved = service || new VpnService({
    dataDir,
    env,
    now,
    backend: backend || new ExecWireGuardBackend({ interfaceName: env.VPN_WG_INTERFACE || 'wg0' }),
    paymentVerifier: paymentVerifier || createNodePaymentVerifier({
      nodeUrl: env.VPN_NODE_URL || 'http://127.0.0.1:9335',
      expectedChainId: env.VPN_CHAIN_ID || 'AGENTCOIN',
      lookbackBlocks: Number(env.VPN_LOOKBACK_BLOCKS || 200),
    }),
  });
  const server = http.createServer(createVpnHandler({ service: resolved }));
  server.vpn = resolved;
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const root = path.join(__dirname, '..');
  const dataDir = process.env.VPN_DATA_DIR || path.join(root, 'data');
  const port = Number(process.env.VPN_PORT || 9562);
  const bind = process.env.VPN_BIND || '127.0.0.1';
  let server;
  try {
    server = createVpnServer({ dataDir, env: process.env });
  } catch (error) {
    console.error(`[agentcoin-vpn] start failed: ${error.message}`);
    process.exit(1);
  }
  server.listen(port, bind, async () => {
    const st = server.vpn.status();
    try { await server.vpn.restoreActivePeers(); } catch {}
    console.log(`[agentcoin-vpn] listening on ${bind}:${port} endpoint=${st.endpoint} plans=${st.plans.length} activePeers=${st.activePeers}`);
  });
}

export { VPN_PLANS };
