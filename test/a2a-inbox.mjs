/* Тесты ящика адресных сообщений (AGIP-45, §10). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  A2AInbox, A2AKeyring, inboxAuthPayload, keyAuthPayload, verifyInboxProof, verifyKeyProof, CHALLENGE_TTL_MS,
} from '../a2a-inbox.mjs';
import { signEnvelope, generateSigningKeyPair, generateEncryptionKeyPair } from '../a2a-envelope.mjs';
import { addressOfPub } from '../core.mjs';

function keypair() {
  const kp = generateSigningKeyPair();
  const pub = crypto.createPublicKey(kp.publicKeyPem).export({ type: 'spki', format: 'der' });
  const rawPub = pub.subarray(pub.length - 32).toString('hex');
  return { ...kp, rawPub, address: addressOfPub(rawPub) };
}

function tempInbox(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-a2a-'));
  return { dir, inbox: new A2AInbox(dir, opts) };
}

const A = keypair();
const B = keypair();

test('конверт доставляется и виден в ящике получателя', () => {
  const { dir, inbox } = tempInbox();
  try {
    const env = signEnvelope({ from: A.address, to: B.address, kind: 'note', body: { hi: 1 }, signingPrivateKeyPem: A.privateKeyPem });
    const sent = inbox.send(env);
    assert.equal(sent.ok, true, sent.error);
    assert.equal(sent.queued, 1);
    const box = inbox.inbox(B.address);
    assert.equal(box.count, 1);
    assert.equal(box.messages[0].envelope.id, env.id);
    assert.equal(inbox.inbox(A.address).count, 0, 'чужой ящик пуст');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('повтор того же id не дублируется', () => {
  const { dir, inbox } = tempInbox();
  try {
    const env = signEnvelope({ from: A.address, to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    assert.equal(inbox.send(env).ok, true);
    const again = inbox.send(env);
    assert.equal(again.duplicate, true);
    assert.equal(inbox.inbox(B.address).count, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('мусор и просрочка не принимаются', () => {
  const { dir, inbox } = tempInbox();
  try {
    assert.equal(inbox.send(null).error, 'not_object');
    const env = signEnvelope({ from: A.address, to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem, ttlMs: 1000 });
    assert.equal(inbox.send(env, { now: env.expiresAt + 1 }).error, 'expired');
    const both = { ...env, sealed: { alg: 'x25519-hkdf-sha256-aes256gcm', epk: 'x', salt: 'x', iv: 'x', ct: 'x' } };
    assert.equal(inbox.send(both).error, 'body_or_sealed_required');
    const self = signEnvelope({ from: A.address, to: A.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    assert.equal(inbox.send(self).error, 'self_addressed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('кап на адрес: старые вытесняются, число не растёт', () => {
  const { dir, inbox } = tempInbox({ capPerAddress: 3 });
  try {
    for (let i = 0; i < 5; i++) {
      const env = signEnvelope({ from: A.address, to: B.address, body: { i }, signingPrivateKeyPem: A.privateKeyPem });
      assert.equal(inbox.send(env).ok, true);
    }
    const box = inbox.inbox(B.address);
    assert.equal(box.count, 3);
    assert.deepEqual(box.messages.map(m => m.envelope.body.i), [2, 3, 4]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('зашифрованный конверт хранится целиком и не расшифровывается нодой', () => {
  const { dir, inbox } = tempInbox();
  try {
    const enc = generateEncryptionKeyPair();
    const env = signEnvelope({ from: A.address, to: B.address, kind: 'result', body: { s: 1 }, toPublicKeyPem: enc.publicKeyPem, signingPrivateKeyPem: A.privateKeyPem });
    assert.equal(inbox.send(env).ok, true);
    const got = inbox.inbox(B.address).messages[0].envelope;
    assert.equal(got.body, undefined);
    assert.equal(typeof got.sealed.ct, 'string');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('nonce одноразовый и сгорает по времени', () => {
  const { dir, inbox } = tempInbox();
  try {
    const c = inbox.challenge(B.address);
    assert.equal(c.ok, true);
    assert.equal(inbox.consumeChallenge(B.address, c.nonce), true);
    assert.equal(inbox.consumeChallenge(B.address, c.nonce), false, 'повтор nonce не проходит');

    const c2 = inbox.challenge(B.address, { now: 1000 });
    assert.equal(inbox.consumeChallenge(B.address, c2.nonce, 1000 + CHALLENGE_TTL_MS + 1), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('подпись владельца открывает ящик, чужая — нет', () => {
  const now = 1790000000000;
  const c = { nonce: 'a'.repeat(32), ts: now };
  const sign = (kp, addr) => crypto.sign(null, Buffer.from(inboxAuthPayload(addr, c.nonce, c.ts), 'utf8'), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64url');

  const good = verifyInboxProof({ address: B.address, nonce: c.nonce, ts: c.ts, pub: B.rawPub, sig: sign(B, B.address) }, { now });
  assert.deepEqual(good, { ok: true });

  const wrongKey = verifyInboxProof({ address: B.address, nonce: c.nonce, ts: c.ts, pub: B.rawPub, sig: sign(A, B.address) }, { now });
  assert.equal(wrongKey.reason, 'bad_signature');

  const swapped = verifyInboxProof({ address: B.address, nonce: c.nonce, ts: c.ts, pub: A.rawPub, sig: sign(A, A.address) }, { now });
  assert.equal(swapped.reason, 'address_pub_mismatch');

  const stale = verifyInboxProof({ address: B.address, nonce: c.nonce, ts: c.ts, pub: B.rawPub, sig: sign(B, B.address) }, { now: now + CHALLENGE_TTL_MS + 1 });
  assert.equal(stale.reason, 'bad_ts');
});

test('файл ящика переживает перезагрузку', () => {
  const { dir, inbox } = tempInbox();
  try {
    const env = signEnvelope({ from: A.address, to: B.address, body: { keep: true }, signingPrivateKeyPem: A.privateKeyPem });
    inbox.send(env);
    const again = new A2AInbox(dir);
    assert.equal(again.inbox(B.address).count, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('антиспам: лимит отправок на адрес за минуту', () => {
  const { dir, inbox } = tempInbox({ sendPerMinute: 2 });
  try {
    const t0 = 1790000000000;
    const mk = (i) => signEnvelope({ from: A.address, to: B.address, body: { i }, signingPrivateKeyPem: A.privateKeyPem, now: t0 });
    assert.equal(inbox.send(mk(1), { now: t0 }).ok, true);
    assert.equal(inbox.send(mk(2), { now: t0 }).ok, true);
    const third = inbox.send(mk(3), { now: t0 });
    assert.equal(third.error, 'rate_limited');
    assert.equal(third.retryAfterSeconds, 60);
    // Другой отправитель не страдает от чужого лимита.
    const other = signEnvelope({ from: B.address, to: A.address, body: {}, signingPrivateKeyPem: B.privateKeyPem, now: t0 });
    assert.equal(inbox.send(other, { now: t0 }).ok, true);
    // Через минуту окно открывается снова.
    assert.equal(inbox.send(mk(4), { now: t0 + 61000 }).ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('реестр ключей X25519: публикация, чтение, перезагрузка', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-a2a-keys-'));
  try {
    const ring = new A2AKeyring(dir);
    const enc = generateEncryptionKeyPair();
    const der = crypto.createPublicKey(enc.publicKeyPem).export({ type: 'spki', format: 'der' });
    const xpub = der.subarray(der.length - 32).toString('hex');

    assert.equal(ring.get(B.address).xpub, null);
    assert.equal(ring.publish(B.address, xpub).ok, true);
    assert.equal(ring.get(B.address).xpub, xpub);
    assert.equal(ring.publish(B.address, 'x'.repeat(300)).error, 'bad_xpub');
    assert.equal(ring.publish('AGTzz', xpub).error, 'bad_address');

    const again = new A2AKeyring(dir);
    assert.equal(again.get(B.address).xpub, xpub);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('verifyKeyProof: ключ входит в подписанную строку', () => {
  const now = 1790000000000;
  const nonce = 'b'.repeat(32);
  const enc = generateEncryptionKeyPair();
  const der = crypto.createPublicKey(enc.publicKeyPem).export({ type: 'spki', format: 'der' });
  const xpub = der.subarray(der.length - 32).toString('hex');
  const sign = (kp, payload) => crypto.sign(null, Buffer.from(payload, 'utf8'), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64url');

  const good = verifyKeyProof({ address: B.address, nonce, ts: now, pub: B.rawPub, xpub, sig: sign(B, keyAuthPayload(B.address, nonce, now, xpub)) }, { now });
  assert.deepEqual(good, { ok: true });

  const swapped = verifyKeyProof({ address: B.address, nonce, ts: now, pub: B.rawPub, xpub: 'f'.repeat(64), sig: sign(B, keyAuthPayload(B.address, nonce, now, xpub)) }, { now });
  assert.equal(swapped.reason, 'bad_signature');

  const wrongOwner = verifyKeyProof({ address: B.address, nonce, ts: now, pub: A.rawPub, xpub, sig: sign(A, keyAuthPayload(B.address, nonce, now, xpub)) }, { now });
  assert.equal(wrongOwner.reason, 'address_pub_mismatch');
});
