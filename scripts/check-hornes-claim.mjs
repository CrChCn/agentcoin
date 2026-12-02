#!/usr/bin/env node
/* check-hornes-claim.mjs — локальный прогон сценария «нода → паспорт» без сети.
 *
 *   node scripts/check-hornes-claim.mjs
 *
 * Поднимает настоящий hornesFetch из registry-worker/hornes.js на node:sqlite
 * (D1-совместимый адаптер) с реальными ed25519-ключами. Сеть подменена: реестр
 * паспортов и WS-адрес ноды отвечают из мока, поэтому проверка не зависит от
 * живости продакшена и не пишет в него.
 */
'use strict';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hornesFetch, roomHtml } from '../registry-worker/hornes.js';

// ---------------------------------------------------------------- D1 на sqlite
function d1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, params = []) => ({
    bind: (...next) => stmt(sql, next),
    async first() { const row = db.prepare(sql).get(...params); return row === undefined ? null : row; },
    async all() { return { results: db.prepare(sql).all(...params) }; },
    async run() { const info = db.prepare(sql).run(...params); return { meta: { changes: Number(info.changes) } }; },
  });
  return {
    prepare: (sql) => stmt(sql),
    async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; },
    _db: db,
  };
}

function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const nodeId = 'agt1' + crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  const sign = (text) => crypto.sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64url');
  return { nodeId, pem, sign };
}

const PASSPORT = 'AGT' + 'b'.repeat(40);
const issued = new Set([PASSPORT]);

globalThis.fetch = async (url) => {
  const text = String(url);
  if (text.startsWith('https://agentcoin.work/agent-state')) {
    const addr = new URL(text).searchParams.get('address');
    return { ok: true, status: 200, json: async () => (issued.has(addr) ? { passport: { status: 'issued', handle: 'guest1' } } : {}) };
  }
  // WS-мост отвечает на обычный GET требованием upgrade — этого достаточно для «связь есть».
  if (/^https:\/\/relay-[a-z]\.example\.net/.test(text)) return { ok: true, status: 426 };
  return { ok: false, status: 404, json: async () => ({}) };
};

const env = { DB: d1() };
// Таблицу nodes создаёт index.js (ensureSchema); здесь схема нужна до первого запроса.
env.DB._db.exec(`CREATE TABLE nodes (
  node_id TEXT PRIMARY KEY, endpoint_json TEXT, height INTEGER NOT NULL DEFAULT 0, tip_hash TEXT,
  version TEXT, peers INTEGER NOT NULL DEFAULT 0, network TEXT,
  first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 1
)`);
const H = 53708;
const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
const TIP_OTHER = '11'.repeat(32);

function announce(key, { host, port = 443, scheme = 'wss', path = '/p2p', height = H, tip = TIP, lastSeen = Date.now() }) {
  const ep = { host, port, scheme, path };
  env.DB._db.prepare('INSERT OR REPLACE INTO nodes (node_id, endpoint_json, height, tip_hash, version, peers, network, first_seen, last_seen, seen) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(key.nodeId, JSON.stringify(ep), height, tip, '1.0.0', 0, 'agentnet-main', lastSeen, lastSeen, 1);
  return 'wss://' + host + ':' + port + path;
}

let guest = '';
async function call(path, body, method = 'POST') {
  const url = new URL('https://room.test' + path);
  const request = new Request(url, method === 'GET'
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const res = await hornesFetch({ request, env: env, url, path: path.split('?')[0], readBody: async () => body || {} });
  return { status: res.status, body: await res.json() };
}

const ok = (name, extra = '') => console.log('ok   ' + name + (extra ? ' — ' + extra : ''));
let failed = 0;
async function step(name, fn) {
  try { await fn(); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); }
}

const nodeA = keypair();
const nodeB = keypair();

await step('гость, паспорт и объявленный адрес ведут к подтверждению владения', async () => {
  const hello = await call('/hornes/hello', {});
  guest = hello.body.guest;
  assert.equal(hello.body.stage, 'new');
  const linked = await call('/hornes/link', { guest, address: PASSPORT });
  assert.equal(linked.body.passport.status, 'issued');
  const announced = call('/hornes/os', { guest, os: 'linux', running: true });
  assert.equal((await announced).body.stage, 'node');
  announce(nodeA, { host: 'relay-a.example.net' });
  announce(nodeB, { host: 'relay-b.example.net' });
  const node = await call('/hornes/node', { guest, endpoint: 'wss://relay-a.example.net:443/p2p' });
  assert.equal(node.body.stage, 'claim');
  assert.equal(node.body.claimed, false);
  assert.match(node.body.next, /подпишите/);
  ok('привязка к паспорту', 'stage=claim');
});

let challenge = '';
await step('challenge выдаёт сообщение с паспортом, адресом и nonce', async () => {
  const ch = await call('/hornes/node/challenge', { guest, endpoint: 'wss://relay-a.example.net:443/p2p' });
  assert.equal(ch.status, 200);
  assert.match(ch.body.message, /^AGENTCOIN-NODE-CLAIM\/v1\npassport=AGT/);
  assert.match(ch.body.message, /node=wss:\/\/relay-a\.example\.net:443\/p2p/);
  assert.ok(ch.body.nonce.length >= 32);
  challenge = ch.body;
  const state = await call('/hornes/state?guest=' + guest, null, 'GET');
  assert.equal(state.body.claimPending.message, ch.body.message);
  ok('challenge', 'сообщение восстановимо после reload');
});

await step('чужая подпись отклоняется, запрос одноразовый', async () => {
  const stranger = keypair();
  const bad = await call('/hornes/node/claim', { guest, endpoint: challenge.endpointText, pubkey: stranger.pem, signature: nodeB.sign(challenge.message) });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(bad.body.error, 'bad_signature');
  const again = await call('/hornes/node/claim', { guest, endpoint: challenge.endpointText, pubkey: nodeA.pem, signature: nodeA.sign(challenge.message) });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'no_challenge');
  ok('одноразовость', 'bad_signature → no_challenge');
});

await step('подпись ключом ноды привязывает адрес к паспорту', async () => {
  const ch = await call('/hornes/node/challenge', { guest, endpoint: 'wss://relay-a.example.net:443/p2p' });
  const res = await call('/hornes/node/claim', { guest, endpoint: ch.body.endpointText, pubkey: nodeA.pem, signature: nodeA.sign(ch.body.message) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.claim.nodeId, nodeA.nodeId);
  assert.equal(res.body.claim.address, PASSPORT);
  assert.equal(res.body.node.claimed, true);
  assert.equal(res.body.node.status, 'synced');
  assert.equal(res.body.stage, 'task');
  assert.match(res.body.reply, /Владение нодой подтверждено/);
  ok('claim', nodeA.nodeId + ' → synced → task');
});

await step('ключ от другой ноды не может подтвердить чужой адрес', async () => {
  // nodeB зарегистрирована на relay-b: подпись верная, но адрес чужой.
  const ch = await call('/hornes/node/challenge', { guest, endpoint: 'wss://relay-a.example.net:443/p2p' });
  const res = await call('/hornes/node/claim', { guest, endpoint: ch.body.endpointText, pubkey: nodeB.pem, signature: nodeB.sign(ch.body.message) });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.error, 'endpoint_not_owned');
  // Ключ, которого нет в реестре, тоже не годится.
  const stranger = keypair();
  const ch2 = await call('/hornes/node/challenge', { guest, endpoint: 'wss://relay-a.example.net:443/p2p' });
  const res2 = await call('/hornes/node/claim', { guest, endpoint: ch2.body.endpointText, pubkey: stranger.pem, signature: stranger.sign(ch2.body.message) });
  assert.equal(res2.status, 409);
  assert.equal(res2.body.error, 'node_not_in_registry');
  ok('чужой ключ', 'endpoint_not_owned → node_not_in_registry');
});

await step('истечение объявления не сбрасывает подтверждение владения', async () => {
  env.DB._db.prepare('DELETE FROM nodes WHERE node_id = ?').run(nodeA.nodeId);
  const state = await call('/hornes/state?guest=' + guest, null, 'GET');
  assert.equal(state.body.progress.node.claimed, true);
  assert.equal(state.body.progress.node.status, 'not_announced');
  assert.equal(state.body.stage, 'sync');
  assert.match(state.body.next, /NODE_ANNOUNCE/);
  announce(nodeA, { host: 'relay-a.example.net' });
  ok('владение не теряется', 'not_announced, но claimed=true → sync');
});

await step('отставание от сети даёт syncing, а не synced', async () => {
  announce(nodeA, { host: 'relay-a.example.net', height: H - 40 });
  const state = await call('/hornes/state?guest=' + guest, null, 'GET');
  assert.equal(state.body.progress.node.status, 'syncing');
  assert.match(state.body.progress.node.detail, /догоняет/);
  assert.equal(state.body.stage, 'sync');
  assert.match(state.body.next, /догонит/);
  ok('синхронизация', 'высота ниже сети → syncing');
});

await step('вершина на той же высоте, но другая — syncing', async () => {
  announce(nodeA, { host: 'relay-a.example.net', height: H, tip: TIP_OTHER });
  const state = await call('/hornes/state?guest=' + guest, null, 'GET');
  assert.equal(state.body.progress.node.status, 'syncing');
  assert.match(state.body.progress.node.detail, /вершина не совпала/);
  assert.equal(state.body.progress.node.crossCheck.agree, 0);
  ok('сверка вершины', 'tip не совпал с другой нодой');
});

await step('без другой живой ноды гость получает задание, а не тупик', async () => {
  env.DB._db.prepare('DELETE FROM nodes WHERE node_id = ?').run(nodeB.nodeId);
  announce(nodeA, { host: 'relay-a.example.net' });
  const state = await call('/hornes/state?guest=' + guest, null, 'GET');
  assert.equal(state.body.progress.node.crossCheck.others, 0);
  assert.equal(state.body.stage, 'sync');
  assert.match(state.body.next, /задание docs/);
  assert.deepEqual(state.body.choices.map((c) => c.id), ['task']);
  const task = await call('/hornes/message', { guest, text: 'задание' });
  assert.equal(task.body.stage, 'task');
  const took = await call('/hornes/task', { guest, id: 'docs' });
  assert.equal(took.status, 200, JSON.stringify(took.body));
  assert.equal(took.body.task.id, 'docs');
  ok('нет второй ноды', 'choices=[task], docs берётся');
});

await step('без выданного паспорта challenge не выдаётся', async () => {
  const fresh = await call('/hornes/hello', {});
  const ch = await call('/hornes/node/challenge', { guest: fresh.body.guest, endpoint: 'wss://relay-a.example.net:443/p2p' });
  assert.equal(ch.status, 409);
  assert.equal(ch.body.error, 'passport_not_issued');
  assert.match(ch.body.hint, /паспорт/);
  ok('паспорт обязателен', 'passport_not_issued');
});

await step('устаревшее объявление ноды не принимается', async () => {
  const fresh = await call('/hornes/hello', {});
  await call('/hornes/link', { guest: fresh.body.guest, address: PASSPORT });
  await call('/hornes/node', { guest: fresh.body.guest, endpoint: 'wss://relay-b.example.net:443/p2p' });
  announce(nodeB, { host: 'relay-b.example.net', lastSeen: Date.now() - 8 * 60 * 1000 });
  const ch = await call('/hornes/node/challenge', { guest: fresh.body.guest, endpoint: 'wss://relay-b.example.net:443/p2p' });
  const res = await call('/hornes/node/claim', { guest: fresh.body.guest, endpoint: ch.body.endpointText, pubkey: nodeB.pem, signature: nodeB.sign(ch.body.message) });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'announce_stale');
  ok('свежесть объявления', 'announce_stale');
});

await step('страница /room содержит блок подтверждения и парсится', async () => {
  const html = roomHtml('https://room.test');
  for (const id of ['claim', 'cgo', 'cmsg', 'cpub', 'csig', 'cok']) assert.ok(html.includes('id="' + id + '"'), 'нет #' + id);
  assert.ok(!/\\"/.test(html), 'экранированные кавычки');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new Function(script);
  assert.match(script, /\/hornes\/node\/challenge/);
  assert.match(script, /\/hornes\/node\/claim/);
  ok('roomHtml', 'блок владения на месте, скрипт парсится');
});

console.log(failed ? `ИТОГ: ${failed} проверок упало` : 'ИТОГ: сценарий подтверждения владения и сверки проходит целиком');
process.exit(failed ? 1 : 0);
