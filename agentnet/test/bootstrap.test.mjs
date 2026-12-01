'use strict';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { BootstrapLoop, endpointOfNode, fetchRegistry } from '../src/bootstrap-client.mjs';
import { buildAnnouncement } from '../src/registration.mjs';
import { ephemeralIdentity } from '../src/identity.mjs';
import { coinbaseTx, mineMany } from '../src/mine.mjs';
import { waitFor } from '../src/util.mjs';
import { cleanupAll, makeNetworkId, startTestNode, tempDir } from './helpers.mjs';

after(cleanupAll);

test('bootstrap: адреса из реестра разбираются, включая ws/wss и presence-only', () => {
  assert.deepEqual(
    endpointOfNode({ endpoint: { host: '203.0.113.10', port: 19444, scheme: 'tcp' } }),
    { kind: 'tcp', host: '203.0.113.10', port: 19444 },
  );
  assert.deepEqual(
    endpointOfNode({ endpoint: { host: 'node1.agentcoin.work', port: 443, scheme: 'wss', path: '/p2p' } }),
    { kind: 'ws', url: 'wss://node1.agentcoin.work:443/p2p' },
  );
  assert.equal(endpointOfNode({ endpoint: null }), null, 'presence-only без адреса');
  assert.equal(endpointOfNode({}), null);
});

test('bootstrap: цикл читает реестр, отдаёт адреса и публикует объявление', async () => {
  const identity = ephemeralIdentity();
  const calls = [];
  const fakeFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if ((opts.method || 'GET') === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          nodes: [
            { nodeId: 'agt1' + 'a'.repeat(32), endpoint: { host: '203.0.113.10', port: 19444, scheme: 'tcp' }, height: 10 },
            { nodeId: 'agt1' + 'b'.repeat(32), endpoint: { host: 'relay.example', port: 443, scheme: 'wss', path: '/p2p' }, height: 11 },
            { nodeId: 'agt1' + 'c'.repeat(32), endpoint: null, height: 9 },
          ],
        }),
      };
    }
    return { ok: true, status: 202, json: async () => ({ ok: true }) };
  };
  const seen = [];
  const loop = new BootstrapLoop({
    urls: ['https://node.example'],
    intervalMs: 60000,
    announce: true,
    buildAnnouncement: () => buildAnnouncement(identity, { networkId: 'net', endpoint: null }),
    onPeer: async (addr) => { seen.push(addr); return true; },
    fetchImpl: fakeFetch,
  });
  await loop.tick();
  assert.equal(seen.length, 2, 'presence-only запись не превращается в dial');
  assert.equal(seen[0].kind, 'tcp');
  assert.equal(seen[1].kind, 'ws');
  assert.equal(seen[1].url, 'wss://relay.example:443/p2p');
  assert.ok(calls.some((c) => c.url === 'https://node.example/registry' && c.method === 'GET'));
  assert.ok(calls.some((c) => c.url === 'https://node.example/register' && c.method === 'POST'));
  assert.equal(loop.snapshot().dialed, 2);
  assert.equal(loop.snapshot().announced, 1);

  const dead = new BootstrapLoop({ urls: ['http://127.0.0.1:1'], fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  const state = await dead.tick();
  assert.equal(state.discovered, 0);
  assert.ok(state.lastError.includes('ECONNREFUSED'));
});

test('bootstrap: нода с одной ссылкой сама находит сеть и синхронизируется', async () => {
  const networkId = makeNetworkId('bootnet');
  const nodes = [];
  try {
    const seed = await startTestNode({ dir: tempDir('boot-seed'), networkId });
    mineMany(seed.chain, 4, { txs: [coinbaseTx('boot-branch')] });
    nodes.push(seed);

    // Гость не знает ни одного адреса: только ссылка на узел сети.
    const guest = await startTestNode({
      dir: tempDir('boot-guest'),
      networkId,
      bootstrap: { urls: [`http://127.0.0.1:${seed.apiPort}`], intervalMs: 5000, announce: true },
    });
    nodes.push(guest);

    await waitFor(() => guest.snapshot().peers.total > 0, { timeoutMs: 20000, label: 'bootstrap peer' });
    await waitFor(() => guest.chain.height === seed.chain.height, { timeoutMs: 20000, label: 'bootstrap sync' });
    assert.equal(guest.chain.tip.hash, seed.chain.tip.hash);

    // Гость без публичного адреса объявил себя: сеть его видит (presence-only).
    await waitFor(() => seed.registry.snapshot().size >= 1, { timeoutMs: 15000, label: 'guest announced' });
    // Объявление обновляется после синхронизации — в реестре свежая высота.
    await waitFor(() => seed.registry.get(guest.id)?.height === seed.chain.height, {
      timeoutMs: 20000, label: 'registry height fresh',
    });
    const reg = await (await fetch(`http://127.0.0.1:${seed.apiPort}/registry`)).json();
    const mine = reg.nodes.find((n) => n.nodeId === guest.id);
    assert.ok(mine, 'нода гостя в реестре');
    assert.equal(mine.endpoint, null);
    assert.equal(mine.height, seed.chain.height);

    // /seeds отдаёт только адреса, по которым можно идти
    const seeds = await (await fetch(`http://127.0.0.1:${seed.apiPort}/seeds`)).json();
    assert.equal(seeds.nodes.length, 1, 'выдаётся только реальный адрес входа');
    assert.equal(seeds.nodes[0].nodeId, seed.id);
    assert.ok(!seeds.nodes.some((n) => n.nodeId === guest.id), 'presence-only нода не становится сидом');
    assert.deepEqual(guest.snapshot().bootstrap.urls, [`http://127.0.0.1:${seed.apiPort}`]);
  } finally {
    for (const node of nodes) await node.stop('test').catch(() => {});
  }
});
