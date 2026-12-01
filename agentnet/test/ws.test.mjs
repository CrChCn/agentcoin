'use strict';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mineNext, mineMany, coinbaseTx } from '../src/mine.mjs';
import { waitFor } from '../src/util.mjs';
import {
  classifyPeerEntry, decodeWsFrames, encodeWsFrame, startWsAcceptBridge,
  startWsDialBridge, wsAcceptKey, wsConnect, wsListen,
} from '../src/ws.mjs';
import { cleanupAll, makeNetworkId, startTestNode, tempDir } from './helpers.mjs';

after(cleanupAll);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('ws: кадры, accept-key и классификация peer-строк', () => {
  assert.equal(wsAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');

  const masked = encodeWsFrame(Buffer.from('hello'), { opcode: 0x2, mask: true });
  assert.equal(masked[1] & 0x80, 0x80, 'клиентский кадр маскирован');
  const parsed = decodeWsFrames(masked);
  assert.equal(parsed.frames.length, 1);
  assert.equal(parsed.frames[0].payload.toString(), 'hello');

  const big = Buffer.alloc(70000, 7);
  const roundTrip = decodeWsFrames(encodeWsFrame(big, { mask: true }));
  assert.equal(roundTrip.frames[0].payload.length, 70000, '64-битная длина');

  const split = Buffer.concat([encodeWsFrame(Buffer.from('ab')), encodeWsFrame(Buffer.from('cd'))]);
  const two = decodeWsFrames(split.subarray(0, 3));
  assert.equal(two.frames.length, 0, 'неполный кадр ждёт продолжения');
  assert.equal(two.rest.length, 3);

  assert.deepEqual(classifyPeerEntry('wss://node1.agentcoin.work/p2p'), { kind: 'ws', value: 'wss://node1.agentcoin.work/p2p' });
  assert.deepEqual(classifyPeerEntry('203.0.113.10:19444'), { kind: 'tcp', value: '203.0.113.10:19444' });
  assert.equal(classifyPeerEntry('   '), null);
});

test('ws: эхо байтов через мост dial→accept', async () => {
  const target = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])));
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetPort = target.address().port;
  const acceptPort = await freePort();
  const accept = await startWsAcceptBridge({
    host: '127.0.0.1', port: acceptPort, path: '/p2p', target: { host: '127.0.0.1', port: targetPort },
  });
  const dial = await startWsDialBridge({ url: `ws://127.0.0.1:${acceptPort}/p2p`, host: '127.0.0.1', port: 0 });
  try {
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: dial.host, port: dial.port });
      const timer = setTimeout(() => reject(new Error('echo timeout')), 5000);
      socket.once('connect', () => socket.write(Buffer.from('ping')));
      socket.once('data', (chunk) => { clearTimeout(timer); socket.destroy(); resolve(chunk.toString()); });
      socket.once('error', (e) => { clearTimeout(timer); reject(e); });
    });
    assert.equal(reply, 'echo:ping');
  } finally {
    await dial.close();
    await accept.close();
    await new Promise((resolve) => target.close(() => resolve()));
  }
});

test('ws: неверный путь и обычный HTTP на WS-порту отклоняются', async () => {
  const port = await freePort();
  const listener = await wsListen({ host: '127.0.0.1', port, path: '/p2p' });
  try {
    await assert.rejects(() => wsConnect(`ws://127.0.0.1:${port}/nope`, { timeoutMs: 3000 }), /ws_upgrade_rejected/);
    const res = await fetch(`http://127.0.0.1:${port}/p2p`);
    assert.equal(res.status, 426);
  } finally {
    await listener.close();
  }
});

test('ws: нода гостя за NAT получает пира и растит высоту через мост', async (t) => {
  const networkId = makeNetworkId('wsnet');
  const nodes = [];
  let accept = null;
  let dial = null;
  try {
    // Публичная нода: настоящая цепь, TCP-P2P на loopback.
    const producer = await startTestNode({ dir: tempDir('ws-producer'), networkId, port: 0 });
    nodes.push(producer);
    await new Promise((r) => setTimeout(r, 20));
    mineMany(producer.chain, 4, { txs: [coinbaseTx('ws-genesis-branch')] });

    // Публичная сторона моста: WS → TCP-P2P производителя.
    const acceptPort = await freePort();
    accept = await startWsAcceptBridge({
      host: '127.0.0.1', port: acceptPort, path: '/p2p',
      target: { host: '127.0.0.1', port: producer.listenPort },
    });

    // Гость: никакого прямого TCP-доступа к producer.listenPort — единственный
    // seed это локальный адрес моста, который ходит наружу по WS.
    dial = await startWsDialBridge({ url: `ws://127.0.0.1:${acceptPort}/p2p`, host: '127.0.0.1', port: 0 });

    const guest = await startTestNode({
      dir: tempDir('ws-guest'), networkId, port: 0, seeds: [`${dial.host}:${dial.port}`],
    });
    nodes.push(guest);
    assert.equal(guest.chain.height, 0, 'гость стартует пустым');

    await waitFor(() => guest.snapshot().peers.total > 0, { timeoutMs: 15000, label: 'ws peer appeared' });
    const peerInfo = guest.snapshot();
    assert.equal(peerInfo.peers.total, 1);
    assert.equal(peerInfo.peers.outbound, 1, 'соединение исходящее — типичный NAT-гость');
    assert.equal(peerInfo.inboundPeers, 0);
    assert.equal(guest.sessions.size, 1);

    await waitFor(() => guest.chain.height >= 4, { timeoutMs: 20000, label: 'height grew over ws' });
    assert.equal(guest.chain.height, producer.chain.height);
    assert.equal(guest.chain.tip.hash, producer.chain.tip.hash, 'через мост приехал тот же tip');

    // Новый блок у производителя доезжает до гостя поверх того же туннеля.
    const before = guest.chain.height;
    mineNext(producer.chain, { txs: [coinbaseTx('ws-second-block')] });
    producer.broadcastAnnouncement();
    await waitFor(() => guest.chain.height > before, { timeoutMs: 20000, label: 'ws live block' });
    assert.equal(guest.chain.tip.hash, producer.chain.tip.hash);
  } finally {
    for (const node of nodes) await node.stop('test').catch(() => {});
    if (dial) await dial.close().catch(() => {});
    if (accept) await accept.close().catch(() => {});
  }
});
