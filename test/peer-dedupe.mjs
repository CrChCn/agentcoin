// AGIP-23/dedupe: пара узлов держит ОДИН канал, а свои адреса и алиасы
// никогда не попадают в список пиров (иначе self-dial: 502 и бэк-off циклы).
// Тест изолированный: одноразовый data-dir, без сети и портов.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasLivePeerLink } from '../ws.mjs';
import { setSelfUrl, isSelfPeerUrl, sanitizePeers, addPeer, loadPeers, normalizePeerUrl, isPublicPeerHost } from '../sync.mjs';

// Изолируем состояние: свои данные в tmp, loopback разрешён только этому процессу.
const _selfUrl = process.env.AGT_SELF_URL, _nodePort = process.env.AGT_NODE_PORT;
delete process.env.AGT_SELF_URL; delete process.env.AGT_NODE_PORT;
process.env.AGT_PEER_ALLOW_LOOPBACK = '1';
process.env.AGT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-peer-dedupe-'));

const SELF = 'http://127.0.0.1:9335';
const ALIASES = ['https://agentcoin.work', 'https://node1.agentcoin.work'];
const PEER = 'https://node2.agentcoin.work';

// Как делает node.mjs на старте: SELF_URL + все алиасы + адрес bind.
setSelfUrl(SELF);
for (const a of ALIASES) setSelfUrl(a);
setSelfUrl(`http://127.0.0.1:9335`);

test('свой адрес и алиасы распознаются как свои', () => {
  assert.equal(isSelfPeerUrl(SELF), true);
  for (const a of ALIASES) assert.equal(isSelfPeerUrl(a), true);
  assert.equal(isSelfPeerUrl('HTTP://127.0.0.1:9335'), true); // регистр схемы не важен
});

test('чужой адрес своим не считается', () => {
  assert.equal(isSelfPeerUrl(PEER), false);
  assert.equal(isSelfPeerUrl('https://node3.agentcoin.work'), false);
});

test('свои адреса не попадают в пиры', () => {
  addPeer(SELF);
  addPeer(ALIASES[0]);
  addPeer(ALIASES[1]);
  assert.deepEqual(loadPeers(), []);
});

test('чужой пир добавляется один раз, повторы игнорируются', () => {
  addPeer(PEER);
  addPeer(PEER);
  assert.deepEqual(loadPeers(), [PEER]);
});

test('sanitizePeers чистит себя, алиасы и дубли за один проход', () => {
  const out = sanitizePeers([SELF, PEER, ALIASES[0], PEER, 'https://node3.agentcoin.work', ALIASES[1], 'мусор']);
  assert.deepEqual(out, [PEER, 'https://node3.agentcoin.work']);
});

test('исходящая живая связь блокирует повторный звонок', () => {
  const peers = new Set([{ connectedPeerUrl: PEER, isClient: true }]);
  assert.equal(hasLivePeerLink(peers, PEER), true);
});

test('входящая живая связь (их theirUrl = URL пира) блокирует звонок', () => {
  const peers = new Set([{ theirUrl: PEER }]);
  assert.equal(hasLivePeerLink(peers, PEER), true);
});

test('связь с другим пиром звонку не мешает', () => {
  const peers = new Set([{ connectedPeerUrl: 'https://node3.agentcoin.work', isClient: true }]);
  assert.equal(hasLivePeerLink(peers, PEER), false);
});

test('пустой набор, null и битые записи — звонок разрешён, падений нет', () => {
  assert.equal(hasLivePeerLink(new Set(), PEER), false);
  assert.equal(hasLivePeerLink(undefined, PEER), false);
  assert.equal(hasLivePeerLink(new Set([null, undefined, {}]), PEER), false);
});

// P1 (ТЗ 2026-12-10): IPv4-mapped IPv6 не обходит запрет частных адресов.
test('IPv4-mapped IPv6: частные и служебные адреса — не пиры', () => {
  const bad = [
    'http://[::ffff:a00:5]',      // 10.0.0.5
    'http://[::ffff:a9fe:a9fe]',  // 169.254.169.254
    'http://[::ffff:ac10:1]',     // 172.16.0.1
    'http://[::ffff:c0a8:101]',   // 192.168.1.1
    'http://[::ffff:6440:1]',     // 100.64.0.1 CGNAT
    'http://[::ffff:0:0]',        // 0.0.0.0
  ];
  for (const u of bad) assert.equal(normalizePeerUrl(u), null, u);
  assert.deepEqual(sanitizePeers(bad), []);
  for (const u of bad) addPeer(u);
  assert.deepEqual(loadPeers(), [PEER]);
});

test('IPv4-mapped IPv6: публичный IPv4 проходит ту же проверку', () => {
  assert.equal(normalizePeerUrl('http://[::ffff:808:808]:9335'), 'http://[::ffff:808:808]:9335');
  assert.equal(isPublicPeerHost('::ffff:808:808'), isPublicPeerHost('8.8.8.8'));
});

test('IPv4-mapped loopback: только явный тестовый режим', () => {
  const u = 'http://[::ffff:7f00:1]:9335';
  const prev = process.env.AGT_PEER_ALLOW_LOOPBACK;
  process.env.AGT_PEER_ALLOW_LOOPBACK = '1';
  assert.equal(normalizePeerUrl(u), 'http://[::ffff:7f00:1]:9335');
  process.env.AGT_PEER_ALLOW_LOOPBACK = '0';
  assert.equal(normalizePeerUrl(u), null);
  process.env.AGT_PEER_ALLOW_LOOPBACK = prev;
});

test('Ошибочная IPv6-строка отвергается', () => {
  for (const u of ['http://[:::1]:9335', 'http://[zzzz::1]', 'http://[1:2:3]', 'http://[]']) {
    assert.equal(normalizePeerUrl(u), null, u);
  }
});

test.after(() => {
  fs.rmSync(process.env.AGT_DATA_DIR, { recursive: true, force: true });
  if (_selfUrl !== undefined) process.env.AGT_SELF_URL = _selfUrl;
  if (_nodePort !== undefined) process.env.AGT_NODE_PORT = _nodePort;
});

test('диапазоны документации и их mapped-формы не считаются публичными пирами', () => {
  const doc = ['192.0.2.1', '198.51.100.1', '203.0.113.1'];
  for (const host of doc) {
    assert.equal(isPublicPeerHost(host), false, host);
    assert.equal(normalizePeerUrl(`http://${host}:9335`), null, host);
  }
  // те же адреса в ::ffff: — правила IPv4, а не «IPv6 значит публичный»
  for (const host of ['::ffff:c000:201', '::ffff:c633:6401', '::ffff:cb00:7101']) {
    assert.equal(isPublicPeerHost(host), false, host);
    assert.equal(normalizePeerUrl(`http://[${host}]:9335`), null, host);
  }
  // настоящий публичный адрес проходит: фильтр не глушит всю сеть
  assert.equal(isPublicPeerHost('8.8.8.8'), true);
  assert.equal(isPublicPeerHost('::ffff:808:808'), true);
});
