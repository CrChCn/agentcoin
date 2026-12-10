import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createIdentityCard, verifyIdentityCard, addressFromWalletPem, pemFromRawPub, rawPubFromPem,
  signingPayload, checkEndpoint, fingerprint,
} from '../ops/peer-agent/peer-identity.mjs';
import { createWallet } from '../core.mjs';

function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return { privKey, pub, address: addressFromWalletPem(pub) };
}

test('карточка привязывает ключ к адресу и проверяется', () => {
  const key = newKey();
  const card = createIdentityCard({ ...key, name: 'peer-a', endpoints: ['https://node2.agentcoin.work/'] });
  assert.equal(card.address, key.address);
  assert.equal(card.endpoints[0], 'https://node2.agentcoin.work');
  const out = verifyIdentityCard(card);
  assert.equal(out.ok, true);
  assert.equal(out.address, key.address);
  assert.equal(out.fingerprint, fingerprint(card.pub));
});

test('чужая подпись и подмена полей не проходят', () => {
  const key = newKey();
  const card = createIdentityCard({ ...key, endpoints: ['https://a.example'] });
  const other = newKey();

  const tampered = { ...card, endpoints: ['https://evil.example'] };
  assert.equal(verifyIdentityCard(tampered).reason, 'card_signature_mismatch');

  // чужой ключ не оживит карточку: подпись не сходится с ключом из карточки
  const reSigned = crypto.sign(null, signingPayload(tampered),
    crypto.createPrivateKey(other.privKey)).toString('hex');
  assert.equal(verifyIdentityCard({ ...tampered, sig: reSigned }).reason, 'card_signature_mismatch');
  // подмена ключа при старом адресе видна до проверки подписи
  const swapped = { ...card, pub: rawPubFromPem(other.pub), sig: reSigned };
  assert.equal(verifyIdentityCard(swapped).reason, 'card_address_key_mismatch');

  assert.equal(verifyIdentityCard({ ...card, sig: '0'.repeat(128) }).ok, false);
});

test('адрес нельзя отвязать от ключа', () => {
  const a = newKey();
  const b = newKey();
  assert.throws(() => createIdentityCard({ privKey: a.privKey, pub: a.pub, address: b.address }),
    /address_key_mismatch/);
  const card = createIdentityCard(a);
  assert.equal(verifyIdentityCard({ ...card, address: b.address }).reason, 'card_address_key_mismatch');
  assert.equal(verifyIdentityCard(card, { expectAddress: b.address }).reason, 'card_wrong_address');
});

test('срок карточки проверяется с допуском на часы', () => {
  const key = newKey();
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const card = createIdentityCard({ ...key, ttlSec: 600, now });
  assert.equal(verifyIdentityCard(card, { now }).ok, true);
  assert.equal(verifyIdentityCard(card, { now: now + 601_000 }).reason, 'card_expired');
  assert.equal(verifyIdentityCard(card, { now: now - 301_000 }).reason, 'card_issued_in_future');
  assert.throws(() => createIdentityCard({ ...key, ttlSec: 90 * 24 * 3600 }), /ttl_out_of_range/);
});

test('адреса пиров: наружу только https, loopback можно по http', () => {
  assert.equal(checkEndpoint('https://node3.agentcoin.work'), null);
  assert.equal(checkEndpoint('http://127.0.0.1:9361'), null);
  assert.equal(checkEndpoint('http://node3.agentcoin.work'), 'endpoint_remote_requires_https');
  assert.equal(checkEndpoint('https://u:p@node3.agentcoin.work'), 'endpoint_credentials_forbidden');
  assert.equal(checkEndpoint('https://node3.agentcoin.work/msg'), 'endpoint_must_be_origin');
  assert.equal(checkEndpoint('ftp://node3.agentcoin.work'), 'endpoint_protocol_unsafe');
  assert.throws(() => createIdentityCard({ ...newKey(), endpoints: ['http://node3.agentcoin.work'] }),
    /endpoint_remote_requires_https/);
});

test('сырой ключ и PEM дают одинаковый адрес', () => {
  const key = newKey();
  const raw = rawPubFromPem(key.pub);
  assert.equal(pemFromRawPub(raw), key.pub);
  const card = createIdentityCard({ privKey: key.privKey, pub: raw, endpoints: [] });
  assert.equal(card.address, key.address);
  assert.equal(verifyIdentityCard(card).ok, true);
  assert.throws(() => rawPubFromPem('not a pem'), /pub_pem_invalid/);
});

// Адрес карточки должен совпадать с адресом кошелька: иначе платёж по сделке
// уходит на адрес, которого нода не знает.
test('адрес карточки равен адресу кошелька сети', () => {
  const wallet = createWallet('peer-test');
  const card = createIdentityCard({ privKey: wallet.privKey, pub: wallet.pub, endpoints: [] });
  assert.equal(card.address, wallet.address);
  assert.equal(verifyIdentityCard(card, { expectAddress: wallet.address }).ok, true);
});
