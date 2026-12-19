// Worker HTTP application: bootstrap, paid child spawn, AI work endpoint and public directory.
import { createX402, loadX402Config } from '../../../x402.mjs';
import {
  COLONY_VERSION,
  COLONY_PATHS,
  ColonyError,
  TASKS,
  constantTimeEqual,
  defaultServices,
  isPlainObject,
  randomHex,
  sha256Hex,
  validateName,
  validateNodeId,
  validateWorkRequest,
} from '../../../colony/protocol.mjs';
import { loadColonyConfig, nodeConfigSnapshot } from './config.mjs';
import { createNode1Client } from './node1-client.mjs';

function jsonResponse(status, body, extraHeaders = {}) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'access-control-allow-origin': '*',
  });
  for (const [key, value] of Object.entries(extraHeaders || {})) {
    if (value !== undefined && value !== null) headers.set(key, String(value));
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function headersToObject(headers) {
  const out = {};
  headers.forEach((value, key) => { out[key.toLowerCase()] = value; });
  return out;
}

async function readJson(request, maxBytes) {
  const type = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new ColonyError('content_type_required', 400);
  const length = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(length) && length > maxBytes) throw new ColonyError('body_too_large', 413);
  let text;
  try { text = await request.text(); } catch { throw new ColonyError('body_read_failed', 400); }
  if (new TextEncoder().encode(text).length > maxBytes) throw new ColonyError('body_too_large', 413);
  if (!text.trim()) return {};
  let json;
  try { json = JSON.parse(text); } catch { throw new ColonyError('invalid_json', 400); }
  if (!isPlainObject(json)) throw new ColonyError('body_must_be_object', 400);
  return json;
}

export function createColonyApp({
  env = {},
  store,
  nodes,
  fetchFn = fetch,
  node1Fetch = fetchFn,
  now = Date.now,
  ai = null,
} = {}) {
  if (!store) throw new ColonyError('store_required', 500);
  if (!nodes || typeof nodes.idFromName !== 'function' || typeof nodes.get !== 'function') {
    throw new ColonyError('nodes_binding_required', 500);
  }
  const cfg = loadColonyConfig(env);
  const x402 = createX402({
    config: loadX402Config({ ...env, ...cfg.x402Env }),
    fetchFn,
    now,
  });
  const node1 = createNode1Client({ base: cfg.node1Base, fetchFn: node1Fetch, now });
  void ai;

  function stubFor(id) {
    return nodes.get(nodes.idFromName(id));
  }

  function baseUrl(request) {
    return cfg.publicBase || new URL(request.url).origin;
  }

  function requireAdmin(request) {
    if (!cfg.adminToken) throw new ColonyError('admin_not_configured', 503);
    if (!constantTimeEqual(request.headers.get('x-colony-admin') || '', cfg.adminToken)) {
      throw new ColonyError('invalid_admin_token', 401);
    }
  }

  async function registerOnNode1({ stub, nodeId, parentId, name, publicKey, apiBase, services, spawn }) {
    if (!cfg.enrollToken) throw new ColonyError('enroll_not_configured', 503);
    return node1.postSigned({
      path: COLONY_PATHS.register,
      payload: {
        v: COLONY_VERSION,
        type: 'register',
        nodeId,
        parentId,
        name,
        publicKey,
        apiBase,
        services,
        spawn,
      },
      nodeId,
      sign: (request) => stub.signRequest(request),
      enrollToken: cfg.enrollToken,
    });
  }

  async function checkCapacity(parent) {
    if (parent.depth + 1 > cfg.limits.maxDepth) return { ok: false, reason: 'max_depth' };
    if (await store.countNodes() >= cfg.limits.maxNodes) return { ok: false, reason: 'max_nodes' };
    if (await store.countChildren(parent.id) >= cfg.limits.maxChildrenPerNode) return { ok: false, reason: 'max_children' };
    return { ok: true };
  }

  async function handleBootstrap(request, origin) {
    requireAdmin(request);
    const body = await readJson(request, cfg.bodyBytes);
    if (Object.keys(body).some((key) => key !== 'name')) throw new ColonyError('invalid_bootstrap_body', 400);
    const name = validateName(body.name || 'root');
    if (await store.getNode('root') || await store.countNodes() > 0) throw new ColonyError('root_exists', 409);
    const nodeId = 'root';
    const apiBase = `${origin}/v1/nodes/${nodeId}`;
    const apiKey = `agtcf_${randomHex(8)}_${randomHex(24)}`;
    const apiKeyHash = await sha256Hex(apiKey);
    const services = defaultServices();
    const stub = stubFor(nodeId);
    const init = await stub.init({
      nodeId, parentId: null, name, depth: 0, apiKeyHash, services,
      createdAt: now(), config: nodeConfigSnapshot(cfg.limits),
    });
    if (!init || init.ok !== true || init.exists) throw new ColonyError('node_pending', 409);
    await registerOnNode1({
      stub, nodeId, parentId: null, name, publicKey: init.publicKey, apiBase, services, spawn: null,
    });
    const createdAt = now();
    const node = {
      id: nodeId, parentId: null, depth: 0, name, publicKey: init.publicKey, apiBase,
      status: 'online', createdAt, lastSeenAt: createdAt, services,
    };
    await store.insertNode(node);
    return jsonResponse(201, { ok: true, node, apiKey });
  }

  async function handleSpawn(request, origin) {
    if (!cfg.spawnEnabled) return jsonResponse(503, { ok: false, error: 'spawn_disabled' });
    const body = await readJson(request, cfg.bodyBytes);
    if (Object.keys(body).some((key) => !['parentId', 'name'].includes(key)) || !Object.prototype.hasOwnProperty.call(body, 'parentId')) {
      throw new ColonyError('invalid_spawn_body', 400);
    }
    const parentId = validateNodeId(body.parentId);
    const name = validateName(body.name ?? `node-${randomHex(3)}`);
    const parent = await store.getNode(parentId);
    if (!parent) throw new ColonyError('parent_not_found', 404);
    const capacity = await checkCapacity(parent);
    if (!capacity.ok) return jsonResponse(409, { ok: false, error: 'colony_limit', reason: capacity.reason });

    let captured = null;
    const reqHeaders = headersToObject(request.headers);
    await x402.charge({
      req: { headers: reqHeaders },
      res: {},
      tool: 'colony_spawn',
      amountAtomic: cfg.limits.spawnPriceAtomic,
      resource: { url: `${origin}/v1/spawns`, mimeType: 'application/json' },
      prepare: async ({ paymentPayload }) => {
        const fresh = await store.getNode(parentId);
        if (!fresh) throw new ColonyError('parent_not_found', 404);
        const cap = await checkCapacity(fresh);
        if (!cap.ok) throw new ColonyError('colony_limit', 409, { reason: cap.reason });
        const reservationId = `rsv_${randomHex(8)}`;
        const reservation = await store.reserveSpawn({
          parentId,
          parentDepth: fresh.depth,
          reservationId,
          nowMs: now(),
          ttlMs: cfg.limits.spawnLockTtlMs,
          maxNodes: cfg.limits.maxNodes,
          maxChildren: cfg.limits.maxChildrenPerNode,
          maxDepth: cfg.limits.maxDepth,
        });
        if (!reservation.ok) throw new ColonyError('colony_limit', 409, { reason: reservation.reason });
        return {
          reservationId,
          parentId,
          payer: paymentPayload?.payload?.authorization?.from || null,
        };
      },
      abort: async (prepared) => {
        if (prepared?.reservationId) await store.releaseSpawn(prepared.reservationId).catch(() => {});
      },
      commit: async (prepared, payment) => {
        try {
          const childId = `cf-${randomHex(6)}`;
          const apiKey = `agtcf_${randomHex(8)}_${randomHex(24)}`;
          const apiKeyHash = await sha256Hex(apiKey);
          const services = defaultServices();
          const stub = stubFor(childId);
          const apiBase = `${origin}/v1/nodes/${childId}`;
          const init = await stub.init({
            nodeId: childId,
            parentId,
            name,
            depth: parent.depth + 1,
            apiKeyHash,
            services,
            createdAt: now(),
            config: nodeConfigSnapshot(cfg.limits),
          });
          if (!init || init.ok !== true || init.exists) throw new ColonyError('node_init_failed', 500);
          await store.recordPayment({
            paymentRef: payment.transaction,
            network: payment.network,
            amountMicro: String(payment.amount),
            payer: payment.payer || null,
            nodeId: childId,
            status: 'pending',
            createdAt: now(),
          });
          const spawn = {
            paymentRef: payment.transaction,
            network: payment.network,
            amountMicroUsdc: String(payment.amount),
          };
          if (payment.payer) spawn.payer = payment.payer;
          if (payment.asset) spawn.asset = payment.asset;
          if (payment.payTo) spawn.payTo = payment.payTo;
          await registerOnNode1({
            stub, nodeId: childId, parentId, name, publicKey: init.publicKey, apiBase, services, spawn,
          });
          const createdAt = now();
          const node = {
            id: childId, parentId, depth: parent.depth + 1, name, publicKey: init.publicKey,
            apiBase, status: 'online', createdAt, lastSeenAt: createdAt, services,
          };
          await store.activateSpawn({ node, reservationId: prepared.reservationId, paymentRef: payment.transaction });
          return { node, apiKey };
        } catch (error) {
          await store.releaseSpawn(prepared.reservationId).catch(() => {});
          throw error instanceof ColonyError ? error : new ColonyError('spawn_failed', 500);
        }
      },
      sendJson: (_res, status, responseBody, extraHeaders = {}) => {
        captured = { status, body: responseBody, headers: extraHeaders };
        return captured;
      },
    });
    if (!captured) return jsonResponse(500, { ok: false, error: 'spawn_failed' });
    return jsonResponse(captured.status, captured.body, captured.headers);
  }

  async function handleWork(request, nodeId) {
    const node = await store.getNode(nodeId);
    if (!node) throw new ColonyError('node_not_found', 404);
    const apiKey = request.headers.get('x-api-key') || '';
    if (!apiKey || apiKey.length > 300) return jsonResponse(401, { ok: false, error: 'invalid_api_key' });
    const body = await readJson(request, cfg.bodyBytes);
    let parsed;
    try {
      parsed = validateWorkRequest(body, cfg.limits);
    } catch (error) {
      if (error instanceof ColonyError) return jsonResponse(error.status || 400, { ok: false, error: error.code });
      throw error;
    }
    const stub = stubFor(nodeId);
    const apiKeyHash = await sha256Hex(apiKey);
    let result;
    try {
      result = await stub.work({
        apiKeyHash,
        body: {
          task: parsed.task,
          ...(parsed.input.text ? { input: parsed.input } : {}),
          ...(parsed.jobId ? { jobId: parsed.jobId } : {}),
        },
        nowMs: now(),
      });
    } catch {
      return jsonResponse(502, { ok: false, error: 'work_upstream_failed' });
    }
    if (!result || result.ok !== true) {
      const headers = result?.retryAfterSec ? { 'retry-after': String(result.retryAfterSec) } : {};
      return jsonResponse(result?.status || 400, { ok: false, error: result?.code || 'work_failed' }, headers);
    }
    return jsonResponse(200, {
      ok: true,
      nodeId,
      task: result.task,
      result: result.result,
      usage: result.usage,
      receiptId: result.receiptId,
    });
  }

  async function handleFlush(request) {
    requireAdmin(request);
    const body = await readJson(request, cfg.bodyBytes);
    if (Object.keys(body).some((key) => key !== 'nodeId')) throw new ColonyError('invalid_flush_body', 400);
    const nodeId = validateNodeId(body.nodeId);
    const node = await store.getNode(nodeId);
    if (!node) throw new ColonyError('node_not_found', 404);
    const stub = stubFor(nodeId);
    let result;
    try { result = await stub.flushReceipts(); } catch { result = { ok: false, error: 'flush_failed' }; }
    if (!result || result.ok !== true) {
      return jsonResponse(502, { ok: false, error: result?.error || 'flush_failed', stage: result?.stage || null });
    }
    return jsonResponse(200, { ok: true, nodeId, ...result });
  }

  async function fetchHandler(request) {
    const url = new URL(request.url);
    const p = url.pathname;
    const method = request.method.toUpperCase();
    try {
      if (method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET,POST,OPTIONS',
            'access-control-allow-headers': 'Content-Type, X-API-Key, X-Colony-Admin, PAYMENT-SIGNATURE',
          },
        });
      }
      if (method === 'GET' && p === '/v1/health') {
        return jsonResponse(200, {
          ok: true,
          service: 'agentcoin-colony',
          version: COLONY_VERSION,
          network: cfg.limits.network,
          spawnEnabled: cfg.spawnEnabled,
          enrollConfigured: Boolean(cfg.enrollToken),
          adminConfigured: Boolean(cfg.adminToken),
          limits: {
            maxNodes: cfg.limits.maxNodes,
            maxChildrenPerNode: cfg.limits.maxChildrenPerNode,
            maxDepth: cfg.limits.maxDepth,
            spawnPriceAtomic: cfg.limits.spawnPriceAtomic,
            workPerMinute: cfg.limits.workPerMinute,
            workPerDay: cfg.limits.workPerDay,
            aiDailyCalls: cfg.limits.aiDailyCalls,
          },
          x402: {
            enabled: x402.config.enabled,
            network: x402.config.network,
            asset: x402.config.asset,
            payTo: x402.config.payTo || null,
          },
          ai: {
            model: cfg.aiModel,
            premiumModel: cfg.aiPremiumModel,
            imageModel: cfg.aiImageModel,
            fallbackModels: cfg.aiFallbackModels,
            gateway: cfg.aiGateway || null,
            tasks: Object.keys(TASKS),
          },
          node1: cfg.node1Base,
        });
      }
      const origin = baseUrl(request);
      if (method === 'POST' && p === '/v1/admin/bootstrap') return await handleBootstrap(request, origin);
      if (method === 'POST' && p === '/v1/admin/flush') return await handleFlush(request);
      if (method === 'POST' && p === '/v1/spawns') return await handleSpawn(request, origin);
      if (method === 'GET' && p === '/v1/colony') {
        const nodesList = await store.listNodes();
        return jsonResponse(200, {
          ok: true,
          service: 'agentcoin-colony',
          version: COLONY_VERSION,
          publicBase: origin,
          nodes: nodesList.map((node) => ({
            id: node.id, parentId: node.parentId, depth: node.depth, name: node.name,
            publicKey: node.publicKey, apiBase: node.apiBase, services: node.services,
            status: node.status, createdAt: node.createdAt, lastSeenAt: node.lastSeenAt,
          })),
          limits: {
            maxNodes: cfg.limits.maxNodes,
            maxChildrenPerNode: cfg.limits.maxChildrenPerNode,
            maxDepth: cfg.limits.maxDepth,
            spawnPriceAtomic: cfg.limits.spawnPriceAtomic,
            network: cfg.limits.network,
          },
          x402: {
            enabled: x402.config.enabled,
            network: x402.config.network,
            asset: x402.config.asset,
            payTo: x402.config.payTo || null,
          },
          ai: {
            model: cfg.aiModel,
            premiumModel: cfg.aiPremiumModel,
            imageModel: cfg.aiImageModel,
            fallbackModels: cfg.aiFallbackModels,
            gateway: cfg.aiGateway || null,
            tasks: Object.keys(TASKS),
          },
        });
      }
      const workMatch = p.match(/^\/v1\/nodes\/([a-z0-9][a-z0-9-]{2,39})\/work$/);
      if (method === 'POST' && workMatch) return await handleWork(request, workMatch[1]);
      const nodeMatch = p.match(/^\/v1\/nodes\/([a-z0-9][a-z0-9-]{2,39})$/);
      if (method === 'GET' && nodeMatch) {
        const node = await store.getNode(nodeMatch[1]);
        if (!node) throw new ColonyError('node_not_found', 404);
        return jsonResponse(200, { ok: true, node });
      }
      return jsonResponse(404, { ok: false, error: 'not_found' });
    } catch (error) {
      if (error instanceof ColonyError) {
        return jsonResponse(error.status || 400, {
          ok: false,
          error: error.code,
          ...(error.reason ? { reason: error.reason } : {}),
        });
      }
      console.error('[colony-worker]', error && error.code ? error.code : 'internal_error');
      return jsonResponse(500, { ok: false, error: 'internal_error' });
    }
  }

  return { fetch: fetchHandler, cfg, x402, store };
}
