// Local test doubles for Worker bindings, x402 facilitator and node1 service.
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { createColonyApp } from '../src/app.mjs';
import { createMemoryStore } from '../src/memory-store.mjs';
import {
  createNodeState,
  signNodeRequest,
  workNode,
  flushNode,
  nodePublic,
} from '../src/node-core.mjs';
import { publicJwk, randomNonce, signRequest } from '../../../colony/protocol.mjs';
import { createColonyServer } from '../../../colony/node1-service.mjs';
import { BASE_SEPOLIA, USDC_BY_NETWORK } from '../../../colony/protocol.mjs';

export const TEST_PAY_TO = `0x${'12'.repeat(20)}`;
export const TEST_ENROLL_TOKEN = 'test-enroll-token';
export const TEST_ADMIN_TOKEN = 'test-admin-token';

class MemoryNode {
  constructor(env, id) {
    this.env = env;
    this.id = id;
    this.state = null;
  }

  async init(payload) {
    if (this.state) return { ok: true, exists: true, publicKey: publicJwk(this.state.publicKeyJwk) };
    this.state = await createNodeState(payload);
    return { ok: true, exists: false, publicKey: this.state.publicKeyJwk };
  }

  async signRequest(request) {
    if (!this.state) throw new Error('node_not_initialized');
    return signNodeRequest(this.state, request);
  }

  async work(request) {
    if (!this.state) return { ok: false, status: 404, code: 'node_not_found' };
    const fast = this.env.COLONY_AI_MODEL || 'test-model';
    return workNode({
      state: this.state,
      apiKeyHash: request.apiKeyHash,
      body: request.body,
      ai: this.env.AI || null,
      model: fast,
      models: {
        fast,
        premium: this.env.COLONY_AI_PREMIUM_MODEL || fast,
        image: this.env.COLONY_AI_IMAGE_MODEL || 'test-image-model',
        fallback: String(this.env.COLONY_AI_FALLBACK_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean),
      },
      gateway: this.env.COLONY_AI_GATEWAY || '',
      cacheTtl: Number(this.env.COLONY_AI_CACHE_TTL || 0) || 0,
      nowMs: request.nowMs || Date.now(),
    });
  }

  async flushReceipts() {
    if (!this.state) return { ok: false, error: 'node_not_found' };
    return flushNode({
      state: this.state,
      node1Base: this.env.NODE1_BASE,
      fetchFn: fetch,
      nowMs: Date.now(),
    });
  }

  async getPublic(apiBase) {
    return this.state ? nodePublic(this.state, apiBase) : null;
  }
}

export function createMemoryNodes(env) {
  const map = new Map();
  return {
    idFromName: (name) => name,
    get: (id) => {
      if (!map.has(id)) map.set(id, new MemoryNode(env, id));
      return map.get(id);
    },
    inspect: (id) => map.get(id)?.state || null,
    ids: () => [...map.keys()],
  };
}

export function createFakeAi({ failOn = '', failModel = '', reply = 'Краткий ответ ИИ-ноды.', image = 'ZmFrZS1pbWFnZQ==' } = {}) {
  let calls = 0;
  const history = [];
  return {
    binding: {
      async run(model, options, gatewayOptions) {
        calls += 1;
        history.push({ model, options, gatewayOptions });
        const failModels = String(failModel || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (failModels.includes(model)) throw new Error('ai_model_down');
        const user = (options?.messages || []).find((m) => m.role === 'user')?.content || '';
        if (failOn && user.includes(failOn)) throw new Error('ai_down');
        if (!options?.messages && typeof options?.prompt === 'string') return { image };
        return { response: reply };
      },
    },
    calls: () => calls,
    history: () => history,
  };
}

async function listen(server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

export async function startMockFacilitator() {
  let verifyCount = 0;
  let settleCount = 0;
  let seq = 0;
  let failSettle = false;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    const send = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.url === '/verify') {
      verifyCount += 1;
      const ok = Boolean(body?.paymentPayload && body?.paymentRequirements);
      return send(200, ok
        ? { isValid: true, payer: body.paymentPayload.payload.authorization.from }
        : { isValid: false, invalidReason: 'bad_payload' });
    }
    if (req.url === '/settle') {
      settleCount += 1;
      if (failSettle || !body?.paymentPayload || !body?.paymentRequirements) {
        return send(200, { success: false, errorReason: failSettle ? 'test_failure' : 'bad_payload', transaction: '', network: BASE_SEPOLIA });
      }
      seq += 1;
      const transaction = `0x${seq.toString(16).padStart(64, '0')}`;
      return send(200, {
        success: true,
        payer: body.paymentPayload.payload.authorization.from,
        transaction,
        network: body.paymentPayload.accepted?.network || BASE_SEPOLIA,
      });
    }
    return send(404, { error: 'not_found' });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    counts: () => ({ verify: verifyCount, settle: settleCount }),
    setFailSettle: (value) => { failSettle = Boolean(value); },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export async function startNode1({ dataDir, enrollToken = TEST_ENROLL_TOKEN, adminToken = TEST_ADMIN_TOKEN, payTo = TEST_PAY_TO, limits = {} } = {}) {
  const env = {
    COLONY_ENROLL_TOKEN: enrollToken,
    COLONY_ADMIN_TOKEN: adminToken,
    COLONY_NETWORK: BASE_SEPOLIA,
    COLONY_PAY_TO: payTo,
    COLONY_AGT_REWARD_BUDGET: '1000',
  };
  const server = createColonyServer({ dataDir, env, limits });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    ledger: server.ledger,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function createWorkerEnv({ node1Url, facilitatorUrl, payTo = TEST_PAY_TO, ai, extraEnv = {} }) {
  const token = USDC_BY_NETWORK[BASE_SEPOLIA];
  return {
    AGT_X402_ENABLED: '1',
    AGT_X402_PAYTO: payTo,
    AGT_X402_NETWORK: BASE_SEPOLIA,
    AGT_X402_ASSET: token.asset,
    AGT_X402_ASSET_NAME: token.name,
    AGT_X402_ASSET_VERSION: token.version,
    AGT_X402_FACILITATOR_URL: facilitatorUrl,
    COLONY_ENROLL_TOKEN: TEST_ENROLL_TOKEN,
    COLONY_ADMIN_TOKEN: TEST_ADMIN_TOKEN,
    NODE1_BASE: node1Url,
    COLONY_PUBLIC_BASE: 'https://colony.test',
    COLONY_NETWORK: BASE_SEPOLIA,
    COLONY_AI_MODEL: 'test-model',
    AI: ai,
    ...extraEnv,
  };
}

export function createWorker({ node1Url, facilitatorUrl, payTo = TEST_PAY_TO, ai, extraEnv = {} }) {
  const env = createWorkerEnv({ node1Url, facilitatorUrl, payTo, ai, extraEnv });
  const store = createMemoryStore();
  const nodes = createMemoryNodes(env);
  const app = createColonyApp({ env, store, nodes });
  return { app, store, nodes, env };
}

export async function appRequest(app, path, { method = 'GET', body, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  let payload;
  if (body !== undefined) {
    finalHeaders['content-type'] = finalHeaders['content-type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const request = new Request(`https://colony.test${path}`, { method, headers: finalHeaders, body: payload });
  const response = await app.fetch(request);
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: response.status, headers: response.headers, json, text };
}

export function decodePaymentRequired(response) {
  const header = response.headers.get('payment-required');
  if (!header) return null;
  try { return JSON.parse(Buffer.from(header, 'base64').toString('utf8')); } catch { return null; }
}

export function buildPaymentHeader(requirement, { from = `0x${'34'.repeat(20)}`, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const payload = {
    x402Version: 2,
    accepted: requirement,
    payload: {
      signature: `0x${'78'.repeat(65)}`,
      authorization: {
        from,
        to: requirement.payTo,
        value: String(requirement.amount),
        validAfter: String(nowSec - 60),
        validBefore: String(nowSec + 300),
        nonce: `0x${crypto.randomBytes(32).toString('hex')}`,
      },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64');
}

export async function makeSignedRequest({ nodeId, privateKeyJwk, method = 'POST', path, payload, nowSec, nonce = randomNonce() }) {
  const full = { ...payload, ts: nowSec, nonce };
  const body = JSON.stringify(full);
  const signature = await signRequest({
    privateKeyJwk,
    nodeId,
    method,
    path,
    body,
    ts: nowSec,
    nonce,
  });
  return {
    payload: full,
    rawBody: body,
    headers: {
      'x-colony-node': nodeId,
      'x-colony-ts': String(nowSec),
      'x-colony-nonce': nonce,
      'x-colony-sig': signature,
    },
  };
}
