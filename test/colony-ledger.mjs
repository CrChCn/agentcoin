import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ColonyLedger } from '../colony/ledger.mjs';
import {
  BASE_SEPOLIA,
  COLONY_PATHS,
  MICRO_AGT,
  USDC_BY_NETWORK,
  generateNodeKeypair,
  randomNonce,
} from '../colony/protocol.mjs';
import { makeSignedRequest, TEST_PAY_TO } from '../cloudflare/colony/test/helpers.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agt-colony-ledger-'));
}

async function registerNode(ledger, { nodeId, parentId, name, keyPair, spawn, nowSec }) {
  const payload = {
    v: 1,
    type: 'register',
    nodeId,
    parentId,
    name,
    publicKey: keyPair.publicKey,
    apiBase: `https://colony.test/v1/nodes/${nodeId}`,
    services: [{ id: 'summarize', priceAgt: 5 }, { id: 'status', priceAgt: 0 }],
    spawn,
  };
  const signed = await makeSignedRequest({
    nodeId, privateKeyJwk: keyPair.privateKey, path: COLONY_PATHS.register, payload, nowSec,
  });
  return ledger.register({ payload: signed.payload, rawBody: signed.rawBody, headers: signed.headers, nowSec });
}

async function signedReceipts(ledger, { nodeId, keyPair, receipts, nowSec }) {
  const payload = { v: 1, type: 'receipts', nodeId, receipts };
  const signed = await makeSignedRequest({
    nodeId, privateKeyJwk: keyPair.privateKey, path: COLONY_PATHS.receipts, payload, nowSec,
  });
  return ledger.acceptReceipts({ payload: signed.payload, rawBody: signed.rawBody, headers: signed.headers, nowSec });
}

async function signedHeartbeat(ledger, { nodeId, keyPair, nowSec, nonce }) {
  const payload = { v: 1, type: 'heartbeat', nodeId, status: 'online', stats: { outbox: 0 } };
  const signed = await makeSignedRequest({
    nodeId, privateKeyJwk: keyPair.privateKey, path: COLONY_PATHS.heartbeat, payload, nowSec, nonce,
  });
  return ledger.heartbeat({ payload: signed.payload, rawBody: signed.rawBody, headers: signed.headers, nowSec });
}

function spawnFor(paymentRef, overrides = {}) {
  return {
    paymentRef,
    network: BASE_SEPOLIA,
    amountMicroUsdc: '2000000',
    payer: `0x${'34'.repeat(20)}`,
    asset: USDC_BY_NETWORK[BASE_SEPOLIA].asset,
    payTo: TEST_PAY_TO,
    ...overrides,
  };
}

test('root registration, paid child, split 70/30, limits and persistence', async () => {
  const dir = tmpDir();
  try {
    let now = 1_760_000_000_000;
    const ledger = new ColonyLedger({
      dataDir: dir, now: () => now,
      limits: { payTo: TEST_PAY_TO, asset: USDC_BY_NETWORK[BASE_SEPOLIA].asset },
    });
    const rootKey = await generateNodeKeypair();
    const childKey = await generateNodeKeypair();
    const nowSec = () => Math.floor(now / 1000);

    const root = await registerNode(ledger, {
      nodeId: 'root', parentId: null, name: 'root', keyPair: rootKey, spawn: null, nowSec: nowSec(),
    });
    assert.equal(root.created, true);
    assert.equal(root.node.id, 'root');
    assert.equal(root.account.agtMicro, '0');
    assert.equal(ledger.status().nodes, 1);

    const again = await registerNode(ledger, {
      nodeId: 'root', parentId: null, name: 'root', keyPair: rootKey, spawn: null, nowSec: nowSec(),
    });
    assert.equal(again.idempotent, true);
    assert.equal(ledger.status().nodes, 1);

    const otherRootKey = await generateNodeKeypair();
    await assert.rejects(
      registerNode(ledger, { nodeId: 'root', parentId: null, name: 'root', keyPair: otherRootKey, spawn: null, nowSec: nowSec() }),
      (e) => e.code === 'node_exists' || e.code === 'root_exists',
    );

    const badNetwork = await assert.rejects(
      registerNode(ledger, {
        nodeId: 'cf-bad', parentId: 'root', name: 'bad', keyPair: childKey,
        spawn: spawnFor('pay-bad', { network: 'eip155:1' }), nowSec: nowSec(),
      }),
      (e) => e.code === 'spawn_network_not_allowed',
    );
    void badNetwork;
    await assert.rejects(
      registerNode(ledger, {
        nodeId: 'cf-bad', parentId: 'root', name: 'bad', keyPair: childKey,
        spawn: spawnFor('pay-bad', { amountMicroUsdc: '1' }), nowSec: nowSec(),
      }),
      (e) => e.code === 'spawn_amount_mismatch',
    );

    const paymentRef = `0x${'ab'.repeat(32)}`;
    const child = await registerNode(ledger, {
      nodeId: 'cf-child', parentId: 'root', name: 'first-child', keyPair: childKey,
      spawn: spawnFor(paymentRef), nowSec: nowSec(),
    });
    assert.equal(child.created, true);
    assert.equal(child.node.parentId, 'root');
    assert.equal(child.node.depth, 1);
    assert.equal(ledger.getAccount('root').usdcMicro, '1400000');
    assert.equal(ledger.getAccount('colony:protocol').usdcMicro, '600000');
    assert.equal(ledger.getAccount('cf-child').agtMicro, '0');

    const childAgain = await registerNode(ledger, {
      nodeId: 'cf-child', parentId: 'root', name: 'first-child', keyPair: childKey,
      spawn: spawnFor(paymentRef), nowSec: nowSec(),
    });
    assert.equal(childAgain.idempotent, true);
    assert.equal(ledger.getAccount('root').usdcMicro, '1400000', 'idempotent retry does not credit twice');

    await assert.rejects(
      registerNode(ledger, {
        nodeId: 'cf-second', parentId: 'root', name: 'second', keyPair: await generateNodeKeypair(),
        spawn: spawnFor(`0x${'cd'.repeat(32)}`), nowSec: nowSec(),
      }),
      (e) => e.code === 'max_children' || e.code === 'max_nodes',
    );

    const replayPayment = await registerNode(ledger, {
      nodeId: 'cf-grand', parentId: 'cf-child', name: 'grand', keyPair: await generateNodeKeypair(),
      spawn: spawnFor(`0x${'ef'.repeat(32)}`), nowSec: nowSec(),
    }).catch((e) => e);
    assert.equal(replayPayment.code, 'max_depth');

    const hb = await signedHeartbeat(ledger, { nodeId: 'cf-child', keyPair: childKey, nowSec: nowSec() });
    assert.equal(hb.ok, true);
    assert.equal(hb.node.status, 'online');
    const replayNonce = randomNonce();
    await signedHeartbeat(ledger, { nodeId: 'cf-child', keyPair: childKey, nowSec: nowSec(), nonce: replayNonce });
    await assert.rejects(
      signedHeartbeat(ledger, { nodeId: 'cf-child', keyPair: childKey, nowSec: nowSec(), nonce: replayNonce }),
      (e) => e.code === 'nonce_replayed',
    );
    await assert.rejects(
      signedHeartbeat(ledger, { nodeId: 'cf-child', keyPair: rootKey, nowSec: nowSec() }),
      (e) => e.code === 'invalid_signature',
    );

    now += 6 * 60_000;
    assert.equal(ledger.getNode('cf-child').status, 'offline');

    const loaded = new ColonyLedger({
      dataDir: dir, now: () => now,
      limits: { payTo: TEST_PAY_TO, asset: USDC_BY_NETWORK[BASE_SEPOLIA].asset },
    });
    assert.equal(loaded.status().nodes, 2);
    assert.equal(loaded.getAccount('root').usdcMicro, '1400000');
    assert.equal(loaded.getAccount('colony:protocol').usdcMicro, '600000');
    assert.equal(loaded.getDirectory().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('receipts pay AGT only for a funded job; self-calls and duplicates earn zero', async () => {
  const dir = tmpDir();
  try {
    let now = 1_760_000_000_000;
    const ledger = new ColonyLedger({
      dataDir: dir, now: () => now,
      limits: {
        payTo: TEST_PAY_TO,
        asset: USDC_BY_NETWORK[BASE_SEPOLIA].asset,
        agtRewardBudgetMicro: (10n * MICRO_AGT).toString(),
      },
    });
    const rootKey = await generateNodeKeypair();
    const childKey = await generateNodeKeypair();
    const nowSec = () => Math.floor(now / 1000);
    await registerNode(ledger, { nodeId: 'root', parentId: null, name: 'root', keyPair: rootKey, spawn: null, nowSec: nowSec() });
    await registerNode(ledger, {
      nodeId: 'cf-child', parentId: 'root', name: 'child', keyPair: childKey,
      spawn: spawnFor(`0x${'11'.repeat(32)}`), nowSec: nowSec(),
    });

    const receipt = (id, jobId) => ({
      receiptId: id, task: 'summarize', units: 1, priceAgt: 5,
      resultHash: 'a'.repeat(64), ts: nowSec(), ...(jobId ? { jobId } : {}),
    });

    const selfCall = await signedReceipts(ledger, {
      nodeId: 'cf-child', keyPair: childKey, nowSec: nowSec(),
      receipts: [receipt('rcpt_self0001')],
    });
    assert.equal(selfCall.accepted.length, 1);
    assert.equal(selfCall.accepted[0].rewardAgtMicro, '0');
    assert.equal(ledger.getAccount('cf-child').agtMicro, '0', 'self-call gives no AGT');

    const job = ledger.createJob({
      payload: { jobId: 'job-1', nodeId: 'cf-child', task: 'summarize', rewardAgt: '5', paymentRef: 'job-payment-1' },
      nowMs: now,
    });
    assert.equal(job.created, true);
    assert.equal(job.job.status, 'funded');
    assert.equal(ledger.status().agtReservedMicro, '5000000000');

    const paid = await signedReceipts(ledger, {
      nodeId: 'cf-child', keyPair: childKey, nowSec: nowSec(),
      receipts: [receipt('rcpt_job00001', 'job-1')],
    });
    assert.equal(paid.accepted[0].rewardAgtMicro, '5000000000');
    assert.equal(ledger.getAccount('cf-child').agtMicro, '5000000000');
    assert.equal(paid.account.agtMicro, '5000000000');
    assert.equal(ledger.getJob('job-1').status, 'paid');
    assert.equal(ledger.status().agtRewardedMicro, '5000000000');

    const duplicate = await signedReceipts(ledger, {
      nodeId: 'cf-child', keyPair: childKey, nowSec: nowSec(),
      receipts: [receipt('rcpt_job00001', 'job-1')],
    });
    assert.equal(duplicate.accepted[0].duplicate, true);
    assert.equal(duplicate.accepted[0].rewardAgtMicro, '0');
    assert.equal(ledger.getAccount('cf-child').agtMicro, '5000000000');

    const reuse = await signedReceipts(ledger, {
      nodeId: 'cf-child', keyPair: childKey, nowSec: nowSec(),
      receipts: [receipt('rcpt_job00002', 'job-1')],
    });
    assert.equal(reuse.accepted.length, 0);
    assert.equal(reuse.rejected[0].error, 'job_not_funded');
    assert.equal(ledger.getAccount('cf-child').agtMicro, '5000000000');

    await assert.rejects(
      Promise.resolve().then(() => ledger.createJob({
        payload: { jobId: 'job-too-big', nodeId: 'cf-child', task: 'post_draft', rewardAgt: '6', paymentRef: 'job-payment-2' },
      })),
      (e) => e.code === 'reward_budget_exhausted',
    );
    assert.equal(ledger.getAccount('cf-child').agtMicro, '5000000000');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
