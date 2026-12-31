/* Репликация гостевой сессии между нодами: разговор переживает переключение.

   Два экземпляра Hornes (как основная нода и резерв) со своими файлами сессий,
   соединённые каналом /hornes/_peer/guest. Проверяем, что запись доезжает до
   соседа, что неизвестный ключ подтягивается по требованию, что чужой ключ
   получает 401 и что более старая копия не затирает свежую. */
'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHornes } from '../hornes.mjs';
import { handleHornes } from '../hornes-http.mjs';
import { createHornesPeer } from '../hornes-peer.mjs';

const KEY = 'k'.repeat(40);

async function startNode({ peerUrl = '', key = KEY, name = 'node' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-peer-'));
  const peer = createHornesPeer({ url: peerUrl, key, name });
  const hornes = createHornes({ dataFile: path.join(dir, 'guests.json'), peer });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const json = (r, code, obj) => {
      const body = JSON.stringify(obj);
      r.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      r.end(body);
    };
    const handled = await handleHornes({
      req, res, url, json, hornes, ip: '127.0.0.1', peerKey: key,
      readBody: async () => (raw ? JSON.parse(raw) : {}),
    });
    if (handled === false) json(res, 404, { ok: false, error: 'not_found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    dir, hornes, port, url: 'http://127.0.0.1:' + port,
    close: () => new Promise((r) => server.close(r)),
  };
}

const post = async (base, route, body, key = KEY) => {
  const r = await fetch(base + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hornes-peer': key },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};

test('сессия, начатая на одной ноде, продолжается на другой через push', async () => {
  const a = await startNode({ name: 'primary' });
  const b = await startNode({ name: 'standby' });
  try {
    const helloA = await post(a.url, '/hornes/hello', {});
    assert.equal(helloA.status, 200);
    const guest = helloA.body.guest;
    assert.match(guest, /^[0-9a-f]{48}$/);

    const msgA = await post(a.url, '/hornes/message', { guest, text: 'Зачем нужна нода?' });
    assert.equal(msgA.status, 200);

    // Знакомая сессия: A отдаёт запись по каналу, B её принимает.
    const record = a.hornes.peerRecord(guest);
    assert.ok(record, 'A должна уметь отдать запись');
    const push = await post(b.url, '/hornes/_peer/guest', { record, from: 'primary' });
    assert.equal(push.status, 200);
    assert.equal(push.body.imported, true);

    const stateB = await fetch(b.url + '/hornes/state', { headers: { 'x-hornes-guest': guest } });
    assert.equal(stateB.status, 200);
    const stateBody = await stateB.json();
    assert.equal(stateBody.stage, msgA.body.stage, 'этап на резерве совпадает');
    assert.ok(stateBody.messages.some((m) => m.role === 'guest' && m.text === 'Зачем нужна нода?'),
      'история разговора приехала на резерв');
  } finally {
    await a.close(); await b.close();
  }
});

test('неизвестный ключ подтягивается с соседа по требованию, а не обрывается 404', async () => {
  const a = await startNode({ name: 'primary' });
  const helloA = await post(a.url, '/hornes/hello', {});
  const guest = helloA.body.guest;
  await post(a.url, '/hornes/message', { guest, text: 'Как проходит подтверждение паспорта' });
  // B знает A как соседа — ровно то, что появляется после переключения трафика.
  const b = await startNode({ peerUrl: a.url, name: 'standby' });
  try {
    const before = await fetch(b.url + '/hornes/state', { headers: { 'x-hornes-guest': guest } });
    assert.equal(before.status, 200, 'состояние доступно до битвы: резерв подтянул сессию сам');
    const msgB = await post(b.url, '/hornes/message', { guest, text: 'А дальше что?' });
    assert.equal(msgB.status, 200, 'разговор не обрывается guest_unknown');
    assert.ok(msgB.body.reply);
  } finally {
    await a.close(); await b.close();
  }
});

test('чужой ключ канала получает 401, а старая копия не затирает свежую', async () => {
  const b = await startNode({ name: 'standby' });
  try {
    const denied = await post(b.url, '/hornes/_peer/guest', { record: { token: 'a'.repeat(48) } }, 'wrong-key');
    assert.equal(denied.status, 401);

    const now = Date.now();
    const fresh = { token: 'b'.repeat(48), createdAt: new Date(now - 60000).toISOString(), updatedAt: new Date(now - 10000).toISOString(), lastSeen: new Date(now - 10000).toISOString(), messages: [{ role: 'guest', text: 'новая', at: new Date(now - 10000).toISOString() }] };
    assert.equal(b.hornes.importGuest(fresh), true);
    const old = { ...fresh, updatedAt: new Date(now - 30000).toISOString(), lastSeen: new Date(now - 30000).toISOString(), messages: [{ role: 'guest', text: 'старая', at: new Date(now - 30000).toISOString() }] };
    assert.equal(b.hornes.importGuest(old), false, 'более старая запись отклонена');
    assert.equal(b.hornes.peerRecord(fresh.token).messages[0].text, 'новая');
  } finally {
    await b.close();
  }
});
