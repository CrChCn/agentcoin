import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleHornes } from '../hornes-http.mjs';

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json' });
  return res.end(JSON.stringify(body));
}

const hornes = {
  async hello() { return { ok: true, guest: 'a'.repeat(48), stage: 'new', reply: 'привет' }; },
  async message(g, text) { return { ok: true, guest: g, stage: 'node', reply: 'ответ:' + text }; },
  async stateFor(g) { return g === 'a'.repeat(48) ? { ok: true, stage: 'node' } : { ok: false, error: 'guest_unknown' }; },
  async linkAddress() { return { ok: true }; },
  async attachNode() { return { ok: true, node: { status: 'none' } }; },
  async takeTask() { return { ok: true }; },
  async submitTask() { return { ok: true }; },
};

let ip = '198.51.100.10';
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const handled = await handleHornes({
    req, res, url, json, hornes, ip,
    readBody: async () => (raw ? JSON.parse(raw) : {}),
  });
  if (handled === false) json(res, 404, { error: 'not_found' });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());

const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

test('hornes-http: без гостевой сессии действие не проходит', async () => {
  ip = '198.51.100.11';
  const r = await post('/hornes/message', { guest: '', text: 'привет' });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error, 'session_required');
  const s = await fetch(base + '/hornes/state');
  assert.equal(s.status, 401);
});

test('hornes-http: hello выдаёт сессию, состояние читается по ней', async () => {
  ip = '198.51.100.12';
  const h = await post('/hornes/hello', {});
  assert.equal(h.status, 200);
  const { guest } = await h.json();
  const s = await fetch(base + '/hornes/state', { headers: { 'x-hornes-guest': guest } });
  assert.equal(s.status, 200);
  assert.equal((await s.json()).stage, 'node');
});

test('hornes-http: лимит hello на IP — 10 в минуту', async () => {
  ip = '198.51.100.13';
  for (let i = 0; i < 10; i++) assert.equal((await post('/hornes/hello', {})).status, 200);
  const r = await post('/hornes/hello', {});
  assert.equal(r.status, 429);
  const body = await r.json();
  assert.equal(body.error, 'rate_limited');
  assert.equal(body.limit, 10);
});

test('hornes-http: чужой гость получает 404, метод не тот — 405', async () => {
  ip = '198.51.100.14';
  const g = await post('/hornes/hello', {});
  const { guest } = await g.json();
  const wrong = await fetch(base + '/hornes/state', { headers: { 'x-hornes-guest': 'b'.repeat(48) } });
  assert.equal(wrong.status, 404);
  assert.equal(await post('/hornes/message', { guest, text: 'x' }).then((r) => r.status), 200);
  const get = await fetch(base + '/hornes/message');
  assert.equal(get.status, 405);
});
