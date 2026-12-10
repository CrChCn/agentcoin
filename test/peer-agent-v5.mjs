/* Тесты peer agent v5: встроенная самопроверка и контракт /health. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from '../ops/peer-agent/peer-agent-prototype-v5.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ops', 'peer-agent', 'peer-agent-prototype-v5.mjs');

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
    const metrics = await (await fetch(base + '/metrics')).text();
    assert.match(metrics, /agentcoin_peer_facts_age_seconds \d+/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
