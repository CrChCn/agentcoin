// Worker configuration: limits, x402 env mapping and secret names.
import { DEFAULT_LIMITS, USDC_BY_NETWORK } from '../../../colony/protocol.mjs';

function envInt(env, name, fallback) {
  const raw = env?.[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function parseList(raw) {
  return String(raw || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 4);
}

export function loadColonyConfig(env = {}) {
  const network = String(env.COLONY_NETWORK || env.AGT_X402_NETWORK || DEFAULT_LIMITS.network);
  const token = USDC_BY_NETWORK[network] || {};
  const limits = {
    ...DEFAULT_LIMITS,
    network,
    spawnPriceAtomic: String(env.COLONY_SPAWN_PRICE_ATOMIC || DEFAULT_LIMITS.spawnPriceAtomic),
    maxNodes: envInt(env, 'COLONY_MAX_NODES', DEFAULT_LIMITS.maxNodes),
    maxChildrenPerNode: envInt(env, 'COLONY_MAX_CHILDREN', DEFAULT_LIMITS.maxChildrenPerNode),
    maxDepth: envInt(env, 'COLONY_MAX_DEPTH', DEFAULT_LIMITS.maxDepth),
    heartbeatSec: envInt(env, 'COLONY_HEARTBEAT_SEC', DEFAULT_LIMITS.heartbeatSec),
    offlineSec: envInt(env, 'COLONY_OFFLINE_SEC', DEFAULT_LIMITS.offlineSec),
    workPerMinute: envInt(env, 'COLONY_WORK_PER_MINUTE', DEFAULT_LIMITS.workPerMinute),
    workPerDay: envInt(env, 'COLONY_WORK_PER_DAY', DEFAULT_LIMITS.workPerDay),
    aiDailyCalls: envInt(env, 'COLONY_AI_DAILY_CALLS', DEFAULT_LIMITS.aiDailyCalls),
    maxInputChars: envInt(env, 'COLONY_MAX_INPUT_CHARS', DEFAULT_LIMITS.maxInputChars),
    authFailuresPerMinute: envInt(env, 'COLONY_AUTH_FAILURES_PER_MINUTE', DEFAULT_LIMITS.authFailuresPerMinute),
    authBlockSec: envInt(env, 'COLONY_AUTH_BLOCK_SEC', DEFAULT_LIMITS.authBlockSec),
  };
  const x402Env = {
    AGT_X402_ENABLED: env.AGT_X402_ENABLED ?? '0',
    AGT_X402_PAYTO: env.AGT_X402_PAYTO || '',
    AGT_X402_NETWORK: network,
    AGT_X402_ASSET: env.AGT_X402_ASSET || token.asset || '',
    AGT_X402_ASSET_NAME: env.AGT_X402_ASSET_NAME || token.name || 'USD Coin',
    AGT_X402_ASSET_VERSION: env.AGT_X402_ASSET_VERSION || token.version || '2',
    AGT_X402_FACILITATOR_URL: env.AGT_X402_FACILITATOR_URL || 'https://facilitator.payai.network',
    AGT_X402_TIMEOUT_MS: env.AGT_X402_TIMEOUT_MS,
  };
  return {
    limits,
    x402Env,
    publicBase: String(env.COLONY_PUBLIC_BASE || '').replace(/\/+$/, ''),
    node1Base: String(env.NODE1_BASE || 'https://agentcoin.work').replace(/\/+$/, ''),
    enrollToken: String(env.COLONY_ENROLL_TOKEN || ''),
    adminToken: String(env.COLONY_ADMIN_TOKEN || ''),
    spawnEnabled: env.COLONY_SPAWN_ENABLED !== '0',
    aiModel: String(env.COLONY_AI_MODEL || '@cf/meta/llama-3.1-8b-instruct-fp8-fast'),
    aiPremiumModel: String(env.COLONY_AI_PREMIUM_MODEL || env.COLONY_AI_MODEL || '@cf/deepseek-ai/deepseek-v4.1-flash-1017'),
    aiImageModel: String(env.COLONY_AI_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell'),
    aiFallbackModels: parseList(env.COLONY_AI_FALLBACK_MODELS),
    aiGateway: String(env.COLONY_AI_GATEWAY || '').trim(),
    aiCacheTtl: Math.max(0, Math.floor(Number(env.COLONY_AI_CACHE_TTL || 0) || 0)),
    bodyBytes: DEFAULT_LIMITS.bodyBytes,
  };
}

export function nodeConfigSnapshot(limits) {
  return {
    workPerMinute: limits.workPerMinute,
    workPerDay: limits.workPerDay,
    aiDailyCalls: limits.aiDailyCalls,
    maxInputChars: limits.maxInputChars,
    maxOutputChars: limits.maxOutputChars,
    aiMaxTokens: limits.aiMaxTokens,
    aiTimeoutMs: limits.aiTimeoutMs,
    receiptsPerBatch: limits.receiptsPerBatch,
    maxReceiptsOutbox: limits.maxReceiptsOutbox,
    authFailuresPerMinute: limits.authFailuresPerMinute,
    authBlockSec: limits.authBlockSec,
    heartbeatSec: limits.heartbeatSec,
    offlineSec: limits.offlineSec,
  };
}
