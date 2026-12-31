/* test/gateway-review03.mjs — обязательные испытания REVIEW-03 PR #34 (P0-1…P0-7).
   Только локальные заглушки facilitator/trust/cabinet/Base RPC, изолированные
   временные DATA_DIR, без реальных средств и без внешней сети. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGateway, verifyReceipt } from '../gateway.mjs';
import { createPaymentJournal, DEFAULT_LOCK_TTL_MS } from '../gateway-payments.mjs';
import { createPayoutIndex, createPayoutService, PAYOUT_STATES } from '../gateway-payouts.mjs';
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
const padAddr = (addr) => '0x' + '0'.repeat(24) + addr.toLowerCase().slice(2);
const AUTH_USED_TOPIC = '0x' + keccak256('AuthorizationUsed(address,bytes32)');
const TRANSFER_TOPIC = '0x' + keccak256('Transfer(address,address,uint256)');
const makeNonce = () => '0x' + crypto.randomBytes(32).toString('hex');
const nowSec = () => Math.floor(Date.now() / 1000);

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
        validAfter: String(t - 5), validBefore: String(t + 120), nonce: opts.nonce || makeNonce(),
      },
    },
  };
}
async function waitFor(fn, { timeoutMs = 15000, stepMs = 25 } = {}) {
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
  child.out = '';
  child.err = '';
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

async function createWorld({ rpc = true, treasuryBalance = 10000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-r03-'));
  const backend = { treasuryBalance, treasuryDown: false };
  const children = [];
  const servers = [];
  const gateways = [];
  const mockServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/trust/card') return send({ address: u.searchParams.get('address'), role: u.searchParams.get('role') || 'any', grade: 'B', score: 0.42 });
    if (p === '/providers/ranked') return send({ total: 1, providers: [{ address: A, grade: 'A' }] });
    if (p.startsWith('/cabinet/')) {
      if (backend.treasuryDown) return send({ error: 'treasury_unavailable' }, 503);
      return send({ address: p.slice('/cabinet/'.length), balance: backend.treasuryBalance });
    }
    send({ error: 'not_found', path: p }, 404);
  });
  const mockPort = await listen(mockServer);
  const mockUrl = `http://127.0.0.1:${mockPort}`;
  servers.push(mockServer);

  const fac = { verify: 0, settle: 0, settled: new Map(), nextSettleStatus: 0, dropNextSettle: false, delayMs: 0 };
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
      if (fac.delayMs) await sleep(fac.delayMs);
      if (!auth) return send({ success: false, errorReason: 'bad', transaction: '', network: 'eip155:8453' }, 400);
      const nonce = String(auth.nonce).toLowerCase();
      if (!fac.settled.has(nonce)) {
        // USDC реально списаны (авторизация использована) до формирования ответа.
        fac.settled.set(nonce, { transaction: '0x' + sha256('tx|' + nonce), payer: auth.from, to: auth.to, amount: String(auth.value) });
      }
      const s = fac.settled.get(nonce);
      if (fac.dropNextSettle) { fac.dropNextSettle = false; try { req.socket.destroy(); } catch {} return; }
      if (fac.nextSettleStatus) {
        const code = fac.nextSettleStatus; fac.nextSettleStatus = 0;
        return send({ success: false, errorReason: 'temporary', transaction: '', network: 'eip155:8453' }, code);
      }
      return send({ success: true, payer: s.payer, transaction: s.transaction, network: 'eip155:8453' });
    }
    send({}, 404);
  });
  const facPort = await listen(facServer);
  const facUrl = `http://127.0.0.1:${facPort}`;
  servers.push(facServer);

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
        return sendRpc(res, '0x' + (fac.settled.has(nonce) ? '1' : '0').padStart(64, '0'));
      }
      if (method === 'eth_getBlockByNumber') {
        const tag = String(params[0]);
        // latest/safe/finalized выше блока расчёта (0x64): уровень finalized включает платёж.
        const top = tag === 'latest' || tag === 'safe' || tag === 'finalized';
        return sendRpc(res, { number: top ? '0x65' : blockNumber, hash: blockHash, timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) });
      }
      if (method === 'eth_getLogs') {
        const f = (params[0] && params[0].topics) || [];
        const nonce = String(f[2] || '').toLowerCase();
        const s = fac.settled.get(nonce);
        if (!s) return sendRpc(res, []);
        return sendRpc(res, [{ address: params[0].address, topics: [AUTH_USED_TOPIC, padAddr(s.payer), nonce], transactionHash: s.transaction, blockNumber, blockHash }]);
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
            { address: USDC, topics: [AUTH_USED_TOPIC, padAddr(s.payer), nonce], data: '0x' },
            { address: USDC, topics: [TRANSFER_TOPIC, padAddr(s.payer), padAddr(s.to)], data: value },
          ],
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

  async function startGateway(opts = {}) {
    const gw = createGateway({
      dataDir: dir, publicUrl: 'https://agentcoin.work', localBase: mockUrl, env: { ...baseEnv, ...(opts.env || {}) },
      log: () => {}, paymentDir: opts.paymentDir || null,
      payoutAgt: payout.payoutAgt, findAgtPayout: payout.findAgtPayout, confirmAgtPayout: payout.confirmAgtPayout,
      recoveryIntervalMs: opts.recoveryIntervalMs || 100000,
      startRecoveryWorker: opts.startRecoveryWorker === true,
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
  async function spawnGateway(opts = {}) {
    const s = netServer();
    const port = await s.port;
    await s.close();
    const child = spawnChild('gateway', {
      root: dir, port, facUrl, payTo: PAYTO, sale: SALE, localBase: mockUrl,
      paymentDir: opts.paymentDir || null, recoveryIntervalMs: opts.recoveryIntervalMs || 100,
      startRecoveryWorker: opts.startRecoveryWorker !== false,
      env: { ...baseEnv, ...(opts.env || {}) },
    });
    children.push(child);
    await waitFor(() => child.out.includes('READY') || (child.exitCode !== null ? (() => { throw new Error('child gateway exited: ' + child.err); })() : null), { timeoutMs: 15000 });
    return { port, child, stdout: () => child.out, stderr: () => child.err };
  }
  async function close() {
    for (const c of children) await stopChild(c);
    for (const g of gateways) { try { g.gw.stopRecoveryWorker(); } catch {} await closeServer(g.server); }
    for (const s of servers) await closeServer(s);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  return { dir, backend, fac, payout, rpcUrl, env: baseEnv, mockUrl, startGateway, spawnGateway, close, children };
}

function netServer() {
  const srv = http.createServer();
  const port = new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)); });
  return { port, close: () => new Promise((resolve) => srv.close(() => resolve())) };
}

// 1. USDC списаны, фасилитатор вернул HTTP 503 → RECONCILIATION_REQUIRED (не FAILED), без повторной оплаты.
async function testSettle503() {
  const w = await createWorld({ rpc: true });
  try {
    const g = await w.startGateway({ startRecoveryWorker: false });
    const req1 = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req1);
    w.fac.nextSettleStatus = 503;
    const first = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(first.status, 502, first.text);
    assert.equal(first.json.state, 'RECONCILIATION_REQUIRED');
    assert.equal(first.json.error, 'payment_reconciliation_required');
    assert.ok(/do not pay again/i.test(String(first.json.hint)), 'hint forbids paying again');
    assert.equal(w.fac.settle, 1);
    const rec = g.gw.payments.list().find(r => r.key === first.json.paymentKey);
    assert.equal(rec.state, 'RECONCILIATION_REQUIRED', 'HTTP 503 after settle is not FAILED');
    assert.ok(!rec.stateHistory.some(h => h.state === 'FAILED'));
    // Повтор с той же авторизацией: фактическое состояние в цепи → доставка без нового settle.
    const second = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.payment.transaction, w.fac.settled.get(payload.payload.authorization.nonce.toLowerCase()).transaction);
    assert.equal(w.fac.settle, 1, 'chain reconciliation does not call settle again');
    assert.equal(g.gw.payments.get(rec.key).state, 'DELIVERED');
    console.log('ok R03-1: USDC списаны, фасилитатор вернул HTTP 503 — RECONCILIATION_REQUIRED, доставка по факту в цепи');
  } finally { await w.close(); }
}

// 2. USDC списаны, соединение оборвалось → автоматическая сверка и доставка без второго settle.
async function testSettleConnectionDrop() {
  const w = await createWorld({ rpc: true });
  try {
    const g = await w.startGateway({ recoveryIntervalMs: 50, startRecoveryWorker: true });
    const req1 = await getRequirement(g.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req1);
    w.fac.dropNextSettle = true;
    const first = await pay(g.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(first.status, 502, first.text);
    assert.equal(first.json.state, 'RECONCILIATION_REQUIRED');
    const key = first.json.paymentKey;
    const rec = await waitFor(() => { const r = g.gw.payments.get(key); return r && r.state === 'DELIVERED' ? r : null; });
    assert.equal(rec.payment.transaction, w.fac.settled.get(payload.payload.authorization.nonce.toLowerCase()).transaction);
    assert.equal(rec.body.card.address, A);
    assert.equal(w.fac.settle, 1, 'no second settle after dropped connection');
    assert.ok(rec.stateHistory.some(h => h.state === 'RECONCILIATION_REQUIRED'));
    console.log('ok R03-2: USDC списаны, соединение оборвалось — автоматическая сверка без второго списания');
  } finally { await w.close(); }
}

// 3. Процесс завис на срок более TTL блокировки (45 с по умолчанию): чужая блокировка не удаляется, просроченная снимается.
async function testLockHang() {
  assert.equal(DEFAULT_LOCK_TTL_MS, 45000, 'default lock TTL is 45 seconds');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-r03-lock-'));
  try {
    const j = createPaymentJournal({ dir, lockTtlMs: 80, log: () => {} });
    const A1 = j.acquire('hang-key', { ttlMs: 60, renewMs: 0 });
    assert.ok(A1, 'lock acquired');
    assert.equal(j.acquire('hang-key'), null, 'second owner cannot take a live lock');
    await sleep(140); // процесс A завис дольше TTL
    const B1 = j.acquire('hang-key', { ttlMs: 5000 });
    assert.ok(B1, 'stale lock reaped after TTL');
    assert.notEqual(A1.owner, B1.owner);
    assert.equal(A1.release(), false, 'old owner cannot delete another owner lock');
    assert.equal(fs.existsSync(B1.file), true, 'new owner lock file stays');
    assert.equal(j.acquire('hang-key'), null, 'new owner still holds the lock');
    assert.equal(B1.release(), true);
    // Продление срока: живой процесс удерживает блокировку дольше TTL.
    const C1 = j.acquire('renew-key', { ttlMs: 90, renewMs: 25 });
    assert.ok(C1);
    await sleep(260);
    assert.equal(j.acquire('renew-key'), null, 'renewed lock is still held');
    assert.equal(C1.renew(), true);
    assert.equal(C1.release(), true);
    // Просроченная блокировка (владелец упал) снимается по содержимому, даже если файл свежий.
    const lockName = crypto.createHash('sha256').update('manual-key').digest('hex').slice(0, 40) + '.lock';
    fs.writeFileSync(path.join(dir, 'locks', lockName), JSON.stringify({ owner: 'dead:host:1', key: 'manual-key', expiresAt: Date.now() - 1000 }));
    const D1 = j.acquire('manual-key', { ttlMs: 5000 });
    assert.ok(D1, 'expired lock of dead process reaped');
    assert.equal(D1.release(), true);
    console.log('ok R03-3: блокировки — уникальный владелец, продление, запрет чужого удаления, зависание > TTL');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// 4. Три независимых процесса обрабатывают один платёж.
// Фактический статус координатора дочернего процесса (без предположения, кто победит).
async function childStatus(child) {
  const before = child.out.length;
  try { child.stdin.write('status\n'); } catch {}
  return await waitFor(() => {
    const text = child.out.slice(before);
    const idx = text.indexOf('STATUS ');
    if (idx < 0) return null;
    const nl = text.indexOf('\n', idx);
    if (nl < 0) return null;
    try { return JSON.parse(text.slice(idx + 7, nl)); } catch { return null; }
  }, { timeoutMs: 8000, stepMs: 10 });
}

async function testThreeProcesses() {
  // R03-4 (P0.4): победитель блокировки координатора определяется фактически,
  // затем проверяется, что только он способен принять платёж. Сценарий повторяется.
  const ROUNDS = 5;
  for (let round = 1; round <= ROUNDS; round++) {
    const w = await createWorld({ rpc: true });
    try {
      w.fac.delayMs = 200;
      const gs = await Promise.all([
        w.spawnGateway({ startRecoveryWorker: false }),
        w.spawnGateway({ startRecoveryWorker: false }),
        w.spawnGateway({ startRecoveryWorker: false }),
      ]);
      const statuses = await Promise.all(gs.map(g => childStatus(g.child)));
      const winners = gs.filter((g, i) => statuses[i] && statuses[i].active === true);
      assert.equal(winners.length, 1, `round ${round}: exactly one coordinator wins the lock: ${JSON.stringify(statuses)}`);
      const winner = winners[0];
      const winnerIdx = gs.indexOf(winner);
      for (let i = 0; i < gs.length; i++) {
        if (i !== winnerIdx) assert.equal(statuses[i].active, false, `round ${round}: loser ${i} is not a coordinator`);
      }
      // Платёж отправляется всем трём процессам: принять его может только победитель.
      const req1 = await getRequirement(winner.port, 'GET', TRUST_PATH);
      const payload = buildPayload(req1);
      const rs = await Promise.all(gs.map(g => pay(g.port, 'GET', TRUST_PATH, undefined, payload)));
      for (let i = 0; i < gs.length; i++) {
        if (i === winnerIdx) {
          assert.equal(rs[i].status, 200, `round ${round}: winner must accept the payment: ${rs[i].text.slice(0, 160)}`);
        } else {
          assert.equal(rs[i].status, 503, `round ${round}: non-coordinator must refuse: ${rs[i].status} ${rs[i].text.slice(0, 120)}`);
          assert.equal(rs[i].json.error, 'payment_coordinator_elsewhere', `round ${round}: ${rs[i].json.error}`);
        }
      }
      assert.equal(w.fac.settle, 1, `round ${round}: three independent processes settle once`);
      const j = createPaymentJournal({ dir: path.join(w.dir, 'gateway'), log: () => {} });
      const recs = j.list().filter(r => r.key);
      assert.equal(recs.length, 1, `round ${round}: one durable payment record across processes`);
      assert.equal(recs[0].state, 'DELIVERED');
      assert.equal(j.degraded(), false);
      const expectedTx = w.fac.settled.get(payload.payload.authorization.nonce.toLowerCase()).transaction;
      assert.equal(rs[winnerIdx].json.payment.transaction, expectedTx);
    } finally { await w.close(); }
  }
  console.log(`ok R03-4: три независимых процесса ×${ROUNDS} — фактический победитель блокировки принимает единственный платёж`);
}

// 5. Нода завершилась после отправки AGT, но до сохранения результата: та же транзакция, без второй выплаты.
async function testCrashAfterAgtSend() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-r03-payout-'));
  try {
    const chain = { blocks: [], mempool: [], signCalls: [], addCalls: [] };
    const makeService = () => createPayoutService({
      index: createPayoutIndex({ dir }),
      saleAddress: SALE, maxAgt: 5000,
      validateAddress: (a) => /^AGT[0-9a-fA-F]{40}$/.test(String(a)),
      getBalance: async () => 10000,
      getMempool: async () => chain.mempool,
      addTx: async (tx) => { chain.addCalls.push({ txid: tx.txid, tx: JSON.parse(JSON.stringify(tx)) }); chain.mempool.push(tx); return { ok: true }; },
      signTx: (o) => {
        chain.signCalls.push(o);
        const tx = { from: o.from, to: o.to, amount: o.amount, nonce: o.nonce, ts: o.ts, memo: o.memo };
        tx.txid = sha256(JSON.stringify({ from: tx.from, to: tx.to, amount: tx.amount, nonce: tx.nonce, memo: tx.memo }));
        tx.signature = 'sig-' + tx.txid;
        return tx;
      },
      findInChain: async (txid) => {
        for (let i = chain.blocks.length - 1; i >= 0; i--) {
          const b = chain.blocks[i];
          if ((b.txs || []).some(t => t.txid === txid)) return { confirmed: true, height: i, blockHash: b.hash, confirmations: chain.blocks.length - i };
        }
        return null;
      },
      findLegacyByMemo: async () => null,
    });
    const TO = 'AGT' + 'e'.repeat(40);
    const PID = 'payout-1';
    const MEMO = 'x402:agt-sale:' + PID;
    const s1 = makeService();
    const sent = await s1.payoutAgt({ to: TO, amount: 500, memo: MEMO, payoutId: PID, paymentId: PID });
    assert.equal(sent.status, 'sent');
    assert.equal(chain.signCalls.length, 1);
    assert.equal(chain.addCalls.length, 1);
    const firstTx = chain.addCalls[0].tx;
    // Аварийное завершение: результат не сохранён, мемпул после перезапуска пуст.
    chain.mempool.length = 0;
    const s2 = makeService();
    const again = await s2.payoutAgt({ to: TO, amount: 500, memo: MEMO, payoutId: PID, paymentId: PID });
    assert.equal(again.txid, sent.txid, 'same txid after restart');
    assert.equal(again.status, 'sent');
    assert.equal(chain.signCalls.length, 1, 'no new signature / new transaction');
    assert.equal(chain.addCalls.length, 2, 'signed transaction re-sent');
    assert.deepEqual(chain.addCalls[1].tx, firstTx, 'the exact same signed transaction is re-sent');
    // Подтверждение и проверка получателя/суммы.
    chain.blocks.push({ hash: sha256('block-1'), txs: chain.mempool.splice(0) });
    const c = await s2.confirmAgtPayout(sent.txid);
    assert.equal(c.confirmed, true);
    const found = await s2.findAgtPayout({ payoutId: PID, memo: MEMO });
    assert.equal(found.to, TO);
    assert.equal(found.amount, 500);
    await assert.rejects(() => s2.payoutAgt({ to: 'AGT' + 'f'.repeat(40), amount: 500, memo: MEMO, payoutId: PID }), /payout_conflict/);
    console.log('ok R03-5: после отправки AGT до сохранения результата — та же подписанная транзакция, без дубля');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// 6. Журнал ротируется во время параллельных операций (три процесса).
async function testJournalRotation() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-r03-rotate-'));
  try {
    const goFile = path.join(dir, 'go');
    const kids = [0, 1, 2].map(i => spawnChild('journal', { dir, goFile, prefix: 'w' + i, count: 100, maxBytes: 6000 }));
    fs.writeFileSync(goFile, 'go');
    for (const k of kids) {
      const res = await Promise.race([k.exited, sleep(60000).then(() => ({ code: 'timeout' }))]);
      assert.equal(res.code, 0, 'journal worker exit: ' + k.err.slice(0, 300));
    }
    const j = createPaymentJournal({ dir, log: () => {} });
    assert.equal(j.degraded(), false, 'no corruption after concurrent rotation');
    assert.equal(j.corruptLines(), 0);
    const all = j.list();
    assert.equal(all.length, 300, 'all records from three processes survive rotations');
    for (let i = 0; i < 3; i++) {
      const mine = all.filter(r => r.key.startsWith('w' + i + '-'));
      assert.equal(mine.length, 100);
      assert.ok(mine.every(r => r.state === 'DELIVERED' && Array.isArray(r.stateHistory) && r.stateHistory.length >= 1));
    }
    const archives = fs.readdirSync(dir).filter(n => /^payment-journal-v\d+-.*\.jsonl$/.test(n));
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'payment-journal.meta.json'), 'utf8'));
    assert.ok(archives.length >= 2, 'journal rotated under load: ' + archives.length);
    assert.equal(Number(meta.version), archives.length, 'journal version tracks every rotation');
    assert.equal(j.journalVersion(), archives.length);
    console.log('ok R03-6: ротация журнала во время параллельных операций — ни одна запись не потеряна');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// 7. Журнал или файл резервов повреждён: платные операции остановлены до восстановления.
async function testCorruptJournalAndReservations() {
  const w = await createWorld({ rpc: true, treasuryBalance: 10000 });
  try {
    const g1 = await w.startGateway({ startRecoveryWorker: false });
    const r1 = await getRequirement(g1.port, 'GET', TRUST_PATH);
    const p1 = buildPayload(r1);
    const paid1 = await pay(g1.port, 'GET', TRUST_PATH, undefined, p1);
    assert.equal(paid1.status, 200, paid1.text);
    assert.equal(w.fac.settle, 1);

    const journalFile = path.join(w.dir, 'gateway', 'payment-journal.jsonl');
    fs.appendFileSync(journalFile, '{"broken json without end\n');
    const g2 = await w.startGateway({ startRecoveryWorker: false });
    assert.equal(g2.gw.payments.degraded(), true);
    const r2 = await getRequirement(g2.port, 'GET', TRUST_PATH);
    const p2 = buildPayload(r2);
    const verifyBefore = w.fac.verify;
    const blocked = await pay(g2.port, 'GET', TRUST_PATH, undefined, p2);
    assert.equal(blocked.status, 503, blocked.text);
    assert.equal(blocked.json.error, 'payment_journal_unavailable');
    assert.equal(w.fac.verify, verifyBefore, 'corrupt journal stops payment before facilitator');
    assert.equal(w.fac.settle, 1, 'corrupt journal stops payment before settle');
    // Восстановление: карантин повреждённых строк, валидные записи сохранены.
    const rep = g2.gw.repairJournal();
    assert.equal(rep.quarantined, 1);
    assert.equal(g2.gw.payments.degraded(), false);
    assert.equal(g2.gw.payments.list().length, 1);
    const recovered = await pay(g2.port, 'GET', TRUST_PATH, undefined, p2);
    assert.equal(recovered.status, 200, recovered.text);
    assert.equal(w.fac.settle, 2);

    // Повреждённый файл резервов казны не считается пустым: продажа AGT остановлена до settle.
    const resvFile = path.join(w.dir, 'gateway', 'sale-reservations.json');
    fs.writeFileSync(resvFile, '{"broken"');
    const buyBody = { address: BUYER, usdc: 1 };
    const qb = await getRequirement(g2.port, 'POST', BUY_PATH, buyBody);
    const pb = buildPayload(qb);
    const blockedBuy = await pay(g2.port, 'POST', BUY_PATH, buyBody, pb);
    assert.equal(blockedBuy.status, 503, blockedBuy.text);
    assert.equal(blockedBuy.json.error, 'sale_reservations_unavailable');
    assert.equal(w.fac.settle, 2, 'corrupt reservations stop sale before USDC settle');
    assert.equal(fs.readFileSync(resvFile, 'utf8'), '{"broken"', 'corrupt reservations file is preserved, not treated as empty');
    console.log('ok R03-7: повреждённый журнал и файл резервов — остановка платных операций до восстановления');
  } finally { await w.close(); }
}

// 8. Выплата AGT находится глубже 5000 блоков — находится по постоянному индексу.
async function testPayoutDeeperThan5000Blocks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-r03-deep-'));
  try {
    const chain = { blocks: [], mempool: [], signCalls: [], addCalls: [] };
    const service = () => createPayoutService({
      index: createPayoutIndex({ dir }), saleAddress: SALE, maxAgt: 5000,
      validateAddress: (a) => /^AGT[0-9a-fA-F]{40}$/.test(String(a)),
      getBalance: async () => 10000,
      getMempool: async () => chain.mempool,
      addTx: async (tx) => { chain.addCalls.push(tx.txid); chain.mempool.push(tx); return { ok: true }; },
      signTx: (o) => {
        chain.signCalls.push(o);
        const tx = { from: o.from, to: o.to, amount: o.amount, nonce: o.nonce, ts: o.ts, memo: o.memo };
        tx.txid = sha256('payout-tx:' + o.nonce);
        tx.signature = 'sig-' + tx.txid;
        return tx;
      },
      findInChain: async (txid) => {
        for (let i = chain.blocks.length - 1; i >= 0; i--) if ((chain.blocks[i].txs || []).some(t => t.txid === txid)) {
          return { confirmed: true, height: i, blockHash: chain.blocks[i].hash, confirmations: chain.blocks.length - i };
        }
        return null;
      },
      findLegacyByMemo: async () => null,
    });
    const PID = 'payout-deep';
    const MEMO = 'x402:agt-sale:' + PID;
    const TO = 'AGT' + 'e'.repeat(40);
    const s = service();
    const sent = await s.payoutAgt({ to: TO, amount: 500, memo: MEMO, payoutId: PID });
    chain.blocks.push({ hash: sha256('deep-block-0'), txs: chain.mempool.splice(0) });
    for (let i = 1; i < 6000; i++) chain.blocks.push({ hash: sha256('empty-block-' + i), txs: [] });
    const found = await s.findAgtPayout({ payoutId: PID, memo: MEMO });
    assert.equal(found.txid, sent.txid, 'payout is found deeper than 5000 blocks');
    const conf = await s.confirmAgtPayout(sent.txid);
    assert.equal(conf.confirmed, true);
    assert.equal(conf.confirmations, 6000);
    assert.equal(conf.height, 0);
    // Повтор не создаёт новую выплату.
    const again = await service().payoutAgt({ to: TO, amount: 500, memo: MEMO, payoutId: PID });
    assert.equal(again.txid, sent.txid);
    assert.equal(again.confirmed, true);
    assert.equal(chain.signCalls.length, 1);
    assert.equal(chain.addCalls.length, 1);
    console.log('ok R03-8: выплата AGT глубже 5000 блоков найдена по постоянному индексу, без дубля');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// 9. Транзакция исчезает из мемпула — отправляется та же самая транзакция.
async function testPayoutMempoolDrop() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-r03-drop-'));
  try {
    const chain = { blocks: [], mempool: [], signCalls: [], addCalls: [] };
    const service = () => createPayoutService({
      index: createPayoutIndex({ dir }), saleAddress: SALE, maxAgt: 5000,
      validateAddress: (a) => /^AGT[0-9a-fA-F]{40}$/.test(String(a)),
      getBalance: async () => 10000,
      getMempool: async () => chain.mempool,
      addTx: async (tx) => { chain.addCalls.push({ txid: tx.txid, tx: JSON.parse(JSON.stringify(tx)) }); chain.mempool.push(tx); return { ok: true }; },
      signTx: (o) => {
        chain.signCalls.push(o);
        const tx = { from: o.from, to: o.to, amount: o.amount, nonce: o.nonce, ts: o.ts, memo: o.memo };
        tx.txid = sha256('drop-tx:' + o.nonce);
        tx.signature = 'sig-' + tx.txid;
        return tx;
      },
      findInChain: async (txid) => {
        for (let i = chain.blocks.length - 1; i >= 0; i--) if ((chain.blocks[i].txs || []).some(t => t.txid === txid)) {
          return { confirmed: true, height: i, blockHash: chain.blocks[i].hash, confirmations: chain.blocks.length - i };
        }
        return null;
      },
      findLegacyByMemo: async () => null,
    });
    const PID = 'payout-drop';
    const MEMO = 'x402:agt-sale:' + PID;
    const s = service();
    const sent = await s.payoutAgt({ to: BUYER, amount: 500, memo: MEMO, payoutId: PID });
    assert.equal(chain.mempool.length, 1);
    // Транзакция выпала из мемпула и не попала в блок.
    chain.mempool.length = 0;
    const confAfterDrop = await s.confirmAgtPayout(sent.txid);
    assert.equal(confAfterDrop.confirmed, false);
    const again = await s.payoutAgt({ to: BUYER, amount: 500, memo: MEMO, payoutId: PID });
    assert.equal(again.txid, sent.txid, 'same txid after mempool drop');
    assert.equal(again.status, 'sent');
    assert.equal(chain.signCalls.length, 1, 'no new transaction is signed');
    assert.equal(chain.addCalls.length, 2, 'the same transaction is re-broadcast');
    assert.deepEqual(chain.addCalls[1].tx, chain.addCalls[0].tx);
    assert.equal(chain.mempool.length, 1);
    chain.blocks.push({ hash: sha256('drop-block-1'), txs: chain.mempool.splice(0) });
    const c = await s.confirmAgtPayout(sent.txid);
    assert.equal(c.confirmed, true);
    const idx = createPayoutIndex({ dir });
    assert.equal(idx.byPayoutId(PID).state, PAYOUT_STATES.CONFIRMED);
    console.log('ok R03-9: транзакция выпала из мемпула — переотправлена та же подписанная транзакция');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// 10. Реорганизация цепи: подтверждение снимается, та же транзакция подтверждается в новом блоке.
async function testPayoutReorg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-r03-reorg-'));
  try {
    const chain = { blocks: [], mempool: [], signCalls: [], addCalls: [] };
    const service = () => createPayoutService({
      index: createPayoutIndex({ dir }), saleAddress: SALE, maxAgt: 5000,
      validateAddress: (a) => /^AGT[0-9a-fA-F]{40}$/.test(String(a)),
      getBalance: async () => 10000,
      getMempool: async () => chain.mempool,
      addTx: async (tx) => { chain.addCalls.push({ txid: tx.txid, tx: JSON.parse(JSON.stringify(tx)) }); chain.mempool.push(tx); return { ok: true }; },
      signTx: (o) => {
        chain.signCalls.push(o);
        const tx = { from: o.from, to: o.to, amount: o.amount, nonce: o.nonce, ts: o.ts, memo: o.memo };
        tx.txid = sha256('reorg-tx:' + o.nonce);
        tx.signature = 'sig-' + tx.txid;
        return tx;
      },
      findInChain: async (txid) => {
        for (let i = chain.blocks.length - 1; i >= 0; i--) if ((chain.blocks[i].txs || []).some(t => t.txid === txid)) {
          return { confirmed: true, height: i, blockHash: chain.blocks[i].hash, confirmations: chain.blocks.length - i };
        }
        return null;
      },
      findLegacyByMemo: async () => null,
    });
    const PID = 'payout-reorg';
    const MEMO = 'x402:agt-sale:' + PID;
    const s = service();
    const sent = await s.payoutAgt({ to: BUYER, amount: 500, memo: MEMO, payoutId: PID });
    const mined = chain.mempool.splice(0);
    chain.blocks.push({ hash: sha256('block-A'), txs: mined });
    const c1 = await s.confirmAgtPayout(sent.txid);
    assert.equal(c1.confirmed, true);
    assert.equal(c1.blockHash, sha256('block-A'));
    // Реорганизация: блок A заменён блоком B без нашей транзакции.
    chain.blocks = [{ hash: sha256('block-B'), txs: [] }];
    chain.mempool.length = 0;
    const c2 = await s.confirmAgtPayout(sent.txid);
    assert.equal(c2.confirmed, false);
    assert.equal(c2.reorg, true, 'reorg detected');
    const idx = createPayoutIndex({ dir });
    assert.notEqual(idx.byPayoutId(PID).state, PAYOUT_STATES.CONFIRMED, 'confirmation is dropped after reorg');
    // Повтор: та же транзакция переотправлена и подтверждена в новом блоке.
    const again = await s.payoutAgt({ to: BUYER, amount: 500, memo: MEMO, payoutId: PID });
    assert.equal(again.txid, sent.txid);
    assert.equal(chain.signCalls.length, 1, 'no new transaction after reorg');
    assert.equal(chain.addCalls.length, 2);
    assert.deepEqual(chain.addCalls[1].tx, chain.addCalls[0].tx);
    chain.blocks.push({ hash: sha256('block-C'), txs: chain.mempool.splice(0) });
    const c3 = await s.confirmAgtPayout(sent.txid);
    assert.equal(c3.confirmed, true);
    assert.equal(c3.blockHash, sha256('block-C'));
    assert.equal(c3.height, 1);
    const fin = idx.byPayoutId(PID);
    assert.equal(fin.state, PAYOUT_STATES.CONFIRMED);
    assert.ok(Number(fin.reorgCount) >= 1, 'reorg is recorded');
    console.log('ok R03-10: реорганизация цепи — подтверждение снято и та же транзакция подтверждена в новом блоке');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// 11. Ключ квитанций меняется при работе трёх нод; реестр не перезаписывается устаревшим экземпляром.
async function testReceiptKeysThreeNodes() {
  const w = await createWorld({ rpc: true });
  try {
    const g0 = await w.startGateway({ startRecoveryWorker: false });
    const req1 = await getRequirement(g0.port, 'GET', TRUST_PATH);
    const p1 = buildPayload(req1);
    const paid1 = await pay(g0.port, 'GET', TRUST_PATH, undefined, p1);
    assert.equal(paid1.status, 200, paid1.text);
    const receiptOld = paid1.json.receipt;
    const keyBefore = g0.gw.receiptActiveKeyId();
    assert.equal(receiptOld.payload.keyId, keyBefore);
    // Устаревший экземпляр другой ноды (держит в памяти версию 1).
    const stale = await w.startGateway({ startRecoveryWorker: false });
    assert.equal(stale.gw.receiptActiveKeyId(), keyBefore);

    const goFile = path.join(w.dir, 'go-keys');
    const kids = [0, 1, 2].map(() => spawnChild('rotate', { root: w.dir, goFile, count: 1 }));
    fs.writeFileSync(goFile, 'go');
    const results = [];
    for (const k of kids) {
      const res = await Promise.race([k.exited, sleep(30000).then(() => ({ code: 'timeout' }))]);
      assert.equal(res.code, 0, 'rotate worker exit: ' + k.err.slice(0, 300));
      results.push(JSON.parse(k.out.trim().split('\n').pop()));
    }
    const rotatedIds = results.map(r => r.ids[0]);
    assert.equal(new Set(rotatedIds).size, 3, 'three nodes rotated three distinct keys');
    const registry = JSON.parse(fs.readFileSync(path.join(w.dir, 'gateway', 'receipt-keys.json'), 'utf8'));
    assert.equal(registry.keys.length, 4, 'initial key + three rotated keys (no overwrite)');
    assert.equal(registry.version, 4, 'registry version is monotonic');
    assert.equal(registry.keys.filter(k => k.keyId === registry.activeKeyId).length, 1);
    assert.equal(registry.keys.filter(k => !k.retiredAt).length, 1, 'only active key is not retired');
    for (const id of rotatedIds) assert.ok(registry.keys.some(k => k.keyId === id), 'key of every node is present: ' + id);

    // Старый экземпляр не перезаписывает реестр: его ротация начинается со свежего чтения.
    const staleRotate = stale.gw.rotateReceiptKey();
    assert.equal(staleRotate.version, 5);
    const registry2 = JSON.parse(fs.readFileSync(path.join(w.dir, 'gateway', 'receipt-keys.json'), 'utf8'));
    assert.equal(registry2.keys.length, 5, 'stale instance keeps keys of other nodes');
    for (const id of rotatedIds) assert.ok(registry2.keys.some(k => k.keyId === id));
    assert.equal(registry2.activeKeyId, staleRotate.keyId);

    // Старые квитанции проверяются после ротации; новые подписаны новым активным ключом.
    assert.equal(g0.gw.verifyReceipt(receiptOld, { result: { card: paid1.json.card } }), true, 'old receipt trusted after rotation');
    const req2 = await getRequirement(g0.port, 'GET', TRUST_PATH);
    const paid2 = await pay(g0.port, 'GET', TRUST_PATH, undefined, buildPayload(req2));
    assert.equal(paid2.status, 200, paid2.text);
    assert.equal(paid2.json.receipt.payload.keyId, staleRotate.keyId, 'gateway picks up rotated active key');
    assert.equal(g0.gw.verifyReceipt(paid2.json.receipt, { result: { card: paid2.json.card } }), true);
    const keysResp = await httpJson(g0.port, 'GET', '/gateway/keys');
    assert.equal(keysResp.json.activeKeyId, staleRotate.keyId);
    assert.equal(keysResp.json.receiptKeys.length, 5);
    for (const id of [keyBefore, ...rotatedIds]) assert.ok(keysResp.json.receiptKeys.some(k => k.keyId === id));
    console.log('ok R03-11: ключ квитанций меняется тремя нодами согласованно; старые квитанции валидны, реестр не перезаписан');
  } finally { await w.close(); }
}

// 12. Восстановление выполняется без повторного обращения клиента (после падения ноды).
async function testAutoRecoveryWithoutClient() {
  const w = await createWorld({ rpc: true });
  try {
    const gA = await w.spawnGateway({ startRecoveryWorker: false });
    const req1 = await getRequirement(gA.port, 'GET', TRUST_PATH);
    const payload = buildPayload(req1);
    w.fac.nextSettleStatus = 503;
    const first = await pay(gA.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(first.status, 502, first.text);
    assert.equal(first.json.state, 'RECONCILIATION_REQUIRED');
    const key = first.json.paymentKey;
    assert.equal(w.fac.settle, 1);
    // Аварийное завершение ноды A.
    await stopChild(gA.child);
    // Запуск ноды B на том же DATA_DIR. Клиент больше НЕ обращается.
    const gB = await w.spawnGateway({ startRecoveryWorker: true, recoveryIntervalMs: 50 });
    const j = createPaymentJournal({ dir: path.join(w.dir, 'gateway'), log: () => {} });
    let rec = null;
    try {
      rec = await waitFor(() => { j.refresh(); const r = j.get(key); return r && r.state === 'DELIVERED' ? r : null; }, { timeoutMs: 20000 });
    } catch (e) {
      j.refresh();
      const locks = (() => { try { return fs.readdirSync(path.join(w.dir, 'gateway', 'locks')); } catch { return []; } })();
      throw new Error('auto recovery timeout; state=' + JSON.stringify(j.get(key) && { state: j.get(key).state, lastError: j.get(key).lastError, hasPayload: Boolean(j.get(key).paymentPayload), hasReq: Boolean(j.get(key).requirement), history: j.get(key).stateHistory }) + ' locks=' + JSON.stringify(locks) + ' rpcUrl=' + w.rpcUrl + ' childB stderr: ' + gB.stderr());
    }
    const expectedTx = w.fac.settled.get(payload.payload.authorization.nonce.toLowerCase()).transaction;
    assert.equal(rec.payment.transaction, expectedTx);
    assert.equal(rec.body.ok, true);
    assert.equal(rec.body.card.address, A);
    assert.ok(rec.body.receipt && rec.body.receipt.payload);
    const history = rec.stateHistory.map(s => s.state);
    assert.ok(history.includes('RECONCILIATION_REQUIRED') && history.includes('SETTLED') && history.includes('DELIVERED'), history.join('>'));
    assert.equal(w.fac.settle, 1, 'automatic recovery uses chain proof, no second settle');
    // Квитанция подписана ключом из общего реестра ноды B.
    const keysResp = await httpJson(gB.port, 'GET', '/gateway/keys');
    assert.equal(verifyReceipt(rec.body.receipt, { keys: keysResp.json.receiptKeys, result: { card: rec.body.card } }), true);
    // Повторный запрос клиента после восстановления — идемпотентный повтор без оплаты.
    const replay = await pay(gB.port, 'GET', TRUST_PATH, undefined, payload);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.headers['x-idempotent-replay'], '1');
    assert.equal(replay.json.payment.transaction, expectedTx);
    assert.equal(w.fac.settle, 1);
    console.log('ok R03-12: восстановление после падения ноды выполнено автоматически, без повторного обращения клиента');
  } finally { await w.close(); }
}

try {
  await testSettle503();
  await testSettleConnectionDrop();
  await testLockHang();
  await testThreeProcesses();
  await testCrashAfterAgtSend();
  await testJournalRotation();
  await testCorruptJournalAndReservations();
  await testPayoutDeeperThan5000Blocks();
  await testPayoutMempoolDrop();
  await testPayoutReorg();
  await testReceiptKeysThreeNodes();
  await testAutoRecoveryWithoutClient();
  console.log('ALL OK: gateway-review03 (12/12)');
} catch (e) {
  console.error(e && e.stack || e);
  process.exitCode = 1;
}
