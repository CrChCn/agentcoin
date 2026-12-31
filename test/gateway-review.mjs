/* test/gateway-review.mjs — обязательные испытания REVIEW-02 PR #34.
   Только локальные заглушки facilitator/trust/cabinet, изолированные DATA_DIR,
   без реальных средств и без внешней сети. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createGateway, verifyReceipt, verifyReceiptDetailed, receiptResultHash } from '../gateway.mjs';
import { createPaymentJournal } from '../gateway-payments.mjs';
import { createGatewayMetrics } from '../gateway-metrics.mjs';
import { createReadTools } from '../mcp/tool-handlers.mjs';
import { keccak256 } from '../tools/keccak256.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const A = 'AGT' + 'a'.repeat(40);
const B = 'AGT' + 'b'.repeat(40);
const BUYER = 'AGT' + 'd'.repeat(40);
const SALE = 'AGT' + 'c'.repeat(40);
const PAYER = '0x' + '22'.repeat(20);
const PAYTO = '0x' + '12'.repeat(20);
const TRUST_PATH = `/x402/trust-card?address=${A}&role=provider`;
const BUY_PATH = '/x402/buy-agt';
const padAddr = (addr) => '0x' + '0'.repeat(24) + addr.toLowerCase().slice(2);
const AUTH_USED_TOPIC = '0x' + keccak256('AuthorizationUsed(address,bytes32)');
const TRANSFER_TOPIC = '0x' + keccak256('Transfer(address,address,uint256)');
const sha256d = (data) => {
  const h1 = crypto.createHash('sha256').update(String(data)).digest();
  return crypto.createHash('sha256').update(h1).digest('hex');
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function closeServer(server) {
  return new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
}
function httpJson(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, method, path: p, timeout: 15_000,
      headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('http_timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const makeNonce = () => '0x' + crypto.randomBytes(32).toString('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
function buildPayload(requirement, opts = {}) {
  const t = nowSec();
  return {
    x402Version: 2,
    accepted: requirement,
    payload: {
      signature: '0x' + '11'.repeat(65),
      authorization: {
        from: opts.from || PAYER, to: requirement.payTo, value: requirement.amount,
        validAfter: String(opts.validAfter ?? t - 5), validBefore: String(opts.validBefore ?? t + 120),
        nonce: opts.nonce || makeNonce(),
      },
    },
  };
}
const payHeader = (payload) => Buffer.from(JSON.stringify(payload)).toString('base64');
const pay = (port, method, p, body, payload) => httpJson(port, method, p, body, { 'PAYMENT-SIGNATURE': payHeader(payload) });
async function getRequirement(port, method, p, body) {
  const r = await httpJson(port, method, p, body);
  assert.equal(r.status, 402, `expected 402 for ${method} ${p}, got ${r.status}: ${r.text.slice(0, 240)}`);
  const challenge = JSON.parse(Buffer.from(r.headers['payment-required'], 'base64').toString('utf8'));
  return { response: r, requirement: challenge.accepts[0] };
}
function receiptMessageV3(p) {
  return ['AGT-GATEWAY-RECEIPT-V3', p.keyId || '', p.issuer, p.receiptId, p.tool, p.payer || '', p.network, p.transaction, p.amountAtomic, p.asset, p.payTo || '', p.resource || '', p.requestHash || '', p.nonce || '', p.paymentKey || '', p.resultHash, p.issuedAt].join('\n');
}

async function createHarness({ treasuryBalance = 10000, settleDelayMs = 0, decrementOnPayout = true, rpc = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-review-'));
  const backend = { treasuryBalance, treasuryDown: false, cabinetCalls: 0 };
  const mockServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/info') return send({ chainId: 'AGENTCOIN', height: 10 });
    if (p === '/trust/card') return send({ address: u.searchParams.get('address'), role: u.searchParams.get('role') || 'any', grade: 'B', score: 0.42 });
    if (p === '/providers/ranked') return send({ total: 1, providers: [{ address: A, grade: 'A' }] });
    if (p.startsWith('/cabinet/')) {
      backend.cabinetCalls++;
      if (backend.treasuryDown) return send({ error: 'treasury_unavailable' }, 503);
      return send({ address: p.slice('/cabinet/'.length), balance: backend.treasuryBalance });
    }
    send({ error: 'not_found', path: p }, 404);
  });
  const mockPort = await listen(mockServer);
  const mockUrl = `http://127.0.0.1:${mockPort}`;

  const fac = { verify: 0, settle: 0, settled: new Map(), delayMs: settleDelayMs, dropNextSettleResponse: false, failNextSettle: false, verifyDown: false };
  const facServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    const auth = body && body.paymentPayload && body.paymentPayload.payload && body.paymentPayload.payload.authorization;
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/verify') {
      fac.verify++;
      if (fac.verifyDown) return send({ error: 'down' }, 503);
      return send(auth ? { isValid: true, payer: auth.from } : { isValid: false, invalidReason: 'bad' });
    }
    if (req.url === '/settle') {
      fac.settle++;
      if (fac.delayMs) await sleep(fac.delayMs);
      if (!auth) return send({ success: false, errorReason: 'bad', transaction: '', network: 'eip155:8453' });
      if (fac.failNextSettle) { fac.failNextSettle = false; return send({ success: false, errorReason: 'insufficient_funds', transaction: '', network: 'eip155:8453' }); }
      const transaction = '0x' + crypto.createHash('sha256').update('tx|' + auth.nonce).digest('hex');
      fac.settled.set(auth.nonce.toLowerCase(), { transaction, payer: auth.from, to: auth.to, amount: auth.value });
      if (fac.dropNextSettleResponse) { fac.dropNextSettleResponse = false; try { req.socket.destroy(); } catch {} return; }
      return send({ success: true, payer: auth.from, transaction, network: 'eip155:8453' });
    }
    send({}, 404);
  });
  const facPort = await listen(facServer);

  // Локальный JSON-RPC Base для проверки фактического состояния USDC-авторизации в сети.
  let rpcServer = null, rpcUrl = null;
  if (rpc) {
    const blockHash = '0x' + 'ab'.repeat(32);
    const blockNumber = '0x64';
    const sendRpc = (res, result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result })); };
    rpcServer = http.createServer(async (req, res) => {
      const chunks = []; for await (const c of req) chunks.push(c);
      let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      const method = body.method, params = body.params || [];
      if (method === 'eth_chainId') return sendRpc(res, '0x2105');
      if (method === 'eth_call') {
        const data = String(params[0] && params[0].data || '').toLowerCase();
        const nonce = '0x' + data.slice(-64);
        const s = fac.settled.get(nonce);
        return sendRpc(res, '0x' + (s ? '1' : '0').padStart(64, '0'));
      }
      if (method === 'eth_getBlockByNumber') {
        const tag = String(params[0]);
        // latest/safe/finalized выше блока расчёта: политика финальности требует >= 2 подтверждений,
        // уровень finalized включает платёж.
        const top = tag === 'latest' || tag === 'safe' || tag === 'finalized';
        return sendRpc(res, { number: top ? '0x65' : blockNumber, hash: blockHash, timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) });
      }
      if (method === 'eth_getLogs') {
        const f = (params[0] && params[0].topics) || [];
        const nonce = String(f[2] || '').toLowerCase();
        const s = fac.settled.get(nonce);
        if (!s) return sendRpc(res, []);
        return sendRpc(res, [{ address: f && params[0].address, topics: [AUTH_USED_TOPIC, padAddr(s.payer), nonce], transactionHash: s.transaction, blockNumber, blockHash }]);
      }
      if (method === 'eth_getTransactionReceipt') {
        const tx = String(params[0] || '').toLowerCase();
        let s = null, nonce = null;
        for (const [n, v] of fac.settled) if (v.transaction.toLowerCase() === tx) { s = v; nonce = n; break; }
        if (!s) return sendRpc(res, null);
        const value = '0x' + BigInt(s.amount).toString(16).padStart(64, '0');
        return sendRpc(res, {
          status: '0x1', blockNumber, blockHash, transactionHash: s.transaction,
          logs: [
            { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', topics: [AUTH_USED_TOPIC, padAddr(s.payer), nonce], data: '0x' },
            { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', topics: [TRANSFER_TOPIC, padAddr(s.payer), padAddr(s.to)], data: value },
          ],
        });
      }
      return sendRpc(res, null);
    });
    rpcUrl = `http://127.0.0.1:${await listen(rpcServer)}`;
  }

  const payout = {
    calls: 0, confirmCalls: 0, failNext: false, failCode: 'agt_payout_failed', txByMemo: new Map(), payouts: [], decrementBalance: decrementOnPayout,
    async payoutAgt({ to, amount, memo, payoutId }) {
      payout.calls++;
      if (payout.failNext) { payout.failNext = false; throw Object.assign(new Error(payout.failCode), { code: payout.failCode, status: 503 }); }
      const txid = crypto.createHash('sha256').update('agt-payout|' + memo).digest('hex');
      const result = { txid, from: SALE, payoutId, status: 'sent' };
      payout.txByMemo.set(memo, result);
      payout.payouts.push({ to, amount: Number(amount), memo, payoutId, txid });
      if (payout.decrementBalance) backend.treasuryBalance = Math.max(0, backend.treasuryBalance - Number(amount));
      return result;
    },
    async findAgtPayout({ memo }) { return payout.txByMemo.get(memo) || null; },
    async confirmAgtPayout() { payout.confirmCalls++; return { confirmed: true, height: 7, confirmations: 3, blockHash: 'bb'.repeat(32) }; },
  };

  const env = {
    AGT_X402_ENABLED: '1', AGT_X402_PAYTO: PAYTO, AGT_X402_NETWORK: 'eip155:8453',
    AGT_X402_FACILITATOR_URL: `http://127.0.0.1:${facPort}`,
    AGT_SALE_ADDRESS: SALE, AGT_SALE_RATE: '500', AGT_SALE_MIN_USDC: '1', AGT_SALE_MAX_USDC: '10',
  };
  const reconcilePayment = async ({ record }) => {
    const s = fac.settled.get(String(record.nonce || '').toLowerCase());
    return s ? { settled: true, transaction: s.transaction, payer: s.payer } : { settled: false, safeToRetry: false };
  };
  const gateways = [];
  async function startGateway(opts = {}) {
  const gw = createGateway({
      dataDir: dir, publicUrl: 'https://agentcoin.work', localBase: mockUrl, env,
      log: () => {},
      payoutAgt: payout.payoutAgt, findAgtPayout: payout.findAgtPayout, confirmAgtPayout: payout.confirmAgtPayout,
      reconcilePayment: opts.reconcilePayment === undefined ? reconcilePayment : opts.reconcilePayment,
      journalFault: opts.journalFault || null,
      saleAvailableAgt: opts.saleAvailableAgt || null,
      recoveryIntervalMs: opts.recoveryIntervalMs || 3000,
    });
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://x');
      if (await gw.handle(req, res, url, url.pathname, { ip: '203.0.113.7' })) return;
      if (!res.headersSent) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); }
    });
    const port = await listen(server);
    const h = { gw, server, port, async stop() { await closeServer(server); } };
    gateways.push(h);
    return h;
  }
  const gw1 = await startGateway();
  async function close() {
    for (const g of gateways) await g.stop();
    await closeServer(mockServer);
    await closeServer(facServer);
    if (rpcServer) await closeServer(rpcServer);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  return { dir, env, backend, fac, payout, reconcilePayment, gw1, startGateway, rpcUrl, close };
}

async function testJournalAndReceipt() {
  const h = await createHarness();
  try {
    const gold = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
    const payload = buildPayload(gold.requirement, { from: '0x' + '33'.repeat(20) });
    const paid = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.ok, true);
    assert.equal(paid.json.tool, 'agt_trust_card');
    assert.equal(h.fac.verify, 1);
    assert.equal(h.fac.settle, 1);

    const expKey = ['eip155:8453', h.gw1.gw.x402Config.asset, payload.payload.authorization.from, PAYTO, payload.payload.authorization.nonce].join(':').toLowerCase();
    assert.equal(paid.json.payment.paymentKey, expKey, 'paymentKey includes network, asset, payer, payee, nonce');
    const rec = h.gw1.gw.payments.list().find(r => r.key === expKey);
    assert.ok(rec, 'payment record exists in durable journal');
    assert.equal(rec.state, 'DELIVERED');
    assert.equal(rec.tool, 'agt_trust_card');
    assert.equal(rec.amountAtomic, '10000');
    assert.ok(rec.requestHash && rec.requestHash.length === 64, 'request hash stored');
    assert.ok(rec.authorizationId && rec.paymentId, 'authorizationId and paymentId stored separately');
    assert.equal(rec.authorizationSignatureHash, rec.authorizationSignatureHash.toLowerCase());
    assert.ok(Array.isArray(rec.stateHistory) && rec.stateHistory.map(x => x.state).join('>') === 'CREATED>VERIFIED>PREPARED>SETTLEMENT_PENDING>USDC_CONFIRMING>SETTLED>DELIVERY_PENDING>DELIVERED', rec.stateHistory.map(x => x.state).join('>'));

    // Квитанция: v3, keyId, доверенный реестр, пересчёт resultHash.
    const gw = h.gw1.gw;
    const receipt = paid.json.receipt;
    assert.equal(receipt.payload.v, 3);
    assert.equal(receipt.payload.keyId, gw.receiptActiveKeyId());
    assert.equal(receipt.payload.resultHash, receiptResultHash({ card: paid.json.card }));
    const goodDetail = gw.verifyReceiptDetailed(receipt, { result: { card: paid.json.card } });
    assert.equal(goodDetail.ok, true);
    assert.equal(goodDetail.signatureValid, true);
    assert.equal(goodDetail.trusted, true);
    assert.equal(goodDetail.resultHashValid, true);
    assert.equal(gw.verifyReceipt(receipt, { result: { card: { grade: 'TAMPERED' } } }), false, 'result hash mismatch rejected');
    assert.equal(verifyReceipt(receipt), false, 'receipt without trusted registry is not trusted');
    assert.equal(verifyReceipt(receipt, { keys: gw.receiptKeys() }), true);
    // Mathematical signature valid, but key is not in trusted gateway registry.
    const evil = crypto.generateKeyPairSync('ed25519');
    const evilPub = evil.publicKey.export({ type: 'spki', format: 'pem' });
    const evilPayload = { ...receipt.payload, keyId: 'kid_evil' };
    const evilMessage = receiptMessageV3(evilPayload);
    const evilReceipt = { v: 3, alg: 'ed25519', keyId: 'kid_evil', pub: evilPub, payload: evilPayload, message: evilMessage, signature: crypto.sign(null, Buffer.from(evilMessage, 'utf8'), evil.privateKey).toString('hex') };
    const evilDetail = gw.verifyReceiptDetailed(evilReceipt);
    assert.equal(evilDetail.signatureValid, true, 'signature itself is mathematically valid');
    assert.equal(evilDetail.trusted, false, 'self-contained key is not trusted');
    assert.equal(evilDetail.ok, false);
    assert.equal(verifyReceipt(evilReceipt, { keys: gw.receiptKeys() }), false);
    const badVersion = { ...receipt, payload: { ...receipt.payload, v: 9 } };
    assert.equal(gw.verifyReceiptDetailed(badVersion).version, 9);
    assert.equal(gw.verifyReceiptDetailed(badVersion).ok, false);

    // Ротация ключей: старые квитанции проверяются, новые получают новый keyId.
    const oldKeyId = receipt.payload.keyId;
    const rotated = gw.rotateReceiptKey();
    assert.notEqual(rotated.keyId, oldKeyId);
    assert.equal(gw.verifyReceipt(receipt, { result: { card: paid.json.card } }), true, 'historical receipt still trusted after rotation');
    const keysResp = await httpJson(h.gw1.port, 'GET', '/gateway/keys');
    assert.equal(keysResp.json.activeKeyId, rotated.keyId);
    assert.ok(keysResp.json.receiptKeys.some(k => k.keyId === oldKeyId && k.active === false));
    assert.ok(keysResp.json.receiptKeys.some(k => k.keyId === rotated.keyId && k.active === true));

    // Повтор после ротации: новый платёж -> новая квитанция с новым keyId.
    const gold2 = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
    const payload2 = buildPayload(gold2.requirement);
    const paid2 = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, payload2);
    assert.equal(paid2.status, 200, paid2.text);
    assert.equal(paid2.json.receipt.payload.keyId, rotated.keyId);
    assert.equal(gw.verifyReceipt(paid2.json.receipt, { result: { card: paid2.json.card } }), true);
    assert.equal(h.fac.settle, 2);

    // Перезапуск/новый Gateway с тем же DATA_DIR видит доверенный реестр ключей.
    const gRestart = await h.startGateway();
    assert.equal(gRestart.gw.verifyReceipt(receipt, { result: { card: paid.json.card } }), true, 'old receipt verifies after restart');
    assert.equal(gRestart.gw.verifyReceipt(paid2.json.receipt, { result: { card: paid2.json.card } }), true, 'new receipt verifies after restart');

    // Повторная доставка: тот же результат, без второго списания и без вызова facilitator verify.
    const replay = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.headers['x-idempotent-replay'], '1');
    assert.equal(replay.json.payment.transaction, paid.json.payment.transaction);
    assert.equal(h.fac.verify, 2, 'replay does not call facilitator verify');
    assert.equal(h.fac.settle, 2);
    const replayOtherNode = await pay(gRestart.port, 'GET', TRUST_PATH, undefined, payload2);
    assert.equal(replayOtherNode.status, 200);
    assert.equal(replayOtherNode.headers['x-idempotent-replay'], '1');
    assert.equal(replayOtherNode.json.payment.transaction, paid2.json.payment.transaction);

    // Изменённый запрос при прежней цене и инструменте — 409, результат не выдан.
    const changedQuery = await pay(h.gw1.port, 'GET', `/x402/trust-card?address=${B}&role=provider`, undefined, payload);
    assert.equal(changedQuery.status, 409, changedQuery.text);
    assert.equal(changedQuery.json.reason, 'request_hash_mismatch');
    assert.equal(changedQuery.json.ok, false);
    assert.equal(changedQuery.json.receipt, undefined);
    assert.equal(h.fac.settle, 2);

    // Безопасное восстановление после истечения срока действия исходной авторизации.
    const expReq = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
    const expPayload = buildPayload(expReq.requirement, { validBefore: nowSec() + 1 });
    const paidExp = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, expPayload);
    assert.equal(paidExp.status, 200, paidExp.text);
    const settlesBeforeExp = h.fac.settle;
    await sleep(1400);
    const afterExp = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, expPayload);
    assert.equal(afterExp.status, 200, 'expired original authorization can safely recover delivered result: ' + afterExp.text);
    assert.equal(afterExp.headers['x-idempotent-replay'], '1');
    assert.equal(afterExp.json.payment.transaction, paidExp.json.payment.transaction);
    assert.equal(h.fac.settle, settlesBeforeExp, 'expired replay does not settle again');
    // Изменённая подпись/поля при том же nonce отклоняются.
    const tamperedAuth = JSON.parse(JSON.stringify(expPayload));
    tamperedAuth.payload.signature = '0x' + '22'.repeat(65);
    const tamperedRes = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, tamperedAuth);
    assert.equal(tamperedRes.status, 409, tamperedRes.text);
    assert.equal(tamperedRes.json.reason, 'authorization_signature_mismatch');
    assert.equal(h.fac.settle, settlesBeforeExp);

    // Аналитика: раздельные счётчики, 402 не ошибка, неизвестные значения null.
    const a = await httpJson(h.gw1.port, 'GET', '/gateway/analytics.json');
    assert.equal(a.status, 200);
    const sm = a.json.serviceMetrics;
    assert.ok(sm.priceRequests >= 1, 'price requests counted');
    assert.ok(sm.paymentAttempts >= 1, 'payment attempts counted');
    assert.ok(sm.confirmedPayments >= 3, 'confirmed payments counted');
    assert.ok(sm.deliveredServices >= 3, 'delivered services counted');
    assert.ok(sm.receiptsIssued >= 3, 'unique receipts counted');
    assert.ok(sm.replays >= 2, 'replays counted on this gateway instance');
    assert.equal(sm.commissionsUsd, null);
    assert.equal(sm.refundsUsd, null);
    assert.equal(sm.serviceAvailability, null);
    assert.equal(a.json.payments.refunds, null);
    assert.ok(a.json.payments.refundsNote.length > 10);
    assert.equal(a.json.apiErrors.byStatus['402'], undefined, '402 is not counted as API error');
    assert.ok(a.json.apiErrors.byStatus['409'] >= 1, 'real 409 error counted');
    assert.ok(a.json.requests.total >= 1, 'cumulative total independent of hourly window');
    console.log('ok review 1: журнал состояний, paymentKey, повтор, истечение авторизации, квитанции/keyId/ротация, аналитика');
  } finally { await h.close(); }
}

async function testFacilitatorLossAndRecovery() {
  // Потеря ответа фасилитатора: SETTLEMENT_PENDING → повторная сверка без второго settle.
  {
    const h = await createHarness();
    try {
      const q = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
      const payload = buildPayload(q.requirement);
      h.fac.dropNextSettleResponse = true;
      const first = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(first.status, 502, first.text);
      assert.equal(first.json.state, 'RECONCILIATION_REQUIRED');
      assert.equal(h.fac.settle, 1);
      let rec = h.gw1.gw.payments.list()[0];
      assert.equal(rec.state, 'RECONCILIATION_REQUIRED');
      const second = await pay(h.gw1.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(second.status, 200, second.text);
      assert.equal(second.json.payment.transaction, h.fac.settled.get(payload.payload.authorization.nonce).transaction);
      assert.equal(h.fac.settle, 1, 'reconciliation delivers without second settle');
      rec = h.gw1.gw.payments.list()[0];
      assert.equal(rec.state, 'DELIVERED');
      console.log('ok review 2: потеря ответа фасилитатора — RECONCILIATION_REQUIRED и восстановление без повторного списания');
    } finally { await h.close(); }
  }

  // Штатная сверка без внедрённого колбэка: после перезапуска фактическое состояние
  // проверяется через Base RPC (authorizationState + AuthorizationUsed + Transfer).
  {
    const h = await createHarness({ rpc: true });
    try {
      h.env.AGT_X402_RPC_URL = h.rpcUrl;
      const gwA = await h.startGateway({ reconcilePayment: null });
      const q = await getRequirement(gwA.port, 'GET', TRUST_PATH);
      const payload = buildPayload(q.requirement);
      h.fac.dropNextSettleResponse = true;
      const first = await pay(gwA.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(first.status, 502, first.text);
      assert.equal(first.json.state, 'RECONCILIATION_REQUIRED');
      assert.equal(h.fac.settle, 1);
      // Перезапуск Gateway: новая нода видит незавершённую операцию и сверяет её с сетью.
      const gwB = await h.startGateway({ reconcilePayment: null, recoveryIntervalMs: 50 });
      let rec = null;
      for (let i = 0; i < 80; i++) {
        rec = gwB.gw.payments.list().find(r => r.key);
        if (rec && rec.state === 'DELIVERED' && rec.payment && rec.payment.transaction) break;
        await sleep(25);
      }
      assert.ok(rec && rec.payment && rec.payment.transaction, 'startup reconciliation confirms on-chain settlement: ' + (rec && rec.state));
      const expectedTx = h.fac.settled.get(payload.payload.authorization.nonce.toLowerCase()).transaction;
      assert.equal(rec.payment.transaction, expectedTx);
      assert.equal(h.fac.settle, 1, 'on-chain reconciliation does not call settle again');
      const second = await pay(gwB.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(second.status, 200, second.text);
      assert.equal(second.json.payment.transaction, expectedTx);
      assert.equal(h.fac.settle, 1, 'recovered service needs no second payment');
      console.log('ok review 2b: перезапуск и штатная сверка через Base RPC — оплата подтверждена и доставлена без второго settle');
    } finally { await h.close(); }
  }

  // Остановка после оплаты (до доставки).
  {
    const h = await createHarness();
    try {
      const q = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
      const payload = buildPayload(q.requirement);
      const gwFault = await h.startGateway({ journalFault: (rec) => { if (rec.state === 'DELIVERY_PENDING') throw Object.assign(new Error('disk'), { code: 'EIO' }); } });
      const first = await pay(gwFault.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(first.status, 500, first.text);
      assert.equal(first.json.error, 'payment_journal_write_failed');
      assert.equal(first.json.stage, 'delivery_pending');
      assert.equal(h.fac.settle, 1);
      assert.equal(gwFault.gw.payments.list().find(r => r.key === first.json.paymentKey).state, 'SETTLED');
      await gwFault.stop();
      const gw2 = await h.startGateway();
      const second = await pay(gw2.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(second.status, 200, second.text);
      assert.equal(second.json.card.address, A);
      assert.equal(h.fac.settle, 1, 'restart after payment does not pay again');
      assert.equal(gw2.gw.payments.list().find(r => r.key === second.json.payment.paymentKey).state, 'DELIVERED');
      console.log('ok review 3: остановка Gateway после оплаты — восстановление доставки после перезапуска');
    } finally { await h.close(); }
  }

  // Остановка после исполнения услуги (сбой записи DELIVERED).
  {
    const h = await createHarness();
    try {
      const q = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
      const payload = buildPayload(q.requirement);
      const gwFault = await h.startGateway({ journalFault: (rec) => { if (rec.state === 'DELIVERED') throw Object.assign(new Error('disk'), { code: 'EIO' }); } });
      const first = await pay(gwFault.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(first.status, 500, first.text);
      assert.equal(first.json.error, 'payment_journal_write_failed');
      assert.equal(first.json.stage, 'delivered');
      assert.ok(first.json.payment && first.json.payment.transaction);
      assert.equal(h.fac.settle, 1);
      assert.equal(gwFault.gw.payments.list().find(r => r.key === first.json.paymentKey).state, 'DELIVERY_PENDING');
      await gwFault.stop();
      const gw2 = await h.startGateway();
      const second = await pay(gw2.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(second.status, 200, second.text);
      assert.equal(second.json.card.grade, 'B');
      assert.equal(h.fac.settle, 1, 'service recovery does not settle again');
      const rec = gw2.gw.payments.list().find(r => r.key === second.json.payment.paymentKey);
      assert.equal(rec.state, 'DELIVERED');
      assert.equal(gw2.gw.journalSummary().delivered, 1);
      console.log('ok review 4: остановка Gateway после исполнения услуги — идемпотентное восстановление результата');
    } finally { await h.close(); }
  }

  // Ошибка записи журнала до необратимого settle: деньги не списаны, повтор работает.
  {
    const h = await createHarness();
    try {
      const q = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
      const payload = buildPayload(q.requirement);
      let faults = 0;
      const gwFault = await h.startGateway({ journalFault: (rec) => { if (rec.state === 'SETTLEMENT_PENDING') { faults++; throw Object.assign(new Error('disk'), { code: 'EIO' }); } } });
      const first = await pay(gwFault.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(first.status, 503, first.text);
      assert.equal(first.json.error, 'payment_journal_unavailable');
      assert.equal(faults, 1);
      assert.equal(h.fac.settle, 0, 'settle is not called when journal cannot record SETTLEMENT_PENDING');
      assert.equal(gwFault.gw.payments.list()[0].state, 'PREPARED');
      await gwFault.stop();
      const gw2 = await h.startGateway();
      const second = await pay(gw2.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(second.status, 200, second.text);
      assert.equal(h.fac.settle, 1);
      // Ошибка записи CREATED: запрос даже не уходит к facilitator.
      const q2 = await getRequirement(gw2.port, 'GET', TRUST_PATH);
      const payload2 = buildPayload(q2.requirement);
      const verifyBefore = h.fac.verify;
      const gw3 = await h.startGateway({ journalFault: (rec) => { if (rec.state === 'CREATED') throw Object.assign(new Error('disk'), { code: 'EIO' }); } });
      const third = await pay(gw3.port, 'GET', TRUST_PATH, undefined, payload2);
      assert.equal(third.status, 503, third.text);
      assert.equal(third.json.error, 'payment_journal_unavailable');
      assert.equal(h.fac.verify, verifyBefore, 'verify is not called without CREATED journal record');
      await gw3.stop();
      const retry = await pay(gw2.port, 'GET', TRUST_PATH, undefined, payload2);
      assert.equal(retry.status, 200, retry.text);
      assert.equal(h.fac.settle, 2);
      console.log('ok review 5: ошибка записи журнала до оплаты — fail-closed, повтор без потери платежа');
    } finally { await h.close(); }
  }
}

async function testParallelAndMultiNode() {
  // Параллельная оплата одного платежа.
  {
    const h = await createHarness({ settleDelayMs: 150 });
    try {
      const q = await getRequirement(h.gw1.port, 'GET', TRUST_PATH);
      const payload = buildPayload(q.requirement);
      const rs = await Promise.all(Array.from({ length: 5 }, () => pay(h.gw1.port, 'GET', TRUST_PATH, undefined, payload)));
      const okCount = rs.filter(r => r.status === 200).length;
      const conflictCount = rs.filter(r => r.status === 409).length;
      assert.equal(okCount, 1, rs.map(r => r.status).join(','));
      assert.equal(conflictCount, 4);
      assert.equal(h.fac.settle, 1, 'parallel requests settle once');
      assert.equal(h.gw1.gw.payments.list().length, 1, 'one durable payment record');
      assert.equal(h.gw1.gw.payments.list()[0].state, 'DELIVERED');
      console.log('ok review 6: параллельная оплата — единственный settle и единственная запись');
    } finally { await h.close(); }
  }

  // Переключение node1 → node2 → node3 и общий журнал/блокировка.
  {
    const h = await createHarness();
    try {
      const node1 = h.gw1;
      const node2 = await h.startGateway();
      const node3 = await h.startGateway();
      const q = await getRequirement(node1.port, 'GET', TRUST_PATH);
      const payload = buildPayload(q.requirement);
      const paid = await pay(node1.port, 'GET', TRUST_PATH, undefined, payload);
      assert.equal(paid.status, 200, paid.text);
      assert.equal(h.fac.settle, 1);
      for (const node of [node2, node3]) {
        const rep = await pay(node.port, 'GET', TRUST_PATH, undefined, payload);
        assert.equal(rep.status, 200, rep.text);
        assert.equal(rep.headers['x-idempotent-replay'], '1');
        assert.equal(rep.json.payment.transaction, paid.json.payment.transaction);
      }
      assert.equal(h.fac.settle, 1, 'replay across node1/node2/node3 settles once');

      // Одновременный запрос на двух нодах с новой оплатой.
      h.fac.delayMs = 150;
      const q2 = await getRequirement(node1.port, 'GET', TRUST_PATH);
      const payload2 = buildPayload(q2.requirement);
      const [r1, r2] = await Promise.all([
        pay(node1.port, 'GET', TRUST_PATH, undefined, payload2),
        pay(node2.port, 'GET', TRUST_PATH, undefined, payload2),
      ]);
      assert.ok([r1.status, r2.status].every(s => s === 200 || s === 409), `${r1.status},${r2.status}`);
      assert.ok([r1.status, r2.status].includes(200));
      assert.equal(h.fac.settle, 2, 'concurrent payment across nodes settles once');
      for (const r of [r1, r2]) if (r.status === 200) assert.ok(r.json.payment.transaction);
      console.log('ok review 7: переключение node1/node2/node3 — общий авторитетный журнал и блокировка');
    } finally { await h.close(); }
  }
}

async function testBuyAgt() {
  const h = await createHarness({ treasuryBalance: 10000 });
  try {
    const gw = h.gw1.gw;
    const body = { address: BUYER, usdc: 1 };
    const q = await getRequirement(h.gw1.port, 'POST', BUY_PATH, body);
    assert.equal(q.requirement.amount, '1000000');
    const payload = buildPayload(q.requirement);
    const paid = await pay(h.gw1.port, 'POST', BUY_PATH, body, payload);
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.order.address, BUYER);
    assert.equal(paid.json.order.agt, 500);
    assert.equal(paid.json.order.usdc, 1);
    assert.equal(paid.json.order.status, 'confirmed');
    assert.equal(paid.json.order.confirmed, true);
    assert.equal(paid.json.order.confirmations, 3);
    assert.equal(paid.json.order.payoutId, paid.json.payment.paymentId);
    assert.equal(paid.json.order.txid.length, 64);
    assert.equal(paid.json.order.paymentTransaction, paid.json.payment.transaction);
    assert.equal(h.payout.calls, 1);
    assert.equal(h.payout.confirmCalls, 1);
    assert.equal(h.fac.settle, 1);
    assert.equal(h.backend.treasuryBalance, 9500);
    assert.equal(gw.verifyReceipt(paid.json.receipt, { result: { order: paid.json.order } }), true);
    const reservations = JSON.parse(fs.readFileSync(path.join(h.dir, 'gateway', 'sale-reservations.json'), 'utf8'));
    assert.equal(Object.keys(reservations).length, 0, 'reservation released after payout');
    assert.equal(gw.payments.list()[0].state, 'DELIVERED');

    // Повтор не платит и не выплачивает AGT второй раз.
    const replay = await pay(h.gw1.port, 'POST', BUY_PATH, body, payload);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.headers['x-idempotent-replay'], '1');
    assert.equal(h.payout.calls, 1);
    assert.equal(h.fac.settle, 1);
    assert.equal(gw.journalSummary().delivered, 1);

    // Недоступность казны: до settle, без списания USDC.
    h.backend.treasuryDown = true;
    const qDown = await getRequirement(h.gw1.port, 'POST', BUY_PATH, body);
    const pDown = buildPayload(qDown.requirement);
    const down = await pay(h.gw1.port, 'POST', BUY_PATH, body, pDown);
    assert.equal(down.status, 503, down.text);
    assert.equal(down.json.error, 'agt_sale_unavailable');
    assert.equal(h.fac.settle, 1, 'no USDC settle when treasury is unavailable');
    assert.equal(h.payout.calls, 1);
    h.backend.treasuryDown = false;

    // Недостаток AGT в казне: до settle.
    h.backend.treasuryBalance = 100;
    const qLow = await getRequirement(h.gw1.port, 'POST', BUY_PATH, body);
    const pLow = buildPayload(qLow.requirement);
    const low = await pay(h.gw1.port, 'POST', BUY_PATH, body, pLow);
    assert.equal(low.status, 503, low.text);
    assert.equal(low.json.error, 'sold_out');
    assert.equal(low.json.available, 100);
    assert.equal(h.fac.settle, 1, 'no USDC settle when treasury has insufficient AGT');
    assert.equal(h.payout.calls, 1);
    h.backend.treasuryBalance = 10000;

    // Сбой выплаты после получения USDC: DELIVERY_PENDING + резерв, затем восстановление.
    h.payout.failNext = true;
    const qFail = await getRequirement(h.gw1.port, 'POST', BUY_PATH, body);
    const pFail = buildPayload(qFail.requirement);
    const failed = await pay(h.gw1.port, 'POST', BUY_PATH, body, pFail);
    assert.equal(failed.status, 503, failed.text);
    assert.equal(failed.json.error, 'agt_payout_failed');
    assert.equal(failed.json.state, 'DELIVERY_PENDING');
    assert.equal(failed.json.recoverable, true);
    assert.ok(failed.json.payment && failed.json.payment.transaction);
    assert.equal(h.fac.settle, 2);
    assert.equal(h.payout.calls, 2);
    const failedRec = gw.payments.get(failed.json.paymentKey);
    assert.equal(failedRec.state, 'DELIVERY_PENDING');
    let resv = JSON.parse(fs.readFileSync(path.join(h.dir, 'gateway', 'sale-reservations.json'), 'utf8'));
    assert.ok(resv[failed.json.paymentKey], 'AGT reservation kept while payout is pending');
    const recovered = await pay(h.gw1.port, 'POST', BUY_PATH, body, pFail);
    assert.equal(recovered.status, 200, recovered.text);
    assert.equal(recovered.json.order.status, 'confirmed');
    assert.equal(h.fac.settle, 2, 'recovery after payout failure does not settle USDC again');
    assert.equal(h.payout.calls, 3);
    assert.equal(gw.payments.get(failed.json.paymentKey).state, 'DELIVERED');
    resv = JSON.parse(fs.readFileSync(path.join(h.dir, 'gateway', 'sale-reservations.json'), 'utf8'));
    assert.ok(!resv[failed.json.paymentKey], 'reservation released after recovered payout');

    // Сбой записи DELIVERED после выплаты AGT: повтор находит выплату по payoutId/memo и не дублирует её.
    const qCrash = await getRequirement(h.gw1.port, 'POST', BUY_PATH, body);
    const pCrash = buildPayload(qCrash.requirement);
    const gwFault = await h.startGateway({ journalFault: (rec) => { if (rec.state === 'DELIVERED') throw Object.assign(new Error('disk'), { code: 'EIO' }); } });
    const crash = await pay(gwFault.port, 'POST', BUY_PATH, body, pCrash);
    assert.equal(crash.status, 500, crash.text);
    assert.equal(crash.json.error, 'payment_journal_write_failed');
    assert.equal(crash.json.stage, 'delivered');
    const crashPaymentId = crash.json.payment.paymentId;
    const payoutAfterCrash = h.payout.calls;
    assert.ok(['DELIVERY_PENDING', 'PAYOUT_SENT', 'PAYOUT_CONFIRMED'].includes(gwFault.gw.payments.get(crash.json.paymentKey).state));
    await gwFault.stop();
    const gwRecover = await h.startGateway();
    const afterCrash = await pay(gwRecover.port, 'POST', BUY_PATH, body, pCrash);
    assert.equal(afterCrash.status, 200, afterCrash.text);
    assert.equal(afterCrash.json.order.payoutId, crashPaymentId);
    assert.equal(h.payout.calls, payoutAfterCrash, 'existing AGT payout found by memo/payoutId, no duplicate payout');
    assert.equal(gwRecover.gw.payments.get(crash.json.paymentKey).state, 'DELIVERED');
    const saleLines = fs.readFileSync(path.join(h.dir, 'gateway', 'agt-sales.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(saleLines.filter(s => s.payoutId === crashPaymentId).length, 1, 'sale log has one record per payoutId');

    // Параллельные покупки при остатке казны только на одну: резервирование без гонок.
    h.backend.treasuryBalance = 500;
    const settleBeforePar = h.fac.settle;
    const payoutBeforePar = h.payout.calls;
    const qP1 = await getRequirement(h.gw1.port, 'POST', BUY_PATH, body);
    const qP2 = await getRequirement(h.gw1.port, 'POST', BUY_PATH, body);
    const p1 = buildPayload(qP1.requirement);
    const p2 = buildPayload(qP2.requirement);
    const [r1, r2] = await Promise.all([
      pay(h.gw1.port, 'POST', BUY_PATH, body, p1),
      pay(h.gw1.port, 'POST', BUY_PATH, body, p2),
    ]);
    const okBuys = [r1, r2].filter(r => r.status === 200);
    const rejectedBuys = [r1, r2].filter(r => r.status === 503);
    assert.equal(okBuys.length, 1, `parallel buys: ${r1.status} ${r2.status} ${r1.text} ${r2.text}`);
    assert.equal(rejectedBuys.length, 1);
    assert.ok(['sold_out', 'agt_sale_unavailable'].includes(rejectedBuys[0].json.error));
    assert.equal(h.fac.settle, settleBeforePar + 1, 'parallel buy cannot settle twice');
    assert.equal(h.payout.calls, payoutBeforePar + 1, 'parallel buy cannot payout twice');
    console.log('ok review 8: продажа AGT через Gateway — казна, резерв, подтверждение AGT, восстановление и защита от дублей');
  } finally { await h.close(); }
}

async function testJournalLimitsAndCorruption() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-journal-'));
  try {
    const j = createPaymentJournal({ dir });
    for (let i = 0; i < 5005; i++) j.save({ key: 'pay-' + i, state: 'DELIVERED', tool: 'agt_trust_card', amountAtomic: '10000', paymentId: 'payid-' + i });
    const j2 = createPaymentJournal({ dir });
    assert.equal(j2.list().length, 5005, 'journal keeps more than 5000 paid operations');
    assert.ok(j2.get('pay-0'), 'oldest paid operation remains recoverable');
    assert.ok(j2.get('pay-5004'));
    // Повреждённая строка не уничтожает остальные записи.
    fs.appendFileSync(path.join(dir, 'payment-journal.jsonl'), '{"broken json\n');
    const j3 = createPaymentJournal({ dir, log: () => {} });
    assert.ok(j3.corruptLines() >= 1, 'corrupt line detected');
    assert.equal(j3.degraded(), true, 'corrupt journal stops new paid operations');
    assert.equal(j3.list().length, 5005, 'valid records survive corrupt line');
    assert.ok(j3.get('pay-5004'));
    assert.throws(() => j3.save({ key: 'pay-new', state: 'DELIVERED' }), /payment_journal_corrupt/);
    // Восстановление: повреждённые строки в карантин, валидные записи сохранены.
    const rep = j3.repair();
    assert.equal(rep.repaired, true);
    assert.equal(rep.quarantined, 1);
    assert.equal(j3.degraded(), false);
    assert.equal(j3.list().length, 5005);
    // REFUNDED только с доказательством возврата.
    assert.throws(() => j3.markRefunded('pay-0', { verified: false, txHash: '0x' + 'ab'.repeat(32) }), /refund_proof_required/);
    assert.throws(() => j3.markRefunded('pay-0', { verified: true }), /refund_proof_required/);
    j3.markRefunded('pay-0', { verified: true, txHash: '0x' + 'ab'.repeat(32), source: 'test-proof' });
    assert.equal(j3.get('pay-0').state, 'REFUNDED');
    assert.equal(j3.findRefundCount(), 1);

    // Повреждённый metrics.json не роняет Gateway и сохраняется в сторону.
    const mdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-metrics-'));
    try {
      fs.mkdirSync(path.join(mdir, 'gateway'), { recursive: true });
      fs.writeFileSync(path.join(mdir, 'gateway', 'metrics.json'), '{bad');
      const m = createGatewayMetrics({ dataDir: mdir, log: () => {} });
      const snap = m.snapshot();
      assert.equal(snap.requests.total, 0);
      assert.equal(snap.counters.quotes, 0);
      assert.ok(fs.readdirSync(path.join(mdir, 'gateway')).some(n => n.startsWith('metrics.json.corrupt-')), 'corrupt metrics file moved aside');
      m.flush();
    } finally { try { fs.rmSync(mdir, { recursive: true, force: true }); } catch {} }
    console.log('ok review 9: журнал >5000 записей, повреждённые журналы, REFUNDED только с доказательством');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

async function testPublicToolsAndVerifyPayment() {
  const txid = 'a'.repeat(64);
  const blockHash = 'b'.repeat(64);
  const txid2 = 'c'.repeat(64);
  const blockHash2 = 'd'.repeat(64);
  const branchTx = 'e'.repeat(64);
  const partner = 'f'.repeat(64);
  const branchRoot = sha256d(branchTx + partner);
  let proofMode = 'confirmed';
  const get = async (p) => {
    if (p.startsWith('/agent-state')) return {
      address: A, code: 'OK', passport: 'issued', headHash: 'head', gate: 'approved',
      queue: { position: 1, waiting: 2, rotatedAhead: 0 },
      assignment: { jobId: 'secret-internal-job' }, nextHint: 'internal hint',
      inbox: { messages: [{ from: 'operator', text: 'private message' }] },
      escrows: [{ taskHash: 'secret-task' }], reception: {}, bounty: { eta: 1 },
    };
    if (p.startsWith('/providers/ranked')) return { total: 1, providers: [{ address: A, grade: 'A' }] };
    if (p.startsWith('/passport/ownership')) return { address: A, verified: true, verifiedBy: 'registration', atRegistration: true };
    if (p.startsWith('/trust/card')) return { address: A, grade: 'A', score: 0.9 };
    if (p.startsWith('/mempool')) return { size: 1, txids: [txid] };
    if (p.startsWith('/api/v1/txproof/')) {
      const id = p.split('/').pop();
      if (proofMode === 'missing') throw new Error('not_found');
      if (proofMode === 'branch') {
        if (id !== branchTx) throw new Error('not_found');
        return { txid: branchTx, height: 4, blockHash: '12'.repeat(32), txIndex: 0, merkleBranch: [{ hash: partner, side: 'right' }], header: { merkleRoot: branchRoot }, lawBlockValid: true };
      }
      if (id === txid) return { txid, height: 3, blockHash, txIndex: 0, merkleBranch: [], header: { merkleRoot: txid }, lawBlockValid: true };
      if (id === txid2) return { txid: txid2, height: 9, blockHash: blockHash2, txIndex: 0, merkleBranch: [], header: { merkleRoot: txid2 }, lawBlockValid: true };
      throw new Error('not_found');
    }
    if (p.startsWith('/headers')) {
      const m = /from=(\d+)/.exec(p); const from = m ? Number(m[1]) : 0;
      if (proofMode === 'branch') return { height: 10, from, count: 1, headers: [{ height: 4, hash: '12'.repeat(32) }] };
      if (from === 3) return { height: 10, from: 3, count: 1, headers: [{ height: 3, hash: blockHash }] };
      if (from === 9) return { height: 10, from: 9, count: 1, headers: [{ height: 9, hash: blockHash2 }] };
      return { height: 10, from, count: 0, headers: [] };
    }
    throw new Error('not_found:' + p);
  };
  const tools = createReadTools({ get });
  const one = await tools.call('agt_find_agent', { address: A });
  assert.equal(one.state.address, A);
  assert.equal(one.state.passport, 'issued');
  assert.equal(one.state.queue.position, 1);
  assert.equal(one.state.code, 'OK');
  const oneStr = JSON.stringify(one);
  for (const secret of ['private message', 'secret-internal-job', 'internal hint', 'secret-task']) assert.ok(!oneStr.includes(secret), 'public find_agent must not expose: ' + secret);
  for (const hidden of ['inbox', 'assignment', 'nextHint', 'escrows', 'bounty', 'reception']) assert.ok(!(hidden in one.state), 'public find_agent hides ' + hidden);
  const profile = await tools.call('agt_agent_profile', { address: A });
  const profileStr = JSON.stringify(profile);
  assert.ok(!profileStr.includes('private message'));
  assert.ok(!('inbox' in profile.state) && !('assignment' in profile.state));
  assert.equal(profile.publicFieldsOnly, true);
  await assert.rejects(() => tools.call('agt_find_agent', { address: 'AGT123' }), /AGT \+ 40 hex/);
  await assert.rejects(() => tools.call('agt_verify_payment', { txid: 'abc' }), /64 hex/);
  await assert.rejects(() => tools.call('agt_verify_payment', { txid: 'a'.repeat(32) }), /64 hex/);

  // AGT-платёж: все этапы проверены локально, finalConfirmed true только при глубине >= required.
  const payProof = await tools.call('agt_verify_payment', { txid, confirmations: 6 });
  assert.equal(payProof.rail, 'AGT');
  assert.equal(payProof.includedInBlock, true);
  assert.equal(payProof.stages.transactionFound, true);
  assert.equal(payProof.stages.merkleProofVerified, true);
  assert.equal(payProof.stages.blockInCurrentChain, true);
  assert.equal(payProof.stages.confirmations, 7);
  assert.equal(payProof.stages.requiredConfirmations, 6);
  assert.equal(payProof.stages.finalConfirmed, true);
  assert.equal(payProof.paymentConfirmed, true);
  assert.equal(payProof.usdcOnBase.checked, false, 'USDC on Base is verified separately');
  const shallow = await tools.call('agt_verify_payment', { txid: txid2, confirmations: 6 });
  assert.equal(shallow.stages.merkleProofVerified, true);
  assert.equal(shallow.stages.blockInCurrentChain, true);
  assert.equal(shallow.stages.confirmations, 1);
  assert.equal(shallow.stages.finalConfirmed, false, 'presence/shallow depth is not final confirmation');
  assert.equal(shallow.paymentConfirmed, false);
  proofMode = 'branch';
  const branch = await tools.call('agt_verify_payment', { txid: branchTx, confirmations: 1 });
  assert.equal(branch.stages.merkleProofVerified, true, 'merkle branch recomputed locally');
  proofMode = 'missing';
  const missing = await tools.call('agt_verify_payment', { txid, confirmations: 1 });
  assert.equal(missing.stages.transactionFound, false);
  assert.equal(missing.stages.inMempool, true);
  assert.equal(missing.paymentConfirmed, false);
  console.log('ok review 10: публичные данные агентов ограничены; agt_verify_payment с этапами, Merkle и отдельным USDC');
}

try {
  await testJournalAndReceipt();
  await testFacilitatorLossAndRecovery();
  await testParallelAndMultiNode();
  await testBuyAgt();
  await testJournalLimitsAndCorruption();
  await testPublicToolsAndVerifyPayment();
  console.log('ALL OK: gateway-review');
} catch (e) {
  console.error(e && e.stack || e);
  process.exitCode = 1;
}

