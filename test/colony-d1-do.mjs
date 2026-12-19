import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createD1Store } from '../cloudflare/colony/src/d1-store.mjs';
import { ColonyNode } from '../cloudflare/colony/src/node-do.mjs';
import {
  COLONY_PATHS,
  generateNodeKeypair,
  defaultServices,
  randomNonce,
  sha256Hex,
} from '../colony/protocol.mjs';
import { createFakeAi, startNode1, TEST_ENROLL_TOKEN } from '../cloudflare/colony/test/helpers.mjs';

class SqliteD1 {
  constructor(db) { this.db = db; }
  prepare(sql) {
    const db = this.db;
    const statement = (args) => ({
      async first() {
        const row = db.prepare(sql).get(...args);
        return row || null;
      },
      async all() {
        return { results: db.prepare(sql).all(...args) };
      },
      async run() {
        db.prepare(sql).run(...args);
        return { success: true };
      },
      bind(...next) { return statement(next); },
    });
    return statement([]);
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try {
      for (const statement of statements) await statement.run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return [];
  }
}

class FakeStorage {
  constructor() { this.map = new Map(); this.alarm = null; }
  async get(key) { return this.map.get(key); }
  async put(key, value) { this.map.set(key, structuredClone(value)); }
  async getAlarm() { return this.alarm; }
  async setAlarm(at) { this.alarm = at; }
}

class FakeCtx {
  constructor() { this.storage = new FakeStorage(); }
  blockConcurrencyWhile(fn) { return fn(); }
}

test('D1 store: real SQL migration, spawn lock, payment replay, node activation and limits', async () => {
  const db = new DatabaseSync(':memory:');
  const migration = fs.readFileSync(new URL('../cloudflare/colony/migrations/0001_init.sql', import.meta.url), 'utf8');
  db.exec(migration);
  const store = createD1Store(new SqliteD1(db));
  const keyPair = await generateNodeKeypair();
  const createdAt = 1_760_000_000_000;
  const root = {
    id: 'root', parentId: null, depth: 0, name: 'root', publicKey: keyPair.publicKey,
    apiBase: 'https://colony.test/v1/nodes/root', status: 'online', createdAt, lastSeenAt: createdAt,
    services: defaultServices(),
  };
  await store.insertNode(root);
  assert.equal(await store.countNodes(), 1);
  assert.deepEqual((await store.getNode('root')).publicKey, keyPair.publicKey);
  await assert.rejects(store.insertNode(root), (e) => e.code === 'node_exists');

  const limits = { parentId: 'root', parentDepth: 0, nowMs: createdAt, ttlMs: 900_000, maxNodes: 2, maxChildren: 1, maxDepth: 1 };
  const first = await store.reserveSpawn({ ...limits, reservationId: 'rsv-1' });
  assert.equal(first.ok, true);
  const locked = await store.reserveSpawn({ ...limits, reservationId: 'rsv-2' });
  assert.equal(locked.ok, false);
  assert.equal(locked.reason, 'spawn_in_progress');
  await store.releaseSpawn('rsv-1');
  const second = await store.reserveSpawn({ ...limits, reservationId: 'rsv-2' });
  assert.equal(second.ok, true);

  await store.recordPayment({
    paymentRef: 'tx-1', network: 'eip155:84532', amountMicro: '2000000', payer: `0x${'34'.repeat(20)}`,
    nodeId: 'cf-child', status: 'pending', createdAt,
  });
  await assert.rejects(store.recordPayment({
    paymentRef: 'tx-1', network: 'eip155:84532', amountMicro: '2000000', payer: null,
    nodeId: 'cf-child', status: 'pending', createdAt,
  }), (e) => e.code === 'payment_replayed');

  const child = {
    id: 'cf-child', parentId: 'root', depth: 1, name: 'first-child', publicKey: keyPair.publicKey,
    apiBase: 'https://colony.test/v1/nodes/cf-child', status: 'online', createdAt, lastSeenAt: createdAt,
    services: defaultServices(),
  };
  await store.activateSpawn({ node: child, reservationId: 'rsv-2', paymentRef: 'tx-1' });
  assert.equal(await store.countNodes(), 2);
  assert.equal((await store.getPayment('tx-1')).status, 'active');
  assert.equal((await store.listNodes()).length, 2);
  assert.equal((await store.countChildren('root')), 1);

  const noNodes = await store.reserveSpawn({ ...limits, parentDepth: 0, reservationId: 'rsv-3' });
  assert.equal(noNodes.ok, false);
  assert.equal(noNodes.reason, 'max_nodes');
  const tooDeep = await store.reserveSpawn({ ...limits, parentId: 'cf-child', parentDepth: 1, reservationId: 'rsv-4' });
  assert.equal(tooDeep.ok, false);
  assert.equal(tooDeep.reason, 'max_depth');

  const expired = await store.reserveSpawn({ ...limits, parentId: 'root', parentDepth: 0, reservationId: 'rsv-5', nowMs: createdAt + 1_000_000, ttlMs: 1000 });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'max_nodes');
  db.close();
});

test('Durable Object class: init, persist, sign, AI work, node1 register and receipt flush', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-colony-do-'));
  const node1 = await startNode1({ dataDir: dir });
  t.after(async () => {
    await node1.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ai = createFakeAi({ reply: 'Ответ из Durable Object.' });
  const ctx = new FakeCtx();
  const env = { AI: ai.binding, COLONY_AI_MODEL: 'test-model', NODE1_BASE: node1.url };
  const node = new ColonyNode(ctx, env);
  const apiKey = 'secret-api-key';
  const apiKeyHash = await sha256Hex(apiKey);
  const init = await node.init({
    nodeId: 'root', parentId: null, name: 'root', depth: 0, apiKeyHash,
    services: defaultServices(), createdAt: 1_760_000_000_000,
    config: { heartbeatSec: 60, workPerMinute: 10, workPerDay: 200, aiDailyCalls: 200, maxInputChars: 4000, maxOutputChars: 2000, aiMaxTokens: 200, aiTimeoutMs: 8000, receiptsPerBatch: 20, maxReceiptsOutbox: 100, authFailuresPerMinute: 10, authBlockSec: 300 },
  });
  assert.equal(init.ok, true);
  assert.equal(init.publicKey.kty, 'EC');
  assert.equal(ctx.storage.alarm > Date.now(), true);
  const initAgain = await node.init({ nodeId: 'root' });
  assert.equal(initAgain.exists, true);

  const nowSec = Math.floor(Date.now() / 1000);
  const nonce = randomNonce();
  const payload = {
    v: 1, type: 'register', nodeId: 'root', parentId: null, name: 'root',
    publicKey: init.publicKey, apiBase: 'https://colony.test/v1/nodes/root',
    services: defaultServices(), spawn: null, ts: nowSec, nonce,
  };
  const body = JSON.stringify(payload);
  const signature = await node.signRequest({ method: 'POST', path: COLONY_PATHS.register, body, ts: nowSec, nonce });
  const registerRes = await fetch(`${node1.url}${COLONY_PATHS.register}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-colony-enroll': TEST_ENROLL_TOKEN,
      'x-colony-node': 'root',
      'x-colony-ts': String(nowSec),
      'x-colony-nonce': nonce,
      'x-colony-sig': signature,
    },
    body,
  });
  assert.equal(registerRes.status, 201, await registerRes.clone().text());

  const work = await node.work({
    apiKeyHash,
    body: { task: 'summarize', input: { text: 'Текст для Durable Object.' } },
    nowMs: Date.now(),
  });
  assert.equal(work.ok, true, JSON.stringify(work));
  assert.equal(work.result, 'Ответ из Durable Object.');
  assert.equal(work.usage.priceAgt, 5);
  assert.equal(ai.calls(), 1);
  assert.equal(ctx.storage.map.get('state').receiptsOutbox.length, 1);

  const flush = await node.flushReceipts();
  assert.equal(flush.ok, true, JSON.stringify(flush));
  assert.equal(flush.receiptsAccepted, 1);
  assert.equal(node1.ledger.status().receipts, 1);
  assert.equal(node1.ledger.getAccount('root').agtMicro, '0');

  const restored = new ColonyNode(ctx, env);
  const restoredPublic = await restored.getPublic('https://colony.test/v1/nodes/root');
  assert.equal(restoredPublic.publicKey.x, init.publicKey.x);
  assert.equal((await restored.work({ apiKeyHash: await sha256Hex('wrong'), body: { task: 'status' }, nowMs: Date.now() })).code, 'invalid_api_key');
});
