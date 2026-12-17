#!/usr/bin/env node
// avac-access-e2e.mjs — проверка AVAC access API на изолированном presence-сервере.
// Мок ноды отдаёт баланс кошелька; ключи и подписи — настоящие Ed25519.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWallet, addressFromRawPub } from '../core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'ops', 'presence', 'presence-server.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'avac-access-'));
const dataFile = path.join(tmp, 'visits.jsonl');
const accessFile = path.join(tmp, 'avac-access.json');
const auditFile = path.join(tmp, 'avac-audit.jsonl');
const auditHeadFile = path.join(tmp, 'avac-audit.head.json');
const auditSecretFile = path.join(tmp, 'avac-audit-secret.key');

const balances = new Map();
const alertPayloads = [];
const node = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'POST' && req.url === '/alert') {
      try { alertPayloads.push(JSON.parse(rawBody || '{}')); } catch { alertPayloads.push(rawBody); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true}');
    }
    if (req.method !== 'POST' || req.url !== '/balance') { res.writeHead(404); return res.end('{}'); }
    let address = '';
    try { address = JSON.parse(rawBody).address; } catch {}
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, address, balance: balances.get(address) || 0, unit: 'AGT' }));
  });
});
await new Promise(r => node.listen(0, '127.0.0.1', r));
const nodeUrl = `http://127.0.0.1:${node.address().port}`;

const port = 18800 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [SERVER], {
  env: {
    ...process.env,
    PRESENCE_PORT: String(port),
    PRESENCE_HOST: '127.0.0.1',
    PRESENCE_DATA: dataFile,
    AVAC_ACCESS_FILE: accessFile,
    AVAC_AUDIT_FILE: auditFile,
    AVAC_NODE_URL: nodeUrl,
    PRESENCE_PROXY_SECRET: 'test-proxy-secret',
    AVAC_MIN_BALANCE: '10000',
    PRESENCE_MAX_LOG_BYTES: '400',
    AVAC_AUDIT_MAX_BYTES: '3000',
    AVAC_USAGE_FLUSH_MS: '100',
    AVAC_AUTH_FAIL_BURST: '15',
    AVAC_TEMP_BLOCK_SEC: '60',
    AVAC_ALERT_WEBHOOK: nodeUrl + '/alert',
    AVAC_KEY_TTL_DAYS: '90',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childLog = '';
child.stdout.on('data', d => { childLog += d; });
child.stderr.on('data', d => { childLog += d; });

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('presence server not ready: ' + childLog.slice(-500));
}
async function call(method, p, { body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, text, headers: r.headers };
}
function assert(cond, msg) { if (!cond) throw new Error('ASSERT: ' + msg); }
function proof(wallet, label, ts = Date.now(), raw = false) {
  const address = raw ? addressFromRawPub(wallet.rawPub) : wallet.address;
  const pub = raw ? wallet.rawPub : wallet.pub;
  const msg = `AVAC access request\naddress:${address}\nlabel:${label}\nts:${ts}`;
  const signature = crypto.sign(null, Buffer.from(msg, 'utf8'), wallet.privKey).toString('hex');
  return { address, label, pub, ts, signature };
}
function rawWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const rawPub = der.subarray(der.length - 32).toString('hex');
  return { privKey, rawPub, address: addressFromRawPub(rawPub) };
}
function readAuditRaw() {
  const parts = [];
  for (const f of fs.readdirSync(tmp)) {
    if (f.startsWith('avac-audit') && f.endsWith('.jsonl')) parts.push(fs.readFileSync(path.join(tmp, f), 'utf8'));
  }
  return parts.join('\n');
}

try {
  await waitReady();
  const now = Date.now();
  const goldenBearer = (key) => ({ 'x-avac-key': key });
  const viaCaddy = (xff, extra = {}) => ({ 'x-presence-proxy': 'test-proxy-secret', 'x-forwarded-for': xff, ...extra });

  // 1) Bootstrap запрещён для проксированного запроса; первый loopback-ключ — golden.
  let r = await call('POST', '/avac/keys/generate', { body: { label: 'proxied' }, headers: { 'x-forwarded-for': '203.0.113.10' } });
  assert(r.status === 403 && r.data.error === 'golden_bootstrap_forbidden', 'proxied bootstrap must be forbidden');

  r = await call('POST', '/avac/keys/generate', { body: { label: 'owner-golden' } });
  assert(r.status === 201 && r.data.ok && r.data.role === 'golden', 'first key must be golden');
  assert(typeof r.data.key === 'string' && r.data.key.startsWith('avac_gold_'), 'golden key format');
  const goldenKey = r.data.key;
  const goldenId = r.data.id;
  const issuedPlain = [goldenKey];
  assert(r.data.issuedBy === 'bootstrap', 'golden issuedBy bootstrap');
  const saved = JSON.parse(fs.readFileSync(accessFile, 'utf8'));
  assert(saved.keys.length === 1 && saved.keys[0].role === 'golden', 'store has one golden key');
  const rawStore = fs.readFileSync(accessFile, 'utf8');
  assert(!rawStore.includes(goldenKey), 'store must not contain plaintext golden key');
  assert(saved.keys[0].hash === crypto.createHash('sha256').update(goldenKey, 'utf8').digest('hex'), 'store keeps sha256 hash');

  // 2) Кошельки: без подписи нельзя; баланс < 10000 — отказ; = 10000 — ключ.
  const poor = createWallet('poor');
  const almost = createWallet('almost');
  const rich = createWallet('rich');
  balances.set(poor.address, 0);
  balances.set(almost.address, 9999.99);
  balances.set(rich.address, 10000);

  r = await call('POST', '/avac/keys/generate', { body: { address: poor.address, label: 'no-proof' } });
  assert(r.status === 401 && r.data.error === 'wallet_proof_required', 'proof required after golden');

  r = await call('POST', '/avac/keys/generate', { body: proof(poor, 'poor-key') });
  assert(r.status === 403 && r.data.error === 'insufficient_balance' && r.data.balance === 0, 'poor wallet rejected');

  r = await call('POST', '/avac/keys/generate', { body: proof(almost, 'almost-key') });
  assert(r.status === 403 && r.data.error === 'insufficient_balance' && r.data.required === 10000, '9999.99 rejected');

  const richProof = proof(rich, 'rich-key', now);
  r = await call('POST', '/avac/keys/generate', { body: richProof });
  assert(r.status === 201 && r.data.ok && r.data.role === 'api', 'rich wallet gets api key');
  assert(r.data.key.startsWith('avac_api_') && r.data.balance === 10000, 'api key format and balance');
  const apiKey = r.data.key;
  const apiId = r.data.id;
  issuedPlain.push(apiKey);
  assert(!fs.readFileSync(accessFile, 'utf8').includes(apiKey), 'store must not contain plaintext api key');

  r = await call('POST', '/avac/keys/generate', { body: richProof });
  assert(r.status === 409 && r.data.error === 'proof_reused', 'proof replay rejected');

  // 3) Сырой публичный ключ (браузерная схема) тоже поддерживается.
  const raw = rawWallet();
  balances.set(raw.address, 10001);
  r = await call('POST', '/avac/keys/generate', { body: proof(raw, 'raw-key', Date.now(), true) });
  assert(r.status === 201 && r.data.role === 'api' && r.data.address === raw.address, 'raw pub key proof works');
  const rawKey = r.data.key;
  issuedPlain.push(rawKey);

  // 4) Golden — все права: любой ключ любому кошельку без проверки баланса, включая другие golden-ключи.
  r = await call('POST', '/api/presence/avac/keys/generate', { body: { address: rich.address, label: 'by-golden' }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.151') } });
  assert(r.status === 201 && r.data.role === 'api' && r.data.issuedBy === 'golden', 'golden issues api key');
  const goldenIssuedKey = r.data.key;
  issuedPlain.push(goldenIssuedKey);
  r = await call('POST', '/avac/keys/generate', { body: { address: poor.address, label: 'by-golden-poor' }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.152') } });
  assert(r.status === 201 && r.data.role === 'api' && r.data.issuedBy === 'golden' && r.data.address === poor.address, 'golden issues api key without balance check');
  issuedPlain.push(r.data.key);
  r = await call('POST', '/avac/keys/generate', { body: { role: 'golden', label: 'golden-2' }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.153') } });
  assert(r.status === 201 && r.data.role === 'golden' && r.data.issuedBy === 'golden' && r.data.key.startsWith('avac_gold_'), 'golden issues another golden key');
  const golden2Key = r.data.key;
  const golden2Id = r.data.id;
  issuedPlain.push(golden2Key);
  r = await call('POST', '/avac/keys/generate', { body: { role: 'golden', label: 'not-allowed' }, headers: { ...goldenBearer(apiKey), ...viaCaddy('203.0.113.154') } });
  assert(r.status === 403 && r.data.error === 'golden_required', 'api key cannot issue golden key');
  r = await call('POST', '/avac/keys/generate', { body: { role: 'super', label: 'bad-role' }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.153') } });
  assert(r.status === 400 && r.data.error === 'unknown_role', 'unknown role rejected');

  // 5) Проверка ключей и ролей.
  r = await call('GET', '/avac/api/status');
  assert(r.status === 401 && r.data.error === 'key_required', 'no key rejected');
  r = await call('GET', '/avac/api/status', { headers: { authorization: `Bearer ${apiKey}` } });
  assert(r.status === 200 && r.data.role === 'api' && r.data.module.enabled === true, 'api key works via Bearer');
  r = await call('GET', '/avac/api/status', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.role === 'golden', 'golden key works');
  r = await call('GET', '/avac/keys', { headers: goldenBearer(apiKey) });
  assert(r.status === 403 && r.data.error === 'golden_required', 'api key cannot list keys');
  r = await call('GET', '/avac/keys', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.keys.length >= 4, 'golden lists keys');
  const listed = r.data;
  const keyCount = listed.keys.length;
  assert(listed.keys.every(k => !('hash' in k)), 'key list exposes no hashes');
  assert(!JSON.stringify(listed).includes(goldenKey) && !JSON.stringify(listed).includes(apiKey), 'key list exposes no plaintext keys');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.keys.golden === 2 && r.data.module.enabled === true, 'admin status works');
  r = await call('GET', '/avac/admin/audit');
  assert(r.status === 401 && r.data.error === 'key_required', 'audit requires key');
  r = await call('GET', '/avac/admin/audit', { headers: goldenBearer(apiKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'api key without scope cannot read audit');

  // 6) Подключение/отключение AVAC и модерация — только golden.
  r = await call('POST', '/avac/admin/module', { body: { enabled: false }, headers: goldenBearer(apiKey) });
  assert(r.status === 403, 'api key cannot toggle module');
  r = await call('GET', '/avac', { headers: { accept: 'text/plain' } });
  assert(r.status === 200, 'avac initially enabled');
  r = await call('POST', '/avac/admin/module', { body: { enabled: false }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.module.enabled === false, 'golden disables module');
  r = await call('GET', '/avac', { headers: { accept: 'text/plain' } });
  assert(r.status === 503 && r.data.error === 'avac_disabled', 'avac disabled');
  r = await call('GET', '/mini-avac', { headers: { accept: 'text/plain' } });
  assert(r.status === 503 && r.data.error === 'avac_disabled', 'mini-avac disabled');
  r = await call('GET', '/avac/api/status', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.module.enabled === false, 'status reports disabled');
  r = await call('POST', '/avac/admin/module', { body: { enabled: true }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.module.enabled === true, 'golden enables module');
  r = await call('GET', '/avac', { headers: { accept: 'text/plain' } });
  assert(r.status === 200 && r.text.includes('AVAC/1') && r.text.includes('/api/presence/avac/keys/generate'), 'avac enabled and advertises access api');
  const html = await call('GET', '/avac', { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 Chrome/120.0' } });
  assert(html.status === 200 && String(html.data).includes('<!doctype html>') && String(html.data).includes('<pre>'), 'avac browser html');
  assert(String(html.data).includes('id="auditKey"') && String(html.data).includes('type="password"') && String(html.data).includes('/api/presence/avac/admin/audit'), 'avac browser html has golden audit form');
  assert(String(html.data).includes('id="auditAction"') && String(html.data).includes('id="auditQ"') && String(html.data).includes('id="auditVerify"') && String(html.data).includes('id="auditDownload"') && String(html.data).includes('id="auditMore"') && String(html.data).includes('/api/presence/avac/admin/audit/verify'), 'avac browser html has filter, search, verify and download');
  assert(!String(html.data).includes(goldenKey) && !String(html.data).includes(apiKey), 'avac html exposes no keys');

  r = await call('POST', '/avac/admin/moderate', { body: { action: 'ban_visitor', id: 'modguest' }, headers: goldenBearer(apiKey) });
  assert(r.status === 403, 'api key cannot moderate');
  r = await call('POST', '/api/presence/beat', { body: { id: 'modguest', page: '/' }, headers: viaCaddy('198.51.100.77') });
  assert(r.status === 200 && r.data.ok, 'guest beat before ban');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'ban_visitor', id: 'modguest' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.action === 'ban_visitor', 'golden bans visitor');
  r = await call('POST', '/api/presence/beat', { body: { id: 'modguest', page: '/' }, headers: viaCaddy('198.51.100.77') });
  assert(r.status === 403 && r.data.error === 'blocked', 'banned visitor blocked');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'unban_visitor', id: 'modguest' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200, 'golden unbans visitor');
  r = await call('POST', '/api/presence/beat', { body: { id: 'modguest', page: '/' }, headers: viaCaddy('198.51.100.77') });
  assert(r.status === 200 && r.data.ok, 'unbanned visitor beats again');

  r = await call('POST', '/api/presence/beat', { body: { id: 'ipguest', page: '/' }, headers: viaCaddy('203.0.113.55') });
  assert(r.status === 200, 'ip guest beat before ban');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'ban_ip', ip: '203.0.113.55' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.blockedIps >= 1, 'golden bans ip');
  r = await call('POST', '/api/presence/beat', { body: { id: 'ipguest2', page: '/' }, headers: viaCaddy('203.0.113.55') });
  assert(r.status === 403 && r.data.error === 'blocked', 'banned ip blocked');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'unban_ip', ip: '203.0.113.55' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200, 'golden unbans ip');
  r = await call('POST', '/api/presence/beat', { body: { id: 'ipguest2', page: '/' }, headers: viaCaddy('203.0.113.55') });
  assert(r.status === 200 && r.data.ok, 'unbanned ip beats again');

  r = await call('POST', '/api/presence/beat', { body: { id: 'rmguest', page: '/' }, headers: viaCaddy('198.51.100.88') });
  assert(r.status === 200, 'remove guest beat');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'remove_visitor', id: 'rmguest' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.removed === true, 'golden removes visitor');

  // 7) Отзыв ключа; golden-ключ тоже можно отозвать.
  r = await call('POST', '/avac/keys/revoke', { body: { id: apiId }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.revoked.active === false, 'golden revokes api key');
  r = await call('GET', '/avac/api/status', { headers: goldenBearer(apiKey) });
  assert(r.status === 401, 'revoked api key rejected');
  r = await call('POST', '/avac/keys/revoke', { body: { id: golden2Id }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.revoked.active === false && r.data.revoked.role === 'golden', 'golden revokes another golden key');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(golden2Key) });
  assert(r.status === 401, 'revoked golden key rejected');

  // 8) Старые маршруты и presence не сломаны.
  r = await call('GET', '/api/presence/summary');
  assert(r.status === 200 && r.data.ok && typeof r.data.online.total === 'number', 'presence summary via public alias');
  r = await call('GET', '/presence/summary');
  assert(r.status === 200 && r.data.ok, 'presence summary old alias');
  r = await call('GET', '/visitors');
  assert(r.status === 404, 'removed alias stays removed');
  r = await call('POST', '/presence/beat', { body: { id: 'human1', page: '/', title: 'Home' }, headers: viaCaddy('198.51.100.2', { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0' }) });
  assert(r.status === 200 && r.data.kind === 'human', 'human guest beat');
  r = await call('POST', '/api/presence/beat', { body: { id: 'big', page: '/' + 'x'.repeat(3000) }, headers: viaCaddy('198.51.100.3') });
  assert(r.status === 413, 'oversized body rejected');
  r = await call('GET', '/api/presence/avac/api/status', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.role === 'golden', 'presence-prefixed avac alias works');

  // 9) Журнал действий: кто, что, когда; без самих ключей.
  assert(fs.existsSync(auditFile), 'audit file exists');
  r = await call('GET', '/avac/admin/audit?limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok && Array.isArray(r.data.entries), 'golden reads audit');
  const entries = r.data.entries;
  const actions = entries.map(e => e.action);
  for (const a of ['key.generate', 'key.revoke', 'module.disable', 'module.enable', 'moderation.ban_visitor', 'moderation.unban_visitor', 'moderation.ban_ip', 'moderation.unban_ip', 'moderation.remove_visitor']) {
    assert(actions.includes(a), 'audit has ' + a);
  }
  assert(actions.filter(a => a === 'key.generate').length === 6, 'six key.generate events');
  assert(entries.every(e => typeof e.ts === 'number' && typeof e.time === 'string' && e.actor && typeof e.target === 'object'), 'audit entry shape');
  const goldenGen = entries.find(e => e.action === 'key.generate' && e.actorRole === 'bootstrap');
  assert(goldenGen && goldenGen.actor === 'bootstrap:loopback' && goldenGen.target.keyId === goldenId && goldenGen.target.role === 'golden', 'audit golden bootstrap');
  const walletGen = entries.find(e => e.action === 'key.generate' && e.actor === 'wallet:' + rich.address);
  assert(walletGen && walletGen.target.keyId === apiId && walletGen.details.balance === 10000, 'audit wallet issuance');
  const goldGen = entries.find(e => e.action === 'key.generate' && e.actor === 'golden:' + goldenId);
  assert(goldGen && goldGen.target.address === rich.address && goldGen.actorKeyId === goldenId, 'audit golden issuance');
  const revoke = entries.find(e => e.action === 'key.revoke');
  assert(revoke && revoke.target.keyId === apiId && revoke.actor === 'golden:' + goldenId, 'audit revoke');
  const banVisitor = entries.find(e => e.action === 'moderation.ban_visitor' && e.target.id === 'modguest');
  assert(banVisitor && banVisitor.actor === 'golden:' + goldenId && banVisitor.actorRole === 'golden', 'audit ban visitor');
  const banIp = entries.find(e => e.action === 'moderation.ban_ip');
  assert(banIp && banIp.target.ipMasked === '203.0.113.x', 'audit masks target ip');
  const auditRaw = readAuditRaw();
  assert(auditRaw.split('\n').filter(Boolean).length === entries.length, 'audit file and archives match endpoint');
  assert(issuedPlain.every(k => !auditRaw.includes(k)), 'audit must not contain plaintext keys');
  assert(!entries.some(e => JSON.stringify(e).includes(goldenKey) || JSON.stringify(e).includes(apiKey)), 'audit entries expose no keys');
  assert(entries.every(e => !('key' in e) && !('signature' in e)), 'audit entries have no secret fields');
  assert(entries.every(e => typeof e.hash === 'string' && typeof e.prevHash === 'string'), 'audit entries carry chain hash');
  r = await call('GET', '/avac/admin/audit?action=moderation.ban_visitor&limit=10', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.length >= 1 && r.data.entries.every(e => e.action === 'moderation.ban_visitor'), 'audit action filter');

  // 10) IP из X-Forwarded-For — только от Caddy (loopback + секрет прокси), последний hop.
  const readVisits = () => fs.readFileSync(dataFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  async function beatAndIp(id, headers) {
    const res = await call('POST', '/api/presence/beat', { body: { id, page: '/' }, headers });
    assert(res.status === 200 && res.data.ok, 'beat ok: ' + id);
    await new Promise(res => setTimeout(res, 150));
    const ev = readVisits().find(e => e.id === id);
    return ev && ev.ip;
  }
  assert(await beatAndIp('spoofdirect', { 'x-forwarded-for': '203.0.113.123' }) === '127.0.0.x', 'direct forged xff ignored');
  assert(await beatAndIp('spoofwrong', { 'x-forwarded-for': '203.0.113.124', 'x-presence-proxy': 'wrong' }) === '127.0.0.x', 'wrong proxy secret ignored');
  assert(await beatAndIp('viacaddy', viaCaddy('198.51.100.9, 203.0.113.125')) === '203.0.113.x', 'caddy xff last hop used');

  r = await call('POST', '/avac/admin/module', { body: { enabled: true }, headers: { ...goldenBearer(goldenKey), 'x-forwarded-for': '203.0.113.201' } });
  assert(r.status === 200, 'direct module audit event');
  let modEntries = (await call('GET', '/avac/admin/audit?action=module.enable&limit=500', { headers: goldenBearer(goldenKey) })).data.entries;
  assert(modEntries.length >= 1 && modEntries[modEntries.length - 1].ip === '127.0.0.x', 'direct forged header does not spoof audit ip: ' + JSON.stringify(modEntries[modEntries.length - 1]));
  r = await call('POST', '/avac/admin/module', { body: { enabled: true }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('198.51.100.9, 203.0.113.202') } });
  assert(r.status === 200, 'proxied module audit event');
  modEntries = (await call('GET', '/avac/admin/audit?action=module.enable&limit=500', { headers: goldenBearer(goldenKey) })).data.entries;
  assert(modEntries[modEntries.length - 1].ip === '203.0.113.x', 'caddy audit ip is last hop: ' + JSON.stringify(modEntries[modEntries.length - 1]));
  assert(!fs.readFileSync(auditFile, 'utf8').includes('198.51.100.9'), 'spoofed first hop not stored');

  // 11) Неудачные попытки входа и отказы по ключам — в журнал, без ключей, IP маскирован.
  const badKey = 'avac_api_' + 'f'.repeat(64);
  r = await call('GET', '/avac/api/status', { headers: { authorization: `Bearer ${badKey}` } });
  assert(r.status === 401 && r.data.error === 'key_required', 'unknown key rejected');
  r = await call('POST', '/avac/keys/generate', { body: { address: rich.address, label: 'bad-key-generate' }, headers: { ...viaCaddy('203.0.113.150'), 'x-avac-key': badKey } });
  assert(r.status === 401 && r.data.error === 'wallet_proof_required', 'generate with unknown key rejected');
  r = await call('GET', '/avac/admin/audit?limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok, 'golden reads full audit');
  let allAudit = r.data.entries;
  const failedAll = allAudit.filter(e => e.action === 'auth.failed');
  const deniedAll = allAudit.filter(e => e.action === 'key.denied');
  assert(failedAll.length >= 5, 'auth.failed events recorded: ' + failedAll.length);
  assert(deniedAll.length >= 4, 'key.denied events recorded: ' + deniedAll.length);
  const failReasons = new Set(failedAll.map(e => e.details && e.details.reason));
  for (const rs of ['missing_key', 'unknown_key', 'revoked_key', 'invalid_key']) assert(failReasons.has(rs), 'auth.failed reason ' + rs);
  assert(failedAll.every(e => e.actor === 'anonymous' && typeof e.ip === 'string' && /\.x$/.test(e.ip) && e.target && e.target.type === 'avac_api'), 'auth.failed entry shape');
  assert(deniedAll.every(e => e.actor === 'api:' + e.actorKeyId && e.actorRole === 'api' && (e.details.reason === 'golden_required' || e.details.reason === 'scope_required') && /\.x$/.test(e.ip)), 'key.denied entry shape');
  assert(deniedAll.some(e => e.details && e.target && e.target.path && e.target.path.startsWith('/')), 'key.denied target path');

  // Поддельный XFF в неудачном входе: напрямую — loopback, через Caddy — последний hop.
  r = await call('GET', '/avac/api/status', { headers: { 'x-forwarded-for': '203.0.113.210' } });
  assert(r.status === 401, 'direct forged failed auth');
  r = await call('GET', '/avac/admin/audit?action=auth.failed&limit=500', { headers: goldenBearer(goldenKey) });
  let failedLast = r.data.entries[r.data.entries.length - 1];
  assert(failedLast && failedLast.ip === '127.0.0.x', 'failed auth direct ip is loopback: ' + JSON.stringify(failedLast && failedLast.ip));
  r = await call('GET', '/avac/api/status', { headers: viaCaddy('198.51.100.9, 203.0.113.211') });
  assert(r.status === 401, 'proxied failed auth');
  r = await call('GET', '/avac/admin/audit?action=auth.failed&limit=500', { headers: goldenBearer(goldenKey) });
  failedLast = r.data.entries[r.data.entries.length - 1];
  assert(failedLast && failedLast.ip === '203.0.113.x', 'failed auth caddy ip is last hop: ' + JSON.stringify(failedLast && failedLast.ip));

  const auditRaw3 = readAuditRaw();
  assert(!auditRaw3.includes(badKey), 'audit has no presented unknown key');
  assert(issuedPlain.every(k => !auditRaw3.includes(k)), 'audit still has no plaintext keys');
  assert(!failedLast.target || !JSON.stringify(failedLast).includes(badKey), 'failed auth entry has no key');

  // 12) Последний активный golden защищён от отзыва; дополнительные golden можно создавать и отзывать.
  r = await call('POST', '/avac/keys/revoke', { body: { id: goldenId }, headers: goldenBearer(goldenKey) });
  assert(r.status === 409 && r.data.error === 'last_golden_protected', 'last active golden protected from revoke');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.keys.golden === 2 && r.data.module.enabled === true, 'golden works after protected revoke attempt');
  r = await call('POST', '/avac/keys/generate', { body: { role: 'golden', label: 'golden-3' }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.155') } });
  assert(r.status === 201 && r.data.role === 'golden' && r.data.issuedBy === 'golden', 'golden issues golden-3 while one golden active');
  const golden3Key = r.data.key;
  const golden3Id = r.data.id;
  issuedPlain.push(golden3Key);
  r = await call('POST', '/avac/keys/revoke', { body: { id: golden3Id }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.revoked.active === false && r.data.revoked.role === 'golden', 'additional golden can be revoked');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(golden3Key) });
  assert(r.status === 401, 'revoked additional golden rejected');
  r = await call('POST', '/avac/keys/revoke', { body: { id: goldenId }, headers: goldenBearer(goldenKey) });
  assert(r.status === 409 && r.data.error === 'last_golden_protected', 'last golden still protected after extra golden revoked');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.module.enabled === true && r.data.keys.active >= 1, 'last golden still works');
  r = await call('GET', '/avac/admin/audit?action=key.revoke&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.target.keyId === golden2Id && e.target.role === 'golden') && r.data.entries.some(e => e.target.keyId === golden3Id && e.target.role === 'golden'), 'audit has golden revokes');
  assert(!r.data.entries.some(e => e.target.keyId === goldenId), 'blocked last golden revoke is not audited');

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // 13) Области прав API-ключей: moderator, auditor, readonly; wallet не может просить scopes.
  r = await call('POST', '/avac/keys/generate', { body: { address: rich.address, label: 'mod-key', scopes: ['moderator'] }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.160') } });
  assert(r.status === 201 && r.data.role === 'api' && r.data.scopes.includes('moderator') && r.data.expiresAt > Date.now(), 'golden issues moderator key with ttl');
  const modKey = r.data.key;
  r = await call('POST', '/avac/keys/generate', { body: { address: rich.address, label: 'auditor-key', scopes: ['auditor'] }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.161') } });
  assert(r.status === 201 && r.data.scopes.includes('auditor'), 'golden issues auditor key');
  const auditorKey = r.data.key;
  r = await call('POST', '/avac/keys/generate', { body: { address: rich.address, label: 'readonly-key', scopes: ['readonly'] }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.162') } });
  assert(r.status === 201 && r.data.scopes.includes('readonly'), 'golden issues readonly key');
  const readonlyKey = r.data.key;
  r = await call('POST', '/avac/keys/generate', { body: { address: rich.address, label: 'bad', scopes: ['super'] }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.163') } });
  assert(r.status === 400 && r.data.error === 'bad_scopes', 'unknown scope rejected');
  r = await call('POST', '/avac/keys/generate', { body: { ...proof(poor, 'scope-denied'), scopes: ['auditor'] }, headers: viaCaddy('203.0.113.164') });
  assert(r.status === 403 && r.data.error === 'golden_required', 'wallet cannot request scopes');

  r = await call('POST', '/avac/admin/moderate', { body: { action: 'remove_visitor', id: 'ghost' }, headers: goldenBearer(modKey) });
  assert(r.status === 200 && r.data.ok && r.data.removed === false, 'moderator scope can moderate');
  r = await call('GET', '/avac/admin/bans', { headers: goldenBearer(modKey) });
  assert(r.status === 200 && r.data.ok && Array.isArray(r.data.ips), 'moderator scope reads bans');
  r = await call('GET', '/avac/admin/audit', { headers: goldenBearer(modKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'moderator cannot read audit');
  r = await call('GET', '/avac/admin/metrics', { headers: goldenBearer(modKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'moderator cannot read metrics');

  r = await call('GET', '/avac/admin/audit?limit=5', { headers: goldenBearer(auditorKey) });
  assert(r.status === 200 && r.data.ok && Array.isArray(r.data.entries), 'auditor scope reads audit');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(auditorKey) });
  assert(r.status === 200 && r.data.ok === true && r.data.head.length === 64, 'auditor scope verifies audit');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'remove_visitor', id: 'ghost' }, headers: goldenBearer(auditorKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'auditor cannot moderate');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(auditorKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'auditor cannot read admin status');

  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(readonlyKey) });
  assert(r.status === 200 && r.data.ok && r.data.keys.goldenActive === 1, 'readonly scope reads admin status');
  r = await call('GET', '/avac/admin/metrics', { headers: goldenBearer(readonlyKey) });
  assert(r.status === 200 && r.data.ok && r.data.keys && r.data.security && r.data.audit, 'readonly scope reads metrics');
  r = await call('GET', '/avac/admin/audit', { headers: goldenBearer(readonlyKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'readonly cannot read audit');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'remove_visitor', id: 'ghost' }, headers: goldenBearer(readonlyKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'readonly cannot moderate');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(goldenIssuedKey) });
  assert(r.status === 403 && r.data.error === 'scope_required', 'api key without scopes cannot read admin status');

  // 14) Срок жизни ключей: TTL, продление, авто-отзыв, сохранение lastUsedAt.
  r = await call('POST', '/avac/keys/generate', { body: { address: rich.address, label: 'ttl-key', ttlSec: 1 }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.165') } });
  assert(r.status === 201 && r.data.expiresAt > Date.now(), 'golden issues key with ttl');
  const expKey = r.data.key;
  const expId = r.data.id;
  const firstExpiry = r.data.expiresAt;
  r = await call('POST', '/avac/keys/renew', { body: { id: expId, ttlSec: 60 }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok && r.data.expiresAt > firstExpiry, 'golden renews key ttl');
  r = await call('GET', '/avac/api/status', { headers: goldenBearer(expKey) });
  assert(r.status === 200 && r.data.ok, 'renewed key works');
  await sleep(300);
  const storeAfterUse = JSON.parse(fs.readFileSync(accessFile, 'utf8'));
  assert(storeAfterUse.keys.find(k => k.id === expId).lastUsedAt > 0, 'lastUsedAt persisted to access store');
  r = await call('POST', '/avac/keys/generate', { body: { address: poor.address, label: 'ttl-expire', ttlSec: 1 }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.166') } });
  assert(r.status === 201 && r.data.role === 'api', 'golden issues short ttl key');
  const expKey2 = r.data.key;
  const expId2 = r.data.id;
  await sleep(1300);
  r = await call('GET', '/avac/api/status', { headers: goldenBearer(expKey2) });
  assert(r.status === 401 && r.data.error === 'key_required', 'expired key rejected');
  r = await call('GET', '/avac/keys', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && (() => { const k = r.data.keys.find(x => x.id === expId2); return k && k.active === false && k.expired === true; })(), 'expired key auto-revoked');
  r = await call('GET', '/avac/admin/audit?action=key.expire&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.target.keyId === expId2), 'audit has key.expire');
  r = await call('GET', '/avac/admin/audit?action=auth.failed&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.details.reason === 'expired_key' && e.target.path === '/avac/api/status'), 'audit has auth.failed expired_key');
  r = await call('POST', '/avac/keys/renew', { body: { id: expId2, ttlSec: 60 }, headers: goldenBearer(goldenKey) });
  assert(r.status === 409 && r.data.error === 'key_inactive', 'cannot renew expired key');

  // 15) Кабинет кошелька: свои ключи и отзыв своего API-ключа по подписи.
  r = await call('POST', '/avac/keys/generate', { body: proof(raw, 'self-key', Date.now(), true), headers: viaCaddy('203.0.113.167') });
  assert(r.status === 201 && r.data.role === 'api' && r.data.address === raw.address, 'wallet issues own api key');
  const selfKey = r.data.key;
  const selfId = r.data.id;
  r = await call('POST', '/avac/keys/mine', { body: proof(raw, 'my-keys', Date.now(), true) });
  assert(r.status === 200 && r.data.ok && r.data.keys.some(k => k.id === selfId) && r.data.keys.every(k => !('hash' in k) && !('key' in k)), 'wallet lists own keys by proof');
  const rawKeyId = r.data.keys.find(k => k.label === 'raw-key').id;
  r = await call('POST', '/avac/keys/revoke', { body: { ...proof(almost, 'steal', Date.now()), id: rawKeyId } });
  assert(r.status === 404 && r.data.error === 'key_not_found', 'wallet cannot revoke foreign key');
  r = await call('POST', '/avac/keys/revoke', { body: { ...proof(raw, 'revoke-self', Date.now(), true), id: selfId } });
  assert(r.status === 200 && r.data.ok && r.data.revoked.active === false, 'wallet revokes own api key by proof');
  r = await call('GET', '/avac/api/status', { headers: goldenBearer(selfKey) });
  assert(r.status === 401, 'self-revoked key rejected');
  r = await call('GET', '/avac/admin/audit?action=key.revoke&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.target.keyId === selfId && e.actor === 'wallet:' + raw.address), 'audit has wallet self-revoke');

  // 16) Модерация: список банов, временный бан, IPv6 /64.
  r = await call('POST', '/api/presence/beat', { body: { id: 'tempguest', page: '/' }, headers: viaCaddy('198.51.100.201') });
  assert(r.status === 200, 'temp guest beat');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'ban_visitor', id: 'tempguest', durationSec: 1, reason: 'temp-test' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok, 'temporary visitor ban');
  r = await call('GET', '/avac/admin/bans', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok && r.data.visitors.some(v => v.id === 'tempguest' && v.until > Date.now() && v.reason === 'temp-test'), 'bans list shows temporary visitor ban');
  r = await call('POST', '/api/presence/beat', { body: { id: 'tempguest', page: '/' }, headers: viaCaddy('198.51.100.201') });
  assert(r.status === 403 && r.data.error === 'blocked', 'temporary ban blocks visitor');
  await sleep(1300);
  r = await call('POST', '/api/presence/beat', { body: { id: 'tempguest', page: '/' }, headers: viaCaddy('198.51.100.201') });
  assert(r.status === 200 && r.data.ok, 'expired temporary ban no longer blocks');
  r = await call('GET', '/avac/admin/bans', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && !r.data.visitors.some(v => v.id === 'tempguest'), 'expired ban removed from list');
  r = await call('GET', '/avac/admin/audit?action=moderation.ban_expired&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.target.id === 'tempguest'), 'audit has ban_expired');

  r = await call('POST', '/api/presence/beat', { body: { id: 'v6a', page: '/' }, headers: viaCaddy('2001:db8:1:2::5') });
  assert(r.status === 200, 'ipv6 guest beat');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'ban_ip', ip: '2001:db8:1:2::5', reason: 'v6' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok, 'ipv6 ban accepted');
  r = await call('POST', '/api/presence/beat', { body: { id: 'v6b', page: '/' }, headers: viaCaddy('2001:db8:1:2:abcd::9') });
  assert(r.status === 403 && r.data.error === 'blocked', 'ipv6 /64 ban blocks neighbor address');
  r = await call('POST', '/api/presence/beat', { body: { id: 'v6c', page: '/' }, headers: viaCaddy('2001:db8:1:3::5') });
  assert(r.status === 200 && r.data.ok, 'other ipv6 /64 not blocked');
  r = await call('GET', '/avac/admin/bans', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ips.some(x => x.ipKey === '2001:db8:1:2::/64' && x.ipMasked === '2001:db8:1:2:x' && x.reason === 'v6'), 'bans list shows ipv6 /64');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'unban_ip', ip: '2001:db8:1:2:abcd::9' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok, 'unban ipv6 /64 by another address in group');
  r = await call('POST', '/api/presence/beat', { body: { id: 'v6d', page: '/' }, headers: viaCaddy('2001:db8:1:2:abcd::9') });
  assert(r.status === 200 && r.data.ok, 'ipv6 neighbor works after unban');
  r = await call('POST', '/avac/admin/moderate', { body: { action: 'ban_ip', ip: 'not-an-ip' }, headers: goldenBearer(goldenKey) });
  assert(r.status === 400 && r.data.error === 'invalid_ip', 'invalid ip rejected');

  // 17) Серия auth.failed: security.alert, временная блокировка IP, webhook.
  for (let i = 0; i < 15; i++) {
    r = await call('GET', '/avac/api/status', { headers: viaCaddy('203.0.113.222') });
    assert(r.status === 401 && r.data.error === 'key_required', 'burst failure #' + (i + 1));
  }
  r = await call('GET', '/avac/api/status', { headers: viaCaddy('203.0.113.222') });
  assert(r.status === 429 && r.data.error === 'temporarily_blocked' && r.data.retryAfterSec > 0, 'burst ip temporarily blocked');
  await sleep(250);
  assert(alertPayloads.some(p => p && p.event === 'security.alert' && p.ip === '203.0.113.x' && p.failures === 15 && p.blockedSec === 60), 'alert webhook delivered');
  r = await call('GET', '/avac/admin/audit?action=security.alert&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.target.ipMasked === '203.0.113.x' && e.details.reason === 'auth_failed_burst' && e.details.failures === 15), 'audit has security.alert');
  r = await call('GET', '/avac/admin/audit?q=auth_failed_burst&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.length >= 1 && r.data.entries.every(e => JSON.stringify(e).includes('auth_failed_burst')), 'audit search q works');
  r = await call('GET', '/avac/api/status', { headers: viaCaddy('203.0.113.223') });
  assert(r.status === 401, 'other ip not temporarily blocked');
  r = await call('GET', '/avac/admin/metrics', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.security.tempBlockedIps >= 1 && r.data.security.alerts >= 1 && r.data.bans.visitors >= 0, 'metrics report security state');

  // 18) Целостность журнала: HMAC-цепочка, архив ротации, чекпоинт, обнаружение подмены.
  const archiveFiles = fs.readdirSync(tmp).filter(f => /^avac-audit-archive-\d+-\d+\.jsonl$/.test(f));
  assert(archiveFiles.length >= 1, 'audit rotation keeps dated archives');
  assert(fs.existsSync(auditSecretFile) && fs.readFileSync(auditSecretFile, 'utf8').trim().length >= 32, 'audit hmac secret persisted');
  assert(fs.existsSync(auditHeadFile), 'audit checkpoint persisted');
  r = await call('GET', '/avac/admin/audit?limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.length >= 1 && r.data.entries.every(e => e.alg === 'hmac-sha256' && typeof e.hash === 'string'), 'audit entries signed with hmac');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok === true && r.data.alg === 'hmac-sha256' && r.data.verified > 20 && r.data.head.length === 64 && r.data.archives >= 1, 'signed audit chain verifies across archives: ' + JSON.stringify(r.data));
  const currentAudit = fs.readFileSync(auditFile, 'utf8');
  const curLines = currentAudit.split('\n').filter(Boolean);
  assert(curLines.length >= 1, 'current audit file has entries');
  const tampered = curLines.map((line, i) => {
    if (i !== curLines.length - 1) return line;
    const e = JSON.parse(line); e.actor = 'tampered'; return JSON.stringify(e);
  }).join('\n') + '\n';
  fs.writeFileSync(auditFile, tampered, 'utf8');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok === false && r.data.error === 'audit_chain_broken' && r.data.reason === 'hash_mismatch', 'tampered audit detected');
  fs.writeFileSync(auditFile, currentAudit, 'utf8');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok === true, 'restored audit verifies again');

  // Подделка с пересчётом обычного SHA-256 (без секрета) должна отвергаться.
  const forged = curLines.map((line, i) => {
    if (i !== curLines.length - 1) return line;
    const e = JSON.parse(line); e.actor = 'forged';
    const { hash, ...rest } = e;
    e.hash = crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
    return JSON.stringify(e);
  }).join('\n') + '\n';
  fs.writeFileSync(auditFile, forged, 'utf8');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok === false && r.data.error === 'audit_chain_broken' && r.data.reason === 'hash_mismatch', 'recomputed plain hash rejected');
  fs.writeFileSync(auditFile, currentAudit, 'utf8');
  // Обрезка хвоста журнала должна отвергаться по подписанному чекпоинту.
  fs.writeFileSync(auditFile, curLines.slice(0, -1).join('\n') + (curLines.length > 1 ? '\n' : ''), 'utf8');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok === false && r.data.error === 'audit_chain_broken', 'truncated audit rejected by checkpoint: ' + JSON.stringify(r.data));
  fs.writeFileSync(auditFile, currentAudit, 'utf8');
  // Подмена чекпоинта без секрета должна отвергаться.
  const cpOrig = fs.readFileSync(auditHeadFile, 'utf8');
  const cp = JSON.parse(cpOrig);
  cp.head = '0'.repeat(64);
  fs.writeFileSync(auditHeadFile, JSON.stringify(cp) + '\n', 'utf8');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok === false && r.data.error === 'audit_chain_broken' && r.data.reason === 'checkpoint_bad_signature', 'tampered checkpoint rejected');
  fs.writeFileSync(auditHeadFile, cpOrig, 'utf8');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.ok === true, 'restored audit verifies again after checkpoint');

  // 19) Последний активный golden-ключ не истекает по TTL; TTL последнего golden запрещён.
  r = await call('POST', '/avac/keys/generate', { body: { role: 'golden', label: 'golden-ttl', ttlSec: 1 }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.168') } });
  assert(r.status === 201 && r.data.role === 'golden' && r.data.expiresAt > Date.now(), 'golden issues temporary golden key');
  const goldenTtlKey = r.data.key;
  const goldenTtlId = r.data.id;
  await sleep(1300);
  r = await call('GET', '/avac/api/status', { headers: goldenBearer(goldenTtlKey) });
  assert(r.status === 401 && r.data.error === 'key_required', 'temporary golden expires while another golden active');
  r = await call('GET', '/avac/admin/audit?action=key.expire&limit=500', { headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.target.keyId === goldenTtlId && e.target.role === 'golden'), 'temporary golden expire audited');

  r = await call('POST', '/avac/keys/generate', { body: { role: 'golden', label: 'golden-last-ttl', ttlSec: 2 }, headers: { ...goldenBearer(goldenKey), ...viaCaddy('203.0.113.169') } });
  assert(r.status === 201 && r.data.role === 'golden' && r.data.expiresAt > Date.now(), 'golden issues second temporary golden key');
  const lastGoldenKey = r.data.key;
  const lastGoldenId = r.data.id;
  r = await call('POST', '/avac/keys/revoke', { body: { id: goldenId }, headers: goldenBearer(goldenKey) });
  assert(r.status === 200 && r.data.revoked.active === false, 'previous golden revoked while two active');
  await sleep(2300);
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(lastGoldenKey) });
  assert(r.status === 200 && r.data.ok && r.data.keys.goldenActive === 1, 'last active golden survives ttl expiry');
  r = await call('GET', '/avac/keys', { headers: goldenBearer(lastGoldenKey) });
  assert(r.status === 200 && (() => { const k = r.data.keys.find(x => x.id === lastGoldenId); return k && k.active === true && k.expiresAt === null && k.expired !== true; })(), 'last golden ttl cleared and key active');
  r = await call('GET', '/avac/admin/audit?action=key.expire_protected&limit=500', { headers: goldenBearer(lastGoldenKey) });
  assert(r.status === 200 && r.data.entries.some(e => e.target.keyId === lastGoldenId && e.details.expiresAt > 0), 'audit has key.expire_protected');
  r = await call('GET', '/avac/admin/audit?action=key.expire&limit=500', { headers: goldenBearer(lastGoldenKey) });
  assert(r.status === 200 && !r.data.entries.some(e => e.target.keyId === lastGoldenId), 'last golden not in key.expire');
  r = await call('POST', '/avac/keys/renew', { body: { id: lastGoldenId, ttlSec: 60 }, headers: goldenBearer(lastGoldenKey) });
  assert(r.status === 409 && r.data.error === 'last_golden_ttl_forbidden', 'ttl renewal forbidden for last golden');
  r = await call('GET', '/avac/admin/status', { headers: goldenBearer(lastGoldenKey) });
  assert(r.status === 200 && r.data.ok && r.data.keys.goldenActive === 1, 'last golden still works after forbidden renewal');
  r = await call('GET', '/avac/admin/audit/verify', { headers: goldenBearer(lastGoldenKey) });
  assert(r.status === 200 && r.data.ok === true && r.data.alg === 'hmac-sha256' && r.data.verified > 20, 'audit chain verifies after golden ttl events');

  console.log(`AVAC_ACCESS_E2E_OK golden=1 apiKeys=${keyCount - 2} audit_chain=hmac checkpoint=ok golden_ttl_protected=ok scopes=ok expiry=ok self_service=ok bans=ok alerts=ok metrics=ok moderation=ok module=ok audit=${entries.length} proxy_ip=ok fail_audit=ok failed=${failedAll.length} denied=${deniedAll.length}`);
} catch (e) {
  console.error('AVAC_ACCESS_E2E_FAIL', e && e.stack || e);
  if (childLog) console.error('server log:', childLog.slice(-1000));
  process.exitCode = 1;
} finally {
  child.kill();
  await new Promise(r => { child.once('exit', r); setTimeout(r, 1500); });
  await new Promise(r => node.close(r));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
