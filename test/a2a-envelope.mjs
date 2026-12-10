/* Тесты конверта адресных сообщений (AGIP-45). Запуск: node --test test/a2a-envelope.mjs */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  A2A_VERSION, canonicalJson, signEnvelope, openEnvelope, describeEnvelope,
  generateSigningKeyPair, generateEncryptionKeyPair, sealBody, openBody, ReplayGuard,
  MAX_TTL_MS, checkEnvelopeShape,
} from '../a2a-envelope.mjs';
import { addressOfPub } from '../core.mjs';

const addr = () => 'AGT' + crypto.randomBytes(20).toString('hex');
const FROM = addr();
const TO = addr();
// fromPub в конверте — реальный ключ подписи; адрес в этих тестах проверяет ящик.
const kp0 = generateSigningKeyPair();
const FROM_PUB = crypto.createPublicKey(kp0.publicKeyPem).export({ type: 'spki', format: 'der' })
  .subarray(-32).toString('hex');

test('канонический JSON: порядок ключей не влияет', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ a: 2, b: 1 }), canonicalJson({ b: 1, a: 2 }));
  assert.equal(canonicalJson({ a: undefined, b: [1, { d: 4, c: 3 }] }), '{"b":[1,{"c":3,"d":4}]}');
});

test('версия конверта — 2, адрес выводится из fromPub', () => {
  assert.equal(A2A_VERSION, 2);
  assert.equal(addressOfPub(FROM_PUB).length, 43);
});

test('подпись и проверка открытого конверта', () => {
  const kp = generateSigningKeyPair();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, kind: 'note', body: { text: 'привет' }, signingPrivateKeyPem: kp.privateKeyPem });
  assert.equal(env.v, A2A_VERSION);
  assert.equal(env.from, FROM);
  assert.equal(env.fromPub, FROM_PUB);
  const r = openEnvelope(env, { publicKeyPem: kp.publicKeyPem });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.body.text, 'привет');
  assert.equal(r.encrypted, false);
  assert.ok(describeEnvelope(env).bytes > 0);
});

test('подмена тела ломает подпись', () => {
  const kp = generateSigningKeyPair();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: { amount: 1 }, signingPrivateKeyPem: kp.privateKeyPem });
  const bad = { ...env, body: { amount: 1000 } };
  assert.deepEqual(openEnvelope(bad, { publicKeyPem: kp.publicKeyPem }), { ok: false, reason: 'bad_signature' });
});

test('подмена fromPub ломает подпись', () => {
  const kp = generateSigningKeyPair();
  const other = generateSigningKeyPair();
  const otherPub = crypto.createPublicKey(other.publicKeyPem).export({ type: 'spki', format: 'der' })
    .subarray(-32).toString('hex');
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem });
  assert.equal(openEnvelope({ ...env, fromPub: otherPub }, { publicKeyPem: kp.publicKeyPem }).reason, 'bad_signature');
});

test('без fromPub конверт не подписывается и не проходит форму', () => {
  const kp = generateSigningKeyPair();
  assert.throws(() => signEnvelope({ from: FROM, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem }), /bad_from_pub/);
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem });
  const { fromPub, ...without } = env;
  assert.equal(checkEnvelopeShape(without).reason, 'bad_from_pub');
  assert.equal(checkEnvelopeShape({ ...env, fromPub: 'x'.repeat(513) }).reason, 'bad_from_pub');
});

test('старая версия v1 не принимается', () => {
  const kp = generateSigningKeyPair();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem });
  assert.equal(checkEnvelopeShape({ ...env, v: 1 }).reason, 'version_mismatch');
});

test('чужой ключ не подтверждает конверт', () => {
  const kp = generateSigningKeyPair();
  const other = generateSigningKeyPair();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem });
  assert.equal(openEnvelope(env, { publicKeyPem: other.publicKeyPem }).reason, 'bad_signature');
});

test('адрес на себя отвергается', () => {
  const kp = generateSigningKeyPair();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: FROM, body: {}, signingPrivateKeyPem: kp.privateKeyPem });
  assert.equal(openEnvelope(env, { publicKeyPem: kp.publicKeyPem }).reason, 'self_addressed');
});

test('просроченный конверт не принимается', () => {
  const kp = generateSigningKeyPair();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem, ttlMs: 1000 });
  assert.equal(openEnvelope(env, { publicKeyPem: kp.publicKeyPem, now: env.expiresAt + 1 }).reason, 'expired');
});

test('повтор сообщения отсекается ReplayGuard', () => {
  const kp = generateSigningKeyPair();
  const replay = new ReplayGuard();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem });
  assert.equal(openEnvelope(env, { publicKeyPem: kp.publicKeyPem, replay }).ok, true);
  assert.equal(openEnvelope(env, { publicKeyPem: kp.publicKeyPem, replay }).reason, 'replay');
});

test('TTL больше предела не подписывается', () => {
  const kp = generateSigningKeyPair();
  const env = signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, body: {}, signingPrivateKeyPem: kp.privateKeyPem, ttlMs: MAX_TTL_MS * 10 });
  assert.equal(env.expiresAt - env.createdAt, MAX_TTL_MS);
});

test('запечатанное тело: только получатель читает', () => {
  const sign = generateSigningKeyPair();
  const enc = generateEncryptionKeyPair();
  const env = signEnvelope({
    from: FROM, fromPub: FROM_PUB, to: TO, kind: 'result', body: { secret: 42 }, toPublicKeyPem: enc.publicKeyPem,
    signingPrivateKeyPem: sign.privateKeyPem,
  });
  assert.ok(env.sealed && !env.body);
  const opened = openEnvelope(env, { publicKeyPem: sign.publicKeyPem });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.encrypted, true);
  assert.equal(opened.body, undefined);
  const aad = `${FROM}|${TO}|${env.id}`;
  assert.deepEqual(openBody(env.sealed, enc.privateKeyPem, { aad }), { secret: 42 });

  const stranger = generateEncryptionKeyPair();
  assert.throws(() => openBody(env.sealed, stranger.privateKeyPem, { aad }), /bad_ciphertext/);
});

test('AAD связывает шифротекст с заголовком', () => {
  const enc = generateEncryptionKeyPair();
  const sealed = sealBody({ a: 1 }, enc.publicKeyPem, { aad: 'one' });
  assert.throws(() => openBody(sealed, enc.privateKeyPem, { aad: 'two' }), /bad_ciphertext/);
  assert.deepEqual(openBody(sealed, enc.privateKeyPem, { aad: 'one' }), { a: 1 });
});

test('неизвестный тип не подписывается', () => {
  const kp = generateSigningKeyPair();
  assert.throws(() => signEnvelope({ from: FROM, fromPub: FROM_PUB, to: TO, kind: 'nope', body: {}, signingPrivateKeyPem: kp.privateKeyPem }), /unknown_kind/);
});
