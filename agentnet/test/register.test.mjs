'use strict';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { buildAnnouncement, parseAnnounceEndpoint, verifyAnnouncement } from '../src/registration.mjs';
import { ephemeralIdentity } from '../src/identity.mjs';
import { coinbaseTx, mineMany } from '../src/mine.mjs';
import { waitFor } from '../src/util.mjs';
import { cleanupAll, makeNetworkId, startTestNode, tempDir } from './helpers.mjs';

after(cleanupAll);

async function register(node, doc) {
  const res = await fetch(`http://127.0.0.1:${node.apiPort}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(doc),
  });
  return { status: res.status, doc: await res.json() };
}

test('register: endpoint разбирается и приватные адреса по умолчанию запрещены', () => {
  assert.deepEqual(
    parseAnnounceEndpoint('203.0.113.10:19444').endpoint,
    { host: '203.0.113.10', port: 19444, scheme: 'tcp', path: null },
  );
  assert.equal(parseAnnounceEndpoint('wss://node1.agentcoin.work/p2p').endpoint.scheme, 'wss');
  assert.equal(parseAnnounceEndpoint('wss://node1.agentcoin.work/p2p').endpoint.port, 443);
  assert.equal(parseAnnounceEndpoint('127.0.0.1:19444').reason, 'endpoint_private_not_allowed');
  assert.equal(parseAnnounceEndpoint('127.0.0.1:19444', { allowPrivate: true }).ok, true);
  assert.equal(parseAnnounceEndpoint('10.0.0.5:19444').ok, false);
  assert.equal(parseAnnounceEndpoint('203.0.113.10:0').reason, 'endpoint_bad_port');
});

test('register: подпись, сеть и TTL проверяются', () => {
  const id = ephemeralIdentity();
  const networkId = 'reg-unit';
  const doc = buildAnnouncement(id, {
    networkId, height: 5, tipHash: 'a'.repeat(64), endpoint: '203.0.113.10:19444',
  });
  assert.equal(verifyAnnouncement(doc, { networkId }).ok, true);

  const tampered = JSON.parse(JSON.stringify(doc));
  tampered.payload.height = 6;
  assert.equal(verifyAnnouncement(tampered, { networkId }).reason, 'bad_signature');

  assert.equal(verifyAnnouncement(doc, { networkId: 'other' }).reason, 'network_mismatch');

  const stale = buildAnnouncement(id, {
    networkId, endpoint: '203.0.113.10:19444', now: Date.now() - 3600_000, ttlMs: 1000,
  });
  assert.equal(['expired', 'too_old'].includes(verifyAnnouncement(stale, { networkId }).reason), true);
});

test('register: сторонняя нода принимается автоматически и синхронизируется', async () => {
  const networkId = makeNetworkId('regnet');
  const nodes = [];
  try {
    const acceptor = await startTestNode({ dir: tempDir('reg-acceptor'), networkId, registry: { allowPrivate: true } });
    mineMany(acceptor.chain, 3, { txs: [coinbaseTx('reg-branch')] });
    const guest = await startTestNode({ dir: tempDir('reg-guest'), networkId });
    nodes.push(acceptor, guest);

    const doc = buildAnnouncement(guest.identity, {
      networkId,
      height: guest.chain.height,
      tipHash: guest.chain.tip ? guest.chain.tip.hash : null,
      endpoint: { host: '127.0.0.1', port: guest.listenPort, scheme: 'tcp' },
    });

    const first = await register(acceptor, doc);
    assert.equal(first.status, 202, JSON.stringify(first.doc));
    assert.equal(first.doc.ok, true);
    assert.equal(first.doc.accepted.nodeId, guest.id);
    assert.equal(first.doc.dial, 'dialing', 'принимающая нода сама подключилась');

    await waitFor(() => acceptor.snapshot().peers.total >= 1, { timeoutMs: 15000, label: 'accept peer' });
    await waitFor(() => guest.chain.height === acceptor.chain.height, { timeoutMs: 20000, label: 'guest synced' });
    assert.equal(guest.chain.tip.hash, acceptor.chain.tip.hash);

    // повтор того же документа — replay, запись не дублируется
    const replay = await register(acceptor, doc);
    assert.equal(replay.status, 400);
    assert.equal(replay.doc.reason, 'replay');

    // повторное объявление с новым messageId обновляет запись, а не плодит её
    const again = await register(acceptor, buildAnnouncement(guest.identity, {
      networkId,
      height: guest.chain.height,
      endpoint: { host: '127.0.0.1', port: guest.listenPort, scheme: 'tcp' },
    }));
    assert.equal(again.status, 202);
    assert.equal(again.doc.accepted.isNew, false);

    const regRes = await fetch(`http://127.0.0.1:${acceptor.apiPort}/registry`);
    const reg = await regRes.json();
    assert.equal(reg.nodes.length, 1, 'в реестре одна нода');
    assert.equal(reg.nodes[0].nodeId, guest.id);
    assert.equal(reg.nodes[0].height, acceptor.chain.height);
    assert.ok(!('pubkey' in reg.nodes[0]), 'ключ не публикуется');
    assert.equal(reg.self.nodeId, acceptor.id);

    const info = await (await fetch(`http://127.0.0.1:${acceptor.apiPort}/info`)).json();
    assert.equal(info.registry.size, 1);
    assert.ok(info.registry.accepted >= 2);
  } finally {
    for (const node of nodes) await node.stop('test').catch(() => {});
  }
});

test('register: чужая сеть, приватный адрес и мусор отклоняются', async () => {
  const networkId = makeNetworkId('regdeny');
  const nodes = [];
  try {
    const strict = await startTestNode({
      dir: tempDir('reg-strict'), networkId, registry: { allowPrivate: false },
    });
    nodes.push(strict);
    const stranger = ephemeralIdentity();

    const foreign = await register(strict, buildAnnouncement(stranger, {
      networkId: 'someone-else', endpoint: '203.0.113.10:19444',
    }));
    assert.equal(foreign.status, 400);
    assert.equal(foreign.doc.reason, 'network_mismatch');

    assert.equal((await register(strict, { type: 'TX', payload: {} })).doc.reason, 'wrong_type');

    const privateEp = await register(strict, buildAnnouncement(stranger, {
      networkId, endpoint: '127.0.0.1:19444',
    }));
    assert.equal(privateEp.status, 400);
    assert.equal(privateEp.doc.reason, 'endpoint_private_not_allowed');
    assert.equal(strict.registry.snapshot().size, 0, 'реестр пуст после отказов');
  } finally {
    for (const node of nodes) await node.stop('test').catch(() => {});
  }
});
