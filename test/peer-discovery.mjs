import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeCard, readCards, addCards, peersFrom, discover, fetchPeerCards,
  parseDnsTxt, shortCard, DNS_NAME, createCardGate, hasLoopbackEndpoint, verifyCardStats,
} from '../ops/peer-agent/peer-discovery.mjs';
import { addressFromWalletPem, verifyIdentityCard } from '../ops/peer-agent/peer-identity.mjs';

function newKey(name) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return { privKey, pub, address: addressFromWalletPem(pub), name };
}

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-discovery-'));
  return { file: path.join(dir, 'cards.jsonl'), dir };
}

function json(body) {
  return { ok: true, status: 200, async json() { return body; } };
}

test('своя карточка подписана и проверяется, ключей в ней нет', () => {
  const a = newKey('peer-a');
  const card = makeCard({ signer: a, name: 'peer-a', urls: ['https://a.example/'] });
  assert.equal(card.address, a.address);
  assert.equal(card.name, 'peer-a');
  assert.deepEqual(card.endpoints, ['https://a.example']);
  assert.equal(verifyIdentityCard(card).ok, true);
  assert.equal('privKey' in card, false);
  assert.equal(JSON.stringify(card).includes('PRIVATE'), false);
  assert.throws(() => makeCard({ signer: a, urls: ['http://a.example'] }), /endpoint_remote_requires_https/);
});

test('карточки чужого адреса, с плохой подписью и просроченные не принимаются', () => {
  const a = newKey('a');
  const b = newKey('b');
  const store = tempFile();
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const good = makeCard({ signer: b, name: 'b', urls: ['https://b.example'], now: () => now });
  const tampered = { ...good, name: 'evil' };
  const expired = makeCard({ signer: newKey('c'), urls: ['https://c.example'], ttlSec: 300, now: () => now - 600_000 });
  const out = addCards(store.file, [good, tampered, expired, { nonsense: true }], { selfAddress: a.address, now: () => now });
  assert.equal(out.accepted, 1);
  assert.deepEqual(out.rejected.sort(), ['card_expired', 'card_signature_mismatch', 'card_version_unsupported'].sort());
  const cards = readCards(store.file, { now: () => now, selfAddress: a.address });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].address, b.address);
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('повтор карточки не плодит строки, свежая заменяет старую', () => {
  const b = newKey('b');
  const store = tempFile();
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const first = makeCard({ signer: b, name: 'b', urls: ['https://b.example'], now: () => now });
  assert.equal(addCards(store.file, [first], { now: () => now }).accepted, 1);
  assert.equal(addCards(store.file, [first], { now: () => now }).accepted, 0);
  assert.equal(fs.readFileSync(store.file, 'utf8').trim().split('\n').length, 1);
  const newer = makeCard({ signer: b, name: 'b', urls: ['https://b.example'], now: () => now + 60_000 });
  assert.equal(addCards(store.file, [newer], { now: () => now + 60_000 }).accepted, 1);
  const cards = readCards(store.file, { now: () => now + 60_000 });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].issuedAt, newer.issuedAt);
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('пиры: ручной список первым, чужие карточки после, себя не берём', () => {
  const a = newKey('a');
  const b = newKey('b');
  const c = newKey('c');
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const cardB = makeCard({ signer: b, urls: ['https://b.example'], now: () => now });
  const cardC = makeCard({ signer: c, urls: ['https://c.example'], now: () => now });
  const peers = peersFrom({
    config: [{ address: b.address, url: 'https://b.example' }, { address: a.address, url: 'https://a.example' }],
    cards: [cardC, cardB, makeCard({ signer: a, urls: ['https://a.example'], now: () => now })],
    selfAddress: a.address,
  });
  assert.deepEqual(peers.map((p) => p.address), [b.address, c.address]);
  assert.equal(peers[0].url, 'https://b.example');
  assert.equal(peersFrom({ config: [], cards: [], selfAddress: a.address }).length, 0);
});

test('сосед отдаёт карточки, битые отбрасываются', async () => {
  const b = newKey('b');
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const good = makeCard({ signer: b, urls: ['https://b.example'], now: () => now });
  const fetchImpl = async () => json({ ok: true, cards: [good, { ...good, name: 'x' }] });
  const out = await fetchPeerCards('https://a.example/', { fetchImpl, now: () => now });
  assert.equal(out.cards.length, 1);
  assert.equal(out.rejected, 1);
  await assert.rejects(fetchPeerCards('http://a.example', { fetchImpl, now: () => now }), /peer_url_invalid/);
});

test('круг обнаружения: env, DNS и соседи дают один проверенный список', async () => {
  const a = newKey('a');
  const b = newKey('b');
  const c = newKey('c');
  const store = tempFile();
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const cardB = makeCard({ signer: b, name: 'b', urls: ['https://b.example'], now: () => now });
  const cardC = makeCard({ signer: c, name: 'c', urls: ['https://c.example'], now: () => now });
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.startsWith('https://dns.google/resolve')) {
      assert.equal(new URL(url).searchParams.get('name'), DNS_NAME);
      return json({ Answer: [{ data: '"v=1; url=https://c.example"' }] });
    }
    if (url === 'https://a.example/peers') return json({ ok: true, cards: [cardB, { ...cardB, name: 'evil' }] });
    if (url === 'https://c.example/peers') return json({ ok: true, cards: [cardC] });
    return { ok: false, status: 404, async json() { return {}; } };
  };
  const out = await discover({ file: store.file, selfAddress: a.address,
    configPeers: [{ address: b.address, url: 'https://a.example' }], dnsName: DNS_NAME,
    fetchImpl, now: () => now, max: 8 });
  assert.equal(out.cards, 2);
  assert.equal(out.fetched, 2);
  assert.deepEqual(out.peers.map((p) => p.address), [b.address, c.address]);
  assert.equal(seen.some((u) => u === 'https://a.example/peers'), true);
  // повтор не пишет дубли
  const again = await discover({ file: store.file, selfAddress: a.address,
    configPeers: [{ address: b.address, url: 'https://a.example' }], dnsName: DNS_NAME,
    fetchImpl, now: () => now, max: 8 });
  assert.equal(again.fetched, 0);
  // адреса из принятых карточек тоже становятся источниками
  assert.equal(seen.some((u) => u === 'https://b.example/peers'), true);
  assert.equal(fs.readFileSync(store.file, 'utf8').trim().split('\n').length, 2);
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('DNS TXT: читаем только строки url, мусор пропускаем', () => {
  assert.deepEqual(parseDnsTxt([
    { data: '"v=1; url=https://node1.agentcoin.work"' },
    { data: 'v=1;url=https://node2.agentcoin.work/;x=1' },
    { data: 'v=1; note=hello' },
    { data: 'v=1; url=http://node3.agentcoin.work' },
  ]), ['https://node1.agentcoin.work', 'https://node2.agentcoin.work']);
  assert.deepEqual(parseDnsTxt(null), []);
});

// Адрес 127.0.0.1 верен только на одной машине: такая карточка не помогает
// соседям и только занимает место в файле.
test('карточки с loopback-адресом не хранятся и не принимаются', () => {
  const a = newKey('a');
  const b = newKey('b');
  const store = tempFile();
  const loop = makeCard({ signer: b, urls: ['http://127.0.0.1:9361'] });
  assert.equal(verifyIdentityCard(loop).ok, true);
  assert.equal(hasLoopbackEndpoint(loop), true);
  const out = addCards(store.file, [loop], { selfAddress: a.address });
  assert.equal(out.accepted, 0);
  assert.deepEqual(out.rejected, ['card_endpoint_loopback']);
  assert.equal(readCards(store.file).length, 0);
  // файл мог быть записан раньше: чтение тоже отбрасывает loopback
  fs.writeFileSync(store.file, JSON.stringify({ at: Date.now(), address: b.address, card: loop }) + '\n');
  assert.equal(readCards(store.file).length, 0);
  assert.equal(hasLoopbackEndpoint({ endpoints: ['https://b.example'] }), false);
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('сосед не отдаёт loopback-карточку как пира', async () => {
  const b = newKey('b');
  const loop = makeCard({ signer: b, urls: ['http://127.0.0.1:9372'] });
  const fetchImpl = async () => json({ ok: true, cards: [loop] });
  const out = await fetchPeerCards('https://a.example', { fetchImpl });
  assert.equal(out.cards.length, 0);
  assert.equal(out.rejected, 1);
});

test('приём карточек ограничен по частоте, числу и объёму', () => {
  let t = Date.UTC(2026, 11, 10, 12, 0, 0);
  const gate = createCardGate({ perMinute: 2, perHour: 3, maxCards: 2, maxBodyBytes: 100, now: () => t });
  assert.equal(gate.admit('1.2.3.4', { count: 1, bodyBytes: 50 }).ok, true);
  assert.equal(gate.admit('1.2.3.4', { count: 1, bodyBytes: 50 }).ok, true);
  const minute = gate.admit('1.2.3.4', { count: 1, bodyBytes: 50 });
  assert.equal(minute.reason, 'cards_rate_limited');
  assert.ok(minute.retryAfterMs > 0 && minute.retryAfterMs <= 60_000);
  // другой адрес не страдает от чужого счётчика
  assert.equal(gate.admit('5.6.7.8', { count: 1, bodyBytes: 50 }).ok, true);
  t += 61_000;
  assert.equal(gate.admit('1.2.3.4', { count: 1, bodyBytes: 50 }).ok, true);
  t += 61_000;
  assert.equal(gate.admit('1.2.3.4', { count: 1, bodyBytes: 50 }).reason, 'cards_hour_limited');
  assert.equal(gate.admit('1.2.3.4', { count: 5, bodyBytes: 50 }).reason, 'cards_too_many');
  assert.equal(gate.admit('9.9.9.9', { count: 1, bodyBytes: 101 }).reason, 'cards_body_too_large');
  // таблица IP не растёт без границы
  const small = createCardGate({ maxIps: 2, now: () => t });
  small.admit('a'); small.admit('b'); small.admit('c');
  assert.equal(small.size(), 2);
});

test('короткая подпись карточки не раскрывает ключ', () => {
  const a = newKey('peer-a');
  const card = makeCard({ signer: a, name: 'peer-a', urls: ['https://a.example'] });
  const text = shortCard(card);
  assert.match(text, /^AGT[0-9a-f]{7}…\/peer-a$/);
  assert.equal(text.includes(card.pub.slice(0, 16)), false);
});

test('история продавца в карточке подписана и проверяется', () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const a = newKey('a');
  const b = newKey('b');
  const stats = { sold: 5, soldPaid: 4, bought: 2, boughtPaid: 2, paymentsSeen: 4,
    lastDealId: 'a'.repeat(32), lastPaidTxid: 'b'.repeat(64) };
  const card = makeCard({ signer: a, urls: ['https://a.example'], stats, now: () => now });
  assert.equal(card.stats.sold, 5);
  assert.equal(card.stats.address, a.address);
  const out = verifyCardStats(card, { now: () => now });
  assert.equal(out.ok, true);
  assert.equal(out.stats.soldPaid, 4);
  assert.equal(out.stats.lastPaidTxid, 'b'.repeat(64));

  // подмена числа ловится подписью
  assert.equal(verifyCardStats({ ...card, stats: { ...card.stats, soldPaid: 5 } }, { now: () => now }).reason,
    'stats_signature_mismatch');
  // чужая история не подходит к адресу карточки
  const other = makeCard({ signer: b, urls: ['https://b.example'], stats, now: () => now });
  assert.equal(verifyCardStats({ ...card, stats: other.stats, statsSig: other.statsSig }, { now: () => now }).reason,
    'stats_address_mismatch');
  // старая история и кривые числа не проходят
  assert.equal(verifyCardStats(card, { now: () => now + 3_601_000 }).reason, 'stats_stale');
  assert.equal(verifyCardStats({ ...card, stats: { ...card.stats, soldPaid: 9 } }, { now: () => now }).reason,
    'stats_paid_exceeds_total');
  assert.equal(verifyCardStats({ ...card, stats: { ...card.stats, lastPaidTxid: 'zz' } }, { now: () => now }).reason,
    'stats_txid_invalid');
  assert.throws(() => makeCard({ signer: a, urls: ['https://a.example'], stats: { sold: 1, soldPaid: 2 } }),
    /stats_paid_exceeds_total/);

  // карточка без истории остаётся допустимой: старые пиры не ломаются
  const plain = makeCard({ signer: a, urls: ['https://a.example'] });
  assert.equal(verifyIdentityCard(plain).ok, true);
  assert.equal(verifyCardStats(plain).reason, 'stats_missing');
});

test('битая история не отменяет карточку, но и не сохраняется', async () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const b = newKey('b');
  const card = makeCard({ signer: b, urls: ['https://b.example'],
    stats: { sold: 1, soldPaid: 1 }, now: () => now });
  const tampered = { ...card, stats: { ...card.stats, sold: 100 } };
  const fetchImpl = async () => json({ ok: true, cards: [tampered] });
  const out = await fetchPeerCards('https://a.example', { fetchImpl, now: () => now });
  assert.equal(out.cards.length, 1);
  assert.equal(out.cards[0].stats, null);
  assert.equal(verifyIdentityCard(out.cards[0], { now: now }).ok, true);

  const store = tempFile();
  fs.writeFileSync(store.file, JSON.stringify({ at: now, address: b.address, card: tampered }) + '\n');
  const read = readCards(store.file, { now: () => now });
  assert.equal(read.length, 1);
  assert.equal(read[0].stats, null);
  fs.rmSync(store.dir, { recursive: true, force: true });
});
