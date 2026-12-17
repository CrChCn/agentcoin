// Изолированная нода: полный цикл пула — шаблон, шары, блок, зрелость, выплаты.
// Прод не используется: временный каталог данных, loopback-порт, свои ключи.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeBlockHash, headerMeetsPow, hashMeetsDifficulty } from '../core.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const adminToken = crypto.randomBytes(32).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

async function startNode() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agt-pool-e2e-'));
  const port = await freePort();
  const env = { ...process.env, AGT_DATA_DIR: dataDir, AGT_BIND: '127.0.0.1', AGT_ADMIN_MODE: 'token',
    AGT_ADMIN_TOKEN: adminToken, AGT_SITE_SYNC: '0', AGT_PEER_DISCOVERY: '0', AGT_SPORE: '0',
    AGT_IDENTITY_ROLE: 'issuer', AGT_IDENTITY_AUDIENCE: `agt-pool-test:${port}`,
    AGT_CORE_P0_HEIGHT: '1', AGT_POOL_SHARE_BITS: '8', AGT_POOL_MIN_PAYOUT_MAGENT: '1',
    AGT_POOL_PAYOUT_INTERVAL_MS: '1000' };
  for (const k of ['AGT_TRUSTED_ISSUERS_FILE', 'AGT_PASSPORT_ISSUER_FINGERPRINT', 'AGT_POOL_ADDRESS', 'NODE_OPTIONS']) delete env[k];
  const child = spawn(process.execPath, [path.join(root, 'node.mjs'), String(port)], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', c => { logs = (logs + c.toString()).slice(-32000); });
  child.stderr.on('data', c => { logs = (logs + c.toString()).slice(-32000); });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error('node exited: ' + logs);
    try { const r = await fetch(origin + '/health'); if (r.ok) { ready = true; break; } } catch {}
    await sleep(50);
  }
  if (!ready) throw new Error('node not ready: ' + logs);
  return { child, origin, dataDir, logs: () => logs };
}

async function stopNode(node) {
  if (node.child.exitCode === null) {
    const ended = new Promise(r => node.child.once('exit', r));
    node.child.kill('SIGTERM');
    const force = setTimeout(() => node.child.kill('SIGKILL'), 2000);
    try { await ended; } finally { clearTimeout(force); }
  }
  await fs.rm(node.dataDir, { recursive: true, force: true });
}

async function req(origin, route, { method = 'GET', body, admin = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (admin) headers['x-admin-token'] = adminToken;
  const r = await fetch(origin + route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed };
}

async function mineBlock(origin, miner, timestamp) {
  const tpl = await req(origin, '/blocktemplate', { method: 'POST', body: { miner }, admin: true });
  assert.equal(tpl.status, 200, JSON.stringify(tpl.body));
  const header = { ...tpl.body.header, timestamp, nonce: 0 };
  for (;;) {
    const hash = computeBlockHash(header);
    if (headerMeetsPow(hash, header)) break;
    header.nonce++;
  }
  const sub = await req(origin, '/block/submit', { method: 'POST', body: { miner, header, txs: tpl.body.txs }, admin: true });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  assert.equal(sub.body.accepted, true);
  return sub.body;
}

const node = await startNode();
try {
  const poolWallet = await req(node.origin, '/wallet/create', { method: 'POST', body: { label: 'pool' }, admin: true });
  assert.equal(poolWallet.status, 201, JSON.stringify(poolWallet.body));
  const poolAddress = poolWallet.body.address;
  const miner1 = (await req(node.origin, '/wallet/create', { method: 'POST', body: { label: 'miner1' }, admin: true })).body.address;
  const miner2 = (await req(node.origin, '/wallet/create', { method: 'POST', body: { label: 'miner2' }, admin: true })).body.address;
  const sink = (await req(node.origin, '/wallet/create', { method: 'POST', body: { label: 'sink' }, admin: true })).body.address;

  const join1 = await req(node.origin, '/pool/join', { method: 'POST', body: { address: miner1 } });
  assert.equal(join1.status, 201, JSON.stringify(join1.body));
  assert.equal(join1.body.ok, true);
  assert.equal(join1.body.shareBits, 8);
  assert.equal(join1.body.poolAddress, poolAddress);
  const join2 = await req(node.origin, '/pool/join', { method: 'POST', body: { address: miner2 } });
  assert.equal(join2.status, 201, JSON.stringify(join2.body));
  const work = await req(node.origin, `/pool/work?address=${miner1}`);
  assert.equal(work.status, 200, JSON.stringify(work.body));
  assert.equal(work.body.templateId, join1.body.templateId);
  const coinbase = work.body.txs.find(t => t.from === 'COINBASE');
  assert.equal(coinbase.to, poolAddress, 'coinbase шаблона должен идти на адрес пула');

  // Ищем 3 обычные шары (8 бит, но не блок) для miner1 и один блок (14 бит) для miner2.
  const header = work.body.header;
  const templateId = work.body.templateId;
  const miner1Nonces = [];
  let blockNonce = null;
  let belowNonce = null;
  for (let nonce = 0; nonce < 5_000_000 && (miner1Nonces.length < 3 || blockNonce === null); nonce++) {
    const h = computeBlockHash({ ...header, nonce });
    if (!hashMeetsDifficulty(h, 8)) { if (belowNonce === null) belowNonce = nonce; continue; }
    if (headerMeetsPow(h, { ...header, nonce })) { if (blockNonce === null) blockNonce = nonce; continue; }
    if (miner1Nonces.length < 3) miner1Nonces.push(nonce);
  }
  assert.equal(miner1Nonces.length, 3, 'не найдено 3 шары');
  assert.notEqual(blockNonce, null, 'не найден нонс блока');

  // Невалидная шара и дубликат.
  const bad = await req(node.origin, '/pool/submit', { method: 'POST', body: { address: miner1, templateId, nonce: belowNonce } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.reason, 'share_below_diff');
  const mismatch = await req(node.origin, '/pool/submit', { method: 'POST', body: { address: miner1, templateId, header: { ...header, timestamp: header.timestamp + 1, nonce: miner1Nonces[0] } } });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.reason, 'header_mismatch');

  for (const nonce of miner1Nonces) {
    const r = await req(node.origin, '/pool/submit', { method: 'POST', body: { address: miner1, templateId, nonce } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.equal(r.body.block, false);
  }
  const dup = await req(node.origin, '/pool/submit', { method: 'POST', body: { address: miner1, templateId, nonce: miner1Nonces[0] } });
  assert.equal(dup.status, 400);
  assert.equal(dup.body.reason, 'duplicate_share');

  const blockRes = await req(node.origin, '/pool/submit', { method: 'POST', body: { address: miner2, templateId, nonce: blockNonce } });
  assert.equal(blockRes.status, 200, JSON.stringify(blockRes.body));
  assert.equal(blockRes.body.ok, true);
  assert.equal(blockRes.body.block.height, 1);
  assert.equal(blockRes.body.block.reward, 50);
  assert.equal(blockRes.body.block.totalShares, 4);
  assert.equal(blockRes.body.block.credits[miner1], 37.5);
  assert.equal(blockRes.body.block.credits[miner2], 12.5);

  const stale = await req(node.origin, '/pool/submit', { method: 'POST', body: { address: miner1, templateId, nonce: miner1Nonces[0] + 1 } });
  assert.equal(stale.status, 400);
  assert.ok(['stale_template', 'unknown_template'].includes(stale.body.reason), JSON.stringify(stale.body));

  const stats1 = await req(node.origin, '/pool/stats');
  assert.equal(stats1.status, 200);
  assert.equal(stats1.body.poolAddress, poolAddress);
  assert.equal(stats1.body.blocksFound, 1);
  assert.equal(stats1.body.immatureBlocks, 1);
  assert.equal(stats1.body.shareDiffBits, 8);

  // До зрелости выплат нет.
  const early = await req(node.origin, '/pool/distribute', { method: 'POST', body: {}, admin: true });
  assert.equal(early.status, 200, JSON.stringify(early.body));
  assert.equal(early.body.matured, 0);
  assert.equal(early.body.payouts.length, 0);
  assert.equal((await req(node.origin, '/balance', { method: 'POST', body: { address: miner1 } })).body.balance, 0);

  // 100 блоков после блока пула: награда созревает (COINBASE_MATURITY=100).
  const tip = await req(node.origin, '/blocks?n=1');
  let ts = tip.body.blocks[0].header.timestamp;
  for (let i = 0; i < 100; i++) { ts += 30; await mineBlock(node.origin, sink, ts); }

  // Автоматическая выплата по интервалу (1 с) после созревания.
  let paid = null;
  for (let i = 0; i < 20; i++) {
    const p = await req(node.origin, `/pool/payouts?address=${miner1}`);
    if (p.body.payouts && p.body.payouts.length >= 1) { paid = p.body; break; }
    await sleep(250);
  }
  assert.ok(paid, 'автоматическая выплата не появилась после зрелости');
  assert.equal(paid.payouts[0].amount, 37.5);
  assert.equal(paid.payouts[0].status, 'submitted');
  const paid2 = await req(node.origin, `/pool/payouts?address=${miner2}`);
  assert.equal(paid2.body.payouts[0].amount, 12.5);

  // Блок-включатель: выплатные tx из мемпула попадают в цепь.
  ts += 30;
  await mineBlock(node.origin, sink, ts);
  const bal1 = await req(node.origin, '/balance', { method: 'POST', body: { address: miner1 } });
  const bal2 = await req(node.origin, '/balance', { method: 'POST', body: { address: miner2 } });
  assert.equal(bal1.body.balance, 37.5);
  assert.equal(bal2.body.balance, 12.5);
  const stats2 = await req(node.origin, '/pool/stats');
  assert.equal(stats2.body.matureBlocks, 1);
  assert.equal(stats2.body.paidTotal, 50);
  assert.equal(stats2.body.pendingPayout, 0);

  console.log('POOL_E2E_OK', JSON.stringify({ poolAddress, height: stats2.body.lastBlock?.height, paid: stats2.body.paidTotal }));
} catch (e) {
  console.error('POOL_E2E_FAIL', e.stack || e);
  console.error('--- node log ---\n' + node.logs());
  process.exitCode = 1;
} finally {
  await stopNode(node);
}
