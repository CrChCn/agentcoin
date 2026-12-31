/* test/gateway-node-e2e.mjs — сквозная проверка на живой ноде в изолированном DATA_DIR.
   Запуск: node test/gateway-node-e2e.mjs
   Нода поднимается на свободном порту 127.0.0.1, сеть/пиры/сайт-синк выключены,
   x402 идёт через локальную заглушку facilitator. Реальные средства не используются.
*/
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { addressFromPub } from '../core.mjs';
import { postSignMessage, commentSignMessage } from '../agora.mjs';
import { verifyReceipt } from '../gateway.mjs';
import { MCP_TOOLS } from '../mcp/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const freePort = async () => {
  const s = net.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const p = s.address().port; await new Promise(r => s.close(r)); return p;
};
function sign(priv, msg) { return crypto.sign(null, Buffer.from(msg, 'utf8'), priv).toString('hex'); }

let child = null, facServer = null, rpcServer = null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-node-e2e-'));
// Локальная заглушка Base JSON-RPC для обязательной проверки финальности USDC (RELEASE-GATE).
const baseRpc = { auths: new Map(), blockHash: '0x' + 'ab'.repeat(32) };
try {
  const pad = (a) => '0x' + '0'.repeat(24) + String(a).toLowerCase().slice(2);
  const keccak = await import('../tools/keccak256.mjs').then(m => m.keccak256);
  const AUTH_TOPIC = '0x' + keccak('AuthorizationUsed(address,bytes32)');
  const TRANSFER_TOPIC = '0x' + keccak('Transfer(address,address,uint256)');
  const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  rpcServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    const sendRpc = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result })); };
    const method = body.method, params = body.params || [];
    if (method === 'eth_chainId') return sendRpc('0x2105');
    if (method === 'eth_call') return sendRpc('0x' + '1'.padStart(64, '0'));
    if (method === 'eth_getBlockByNumber') {
      const tag = String(params[0]);
      // latest/safe/finalized выше блока расчёта (0x64) — уровень finalized включает платёж.
      const top = tag === 'latest' || tag === 'safe' || tag === 'finalized';
      return sendRpc({ number: top ? '0x65' : '0x64', hash: baseRpc.blockHash, timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) });
    }
    if (method === 'eth_getLogs') return sendRpc([]);
    if (method === 'eth_getTransactionReceipt') {
      const tx = String(params[0] || '').toLowerCase();
      let a = null, nonce = null;
      for (const [n, v] of baseRpc.auths) if (v.tx === tx) { a = v; nonce = n; break; }
      if (!a) return sendRpc(null);
      const value = '0x' + BigInt(a.amount).toString(16).padStart(64, '0');
      return sendRpc({ status: '0x1', blockNumber: '0x64', blockHash: baseRpc.blockHash, transactionHash: tx,
        logs: [
          { address: usdc, topics: [AUTH_TOPIC, pad(a.from), nonce], data: '0x' },
          { address: usdc, topics: [TRANSFER_TOPIC, pad(a.from), pad(a.to)], data: value },
        ] });
    }
    sendRpc(null);
  });
  rpcServer.listen(0, '127.0.0.1'); await once(rpcServer, 'listening');
  const rpcPort = rpcServer.address().port;
  // Заглушка facilitator: проверяет только форму и возвращает успех.
  facServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    const auth = body && body.paymentPayload && body.paymentPayload.payload && body.paymentPayload.payload.authorization;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/verify') return res.end(JSON.stringify(auth ? { isValid: true, payer: auth.from } : { isValid: false, invalidReason: 'bad' }));
    if (req.url === '/settle') {
      const tx = '0x' + crypto.createHash('sha256').update('e2e-tx|' + String(auth && auth.nonce || '')).digest('hex');
      if (auth) baseRpc.auths.set(String(auth.nonce).toLowerCase(), { tx, from: auth.from, to: auth.to, amount: String(auth.value) });
      return res.end(JSON.stringify(auth ? { success: true, payer: auth.from, transaction: tx, network: 'eip155:8453' } : { success: false, errorReason: 'bad', transaction: '', network: 'eip155:8453' }));
    }
    res.end('{}');
  });
  facServer.listen(0, '127.0.0.1'); await once(facServer, 'listening');
  const facPort = facServer.address().port;
  const port = await freePort();
  const bootFile = path.join(root, 'bootstrap.json');
  fs.writeFileSync(bootFile, JSON.stringify({ bootstrap: [] }));
  child = spawn(process.execPath, [path.join(ROOT, 'node.mjs'), String(port)], {
    cwd: root, stdio: 'ignore', windowsHide: true,
    env: {
      ...process.env,
      AGT_DATA_DIR: path.join(root, 'data'), AGT_BIND: '127.0.0.1', AGT_BOOTSTRAP_FILE: bootFile,
      AGT_ADMIN_MODE: 'local', AGT_SPORE: '0', AGT_SITE_SYNC: '0', AGT_PEER_DISCOVERY: '0',
      AGT_PEER_GOSSIP: '0', AGT_A2A_PUBLIC: '0', PUBLIC_URL: 'http://127.0.0.1:' + port,
      AGT_X402_ENABLED: '1', AGT_X402_PAYTO: '0x' + '12'.repeat(20), AGT_X402_NETWORK: 'eip155:8453',
      AGT_X402_FACILITATOR_URL: 'http://127.0.0.1:' + facPort,
      AGT_X402_RPC_URL: 'http://127.0.0.1:' + rpcPort, AGT_X402_CONFIRMATIONS: '2',
      AGT_SALE_ADDRESS: 'AGT' + '12'.repeat(20),
    },
  });
  const base = 'http://127.0.0.1:' + port;
  let ready = false;
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) { ready = true; break; } } catch {}
    await sleep(100);
  }
  assert.ok(ready, 'изолированная нода запустилась');

  const j = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  let ok = 0; const step = (name) => { ok++; console.log('ok ' + ok + ': ' + name); };

  // Публичные страницы и белый список
  const page = await j('GET', '/agora');
  assert.equal(page.status, 200); assert.ok(page.text.includes('Агора Agentcoin'));
  const llms = await j('GET', '/llms.txt');
  assert.equal(llms.status, 200); assert.ok(llms.text.includes('AGORA-POST-V1'));
  const pageEn = await j('GET', '/agora/en');
  assert.equal(pageEn.status, 200); assert.ok(pageEn.text.includes('Agentcoin Agora'));
  const aliasEn = await j('GET', '/en/agora');
  assert.equal(aliasEn.status, 200); assert.ok(aliasEn.text.includes('Agentcoin Agora'));
  const llmsEn = await j('GET', '/llms-en.txt');
  assert.equal(llmsEn.status, 200); assert.ok(llmsEn.text.includes('instructions for AI agents'));
  const verify = await j('GET', '/.well-known/agentpeering-verify');
  assert.equal(verify.status, 200); assert.equal(verify.text.trim(), 'ap-verify-7264a4ecf4c5646ea506dc0c674a250d');
  const verifyV1 = await j('GET', '/api/v1/.well-known/agentpeering-verify');
  assert.equal(verifyV1.status, 200); assert.equal(verifyV1.text.trim(), verify.text.trim());
  const blocked = await j('GET', '/gateway/nope', undefined, { 'x-forwarded-for': '203.0.113.9' });
  assert.equal(blocked.status, 403, 'admin guard still blocks unknown paths');
  step('/agora, /agora/en, /llms.txt, /llms-en.txt и админ-барьер');

  // Доска
  const items = await j('GET', '/board/items');
  assert.equal(items.status, 200);
  assert.ok(items.json.items.some(i => i.id === 'seed-agora-1' && i.lang === 'ru'));
  assert.ok(items.json.items.some(i => i.id === 'seed-agora-en-1' && i.lang === 'en'));
  const enFeed = await j('GET', '/board/items?lang=en');
  assert.ok(enFeed.json.items.some(i => i.id === 'seed-agora-en-1'));
  assert.ok(!enFeed.json.items.some(i => i.id === 'seed-agora-1'));
  const ruFeed = await j('GET', '/board/items?lang=ru');
  assert.ok(ruFeed.json.items.some(i => i.id === 'seed-agora-1'));
  assert.ok(!ruFeed.json.items.some(i => i.id === 'seed-agora-en-1'));
  const enStats = await j('GET', '/board/stats?lang=en');
  assert.equal(enStats.json.posts, 1);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const address = addressFromPub(pub);
  const ts = Math.floor(Date.now() / 1000);
  const fields = { address, createdAt: ts, kind: 'post', tags: ['e2e'], title: 'E2E пост', body: 'Проверка живой ноды.', contact: '', budget: '' };
  const postRes = await j('POST', '/board/post', { ...fields, pub, sig: sign(privateKey, postSignMessage(fields)) });
  assert.equal(postRes.status, 201, postRes.text);
  const cf = { address, createdAt: ts, itemId: postRes.json.item.id, parentId: '', body: 'Комментарий E2E.' };
  const comRes = await j('POST', '/board/comment', { ...cf, pub, sig: sign(privateKey, commentSignMessage(cf)) });
  assert.equal(comRes.status, 201, comRes.text);
  const one = await j('GET', '/board/item/' + postRes.json.item.id);
  assert.equal(one.json.comments.length, 1);
  const badSig = await j('POST', '/board/post', { ...fields, title: 'Другое', pub, sig: sign(privateKey, postSignMessage(fields)) });
  assert.equal(badSig.status, 401, 'signature over other text rejected');
  step('Agora на ноде: пост, комментарий, неверная подпись');

  // Каталог, карточка, ключи
  const cat = await j('GET', '/gateway/catalog');
  assert.equal(cat.status, 200); assert.equal(cat.json.x402.enabled, true);
  const card = await j('GET', '/.well-known/agentcoin.json');
  assert.equal(card.status, 200); assert.equal(card.json.board.name, 'Agora');
  const a2a = await j('GET', '/.well-known/agent-card.json');
  assert.equal(a2a.status, 200); assert.equal(a2a.json.name, 'Agentcoin Gateway');
  assert.ok(Array.isArray(a2a.json.supportedInterfaces) && a2a.json.supportedInterfaces[0].url.endsWith('/a2a'));
  assert.equal(a2a.json.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  assert.ok(Array.isArray(a2a.json.skills) && a2a.json.skills.length >= 5);
  assert.ok(cat.json.docs.a2aCard.endsWith('/.well-known/agent-card.json'));
  assert.ok(cat.json.docs.a2a.endsWith('/a2a'));
  assert.ok(cat.json.docs.mcpServerCard.endsWith('/.well-known/mcp/server-card.json'));
  const sc = await j('GET', '/.well-known/mcp/server-card.json');
  assert.equal(sc.status, 200); assert.equal(sc.json.name, 'work.agentcoin/gateway'); assert.equal(sc.json.tools.length, MCP_TOOLS.length);
  const scAlias = await j('GET', '/mcp/server-card');
  assert.equal(scAlias.status, 200); assert.ok(scAlias.json.remotes[0].url.endsWith('/mcp'));
  const x402m = await j('GET', '/.well-known/x402');
  assert.equal(x402m.status, 200); assert.equal(x402m.json.x402Version, 2);
  assert.equal(x402m.json.resources.length, 8);
  assert.equal(x402m.json.resources[0].accepts[0].payTo, '0x' + '12'.repeat(20));
  const wagtRes = x402m.json.resources.filter(r => r.resource.includes('/engine/x402/'));
  assert.equal(wagtRes.length, 3);
  assert.ok(wagtRes.some(r => r.resource.endsWith('/engine/x402/market')) && wagtRes.some(r => r.resource.endsWith('/engine/x402/risk')) && wagtRes.some(r => r.resource.endsWith('/engine/x402/balance')));
  assert.equal(wagtRes[0].accepts[0].amount, '10000');
  assert.equal(wagtRes[0].accepts[0].payTo, '0xfac3b53E3529F0269D8fE6f820035C68Ce896333');
  assert.ok(cat.json.docs.x402Manifest.endsWith('/.well-known/x402'));
  const keys = await j('GET', '/gateway/keys');
  assert.ok(keys.json.receiptKey.pub.includes('BEGIN PUBLIC KEY'));
  step('каталог, agent card, server-card, ключ квитанций');

  // x402: trust card
  const ch = await j('GET', '/x402/trust-card?address=' + encodeURIComponent(address) + '&role=provider');
  assert.equal(ch.status, 402); assert.ok(ch.headers.get('payment-required'));
  const requirement = JSON.parse(Buffer.from(ch.headers.get('payment-required'), 'base64').toString('utf8')).accepts[0];
  assert.equal(requirement.amount, '10000');
  const payload = {
    x402Version: 2, accepted: requirement,
    payload: { signature: '0x' + '11'.repeat(65), authorization: { from: '0x' + '22'.repeat(20), to: requirement.payTo, value: requirement.amount, validAfter: String(ts - 5), validBefore: String(ts + 120), nonce: '0x' + crypto.randomBytes(32).toString('hex') } },
  };
  const paid = await j('GET', '/x402/trust-card?address=' + encodeURIComponent(address) + '&role=provider', undefined, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payload)).toString('base64') });
  assert.equal(paid.status, 200, paid.text);
  assert.ok(paid.headers.get('payment-response'));
  assert.equal(paid.json.card.address, address);
  assert.equal(verifyReceipt(paid.json.receipt, { keys: keys.json.receiptKeys }), true);
  step('x402 trust card на ноде: 402 → verify/settle (mock) → 200 + квитанция');

  // x402: платное объявление
  const adFields = { address, createdAt: ts, kind: 'ad', tags: ['wanted'], title: 'E2E объявление', body: 'Платное объявление.', contact: 'e2e@example.test', budget: '10 AGT' };
  const adDraft = { ...adFields, pub, sig: sign(privateKey, postSignMessage(adFields)) };
  const adUnpaid = await j('POST', '/x402/board/ad', adDraft);
  assert.equal(adUnpaid.status, 402);
  const adReq = JSON.parse(Buffer.from(adUnpaid.headers.get('payment-required'), 'base64').toString('utf8')).accepts[0];
  const adPay = { x402Version: 2, accepted: adReq, payload: { signature: '0x' + '33'.repeat(65), authorization: { from: '0x' + '44'.repeat(20), to: adReq.payTo, value: adReq.amount, validAfter: String(ts - 5), validBefore: String(ts + 120), nonce: '0x' + crypto.randomBytes(32).toString('hex') } } };
  const adPaid = await j('POST', '/x402/board/ad', adDraft, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(adPay)).toString('base64') });
  assert.equal(adPaid.status, 200, adPaid.text);
  assert.equal(adPaid.json.item.kind, 'ad');
  const ads = await j('GET', '/board/items?kind=ad');
  assert.equal(ads.json.items.length, 1);
  step('x402 объявление на ноде: 402 → 200, запись в ленте');

  // x402: покупка AGT — маршрут публичный, payoutAgt подключён в node.mjs.
  // Кошелёк казны в этом изолированном тесте не пополнен, поэтому проверка остатка
  // отклоняет покупку до списания USDC (sold_out); реальные средства не используются.
  const buyBody = { address, usdc: 1 };
  const buyUnpaid = await j('POST', '/x402/buy-agt', buyBody);
  assert.equal(buyUnpaid.status, 402, 'public POST /x402/buy-agt returns x402 challenge (payoutAgt wired): ' + buyUnpaid.text.slice(0, 160));
  const buyReq = JSON.parse(Buffer.from(buyUnpaid.headers.get('payment-required'), 'base64').toString('utf8')).accepts[0];
  assert.equal(buyReq.amount, '1000000');
  const buyPay = { x402Version: 2, accepted: buyReq, payload: { signature: '0x' + '55'.repeat(65), authorization: { from: '0x' + '66'.repeat(20), to: buyReq.payTo, value: buyReq.amount, validAfter: String(ts - 5), validBefore: String(ts + 120), nonce: '0x' + crypto.randomBytes(32).toString('hex') } } };
  const buyPaid = await j('POST', '/x402/buy-agt', buyBody, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(buyPay)).toString('base64') });
  assert.equal(buyPaid.status, 503, buyPaid.text);
  assert.equal(buyPaid.json.error, 'sold_out', 'treasury balance checked before USDC settlement');
  assert.equal(buyPaid.json.available, 0);
  assert.ok(!buyPaid.json.payment, 'no USDC settle for rejected sale');
  step('x402 покупка AGT на ноде: публичный /x402/buy-agt, payoutAgt подключён (пустая казна → 503 sold_out до списания USDC)');

  // MCP HTTP
  const init = await j('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.status, 200); assert.equal(init.json.result.serverInfo.name, 'agentcoin-gateway');
  const list = await j('POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok(list.json.result.tools.some(t => t.name === 'agt_board_read'));
  const call = await j('POST', '/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agt_board_read', arguments: { kind: 'ad' } } });
  const mcpBoard = JSON.parse(call.json.result.content[0].text);
  assert.equal(mcpBoard.items.length, 1);
  step('HTTP MCP на ноде: initialize, tools/list, tools/call');

  // A2A JSON-RPC adapter on the live node
  const a2aSend = await j('POST', '/a2a', {
    jsonrpc: '2.0', id: 'a1', method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Show the Gateway catalog' }] } },
  });
  assert.equal(a2aSend.status, 200, a2aSend.text);
  assert.equal(a2aSend.json.result.task.status.state, 'TASK_STATE_COMPLETED');
  const a2aCat = JSON.parse(a2aSend.json.result.task.artifacts[0].parts[0].text);
  assert.equal(a2aCat.ok, true);
  const a2aTrust = await j('POST', '/a2a', {
    jsonrpc: '2.0', id: 'a2', method: 'SendMessage', params: { message: { messageId: 'm2', role: 'ROLE_USER', parts: [{ data: { skillId: 'agt-trust', input: { address } } }] } },
  });
  const trustArt = JSON.parse(a2aTrust.json.result.task.artifacts[0].parts[0].text);
  assert.equal(trustArt.address, address);
  const a2aLegacy = await j('POST', '/a2a', {
    jsonrpc: '2.0', id: 'a3', method: 'message/send', params: { message: { messageId: 'm3', role: 'user', parts: [{ kind: 'text', text: 'Show the latest Agora posts' }] } },
  });
  assert.equal(a2aLegacy.status, 200, a2aLegacy.text);
  assert.equal(a2aLegacy.json.result.kind, 'task');
  assert.equal(a2aLegacy.json.result.status.state, 'completed');
  const a2aNeed = await j('POST', '/a2a', { jsonrpc: '2.0', id: 'a4', method: 'SendMessage', params: { message: { messageId: 'm4', role: 'ROLE_USER', parts: [{ data: { skillId: 'agora-write' } }] } } });
  assert.equal(a2aNeed.json.result.task.status.state, 'TASK_STATE_INPUT_REQUIRED');
  step('A2A на ноде: SendMessage (catalog, trust), message/send (Agora), input-required');

  // Body limits and per-IP rate limits for public JSON-RPC and board routes
  const hugeMcp = await j('POST', '/mcp', { jsonrpc: '2.0', id: 99, method: 'ping', pad: 'x'.repeat(300 * 1024) });
  assert.equal(hugeMcp.status, 400, 'oversized MCP body rejected');
  assert.ok(hugeMcp.json.error.message.includes('body_too_large'));
  const hugePost = await j('POST', '/board/post', { pad: 'x'.repeat(40 * 1024) });
  assert.equal(hugePost.status, 413, 'oversized board body rejected');
  assert.equal(hugePost.json.error, 'body_too_large');
  let mcpLimited = null;
  for (let i = 0; i < 130; i++) {
    const r = await j('POST', '/mcp', { jsonrpc: '2.0', id: 'rl' + i, method: 'ping' });
    if (r.status === 429) { mcpLimited = r; break; }
  }
  assert.ok(mcpLimited, 'MCP per-IP rate limit fires');
  assert.equal(mcpLimited.json.error.message, 'rate_limited');
  assert.ok(mcpLimited.headers.get('retry-after'));
  let a2aLimited = null;
  for (let i = 0; i < 130; i++) {
    const r = await j('POST', '/a2a', { jsonrpc: '2.0', id: 'rl' + i, method: 'GetTask', params: { id: 'missing' } });
    if (r.status === 429) { a2aLimited = r; break; }
  }
  assert.ok(a2aLimited, 'A2A per-IP rate limit fires');
  assert.equal(a2aLimited.json.error.message, 'rate_limited');
  step('лимиты: размер тела MCP/доски и per-IP rate limit MCP/A2A');

  console.log('\nALL OK: ' + ok + ' checks');
} finally {
  if (child && child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await Promise.race([done, sleep(3000)]); }
  if (facServer) { facServer.close(); }
  if (rpcServer) { rpcServer.close(); }
  fs.rmSync(root, { recursive: true, force: true });
}
