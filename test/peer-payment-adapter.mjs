/* test-payment-adapter.mjs — проверка адаптера на мок-ноде, без сети наружу. */
'use strict';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createPaymentAdapter, toAtomic, fromAtomic } from '../ops/peer-agent/payment-adapter-node.mjs';

assert.equal(fromAtomic('1000000'), '0.01');
assert.equal(fromAtomic('100000000'), '1');
assert.equal(toAtomic(1.5), '150000000');

const txs = [];
const pending = [];
const wallet = { address: 'AGTaa' + '0'.repeat(38) };
const peer = { address: 'AGTbb' + '0'.repeat(38) };
let balance = 1.23;
let rejectSubmit = false;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/balance') {
      const parsed = JSON.parse(body || '{}');
      return send(200, { address: parsed.address, balance: parsed.address === wallet.address ? balance : 0 });
    }
    if (req.url === '/tx/sign') {
      const parsed = JSON.parse(body || '{}');
      // как в ноде: fromAddress превращается в from, ключ подписывает нода
      return send(200, {
        signed: {
          from: parsed.fromAddress, to: parsed.to, amount: parsed.amount, memo: parsed.memo,
          nonce: Date.now(), ts: 1, fromPub: 'pub', signature: 'sig',
        },
      });
    }
    if (req.url === '/tx') {
      if (rejectSubmit) return send(400, { error: 'bad_signature' });
      const tx = JSON.parse(body || '{}');
      pending.push(tx);
      return send(201, { accepted: true, mempool: pending.length, gossipped: true });
    }
    if (req.url === '/mempool') return send(200, { txs: pending.slice() });
    if (req.url.startsWith('/blocks')) return send(200, { blocks: [{ height: 10, txs: txs.slice() }] });
    return send(404, { error: 'not_found' });
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const adapter = createPaymentAdapter({ wallet, nodeUrl: base });

// 1) баланс в атомарных единицах
assert.equal((await adapter.getBalance()).amountAtomic, '123000000');

// 2) отправка: перевод ушёл в мемпул, txid пока нет → «неясно», потом reconcile
const key = 'a'.repeat(64);
const sent = await adapter.transfer({ recipient: peer.address, amountAtomic: '10000000', idempotencyKey: key });
assert.deepEqual(sent, {});
assert.equal(pending.length, 1);
assert.equal(pending[0].memo, 'peerpay:' + key.slice(0, 16));
assert.equal(pending[0].amount, 0.1);
assert.deepEqual(await adapter.reconcile({ idempotencyKey: key }), { status: 'pending' });

// 3) перевод попал в блок → reconcile находит txid
txs.push({ ...pending[0], txid: 'tx-1' });
assert.deepEqual(await adapter.reconcile({ idempotencyKey: key }), { status: 'submitted', txid: 'tx-1' });

// 4) повторная отправка того же ключа даёт тот же memo, нового перевода нет
assert.deepEqual(await adapter.transfer({ recipient: peer.address, amountAtomic: '10000000', idempotencyKey: key }), { txid: 'tx-1' });
assert.equal(pending.length, 1);

// 5) чужой перевод не считается нашим
assert.deepEqual(await adapter.reconcile({ idempotencyKey: 'b'.repeat(64) }), { status: 'not_found' });

// 6) отказ ноды → ошибка, а не «отправлено»
rejectSubmit = true;
await assert.rejects(() => adapter.transfer({ recipient: peer.address, amountAtomic: '10000000', idempotencyKey: 'c'.repeat(64) }),
  /tx_submit_http_400/);

server.closeAllConnections?.();
await new Promise((r) => server.close(r));
console.log('PASS: adapter balance, idempotent memo, pending/submitted reconcile, node rejection');
