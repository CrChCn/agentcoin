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
import { signEnvelope, generateSigningKeyPair, generateEncryptionKeyPair, A2A_VERSION } from '../a2a-envelope.mjs';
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

const from = (kp) => ({ from: kp.address, fromPub: kp.rawPub });

test('конверт доставляется и виден в ящике получателя', () => {
  const { dir, inbox } = tempInbox();
  try {
    const env = signEnvelope({ ...from(A), to: B.address, kind: 'note', body: { hi: 1 }, signingPrivateKeyPem: A.privateKeyPem });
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
    const env = signEnvelope({ ...from(A), to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    assert.equal(inbox.send(env).ok, true);
    const again = inbox.send(env);
    assert.equal(again.duplicate, true);
    assert.equal(again.status, 409);
    assert.equal(again.error, 'replay_or_duplicate');
    assert.equal(inbox.inbox(B.address).count, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('мусор и просрочка не принимаются', () => {
  const { dir, inbox } = tempInbox();
  try {
    const obj = inbox.send(null);
    assert.equal(obj.error, 'bad_envelope');
    assert.equal(obj.reason, 'not_object');
    const env = signEnvelope({ ...from(A), to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem, ttlMs: 1000 });
    assert.equal(inbox.send(env, { now: env.expiresAt + 1 }).reason, 'expired');
    const both = { ...env, sealed: { alg: 'x25519-hkdf-sha256-aes256gcm', epk: 'x', salt: 'x', iv: 'x', ct: 'x' } };
    assert.equal(inbox.send(both).reason, 'body_or_sealed_required');
    const self = signEnvelope({ ...from(A), to: A.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    assert.equal(inbox.send(self).reason, 'self_addressed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('конверт v1 не принимается', () => {
  const { dir, inbox } = tempInbox();
  try {
    const env = signEnvelope({ ...from(A), to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    const old = { ...env, v: 1 };
    const r = inbox.send(old);
    assert.equal(r.error, 'bad_envelope');
    assert.equal(r.reason, 'version_mismatch');
    assert.equal(inbox.inbox(B.address).count, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('отправитель: верный ключ проходит, чужой адрес и чужая подпись — нет', () => {
  const { dir, inbox } = tempInbox();
  try {
    // Подпись ключом A, но адрес и fromPub — жертвы B: адрес не выводится из ключа.
    const spoofEnv = signEnvelope({ from: B.address, fromPub: B.rawPub, to: A.address, body: { x: 1 }, signingPrivateKeyPem: A.privateKeyPem });
    const spoof = inbox.send(spoofEnv);
    assert.equal(spoof.ok, false);
    assert.equal(spoof.status, 401);
    assert.equal(spoof.reason, 'bad_signature');
    assert.equal(inbox.inbox(A.address).count, 0, 'подделка не попала в ящик');

    // from указывает на B, а ключ в конверте — A.
    const mismatchEnv = signEnvelope({ from: B.address, fromPub: A.rawPub, to: A.address, body: { x: 2 }, signingPrivateKeyPem: A.privateKeyPem });
    const mismatch = inbox.send(mismatchEnv);
    assert.equal(mismatch.status, 403);
    assert.equal(mismatch.reason, 'from_pub_mismatch');
    assert.equal(inbox.inbox(A.address).count, 0);

    // Ключ не Ed25519.
    const enc = generateEncryptionKeyPair();
    const wrongType = signEnvelope({ ...from(A), to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    wrongType.fromPub = enc.publicKeyPem;
    const bad = inbox.send(wrongType);
    assert.equal(bad.error, 'bad_envelope');
    assert.equal(bad.reason, 'wrong_sender_key_type');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('кап на адрес: старые вытесняются, число не растёт', () => {
  const { dir, inbox } = tempInbox({ capPerAddress: 3 });
  try {
    for (let i = 0; i < 5; i++) {
      const env = signEnvelope({ ...from(A), to: B.address, body: { i }, signingPrivateKeyPem: A.privateKeyPem });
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
    const env = signEnvelope({ ...from(A), to: B.address, kind: 'result', body: { s: 1 }, toPublicKeyPem: enc.publicKeyPem, signingPrivateKeyPem: A.privateKeyPem });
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
    const env = signEnvelope({ ...from(A), to: B.address, body: { keep: true }, signingPrivateKeyPem: A.privateKeyPem });
    inbox.send(env);
    const again = new A2AInbox(dir);
    assert.equal(again.inbox(B.address).count, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('replay-индекс переживает перезагрузку', () => {
  const { dir, inbox } = tempInbox();
  try {
    const env = signEnvelope({ ...from(A), to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    assert.equal(inbox.send(env).ok, true);
    const again = new A2AInbox(dir);
    const replay = again.send(env);
    assert.equal(replay.status, 409);
    assert.equal(replay.error, 'replay_or_duplicate');
    assert.equal(again.inbox(B.address).count, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('недоступный диск не выдаёт успешное принятие', () => {
  const { dir, inbox } = tempInbox();
  try {
    fs.mkdirSync(path.join(dir, 'a2a-inbox.json.tmp'));
    const env = signEnvelope({ ...from(A), to: B.address, body: {}, signingPrivateKeyPem: A.privateKeyPem });
    const r = inbox.send(env);
    assert.equal(r.ok, false);
    assert.equal(r.status, 503);
    assert.equal(r.error, 'inbox_persist_failed');
    assert.equal(inbox.has(env.id), false, 'память откатана');
    assert.equal(inbox.inbox(B.address).count, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('лимит IP и общий срабатывает до проверки подписи', () => {
  const { dir, inbox } = tempInbox({ ipPerMinute: 2, globalPerMinute: 3 });
  try {
    const t0 = 1790000000000;
    assert.equal(inbox.allowIp('1.1.1.1', t0).ok, true);
    assert.equal(inbox.allowIp('1.1.1.1', t0).ok, true);
    const third = inbox.allowIp('1.1.1.1', t0);
    assert.equal(third.ok, false);
    assert.equal(third.scope, 'ip');
    assert.ok(third.retryAfterSeconds >= 1 && third.retryAfterSeconds <= 60);
    assert.equal(inbox.allowIp('2.2.2.2', t0).ok, true, 'другой IP не страдает');
    const global = inbox.allowIp('3.3.3.3', t0);
    assert.equal(global.ok, false);
    assert.equal(global.scope, 'global');
    assert.equal(inbox.allowIp('1.1.1.1', t0 + 61000).ok, true, 'окно открывается');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('антиспам: лимит отправок на адрес за минуту', () => {
  const { dir, inbox } = tempInbox({ sendPerMinute: 2 });
  try {
    const t0 = 1790000000000;
    const mk = (i) => signEnvelope({ ...from(A), to: B.address, body: { i }, signingPrivateKeyPem: A.privateKeyPem, now: t0 });
    assert.equal(inbox.send(mk(1), { now: t0 }).ok, true);
    assert.equal(inbox.send(mk(2), { now: t0 }).ok, true);
    const third = inbox.send(mk(3), { now: t0 });
    assert.equal(third.error, 'rate_limited');
    assert.equal(third.status, 429);
    assert.equal(third.retryAfterSeconds, 60);
    // Другой отправитель не страдает от чужого лимита.
    const other = signEnvelope({ ...from(B), to: A.address, body: {}, signingPrivateKeyPem: B.privateKeyPem, now: t0 });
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

test('реестр ключей отвергает не-X25519 и приватный ключ', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-a2a-keys-'));
  try {
    const ring = new A2AKeyring(dir);
    const sign = generateSigningKeyPair();
    assert.equal(ring.publish(B.address, sign.publicKeyPem).error, 'xpub_not_x25519');
    assert.equal(ring.publish(B.address, sign.privateKeyPem).error, 'private_key_not_allowed');
    assert.equal(ring.get(B.address).xpub, null);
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

test('verifyKeyProof: тип ключа проверяет сервер', () => {
  const now = 1790000000000;
  const nonce = 'c'.repeat(32);
  const sign = (kp, payload) => crypto.sign(null, Buffer.from(payload, 'utf8'), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64url');
  const ed = generateSigningKeyPair();
  const r1 = verifyKeyProof({ address: B.address, nonce, ts: now, pub: B.rawPub, xpub: ed.publicKeyPem, sig: sign(B, keyAuthPayload(B.address, nonce, now, ed.publicKeyPem)) }, { now });
  assert.equal(r1.reason, 'xpub_not_x25519');
  const r2 = verifyKeyProof({ address: B.address, nonce, ts: now, pub: B.rawPub, xpub: ed.privateKeyPem.slice(0, 200), sig: sign(B, keyAuthPayload(B.address, nonce, now, ed.privateKeyPem.slice(0, 200))) }, { now });
  assert.equal(r2.reason, 'private_key_not_allowed');
});

/* Квота хранения на IP: лимит скорости не защищает диск, поэтому у одного
   адреса есть свой кап, и старые его сообщения уходят первыми. */
test('квота на IP: старые сообщения одного адреса вытесняются, чужие остаются', () => {
  // лимит скорости снят: проверяем именно квоту хранения
  const { dir, inbox } = tempInbox({ capPerIp: 5, capPerAddress: 50, capTotal: 1000, sendPerMinute: 1000 });
  try {
    const floodIp = '203.0.113.7';
    const otherIp = '198.51.100.9';
    const seen = [];
    for (let i = 0; i < 20; i++) {
      const env = signEnvelope({ ...from(A), to: B.address, body: { n: i }, signingPrivateKeyPem: A.privateKeyPem });
      const r = inbox.send(env, { ip: floodIp });
      assert.equal(r.ok, true, r.error);
      assert.ok(r.ipQueued <= 5, `после ${i + 1} отправок у IP ${r.ipQueued} сообщений`);
      seen.push(env.id);
    }
    const box = inbox.inbox(B.address);
    assert.equal(box.count, 5, 'у ящика должно остаться ровно capPerIp сообщений');
    const bodies = box.messages.map(m => m.envelope.body.n);
    assert.deepEqual(bodies, [15, 16, 17, 18, 19], 'должны остаться самые новые');
    const ids = box.messages.map(m => m.envelope.id);
    for (const old of seen.slice(0, 15)) assert.equal(ids.includes(old), false, 'старое сообщение не вытеснено');

    // другой IP не задет вытеснением
    const quiet = signEnvelope({ ...from(A), to: B.address, body: { n: 99 }, signingPrivateKeyPem: A.privateKeyPem });
    const quietSend = inbox.send(quiet, { ip: otherIp });
    assert.equal(quietSend.ok, true);
    const after = inbox.inbox(B.address);
    assert.equal(after.count, 6);
    assert.ok(after.messages.some(m => m.envelope.id === quiet.id), 'чужое сообщение потерялось');
    // и отправитель тоже может слать: квота по IP, а не по адресу
    const total = inbox.messages.length;
    assert.ok(total <= 1000, 'общий кап не превышен');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('квота на IP: запрос без IP не вытесняет и не считается чужим', () => {
  const { dir, inbox } = tempInbox({ capPerIp: 3, capPerAddress: 50, capTotal: 1000 });
  try {
    for (let i = 0; i < 6; i++) {
      const env = signEnvelope({ ...from(A), to: B.address, body: { n: i }, signingPrivateKeyPem: A.privateKeyPem });
      const r = inbox.send(env);
      assert.equal(r.ok, true, r.error);
      assert.equal(r.ipQueued, null);
    }
    assert.equal(inbox.inbox(B.address).count, 6, 'без IP вытеснения по квоте нет');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
