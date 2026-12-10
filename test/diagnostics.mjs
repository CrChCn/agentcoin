/* Тесты диагностического снимка (ТЗ 2026-12-10, этап 2). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Blockchain, computeBlockHash, chainWork } from '../core.mjs';
import { buildDiagnostics, DIAGNOSTICS_SCHEMA } from '../diagnostics.mjs';

function tempChain() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-diag-'));
  const bc = new Blockchain(dir);
  return { dir, bc };
}

test('снимок берёт genesis и тип из цепи', () => {
  const { dir, bc } = tempChain();
  try {
    const d = buildDiagnostics({ chain: bc.chain, now: 1790000000000 });
    assert.equal(d.schema, DIAGNOSTICS_SCHEMA);
    assert.equal(d.chainId, 'AGENTCOIN');
    assert.equal(d.genesisHash, computeBlockHash(bc.chain[0].header));
    assert.equal(d.tipHeight, bc.chain.length - 1);
    assert.equal(d.tipHash, bc.chain[bc.chain.length - 1].hash);
    assert.equal(d.chainWork, chainWork(bc.chain).toString());
    assert.ok(BigInt(d.chainWork) > 0n);
    assert.equal(d.now, 1790000000000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('считает пиров и очередь, не выдумывает числа', () => {
  const { dir, bc } = tempChain();
  try {
    const d = buildDiagnostics({
      chain: bc.chain,
      peers: { peer_count: 5, inbound: 2, outbound: 3, subnetsOk: false },
      queue: { waiting: 2, onDuty: 1, head: 'AGT' + 'a'.repeat(40), oldestOnDutyMs: 60000 },
      uptimeSec: 120,
      runtime: 'node test',
    });
    assert.equal(d.peerCount, 5);
    assert.deepEqual(d.peers, { inbound: 2, outbound: 3, subnetsOk: false });
    assert.equal(d.queue.waiting, 2);
    assert.equal(d.queue.onDuty, 1);
    assert.equal(d.queue.oldestOnDutyMs, 60000);
    assert.equal(d.uptimeSec, 120);
    assert.equal(d.runtime, 'node test');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('без цепи снимок пустой, но без падения', () => {
  const d = buildDiagnostics({});
  assert.equal(d.genesisHash, null);
  assert.equal(d.tipHeight, null);
  assert.equal(d.tipHash, null);
  assert.equal(d.chainWork, '0');
  assert.equal(d.peerCount, 0);
  assert.equal(d.queue.waiting, 0);
});

test('снимок не меняет цепь', () => {
  const { dir, bc } = tempChain();
  try {
    const before = JSON.stringify(bc.chain);
    buildDiagnostics({ chain: bc.chain, peers: { inbound: 1, outbound: 0 }, queue: { waiting: 3, onDuty: 0 } });
    assert.equal(JSON.stringify(bc.chain), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
