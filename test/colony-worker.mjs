import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BASE_SEPOLIA,
  COLONY_PATHS,
  USDC_BY_NETWORK,
  generateNodeKeypair,
  randomNonce,
} from '../colony/protocol.mjs';
import {
  TEST_ADMIN_TOKEN,
  TEST_ENROLL_TOKEN,
  TEST_PAY_TO,
  appRequest,
  buildPaymentHeader,
  createFakeAi,
  createWorker,
  decodePaymentRequired,
  makeSignedRequest,
  startMockFacilitator,
  startNode1,
} from '../cloudflare/colony/test/helpers.mjs';

async function setup(t, { ai = createFakeAi(), extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-colony-worker-'));
  const facilitator = await startMockFacilitator();
  const node1 = await startNode1({ dataDir: dir });
  t.after(async () => {
    await facilitator.close();
    await node1.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const worker = createWorker({
    node1Url: node1.url,
    facilitatorUrl: facilitator.url,
    ai: ai.binding,
    extraEnv,
  });
  return { dir, facilitator, node1, worker, ai };
}

const admin = { 'x-colony-admin': TEST_ADMIN_TOKEN };

async function bootstrap(worker, node1) {
  const res = await appRequest(worker.app, '/v1/admin/bootstrap', {
    method: 'POST', headers: admin, body: { name: 'root' },
  });
  assert.equal(res.status, 201, res.text);
  assert.ok(node1.ledger.getNode('root'));
  return res.json;
}

async function spawnPaid(worker, facilitator, parentId = 'root', name = 'first-child') {
  const unpaid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId, name },
  });
  assert.equal(unpaid.status, 402, unpaid.text);
  const challenge = decodePaymentRequired(unpaid);
  assert.ok(challenge?.accepts?.[0]);
  const paid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': buildPaymentHeader(challenge.accepts[0]) },
    body: { parentId, name },
  });
  return { unpaid, challenge, paid };
}

test('health, bootstrap, unpaid 402, one paid child on base-sepolia and second-spawn block', async (t) => {
  const { worker, node1, facilitator } = await setup(t);

  const health = await appRequest(worker.app, '/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.network, BASE_SEPOLIA);
  assert.equal(health.json.x402.enabled, true);
  assert.equal(health.json.x402.network, BASE_SEPOLIA);
  assert.equal(health.json.x402.payTo, TEST_PAY_TO);
  assert.equal(health.json.enrollConfigured, true);
  assert.equal(health.json.adminConfigured, true);
  assert.equal(JSON.stringify(health.json).includes(TEST_ADMIN_TOKEN), false);

  assert.equal((await appRequest(worker.app, '/v1/admin/bootstrap', { method: 'POST', body: {} })).status, 401);
  const root = await bootstrap(worker, node1);
  assert.equal(root.node.id, 'root');
  assert.match(root.apiKey, /^agtcf_/);
  assert.equal(node1.ledger.getNode('root').parentId, null);
  assert.equal((await appRequest(worker.app, '/v1/admin/bootstrap', {
    method: 'POST', headers: admin, body: {},
  })).status, 409);

  const directory = await appRequest(worker.app, '/v1/colony');
  assert.equal(directory.status, 200);
  assert.equal(directory.json.nodes.length, 1);
  assert.equal(directory.json.nodes[0].id, 'root');
  assert.equal(directory.json.nodes[0].apiKey, undefined);

  const unpaid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: 'root', name: 'first-child' },
  });
  assert.equal(unpaid.status, 402);
  const challenge = decodePaymentRequired(unpaid);
  assert.equal(challenge.x402Version, 2);
  const req = challenge.accepts[0];
  assert.equal(req.scheme, 'exact');
  assert.equal(req.network, BASE_SEPOLIA);
  assert.equal(req.amount, '2000000');
  assert.equal(req.asset, USDC_BY_NETWORK[BASE_SEPOLIA].asset);
  assert.equal(req.payTo, TEST_PAY_TO);
  assert.equal(facilitator.counts().verify, 0);
  assert.equal(worker.store.countNodes ? await worker.store.countNodes() : 0, 1);

  assert.equal((await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: 'missing', name: 'x' },
  })).status, 404);

  const paid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': buildPaymentHeader(req) },
    body: { parentId: 'root', name: 'first-child' },
  });
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json.ok, true);
  assert.equal(paid.json.tool, 'colony_spawn');
  assert.match(paid.json.apiKey, /^agtcf_/);
  assert.equal(paid.json.node.parentId, 'root');
  assert.equal(paid.json.node.depth, 1);
  assert.match(paid.json.node.id, /^cf-/);
  assert.equal(paid.json.payment.transaction.startsWith('0x'), true);
  assert.equal(paid.json.payment.network, BASE_SEPOLIA);
  assert.ok(paid.headers.get('payment-response'));
  const childId = paid.json.node.id;
  const childApiKey = paid.json.apiKey;

  assert.equal(facilitator.counts().verify, 1);
  assert.equal(facilitator.counts().settle, 1);
  assert.equal(node1.ledger.getNode(childId).parentId, 'root');
  assert.equal(node1.ledger.getNode(childId).depth, 1);
  assert.equal(node1.ledger.getAccount('root').usdcMicro, '1400000');
  assert.equal(node1.ledger.getAccount('colony:protocol').usdcMicro, '600000');
  assert.equal(node1.ledger.status().spawnPayments, 1);
  assert.equal((await worker.store.countNodes()), 2);
  assert.equal((await appRequest(worker.app, '/v1/colony')).json.nodes.length, 2);

  const manifest = await appRequest(worker.app, `/v1/nodes/${childId}`);
  assert.equal(manifest.status, 200);
  assert.equal(manifest.json.node.id, childId);
  assert.equal(manifest.text.includes(childApiKey), false);
  assert.equal(manifest.text.includes('privateKey'), false);

  const second = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: 'root', name: 'second' },
  });
  assert.equal(second.status, 409);
  assert.equal(second.json.error, 'colony_limit');
  assert.equal(facilitator.counts().settle, 1, 'no payment request after limit is reached');

  const grandchild = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: childId, name: 'grandchild' },
  });
  assert.equal(grandchild.status, 409);
  assert.equal(grandchild.json.error, 'colony_limit');
  assert.equal(facilitator.counts().settle, 1);
});

test('settle failure releases the spawn lock and does not register a node', async (t) => {
  const { worker, node1, facilitator } = await setup(t);
  await bootstrap(worker, node1);
  const unpaid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: 'root', name: 'retry-child' },
  });
  const challenge = decodePaymentRequired(unpaid);
  facilitator.setFailSettle(true);
  const failed = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': buildPaymentHeader(challenge.accepts[0]) },
    body: { parentId: 'root', name: 'retry-child' },
  });
  assert.equal(failed.status, 402);
  assert.equal(await worker.store.countNodes(), 1);
  assert.equal(facilitator.counts().settle, 1);
  facilitator.setFailSettle(false);
  const retried = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': buildPaymentHeader(challenge.accepts[0]) },
    body: { parentId: 'root', name: 'retry-child' },
  });
  assert.equal(retried.status, 200, retried.text);
  assert.equal(await worker.store.countNodes(), 2);
  assert.equal(facilitator.counts().settle, 2);
});

test('child AI work, auth, receipts, verified job reward and no AGT for self-calls', async (t) => {
  const ai = createFakeAi({ failOn: 'FAIL_AI' });
  const { worker, node1 } = await setup(t, { ai });
  await bootstrap(worker, node1);
  const { paid } = await spawnPaid(worker, null);
  const childId = paid.json.node.id;
  const key = paid.json.apiKey;
  const workPath = `/v1/nodes/${childId}/work`;

  assert.equal((await appRequest(worker.app, workPath, {
    method: 'POST', body: { task: 'summarize', input: { text: 'Текст' } },
  })).status, 401);
  assert.equal((await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': 'wrong-key' }, body: { task: 'summarize', input: { text: 'Текст' } },
  })).status, 401);
  assert.equal((await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': key }, body: { task: 'nope', input: { text: 'Текст' } },
  })).status, 400);
  assert.equal((await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': key }, body: { task: 'summarize', input: { text: 'privateKey=secret' } },
  })).status, 400);

  const first = await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': key }, body: { task: 'summarize', input: { text: 'Первый текст' } },
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.result, 'Краткий ответ ИИ-ноды.');
  assert.equal(first.json.usage.priceAgt, 5);
  assert.match(first.json.receiptId, /^rcpt_/);
  assert.equal(ai.calls(), 1);
  assert.equal(worker.nodes.inspect(childId).receiptsOutbox.length, 1);

  const failedAi = await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': key }, body: { task: 'summarize', input: { text: 'FAIL_AI' } },
  });
  assert.equal(failedAi.status, 503);
  assert.equal(failedAi.json.error, 'ai_unavailable');
  assert.equal(worker.nodes.inspect(childId).receiptsOutbox.length, 1);

  assert.equal((await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', body: { nodeId: childId },
  })).status, 401);
  const flush1 = await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', headers: admin, body: { nodeId: childId },
  });
  assert.equal(flush1.status, 200, flush1.text);
  assert.equal(flush1.json.receiptsAccepted, 1);
  assert.equal(node1.ledger.getAccount(childId).agtMicro, '0', 'usage without a funded job gives no AGT');
  assert.equal(node1.ledger.status().receipts, 1);
  assert.equal(worker.nodes.inspect(childId).receiptsOutbox.length, 0);

  const jobRes = await fetch(`${node1.url}/api/colony/v1/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-colony-admin': TEST_ADMIN_TOKEN },
    body: JSON.stringify({ jobId: 'job-1', nodeId: childId, task: 'summarize', rewardAgt: '5', paymentRef: 'job-pay-1' }),
  });
  assert.equal(jobRes.status, 201);
  assert.equal((await jobRes.json()).job.status, 'funded');

  const jobWork = await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': key },
    body: { task: 'summarize', input: { text: 'Текст для оплаченной задачи' }, jobId: 'job-1' },
  });
  assert.equal(jobWork.status, 200, jobWork.text);
  const flush2 = await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', headers: admin, body: { nodeId: childId },
  });
  assert.equal(flush2.status, 200, flush2.text);
  assert.equal(flush2.json.receiptsAccepted, 1);
  assert.equal(node1.ledger.getAccount(childId).agtMicro, '5000000000');
  assert.equal(node1.ledger.getJob('job-1').status, 'paid');
  assert.equal(node1.ledger.status().agtRewardedMicro, '5000000000');

  const selfWork = await appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': key }, body: { task: 'post_draft', input: { text: 'Новый пост' } },
  });
  assert.equal(selfWork.status, 200, selfWork.text);
  assert.equal(selfWork.json.usage.priceAgt, 20);
  const flush3 = await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', headers: admin, body: { nodeId: childId },
  });
  assert.equal(flush3.json.receiptsAccepted, 1);
  assert.equal(node1.ledger.getAccount(childId).agtMicro, '5000000000', 'self-call gives no extra AGT');
  const flush4 = await appRequest(worker.app, '/v1/admin/flush', {
    method: 'POST', headers: admin, body: { nodeId: childId },
  });
  assert.equal(flush4.json.receiptsAccepted, 0);
  assert.equal(node1.ledger.getAccount(childId).agtMicro, '5000000000');
});


test('AI gateway, fallback model, new skills and image generation', async (t) => {
  const ai = createFakeAi({ failModel: 'primary-fail', reply: 'Готовый ответ ноды.' });
  const { worker, node1 } = await setup(t, {
    ai,
    extraEnv: {
      COLONY_AI_MODEL: 'primary-fail',
      COLONY_AI_FALLBACK_MODELS: 'fallback-ok',
      COLONY_AI_GATEWAY: 'colony-gateway',
      COLONY_AI_IMAGE_MODEL: 'image-model-test',
      COLONY_AI_CACHE_TTL: '300',
    },
  });
  const health = await appRequest(worker.app, '/v1/health');
  assert.equal(health.json.ai.gateway, 'colony-gateway');
  assert.equal(health.json.ai.model, 'primary-fail');
  assert.equal(health.json.ai.premiumModel, 'primary-fail');
  assert.equal(health.json.ai.tasks.includes('translate'), true);
  assert.equal(health.json.ai.tasks.includes('image'), true);
  await bootstrap(worker, node1);
  const { paid } = await spawnPaid(worker, null);
  const nodeId = paid.json.node.id;
  const key = paid.json.apiKey;
  const workPath = `/v1/nodes/${nodeId}/work`;
  const call = (task, text) => appRequest(worker.app, workPath, {
    method: 'POST', headers: { 'x-api-key': key }, body: { task, input: { text } },
  });

  const translated = await call('translate', 'Привет, мир');
  assert.equal(translated.status, 200, translated.text);
  assert.equal(translated.json.result, 'Готовый ответ ноды.');
  assert.equal(translated.json.usage.priceAgt, 10);
  assert.equal(translated.json.usage.kind, 'text');
  const firstCall = ai.history()[0];
  assert.equal(firstCall.model, 'primary-fail');
  assert.equal(firstCall.gatewayOptions.gateway.id, 'colony-gateway');
  assert.equal(firstCall.gatewayOptions.gateway.cacheTtl, 300);
  assert.equal(firstCall.gatewayOptions.gateway.metadata.nodeId, nodeId);
  assert.equal(firstCall.gatewayOptions.gateway.metadata.task, 'translate');
  const fallbackCall = ai.history()[1];
  assert.equal(fallbackCall.model, 'fallback-ok');
  assert.equal(fallbackCall.gatewayOptions.gateway.id, 'colony-gateway');

  const answer = await call('assistant', 'Что такое колония нод?');
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.json.usage.priceAgt, 40);
  const review = await call('code_review', 'function f(a){return a+1}');
  assert.equal(review.status, 200, review.text);
  assert.equal(review.json.usage.priceAgt, 80);

  const image = await call('image', 'Золотая монета на тёмном фоне');
  assert.equal(image.status, 200, image.text);
  assert.match(image.json.result, /^data:image\/jpeg;base64,/);
  assert.equal(image.json.usage.priceAgt, 200);
  assert.equal(image.json.usage.kind, 'image');
  const imageCall = ai.history().find((item) => item.model === 'image-model-test');
  assert.ok(imageCall);
  assert.match(imageCall.options.prompt, /Золотая монета/);
  assert.equal(imageCall.gatewayOptions.gateway.id, 'colony-gateway');
});

test('work rate limit and direct node1 register authentication', async (t) => {
  const { worker, node1 } = await setup(t, { extraEnv: { COLONY_WORK_PER_MINUTE: '2' } });
  await bootstrap(worker, node1);
  const unpaid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST', body: { parentId: 'root', name: 'limited' },
  });
  const paid = await appRequest(worker.app, '/v1/spawns', {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': buildPaymentHeader(decodePaymentRequired(unpaid).accepts[0]) },
    body: { parentId: 'root', name: 'limited' },
  });
  assert.equal(paid.status, 200, paid.text);
  const childId = paid.json.node.id;
  const key = paid.json.apiKey;
  const work = (i) => appRequest(worker.app, `/v1/nodes/${childId}/work`, {
    method: 'POST', headers: { 'x-api-key': key },
    body: { task: 'summarize', input: { text: `Текст ${i}` } },
  });
  assert.equal((await work(1)).status, 200);
  assert.equal((await work(2)).status, 200);
  const limited = await work(3);
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error, 'work_rate_limit_minute');
  assert.equal(limited.headers.get('retry-after'), '60');

  const keyPair = await generateNodeKeypair();
  const otherKey = await generateNodeKeypair();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1, type: 'register', nodeId: 'cf-direct', parentId: null, name: 'direct',
    publicKey: keyPair.publicKey, apiBase: 'https://colony.test/v1/nodes/cf-direct',
    services: [{ id: 'summarize', priceAgt: 5 }], spawn: null,
  };
  const signedBad = await makeSignedRequest({
    nodeId: 'cf-direct', privateKeyJwk: otherKey.privateKey, path: COLONY_PATHS.register, payload, nowSec,
  });
  const noToken = await fetch(`${node1.url}${COLONY_PATHS.register}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signedBad.headers },
    body: signedBad.rawBody,
  });
  assert.equal(noToken.status, 401);
  const badSig = await fetch(`${node1.url}${COLONY_PATHS.register}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-colony-enroll': TEST_ENROLL_TOKEN, ...signedBad.headers },
    body: signedBad.rawBody,
  });
  assert.equal(badSig.status, 401);
  assert.equal((await badSig.json()).error, 'invalid_signature');

  const nodesList = await fetch(`${node1.url}${COLONY_PATHS.nodes}`);
  assert.equal(nodesList.status, 200);
  assert.equal((await nodesList.json()).nodes.length, 2);
});
