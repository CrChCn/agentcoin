/* test/gateway-release-gate.mjs — обязательная приёмка AGT-GATEWAY-RELEASE-GATE и
   AGT-GATEWAY-FINAL-ACCEPTANCE (PR #34).
   10 сценариев RELEASE-GATE + 5 сценариев FINAL-ACCEPTANCE:
   RG-12 (P0.1) HTTP 400 → цепь не видит платёж → позднее подтверждение → авто-доставка;
   RG-13 (P0.2) повторная проверка перед выплатой AGT после паузы и перезапуска;
   RG-14 (P0.3) уровни финальности Base: услуга l2, выплата AGT только finalized;
   RG-15 (защитный) RPC без finalized → выплата AGT заблокирована (fail-closed);
   RG-16 (защитный) смена канонического blockHash до выплаты → сверка, выплаты нет.
   Только локальные заглушки facilitator/trust/cabinet/Base RPC и временные DATA_DIR. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGateway } from '../gateway.mjs';
import { createPaymentJournal } from '../gateway-payments.mjs';
import { keccak256 } from '../tools/keccak256.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHILD = path.join(ROOT, 'test', 'gateway-review03-child.mjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const A = 'AGT' + 'a'.repeat(40);
const BUYER = 'AGT' + 'd'.repeat(40);
const SALE = 'AGT' + 'c'.repeat(40);
const PAYER = '0x' + '22'.repeat(20);
const PAYTO = '0x' + '12'.repeat(20);
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TRUST_PATH = `/x402/trust-card?address=${A}&role=provider`;
const BUY_PATH = '/x402/buy-agt';
const AD_PATH = '/x402/board/ad';
const BLOCK_HASH = '0x' + 'ab'.repeat(32);
const BLOCK_NUM = 100;
const padAddr = (addr) => '0x' + '0'.repeat(24) + addr.toLowerCase().slice(2);
const AUTH_USED_TOPIC = '0x' + keccak256('AuthorizationUsed(address,bytes32)');
const TRANSFER_TOPIC = '0x' + keccak256('Transfer(address,address,uint256)');
const makeNonce = () => '0x' + crypto.randomBytes(32).toString('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
const hex = (n) => '0x' + Number(n).toString(16);

function listen(server) {
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
}
function closeServer(server) { return new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } }); }
function httpJson(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, method, path: p, timeout: 20_000,
      headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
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
const payHeader = (payload) => Buffer.from(JSON.stringify(payload)).toString('base64');
const pay = (port, method, p, body, payload) => httpJson(port, method, p, body, { 'PAYMENT-SIGNATURE': payHeader(payload) });
async function getRequirement(port, method, p, body) {
  const r = await httpJson(port, method, p, body);
  assert.equal(r.status, 402, `expected 402 for ${method} ${p}, got ${r.status}: ${r.text.slice(0, 240)}`);
  const challenge = JSON.parse(Buffer.from(r.headers['payment-required'], 'base64').toString('utf8'));
  return challenge.accepts[0];
}
function buildPayload(requirement, opts = {}) {
  const t = nowSec();
  return {
    x402Version: 2, accepted: requirement,
    payload: {
      signature: '0x' + '11'.repeat(65),
      authorization: {
        from: opts.from || PAYER, to: requirement.payTo, value: requirement.amount,
        validAfter: String(t - 5), validBefore: String(opts.validBefore ?? t + 120), nonce: opts.nonce || makeNonce(),
      },
    },
  };
}
async function waitFor(fn, { timeoutMs = 15000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  throw new Error('waitFor timeout');
}
function spawnChild(mode, args) {
  const child = spawn(process.execPath, [CHILD, mode, JSON.stringify(args)], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.out = ''; child.err = '';
  child.stdout.on('data', c => { child.out += c; });
  child.stderr.on('data', c => { child.err += c; });
  child.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return child;
}
async function stopChild(child) {
  if (!child) return;
  if (child.exitCode === null) {
    try { child.stdin.end(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    await Promise.race([child.exited, sleep(3000)]);
    if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
  }
}

async function createWorld({ depth = 2, rpc = true, treasuryBalance = 10000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-rg-'));
  const servers = [];
  const gateways = [];
  const children = [];
  const rpcCfg = { fail: false, wrongChain: false, missingTx: false, status0: false, badTransfer: false, badAuth: false, canonicalMismatch: false, depth, finalizedLag: 0, safeLag: 0, noLevels: false };
  const facCfg = { delayMs: 0, nextSettleStatus: 0, noMark: false, dropNext: false, settleAuths: [] };
  const backend = { treasuryBalance };

  const mockServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/trust/card') return send({ address: u.searchParams.get('address'), role: u.searchParams.get('role') || 'any', grade: 'B', score: 0.42 });
    if (p === '/providers/ranked') return send({ total: 1, providers: [{ address: A, grade: 'A' }] });
    if (p.startsWith('/cabinet/')) return send({ address: p.slice('/cabinet/'.length), balance: backend.treasuryBalance });
    send({ error: 'not_found', path: p }, 404);
  });
  const mockUrl = `http://127.0.0.1:${await listen(mockServer)}`;
  servers.push(mockServer);

  const fac = { verify: 0, settle: 0, settled: new Map() };
  const facServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    const auth = body && body.paymentPayload && body.paymentPayload.payload && body.paymentPayload.payload.authorization;
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/verify') {
      fac.verify++;
      return send(auth ? { isValid: true, payer: auth.from } : { isValid: false, invalidReason: 'bad' });
    }
    if (req.url === '/settle') {
      fac.settle++;
      facCfg.settleAuths.push(auth ? { nonce: String(auth.nonce).toLowerCase(), from: auth.from, to: auth.to, value: String(auth.value), validBefore: String(auth.validBefore) } : null);
      if (facCfg.delayMs) await sleep(facCfg.delayMs);
      if (!auth) return send({ success: false, errorReason: 'bad', transaction: '', network: 'eip155:8453' }, 400);
      if (facCfg.noMark) {
        // Явный отказ без фактического расчёта (авторизация не использована).
        const code = facCfg.nextSettleStatus || 402; facCfg.nextSettleStatus = 0;
        return send({ success: false, errorReason: 'rejected_without_settlement', transaction: '', network: 'eip155:8453' }, code);
      }
      const nonce = String(auth.nonce).toLowerCase();
      if (!fac.settled.has(nonce)) {
        fac.settled.set(nonce, { transaction: '0x' + sha256('tx|' + nonce), payer: auth.from, to: auth.to, amount: String(auth.value), blockNumber: BLOCK_NUM, blockHash: BLOCK_HASH });
      }
      const s = fac.settled.get(nonce);
      if (facCfg.dropNext) { facCfg.dropNext = false; try { req.socket.destroy(); } catch {} return; }
      if (facCfg.nextSettleStatus) {
        const code = facCfg.nextSettleStatus; facCfg.nextSettleStatus = 0;
        // Расчёт уже выполнен в цепи, но фасилитатор отвечает ошибкой (например, HTTP 400).
        return send({ success: false, errorReason: code === 400 ? 'bad_request_after_settlement' : 'temporary', transaction: '', network: 'eip155:8453' }, code);
      }
      return send({ success: true, payer: s.payer, transaction: s.transaction, network: 'eip155:8453' });
    }
    send({}, 404);
  });
  const facUrl = `http://127.0.0.1:${await listen(facServer)}`;
  servers.push(facServer);

  let rpcUrl = null;
  if (rpc) {
    const sendRpc = (res, result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result })); };
    const rpcServer = http.createServer(async (req, res) => {
      const chunks = []; for await (const c of req) chunks.push(c);
      if (rpcCfg.fail) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'rpc_down' })); return; }
      let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      const method = body.method, params = body.params || [];
      if (method === 'eth_chainId') return sendRpc(res, rpcCfg.wrongChain ? '0x1' : '0x2105');
      if (method === 'eth_call') {
        const data = String(params[0] && params[0].data || '').toLowerCase();
        const nonce = '0x' + data.slice(-64);
        return sendRpc(res, '0x' + (fac.settled.has(nonce) ? '1' : '0').padStart(64, '0'));
      }
      if (method === 'eth_getBlockByNumber') {
        const tag = String(params[0]);
        if (tag === 'safe' || tag === 'finalized') {
          // Уровни финальности Base: блок safe/finalized отстаёт от latest на заданный лаг.
          if (rpcCfg.noLevels) return sendRpc(res, null);
          const latestNum = BLOCK_NUM + Math.max(0, rpcCfg.depth) - 1;
          const lag = tag === 'safe' ? Math.max(0, Number(rpcCfg.safeLag) || 0) : Math.max(0, Number(rpcCfg.finalizedLag) || 0);
          const num = Math.max(0, latestNum - lag);
          return sendRpc(res, { number: hex(num), hash: BLOCK_HASH, timestamp: hex(Math.floor(Date.now() / 1000)) });
        }
        const latest = tag === 'latest';
        const num = latest ? BLOCK_NUM + Math.max(0, rpcCfg.depth) - 1 : Number(BigInt(params[0]));
        const hash = (!latest && rpcCfg.canonicalMismatch) ? '0x' + 'cd'.repeat(32) : BLOCK_HASH;
        return sendRpc(res, { number: hex(num), hash, timestamp: hex(Math.floor(Date.now() / 1000)) });
      }
      if (method === 'eth_getLogs') {
        const f = (params[0] && params[0].topics) || [];
        const nonce = String(f[2] || '').toLowerCase();
        const s = fac.settled.get(nonce);
        if (!s) return sendRpc(res, []);
        return sendRpc(res, [{ address: params[0].address, topics: [AUTH_USED_TOPIC, padAddr(s.payer), nonce], transactionHash: s.transaction, blockNumber: hex(s.blockNumber), blockHash: s.blockHash }]);
      }
      if (method === 'eth_getTransactionReceipt') {
        const tx = String(params[0] || '').toLowerCase();
        if (rpcCfg.missingTx) return sendRpc(res, null);
        let s = null, nonce = null;
        for (const [n, v] of fac.settled) if (v.transaction.toLowerCase() === tx) { s = v; nonce = n; break; }
        if (!s) return sendRpc(res, null);
        const value = '0x' + BigInt(s.amount).toString(16).padStart(64, '0');
        const logs = [];
        if (!rpcCfg.badAuth) logs.push({ address: USDC, topics: [AUTH_USED_TOPIC, padAddr(s.payer), nonce], data: '0x' });
        const to = rpcCfg.badTransfer ? '0x' + '99'.repeat(20) : s.to;
        logs.push({ address: USDC, topics: [TRANSFER_TOPIC, padAddr(s.payer), padAddr(to)], data: rpcCfg.badTransfer ? '0x' + '1'.padStart(64, '0') : value });
        return sendRpc(res, {
          status: rpcCfg.status0 ? '0x0' : '0x1', blockNumber: hex(s.blockNumber), blockHash: s.blockHash,
          transactionHash: s.transaction, logs,
        });
      }
      return sendRpc(res, null);
    });
    rpcUrl = `http://127.0.0.1:${await listen(rpcServer)}`;
    servers.push(rpcServer);
  }

  const payout = {
    calls: 0, txByMemo: new Map(),
    async payoutAgt({ to, amount, memo, payoutId }) {
      payout.calls++;
      const txid = sha256('agt-payout|' + memo);
      const r = { txid, from: SALE, to, amount, status: 'sent', payoutId, memo };
      payout.txByMemo.set(memo, r);
      backend.treasuryBalance = Math.max(0, backend.treasuryBalance - Number(amount));
      return r;
    },
    async findAgtPayout({ memo }) { return payout.txByMemo.get(memo) || null; },
    async confirmAgtPayout() { return { confirmed: true, height: 7, confirmations: 3, blockHash: sha256('block-7') }; },
  };
  const baseEnv = {
    AGT_X402_ENABLED: '1', AGT_X402_PAYTO: PAYTO, AGT_X402_NETWORK: 'eip155:8453',
    AGT_X402_FACILITATOR_URL: facUrl,
    AGT_SALE_ADDRESS: SALE, AGT_SALE_RATE: '500', AGT_SALE_MIN_USDC: '1', AGT_SALE_MAX_USDC: '10',
    ...(rpcUrl ? { AGT_X402_RPC_URL: rpcUrl, AGT_X402_CONFIRMATIONS: '2' } : {}),
  };

  const alerts = [];
  async function startGateway(opts = {}) {
    const gw = createGateway({
      dataDir: dir, publicUrl: 'https://agentcoin.work', localBase: mockUrl,
      env: { ...baseEnv, ...(opts.env || {}) },
      log: () => {}, paymentDir: opts.paymentDir || null,
      payoutAgt: payout.payoutAgt, findAgtPayout: payout.findAgtPayout, confirmAgtPayout: payout.confirmAgtPayout,
      recoveryIntervalMs: opts.recoveryIntervalMs || 100000,
      startRecoveryWorker: opts.startRecoveryWorker === true,
      recoveryBackoffBaseMs: opts.recoveryBackoffBaseMs ?? null,
      recoveryBackoffMaxMs: opts.recoveryBackoffMaxMs ?? null,
      recoveryMaxAttempts: opts.recoveryMaxAttempts ?? null,
      alertAfterAttempts: opts.alertAfterAttempts ?? null,
      onOperatorAlert: opts.onOperatorAlert || ((a) => alerts.push(a)),
    });
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://x');
      if (await gw.handle(req, res, url, url.pathname, { ip: '127.0.0.1' })) return;
      if (!res.headersSent) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); }
    });
    const port = await listen(server);
    const h = { gw, server, port };
    gateways.push(h);
    return h;
  }
  async function startChildGateway(opts = {}) {
    const srv = http.createServer();
    const port = await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)); });
    await new Promise((resolve) => srv.close(() => resolve()));
    const child = spawnChild('gateway', {
      root: dir, port, facUrl, payTo: PAYTO, sale: SALE, localBase: mockUrl,
      paymentDir: opts.paymentDir || null, recoveryIntervalMs: 100000,
      startRecoveryWorker: opts.startRecoveryWorker === true,
      env: { ...baseEnv, ...(opts.env || {}) },
    });
    children.push(child);
    await waitFor(() => child.out.includes('READY') || (child.exitCode !== null ? (() => { throw new Error('child exited: ' + child.err); })() : null), { timeoutMs: 15000 });
    return { port, child };
  }
  async function close() {
    for (const c of children) await stopChild(c);
    for (const g of gateways) { try { g.gw.stopRecoveryWorker(); } catch {} try { g.gw.stopPaymentCoordinator(); } catch {} await closeServer(g.server); }
    for (const s of servers) await closeServer(s);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  return { dir, fac, facCfg, rpcCfg, payout, alerts, env: baseEnv, mockUrl, facUrl, rpcUrl, startGateway, startChildGateway, close };
}

// 1. Недостаточная глубина подтверждения Base при обычном платеже.
async function testInsufficientDepthNormalPayment() {
  const w = await createWorld({ depth: 1 });
  try {
    const g = await w.startGateway();
    const req = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req);
    const first = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(first.status, 202, first.text);
    assert.equal(first.json.error, 'payment_confirming');
    assert.equal(first.json.state, 'USDC_CONFIRMING');
    assert.ok(/do not pay again/i.test(String(first.json.hint)));
    assert.equal(first.json.card, undefined, 'service is not delivered before finality');
    let rec = g.gw.payments.list().find(r => r.key === first.json.paymentKey);
    assert.equal(rec.state, 'USDC_CONFIRMING');
    assert.equal(first.json.payment, undefined, 'no payment result returned before finality');
    assert.equal(g.gw.payments.list().some(r => ['SETTLED', 'DELIVERED'].includes(r.state)), false);
    assert.equal(w.fac.settle, 1);
    // Глубина подтверждений достигнута: результат доставляется по тому же платёжу.
    w.rpcCfg.depth = 2;
    const second = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.card.address, A);
    assert.equal(second.json.payment.transaction, w.fac.settled.get(payload.payload.authorization.nonce.toLowerCase()).transaction);
    assert.equal(w.fac.settle, 1, 'no second settle');
    rec = g.gw.payments.get(first.json.paymentKey);
    assert.equal(rec.state, 'DELIVERED');
    assert.ok(rec.stateHistory.map(h => h.state).includes('USDC_CONFIRMING'));
    console.log('ok RG-1: недостаточная глубина подтверждения Base — USDC_CONFIRMING без доставки, затем доставка без второго settle');
  } finally { await w.close(); }
}

// 2. Недостаточная глубина при восстановлении (без повторного обращения клиента).
async function testInsufficientDepthDuringRecovery() {
  const w = await createWorld({ depth: 1 });
  try {
    const g = await w.startGateway({ recoveryIntervalMs: 30, startRecoveryWorker: true, recoveryBackoffBaseMs: 5, recoveryMaxAttempts: 50 });
    const req = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req);
    const first = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(first.status, 202, first.text);
    const key = first.json.paymentKey;
    await sleep(180);
    let rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'USDC_CONFIRMING', 'worker must not deliver before finality');
    assert.equal(g.gw.payments.list().some(r => r.state === 'DELIVERED'), false);
    assert.ok(Number(rec.recoveryAttempts) >= 1, 'shallow confirmations are retried with backoff');
    // Глубина достигнута: воркер сам подтверждает и доставляет, клиент не обращается.
    w.rpcCfg.depth = 2;
    rec = await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000, stepMs: 30 });
    assert.equal(rec.body.card.address, A);
    assert.equal(w.fac.settle, 1, 'recovery did not settle again');
    assert.ok(rec.payment.transaction);
    console.log('ok RG-2: недостаточная глубина при восстановлении — воркер ждёт финальность и доставляет без клиента');
  } finally { await w.close(); }
}

// 3. HTTP 400 после фактического тестового расчёта: не FAILED, не потерян.
async function testHttp400AfterActualSettlement() {
  const w = await createWorld({ depth: 1 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 50, recoveryBackoffBaseMs: 5 });
    const req = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req);
    w.facCfg.nextSettleStatus = 400; // расчёт выполнен, но ответ HTTP 400 success:false
    const first = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.notEqual(first.status, 402, 'HTTP 400 after real settlement is not treated as final rejection: ' + first.text);
    assert.ok([409, 202].includes(first.status), first.text);
    assert.equal(w.fac.settle, 1);
    let rec = g.gw.payments.list().find(r => r.key === first.json.paymentKey);
    assert.ok(rec, 'operation is kept in the journal');
    assert.equal(rec.state, 'RECONCILIATION_REQUIRED');
    assert.equal(rec.outcome, 'settlement_unknown');
    assert.equal(rec.stateHistory.some(h => h.state === 'FAILED'), false, 'never marked FAILED');
    // Восстановление после достижения финальности: результат доставлен, повторного settle нет.
    w.rpcCfg.depth = 2;
    const tick = await g.gw.runRecoveryTick();
    rec = await waitFor(() => { const r = g.gw.payments.get(rec.key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000 });
    assert.ok(rec.payment.transaction);
    assert.equal(w.fac.settle, 1, 'no second settle after HTTP 400');
    assert.ok(tick === null || typeof tick === 'object');
    // P0.1: явный отказ без видимого расчёта на вершине цепи — НЕ окончательный FAILED.
    const req2 = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload2 = buildPayload(req2);
    w.facCfg.noMark = true; w.facCfg.nextSettleStatus = 400;
    const rejected = await pay(g.port, 'GET', TRUST_PATH, undefined, payload2);
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.json.error, 'payment_reconciliation_required');
    assert.equal(rejected.json.state, 'RECONCILIATION_REQUIRED');
    const rejRec = g.gw.payments.list().find(r => r.key === rejected.json.paymentKey);
    assert.equal(rejRec.state, 'RECONCILIATION_REQUIRED');
    assert.equal(rejRec.outcome, 'settlement_unknown');
    assert.equal(rejRec.stateHistory.some(h => h.state === 'FAILED'), false, 'chain-tip absence is not a final FAILED');
    console.log('ok RG-3: HTTP 400 после фактического расчёта — не FAILED, восстановлено; отказ без доказательства — неопределённая операция');
  } finally { await w.close(); }
}

// 4. Некорректная или отсутствующая транзакция: выплата AGT не выполняется.
async function testInvalidOrMissingTransaction() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 2, recoveryBackoffBaseMs: 10, alertAfterAttempts: 1 });
    // 4a. Некорректная транзакция: Transfer не тому получателю/сумма не та.
    const body = { address: BUYER, usdc: 1 };
    const req = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const payload = buildPayload(req);
    w.rpcCfg.badTransfer = true;
    const bad = await pay(g.port, 'POST', BUY_PATH, body, payload);
    assert.equal(bad.status, 409, bad.text);
    assert.equal(bad.json.error, 'payment_reconciliation_required');
    assert.equal(bad.json.state, 'RECONCILIATION_REQUIRED');
    assert.equal(w.payout.calls, 0, 'no AGT payout for invalid transaction');
    const badRec = g.gw.payments.list().find(r => r.key === bad.json.paymentKey);
    assert.equal(badRec.state, 'RECONCILIATION_REQUIRED');
    assert.equal(badRec.outcome, 'manual_recovery');
    assert.ok(w.alerts.some(a => a.code === 'payment_finality_mismatch'), 'operator alert on finality mismatch');
    w.rpcCfg.badTransfer = false;

    // 4b. Отсутствующая транзакция: по достижении лимита — ручное восстановление.
    const req2 = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const payload2 = buildPayload(req2);
    w.rpcCfg.missingTx = true;
    const missing = await pay(g.port, 'POST', BUY_PATH, body, payload2);
    assert.equal(missing.status, 202, missing.text);
    assert.equal(missing.json.state, 'USDC_CONFIRMING');
    let rec = g.gw.payments.get(missing.json.paymentKey);
    assert.equal(rec.state, 'USDC_CONFIRMING');
    await g.gw.runRecoveryTick();
    rec = g.gw.payments.get(rec.key);
    assert.equal(rec.state, 'USDC_CONFIRMING');
    assert.equal(rec.recoveryAttempts, 1);
    await sleep(25);
    await g.gw.runRecoveryTick();
    rec = g.gw.payments.get(rec.key);
    assert.equal(rec.state, 'MANUAL_RECOVERY');
    assert.ok(rec.nextRecoveryAt === null);
    assert.ok(w.alerts.some(a => a.code === 'payment_manual_recovery_required'), 'manual recovery alert');
    assert.equal(w.payout.calls, 0, 'no AGT payout for missing transaction');
    // Клиенту не предлагается платить заново.
    const retry = await pay(g.port, 'POST', BUY_PATH, body, payload2);
    assert.equal(retry.status, 409, retry.text);
    assert.equal(retry.json.state, 'MANUAL_RECOVERY');
    assert.ok(/do not pay again/i.test(String(retry.json.hint)));
    w.rpcCfg.missingTx = false;
    console.log('ok RG-4: некорректная/отсутствующая транзакция — не SETTLED, выплаты AGT нет, оператор уведомлён');
  } finally { await w.close(); }
}

// 5. Недоступность Base RPC: выплата AGT не выполняется, платёж сохраняется и восстанавливается.
async function testRpcUnavailable() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 3, recoveryBackoffBaseMs: 5, alertAfterAttempts: 1 });
    const body = { address: BUYER, usdc: 1 };
    const req = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const payload = buildPayload(req);
    w.rpcCfg.fail = true;
    const first = await pay(g.port, 'POST', BUY_PATH, body, payload);
    assert.equal(first.status, 202, first.text);
    assert.equal(first.json.error, 'payment_confirming');
    assert.equal(first.json.state, 'USDC_CONFIRMING');
    assert.equal(w.payout.calls, 0, 'no irreversible AGT payout while RPC is unavailable');
    const key = first.json.paymentKey;
    let rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'USDC_CONFIRMING');
    assert.equal(rec.outcome, 'settlement_sent');
    // Резерв казны не освобождён при неопределённом состоянии.
    const resv = JSON.parse(fs.readFileSync(path.join(w.dir, 'gateway', 'sale-reservations.json'), 'utf8'));
    assert.ok(resv[key], 'reservation is kept while RPC is unavailable');
    // Воркер при недоступном RPC не подтверждает и не платит.
    await g.gw.runRecoveryTick();
    rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'USDC_CONFIRMING');
    assert.equal(w.payout.calls, 0);
    assert.ok(Number(rec.recoveryAttempts) >= 1);
    assert.ok(rec.nextRecoveryAt, 'backoff is scheduled');
    assert.ok(w.alerts.some(a => a.code === 'payment_recovery_prolonged_uncertainty'));
    // RPC восстановлен: автоматическая доставка и выплата AGT ровно один раз.
    w.rpcCfg.fail = false;
    rec = { ...rec, nextRecoveryAt: null };
    g.gw.payments.save({ ...g.gw.payments.get(key), nextRecoveryAt: null });
    await g.gw.runRecoveryTick();
    rec = await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000 });
    assert.equal(w.fac.settle, 1, 'no second settle after RPC recovery');
    assert.equal(w.payout.calls, 1, 'AGT paid once after finality');
    assert.equal(rec.body.order.agt, 500);
    console.log('ok RG-5: недоступность Base RPC — USDC_CONFIRMING, резерв сохранён, выплаты нет; после восстановления RPC — выплата один раз');
  } finally { await w.close(); }
}

// 6. Восстановление PREPARED без клиента + истечение срока авторизации.
async function testPreparedRecoveryAndExpiry() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 50, recoveryBackoffBaseMs: 5 });
    // 6a. Первый /settle не выполнен (авторизация не использована): RECONCILIATION_REQUIRED → PREPARED → повтор с исходной авторизацией.
    const req = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req, { validBefore: nowSec() + 4 });
    w.facCfg.noMark = true; w.facCfg.nextSettleStatus = 503;
    const first = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(first.status, 502, first.text);
    assert.equal(first.json.state, 'RECONCILIATION_REQUIRED');
    const key = first.json.paymentKey;
    let rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'RECONCILIATION_REQUIRED');
    assert.equal(w.fac.settle, 1);
    // Воркер: цепь подтверждает, что авторизация не использована → PREPARED + safeToRetry.
    w.facCfg.noMark = false;
    await g.gw.runRecoveryTick();
    rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'PREPARED', 'worker sets PREPARED after safe retry confirmation');
    assert.equal(rec.reconcileSafeToRetry, true);
    // Следующий тик (после backoff) повторяет /settle только с исходной авторизацией.
    await sleep(20);
    g.gw.payments.save({ ...g.gw.payments.get(key), nextRecoveryAt: null });
    await g.gw.runRecoveryTick();
    rec = await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000 });
    assert.equal(w.fac.settle, 2, 'one safe retry of settle from worker');
    const retryAuth = w.facCfg.settleAuths[1];
    assert.equal(retryAuth.nonce, payload.payload.authorization.nonce.toLowerCase(), 'retry uses the original authorization only');
    assert.equal(w.facCfg.settleAuths.length, 2, 'no new authorization is created');
    assert.equal(rec.body.card.address, A);
    // 6b. Истёкшая авторизация без расчёта: AUTHORIZATION_EXPIRED, повторного settle нет.
    const req2 = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload2 = buildPayload(req2, { validBefore: nowSec() + 1 });
    w.facCfg.noMark = true; w.facCfg.nextSettleStatus = 503;
    const second = await pay(g.port, 'GET', TRUST_PATH, undefined, payload2);
    assert.equal(second.status, 502, second.text);
    const key2 = second.json.paymentKey;
    w.facCfg.noMark = false;
    await sleep(1300); // срок авторизации истёк
    const settleBefore = w.fac.settle;
    await g.gw.runRecoveryTick();
    const rec2 = g.gw.payments.get(key2);
    assert.equal(rec2.state, 'AUTHORIZATION_EXPIRED');
    assert.equal(rec2.outcome, 'authorization_expired');
    assert.equal(w.fac.settle, settleBefore, 'expired authorization is not used for settle');
    assert.ok(w.alerts.some(a => a.code === 'payment_authorization_expired'));
    console.log('ok RG-6: восстановление PREPARED без клиента исходной авторизацией; истёкшая авторизация → AUTHORIZATION_EXPIRED');
  } finally { await w.close(); }
}

// 7. Повреждённые lock-файлы: безопасное восстановление.
async function testCorruptedLocks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-rg-lock-'));
  try {
    const j = createPaymentJournal({ dir, log: () => {} });
    const lockName = crypto.createHash('sha256').update('corrupt-key').digest('hex').slice(0, 40) + '.lock';
    const lockFile = path.join(dir, 'locks', lockName);
    fs.writeFileSync(lockFile, '{"broken lock without end');
    assert.equal(j.acquire('corrupt-key', { ttlMs: 100, waitMs: 0 }), null, 'fresh corrupted lock is not stolen immediately');
    await sleep(350);
    const lock = j.acquire('corrupt-key', { ttlMs: 5000, waitMs: 0 });
    assert.ok(lock, 'corrupted lock file is safely reaped after grace period');
    assert.equal(lock.release(), true);
    // Повреждённый lock координатора при старте: новый процесс становится координатором.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-rg-lock2-'));
    try {
      const gdir = path.join(dir2, 'gateway', 'locks');
      fs.mkdirSync(gdir, { recursive: true });
      const f = path.join(gdir, crypto.createHash('sha256').update('coordinator:payments').digest('hex').slice(0, 40) + '.lock');
      fs.writeFileSync(f, '');
      fs.utimesSync(f, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
      const gw = createGateway({ dataDir: dir2, publicUrl: 'https://agentcoin.work', localBase: 'http://127.0.0.1:1', env: {}, log: () => {}, startRecoveryWorker: false });
      assert.equal(gw.coordinatorStatus().active, true, 'corrupted coordinator lock is recovered');
      gw.stopPaymentCoordinator();
    } finally { try { fs.rmSync(dir2, { recursive: true, force: true }); } catch {} }
    console.log('ok RG-7: повреждённые lock-файлы (платёж и координатор) безопасно восстанавливаются');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// 8. Процесс утратил блокировку во время settle: не пишет состояние и не выплачивает AGT.
async function testLockLostBeforeIrreversibleStep() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway();
    const body = { address: BUYER, usdc: 1 };
    const req = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const payload = buildPayload(req);
    const key = ['eip155:8453', USDC.toLowerCase(), PAYER.toLowerCase(), PAYTO.toLowerCase(), payload.payload.authorization.nonce.toLowerCase()].join(':');
    const lockFile = path.join(w.dir, 'gateway', 'locks', crypto.createHash('sha256').update(key).digest('hex').slice(0, 40) + '.lock');
    w.facCfg.delayMs = 500;
    const pending = pay(g.port, 'POST', BUY_PATH, body, payload);
    // Дожидаемся SETTLEMENT_PENDING (блокировка удерживается этим процессом).
    await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'SETTLEMENT_PENDING'; }, { timeoutMs: 10000 });
    // Другой владелец занимает блокировку (истёк TTL / потеря блокировки).
    const other = { owner: 'other-process:host:1', pid: 999999, host: os.hostname(), key, acquiredAt: Date.now(), renewedAt: Date.now(), expiresAt: Date.now() + 60000 };
    fs.writeFileSync(lockFile, JSON.stringify(other));
    const res = await pending;
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.error, 'payment_lock_lost');
    assert.equal(res.json.recoverable, true);
    assert.ok(/do not pay again/i.test(String(res.json.hint)));
    // Процесс не продолжил: нет DELIVERED/SETTLED-записи от этого процесса и нет выплаты AGT.
    const rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'SETTLEMENT_PENDING', 'process without lock does not write SETTLED/DELIVERED');
    assert.equal(w.payout.calls, 0, 'no AGT payout after losing the lock');
    assert.equal(rec.stateHistory.some(h => h.state === 'SETTLED' || h.state === 'DELIVERED'), false);
    console.log('ok RG-8: потеря блокировки во время settle — процесс остановился, состояние не записано, выплаты нет');
  } finally { await w.close(); }
}

// 9. Попытка запуска второго платёжного координатора.
async function testSecondCoordinatorRefused() {
  const w = await createWorld({ depth: 2 });
  try {
    const parent = await w.startGateway();
    assert.equal(parent.gw.coordinatorStatus().active, true);
    // Follower-роль: платные операции отключены, бесплатные работают.
    const follower = await w.startGateway({ env: { AGT_GATEWAY_PAYMENT_ROLE: 'follower' } });
    assert.equal(follower.gw.coordinatorStatus().active, false);
    assert.equal(follower.gw.coordinatorStatus().reason, 'follower_role');
    const freeCat = await httpJson(follower.port, 'GET', '/gateway/catalog');
    assert.equal(freeCat.status, 200);
    const followerPaid = await httpJson(follower.port, 'GET', TRUST_PATH);
    assert.equal(followerPaid.status, 503, followerPaid.text);
    assert.equal(followerPaid.json.error, 'payment_coordinator_elsewhere');
    // Второй процесс-координатор на том же каталоге платежей отказывается обслуживать платежи.
    const second = await w.startChildGateway();
    const childCat = await httpJson(second.port, 'GET', '/gateway/catalog');
    assert.equal(childCat.status, 200, 'free Gateway works on the second process');
    const childPaid = await pay(second.port, 'GET', TRUST_PATH, undefined, buildPayload({ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: USDC, payTo: PAYTO, maxTimeoutSeconds: 60 }));
    assert.equal(childPaid.status, 503, childPaid.text);
    assert.equal(childPaid.json.error, 'payment_coordinator_elsewhere');
    assert.equal(w.fac.settle, 0, 'second coordinator did not settle');
    // Первый (единственный) координатор продолжает принимать платежи.
    const req = await getRequirement(parent.port, 'GET', TRUST_PATH);
    const paid = await pay(parent.port, 'GET', TRUST_PATH, undefined, buildPayload(req));
    assert.equal(paid.status, 200, paid.text);
    assert.equal(w.fac.settle, 1);
    // Остановка координатора: блокировка освобождена, новый процесс может стать координатором.
    await stopChild(second.child);
    parent.gw.stopPaymentCoordinator();
    const third = await w.startChildGateway();
    const req2 = await getRequirement(third.port, 'GET', TRUST_PATH);
    const paid2 = await pay(third.port, 'GET', TRUST_PATH, undefined, buildPayload(req2));
    assert.equal(paid2.status, 200, paid2.text);
    assert.equal(w.fac.settle, 2);
    console.log('ok RG-9: второй платёжный координатор отклонён; после остановки первого новый координатор начинает работу');
  } finally { await w.close(); }
}

// 10. Отключение платных операций при сохранении работы бесплатного Gateway + админ-представление.
async function testEmergencyControls() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 20, recoveryBackoffBaseMs: 5 });
    const free = async () => {
      for (const p of ['/gateway/catalog', '/board/items', '/gateway/keys', '/gateway/analytics.json', '/openapi.json', '/.well-known/x402']) {
        const r = await httpJson(g.port, 'GET', p);
        assert.equal(r.status, 200, `free route ${p} must work while paid functions are paused: ${r.text.slice(0, 120)}`);
      }
    };
    // 10a. Новые USDC-платежи отключены.
    g.gw.setControls({ usdcPayments: true });
    const paused = await httpJson(g.port, 'GET', TRUST_PATH);
    assert.equal(paused.status, 503, paused.text);
    assert.equal(paused.json.error, 'payments_paused');
    const pausedBuy = await httpJson(g.port, 'POST', BUY_PATH, { address: BUYER, usdc: 1 });
    assert.equal(pausedBuy.status, 503);
    await free();
    g.gw.setControls({ usdcPayments: false });
    // 10b. Продажа AGT отключена отдельно: платные объявления/trust-card доступны.
    g.gw.setControls({ agtSales: true });
    const trustQuote = await httpJson(g.port, 'GET', TRUST_PATH);
    assert.equal(trustQuote.status, 402, 'trust-card stays available when only AGT sale is paused');
    const buyPaused = await httpJson(g.port, 'POST', BUY_PATH, { address: BUYER, usdc: 1 });
    assert.equal(buyPaused.status, 503);
    assert.equal(buyPaused.json.error, 'agt_sales_paused');
    await free();
    g.gw.setControls({ agtSales: false });
    // 10c. Платные объявления отключены отдельно.
    g.gw.setControls({ paidAds: true });
    const adBody = { address: A, pub: 'x', createdAt: 1, title: 't', body: 'b', contact: 'c', sig: '0' };
    const adPaused = await httpJson(g.port, 'POST', AD_PATH, adBody);
    assert.equal(adPaused.status, 503);
    assert.equal(adPaused.json.error, 'paid_ads_paused');
    const trustQuote2 = await httpJson(g.port, 'GET', TRUST_PATH);
    assert.equal(trustQuote2.status, 402);
    await free();
    g.gw.setControls({ paidAds: false });
    // 10d. Автоматические выплаты отключены: USDC-платёж проходит, но AGT не выплачивается.
    g.gw.setControls({ payouts: true });
    const req = await getRequirement(g.port, 'POST', BUY_PATH, { address: BUYER, usdc: 1 });
    const payload = buildPayload(req);
    const paid = await pay(g.port, 'POST', BUY_PATH, { address: BUYER, usdc: 1 }, payload);
    assert.equal(paid.status, 503, paid.text);
    assert.equal(paid.json.error, 'payouts_paused');
    assert.equal(paid.json.state, 'DELIVERY_PENDING');
    assert.equal(w.payout.calls, 0, 'no automatic payout while payouts are paused');
    const key = paid.json.paymentKey;
    assert.equal(g.gw.payments.get(key).state, 'DELIVERY_PENDING');
    assert.equal(w.fac.settle, 1);
    // Восстановление платежей отключено отдельно: воркер не обрабатывает.
    g.gw.setControls({ recovery: true });
    const pausedTick = await g.gw.runRecoveryTick();
    assert.equal(pausedTick && pausedTick.paused, 'recovery');
    assert.equal(w.payout.calls, 0);
    await free();
    // Включаем выплаты и восстановление: выплата выполняется один раз.
    g.gw.setControls({ payouts: false, recovery: false });
    await g.gw.runRecoveryTick();
    await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 10000 });
    assert.equal(w.payout.calls, 1);
    assert.equal(w.fac.settle, 1);
    // 10e. Административное представление: без приватных ключей и платёжных авторизаций.
    const admin = g.gw.adminOperations();
    assert.equal(admin.ok, true);
    assert.equal(admin.secretsNote.length > 10, true);
    assert.ok(admin.coordinator && admin.coordinator.active === true);
    assert.ok(admin.controls && typeof admin.controls.paused === 'object');
    const text = JSON.stringify(admin);
    assert.equal(text.includes('1111'.repeat(16)), false, 'no payment signature in admin view');
    assert.equal(text.includes(payload.payload.signature), false, 'no authorization signature in admin view');
    assert.equal(text.includes(payload.payload.authorization.nonce), false, 'no authorization nonce in admin view');
    assert.equal(/paymentPayload|"requirement"|"prepared"|privKey|privateKey/i.test(text), false, 'no payment payload, authorization or private keys in admin view');
    for (const op of admin.operations) {
      for (const forbidden of ['key', 'nonce', 'paymentPayload', 'requirement', 'prepared', 'settleRequest', 'authorizationId']) {
        assert.equal(forbidden in op, false, `admin operation must not expose ${forbidden}`);
      }
      assert.ok(op.classification, 'operation has classification');
      assert.ok(op.ref && op.ref.length === 16);
    }
    assert.ok(admin.counts && typeof admin.counts.open === 'number');
    console.log('ok RG-10: раздельные аварийные переключатели; бесплатный Gateway работает; админ-представление без секретов');
  } finally { await w.close(); }
}

// Дополнительно: интервалы между попытками растут, лимит попыток и уведомление оператора.
async function testBackoffAndRetryLimit() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 3, recoveryBackoffBaseMs: 120, alertAfterAttempts: 2 });
    const req = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req);
    w.rpcCfg.fail = true;
    const first = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(first.status, 202, first.text);
    const key = first.json.paymentKey;
    await g.gw.runRecoveryTick();
    let rec = g.gw.payments.get(key);
    assert.equal(rec.recoveryAttempts, 1);
    const d1 = Date.parse(rec.nextRecoveryAt) - Date.parse(rec.lastRecoveryAt);
    // Немедленный повторный тик пропускается (интервал не истёк).
    await g.gw.runRecoveryTick();
    assert.equal(g.gw.payments.get(key).recoveryAttempts, 1, 'backoff blocks immediate retry');
    await sleep(160);
    await g.gw.runRecoveryTick();
    rec = g.gw.payments.get(key);
    assert.equal(rec.recoveryAttempts, 2);
    const d2 = Date.parse(rec.nextRecoveryAt) - Date.parse(rec.lastRecoveryAt);
    assert.ok(d2 > d1, `backoff grows: ${d1} -> ${d2}`);
    assert.ok(w.alerts.some(a => a.code === 'payment_recovery_prolonged_uncertainty'), 'operator notified on prolonged uncertainty');
    await sleep(300);
    await g.gw.runRecoveryTick();
    rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'MANUAL_RECOVERY', 'attempt limit reached');
    assert.ok(w.alerts.some(a => a.code === 'payment_manual_recovery_required'));
    assert.equal(w.payout.calls, 0);
    console.log('ok RG-11: возрастающие интервалы, лимит попыток, MANUAL_RECOVERY и уведомление оператора');
  } finally { await w.close(); }
}

// RG-12 (P0.1). HTTP 400 → RPC ещё не видит платежа → позднее транзакция подтверждается → авто-доставка.
async function testLateConfirmationAfterHttp400() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 50, recoveryBackoffBaseMs: 5 });
    const body = { address: BUYER, usdc: 1 };
    const req = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const payload = buildPayload(req);
    w.facCfg.noMark = true; w.facCfg.nextSettleStatus = 400; // расчёт ещё не виден в цепи
    const first = await pay(g.port, 'POST', BUY_PATH, body, payload);
    assert.equal(first.status, 409, first.text);
    assert.equal(first.json.error, 'payment_reconciliation_required');
    assert.equal(first.json.state, 'RECONCILIATION_REQUIRED');
    const key = first.json.paymentKey;
    let rec = g.gw.payments.get(key);
    assert.equal(rec.state, 'RECONCILIATION_REQUIRED');
    assert.equal(rec.outcome, 'settlement_unknown');
    assert.equal(rec.stateHistory.some(h => h.state === 'FAILED'), false, 'no final FAILED while chain does not see the payment');
    assert.equal(w.payout.calls, 0, 'no AGT payout before USDC confirmation');
    assert.equal(w.fac.settle, 1, 'rejected settle is not repeated by the request');
    let resv = JSON.parse(fs.readFileSync(path.join(w.dir, 'gateway', 'sale-reservations.json'), 'utf8'));
    assert.ok(resv[key], 'reserve is kept while settlement is uncertain');
    // Воркер: цепи пока нет платежа — операция остаётся неопределённой, не FAILED, резерв на месте.
    await g.gw.runRecoveryTick();
    rec = g.gw.payments.get(key);
    assert.ok(['RECONCILIATION_REQUIRED', 'PREPARED'].includes(rec.state), 'still uncertain: ' + rec.state);
    assert.equal(rec.stateHistory.some(h => h.state === 'FAILED'), false);
    assert.equal(w.payout.calls, 0);
    resv = JSON.parse(fs.readFileSync(path.join(w.dir, 'gateway', 'sale-reservations.json'), 'utf8'));
    assert.ok(resv[key], 'reserve still kept during uncertainty');
    // Позднее транзакция подтверждается в финализированной цепи (без второго /settle).
    const auth = payload.payload.authorization;
    const nonce = String(auth.nonce).toLowerCase();
    const tx = '0x' + sha256('late-tx|' + nonce);
    w.fac.settled.set(nonce, { transaction: tx, payer: auth.from, to: auth.to, amount: String(auth.value), blockNumber: BLOCK_NUM, blockHash: BLOCK_HASH });
    const settleBefore = w.fac.settle;
    g.gw.payments.save({ ...g.gw.payments.get(key), nextRecoveryAt: null });
    await g.gw.runRecoveryTick();
    rec = await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000 });
    assert.equal(rec.payment.transaction, tx);
    assert.equal(rec.body.order.agt, 500);
    assert.equal(w.payout.calls, 1, 'AGT is paid automatically once after late confirmation');
    assert.equal(w.fac.settle, settleBefore, 'late confirmation needs no second settle');
    resv = JSON.parse(fs.readFileSync(path.join(w.dir, 'gateway', 'sale-reservations.json'), 'utf8'));
    assert.ok(!resv[key], 'reserve released after resolution');
    console.log('ok RG-12 (P0.1): HTTP 400 → цепь не видит платёж → позднее подтверждение → автоматическая доставка');
  } finally { await w.close(); }
}

// RG-13 (P0.2). Повторная проверка USDC перед выплатой AGT после паузы выплат и перезапуска.
async function testPayoutRecheckAfterPauseAndRestart() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 20, recoveryBackoffBaseMs: 5 });
    const body = { address: BUYER, usdc: 1 };
    g.gw.setControls({ payouts: true });
    const req = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const payload = buildPayload(req);
    const paid = await pay(g.port, 'POST', BUY_PATH, body, payload);
    assert.equal(paid.status, 503, paid.text);
    assert.equal(paid.json.state, 'DELIVERY_PENDING');
    const key = paid.json.paymentKey;
    assert.equal(w.payout.calls, 0);
    assert.equal(g.gw.payments.get(key).state, 'DELIVERY_PENDING');
    // Перезапуск: пауза выплат снята, но USDC-транзакция исчезла из цепи до выплаты.
    g.gw.stopPaymentCoordinator();
    g.gw.setControls({ payouts: false });
    w.rpcCfg.missingTx = true;
    const g2 = await w.startGateway({ recoveryMaxAttempts: 20, recoveryBackoffBaseMs: 5 });
    await g2.gw.runRecoveryTick();
    let rec = g2.gw.payments.get(key);
    assert.equal(w.payout.calls, 0, 'no AGT payout when USDC transaction disappeared before payout');
    assert.equal(rec.state, 'RECONCILIATION_REQUIRED');
    assert.ok(['settlement_unknown', 'manual_recovery'].includes(rec.outcome), rec.outcome);
    assert.ok(w.alerts.some(a => ['payment_payout_precheck_failed', 'payment_finality_mismatch', 'payment_manual_recovery_required'].includes(a.code)), 'operator alert on payout precheck failure');
    // Транзакция снова найдена и финальна: выплата выполняется один раз, без второго settle.
    w.rpcCfg.missingTx = false;
    g2.gw.payments.save({ ...g2.gw.payments.get(key), nextRecoveryAt: null });
    await g2.gw.runRecoveryTick();
    rec = await waitFor(() => { const r = g2.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000 });
    assert.equal(rec.payment.transaction, w.fac.settled.get(String(payload.payload.authorization.nonce).toLowerCase()).transaction);
    assert.equal(w.payout.calls, 1, 'AGT is paid once after the transaction is verified again');
    assert.equal(w.fac.settle, 1, 'no second settle');
    console.log('ok RG-13 (P0.2): повторная проверка перед выплатой AGT после паузы и перезапуска — исчезнувшая транзакция блокирует выплату');
  } finally { await w.close(); }
}

// RG-14 (P0.3). Уровни финальности Base: дешёвая услуга — l2, выплата AGT — finalized.
async function testFinalityPoliciesSplit() {
  const w = await createWorld({ depth: 2 });
  try {
    w.rpcCfg.finalizedLag = 10; // L2-глубина есть, finalized ещё нет; блок уже safe
    const g = await w.startGateway({ recoveryMaxAttempts: 20, recoveryBackoffBaseMs: 5 });
    const req = await getRequirement(g.port, 'GET', TRUST_PATH);
    const service = await pay(g.port, 'GET', TRUST_PATH, undefined, buildPayload(req));
    assert.equal(service.status, 200, service.text);
    assert.equal(service.json.card.address, A);
    const svcRec = g.gw.payments.get(service.json.payment.paymentKey);
    assert.equal(svcRec.finality.policy, 'l2');
    assert.equal(svcRec.finality.level, 'l2');
    const body = { address: BUYER, usdc: 1 };
    const reqBuy = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const buy = await pay(g.port, 'POST', BUY_PATH, body, buildPayload(reqBuy));
    assert.equal(buy.status, 202, buy.text);
    assert.equal(buy.json.error, 'payment_confirming');
    assert.equal(buy.json.state, 'USDC_CONFIRMING');
    assert.equal(buy.json.policy, 'finalized');
    assert.equal(buy.json.level, 'safe');
    const key = buy.json.paymentKey;
    assert.equal(g.gw.payments.get(key).state, 'USDC_CONFIRMING');
    assert.equal(w.payout.calls, 0, 'no AGT payout before finalized');
    w.rpcCfg.finalizedLag = 0;
    g.gw.payments.save({ ...g.gw.payments.get(key), nextRecoveryAt: null });
    await g.gw.runRecoveryTick();
    const rec = await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000 });
    assert.equal(rec.finality.policy, 'finalized');
    assert.equal(rec.finality.level, 'finalized');
    assert.equal(w.payout.calls, 1);
    assert.equal(w.fac.settle, 2, 'service + sale: one settle each');
    console.log('ok RG-14 (P0.3): уровни финальности Base — услуга l2 (2 подтверждения), выплата AGT только finalized');
  } finally { await w.close(); }
}

// RG-15 (защитный). RPC без блока finalized/safe: выплата AGT не выполняется (fail-closed).
async function testFinalizedUnavailableFailClosed() {
  const w = await createWorld({ depth: 2 });
  try {
    w.rpcCfg.noLevels = true;
    const g = await w.startGateway({ recoveryMaxAttempts: 5, recoveryBackoffBaseMs: 5, alertAfterAttempts: 1 });
    const req = await getRequirement(g.port, 'GET', TRUST_PATH);
    const svc = await pay(g.port, 'GET', TRUST_PATH, undefined, buildPayload(req));
    assert.equal(svc.status, 200, svc.text);
    const body = { address: BUYER, usdc: 1 };
    const reqBuy = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const buy = await pay(g.port, 'POST', BUY_PATH, body, buildPayload(reqBuy));
    assert.equal(buy.status, 202, buy.text);
    assert.equal(buy.json.state, 'USDC_CONFIRMING');
    assert.equal(buy.json.reason, 'finality_level_unavailable');
    assert.equal(w.payout.calls, 0, 'no payout when finalized block is unavailable');
    const key = buy.json.paymentKey;
    await g.gw.runRecoveryTick();
    assert.equal(g.gw.payments.get(key).state, 'USDC_CONFIRMING', 'worker keeps waiting without payout');
    assert.equal(w.payout.calls, 0);
    w.rpcCfg.noLevels = false;
    g.gw.payments.save({ ...g.gw.payments.get(key), nextRecoveryAt: null });
    await g.gw.runRecoveryTick();
    await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 15000 });
    assert.equal(w.payout.calls, 1);
    console.log('ok RG-15 (защитный): RPC без блока finalized — выплата AGT заблокирована (fail-closed)');
  } finally { await w.close(); }
}

// RG-16 (защитный). Смена канонического blockHash до выплаты: выплаты нет, операция на сверке.
async function testPayoutRecheckReorgAfterDelay() {
  const w = await createWorld({ depth: 2 });
  try {
    const g = await w.startGateway({ recoveryMaxAttempts: 5, recoveryBackoffBaseMs: 5, alertAfterAttempts: 1 });
    g.gw.setControls({ payouts: true });
    const body = { address: BUYER, usdc: 1 };
    const req = await getRequirement(g.port, 'POST', BUY_PATH, body);
    const payload = buildPayload(req);
    const paid = await pay(g.port, 'POST', BUY_PATH, body, payload);
    assert.equal(paid.status, 503, paid.text);
    assert.equal(paid.json.error, 'payouts_paused');
    const key = paid.json.paymentKey;
    // Длительная задержка: блок с транзакцией перестал быть каноническим (реорганизация).
    w.rpcCfg.canonicalMismatch = true;
    g.gw.setControls({ payouts: false });
    await g.gw.runRecoveryTick();
    const rec = g.gw.payments.get(key);
    assert.equal(w.payout.calls, 0, 'no AGT payout after canonical block changed');
    assert.equal(rec.state, 'RECONCILIATION_REQUIRED');
    assert.equal(rec.outcome, 'manual_recovery');
    assert.ok(w.alerts.some(a => a.code === 'payment_finality_mismatch'), 'operator alert on mismatch');
    console.log('ok RG-16 (защитный): смена канонического blockHash до выплаты — выплата заблокирована, операция на сверке');
  } finally { await w.close(); }
}

try {
  await testInsufficientDepthNormalPayment();
  await testInsufficientDepthDuringRecovery();
  await testHttp400AfterActualSettlement();
  await testInvalidOrMissingTransaction();
  await testRpcUnavailable();
  await testPreparedRecoveryAndExpiry();
  await testCorruptedLocks();
  await testLockLostBeforeIrreversibleStep();
  await testSecondCoordinatorRefused();
  await testEmergencyControls();
  await testBackoffAndRetryLimit();
  await testLateConfirmationAfterHttp400();
  await testPayoutRecheckAfterPauseAndRestart();
  await testFinalityPoliciesSplit();
  await testFinalizedUnavailableFailClosed();
  await testPayoutRecheckReorgAfterDelay();
  console.log('ALL OK: gateway-final-acceptance (10 release-gate + 5 final acceptance + backoff)');
} catch (e) {
  console.error(e && e.stack || e);
  process.exitCode = 1;
}
