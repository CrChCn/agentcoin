/* Тесты peer agent v5: встроенная самопроверка, контракт /health, приём сделок. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, signMessage, modelPaymentAllowed } from '../ops/peer-agent/peer-agent-prototype-v5.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ops', 'peer-agent', 'peer-agent-prototype-v5.mjs');

test('v5: модель не платит пиру в обход квитанции, пока сделки включены', () => {
  const peer = 'AGT' + 'a'.repeat(40);
  const other = 'AGT' + 'b'.repeat(40);
  const dealPeers = [{ address: peer, url: 'http://127.0.0.1:9361' }];
  assert.deepEqual(modelPaymentAllowed({ recipient: peer, dealsOn: true, dealPeers }),
    { allowed: false, reason: 'deal_payments_require_receipt' });
  assert.deepEqual(modelPaymentAllowed({ recipient: other, dealsOn: true, dealPeers }), { allowed: true });
  assert.deepEqual(modelPaymentAllowed({ recipient: peer, dealsOn: false, dealPeers }), { allowed: true });
});

test('v5: встроенная самопроверка проходит без сети', () => {
  const r = spawnSync(process.execPath, [script, '--self-test'], { encoding: 'utf8', timeout: 180_000 });
  assert.equal(r.status, 0, (r.stderr || '').slice(-1500));
  assert.match(r.stdout, /PASS:/);
});

test('v5: /health отдаёт возраст фактов и метрику facts_age', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-peer-v5-'));
  const facts = {
    blocks: 12, chainValid: true, tipAgeSec: 3, model: 'qwen2.5:1.5b',
    at: new Date(Date.now() - 42_000).toISOString(),
  };
  const server = createServer({
    name: 'self-test', secret: '', allowUnsigned: false, adminToken: '',
    listenHost: '127.0.0.1',
    inbox: path.join(dir, 'inbox.jsonl'),
    receivedIdsFile: path.join(dir, 'ids.jsonl'),
    jobsFile: path.join(dir, 'jobs.jsonl'),
    getMemory: () => ({ ticks: 7, address: 'AGT-test' }),
    getFacts: () => facts,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.blocks, 12);
    assert.equal(health.chainValid, true);
    assert.ok(health.factsAgeSec >= 40 && health.factsAgeSec <= 60, `factsAgeSec=${health.factsAgeSec}`);
    assert.equal(health.dealsOn, false);
    const metrics = await (await fetch(base + '/metrics')).text();
    assert.match(metrics, /agentcoin_peer_facts_age_seconds \d+/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v5: /deal закрыт без флага и без подписи', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-peer-deal-'));
  const secret = 'k'.repeat(32);
  const seen = [];
  const lane = {
    ingest(input) {
      seen.push(input);
      return { ok: true, type: 'offer', dealId: 'a'.repeat(32), status: 'offered' };
    },
  };
  const options = {
    name: 'self-test', secret, allowUnsigned: false, adminToken: '', listenHost: '127.0.0.1',
    inbox: path.join(dir, 'inbox.jsonl'),
    receivedIdsFile: path.join(dir, 'ids.jsonl'),
    jobsFile: path.join(dir, 'jobs.jsonl'),
    getMemory: () => ({ ticks: 1, address: 'AGT-test' }),
    getFacts: () => ({}),
    getLane: () => lane,
  };
  const body = JSON.stringify({ artifact: { type: 'offer' }, payload: '{}' });

  async function start(opts) {
    const server = createServer(opts);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  }
  async function stop(server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  const off = await start({ ...options, dealsOn: false });
  try {
    const r = await fetch(off.base + '/deal', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(r.status, 404);
  } finally { await stop(off.server); }

  const on = await start({ ...options, dealsOn: true });
  try {
    const unsigned = await fetch(on.base + '/deal', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(unsigned.status, 401);

    const ts = String(Date.now());
    const signed = await fetch(on.base + '/deal', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-peer-ts': ts, 'x-peer-signature': signMessage(secret, ts, body) },
      body,
    });
    assert.equal(signed.status, 200);
    const out = await signed.json();
    assert.equal(out.ok, true);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], { artifact: { type: 'offer' }, payload: '{}' });
  } finally {
    await stop(on.server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
