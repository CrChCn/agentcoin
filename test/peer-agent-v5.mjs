/* Тесты peer agent v5: встроенная самопроверка, контракт /health, приём сделок. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer as createHttpServer } from 'node:http';
import {
  createServer, signMessage, modelPaymentAllowed, findIncomingPayment, scanBlocksForPayment, heightForTime,
  loadFacts,
} from '../ops/peer-agent/peer-agent-prototype-v5.mjs';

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

test('v5: /deal закрыт без флага, открыт с подписанным артефактом', async () => {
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
    // Свой пир приходит с HMAC. Чужая нода секрета не знает: её артефакт
    // принимается открыто, но с обязательной проверкой подписей (strict).
    const unsigned = await fetch(on.base + '/deal', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(unsigned.status, 200);
    assert.equal(seen[0].strict, true);
    assert.equal(seen[0].payload, '{}');

    const ts = String(Date.now());
    const signed = await fetch(on.base + '/deal', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-peer-ts': ts, 'x-peer-signature': signMessage(secret, ts, body) },
      body,
    });
    assert.equal(signed.status, 200);
    const out = await signed.json();
    assert.equal(out.ok, true);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1], { artifact: { type: 'offer' }, payload: '{}', strict: true });

    // Битая подпись канала не превращается в анонимный запрос.
    const bad = await fetch(on.base + '/deal', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-peer-ts': ts, 'x-peer-signature': 'f'.repeat(64) },
      body,
    });
    assert.equal(bad.status, 401);
  } finally {
    await stop(on.server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v5: продавец находит оплату глубже 100 блоков — поиск по высоте, не по хвосту', async () => {
  const T0 = 1_796_900_000; // секунды эпохи, база часов цепи
  const STEP = 30;          // блок раз в 30 с
  const HEIGHT = 4000;
  const PAY_HEIGHT = 2000;  // оплата ~16.5 часов назад: вне потолка /blocks?n=100
  const address = 'AGT' + 'f'.repeat(40);
  const memo = 'peerpay:0123456789abcdef';
  const chain = [];
  for (let h = 0; h <= HEIGHT; h++) {
    chain.push({
      height: h,
      header: { timestamp: T0 + h * STEP },
      txs: h === PAY_HEIGHT
        ? [{ txid: 'a'.repeat(64), to: address, memo, amount: '0.01' }]
        : [],
    });
  }
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('content-type', 'application/json');
    if (url.pathname !== '/blocks') { res.statusCode = 404; return res.end('{"error":"not_found"}'); }
    if (url.searchParams.has('from')) {
      const from = Number(url.searchParams.get('from'));
      const limit = Math.min(Number(url.searchParams.get('limit') || 200), 1000);
      const page = chain.slice(from, from + limit);
      const next = from + page.length;
      res.end(JSON.stringify({ blocks: page, height: chain.length, from, count: page.length, next, more: next < chain.length }));
      return;
    }
    const n = Math.min(Number(url.searchParams.get('n') || 10), 100);
    res.end(JSON.stringify({ blocks: chain.slice(-n).reverse() }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const nodeUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    // Старый путь: потолок 100 блоков — оплату не видит.
    assert.equal(await findIncomingPayment({ nodeUrl, address, memo }), null);

    // Высота по времени находится бинарным поиском по header.timestamp.
    const sinceSec = T0 + PAY_HEIGHT * STEP;
    assert.equal(await heightForTime({ nodeUrl, tsSec: sinceSec }), PAY_HEIGHT);

    // Новый путь: окно от времени оплаты, а не от вершины.
    const found = await findIncomingPayment({ nodeUrl, address, memo, sinceSec });
    assert.ok(found, 'перевод глубже 100 блоков обязан находиться');
    assert.equal(found.height, PAY_HEIGHT);
    assert.equal(found.txid, 'a'.repeat(64));

    // Потолок самого скана работает: при бюджете меньше глубины поиск честно пуст.
    assert.equal(await scanBlocksForPayment({ nodeUrl, address, memo, from: 0, maxBlocks: 1000 }), null);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('v5: пустой chainValid в /health добирается из /life', async () => {
  const calls = [];
  const mock = (body) => ({ ok: true, status: 200, async json() { return body; } });
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/health')) return mock({ ok: true, service: 'agt-node', blocks: 12, tipAgeSec: 4, chainValid: null });
    if (url.endsWith('/life')) return mock({ ok: true, blocks: 12, tipAgeSec: 4, chainValid: true });
    return { ok: false, status: 404, async json() { return {}; } };
  };
  const facts = await loadFacts({ nodeUrl: 'http://node', fetchImpl });
  assert.equal(facts.chainValid, true);
  assert.equal(facts.blocks, 12);
  assert.equal(facts.tipAgeSec, 4);
  assert.equal(calls.filter((u) => u.endsWith('/life')).length, 1);

  // /health уже дал булев ответ: лишний /life не нужен
  const calls2 = [];
  const fetch2 = async (url) => {
    calls2.push(url);
    if (url.endsWith('/health')) return mock({ blocks: 12, tipAgeSec: 4, chainValid: false });
    return { ok: false, status: 404, async json() { return {}; } };
  };
  const second = await loadFacts({ nodeUrl: 'http://node', fetchImpl: fetch2 });
  assert.equal(second.chainValid, false);
  assert.equal(calls2.some((u) => u.endsWith('/life')), false);

  // /life молчит: остаётся null, без выдумки и без падения
  const fetch3 = async (url) => {
    if (url.endsWith('/health')) return mock({ blocks: 12, chainValid: null });
    throw new Error('node_down');
  };
  const third = await loadFacts({ nodeUrl: 'http://node', fetchImpl: fetch3 });
  assert.equal(third.chainValid, null);
});
