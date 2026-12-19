// Pure node state operations shared by the Durable Object and local test doubles.
import {
  COLONY_VERSION,
  COLONY_PATHS,
  DEFAULT_LIMITS,
  TASKS,
  ColonyError,
  generateNodeKeypair,
  publicJwk,
  signRequest,
  sha256Hex,
  constantTimeEqual,
  randomHex,
  randomNonce,
  validateWorkRequest,
} from '../../../colony/protocol.mjs';
import { runAiTask } from './ai.mjs';

export async function createNodeState({ nodeId, parentId, name, depth, apiKeyHash, services, createdAt, config }) {
  const pair = await generateNodeKeypair();
  return {
    version: 1,
    nodeId,
    parentId: parentId ?? null,
    name,
    depth,
    apiKeyHash,
    services: Array.isArray(services) ? services : [],
    createdAt,
    config: { ...(config || {}) },
    privateKeyJwk: pair.privateKey,
    publicKeyJwk: pair.publicKey,
    counter: { workDay: '', workDayCount: 0, aiDay: '', aiDayCount: 0 },
    recentWork: [],
    authFailures: [],
    blockedUntil: 0,
    receiptsOutbox: [],
    lastHeartbeatAt: null,
    lastFlush: null,
  };
}

export function nodePublic(state, apiBase) {
  if (!state) return null;
  return {
    id: state.nodeId,
    parentId: state.parentId,
    depth: state.depth,
    name: state.name,
    publicKey: publicJwk(state.publicKeyJwk),
    apiBase,
    services: state.services,
    status: 'online',
    createdAt: state.createdAt,
  };
}

export async function signNodeRequest(state, { method, path, body, ts, nonce }) {
  return signRequest({
    privateKeyJwk: state.privateKeyJwk,
    nodeId: state.nodeId,
    method,
    path,
    body: body ?? '',
    ts,
    nonce,
  });
}

function fail(status, code, extra = {}) {
  return { ok: false, status, code, ...extra };
}

export async function workNode({
  state,
  apiKeyHash,
  body,
  ai = null,
  model = '',
  models = null,
  gateway = '',
  cacheTtl = 0,
  nowMs = Date.now(),
  limits = null,
} = {}) {
  if (!state) return fail(404, 'node_not_found');
  const cfg = { ...DEFAULT_LIMITS, ...(state.config || {}), ...(limits || {}) };
  if (Number(state.blockedUntil || 0) > nowMs) {
    return fail(429, 'auth_blocked', { retryAfterSec: Math.ceil((Number(state.blockedUntil) - nowMs) / 1000) });
  }
  const suppliedHash = typeof apiKeyHash === 'string' ? apiKeyHash : '';
  if (!suppliedHash || !constantTimeEqual(suppliedHash, state.apiKeyHash)) {
    state.authFailures = (state.authFailures || []).filter((ts) => nowMs - ts < 60_000);
    state.authFailures.push(nowMs);
    if (state.authFailures.length >= cfg.authFailuresPerMinute) {
      state.blockedUntil = nowMs + cfg.authBlockSec * 1000;
      state.authFailures = [];
    }
    return fail(401, 'invalid_api_key');
  }

  let input;
  try {
    input = validateWorkRequest(body, cfg);
  } catch (error) {
    if (error instanceof ColonyError) return fail(error.status || 400, error.code);
    return fail(400, 'invalid_work_body');
  }
  const spec = TASKS[input.task];
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const counter = state.counter || (state.counter = { workDay: '', workDayCount: 0, aiDay: '', aiDayCount: 0 });
  if (counter.workDay !== day) {
    counter.workDay = day;
    counter.workDayCount = 0;
  }
  if (counter.aiDay !== day) {
    counter.aiDay = day;
    counter.aiDayCount = 0;
  }
  state.recentWork = (state.recentWork || []).filter((ts) => nowMs - ts < 60_000);
  if (state.recentWork.length >= cfg.workPerMinute) return fail(429, 'work_rate_limit_minute', { retryAfterSec: 60 });
  if (counter.workDayCount >= cfg.workPerDay) return fail(429, 'work_rate_limit_day', { retryAfterSec: 300 });
  if (spec.ai && counter.aiDayCount >= cfg.aiDailyCalls) return fail(429, 'ai_daily_limit', { retryAfterSec: 300 });
  if ((state.receiptsOutbox || []).length >= cfg.maxReceiptsOutbox) return fail(503, 'outbox_full');

  let text;
  let aiUsed = false;
  if (spec.ai) {
    try {
      text = await runAiTask({
        ai,
        model: models?.[spec.model || 'fast'] || model,
        fallbackModels: models?.fallback || [],
        task: input.task,
        text: input.input.text,
        maxTokens: cfg.aiMaxTokens,
        maxOutputChars: cfg.maxOutputChars,
        maxImageChars: cfg.aiImageMaxOutputChars,
        timeoutMs: cfg.aiTimeoutMs,
        gateway,
        cacheTtl,
        metadata: { nodeId: state.nodeId, task: input.task },
      });
      aiUsed = true;
    } catch (error) {
      if (error instanceof ColonyError) return fail(error.status || 503, error.code);
      return fail(503, 'ai_unavailable');
    }
  } else {
    text = `Node ${state.nodeId} is online. Skills: ${Object.keys(TASKS).join(', ')}.`;
  }

  state.recentWork.push(nowMs);
  counter.workDayCount += 1;
  if (aiUsed) counter.aiDayCount += 1;
  const receipt = {
    receiptId: `rcpt_${randomHex(12)}`,
    task: input.task,
    units: 1,
    priceAgt: spec.priceAgt,
    resultHash: await sha256Hex(text),
    ts: Math.floor(nowMs / 1000),
  };
  if (input.jobId) receipt.jobId = input.jobId;
  state.receiptsOutbox = state.receiptsOutbox || [];
  state.receiptsOutbox.push(receipt);
  if (state.receiptsOutbox.length > cfg.maxReceiptsOutbox) state.receiptsOutbox.length = cfg.maxReceiptsOutbox;
  return {
    ok: true,
    task: input.task,
    result: text,
    usage: { units: 1, priceAgt: spec.priceAgt, kind: spec.kind || 'text', model: spec.model || 'fast' },
    receiptId: receipt.receiptId,
  };
}

async function signedPost({ state, base, path, payload, fetchFn, nowMs }) {
  const ts = Math.floor(nowMs / 1000);
  const nonce = randomNonce();
  const body = JSON.stringify({ ...payload, ts, nonce });
  const sig = await signNodeRequest(state, { method: 'POST', path, body, ts, nonce });
  let response;
  try {
    response = await fetchFn(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-colony-node': state.nodeId,
        'x-colony-ts': String(ts),
        'x-colony-nonce': nonce,
        'x-colony-sig': sig,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    return { ok: false, status: 0, json: null, error: 'node1_unavailable' };
  }
  let json = null;
  try { json = await response.json(); } catch { json = null; }
  if (!response.ok || !json || json.ok !== true) {
    return {
      ok: false,
      status: response.status,
      json,
      error: json && typeof json.error === 'string' ? json.error : `node1_http_${response.status}`,
    };
  }
  return { ok: true, status: response.status, json };
}

export async function flushNode({ state, node1Base, fetchFn = fetch, nowMs = Date.now() } = {}) {
  if (!state) return { ok: false, stage: 'init', error: 'node_not_found' };
  const base = String(node1Base || 'https://agentcoin.work').replace(/\/+$/, '');
  const timeoutMs = 3000;
  void timeoutMs;
  const heartbeat = await signedPost({
    state,
    base,
    path: COLONY_PATHS.heartbeat,
    payload: {
      v: COLONY_VERSION,
      type: 'heartbeat',
      nodeId: state.nodeId,
      status: 'online',
      stats: {
        outbox: (state.receiptsOutbox || []).length,
        workDay: Number(state.counter?.workDayCount || 0),
      },
    },
    fetchFn,
    nowMs,
  });
  if (!heartbeat.ok) {
    return { ok: false, stage: 'heartbeat', error: heartbeat.error || 'heartbeat_failed' };
  }
  state.lastHeartbeatAt = nowMs;
  const outbox = state.receiptsOutbox || [];
  if (!outbox.length) {
    return { ok: true, heartbeat: true, receiptsAccepted: 0, receiptsRejected: 0, account: null };
  }
  const batch = outbox.slice(0, 20);
  const receipts = await signedPost({
    state,
    base,
    path: COLONY_PATHS.receipts,
    payload: {
      v: COLONY_VERSION,
      type: 'receipts',
      nodeId: state.nodeId,
      receipts: batch,
    },
    fetchFn,
    nowMs,
  });
  if (!receipts.ok) {
    return { ok: false, stage: 'receipts', error: receipts.error || 'receipts_failed' };
  }
  const accepted = Array.isArray(receipts.json.accepted) ? receipts.json.accepted : [];
  const rejected = Array.isArray(receipts.json.rejected) ? receipts.json.rejected : [];
  const resolved = new Set([...accepted.map((item) => item.receiptId), ...rejected.map((item) => item.receiptId)]);
  state.receiptsOutbox = outbox.filter((item) => !resolved.has(item.receiptId));
  state.lastFlush = {
    at: nowMs,
    accepted: accepted.length,
    rejected: rejected.length,
    rejectedCodes: rejected.map((item) => item.error).slice(0, 20),
  };
  return {
    ok: true,
    heartbeat: true,
    receiptsAccepted: accepted.length,
    receiptsRejected: rejected.length,
    account: receipts.json.account || null,
    accepted,
    rejected,
  };
}
