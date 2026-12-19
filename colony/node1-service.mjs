#!/usr/bin/env node
// Standalone loopback service for colony registration and ledger on node1.
// Caddy proxies /api/colony/v1/* here; existing node routes are not changed.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ColonyLedger } from './ledger.mjs';
import { createColonyHandler } from './routes.mjs';
import { DEFAULT_LIMITS, USDC_BY_NETWORK, agtToMicro } from './protocol.mjs';

export function limitsFromEnv(env = process.env, overrides = {}) {
  const network = String(env.COLONY_NETWORK || DEFAULT_LIMITS.network);
  const token = USDC_BY_NETWORK[network];
  const num = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };
  const budget = env.COLONY_AGT_REWARD_BUDGET
    ? agtToMicro(String(env.COLONY_AGT_REWARD_BUDGET)).toString()
    : DEFAULT_LIMITS.agtRewardBudgetMicro;
  return {
    network,
    spawnPriceAtomic: String(env.COLONY_SPAWN_PRICE_ATOMIC || DEFAULT_LIMITS.spawnPriceAtomic),
    asset: String(env.COLONY_ASSET || token?.asset || ''),
    assetName: String(env.COLONY_ASSET_NAME || token?.name || 'USD Coin'),
    assetVersion: String(env.COLONY_ASSET_VERSION || token?.version || '2'),
    payTo: String(env.COLONY_PAY_TO || env.AGT_X402_PAYTO || ''),
    maxNodes: num('COLONY_MAX_NODES', DEFAULT_LIMITS.maxNodes),
    maxChildrenPerNode: num('COLONY_MAX_CHILDREN', DEFAULT_LIMITS.maxChildrenPerNode),
    maxDepth: num('COLONY_MAX_DEPTH', DEFAULT_LIMITS.maxDepth),
    offlineSec: num('COLONY_OFFLINE_SEC', DEFAULT_LIMITS.offlineSec),
    workPerMinute: num('COLONY_WORK_PER_MINUTE', DEFAULT_LIMITS.workPerMinute),
    workPerDay: num('COLONY_WORK_PER_DAY', DEFAULT_LIMITS.workPerDay),
    aiDailyCalls: num('COLONY_AI_DAILY_CALLS', DEFAULT_LIMITS.aiDailyCalls),
    parentShareBps: num('COLONY_PARENT_SHARE_BPS', DEFAULT_LIMITS.parentShareBps),
    protocolShareBps: num('COLONY_PROTOCOL_SHARE_BPS', DEFAULT_LIMITS.protocolShareBps),
    agtRewardBudgetMicro: budget,
    ...overrides,
  };
}

export function createColonyServer({
  dataDir,
  env = process.env,
  now = Date.now,
  limits = {},
  ledger = null,
  enrollToken = env.COLONY_ENROLL_TOKEN || '',
  adminToken = env.COLONY_ADMIN_TOKEN || '',
} = {}) {
  const store = ledger || new ColonyLedger({ dataDir, now, limits: limitsFromEnv(env, limits) });
  const handler = createColonyHandler({ ledger: store, enrollToken, adminToken, now });
  const server = http.createServer(handler);
  server.ledger = store;
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const root = path.join(__dirname, '..');
  const dataDir = process.env.COLONY_DATA_DIR || process.env.AGT_DATA_DIR || path.join(root, 'data');
  const port = Number(process.env.COLONY_PORT || 9561);
  const bind = process.env.COLONY_BIND || '127.0.0.1';
  const server = createColonyServer({ dataDir });
  server.listen(port, bind, () => {
    const st = server.ledger.status();
    console.log(`[colony-node1] listening on ${bind}:${port} nodes=${st.nodes} enroll=${process.env.COLONY_ENROLL_TOKEN ? 'on' : 'off'}`);
  });
}
