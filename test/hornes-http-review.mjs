'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { handleHornes } from '../hornes-http.mjs';
import { createHornes } from '../hornes.mjs';
import { addressFromRawAgentPub } from '../agent-identity.mjs';
import { signNodeAttestation, nodeIdFromPub } from '../node-attest.mjs';

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { pub, address: addressFromRawAgentPub(pub), privateKey };
}
const sign = (m, k) => crypto.sign(null, Buffer.from(m, 'utf8'), k).toString('hex');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-http-review-'));
const kp = keypair();
const nodeKp = crypto.generateKeyPairSync('ed25519');
const nodePub = nodeKp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
const nodeId = nodeIdFromPub(nodePub);
const entry = { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null };
const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
const hornes = createHornes({
  dataFile: path.join(dir, 'guests.json'),
  passportOf: (a) => (a === kp.address ? { address: a, handle: 'http1' } : null),
  height: () => 100,
  tipHash: () => TIP,
  blockHashAt: () => TIP,
  fetchRegistry: async () => ({ nodes: [{ endpoint: entry, height: 100, tipHash: TIP, lastSeen: new Date().toISOString() }] }),
  dial: async () => ({ ok: true, detail: 'TCP' }),
  selfUrl: '',
  liveStats: async () => ({ jobs: { total: 1, open: 0, paid: 1, paidOut: 1 }, queue: { waiting: 0, onDuty: 0, maxOnDuty: 1 }, source: 'test', checkedAt: '2026-12-30T00:00:00.000Z' }),
  attestEndpoint: async (ep, ctx) => signNodeAttestation(nodeKp.privateKey, { ...ctx, nodeId }),
});
let ipN = 1;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (r, code, body) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); };
  let raw = '';
  for await (const c of req) raw += c;
  try {
    const handled = await handleHornes({ req, res, url, json, hornes, ip: '198.51.100.' + (++ipN), readBody: async () => (raw ? JSON.parse(raw) : {}) });
    if (handled === false) json(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error('HTTP_REVIEW_ERROR', e && e.stack || e);
    try { json(res, 500, { ok: false, error: String(e && e.message || e) }); } catch {}
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => { try { server.closeAllConnections(); } catch {} server.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));

test('http review: EN ошибки и прямые вызовы без повторного hello, смена языка', async () => {
  const noGuest = await post('/hornes/task', { guest: '', id: 'docs', lang: 'en' });
  assert.equal(noGuest.status, 401);
  assert.match(noGuest.body.hint, /start with POST \/hornes\/hello/);
  const h = await post('/hornes/hello', { lang: 'ru' });
  assert.equal(h.status, 200);
  const guest = h.body.guest;
  // Прямой вызов API без hello: язык из тела запроса.
  const take = await post('/hornes/task', { guest, id: 'docs', lang: 'en' });
  assert.equal(take.status, 200);
  assert.equal(take.body.task.title, 'Improve the entry documentation');
  assert.equal(take.body.task.accept[0], '600–4000 characters');
  // Смена языка в активной сессии через state?lang=.
  const st = await fetch(base + '/hornes/state?lang=ru', { headers: { 'x-hornes-guest': guest } }).then((r) => r.json());
  assert.equal(st.lang, 'ru');
  assert.equal(st.progress.task.title, 'Улучшить документацию входа');
  const stEn = await fetch(base + '/hornes/state?lang=en', { headers: { authorization: 'Bearer ' + guest } }).then((r) => r.json());
  assert.equal(stEn.lang, 'en');
  assert.equal(stEn.progress.task.title, 'Improve the entry documentation');
});

test('http review: паспорт получает владение только после challenge+prove', async () => {
  const h = await post('/hornes/hello', { lang: 'ru' });
  const guest = h.body.guest;
  const link = await post('/hornes/link', { guest, address: kp.address, lang: 'en' });
  assert.equal(link.status, 200);
  assert.equal(link.body.statuses.addressFound, true);
  assert.equal(link.body.statuses.passportExists, true);
  assert.equal(link.body.statuses.ownershipConfirmed, false);
  assert.equal(link.body.statuses.linked, false);
  const denied = await post('/hornes/node/challenge', { guest, endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub, lang: 'en' });
  assert.equal(denied.body.error, 'passport_required');
  assert.match(denied.body.hint, /passport ownership/);
  const ch = await post('/hornes/passport/challenge', { guest, address: kp.address, pub: kp.pub, lang: 'en' });
  assert.equal(ch.status, 200);
  assert.equal(ch.body.statuses.ownershipConfirmed, false);
  const wrong = await post('/hornes/passport/prove', { guest, challengeId: ch.body.challengeId, signature: sign(ch.body.message, keypair().privateKey), lang: 'en' });
  assert.equal(wrong.status, 409);
  const ch2 = await post('/hornes/passport/challenge', { guest, address: kp.address, pub: kp.pub, lang: 'en' });
  const ok = await post('/hornes/passport/prove', { guest, challengeId: ch2.body.challengeId, signature: sign(ch2.body.message, kp.privateKey), lang: 'en' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.passport.status, 'issued');
  assert.equal(ok.body.statuses.ownershipConfirmed, true);
  assert.equal(ok.body.statuses.linked, true);
  const nodeCh = await post('/hornes/node/challenge', { guest, endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub, lang: 'en' });
  assert.equal(nodeCh.status, 200);
  const nodePr = await post('/hornes/node/prove', { guest, challengeId: nodeCh.body.challengeId, endpoint: 'node.example.com:19444', signature: sign(nodeCh.body.message, kp.privateKey), lang: 'en' });
  assert.equal(nodePr.status, 200);
  assert.equal(nodePr.body.node.status, 'synced');
  assert.equal(nodePr.body.ownershipVerified, true);
});

test('http review: /hornes/node/attest принимает исходящую leaf-ноду без гостевого ключа', async () => {
  const h = await post('/hornes/hello', { lang: 'en' });
  const guest = h.body.guest;
  await post('/hornes/link', { guest, address: kp.address, lang: 'en' });
  const ch0 = await post('/hornes/passport/challenge', { guest, address: kp.address, pub: kp.pub, lang: 'en' });
  await post('/hornes/passport/prove', { guest, challengeId: ch0.body.challengeId, signature: sign(ch0.body.message, kp.privateKey), lang: 'en' });
  const ch = await post('/hornes/node/challenge', { guest, leaf: true, replace: true, address: kp.address, pub: kp.pub, lang: 'en' });
  assert.equal(ch.status, 200);
  const pr = await post('/hornes/node/prove', { guest, challengeId: ch.body.challengeId, signature: sign(ch.body.message, kp.privateKey), lang: 'en' });
  assert.equal(pr.status, 200);
  assert.equal(pr.body.pending, true);
  const att = signNodeAttestation(nodeKp.privateKey, {
    challengeId: pr.body.attest.challengeId, address: pr.body.attest.address, endpoint: 'leaf',
    nonce: pr.body.attest.nonce, expiresAt: pr.body.attest.expiresAt, nodeId,
  });
  const done = await post('/hornes/node/attest', { attestToken: pr.body.attestToken, challengeId: pr.body.attest.challengeId, ...att, lang: 'en' });
  assert.equal(done.status, 200);
  assert.equal(done.body.mode, 'leaf');
  assert.equal(done.body.node.leaf, true);
  assert.equal(done.body.node.status, 'announced');
});
