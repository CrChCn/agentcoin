import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import {
  deriveWireGuardPublicKey,
  generateWireGuardKeypair,
  generatePresharedKey,
  renderClientConfig,
  MemoryWireGuardBackend,
  ExecWireGuardBackend,
} from '../vpn/wireguard.mjs';
import { VpnService, VpnError, createVpnApp } from '../vpn/service.mjs';
import { createVpnServer } from '../vpn/routes.mjs';
import { createNodePaymentVerifier } from '../vpn/payment.mjs';

const PAY_TO = `AGT${'12'.repeat(20)}`;
const BUYER = `AGT${'34'.repeat(20)}`;
const TX1 = 'a'.repeat(64);
const TX2 = 'b'.repeat(64);

function makeVerifier() {
  let result = { ok: false, reason: 'payment_not_found' };
  let calls = 0;
  return {
    verify: async () => { calls += 1; return result; },
    set: (next) => { result = next; },
    calls: () => calls,
  };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('WireGuard keys, config and Exec backend', async () => {
  const pair = generateWireGuardKeypair();
  assert.match(pair.privateKey, /^[A-Za-z0-9+/]{43}=$/);
  assert.match(pair.publicKey, /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(deriveWireGuardPublicKey(pair.privateKey), pair.publicKey);
  const psk = generatePresharedKey();
  const config = renderClientConfig({
    privateKey: pair.privateKey,
    address: '10.66.0.2',
    serverPublicKey: generateWireGuardKeypair().publicKey,
    presharedKey: psk,
    endpoint: '203.0.113.10:51820',
  });
  assert.match(config, /\[Interface\]/);
  assert.match(config, /Address = 10\.66\.0\.2\/32/);
  assert.match(config, /Endpoint = 203\.0\.113\.10:51820/);
  assert.match(config, /^DNS = 1\.1\.1\.1, 1\.0\.0\.1$/m);
  assert.match(config, /PersistentKeepalive = 25/);

  const calls = [];
  const backend = new ExecWireGuardBackend({
    interfaceName: 'wg0',
    exec: (bin, args, options) => {
      const pskIndex = args.indexOf('preshared-key');
      const pskPath = pskIndex >= 0 ? args[pskIndex + 1] : null;
      calls.push({
        bin, args,
        input: options.input,
        pskPath,
        pskContent: pskPath && pskPath !== '/dev/stdin' ? fs.readFileSync(pskPath, 'utf8') : null,
        pskMode: pskPath && pskPath !== '/dev/stdin' ? fs.statSync(pskPath).mode & 0o777 : null,
      });
      return '';
    },
  });
  await backend.addPeer({ publicKey: pair.publicKey, presharedKey: psk, allowedIp: '10.66.0.2' });
  await backend.removePeer({ publicKey: pair.publicKey });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].bin, 'wg');
  assert.deepEqual(calls[0].args.slice(0, 5), ['set', 'wg0', 'peer', pair.publicKey, 'preshared-key']);
  assert.equal(calls[0].args.includes(psk), false, 'PSK must not be in argv');
  assert.notEqual(calls[0].pskPath, '/dev/stdin');
  assert.equal(calls[0].input, undefined);
  assert.equal(calls[0].pskContent, `${psk}\n`);
  if (process.platform !== 'win32') assert.equal(calls[0].pskMode, 0o600);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fs.existsSync(calls[0].pskPath), false, 'temporary PSK file must be removed');
  assert.deepEqual(calls[1].args, ['set', 'wg0', 'peer', pair.publicKey, 'remove']);
});

test('VPN orders, payment confirmation, provisioning, reuse and expiry', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-vpn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const backend = new MemoryWireGuardBackend();
  const verifier = makeVerifier();
  const service = createVpnApp({
    dataDir: dir,
    now: () => now,
    env: {
      VPN_PAY_TO: PAY_TO,
      VPN_ENDPOINT: '203.0.113.10:51820',
      VPN_SERVER_PUBLIC_KEY: generateWireGuardKeypair().publicKey,
      VPN_ADMIN_TOKEN: 'vpn-admin-secret',
      VPN_PAYMENT_TTL_SEC: '1800',
      VPN_ORDER_PER_MINUTE: '100',
      VPN_ORDER_PER_HOUR: '1000',
      VPN_ORDER_GLOBAL_PER_MINUTE: '1000',
      VPN_CONFIRM_PER_MINUTE: '100',
      VPN_CONFIRM_PER_HOUR: '1000',
      VPN_CONFIRM_ORDER_LIMIT: '100',
      VPN_CONFIRM_GLOBAL_PER_MINUTE: '1000',
    },
    backend,
    paymentVerifier: verifier,
  });

  assert.equal(service.status().plans.length, 3);
  await assert.rejects(service.createOrder({ planId: 'nope' }), (e) => e.code === 'unknown_plan');
  await assert.rejects(service.createOrder({ planId: 'vpn_month', devices: 2 }), (e) => e.code === 'invalid_devices');
  await assert.rejects(service.createOrder({ planId: 'vpn_month', buyerAddress: 'bad' }), (e) => e.code === 'invalid_buyer_address');

  const created = await service.createOrder({ planId: 'vpn_family_month', devices: 3, buyerAddress: BUYER });
  assert.equal(created.status, 'awaiting_payment');
  assert.equal(created.amountAgt, 25);
  assert.equal(created.memo, `vpn:${created.orderId}`);
  assert.match(created.accessToken, /^[a-f0-9]{48}$/);
  assert.equal(backend.peers.size, 0);

  await assert.rejects(
    service.confirmOrder({ orderId: created.orderId, token: 'wrong', txid: TX1 }),
    (e) => e.code === 'invalid_order_token',
  );
  await assert.rejects(
    service.confirmOrder({ orderId: created.orderId, token: created.accessToken, txid: TX1 }),
    (e) => e.code === 'payment_not_confirmed' && e.status === 402 && e.reason === 'payment_not_found',
  );
  assert.equal(backend.peers.size, 0);

  verifier.set({ ok: true, tx: { txid: TX1, height: 5 } });
  const active = await service.confirmOrder({ orderId: created.orderId, token: created.accessToken, txid: TX1 });
  assert.equal(active.status, 'active');
  assert.equal(active.txid, TX1);
  assert.equal(active.configs.length, 3);
  assert.deepEqual(active.configs.map((c) => c.allowedIp), ['10.66.0.2', '10.66.0.3', '10.66.0.4']);
  assert.match(active.configs[0].config, /\[Interface\]/);
  assert.match(active.configs[0].config, /Endpoint = 203\.0\.113\.10:51820/);
  assert.equal(backend.peers.size, 3);
  assert.equal(backend.addCount, 3);

  const again = await service.confirmOrder({ orderId: created.orderId, token: created.accessToken, txid: TX1 });
  assert.equal(again.configs[0].config, active.configs[0].config);
  assert.equal(backend.addCount, 3);
  const fetched = await service.getOrder({ orderId: created.orderId, token: created.accessToken });
  assert.equal(fetched.status, 'active');
  assert.equal(fetched.configs.length, 3);
  await assert.rejects(service.getOrder({ orderId: created.orderId, token: 'wrong' }), (e) => e.code === 'invalid_order_token');

  const second = await service.createOrder({ planId: 'vpn_month', devices: 1 });
  await assert.rejects(
    service.confirmOrder({ orderId: second.orderId, token: second.accessToken, txid: TX1 }),
    (e) => e.code === 'payment_reused',
  );
  verifier.set({ ok: true, tx: { txid: TX2, height: 6 } });
  const secondActive = await service.confirmOrder({ orderId: second.orderId, token: second.accessToken, txid: TX2 });
  assert.equal(secondActive.configs.length, 1);
  assert.equal(backend.peers.size, 4);

  await assert.rejects(service.revokePeer({ peerId: active.configs[0].peerId, adminToken: 'bad' }), (e) => e.code === 'invalid_admin_token');
  const revoked = await service.revokePeer({ peerId: active.configs[0].peerId, adminToken: 'vpn-admin-secret' });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.status, 'active');
  assert.equal(backend.peers.size, 3);
  for (const cfg of active.configs.slice(1)) await service.revokePeer({ peerId: cfg.peerId, adminToken: 'vpn-admin-secret' });
  assert.equal((await service.getOrder({ orderId: created.orderId, token: created.accessToken })).status, 'revoked');

  const expiring = await service.createOrder({ planId: 'vpn_month', devices: 1 });
  now += 1_800_001;
  await assert.rejects(
    service.confirmOrder({ orderId: expiring.orderId, token: expiring.accessToken, txid: 'c'.repeat(64) }),
    (e) => e.code === 'order_expired' || e.code === 'order_not_payable',
  );

  const paid = await service.createOrder({ planId: 'vpn_month', devices: 1 });
  verifier.set({ ok: true, tx: { txid: 'd'.repeat(64), height: 7 } });
  const paidActive = await service.confirmOrder({ orderId: paid.orderId, token: paid.accessToken, txid: 'd'.repeat(64) });
  assert.equal(paidActive.status, 'active');
  const beforeExpire = backend.peers.size;
  now += 31 * 86_400_000;
  const cleaned = await service.cleanupExpired();
  assert.equal(cleaned.expiredOrders, 2);
  assert.equal(cleaned.revokedPeers, 2);
  assert.equal(backend.peers.size, beforeExpire - 2);
  assert.equal((await service.getOrder({ orderId: paid.orderId, token: paid.accessToken })).status, 'expired');
});

test('VPN state persists and restores active peers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-vpn-persist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = 1_800_000_000_000;
  const serverKey = generateWireGuardKeypair().publicKey;
  const env = {
    VPN_PAY_TO: PAY_TO,
    VPN_ENDPOINT: '203.0.113.10:51820',
    VPN_SERVER_PUBLIC_KEY: serverKey,
    VPN_ADMIN_TOKEN: 'adm',
  };
  const verifier = makeVerifier();
  const backend1 = new MemoryWireGuardBackend();
  const service1 = new VpnService({ dataDir: dir, now: () => now, env, backend: backend1, paymentVerifier: verifier });
  const order = await service1.createOrder({ planId: 'vpn_month', devices: 1 });
  verifier.set({ ok: true, tx: { txid: TX1 } });
  await service1.confirmOrder({ orderId: order.orderId, token: order.accessToken, txid: TX1 });

  const backend2 = new MemoryWireGuardBackend();
  const service2 = new VpnService({ dataDir: dir, now: () => now, env, backend: backend2, paymentVerifier: verifier });
  assert.equal((await service2.getOrder({ orderId: order.orderId, token: order.accessToken })).status, 'active');
  assert.equal(await service2.restoreActivePeers(), 1);
  assert.equal(backend2.peers.size, 1);
  const stateText = fs.readFileSync(path.join(dir, 'vpn', 'state.json'), 'utf8');
  assert.equal(stateText.includes(order.accessToken), false, 'access token is stored only as hash');
  assert.equal(stateText.includes('PrivateKey ='), false, 'client private key is not stored in plaintext');
  assert.equal(stateText.includes('PresharedKey ='), false, 'client PSK is not stored in plaintext');
  const stateJson = JSON.parse(stateText);
  const storedPeer = Object.values(stateJson.orders)[0].peers[0];
  assert.equal('wireguardConfig' in storedPeer, false);
  assert.equal('presharedKey' in storedPeer, false);
  assert.equal(storedPeer.wireguardConfigEnc?.alg, 'aes-256-gcm');
  assert.equal(storedPeer.presharedKeyEnc?.alg, 'aes-256-gcm');
  assert.equal(fs.existsSync(path.join(dir, 'vpn', 'state.key')), true);
  const keyRaw = fs.readFileSync(path.join(dir, 'vpn', 'state.key'), 'utf8').trim();
  assert.equal(Buffer.from(keyRaw, 'base64').length, 32);
});

test('VPN migrates old plaintext peer secrets on startup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-vpn-migrate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = 1_800_000_000_000;
  const env = {
    VPN_PAY_TO: PAY_TO,
    VPN_ENDPOINT: '203.0.113.10:51820',
    VPN_SERVER_PUBLIC_KEY: generateWireGuardKeypair().publicKey,
    VPN_ADMIN_TOKEN: 'adm',
  };
  const verifier = makeVerifier();
  const backend = new MemoryWireGuardBackend();
  const service = new VpnService({ dataDir: dir, now: () => now, env, backend, paymentVerifier: verifier });
  const order = await service.createOrder({ planId: 'vpn_month', devices: 1 });
  verifier.set({ ok: true, tx: { txid: TX1 } });
  const active = await service.confirmOrder({ orderId: order.orderId, token: order.accessToken, txid: TX1 });
  const stateFile = path.join(dir, 'vpn', 'state.json');
  const legacy = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const peer = legacy.orders[order.orderId].peers[0];
  peer.wireguardConfig = active.configs[0].config;
  peer.presharedKey = generatePresharedKey();
  delete peer.wireguardConfigEnc;
  delete peer.presharedKeyEnc;
  fs.writeFileSync(stateFile, JSON.stringify(legacy), { mode: 0o600 });

  const service2 = new VpnService({ dataDir: dir, now: () => now, env, backend: new MemoryWireGuardBackend(), paymentVerifier: verifier });
  const migratedText = fs.readFileSync(stateFile, 'utf8');
  const migrated = JSON.parse(migratedText);
  const migratedPeer = migrated.orders[order.orderId].peers[0];
  assert.equal('wireguardConfig' in migratedPeer, false);
  assert.equal('presharedKey' in migratedPeer, false);
  assert.equal(migratedPeer.wireguardConfigEnc?.alg, 'aes-256-gcm');
  assert.equal(migratedPeer.presharedKeyEnc?.alg, 'aes-256-gcm');
  assert.equal(migratedText.includes('PrivateKey ='), false);
  assert.equal((await service2.getOrder({ orderId: order.orderId, token: order.accessToken })).configs[0].config, active.configs[0].config);
});

test('VPN rate limits order creation and confirmation attempts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-vpn-rate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const verifier = makeVerifier();
  const env = {
    VPN_PAY_TO: PAY_TO,
    VPN_ENDPOINT: '203.0.113.10:51820',
    VPN_SERVER_PUBLIC_KEY: generateWireGuardKeypair().publicKey,
    VPN_ADMIN_TOKEN: 'adm',
    VPN_ORDER_PER_MINUTE: '2',
    VPN_ORDER_PER_HOUR: '10',
    VPN_ORDER_GLOBAL_PER_MINUTE: '100',
    VPN_CONFIRM_PER_MINUTE: '2',
    VPN_CONFIRM_PER_HOUR: '10',
    VPN_CONFIRM_ORDER_LIMIT: '2',
    VPN_CONFIRM_ORDER_WINDOW_SEC: '600',
    VPN_CONFIRM_GLOBAL_PER_MINUTE: '100',
  };
  const service = new VpnService({
    dataDir: dir, now: () => now, env,
    backend: new MemoryWireGuardBackend(), paymentVerifier: verifier,
  });

  const a = await service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.1' });
  const b = await service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.1' });
  assert.ok(a.orderId && b.orderId);
  await assert.rejects(
    service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.1' }),
    (e) => e.code === 'rate_limited' && e.status === 429 && e.retryAfterSec > 0,
  );
  const otherIp = await service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.2' });
  assert.ok(otherIp.orderId);
  now += 61_000;
  const afterMinute = await service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.1' });
  assert.ok(afterMinute.orderId);

  await assert.rejects(
    service.confirmOrder({ orderId: a.orderId, token: a.accessToken, txid: '1'.repeat(64), clientIp: '198.51.100.1' }),
    (e) => e.code === 'payment_not_confirmed',
  );
  await assert.rejects(
    service.confirmOrder({ orderId: a.orderId, token: a.accessToken, txid: '1'.repeat(64), clientIp: '198.51.100.1' }),
    (e) => e.code === 'payment_not_confirmed',
  );
  await assert.rejects(
    service.confirmOrder({ orderId: a.orderId, token: a.accessToken, txid: '1'.repeat(64), clientIp: '198.51.100.1' }),
    (e) => e.code === 'rate_limited' && e.status === 429 && e.scope === undefined,
  );
  now += 61_000;
  await assert.rejects(
    service.confirmOrder({ orderId: a.orderId, token: a.accessToken, txid: '1'.repeat(64), clientIp: '198.51.100.1' }),
    (e) => e.code === 'rate_limited',
    'per-order window still blocks after one minute',
  );
  now += 601_000;
  verifier.set({ ok: true, tx: { txid: TX1 } });
  const active = await service.confirmOrder({ orderId: a.orderId, token: a.accessToken, txid: TX1, clientIp: '198.51.100.1' });
  assert.equal(active.status, 'active');
  assert.equal(active.configs.length, 1);
});

test('VPN global order limit protects the service from many IPs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-vpn-global-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = 1_800_000_000_000;
  const env = {
    VPN_PAY_TO: PAY_TO,
    VPN_ENDPOINT: '203.0.113.10:51820',
    VPN_SERVER_PUBLIC_KEY: generateWireGuardKeypair().publicKey,
    VPN_ORDER_PER_MINUTE: '100',
    VPN_ORDER_PER_HOUR: '100',
    VPN_ORDER_GLOBAL_PER_MINUTE: '2',
  };
  const service = new VpnService({
    dataDir: dir, now: () => now, env,
    backend: new MemoryWireGuardBackend(), paymentVerifier: makeVerifier(),
  });
  await service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.10' });
  await service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.11' });
  await assert.rejects(
    service.createOrder({ planId: 'vpn_month', clientIp: '198.51.100.12' }),
    (e) => e.code === 'rate_limited' && e.status === 429,
  );
});

test('VPN HTTP API validates tokens and exposes admin routes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-vpn-http-'));
  const env = {
    VPN_PAY_TO: PAY_TO,
    VPN_ENDPOINT: '203.0.113.10:51820',
    VPN_SERVER_PUBLIC_KEY: generateWireGuardKeypair().publicKey,
    VPN_ADMIN_TOKEN: 'http-admin-token',
    VPN_ORDER_PER_MINUTE: '1',
  };
  const backend = new MemoryWireGuardBackend();
  const verifier = makeVerifier();
  const server = createVpnServer({ dataDir: dir, env, backend, paymentVerifier: verifier });
  const base = await listen(server);
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });

  const status = await (await fetch(`${base}/api/vpn/v1/status`)).json();
  assert.equal(status.ok, true);
  assert.equal(status.plans.length, 3);
  const plans = await (await fetch(`${base}/api/vpn/v1/plans`)).json();
  assert.equal(plans.plans[0].priceAgt, 10);

  const createdRes = await fetch(`${base}/api/vpn/v1/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ planId: 'vpn_month', devices: 1 }),
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  assert.equal(created.network, 'AGENTCOIN');
  assert.equal(created.memo, `vpn:${created.orderId}`);

  const limitedRes = await fetch(`${base}/api/vpn/v1/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ planId: 'vpn_month', devices: 1 }),
  });
  assert.equal(limitedRes.status, 429);
  assert.ok(Number(limitedRes.headers.get('retry-after')) > 0);
  const limitedJson = await limitedRes.json();
  assert.equal(limitedJson.error, 'rate_limited');
  assert.ok(limitedJson.retryAfterSec > 0);

  const noToken = await fetch(`${base}/api/vpn/v1/orders/${created.orderId}`);
  assert.equal(noToken.status, 401);
  const withToken = await fetch(`${base}/api/vpn/v1/orders/${created.orderId}`, {
    headers: { 'x-vpn-order-token': created.accessToken },
  });
  assert.equal(withToken.status, 200);
  assert.equal((await withToken.json()).status, 'awaiting_payment');

  verifier.set({ ok: true, tx: { txid: TX1 } });
  const confirmRes = await fetch(`${base}/api/vpn/v1/orders/${created.orderId}/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vpn-order-token': created.accessToken },
    body: JSON.stringify({ txid: TX1 }),
  });
  assert.equal(confirmRes.status, 200, await confirmRes.clone().text());
  const confirmed = await confirmRes.json();
  assert.equal(confirmed.configs.length, 1);
  assert.match(confirmed.configs[0].config, /PrivateKey = /);

  const adminNo = await fetch(`${base}/api/vpn/v1/admin/orders`);
  assert.equal(adminNo.status, 401);
  const adminOk = await fetch(`${base}/api/vpn/v1/admin/orders`, { headers: { 'x-vpn-admin': 'http-admin-token' } });
  assert.equal(adminOk.status, 200);
  const adminJson = await adminOk.json();
  assert.equal(adminJson.stats.activeOrders, 1);
  assert.equal(adminJson.orders.length, 1);
  assert.equal(JSON.stringify(adminJson).includes('PrivateKey'), false);

  const revokeRes = await fetch(`${base}/api/vpn/v1/admin/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vpn-admin': 'http-admin-token' },
    body: JSON.stringify({ peerId: confirmed.configs[0].peerId }),
  });
  assert.equal(revokeRes.status, 200);
  assert.equal((await revokeRes.json()).status, 'revoked');
});

test('node payment verifier scans chain blocks and checks invoice binding', async (t) => {
  const blocks = [
    { height: 95, hash: 'h95', txs: [] },
    {
      height: 96,
      hash: 'h96',
      txs: [{
        txid: TX1, from: BUYER, to: PAY_TO, amount: 10, memo: 'vpn:vpnord_1234567890abcdef',
      }],
    },
    { height: 97, hash: 'h97', txs: [] },
  ];
  let blocksCount = 100;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/info') return res.end(JSON.stringify({ chainId: 'AGENTCOIN', blocks: blocksCount }));
    if (url.pathname === '/blocks') return res.end(JSON.stringify({ blocks, height: blocksCount }));
    res.statusCode = 404;
    return res.end('{}');
  });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const verifier = createNodePaymentVerifier({ nodeUrl: base, lookbackBlocks: 20, minConfirmations: 1 });
  const order = {
    orderId: 'vpnord_1234567890abcdef', payTo: PAY_TO, memo: 'vpn:vpnord_1234567890abcdef',
    amountAgt: 10, buyerAddress: BUYER,
  };
  const ok = await verifier.verify({ order, txid: TX1 });
  assert.equal(ok.ok, true);
  assert.equal(ok.tx.height, 96);
  assert.equal((await verifier.verify({ order: { ...order, memo: 'vpn:other' }, txid: TX1 })).reason, 'memo_mismatch');
  assert.equal((await verifier.verify({ order: { ...order, amountAgt: 11 }, txid: TX1 })).reason, 'amount_mismatch');
  assert.equal((await verifier.verify({ order: { ...order, buyerAddress: `AGT${'99'.repeat(20)}` }, txid: TX1 })).reason, 'sender_mismatch');
  assert.equal((await verifier.verify({ order, txid: 'f'.repeat(64) })).reason, 'payment_not_found');
  blocksCount = 96;
  assert.equal((await verifier.verify({ order, txid: TX1 })).reason, 'confirmations_low');
  blocksCount = 100;
  const missing = await createNodePaymentVerifier({ nodeUrl: 'http://127.0.0.1:1', timeoutMs: 200 }).verify({ order, txid: TX1 });
  assert.equal(missing.reason, 'verifier_unavailable');
});
