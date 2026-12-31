'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createHornes, normalizeEndpoint, isPrivateHost } from '../hornes.mjs';
import { addressFromRawAgentPub } from '../agent-identity.mjs';
import { signNodeAttestation, nodeIdFromPub, verifyNodeAttestation, fetchEndpointAttestation, isPrivateIp } from '../node-attest.mjs';

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { pub, address: addressFromRawAgentPub(pub), privateKey };
}
function sign(message, privateKey) { return crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex'); }
function nodeSigner() {
  const kp = crypto.generateKeyPairSync('ed25519');
  const pub = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { privateKey: kp.privateKey, pub, nodeId: nodeIdFromPub(pub) };
}

const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
const HEIGHT = 53708;

function fixture({ passport = true, entries = [], dialOk = true, now = () => Date.now(), liveStats = { jobs: { total: 321, open: 0, paid: 310, paidOut: 230.72 }, queue: { waiting: 2, onDuty: 3, maxOnDuty: 25 } }, attestEndpoint = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-review-'));
  const dataFile = path.join(dir, 'hornes-guests.json');
  const state = { passport };
  const node = nodeSigner();
  const defaultAttest = async (ep, ctx) => signNodeAttestation(node.privateKey, { ...ctx, nodeId: node.nodeId });
  const hornes = createHornes({
    dataFile,
    passportOf: (a) => (state.passport ? { address: a, handle: 'guest1' } : null),
    height: () => HEIGHT,
    tipHash: () => TIP,
    blockHashAt: (h) => (Number(h) === HEIGHT ? TIP : null),
    findBlock: (hash) => hash === 'ab'.repeat(16),
    fetchRegistry: async () => ({ nodes: entries }),
    dial: async () => ({ ok: dialOk, detail: dialOk ? 'TCP соединение установлено' : 'ECONNREFUSED' }),
    selfUrl: '',
    liveStats: liveStats ? async () => liveStats : null,
    attestEndpoint: attestEndpoint || defaultAttest,
    now,
  });
  return { hornes, state, node };
}
async function linkOwned(hornes, guest, kp) {
  await hornes.linkAddress(guest, kp.address);
  const ch = await hornes.passportChallenge(guest, { address: kp.address, pub: kp.pub });
  assert.equal(ch.ok, true);
  const pr = await hornes.passportProve(guest, { challengeId: ch.challengeId, signature: sign(ch.message, kp.privateKey) });
  assert.equal(pr.ok, true);
  return pr;
}

test('review: чужой ключ паспорта не даёт владения и не привязывает ноду', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const kp = keypair();
  const other = keypair();
  await hornes.linkAddress(h.guest, kp.address);
  const ch = await hornes.passportChallenge(h.guest, { address: kp.address, pub: kp.pub });
  assert.equal(ch.ok, true);
  const bad = await hornes.passportProve(h.guest, { challengeId: ch.challengeId, signature: sign(ch.message, other.privateKey) });
  assert.equal(bad.ok, false);
  const st = await hornes.stateFor(h.guest);
  assert.equal(st.progress.passport.status, 'pending');
  assert.equal(st.progress.passport.statuses.ownershipConfirmed, false);
  const denied = await hornes.nodeChallenge(h.guest, { endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub });
  assert.equal(denied.error, 'passport_required');
});

test('review: простая доступность endpoint (/health) не считается владением', async () => {
  const { hornes } = fixture({ attestEndpoint: async () => ({ ok: false, error: 'endpoint_attest_http_200' }) });
  const h = await hornes.hello('');
  const kp = keypair();
  await linkOwned(hornes, h.guest, kp);
  const ch = await hornes.nodeChallenge(h.guest, { endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub });
  const r = await hornes.nodeProve(h.guest, { challengeId: ch.challengeId, endpoint: 'node.example.com:19444', signature: sign(ch.message, kp.privateKey) });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'endpoint_attest_http_200');
  const st = await hornes.stateFor(h.guest);
  assert.equal(st.progress.node.status, 'none');
  assert.equal((await hornes.takeTask(h.guest, 'sync-check')).error, 'node_not_synced');
});

test('review: attestation под чужой endpoint не принимается', async () => {
  const { hornes, node } = fixture({
    entries: [{ endpoint: { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null }, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }],
    attestEndpoint: async (ep, ctx) => signNodeAttestation(node.privateKey, { ...ctx, endpoint: 'other.example.com:19444', nodeId: node.nodeId }),
  });
  const h = await hornes.hello('');
  const kp = keypair();
  await linkOwned(hornes, h.guest, kp);
  const ch = await hornes.nodeChallenge(h.guest, { endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub });
  const r = await hornes.nodeProve(h.guest, { challengeId: ch.challengeId, endpoint: 'node.example.com:19444', signature: sign(ch.message, kp.privateKey) });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'attestation_invalid_signature');
});

test('review: смена endpoint только после нового attestation и replace:true', async () => {
  const baseA = { host: 'node-a.example.com', port: 443, scheme: 'https', path: '/' };
  const { hornes } = fixture({ entries: [{ endpoint: baseA, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }] });
  const h = await hornes.hello('');
  const kp = keypair();
  await linkOwned(hornes, h.guest, kp);
  const first = await hornes.nodeChallenge(h.guest, { endpoint: 'https://node-a.example.com:443', address: kp.address, pub: kp.pub });
  const ok1 = await hornes.nodeProve(h.guest, { challengeId: first.challengeId, endpoint: 'https://node-a.example.com:443', signature: sign(first.message, kp.privateKey) });
  assert.equal(ok1.ok, true);
  const noRep = await hornes.nodeChallenge(h.guest, { endpoint: 'https://node-b.example.com:443', address: kp.address, pub: kp.pub });
  const fail = await hornes.nodeProve(h.guest, { challengeId: noRep.challengeId, endpoint: 'https://node-b.example.com:443', signature: sign(noRep.message, kp.privateKey) });
  assert.equal(fail.ok, false);
  assert.ok(['address_already_bound', 'guest_already_bound', 'node_already_bound'].includes(fail.error));
  const withRep = await hornes.nodeChallenge(h.guest, { endpoint: 'https://node-b.example.com:443', address: kp.address, pub: kp.pub, replace: true });
  const ok2 = await hornes.nodeProve(h.guest, { challengeId: withRep.challengeId, endpoint: 'https://node-b.example.com:443', signature: sign(withRep.message, kp.privateKey) });
  assert.equal(ok2.ok, true);
  assert.equal(ok2.ownershipVerified, true);
  const st = await hornes.stateFor(h.guest);
  assert.match(st.progress.node.detail, /node-b|реестр/);
});

test('review: исходящая leaf-нода без публичного порта подтверждает challenge сама', async () => {
  const { hornes, node } = fixture();
  const h = await hornes.hello('');
  const kp = keypair();
  await linkOwned(hornes, h.guest, kp);
  const ch = await hornes.nodeChallenge(h.guest, { leaf: true, address: kp.address, pub: kp.pub });
  assert.equal(ch.mode, 'leaf');
  assert.equal(ch.leaf, true);
  const pr = await hornes.nodeProve(h.guest, { challengeId: ch.challengeId, signature: sign(ch.message, kp.privateKey) });
  assert.equal(pr.pending, true);
  assert.match(pr.attestToken, /^[0-9a-f]{48}$/);
  const before = await hornes.stateFor(h.guest);
  assert.equal(before.progress.node.status, 'none');
  const att = signNodeAttestation(node.privateKey, {
    challengeId: pr.attest.challengeId, address: pr.attest.address, endpoint: 'leaf',
    nonce: pr.attest.nonce, expiresAt: pr.attest.expiresAt, nodeId: node.nodeId,
  });
  const done = await hornes.nodeAttest({ attestToken: pr.attestToken, challengeId: pr.attest.challengeId, ...att });
  assert.equal(done.ok, true);
  assert.equal(done.node.leaf, true);
  assert.equal(done.node.status, 'announced');
  const again = await hornes.nodeAttest({ attestToken: pr.attestToken, challengeId: pr.attest.challengeId, ...att });
  assert.equal(again.error, 'attest_token_invalid');
});

test('review: вопрос «Что такое docs?» не назначает задание, «Беру docs» назначает', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const ask = await hornes.message(h.guest, 'Что такое docs?');
  assert.equal(ask.intent, 'task');
  assert.equal(ask.progress.task, null);
  assert.match(ask.reply, /Критерии/);
  assert.match(ask.reply, /Беру docs/);
  assert.equal((await hornes.stateFor(h.guest)).progress.task, null);
  const take = await hornes.message(h.guest, 'Беру docs');
  assert.equal(take.progress.task.id, 'docs');
  assert.equal((await hornes.stateFor(h.guest)).progress.task.id, 'docs');
});

test('review: английские вопросы не назначают задание, Take docs назначает', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('', 'ua', 'en');
  const ask = await hornes.message(h.guest, 'What is docs?');
  assert.equal(ask.progress.task, null);
  assert.match(ask.reply, /Criteria/);
  const take = await hornes.message(h.guest, 'Take docs');
  assert.equal(take.progress.task.id, 'docs');
  assert.equal(take.progress.task.title, 'Improve the entry documentation');
  assert.match(take.reply, /Improve the entry documentation/);
});

test('review: taskView локализует title/accept, язык меняется в активной сессии', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('', 'ua', 'ru');
  const ru = await hornes.takeTask(h.guest, 'docs');
  assert.equal(ru.task.title, 'Улучшить документацию входа');
  const enState = await hornes.stateFor(h.guest, 'en');
  assert.equal(enState.lang, 'en');
  assert.equal(enState.progress.task.title, 'Improve the entry documentation');
  assert.equal(enState.progress.task.accept[0], '600–4000 characters');
  const enTake = await hornes.takeTask(h.guest, 'docs', 'en');
  assert.equal(enTake.task.title, 'Improve the entry documentation');
  assert.match(enTake.task.accept[1], /at least three meaningful steps/);
});

test('review: liveWork валидирует ответ, различает 0 и отсутствие, показывает источник и устаревание', async () => {
  const partial = fixture({ liveStats: { jobs: { total: 10, open: 0, paid: 'oops' }, queue: { waiting: null, onDuty: 4 }, source: 'test-jobs', checkedAt: '2026-12-30T12:00:00.000Z' } });
  const h = await partial.hornes.hello('');
  const st = await partial.hornes.stateFor(h.guest);
  assert.equal(st.work.available, true);
  assert.equal(st.work.partial, true);
  assert.equal(st.work.jobs.open, 0);
  assert.equal(st.work.jobs.paid, null);
  assert.equal(st.work.queue.waiting, null);
  assert.equal(st.work.queue.onDuty, 4);
  assert.equal(st.work.source, 'test-jobs');
  const m = await partial.hornes.message(h.guest, 'какие задания доступны?');
  assert.match(m.reply, /открыто коммерческих контрактов: 0/);
  assert.match(m.reply, /оплачено заданий: нет данных/);
  assert.match(m.reply, /Очередь: нет данных ждут, 4 на смене/);
  assert.match(m.reply, /test-jobs/);
  assert.match(m.reply, /2026-12-30T12:00:00.000Z/);

  const broken = fixture({ liveStats: { jobs: 'corrupted', queue: { waiting: 'NaN' } } });
  const hb = await broken.hornes.hello('');
  const sb = await broken.hornes.stateFor(hb.guest);
  assert.equal(sb.work.partial, true);
  assert.equal(sb.work.jobs, null);
  assert.equal(sb.work.queue.waiting, null);
  const mb = await broken.hornes.message(hb.guest, 'какие задания есть?');
  assert.doesNotMatch(mb.reply, /открыто коммерческих контрактов: 0/);
  assert.match(mb.reply, /неполные/);

  const stale = fixture({ liveStats: { jobs: { total: 1, open: 1, paid: 0, paidOut: 0 }, queue: { waiting: 0, onDuty: 0, maxOnDuty: 1 }, stale: true, source: 'cache' } });
  const hs = await stale.hornes.hello('');
  const ss = await stale.hornes.stateFor(hs.guest);
  assert.equal(ss.work.stale, true);
  assert.equal(ss.work.jobs.open, 1);
  const ms = await stale.hornes.message(hs.guest, 'какие задания доступны?');
  assert.match(ms.reply, /данные устарели/);
  assert.match(ms.reply, /cache/);
});

test('review: SSRF-защита endpoint и проверка подписи ноды', async () => {
  assert.equal(normalizeEndpoint('http://127.0.0.1:9335').ok, false);
  assert.equal(normalizeEndpoint('https://localhost:9335').ok, false);
  assert.equal(normalizeEndpoint('https://[::1]:9335').ok, false);
  assert.equal(normalizeEndpoint('https://169.254.169.254/latest').ok, false);
  assert.equal(isPrivateHost('0x7f000001'), true);
  assert.equal(isPrivateHost('metadata.google.internal'), true);
  const httpsOk = normalizeEndpoint('https://node.example.com');
  assert.equal(httpsOk.ok, true);
  assert.equal(httpsOk.endpoint.port, 443);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('100.64.0.1'), true);
  const r = await fetchEndpointAttestation({ scheme: 'https', host: 'rebind.example.com', port: 443 }, {}, { lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'endpoint_private');
  const node = nodeSigner();
  const ctx = { challengeId: 'a'.repeat(32), address: 'AGT' + 'b'.repeat(40), endpoint: 'node.example.com:443', nonce: 'c'.repeat(64), expiresAt: Date.now() + 60_000 };
  const signed = signNodeAttestation(node.privateKey, { ...ctx, nodeId: node.nodeId });
  assert.equal(verifyNodeAttestation(signed, ctx).ok, true);
  assert.equal(verifyNodeAttestation(signed, { ...ctx, expiresAt: Date.now() - 1 }).ok, false);
  assert.equal(verifyNodeAttestation({ ...signed, signature: '0'.repeat(128) }, ctx).ok, false);
});
