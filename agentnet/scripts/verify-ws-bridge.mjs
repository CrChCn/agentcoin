#!/usr/bin/env node
/* agentnet/scripts/verify-ws-bridge.mjs — проверка моста AGIP↔WebSocket на боевой цепи.
 *
 * Поднимает ноду-гостя, у которой НЕТ прямого TCP-доступа к пиру: единственный
 * seed — локальный адрес WS-моста. Нода должна подключиться, пройти настоящее
 * рукопожатие (X25519 + AES-256-GCM) и догнать цепь по заголовкам.
 *
 *   node scripts/verify-ws-bridge.mjs \
 *     --data=C:\Temp\guest --url=ws://127.0.0.1:19445/p2p \
 *     --core=<pkg>/app/vendor/core.mjs --chain=<pkg>/chain.json [--height=53708]
 *
 * Печатает прогресс и финальный JSON; exit 0 только если высота догнала цель.
 */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentcoinNode } from '../src/node.mjs';
import { startWsDialBridge } from '../src/ws.mjs';
import {
  createProductionAdapter, loadProductionSnapshot, openProductionChain,
} from '../src/production.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};

const dataDir = path.resolve(opt('data', ''));
const wsUrl = opt('url', '');
const corePath = path.resolve(opt('core', ''));
const chainPath = path.resolve(opt('chain', ''));
const targetHeight = Number(opt('height', 0)) || null;
const timeoutSec = Number(opt('timeout', 600));
const headersPerBatch = Number(opt('headers-per-batch', 500));

if (!dataDir || !wsUrl || !corePath || !chainPath) {
  console.error('usage: verify-ws-bridge.mjs --data=DIR --url=ws://HOST/PATH --core=CORE.mjs --chain=chain.json [--height=N]');
  process.exit(64);
}

const started = Date.now();
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

const core = await import(pathToFileURL(corePath).href);
const snapshot = loadProductionSnapshot(chainPath, core);
const adapter = createProductionAdapter(core, { checkpoint: snapshot.checkpoint });
fs.mkdirSync(dataDir, { recursive: true });
const chain = openProductionChain({
  dataDir, core, adapter, genesisHeader: snapshot.genesisHeader,
});
log(`[verify] цепь гостя: высота ${chain.height}, genesis ${String(chain.genesisHash).slice(0, 16)}…, цель ${targetHeight || snapshot.tip.height}`);

const bridge = await startWsDialBridge({ url: wsUrl, host: '127.0.0.1', port: 0, log });
log(`[verify] WS-мост: ${bridge.host}:${bridge.port} → ${wsUrl}`);

const node = new AgentcoinNode({
  dataDir,
  chain,
  log,
  config: {
    networkId: core.networkChainId(),
    listen: { host: '127.0.0.1', port: 0 },
    api: { host: '127.0.0.1', port: 0 },
    nat: { enabled: false },
    privacy: { publishEndpoint: false, region: null },
    discovery: { staticSeeds: [`${bridge.host}:${bridge.port}`], dnsSeeds: [], minPeers: 1, maxPeers: 8, intervalMs: 2000 },
    sync: { fetchBodies: false, intervalMs: 500, headersPerBatch, blocksPerBatch: 50 },
    relay: { enabled: false, url: null },
  },
});

const target = targetHeight || snapshot.tip.height;
let lastSeenHeight = -1;
node.on('sync.progress', (p) => {
  if (p.height !== lastSeenHeight) {
    lastSeenHeight = p.height;
    if (p.height % 5000 < headersPerBatch) log(`[verify] высота ${p.height}/${target}`);
  }
});

await node.start();
const apiUrl = `http://127.0.0.1:${node.apiPort}/status`;

const deadline = started + timeoutSec * 1000;
let result = null;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 1000));
  const snap = node.snapshot();
  if (snap.chain.height >= target) {
    result = snap;
    break;
  }
  if (snap.peers.total === 0 && (Date.now() - started) % 10000 < 1200) {
    log(`[verify] пиров нет, высота ${snap.chain.height}, ждём мост`);
  }
}

const snap = result || node.snapshot();
const session = [...node.sessions.values()][0] || null;
const elapsed = Number(((Date.now() - started) / 1000).toFixed(1));
const summary = {
  ok: snap.chain.height >= target,
  wsUrl,
  elapsedSec: elapsed,
  height: snap.chain.height,
  target,
  tip: snap.chain.tipHash,
  genesis: snap.chain.genesisHash,
  peers: snap.peers,
  inboundPeers: snap.inboundPeers,
  outboundPeers: snap.outboundPeers,
  peerEncrypted: session ? session.stream.stats().encrypted : null,
  peerDirection: session ? session.direction : null,
  peerVersion: session ? session.version : null,
  headersAdded: snap.sync ? snap.sync.headersAdded : null,
  bridgeBytes: { in: session ? session.stream.stats().bytesIn : 0, out: session ? session.stream.stats().bytesOut : 0 },
  dataDir,
};
log(`[verify] ${JSON.stringify(summary)}`);

await node.stop('verify_done').catch(() => {});
await bridge.close().catch(() => {});
process.exit(summary.ok ? 0 : 1);
