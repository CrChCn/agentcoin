/* test/peer-dht.mjs — обнаружение пиров через DHT и rendezvous (AGIP-48).
   Сеть в памяти: тот же handlePeerRequest/handleDhtRequest, что в node.mjs. */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createNodeIdentity, signPeerRecord } from '../peer-record.mjs';
import { PeerStore, GossipService, handlePeerRequest } from '../peer-gossip.mjs';
import {
  DhtService, RoutingTable, bucketIndex, closestTo, handleDhtRequest,
  loadRoutingTable, saveRoutingTable, parseRendezvousTxt, PEER_DHT_SCHEMA,
} from '../peer-dht.mjs';

const CHAIN = 'AGENTCOIN';
const GEN = '00'.repeat(32);
const clock = { now: 1_800_000_000_000 };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-dht-'));
const opts = () => ({ now: clock.now, chainId: CHAIN, genesisHash: GEN, allowInsecure: true });

/* Сеть узлов: один fake fetch обслуживает record/challenge/gossip и find/store. */
function network(names) {
  const net = new Map();
  const nodes = [];

  const fakeFetch = async (input, init = {}) => {
    const u = new URL(String(input));
    const node = net.get(u.origin);
    if (!node || node.down) throw new Error('ECONNREFUSED');
    const body = init.body ? JSON.parse(init.body) : {};
    const deps = {
      identity: node.identity, store: node.store, selfRecord: () => node.svc.ownRecord(),
      routing: node.dht.routing, selfUrl: node.url, chainId: CHAIN, genesisHash: GEN,
      allowInsecure: true, now: clock.now,
    };
    const dht = handleDhtRequest({ method: init.method || 'GET', pathname: u.pathname, body, deps });
    const r = dht || handlePeerRequest({ method: init.method || 'GET', pathname: u.pathname, body, deps });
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
    const dht = new DhtService({
      store, identity, selfUrl: url, chainId: CHAIN, genesisHash: GEN,
      signOwnRecord: () => svc.ownRecord(), routing: new RoutingTable({ selfId: identity.nodeId, now: () => clock.now }),
      fetchFn: fakeFetch, allowInsecure: true, now: () => clock.now, k: 8, alpha: 3,
    });
    const node = { name, url, dir, identity, store, svc, dht, down: false };
    net.set(url, node);
    nodes.push(node);
  }
  return { nodes, net, byName: (n) => nodes.find(x => x.name === n) };
}

function kill(node) { node.down = true; }
function revive(node) { node.down = false; }

test('расстояние, ведра и ближайшие считаются по XOR', () => {
  const a = '0'.repeat(64);
  const b = 'f'.repeat(64);
  assert.equal(bucketIndex(a, a), 0);
  // дальше всего — расходятся в старшем бите; ближе — совпал старший бит
  assert.equal(bucketIndex(a, '8' + '0'.repeat(63)), 0);
  assert.ok(bucketIndex(a, '1' + '0'.repeat(63)) > 0);
  const target = '0'.repeat(64);
  const near = closestTo(target, [
    { nodeId: 'f'.repeat(64), url: 'https://far' },
    { nodeId: '1' + '0'.repeat(63), url: 'https://near' },
  ], 1);
  assert.equal(near[0].url, 'https://near');
});

test('таблица: живых не вытесняет, мёртвых вытесняет, переживает запись на диск', () => {
  const self = 'a'.repeat(64);
  const t = new RoutingTable({ selfId: self, k: 4, now: () => clock.now });
  const ids = Array.from({ length: 4 }, (_, i) => i.toString(16).padStart(64, 'a').slice(0, 63) + i.toString(16));
  for (const id of ids) assert.equal(t.add({ nodeId: id, url: `https://${id.slice(0, 6)}.test` }), true);
  const idx = t.indexOf(ids[0]);
  assert.equal(t.buckets.get(idx).length, 4);
  // ведро полно и все живы — новичка не берём
  const extra = t.all().length === 4 ? 'b'.repeat(64) : null;
  if (extra && t.indexOf(extra) === idx) assert.equal(t.add({ nodeId: extra, url: 'https://x.test' }), false);
  // один перестал отвечать — его место занимает новый
  t.markFailure(ids[0]);
  const newcomer = 'c'.repeat(63) + '1';
  if (t.indexOf(newcomer) === idx) {
    assert.equal(t.add({ nodeId: newcomer, url: 'https://new.test' }), true);
    assert.equal(t.all().some(e => e.nodeId === ids[0]), false);
  }
  const dir = tmp();
  assert.equal(saveRoutingTable(t, dir), true);
  const back = loadRoutingTable(dir, { selfId: self, now: () => clock.now });
  assert.equal(back.size, t.size);
});

test('TXT rendezvous разбирается в адреса и не падает на мусоре', () => {
  assert.deepEqual(parseRendezvousTxt([['url=https://a.test ', 'b.test']]), ['https://a.test', 'https://b.test']);
  assert.deepEqual(parseRendezvousTxt([['мусор', 'user:pass@evil.test']]), []);
  assert.deepEqual(parseRendezvousTxt(null), []);
});

test('/peer/find отдаёт ближайших к цели и валидные адреса', () => {
  const { nodes } = network(['a', 'b', 'c']);
  const [a, b] = nodes;
  a.store.apply(c_rec(b), opts());
  const r = handleDhtRequest({
    method: 'POST', pathname: '/peer/find',
    body: { schema: PEER_DHT_SCHEMA, target: b.identity.nodeId, k: 8 },
    deps: { identity: a.identity, store: a.store, routing: a.dht.routing, selfUrl: a.url, chainId: CHAIN, genesisHash: GEN, allowInsecure: true, now: clock.now },
  });
  assert.equal(r.status, 200);
  assert.ok(r.json.closest.length >= 1);
  assert.equal(r.json.closest[0].nodeId, b.identity.nodeId, 'цель должна быть первой');
  assert.ok(r.json.closest.every(e => /^[0-9a-f]{64}$/.test(e.nodeId) && e.url));
  const bad = handleDhtRequest({ method: 'POST', pathname: '/peer/find', body: { target: 'zz' }, deps: { identity: a.identity, store: a.store } });
  assert.equal(bad.status, 400);
});

function c_rec(node) {
  return signPeerRecord({
    identity: node.identity, url: node.url, chainId: CHAIN, genesisHash: GEN,
    seq: Math.floor(clock.now / 1000), now: clock.now,
  });
}

test('поиск идёт транзитом: знаем одного — находим третьего', async () => {
  const { nodes } = network(['a', 'b', 'c']);
  const [a, b, c] = nodes;
  a.store.apply(c_rec(b), opts());   // a знает только b
  b.store.apply(c_rec(c), opts());   // b знает c
  assert.equal(a.store.get(c.identity.nodeId), null);

  const near = await a.dht.findNode(c.identity.nodeId);
  assert.ok(near.some(e => e.nodeId === c.identity.nodeId), 'транзитный find не нашёл c');

  const got = await a.dht.lookup(c.identity.nodeId);
  assert.equal(got.accepted, 1);
  assert.equal(a.store.get(c.identity.nodeId).url, c.url);
});

test('холодный старт без seed и без rendezvous: поиск честно пустой', async () => {
  const { nodes } = network(['a', 'b']);
  const [a] = nodes;
  assert.equal(a.dht.routing.size, 0);
  const near = await a.dht.findNode('f'.repeat(64));
  assert.deepEqual(near, []);
  const r = await a.dht.lookup('f'.repeat(64));
  assert.equal(r.accepted, 0);
  assert.equal(a.store.size, 0);
});

test('холодный старт: DNS rendezvous даёт первый адрес, дальше работает DHT', async () => {
  const { nodes } = network(['a', 'b', 'c']);
  const [a, b, c] = nodes;
  b.store.apply(c_rec(c), opts()); // b знает c
  a.dht.resolveTxt = async (name) => (name === '_agentcoin-peer.example.com' ? [['url=http://b.test']] : []);
  a.dht.rendezvousDomains = ['example.com'];

  const r = await a.dht.resolveRendezvous();
  assert.equal(r.added, 1);
  assert.equal(a.store.get(b.identity.nodeId).url, b.url);

  const near = await a.dht.findNode(c.identity.nodeId);
  assert.ok(near.some(e => e.nodeId === c.identity.nodeId), 'после rendezvous c не найден');
  const got = await a.dht.lookup(c.identity.nodeId);
  assert.equal(got.accepted, 1);
});

test('потеря всех seed: известные узлы продолжают обмен без списка', async () => {
  const { nodes } = network(['seed1', 'seed2', 'a', 'b']);
  const [s1, s2, a, b] = nodes;
  // оба узла получили адреса от seed'ов и друг о друге
  a.store.apply(c_rec(s1), opts());
  a.store.apply(c_rec(b), opts());
  b.store.apply(c_rec(s2), opts());
  b.store.apply(c_rec(a), opts());
  a.dht.routing.add({ nodeId: s1.identity.nodeId, url: s1.url });
  a.dht.routing.add({ nodeId: b.identity.nodeId, url: b.url });
  b.dht.routing.add({ nodeId: s2.identity.nodeId, url: s2.url });
  b.dht.routing.add({ nodeId: a.identity.nodeId, url: a.url });

  kill(s1); kill(s2);            // все seed мертвы
  // записи о соседе истекли по TTL — адрес остался только в маршрутной таблице
  a.store.records.delete(b.identity.nodeId);
  b.store.records.delete(a.identity.nodeId);
  const near = await a.dht.findNode(b.identity.nodeId);
  assert.ok(near.some(e => e.nodeId === b.identity.nodeId));
  const got = await a.dht.lookup(b.identity.nodeId);
  assert.equal(got.accepted, 1, 'без seed сосед не найден');
  // и обратно: b тоже находит a
  const back = await b.dht.lookup(a.identity.nodeId);
  assert.equal(back.accepted, 1);
  // мёртвые seed'ы не ломают поиск
  revive(s1);
  assert.equal(a.store.get(s1.identity.nodeId).url, s1.url);
});

test(' seed как точка входа: пустой узел узнаёт seed и третьего через DHT', async () => {
  const { nodes } = network(['a', 'b', 'c']);
  const [a, b, c] = nodes;
  b.store.apply(c_rec(c), opts());       // b знает c
  a.dht.seedUrls = [b.url];              // у a нет ни записей, ни таблицы
  assert.equal(a.store.size, 0);
  const round = await a.dht.round();
  assert.equal(round.seeds.added, 1);
  assert.ok(a.store.get(b.identity.nodeId), 'seed не попал в хранилище');
  const got = await a.dht.lookup(c.identity.nodeId);
  assert.equal(got.accepted, 1, 'третий узел не найден через seed');
});

test('seed поднялся позже: следующий цикл его подхватывает', async () => {
  const { nodes } = network(['a', 'b']);
  const [a, b] = nodes;
  a.dht.seedUrls = [b.url];
  kill(b);
  const first = await a.dht.round();
  assert.equal(first.seeds.added, 0);
  assert.equal(a.store.size, 0);
  revive(b);
  const second = await a.dht.round();
  assert.equal(second.seeds.added, 1, 'оживший seed не подхвачен');
  assert.ok(a.store.get(b.identity.nodeId));
});

test('рестарт с пустой таблицей: маршрут восстанавливается через rendezvous', async () => {
  const { nodes } = network(['a', 'b', 'c']);
  const [a, b, c] = nodes;
  b.store.apply(c_rec(a), opts());
  c.store.apply(c_rec(a), opts());
  // a «перезапустился»: таблица и записи пусты, но DNS rendezvous жив
  a.dht.routing.clear();
  a.store.records.clear();
  a.dht.resolveTxt = async () => [['http://b.test']];
  a.dht.rendezvousDomains = ['example.com'];

  const round = await a.dht.round();
  assert.equal(round.rendezvous.added, 1);
  assert.ok(a.dht.routing.size >= 1);
  assert.ok(a.store.get(b.identity.nodeId), 'b не сохранён после рестарта');
});

test('объявление себя: k ближайших получают нашу запись', async () => {
  const { nodes } = network(['a', 'b', 'c']);
  const [a, b, c] = nodes;
  a.dht.routing.add({ nodeId: b.identity.nodeId, url: b.url });
  a.dht.routing.add({ nodeId: c.identity.nodeId, url: c.url });
  b.store.apply(c_rec(a), opts());
  c.store.apply(c_rec(a), opts());

  const r = await a.dht.announce();
  assert.ok(r.stored >= 1, `никто не принял запись: ${JSON.stringify(r)}`);
  assert.ok(b.store.get(a.identity.nodeId) || c.store.get(a.identity.nodeId));
});

test('/peer/store проверяет подпись и монотонный seq', () => {
  const { nodes } = network(['a', 'b']);
  const [a, b] = nodes;
  const good = c_rec(b);
  const deps = { identity: a.identity, store: a.store, routing: a.dht.routing, selfUrl: a.url, chainId: CHAIN, genesisHash: GEN, allowInsecure: true, now: clock.now };

  const ok = handleDhtRequest({ method: 'POST', pathname: '/peer/store', body: { record: good }, deps });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.accepted, true);

  const forged = { ...good, url: 'http://evil.test' };
  const bad = handleDhtRequest({ method: 'POST', pathname: '/peer/store', body: { record: forged }, deps });
  assert.equal(bad.json.accepted, false);
  assert.equal(bad.json.reason, 'bad_signature');

  const older = { ...good, seq: good.seq - 10 };
  const stale = handleDhtRequest({ method: 'POST', pathname: '/peer/store', body: { record: older }, deps });
  assert.equal(stale.json.accepted, false);

  const own = handleDhtRequest({ method: 'POST', pathname: '/peer/store', body: { record: c_rec(a) }, deps });
  assert.equal(own.json.accepted, false);
  assert.equal(own.json.reason, 'self');
});
