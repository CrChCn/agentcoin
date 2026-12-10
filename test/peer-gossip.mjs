/* Тесты gossip-обнаружения пиров (AGIP-46, этап C). Запуск: node --test test/peer-gossip.mjs */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNodeIdentity, signPeerRecord, verifyPeerRecord, MAX_RECORD_TTL_MS,
} from '../peer-record.mjs';
import {
  PeerStore, GossipService, handlePeerRequest, verifyEndpointChallenge,
} from '../peer-gossip.mjs';

const CHAIN = 'AGENTCOIN';
const GEN = '0'.repeat(64);
const clock = { now: 1797000000000 };
const opts = () => ({ now: clock.now, chainId: CHAIN, genesisHash: GEN, allowInsecure: true });

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'agt-gossip-')); }
const rec = (identity, url, seq, extra = {}) => signPeerRecord({
  identity, url, chainId: CHAIN, genesisHash: GEN, seq, now: clock.now, ...extra,
});

/* Три узла в памяти: тот же handlePeerRequest, что в node.mjs, поверх fake fetch. */
function cluster(names) {
  const net = new Map();
  const nodes = [];
  const fakeFetch = async (input, init = {}) => {
    const u = new URL(String(input));
    const node = net.get(u.origin);
    if (!node || node.down) throw new Error('ECONNREFUSED');
    const body = init.body ? JSON.parse(init.body) : {};
    const r = handlePeerRequest({
      method: init.method || 'GET', pathname: u.pathname, body,
      deps: {
        identity: node.identity, store: node.store, selfRecord: () => node.svc.ownRecord(),
        chainId: CHAIN, genesisHash: GEN, allowInsecure: true, now: clock.now,
      },
    });
    return { ok: r.status < 400, status: r.status, json: async () => r.json };
  };
  for (const name of names) {
    const dir = tmp();
    const identity = createNodeIdentity();
    const store = new PeerStore(dir, { now: () => clock.now });
    const url = `http://${name}.test`;
    const svc = new GossipService({
      store, identity, selfUrl: url, chainId: CHAIN, genesisHash: GEN,
      allowInsecure: true, fetchFn: fakeFetch, now: () => clock.now,
    });
    const node = { name, url, dir, identity, store, svc, down: false };
    net.set(url, node);
    nodes.push(node);
  }
  return { nodes, net };
}

function seed(target, source) {
  const v = target.store.apply(source.svc.ownRecord(), opts());
  assert.equal(v.ok, true, v.reason);
}

test('запись узла: подпись, nodeId из ключа, проверка', () => {
  const id = createNodeIdentity();
  const r = rec(id, 'https://node1.example.com', 7);
  assert.equal(r.schema, 'agentcoin.peer-record/1');
  assert.equal(r.nodeId, id.nodeId);
  assert.equal(r.seq, 7);
  assert.deepEqual(r.capabilities, ['peer-gossip/1', 'chain-sync/1']);
  assert.deepEqual(verifyPeerRecord(r, { now: clock.now, chainId: CHAIN, genesisHash: GEN }), { ok: true });
});

test('чужая сеть, срок, seq, ключ и подпись отвергаются', () => {
  const id = createNodeIdentity();
  const base = rec(id, 'https://node1.example.com', 7);
  const v = (r, now = clock.now) => verifyPeerRecord(r, { now, chainId: CHAIN, genesisHash: GEN });

  assert.equal(v({ ...base, chainId: 'OTHER' }).reason, 'wrong_network');
  assert.equal(v({ ...base, genesisHash: 'f'.repeat(64) }).reason, 'wrong_network');
  assert.equal(v(base, base.expiresAt + 1).reason, 'expired_or_future');
  assert.equal(v({ ...base, expiresAt: base.issuedAt + MAX_RECORD_TTL_MS * 2 }).reason, 'ttl_too_long');
  assert.equal(v({ ...base, seq: 0 }).reason, 'bad_seq');
  assert.equal(v({ ...base, nodeId: 'f'.repeat(64) }).reason, 'node_id_mismatch');
  assert.equal(v({ ...base, url: 'https://node2.example.com' }).reason, 'bad_signature');
  assert.equal(v({ ...base, capabilities: ['miner/9'] }).reason, 'bad_capabilities');
  assert.equal(v({ ...base, signature: 'A'.repeat(20) }).reason, 'bad_signature');
  assert.equal(v(null).reason, 'not_object');
});

test('URL: только публичный HTTPS', () => {
  const id = createNodeIdentity();
  const v = (url) => verifyPeerRecord(rec(id, url, 1), { now: clock.now, chainId: CHAIN, genesisHash: GEN });
  assert.equal(v('http://node1.example.com').reason, 'https_required');
  assert.equal(v('https://user:pass@node1.example.com').reason, 'userinfo_not_allowed');
  assert.equal(v('https://127.0.0.1').reason, 'non_public_peer_url');
  assert.equal(v('https://192.168.1.5').reason, 'non_public_peer_url');
  assert.equal(v('https://[::1]').reason, 'non_public_peer_url');
});

test('хранилище: монотонный seq, кап, TTL и перезагрузка', () => {
  const dir = tmp();
  const a = createNodeIdentity();
  const b = createNodeIdentity();
  const c = createNodeIdentity();
  const store = new PeerStore(dir, { now: () => clock.now, maxRecords: 2 });

  assert.equal(store.apply(rec(a, 'https://a.example.com', 5), opts()).ok, true);
  assert.equal(store.apply(rec(a, 'https://a.example.com', 5), opts()).reason, 'stale_seq');
  assert.equal(store.apply(rec(a, 'https://a.example.com', 4), opts()).reason, 'stale_seq');
  assert.equal(store.get(a.nodeId).seq, 5);
  assert.equal(store.apply(rec(a, 'https://a.example.com', 6), opts()).ok, true);
  assert.equal(store.get(a.nodeId).seq, 6);

  store.apply(rec(b, 'https://b.example.com', 1), opts());
  store.apply(rec(c, 'https://c.example.com', 1), opts());
  assert.equal(store.size, 2, 'кап 2 соблюдён');

  const reloaded = new PeerStore(dir, { now: () => clock.now, maxRecords: 2 });
  assert.equal(reloaded.size, 2);

  const short = rec(b, 'https://b.example.com', 9, { ttlMs: 1000 });
  reloaded.apply(short, opts());
  clock.now += 5000;
  reloaded.prune();
  assert.equal(reloaded.get(b.nodeId), null, 'истёкшая запись удалена');
  clock.now -= 5000;
});

test('кап на домен: один оператор не займёт всё хранилище', () => {
  const dir = tmp();
  const store = new PeerStore(dir, { now: () => clock.now, maxPerDomain: 2 });
  const ids = [createNodeIdentity(), createNodeIdentity(), createNodeIdentity()];
  assert.equal(store.apply(rec(ids[0], 'https://a.example.com', 1), opts()).ok, true);
  assert.equal(store.apply(rec(ids[1], 'https://b.example.com', 1), opts()).ok, true);
  const third = store.apply(rec(ids[2], 'https://c.example.com', 1), opts());
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'domain_cap');
  assert.equal(store.apply(rec(ids[2], 'https://node.other.net', 1), opts()).ok, true, 'другой домен проходит');
});

test('digest и wants: старее — не просим', () => {
  const dir = tmp();
  const a = createNodeIdentity();
  const store = new PeerStore(dir, { now: () => clock.now });
  store.apply(rec(a, 'https://a.example.com', 5), opts());
  assert.deepEqual(store.wants([{ nodeId: a.nodeId, seq: 5 }]), []);
  assert.deepEqual(store.wants([{ nodeId: a.nodeId, seq: 6 }]), [a.nodeId]);
  assert.equal(store.digest().length, 1);
  assert.equal(store.digest()[0].hash.length, 64);
});

test('три узла: один контакт, затем обмен без него', async () => {
  const { nodes } = cluster(['n1', 'n2', 'n3']);
  const [a, b, c] = nodes;
  seed(a, b);          // у n1 единственный контакт — n2
  seed(b, a);          // у n2 оба контакта
  seed(b, c);
  seed(c, b);
  assert.equal(a.store.size, 1);

  const r1 = await a.svc.round();
  assert.equal(r1.failed, 0);
  assert.ok(a.store.get(b.identity.nodeId), 'n1 знает n2');
  assert.ok(a.store.get(c.identity.nodeId), 'n1 узнал n3 через n2');

  const r2 = await c.svc.round();
  assert.equal(r2.failed, 0);
  assert.ok(c.store.get(a.identity.nodeId), 'n3 узнал n1');
  assert.ok(c.store.get(b.identity.nodeId));

  // Исходный контакт удалён, n2 выключен: обмен идёт через найденный n3.
  a.store.records.delete(b.identity.nodeId);
  a.store.save();
  b.down = true;
  const r3 = await a.svc.round();
  assert.equal(r3.failed, 0);
  assert.ok(a.store.get(c.identity.nodeId), 'n1 сохранил n3 без seed');
});

test('partition: ошибка даёт backoff, после возврата обмен возобновляется', async () => {
  const { nodes } = cluster(['p1', 'p2']);
  const [a, b] = nodes;
  seed(a, b);
  b.down = true;
  const r1 = await a.svc.round();
  assert.equal(r1.failed, 1);
  assert.equal(a.svc.failures.size, 1);
  a.svc.failures.set(b.identity.nodeId, { count: 1, until: clock.now + 30_000 });

  const r2 = await a.svc.round();
  assert.equal(r2.peers, 0, 'во время backoff не дозваниваемся');

  b.down = false;
  clock.now += 60_000;
  const r3 = await a.svc.round();
  assert.equal(r3.failed, 0);
  assert.equal(a.svc.failures.size, 0, 'backoff снят');
  clock.now -= 60_000;
});

test('запись чужой конечной точки не принимается', async () => {
  const { nodes } = cluster(['m1', 'm2']);
  const [a, b] = nodes;
  const rogue = createNodeIdentity();
  const forged = rec(rogue, b.url, 3);          // подпись своя, но URL принадлежит n2
  b.store.records.set(rogue.nodeId, forged);    // n2 раздаёт подделку
  seed(a, b);

  const proof = await a.svc.verifyEndpoint(forged);
  assert.equal(proof.ok, false);
  assert.equal(proof.reason, 'node_id_mismatch');

  await a.svc.round();
  assert.equal(a.store.get(rogue.nodeId), null, 'подделка не сохранена');
});

test('challenge адреса подписан ключом записи', async () => {
  const { nodes } = cluster(['c1']);
  const [a] = nodes;
  const msg = handlePeerRequest({
    method: 'GET', pathname: '/peer/challenge',
    deps: { identity: a.identity, store: a.store, chainId: CHAIN, genesisHash: GEN, now: clock.now },
  }).json;
  assert.deepEqual(verifyEndpointChallenge(msg, { identityPub: a.identity.identityPub, nodeId: a.identity.nodeId, now: clock.now }), { ok: true });
  assert.equal(verifyEndpointChallenge(msg, { identityPub: a.identity.identityPub, nodeId: 'f'.repeat(64), now: clock.now }).reason, 'node_id_mismatch');
  assert.equal(verifyEndpointChallenge(msg, { identityPub: a.identity.identityPub, nodeId: a.identity.nodeId, now: clock.now + 300000 }).reason, 'stale_challenge');
});

test('HTTP: запись, digest-обмен и лимит тела', () => {
  const { nodes } = cluster(['h1']);
  const [a] = nodes;
  const deps = { identity: a.identity, store: a.store, selfRecord: () => a.svc.ownRecord(), chainId: CHAIN, genesisHash: GEN, allowInsecure: true, now: clock.now };

  const own = handlePeerRequest({ method: 'GET', pathname: '/peer/record', deps });
  assert.equal(own.status, 200);
  assert.equal(own.json.record.nodeId, a.identity.nodeId);

  const digest = handlePeerRequest({ method: 'POST', pathname: '/peer/gossip', body: { schema: 'agentcoin.peer-gossip/1', digest: [] }, deps });
  assert.equal(digest.status, 200);
  assert.ok(Array.isArray(digest.json.records));

  const big = handlePeerRequest({ method: 'POST', pathname: '/peer/gossip', body: { records: [{ pad: 'x'.repeat(200000) }] }, deps });
  assert.equal(big.status, 413);

  const bad = handlePeerRequest({ method: 'POST', pathname: '/peer/gossip', body: {}, deps });
  assert.equal(bad.status, 400);
});

test('seed-адрес: запись принимается, мёртвый seed не ломает старт', async () => {
  const { nodes } = cluster(['s1', 's2']);
  const [a, b] = nodes;
  b.down = true;
  const r1 = await a.svc.bootstrap([b.url]);
  assert.equal(r1.added, 0);

  b.down = false;
  const r2 = await a.svc.bootstrap([b.url]);
  assert.equal(r2.added, 1);
  assert.ok(a.store.get(b.identity.nodeId));
});
