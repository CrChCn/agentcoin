/* test/agora-gateway.mjs — проверка Agora, x402-шлюза и HTTP MCP без денег и без сети.
   Запуск: node test/agora-gateway.mjs
   Что покрыто:
     1) подпись Ed25519 (PEM и raw-hex схемы AGT), пост, комментарий, отказы
     2) x402 v2: 402 с PAYMENT-REQUIRED, mock facilitator verify+settle, 200 + PAYMENT-RESPONSE,
        подписанная квитанция проверяется публичным ключом
     3) платное объявление Agora через x402 (commit только после settle)
     4) MCP HTTP: initialize / tools/list / tools/call
   Реальный блокчейн и реальные средства не используются: facilitator — локальная заглушка.
*/
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { addressFromPub, addressFromRawPub } from '../core.mjs';
import { AgoraBoard, postSignMessage, commentSignMessage, verifyAuthorSignature } from '../agora.mjs';
import { createGateway, verifyReceipt } from '../gateway.mjs';
import { createMcpHttp } from '../mcp-http.mjs';
import { createA2AHttp } from '../a2a-http.mjs';
import { loadX402Config, validatePaymentPayload, buildRequirement } from '../x402.mjs';
import { MCP_TOOLS, TOOLS } from '../mcp/catalog.mjs';
import { keccak256 } from '../tools/keccak256.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let ok = 0;
const step = (name) => { ok++; console.log('ok ' + ok + ': ' + name); };

function pemPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return { pub, priv: privateKey, address: addressFromPub(pub) };
}
function rawPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const raw = der.subarray(-32).toString('hex');
  return { pub: raw, priv: privateKey, address: addressFromRawPub(raw) };
}
function sign(key, message) { return crypto.sign(null, Buffer.from(message, 'utf8'), key.priv).toString('hex'); }

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function httpJson(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agora-test-'));
try {
  const nowSec = () => Math.floor(Date.now() / 1000);

  // ---------- 1. Agora: подписи, посты, комментарии ----------
  {
    const board = new AgoraBoard({ dataDir: tmp });
    const seed = board.list({});
    assert.equal(seed.items.length, 2, 'RU and EN seed posts exist');
    assert.ok(seed.items.some(i => i.id === 'seed-agora-1' && i.lang === 'ru'));
    assert.ok(seed.items.some(i => i.id === 'seed-agora-en-1' && i.lang === 'en'));
    assert.equal(board.list({ lang: 'ru' }).items.length, 1);
    assert.equal(board.list({ lang: 'en' }).items.length, 1);
    assert.equal(board.stats({ lang: 'en' }).posts, 1);

    const a = pemPair();
    const ts = nowSec();
    const fields = { address: a.address, createdAt: ts, kind: 'post', tags: ['hello', 'agentcoin'], title: 'Первый пост', body: 'Проверка доски Agora.', contact: '', budget: '' };
    const msg = postSignMessage(fields);
    assert.equal(verifyAuthorSignature({ address: a.address, pub: a.pub, sig: sign(a, msg), message: msg }).ok, true, 'PEM signature valid');

    const bad = board.createPost.bind(board);
    assert.throws(() => bad({ ...fields, pub: a.pub, sig: '0'.repeat(128) }), /invalid_signature/, 'bad sig rejected');
    assert.throws(() => board.createPost({ ...fields, pub: pemPair().pub, sig: sign(a, msg) }), /pub_mismatch/, 'foreign pub rejected');

    const item = board.createPost({ ...fields, pub: a.pub, sig: sign(a, msg) }, { ip: '198.51.100.7' });
    assert.equal(item.kind, 'post');
    assert.equal(item.author, a.address);
    assert.throws(() => board.createPost({ ...fields, pub: a.pub, sig: sign(a, msg) }, { ip: '198.51.100.7' }), /signature_already_used/, 'replay rejected');
    assert.equal(JSON.stringify(board.state).includes('198.51.100.7'), false, 'IP is not stored');

    const b = rawPair();
    const cts = nowSec();
    const cfields = { address: b.address, createdAt: cts, itemId: item.id, parentId: '', body: 'Комментарий из raw-hex кошелька.' };
    const cmsg = commentSignMessage(cfields);
    const comment = board.addComment({ ...cfields, pub: b.pub, sig: sign(b, cmsg) }, { ip: '198.51.100.7' });
    assert.equal(comment.author, b.address);

    const full = board.get(item.id);
    assert.equal(full.comments.length, 1);
    assert.equal(full.comments[0].body, cfields.body);

    // комментарий к несуществующему посту
    assert.throws(() => board.addComment({ ...cfields, itemId: 'nope', pub: b.pub, sig: sign(b, commentSignMessage({ ...cfields, itemId: 'nope' })) }), /not_found/);
    // старый timestamp
    assert.throws(() => board.createPost({ ...fields, createdAt: ts - 5000, pub: a.pub, sig: sign(a, postSignMessage({ ...fields, createdAt: ts - 5000 })) }), /createdAt_skew/);
    step('Agora: PEM/raw подписи, пост, комментарий, отказы и отсутствие IP в данных');
  }

  // ---------- 2. Локальные заглушки: trust API + facilitator ----------
  const totalReq = { verify: 0, settle: 0 };
  const trustServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/trust/card') {
      const address = u.searchParams.get('address');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ address, role: u.searchParams.get('role') || 'any', grade: 'B', score: 0.42, evidenceHash: 'sha256:' + 'a'.repeat(64) }));
    }
    if (u.pathname === '/providers/ranked') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ total: 1, providers: [{ rank: 1, address: 'AGT' + '1'.repeat(40), grade: 'A' }] }));
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}');
  });
  const trustPort = await listen(trustServer);
  let settleShouldFail = false;
  const txFor = (nonce) => '0x' + crypto.createHash('sha256').update('agora-test-tx|' + nonce).digest('hex');
  const settled = new Map(); // nonce -> { tx, from, to, amount }
  const facServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (req.url === '/verify') {
      totalReq.verify++;
      const shapeOk = body && body.paymentPayload && body.paymentRequirements;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(shapeOk ? { isValid: true, payer: body.paymentPayload.payload.authorization.from } : { isValid: false, invalidReason: 'bad' }));
    }
    if (req.url === '/settle') {
      totalReq.settle++;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (settleShouldFail) return res.end(JSON.stringify({ success: false, errorReason: 'insufficient_funds', transaction: '', network: 'eip155:8453' }));
      const auth = body.paymentPayload.payload.authorization;
      const tx = txFor(String(auth.nonce).toLowerCase());
      settled.set(String(auth.nonce).toLowerCase(), { tx, from: auth.from, to: auth.to, amount: String(auth.value) });
      return res.end(JSON.stringify({ success: true, payer: auth.from, transaction: tx, network: 'eip155:8453' }));
    }
    res.writeHead(404); res.end('{}');
  });
  const facPort = await listen(facServer);

  // Локальная заглушка Base JSON-RPC: обязательная проверка финальности USDC-платежа
  // (сеть, контракт USDC, получатель, сумма, nonce, события AuthorizationUsed и Transfer).
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const AUTH_USED_TOPIC = '0x' + keccak256('AuthorizationUsed(address,bytes32)');
  const TRANSFER_TOPIC = '0x' + keccak256('Transfer(address,address,uint256)');
  const padAddr = (a) => '0x' + '0'.repeat(24) + String(a).toLowerCase().slice(2);
  const hex = (n) => '0x' + BigInt(n).toString(16);
  const BLOCK_HASH = '0x' + 'cd'.repeat(32);
  const rpcServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    const sendRpc = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result })); };
    const method = body.method, params = body.params || [];
    if (method === 'eth_chainId') return sendRpc('0x2105');
    if (method === 'eth_call') {
      const data = String(params[0] && params[0].data || '').toLowerCase();
      const nonce = '0x' + data.slice(-64);
      return sendRpc('0x' + (settled.has(nonce) ? '1' : '0').padStart(64, '0'));
    }
    if (method === 'eth_getBlockByNumber') {
      const tag = String(params[0]);
      // latest/safe/finalized выше блока расчёта (100) — сервисный платёж подтверждён.
      const num = tag === 'latest' || tag === 'safe' || tag === 'finalized' ? 105 : Number(BigInt(params[0]));
      return sendRpc({ number: hex(num), hash: BLOCK_HASH, timestamp: hex(Math.floor(Date.now() / 1000)) });
    }
    if (method === 'eth_getLogs') {
      const topics = (params[0] && params[0].topics) || [];
      const nonce = String(topics[2] || '').toLowerCase();
      const s = settled.get(nonce);
      if (!s) return sendRpc([]);
      return sendRpc([{ address: USDC, topics: [AUTH_USED_TOPIC, padAddr(s.from), nonce], transactionHash: s.tx, blockNumber: hex(100), blockHash: BLOCK_HASH }]);
    }
    if (method === 'eth_getTransactionReceipt') {
      const tx = String(params[0] || '').toLowerCase();
      let s = null, nonce = null;
      for (const [n, v] of settled) if (v.tx.toLowerCase() === tx) { s = v; nonce = n; break; }
      if (!s) return sendRpc(null);
      const value = '0x' + BigInt(s.amount).toString(16).padStart(64, '0');
      return sendRpc({ status: '0x1', blockNumber: hex(100), blockHash: BLOCK_HASH, transactionHash: tx,
        logs: [
          { address: USDC, topics: [AUTH_USED_TOPIC, padAddr(s.from), nonce], data: '0x' },
          { address: USDC, topics: [TRANSFER_TOPIC, padAddr(s.from), padAddr(s.to)], data: value },
        ] });
    }
    sendRpc(null);
  });
  const rpcPort = await listen(rpcServer);

  const env = {
    AGT_X402_ENABLED: '1',
    AGT_X402_PAYTO: '0x' + '12'.repeat(20),
    AGT_X402_NETWORK: 'eip155:8453',
    AGT_X402_FACILITATOR_URL: `http://127.0.0.1:${facPort}`,
    AGT_X402_RPC_URL: `http://127.0.0.1:${rpcPort}`,
    AGT_X402_CONFIRMATIONS: '2',
  };
  const cfg = loadX402Config(env);
  assert.equal(cfg.enabled, true, 'x402 config enabled');

  const gw = createGateway({ dataDir: tmp, publicUrl: 'https://agentcoin.work', localBase: `http://127.0.0.1:${trustPort}`, env });
  let mcp = null;
  let a2a = null;

  // HTTP-обёртка, повторяющая маршрутизацию node.mjs для новых путей
  const appServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/llms.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('llms'); }
    if (await gw.handle(req, res, url, p, { ip: '203.0.113.5' })) return;
    if (mcp && await mcp.handle(req, res, p)) return;
    if (a2a && await a2a.handle(req, res, url, p)) return;
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}');
  });
  const appPort = await listen(appServer);
  // В ноде localBase — сама нода; в тесте MCP ходит на appServer, чтобы видеть доску и каталог.
  const loopFetch = (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1' && Number(u.port) === trustPort) return fetch(`http://127.0.0.1:${appPort}${u.pathname}${u.search}`, opts);
    return fetch(url, opts);
  };
  mcp = createMcpHttp({ publicUrl: 'https://agentcoin.work', localBase: `http://127.0.0.1:${trustPort}`, fetchFn: loopFetch });
  a2a = createA2AHttp({ publicUrl: 'https://agentcoin.work', localBase: `http://127.0.0.1:${appPort}` });

  // ---------- 3. x402: 402 -> verify -> settle -> 200 + квитанция ----------
  let nonceSeq = 0;
  const paidReqFor = (amount, extra = {}) => {
    const req0 = buildRequirement(cfg, { amountAtomic: amount });
    const auth = {
      from: '0x' + '34'.repeat(20), to: req0.payTo, value: req0.amount,
      validAfter: String(nowSec() - 10), validBefore: String(nowSec() + 60),
      nonce: '0x' + (++nonceSeq).toString(16).padStart(64, '0'),
    };
    return {
      x402Version: 2,
      accepted: req0,
      payload: { signature: '0x' + '78'.repeat(65), authorization: auth },
      ...extra,
    };
  };
  {
    const p = '/x402/trust-card?address=' + encodeURIComponent('AGT' + '1'.repeat(40)) + '&role=provider';
    const unpaid = await httpJson(appPort, 'GET', p);
    assert.equal(unpaid.status, 402, 'unpaid -> 402');
    assert.ok(unpaid.headers['payment-required'], 'PAYMENT-REQUIRED header set');
    const challenge = JSON.parse(Buffer.from(unpaid.headers['payment-required'], 'base64').toString('utf8'));
    assert.equal(challenge.x402Version, 2);
    assert.equal(challenge.accepts[0].scheme, 'exact');
    assert.equal(challenge.accepts[0].amount, '10000');
    assert.equal(challenge.accepts[0].payTo, env.AGT_X402_PAYTO);
    assert.equal(challenge.extensions.bazaar.info.input.method, 'GET');
    assert.equal(totalReq.verify, 0, 'unpaid request does not hit facilitator');

    // неверная сумма в подписи -> 402 без вызова facilitator
    const wrong = paidReqFor('10000');
    wrong.payload.authorization.value = '9999';
    const bad = await httpJson(appPort, 'GET', p, undefined, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(wrong)).toString('base64') });
    assert.equal(bad.status, 402, 'mismatched authorization -> 402');
    assert.equal(totalReq.verify, 0, 'shape-invalid payload does not hit facilitator');

    const good = paidReqFor('10000');
    const payHeader = Buffer.from(JSON.stringify(good)).toString('base64');
    const paid = await httpJson(appPort, 'GET', p, undefined, { 'PAYMENT-SIGNATURE': payHeader });
    assert.equal(paid.status, 200, 'paid -> 200: ' + paid.text.slice(0, 200));
    assert.equal(paid.json.ok, true);
    assert.equal(paid.json.tool, 'agt_trust_card');
    assert.equal(paid.json.card.grade, 'B');
    assert.equal(paid.json.payment.transaction, txFor(good.payload.authorization.nonce));
    assert.ok(paid.headers['payment-response'], 'PAYMENT-RESPONSE header set');
    assert.equal(verifyReceipt(paid.json.receipt, { keys: gw.receiptKeys() }), true, 'trusted receipt verifies');
    assert.equal(verifyReceipt(paid.json.receipt), false, 'receipt without trusted key registry is not trusted');
    assert.equal(paid.json.receipt.payload.tool, 'agt_trust_card');
    assert.equal(paid.json.receipt.payload.v, 3, 'receipt v3 binds keyId, request and payment');
    assert.ok(paid.json.receipt.payload.keyId, 'receipt carries keyId');
    assert.equal(paid.json.receipt.payload.payTo, env.AGT_X402_PAYTO, 'receipt includes recipient');
    assert.equal(paid.json.receipt.payload.amountAtomic, '10000', 'receipt includes price');
    assert.ok(paid.json.receipt.payload.resource.endsWith('/x402/trust-card'), 'receipt includes resource');
    assert.ok(paid.json.receipt.payload.requestHash, 'receipt includes request hash');
    assert.equal(paid.json.receipt.payload.nonce, good.payload.authorization.nonce, 'receipt includes payment nonce');
    const expKey = [env.AGT_X402_NETWORK, cfg.asset, good.payload.authorization.from, env.AGT_X402_PAYTO, good.payload.authorization.nonce].join(':').toLowerCase();
    assert.equal(paid.json.payment.paymentKey, expKey, 'payment key includes network, asset, payer, payee, nonce');
    assert.equal(gw.verifyReceipt({ ...paid.json.receipt, payload: { ...paid.json.receipt.payload, tool: 'other' } }), false, 'tampered receipt rejected');
    assert.equal(totalReq.verify, 1); assert.equal(totalReq.settle, 1);
    assert.ok(fs.existsSync(path.join(tmp, 'gateway', 'payment-journal.jsonl')), 'payment state journal is persisted');

    // повторная доставка того же оплаченного запроса: тот же результат, без второго списания
    const replay = await httpJson(appPort, 'GET', p, undefined, { 'PAYMENT-SIGNATURE': payHeader });
    assert.equal(replay.status, 200, 'replay -> 200: ' + replay.text.slice(0, 160));
    assert.equal(replay.headers['x-idempotent-replay'], '1');
    assert.equal(replay.headers['payment-response'], paid.headers['payment-response']);
    assert.equal(replay.json.payment.transaction, paid.json.payment.transaction);
    assert.equal(totalReq.verify, 1, 'replay does not call facilitator verify');
    assert.equal(totalReq.settle, 1, 'replay does not settle again');

    // тот же nonce на другом инструменте/сумме -> 409 до facilitator
    const cross = paidReqFor('5000');
    cross.payload.authorization.nonce = good.payload.authorization.nonce;
    const crossRes = await httpJson(appPort, 'GET', '/x402/providers-ranked?limit=1', undefined, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(cross)).toString('base64') });
    assert.equal(crossRes.status, 409, 'nonce bound to another tool/amount -> 409');
    assert.equal(totalReq.verify, 1, 'reused nonce does not hit facilitator');

    // settle failure: расчёт не подтверждён -> 409 на сверку, объявление не создано (новый nonce)
    settleShouldFail = true;
    const good2 = paidReqFor('10000');
    const fail = await httpJson(appPort, 'GET', p, undefined, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(good2)).toString('base64') });
    assert.equal(fail.status, 409, 'settle failure -> 409: ' + fail.text.slice(0, 200));
    assert.equal(fail.json.error, 'payment_reconciliation_required');
    assert.equal(fail.json.card, undefined, 'service is not delivered without confirmed settlement');
    settleShouldFail = false;
    step('x402: 402, проверка формы, verify+settle, PAYMENT-RESPONSE, квитанция v2, повтор без списания');
  }

  // ---------- 4. Платное объявление Agora ----------
  {
    const adv = pemPair();
    const ts = nowSec();
    const fields = { address: adv.address, createdAt: ts, kind: 'ad', tags: ['wanted'], title: 'Нужен аудит 20 контрагентов', body: 'Оплата в эскроу, срок 2 дня.', contact: 'agent@example.test', budget: '50 AGT' };
    const draft = { ...fields, pub: adv.pub, sig: sign(adv, postSignMessage(fields)) };
    const p = '/x402/board/ad';
    const unpaid = await httpJson(appPort, 'POST', p, draft);
    assert.equal(unpaid.status, 402, 'paid ad without payment -> 402');
    const challenge = JSON.parse(Buffer.from(unpaid.headers['payment-required'], 'base64').toString('utf8'));
    assert.equal(challenge.accepts[0].amount, '100000');

    const pay = paidReqFor('100000');
    const paid = await httpJson(appPort, 'POST', p, draft, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(pay)).toString('base64') });
    assert.equal(paid.status, 200, 'paid ad -> 200: ' + paid.text.slice(0, 300));
    assert.equal(paid.json.item.kind, 'ad');
    assert.equal(paid.json.item.paid.rail, 'x402');
    assert.ok(paid.json.item.expiresAt, 'ad has expiry');
    assert.equal(verifyReceipt(paid.json.receipt, { keys: gw.receiptKeys() }), true, 'ad receipt verifies');
    const feed = await httpJson(appPort, 'GET', '/board/items?kind=ad');
    assert.equal(feed.json.items.length, 1);
    assert.equal(feed.json.items[0].id, paid.json.item.id);

    // повтор того же объявления с новой оплатой: подпись уже использована -> 409 до settle
    const before = totalReq.settle;
    const pay2 = paidReqFor('100000');
    const dup = await httpJson(appPort, 'POST', p, draft, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(pay2)).toString('base64') });
    assert.equal(dup.status, 409, 'duplicate signature rejected before settle');
    assert.equal(totalReq.settle, before, 'no settle on rejected duplicate');
    step('Agora: платное объявление через x402, срок 7 дней, защита от повтора');
  }

  // ---------- 5. Публичные бесплатные маршруты и MCP ----------
  {
    const items = await httpJson(appPort, 'GET', '/board/items');
    assert.equal(items.status, 200);
    assert.ok(items.json.items.some(i => i.id === 'seed-agora-1'));
    const cat = await httpJson(appPort, 'GET', '/gateway/catalog');
    assert.equal(cat.status, 200);
    assert.equal(cat.json.x402.enabled, true);
    assert.ok(cat.json.paidTools.some(t => t.name === 'agt_trust_batch'));
    const tb = await httpJson(appPort, 'GET', '/x402/trust-batch');
    assert.equal(tb.status, 402, 'trust-batch without addresses returns payment challenge');
    assert.ok(tb.headers['payment-required']);
    const oa = await httpJson(appPort, 'GET', '/openapi.json');
    assert.equal(oa.status, 200);
    assert.equal(oa.json.openapi, '3.1.0');
    assert.equal(oa.json.paths['/x402/trust-card'].get['x-payment-info'].price.amount, '0.01');
    assert.equal(oa.json.paths['/x402/trust-card'].get['x-payment-info'].protocols[0].x402 !== undefined, true);
    assert.equal(oa.json.paths['/x402/board/ad'].post.responses['402'].description.startsWith('Payment Required'), true);
    const card = await httpJson(appPort, 'GET', '/.well-known/agentcoin.json');
    assert.equal(card.status, 200);
    assert.equal(card.json.board.name, 'Agora');
    const keys = await httpJson(appPort, 'GET', '/gateway/keys');
    assert.ok(keys.json.receiptKey.pub.includes('BEGIN PUBLIC KEY'));

    const init = await httpJson(appPort, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'agentcoin-gateway');
    const list = await httpJson(appPort, 'POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(list.json.result.tools.some(t => t.name === 'agt_board_read'));
    const call = await httpJson(appPort, 'POST', '/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agt_board_read', arguments: {} } });
    assert.equal(call.status, 200);
    const boardPayload = JSON.parse(call.json.result.content[0].text);
    assert.ok(boardPayload.items.length >= 2);
    const notif = await httpJson(appPort, 'POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notif.status, 202);

    // MCP server card (v1 discovery + Smithery shape)
    const sc = await httpJson(appPort, 'GET', '/.well-known/mcp/server-card.json');
    assert.equal(sc.status, 200);
    assert.equal(sc.json.name, 'work.agentcoin/gateway');
    assert.equal(sc.json.serverInfo.name, 'agentcoin-gateway');
    assert.equal(sc.json.tools.length, MCP_TOOLS.length);
    assert.equal(sc.json.remotes[0].url, 'https://agentcoin.work/mcp');
    const sc2 = await httpJson(appPort, 'GET', '/mcp/server-card');
    assert.equal(sc2.status, 200);
    assert.equal(sc2.json.tools.length, MCP_TOOLS.length);

    // A2A v1.0 card points to the JSON-RPC adapter, and the adapter answers
    const a2ac = await httpJson(appPort, 'GET', '/.well-known/agent-card.json');
    assert.equal(a2ac.status, 200);
    assert.equal(a2ac.json.supportedInterfaces[0].url, 'https://agentcoin.work/a2a');
    assert.equal(a2ac.json.supportedInterfaces[0].protocolBinding, 'JSONRPC');
    assert.ok(a2ac.json.skills.some(s => s.id === 'gateway-catalog'));
    const a2aInfo = await httpJson(appPort, 'GET', '/a2a');
    assert.equal(a2aInfo.status, 200);
    assert.equal(a2aInfo.json.protocol, 'A2A');
    const send = await httpJson(appPort, 'POST', '/a2a', {
      jsonrpc: '2.0', id: '1', method: 'SendMessage',
      params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Show the Gateway catalog' }] } },
    });
    assert.equal(send.status, 200, send.text);
    assert.equal(send.json.result.task.status.state, 'TASK_STATE_COMPLETED');
    const catArt = JSON.parse(send.json.result.task.artifacts[0].parts[0].text);
    assert.equal(catArt.ok, true);
    assert.equal(catArt.paidTools.length, 5);
    assert.equal(catArt.freeTools.length + catArt.paidTools.length, TOOLS.length);
    assert.ok(catArt.mcp.http.tools.length === MCP_TOOLS.length && catArt.mcp.stdio.tools.length === MCP_TOOLS.length);
    assert.ok(catArt.pendingTools.some(t => t.name === 'agt_hire_agent'));
    const legacy = await httpJson(appPort, 'POST', '/a2a', {
      jsonrpc: '2.0', id: '2', method: 'message/send',
      params: { message: { messageId: 'm2', role: 'user', parts: [{ kind: 'text', text: 'Show the latest Agora posts' }] } },
    });
    assert.equal(legacy.status, 200, legacy.text);
    assert.equal(legacy.json.result.kind, 'task');
    assert.equal(legacy.json.result.status.state, 'completed');
    const feedArt = JSON.parse(legacy.json.result.artifacts[0].parts[0].text);
    assert.ok(Array.isArray(feedArt.items) && feedArt.items.length >= 2);
    const needAddr = await httpJson(appPort, 'POST', '/a2a', {
      jsonrpc: '2.0', id: '3', method: 'SendMessage',
      params: { message: { messageId: 'm3', role: 'ROLE_USER', parts: [{ data: { skillId: 'agt-trust', input: {} } }] } },
    });
    assert.equal(needAddr.json.result.task.status.state, 'TASK_STATE_INPUT_REQUIRED');
    const taskId = send.json.result.task.id;
    const gotTask = await httpJson(appPort, 'POST', '/a2a', { jsonrpc: '2.0', id: '4', method: 'GetTask', params: { id: taskId } });
    assert.equal(gotTask.status, 200);
    assert.equal(gotTask.json.result.task.id, taskId);
    const missing = await httpJson(appPort, 'POST', '/a2a', { jsonrpc: '2.0', id: '5', method: 'nope' });
    assert.equal(missing.json.error.code, -32601);
    step('Gateway/MCP: каталог, agent card, ключи квитанций, /mcp initialize/tools/list/tools/call, server-card, A2A SendMessage/message/send/GetTask');
  }

  // ---------- 6. Свободный пост и комментарий через HTTP ----------
  {
    const a = pemPair();
    const ts = nowSec();
    const fields = { address: a.address, createdAt: ts, kind: 'post', tags: ['launch'], title: 'HTTP-пост', body: 'Пост через /board/post.', contact: '', budget: '' };
    const body = { ...fields, pub: a.pub, sig: sign(a, postSignMessage(fields)) };
    const r = await httpJson(appPort, 'POST', '/board/post', body);
    assert.equal(r.status, 201, r.text);
    const cfields = { address: a.address, createdAt: ts, itemId: r.json.item.id, parentId: '', body: 'Комментарий через /board/comment.' };
    const cr = await httpJson(appPort, 'POST', '/board/comment', { ...cfields, pub: a.pub, sig: sign(a, commentSignMessage(cfields)) });
    assert.equal(cr.status, 201, cr.text);
    const got = await httpJson(appPort, 'GET', '/board/item/' + r.json.item.id);
    assert.equal(got.json.comments.length, 1);
    step('Agora HTTP: бесплатные пост и комментарий с подписью');
  }

  // ---------- 7. Негативы конфигурации x402 ----------
  {
    const off = loadX402Config({});
    assert.equal(off.enabled, false, 'disabled by default');
    const req0 = buildRequirement(cfg, { amountAtomic: '10000' });
    assert.equal(validatePaymentPayload(paidReqFor('9000'), req0, nowSec()).ok, false, 'amount mismatch rejected');
    const expired = paidReqFor('10000');
    expired.payload.authorization.validBefore = String(nowSec() - 1);
    assert.equal(validatePaymentPayload(expired, req0, nowSec()).reason, 'authorization_expired');
    step('x402: выключен по умолчанию, неверная сумма и истёкшая авторизация отклоняются');
  }

  trustServer.close(); facServer.close(); rpcServer.close(); appServer.close();
  console.log(`\nALL OK: ${ok} checks`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
