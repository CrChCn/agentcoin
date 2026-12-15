// wagt-engine.test.mjs — проверка, что один txHash не принимается дважды при одновременных запросах.
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TX1 = '0x' + '11'.repeat(32);
const TX2 = '0x' + '22'.repeat(32);
const WAGT = '0x4b47f96fd107434c5d047abf92373d1ae26462e0';
const TREASURY = '0xfac3b53e3529f0269d8fe6f820035c68ce896333';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const PRICE = 50n * 10n ** 18n;

let rpcServer;
let engine;
let dataDir;

function pad(a) {
  return a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

function receiptFor(txHash) {
  return {
    transactionHash: txHash,
    blockNumber: '0x100',
    status: '0x1',
    logs: [
      {
        address: WAGT,
        topics: [TRANSFER_TOPIC, '0x' + pad('0x0000000000000000000000000000000000000001'), '0x' + pad(TREASURY)],
        data: '0x' + PRICE.toString(16).padStart(64, '0'),
      },
    ],
  };
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wagt-engine-test-'));
  rpcServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let id = 1;
      let method = '';
      let params = [];
      try {
        const j = JSON.parse(body);
        id = j.id ?? 1;
        method = j.method;
        params = j.params || [];
      } catch { /* ignore */ }
      let result = '0x0';
      if (method === 'eth_getTransactionReceipt') result = receiptFor(params[0]);
      if (method === 'eth_blockNumber') result = '0x100';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
  const port = rpcServer.address().port;
  process.env.DATA_DIR = dataDir;
  process.env.BASE_RPC_URL = `http://127.0.0.1:${port}`;
  engine = await import('./wagt-engine.mjs');
});

test.after(async () => {
  if (rpcServer) await new Promise((resolve) => rpcServer.close(resolve));
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('same txHash is accepted once under concurrent requests', async () => {
  const [a, b] = await Promise.all([
    engine.verifyPayment(TX1, PRICE, '/api/v1/paid/market'),
    engine.verifyPayment(TX1, PRICE, '/api/v1/paid/market'),
  ]);

  const accepted = [a, b].filter((x) => x.ok);
  const rejected = [a, b].filter((x) => !x.ok);

  assert.equal(accepted.length, 1, 'ровно один запрос должен принять платёж');
  assert.equal(rejected.length, 1, 'второй одновременный запрос должен быть отклонён');
  assert.equal(rejected[0].code, 409);
  assert.ok(['payment_in_progress', 'payment_already_used'].includes(rejected[0].error));

  const doc = JSON.parse(fs.readFileSync(path.join(dataDir, 'payments.json'), 'utf8'));
  assert.equal(Object.keys(doc.used).length, 1);
  assert.ok(doc.used[TX1]);
});

test('used txHash is rejected on a later request', async () => {
  const again = await engine.verifyPayment(TX1, PRICE, '/api/v1/paid/market');
  assert.equal(again.ok, false);
  assert.equal(again.code, 409);
  assert.equal(again.error, 'payment_already_used');
});

test('a different txHash is still accepted', async () => {
  const res = await engine.verifyPayment(TX2, PRICE, '/api/v1/paid/market');
  assert.equal(res.ok, true);
  assert.equal(res.txHash, TX2);
});
