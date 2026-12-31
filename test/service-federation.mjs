/* test/service-federation.mjs — сквозная проверка AGT-SERVICE-FEDERATION-01.
   Запуск: node test/service-federation.mjs
   Проверяет Service Passport, три доказательства владения (домен, AGT, payTo),
   мониторинг только бесплатных GET, отдельную репутацию, честные карточки
   Korea Crypto и AuthiChain, поиск через Gateway / MCP / A2A, Hornes для
   владельцев сервисов и страницу /services. Реальные платежи не выполняются:
   платные маршруты не вызываются, x402 не включён. */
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
import {
  createServiceFederation, eip191Digest, recoverPersonalSign,
  ethereumAddressFromPubHex, serviceFeedbackSignMessage,
} from '../service-federation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = async () => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
};

// ---------- тестовый secp256k1 кошелёк (только для подписи payTo; средства нет) ----------
const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const G = {
  x: 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n,
  y: 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n,
};
const mod = (a, m = P) => { const r = a % m; return r >= 0n ? r : r + m; };
function inv(a, m = P) {
  let t = 0n, nt = 1n, r = m, nr = mod(a, m);
  while (nr !== 0n) { const q = r / nr; [t, nt] = [nt, t - q * nt]; [r, nr] = [nr, r - q * nr]; }
  if (r !== 1n) throw new Error('modular_inverse_missing');
  return mod(t, m);
}
function add(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p.x === q.x) {
    if (mod(p.y + q.y) === 0n) return null;
    const l = mod(3n * p.x * p.x * inv(2n * p.y));
    const x = mod(l * l - 2n * p.x);
    return { x, y: mod(l * (p.x - x) - p.y) };
  }
  const l = mod((q.y - p.y) * inv(q.x - p.x));
  const x = mod(l * l - p.x - q.x);
  return { x, y: mod(l * (p.x - x) - p.y) };
}
function mul(k, p = G) {
  let r = null, b = p;
  k = mod(k, N);
  while (k > 0n) { if (k & 1n) r = add(r, b); b = add(b, b); k >>= 1n; }
  return r;
}
function evmWallet() {
  let priv;
  do { priv = BigInt('0x' + crypto.randomBytes(32).toString('hex')) % (N - 1n) + 1n; } while (priv >= N);
  const pub = mul(priv);
  const address = ethereumAddressFromPubHex(pub.x.toString(16).padStart(64, '0') + pub.y.toString(16).padStart(64, '0'));
  return { priv, address };
}
function signEvm(message, priv) {
  const digest = eip191Digest(message);
  const z = BigInt('0x' + digest.toString('hex'));
  for (let attempt = 0; attempt < 8; attempt++) {
    let k;
    do { k = BigInt('0x' + crypto.randomBytes(32).toString('hex')) % (N - 1n) + 1n; } while (k >= N);
    const R = mul(k);
    const r = mod(R.x, N);
    if (r === 0n) continue;
    let s = mod(inv(k, N) * mod(z + r * priv, N), N);
    if (s === 0n) continue;
    let recid = Number(R.y & 1n);
    if (R.x >= N) recid |= 2;
    if (s > N / 2n) { s = N - s; recid ^= 1; }
    assert.ok(recid === 0 || recid === 1, 'recovery id must be 0/1 in test');
    return '0x' + r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0') + (recid + 27).toString(16).padStart(2, '0');
  }
  throw new Error('evm_sign_failed');
}

function ed25519Identity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const address = addressFromPub(pub);
  return { pub, privateKey, address, sign: (msg) => crypto.sign(null, Buffer.from(msg, 'utf8'), privateKey).toString('hex') };
}

function mcpStdio(baseUrl, messages, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
      cwd: ROOT, windowsHide: true,
      env: { ...process.env, AGT_NODE_URL: baseUrl, AGT_TIMEOUT_MS: '8000' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('mcp stdio timeout: ' + err.slice(0, 200))); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      const lines = out.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      resolve({ lines, err });
    });
    for (const m of messages) child.stdin.write(JSON.stringify(m) + '\n');
    child.stdin.end();
  });
}

let child = null;
let mockServer = null;
let root = '';
try {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-svc-fed-'));

  // 1. Модульная проверка: EIP-191 recovery и запрет приватного домена без allowLocal
  const evm = evmWallet();
  const evmWrong = evmWallet();
  const roundtripSig = signEvm('agentcoin-service-roundtrip', evm.priv);
  assert.equal(recoverPersonalSign('agentcoin-service-roundtrip', roundtripSig), evm.address);

  const agtKey = ed25519Identity();
  const fbKey = ed25519Identity();
  const unit = createServiceFederation({ dataDir: path.join(root, 'unit'), allowLocalDomains: false });
  assert.throws(
    () => unit.register({
      name: 'Local API', category: 'api', baseUrl: 'http://127.0.0.1:9999',
      owner: { agtAddress: agtKey.address, payTo: evm.address }, protocols: ['http'],
      endpoints: { free: [{ method: 'GET', path: '/health' }] },
    }),
    (e) => e.code === 'domain_not_public',
  );
  let ok = 0;
  const step = (name) => { ok++; console.log('ok ' + ok + ': ' + name); };
  step('модуль: EIP-191 recovery и отказ приватному домену без allowLocal');

  // 2. Локальный mock-сервис: домен, бесплатный /health и манифест; платный маршрут не вызывается.
  let manifestDoc = { serviceId: 'quote-api', domain: '127.0.0.1', token: 'wrong-token' };
  let declaredManifest = JSON.stringify({ x402Version: 2, route: '/v1/quote', priceUsd: 0.02 });
  let healthStatus = 200;
  const seen = [];
  mockServer = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.method === 'GET' && req.url === '/.well-known/agentcoin-service.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(manifestDoc));
    }
    if (req.method === 'GET' && req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(declaredManifest);
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(healthStatus, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: healthStatus === 200 }));
    }
    res.writeHead(405, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'mock_not_allowed' }));
  });
  mockServer.listen(0, '127.0.0.1');
  await once(mockServer, 'listening');
  const mockPort = mockServer.address().port;

  // 3. Изолированная нода: x402 выключен, админ-токен не отправляем — публичная витрина работает по белому списку.
  const port = await freePort();
  const bootFile = path.join(root, 'bootstrap.json');
  fs.writeFileSync(bootFile, JSON.stringify({ bootstrap: [] }));
  child = spawn(process.execPath, [path.join(ROOT, 'node.mjs'), String(port)], {
    cwd: root, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    env: {
      ...process.env,
      AGT_DATA_DIR: path.join(root, 'data'), AGT_BIND: '127.0.0.1', AGT_BOOTSTRAP_FILE: bootFile,
      AGT_ADMIN_MODE: 'token', AGT_ADMIN_TOKEN: 'e2e-admin-token-not-sent',
      AGT_SPORE: '0', AGT_SITE_SYNC: '0', AGT_PEER_DISCOVERY: '0', AGT_PEER_GOSSIP: '0', AGT_A2A_PUBLIC: '0',
      AGT_SERVICE_ALLOW_LOCAL: '1', AGT_SERVICE_MONITOR: '0',
      PUBLIC_URL: 'http://127.0.0.1:' + port, AGT_GATEWAY_PUBLIC_URL: 'http://127.0.0.1:' + port,
    },
  });
  let childErr = '';
  child.stderr.on('data', (d) => { childErr += d.toString('utf8'); });
  const base = 'http://127.0.0.1:' + port;
  let ready = false;
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) { ready = true; break; } } catch {}
    await sleep(100);
  }
  assert.ok(ready, 'изолированная нода запустилась: ' + childErr.slice(0, 300));

  const j = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };

  // 4. Страница /services, meta и честные стартовые карточки.
  const page = await j('GET', '/services');
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.ok(page.text.includes('Services — услуги ИИ-агентов'));
  assert.ok(page.text.includes('/services.json'));
  const meta = await j('GET', '/services/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.json.functions.length, 7);
  assert.deepEqual(meta.json.functions.map((f) => f.id), ['scout', 'ambassador', 'inspector', 'registrar', 'watchdog', 'broker', 'auditor']);

  const seeds = await j('GET', '/services.json');
  assert.equal(seeds.status, 200);
  const auth = seeds.json.services.find((s) => s.id === 'authichain');
  const korea = seeds.json.services.find((s) => s.id === 'korea-crypto');
  assert.ok(auth && korea, 'стартовые карточки есть');
  for (const s of [auth, korea]) {
    assert.equal(s.status, 'pending_verification');
    assert.equal(s.verification.domain.status, 'pending');
    assert.equal(s.verification.agtAddress.status, 'pending');
    assert.equal(s.verification.paymentAddress.status, 'pending');
    assert.equal(s.availability.status, 'observed');
    assert.equal(s.availability.checks, 0);
    assert.equal(s.reputation.level, 'no_history');
    assert.equal(s.reputation.score, null);
    assert.equal(s.receipts.verified, false);
    assert.equal(s.seeded, true);
  }
  assert.equal(auth.receipts.claimedScheme, 'ML-DSA-87');
  assert.equal(auth.endpoints.mcp.url, 'https://authichain.com/mcp');
  assert.equal(auth.pricing.minUsd, 0.01);
  assert.equal(auth.pricing.maxUsd, 0.05);
  assert.ok(auth.endpoints.x402.some((e) => e.path === '/api/x402/receipt' && e.priceUsd === 0.01));
  assert.equal(korea.receipts.claimedScheme, 'unconfirmed');
  assert.equal(korea.endpoints.mcp, null);
  assert.ok(!korea.protocols.includes('mcp'));
  assert.equal(korea.pricing.minUsd, 0.001);
  assert.equal(korea.pricing.maxUsd, 0.005);
  assert.ok(korea.endpoints.x402.some((e) => e.path === '/v1/kimchi-premium' && e.priceUsd === 0.005));
  step('/services, /services/meta и честные карточки Korea Crypto / AuthiChain (статусы «Ожидает», репутация «Нет истории»)');

  // 5. Регистрация внешнего сервиса + защита editToken.
  const regBody = {
    slug: 'quote-api',
    name: 'Quote API Test',
    category: 'analytics',
    description: 'Тестовый внешний сервис Service Network. Реальные платежи не используются.',
    baseUrl: 'http://127.0.0.1:' + mockPort,
    owner: { agtAddress: agtKey.address, payTo: evm.address, payToNetwork: 'eip155:8453', payToAsset: 'USDC' },
    protocols: ['x402', 'http'],
    endpoints: {
      free: [{ method: 'GET', path: '/health', description: 'health' }],
      x402: [{ method: 'POST', path: '/v1/quote', priceUsd: 0.02, description: 'test quote' }],
      manifest: '/manifest.json',
    },
    receipts: { claimedScheme: 'ed25519', note: 'Заявлено в тесте; не проверялось.' },
    monitor: { enabled: true, intervalSec: 600 },
  };
  const reg = await j('POST', '/services/register', regBody);
  assert.equal(reg.status, 201, reg.text);
  assert.equal(reg.json.ok, true);
  assert.equal(reg.json.service.id, 'quote-api');
  assert.equal(reg.json.service.status, 'pending_verification');
  assert.equal(reg.json.service.verification.domain.status, 'pending');
  assert.equal(reg.json.service.verification.agtAddress.status, 'pending');
  assert.equal(reg.json.service.verification.paymentAddress.status, 'pending');
  assert.equal(reg.json.service.availability.status, 'not_checked');
  assert.equal(reg.json.service.pricing.minUsd, 0.02);
  assert.equal(reg.json.service.reputation.level, 'no_history');
  assert.equal(reg.json.service.reputation.score, null);
  assert.match(reg.json.editToken, /^svc_edit_[0-9a-f]{48}$/);
  assert.ok(!reg.text.includes('editTokenHash'), 'секретный хеш не раскрывается');
  const editToken = reg.json.editToken;

  const dup = await j('POST', '/services/register', regBody);
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error, 'slug_taken');
  const wrongEdit = await j('POST', '/services/register', { ...regBody, editToken: 'svc_edit_wrong', description: 'hack' });
  assert.equal(wrongEdit.status, 409);
  const edited = await j('POST', '/services/register', { ...regBody, editToken, description: 'Обновлённое описание тестового сервиса.' });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.created, false);
  assert.equal(edited.json.service.description, 'Обновлённое описание тестового сервиса.');
  assert.equal(edited.json.service.id, 'quote-api');
  step('регистрация сервиса, честный старт pending и защита обновления editToken');

  // 6. Подтверждение AGT-адреса (Ed25519): неверная подпись → отказ, верная → verified.
  const agtCh = await j('POST', '/services/quote-api/verify/agt/challenge', { address: agtKey.address });
  assert.equal(agtCh.status, 200, agtCh.text);
  assert.match(agtCh.json.message, /^AGENTCOIN-SERVICE-AGT-V1\nquote-api\n/);
  const badAgtSig = agtKey.sign(agtCh.json.message + '\nextra');
  const agtBad = await j('POST', '/services/quote-api/verify/agt', {
    challengeId: agtCh.json.challengeId, address: agtKey.address, pub: agtKey.pub, sig: badAgtSig,
  });
  assert.equal(agtBad.status, 400);
  assert.equal(agtBad.json.error, 'signature_invalid');
  const agtOk = await j('POST', '/services/quote-api/verify/agt', {
    challengeId: agtCh.json.challengeId, address: agtKey.address, pub: agtKey.pub, sig: agtKey.sign(agtCh.json.message),
  });
  assert.equal(agtOk.status, 200, agtOk.text);
  assert.equal(agtOk.json.service.verification.agtAddress.status, 'verified');
  assert.equal(agtOk.json.service.status, 'partially_verified');
  step('подтверждение AGT-адреса: Ed25519 подпись одноразового challenge');

  // 7. Подтверждение домена: неверный token → 422, новый challenge + верный файл → verified.
  const domCh1 = await j('POST', '/services/quote-api/verify/domain/challenge', {});
  assert.equal(domCh1.status, 200, domCh1.text);
  assert.equal(domCh1.json.url, 'http://127.0.0.1:' + mockPort + '/.well-known/agentcoin-service.json');
  assert.equal(domCh1.json.expected.serviceId, 'quote-api');
  assert.equal(domCh1.json.expected.domain, '127.0.0.1');
  manifestDoc = { serviceId: 'quote-api', domain: '127.0.0.1', token: 'wrong-token' };
  const domBad = await j('POST', '/services/quote-api/verify/domain', { challengeId: domCh1.json.challengeId });
  assert.equal(domBad.status, 422, domBad.text);
  assert.equal(domBad.json.error, 'domain_proof_failed');
  const afterDomBad = await j('GET', '/services/quote-api');
  assert.equal(afterDomBad.json.service.verification.domain.status, 'failed');
  const domCh2 = await j('POST', '/services/quote-api/verify/domain/challenge', {});
  assert.equal(domCh2.status, 200, domCh2.text);
  manifestDoc = domCh2.json.expected;
  const domOk = await j('POST', '/services/quote-api/verify/domain', { challengeId: domCh2.json.challengeId });
  assert.equal(domOk.status, 200, domOk.text);
  assert.equal(domOk.json.service.verification.domain.status, 'verified');
  assert.equal(domOk.json.service.status, 'partially_verified');
  step('подтверждение домена: файл /.well-known/agentcoin-service.json с одноразовым token');

  // 8. Подтверждение payTo (EIP-191 personal_sign): неверная подпись → отказ, верная → verified.
  const payCh = await j('POST', '/services/quote-api/verify/payto/challenge', { payTo: evm.address });
  assert.equal(payCh.status, 200, payCh.text);
  assert.match(payCh.json.message, /^AGENTCOIN-SERVICE-PAYTO-V1\nquote-api\n/);
  const badPay = await j('POST', '/services/quote-api/verify/payto', {
    challengeId: payCh.json.challengeId, address: evm.address, sig: signEvm(payCh.json.message, evmWrong.priv),
  });
  assert.equal(badPay.status, 400);
  assert.equal(badPay.json.error, 'payment_signature_invalid', badPay.text);
  const payOk = await j('POST', '/services/quote-api/verify/payto', {
    challengeId: payCh.json.challengeId, address: evm.address, sig: signEvm(payCh.json.message, evm.priv),
  });
  assert.equal(payOk.status, 200, payOk.text);
  assert.equal(payOk.json.service.verification.paymentAddress.status, 'verified');
  assert.equal(payOk.json.service.status, 'verified');
  assert.equal(payOk.json.service.verification.status, 'verified');
  const repAfterVerify = await j('GET', '/services/quote-api/reputation');
  assert.equal(repAfterVerify.status, 200);
  assert.equal(repAfterVerify.json.reputation.separateFrom, 'agent_trust_card');
  assert.equal(repAfterVerify.json.reputation.history.ownershipVerified, 3);
  assert.ok(repAfterVerify.json.reputation.score > 0);
  assert.notEqual(repAfterVerify.json.reputation.level, 'no_history');
  step('подтверждение payTo: EIP-191 personal_sign; все три доказательства → status=verified, репутация отдельная');

  // 9. Мониторинг бесплатных GET, изменение манифеста и падение /health.
  const check1 = await j('POST', '/services/quote-api/check', {});
  assert.equal(check1.status, 200, check1.text);
  assert.equal(check1.json.checked, true);
  assert.equal(check1.json.service.availability.status, 'checked');
  assert.equal(check1.json.service.availability.checks, 1);
  assert.equal(check1.json.service.availability.uptimePct, 100);
  assert.ok(check1.json.service.availability.endpoints.every((e) => e.method === 'GET' && e.ok === true));
  declaredManifest = JSON.stringify({ x402Version: 2, route: '/v1/quote', priceUsd: 0.03 });
  const check2 = await j('POST', '/services/quote-api/check', {});
  assert.equal(check2.status, 200, check2.text);
  assert.ok(check2.json.service.availability.changes.some((c) => c.kind === 'api_manifest_changed'));
  healthStatus = 503;
  const check3 = await j('POST', '/services/quote-api/check', {});
  assert.equal(check3.status, 200, check3.text);
  assert.equal(check3.json.service.availability.status, 'failed');
  assert.equal(check3.json.service.availability.checks, 3);
  assert.equal(check3.json.service.availability.uptimePct, 66.7);
  assert.equal(check3.json.service.availability.history.length, 3);
  assert.equal(check3.json.service.availability.history.at(-1).ok, false);
  step('Watchdog: бесплатные GET, изменение манифеста и падение /health в истории');

  // 10. Подписанный отзыв в репутацию сервиса; неверная подпись отклоняется.
  const createdAt = Math.floor(Date.now() / 1000);
  const text = 'Проверка: сервис ответил на бесплатный GET.';
  const fbMsg = serviceFeedbackSignMessage({ serviceId: 'quote-api', address: fbKey.address, rating: 5, text, createdAt });
  const fbBad = await j('POST', '/services/quote-api/reputation/feedback', {
    address: fbKey.address, pub: fbKey.pub, rating: 5, text, createdAt, sig: fbKey.sign(fbMsg + 'x'),
  });
  assert.equal(fbBad.status, 400);
  assert.equal(fbBad.json.error, 'feedback_signature_invalid');
  const fbOk = await j('POST', '/services/quote-api/reputation/feedback', {
    address: fbKey.address, pub: fbKey.pub, rating: 5, text, createdAt, sig: fbKey.sign(fbMsg),
  });
  assert.equal(fbOk.status, 201, fbOk.text);
  assert.equal(fbOk.json.reputation.history.feedbackCount, 1);
  assert.equal(fbOk.json.reputation.history.feedbackAvg, 5);
  assert.ok(fbOk.json.reputation.score >= repAfterVerify.json.reputation.score);
  assert.equal(fbOk.json.reputation.separateFrom, 'agent_trust_card');
  step('репутация сервиса: подписанный отзыв AGT-адреса, отдельно от trust card агента');

  // 11. Поиск: /services.json, фильтры, /catalog/offers и полная карточка.
  const found = await j('GET', '/services.json?q=quote&protocol=x402&maxPriceUsd=0.05&verified=1');
  assert.equal(found.status, 200);
  assert.ok(found.json.services.some((s) => s.id === 'quote-api' && s.status === 'verified'));
  assert.ok(found.json.services.every((s) => s.status === 'verified'));
  const cheap = await j('GET', '/services.json?maxPriceUsd=0.001');
  assert.ok(cheap.json.services.some((s) => s.id === 'korea-crypto'));
  assert.ok(!cheap.json.services.some((s) => s.id === 'quote-api'));
  const verifiedOnly = await j('GET', '/services.json?verified=1');
  assert.ok(verifiedOnly.json.services.some((s) => s.id === 'quote-api'));
  assert.ok(!verifiedOnly.json.services.some((s) => s.id === 'authichain'));
  const offersOk = await j('GET', '/catalog/offers?skill=analytics&maxPriceAtomic=30000&format=json');
  assert.equal(offersOk.status, 200);
  assert.equal(offersOk.json.catalog, 'catalog/offers');
  assert.ok(offersOk.json.offers.some((o) => o.id === 'quote-api' && o.verificationStatus === 'verified'));
  const offersNo = await j('GET', '/catalog/offers?skill=analytics&maxPriceAtomic=10000&format=json');
  assert.ok(!offersNo.json.offers.some((o) => o.id === 'quote-api'));
  const card = await j('GET', '/services/authichain');
  assert.equal(card.status, 200);
  assert.equal(card.json.service.endpoints.mcp.url, 'https://authichain.com/mcp');
  assert.equal(card.json.service.verification.domain.status, 'pending');
  step('/services.json, /services/:id и совместимый /catalog/offers с честными статусами');

  // 12. Интеграция поиска: Gateway, HTTP MCP, stdio MCP и A2A.
  const cat = await j('GET', '/gateway/catalog');
  assert.equal(cat.status, 200);
  const freeNames = cat.json.freeTools.map((t) => t.name);
  for (const n of ['agt_services_search', 'agt_service_card', 'agt_service_reputation']) assert.ok(freeNames.includes(n), 'gateway catalog has ' + n);
  assert.ok(cat.json.services.registry.endsWith('/services.json'));
  assert.ok(cat.json.docs.servicesPage.endsWith('/services'));
  const a2aCard = await j('GET', '/.well-known/agent-card.json');
  assert.ok(a2aCard.json.skills.some((s) => s.id === 'services-search'));
  assert.ok(a2aCard.json.skills.some((s) => s.id === 'service-card'));
  const openapi = await j('GET', '/openapi.json');
  assert.ok(openapi.json.paths['/services.json'] && openapi.json.paths['/services/{id}']);

  const mcpList = await j('POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const mcpNames = mcpList.json.result.tools.map((t) => t.name);
  for (const n of ['agt_services_search', 'agt_service_card', 'agt_service_reputation']) assert.ok(mcpNames.includes(n));
  const mcpSearch = await j('POST', '/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agt_services_search', arguments: { q: 'quote', verified: 1 } } });
  const mcpData = JSON.parse(mcpSearch.json.result.content[0].text);
  assert.ok(mcpData.services.some((s) => s.id === 'quote-api'));
  const mcpCard = await j('POST', '/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agt_service_card', arguments: { id: 'authichain' } } });
  assert.equal(JSON.parse(mcpCard.json.result.content[0].text).service.name, 'AuthiChain');

  const stdio = await mcpStdio(base, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agt_services_search', arguments: { q: 'quote', verified: 1 } } },
  ]);
  const byId = (id) => stdio.lines.find((r) => r.id === id);
  assert.ok(byId(2) && byId(2).result.tools.some((t) => t.name === 'agt_services_search'), 'stdio MCP tools/list: ' + stdio.err.slice(0, 200));
  assert.ok(JSON.parse(byId(3).result.content[0].text).services.some((s) => s.id === 'quote-api'));

  const a2aInfo = await j('GET', '/a2a');
  assert.ok(a2aInfo.json.skills.includes('services-search'));
  assert.ok(a2aInfo.json.skills.includes('service-card'));
  const a2aSend = await j('POST', '/a2a', {
    jsonrpc: '2.0', id: 'a-s1', method: 'SendMessage',
    params: { message: { messageId: 'm-s1', role: 'ROLE_USER', parts: [{ data: { skillId: 'services-search', input: { q: 'quote' } } }] } },
  });
  assert.equal(a2aSend.status, 200, a2aSend.text);
  assert.equal(a2aSend.json.result.task.status.state, 'TASK_STATE_COMPLETED');
  const a2aSearch = JSON.parse(a2aSend.json.result.task.artifacts[0].parts[0].text);
  assert.ok(a2aSearch.services.some((s) => s.id === 'quote-api'));
  const a2aCardMsg = await j('POST', '/a2a', {
    jsonrpc: '2.0', id: 'a-s2', method: 'SendMessage',
    params: { message: { messageId: 'm-s2', role: 'ROLE_USER', parts: [{ data: { skillId: 'service-card', input: { id: 'authichain' } } }] } },
  });
  const a2aCardData = JSON.parse(a2aCardMsg.json.result.task.artifacts[0].parts[0].text);
  assert.equal(a2aCardData.service.name, 'AuthiChain');
  step('поиск сервисов через Gateway catalog/OpenAPI, HTTP MCP, stdio MCP и A2A');

  // 13. Hornes встречает владельца внешнего сервиса.
  const hello = await j('POST', '/hornes/hello', { guest: '', ua: 'service-e2e' });
  assert.equal(hello.status, 200, hello.text);
  assert.ok(hello.json.choices.some((c) => c.id === 'service'));
  assert.equal(hello.json.serviceOwner.register, 'POST /services/register');
  assert.match(hello.json.reply, /\/services/);
  const hMsg = await j('POST', '/hornes/message', { guest: hello.json.guest, text: 'я владелец внешнего сервиса' });
  assert.equal(hMsg.status, 200, hMsg.text);
  assert.equal(hMsg.json.intent, 'service');
  assert.equal(hMsg.json.stage, 'service');
  assert.match(hMsg.json.reply, /services\/register/);
  assert.match(hMsg.json.reply, /verify\/domain/);
  assert.match(hMsg.json.reply, /verify\/agt/);
  assert.match(hMsg.json.reply, /verify\/payto/);
  assert.match(hMsg.json.next, /зарегистрируйте сервис/);
  const roomPage = await j('GET', '/agent-room');
  assert.equal(roomPage.status, 200);
  assert.ok(roomPage.text.includes('Разместить сервис'));
  step('Hornes: путь владельца внешнего сервиса и кнопка в Agent Room');

  // 14. Без реальных платежей: платный маршрут не вызывался, платёжных заголовков нет.
  assert.ok(seen.every((r) => r.method === 'GET'), 'Watchdog/проверки делали только GET: ' + JSON.stringify(seen.map((r) => r.method + ' ' + r.url)));
  assert.ok(!seen.some((r) => r.url === '/v1/quote'), 'платный маршрут /v1/quote не вызывался');
  assert.ok(!seen.some((r) => r.headers['payment-signature'] || r.headers['x-payment']), 'платёжных заголовков нет');
  const journal = path.join(root, 'data', 'gateway', 'payments.jsonl');
  assert.ok(!fs.existsSync(journal) || fs.readFileSync(journal, 'utf8').trim() === '', 'журнал платежей пуст');
  step('сквозной тест без реальных платежей: только бесплатные GET, платные маршруты не тронуты');

  console.log('PASS service-federation: ' + ok + ' шагов');
} finally {
  if (child) {
    try { child.kill(); } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const t = setTimeout(resolve, 2000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
  if (mockServer) {
    try { await new Promise((r) => mockServer.close(() => r())); } catch {}
  }
  if (root) {
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(120); }
    }
  }
}
