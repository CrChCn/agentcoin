#!/usr/bin/env node
// End-to-end smoke for the minimal Cloudflare colony without any real money or Cloudflare account.
// Starts a local node1 colony service, a mock base-sepolia x402 facilitator and an in-memory Worker.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BASE_SEPOLIA,
  USDC_BY_NETWORK,
} from '../colony/protocol.mjs';
import {
  TEST_ADMIN_TOKEN,
  appRequest,
  buildPaymentHeader,
  createFakeAi,
  createWorker,
  decodePaymentRequired,
  startMockFacilitator,
  startNode1,
} from '../cloudflare/colony/test/helpers.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-colony-smoke-'));
let facilitator;
let node1;
let step = 0;
const ok = (name) => {
  step += 1;
  console.log(`ok ${step}: ${name}`);
};
const must = (condition, message) => { if (!condition) throw new Error(message); };

try {
  facilitator = await startMockFacilitator();
  node1 = await startNode1({ dataDir: dir });
  const ai = createFakeAi();
  const worker = createWorker({
    node1Url: node1.url,
    facilitatorUrl: facilitator.url,
    ai: ai.binding,
    extraEnv: { COLONY_AI_MODEL: 'test-model' },
  });
  const admin = { 'x-colony-admin': TEST_ADMIN_TOKEN };

  const health = await appRequest(worker.app, '/v1/health');
  must(health.status === 200 && health.json.ok, 'health failed');
  must(health.json.x402.enabled, 'x402 disabled');
  must(health.json.x402.network === BASE_SEPOLIA, 'wrong network');
  ok('Worker health: base-sepolia x402 configured (mock facilitator)');

  const root = await appRequest(worker.app, '/v1/admin/bootstrap', {
    method: 'POST', headers: admin, body: { name: 'root' },
  });
  must(root.status === 201, `root bootstrap: ${root.status} ${root.text}`);
  must(root.json.node.id === 'root', 'root id');
  ok('root node created in Durable Object and registered on node1');

  const unpaid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: 'root', name: 'smoke-child' },
  });
  must(unpaid.status === 402, `expected 402, got ${unpaid.status}`);
  const challenge = decodePaymentRequired(unpaid);
  const requirement = challenge.accepts[0];
  must(requirement.network === BASE_SEPOLIA, 'challenge network');
  must(requirement.amount === '2000000', 'challenge amount');
  must(requirement.asset === USDC_BY_NETWORK[BASE_SEPOLIA].asset, 'challenge asset');
  ok('unpaid spawn returns 402 with 2 USDC exact requirement on base-sepolia');

  const paid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': buildPaymentHeader(requirement) },
    body: { parentId: 'root', name: 'smoke-child' },
  });
  must(paid.status === 200, `paid spawn: ${paid.status} ${paid.text}`);
  must(paid.json.ok === true && paid.json.node?.parentId === 'root', 'paid spawn payload');
  const childId = paid.json.node.id;
  const apiKey = paid.json.apiKey;
  must(node1.ledger.getNode(childId)?.depth === 1, 'child registered on node1');
  must(node1.ledger.getAccount('root').usdcMicro === '1400000', 'parent share 70%');
  must(node1.ledger.getAccount('colony:protocol').usdcMicro === '600000', 'protocol share 30%');
  must((await worker.store.countNodes()) === 2, 'D1 registry has two nodes');
  ok(`one paid child created (${childId}), registered on node1, 70/30 split recorded`);

  const blocked = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: 'root', name: 'second' },
  });
  must(blocked.status === 409 && blocked.json.error === 'colony_limit', 'second spawn must be blocked');
  must(facilitator.counts().settle === 1, 'no extra facilitator settle');
  ok('second child is blocked with 409 before payment');

  const workPath = `/v1/nodes/${childId}/work`;
  const work1 = await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': apiKey },
    body: { task: 'summarize', input: { text: 'Текст для краткого разбора.' } },
  });
  must(work1.status === 200 && work1.json.receiptId, `work failed: ${work1.status} ${work1.text}`);
  const flush1 = await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', headers: admin, body: { nodeId: childId },
  });
  must(flush1.status === 200 && flush1.json.receiptsAccepted === 1, `flush1: ${flush1.status} ${flush1.text}`);
  must(node1.ledger.getAccount(childId).agtMicro === '0', 'self-call must not give AGT');
  ok('AI work answers, receipt reaches node1, self-call earns 0 AGT');

  const jobRes = await fetch(`${node1.url}/api/colony/v1/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-colony-admin': TEST_ADMIN_TOKEN },
    body: JSON.stringify({ jobId: 'smoke-job-1', nodeId: childId, task: 'summarize', rewardAgt: '5', paymentRef: 'smoke-job-payment-1' }),
  });
  must(jobRes.status === 201, `job create: ${jobRes.status}`);
  const work2 = await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': apiKey },
    body: { task: 'summarize', input: { text: 'Оплаченный внешний заказ.' }, jobId: 'smoke-job-1' },
  });
  must(work2.status === 200, `job work: ${work2.status} ${work2.text}`);
  const flush2 = await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', headers: admin, body: { nodeId: childId },
  });
  must(flush2.status === 200 && flush2.json.receiptsAccepted === 1, `flush2: ${flush2.status} ${flush2.text}`);
  must(node1.ledger.getAccount(childId).agtMicro === '5000000000', 'verified job must give 5 AGT');
  must(node1.ledger.getJob('smoke-job-1').status === 'paid', 'job marked paid');
  ok('funded job yields 5 AGT to the node; anti-pyramid rule holds');

  const again = await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', headers: admin, body: { nodeId: childId },
  });
  must(again.json.receiptsAccepted === 0, 'duplicate flush must not double pay');
  must(node1.ledger.getAccount(childId).agtMicro === '5000000000', 'balance unchanged');
  ok('duplicate flush does not double reward');

  console.log(`\nCOLONY SMOKE OK: ${step} checks; mock facilitator verify=${facilitator.counts().verify} settle=${facilitator.counts().settle}`);
} catch (error) {
  console.error('COLONY SMOKE FAILED:', error && error.message ? error.message : error);
  process.exitCode = 1;
} finally {
  try { if (facilitator) await facilitator.close(); } catch {}
  try { if (node1) await node1.close(); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}
