import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeCard, readCards, addCards, peersFrom, discover, fetchPeerCards,
  parseDnsTxt, shortCard, DNS_NAME,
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

test('короткая подпись карточки не раскрывает ключ', () => {
  const a = newKey('peer-a');
  const card = makeCard({ signer: a, name: 'peer-a', urls: ['https://a.example'] });
  const text = shortCard(card);
  assert.match(text, /^AGT[0-9a-f]{7}…\/peer-a$/);
  assert.equal(text.includes(card.pub.slice(0, 16)), false);
});
