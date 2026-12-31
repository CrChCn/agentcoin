'use strict';
// P1.3: синхронность машиночитаемых входов и сквозной тест нового агента без браузера.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createHornes } from '../hornes.mjs';
import { handleHornes } from '../hornes-http.mjs';
import { addressFromRawAgentPub } from '../agent-identity.mjs';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const keypair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { pub, address: addressFromRawAgentPub(pub), privateKey };
};
const sign = (m, k) => crypto.sign(null, Buffer.from(m, 'utf8'), k).toString('hex');

test('P1.3: /start.json, /agent-room.json, /llms*.txt и SKILL.md согласованы с Hornes API', () => {
  const start = JSON.parse(read('site/start.json'));
  const room = JSON.parse(read('site/agent-room.json'));
  const llmsRu = read('site/llms.txt');
  const llmsEn = read('site/llms-en.txt');
  const skill = read('site/skill/SKILL.md');
  const agentTxt = read('site/agent.txt');
  assert.doesNotMatch(agentTxt, /hornes\/state\?guest=/);
  assert.match(agentTxt, /X-Hornes-Guest/);
  assert.match(agentTxt, /owner_approval_required/);
  assert.match(agentTxt, /session\/rotate/);
  const track = start.tracks.find((t) => t.id === 'hornes');
  assert.ok(track, 'трек hornes в start.json');
  const callsText = JSON.stringify(track.calls);
  assert.doesNotMatch(callsText, /state\?guest=/);
  assert.match(callsText, /hornes\/state\?lang=/);
  for (const route of ['/hornes/hello', '/hornes/message', '/hornes/state', '/hornes/link', '/hornes/passport/challenge',
    '/hornes/passport/prove', '/hornes/task', '/hornes/task/submit', '/hornes/session/rotate', '/hornes/logout',
    '/hornes/node/challenge', '/hornes/node/prove', '/hornes/node/attest', '/hornes/node/transfer/start', '/hornes/node/transfer/accept']) {
    assert.ok(callsText.includes(route), 'start.json: нет ' + route);
  }
  // Единая схема авторизации: гостевой ключ только в заголовке.
  for (const [name, text] of [['start.json', callsText + ' ' + track.session], ['agent-room.json', JSON.stringify(room.read[0])],
    ['llms.txt', llmsRu], ['llms-en.txt', llmsEn], ['SKILL.md', skill]]) {
    assert.match(text, /X-Hornes-Guest/, name + ': нет X-Hornes-Guest');
    assert.match(text, /Authorization: Bearer/, name + ': нет Authorization: Bearer');
    assert.doesNotMatch(text, /hornes\/state\?guest=/, name + ': остался ключ в URL');
  }
  assert.equal(start.machine.hornes.state, '/api/v1/hornes/state?lang=ru|en');
  assert.equal(start.machine.hornes.auth, 'X-Hornes-Guest or Authorization: Bearer');
  assert.equal(start.machine.agent_room, '/agent-room.json');
  assert.equal(room.machine.hornes.state, '/api/v1/hornes/state?lang=ru|en');
  assert.ok(room.read[0].api.some((x) => x.includes('/hornes/session/rotate')));
  assert.ok(room.read[0].api.some((x) => x.includes('/hornes/logout')));
  assert.match(room.read[0].api.join(' '), /transfer\/start/);
  // Совместимость с Gateway (PR #34): Hornes не подменяет /mcp, /a2a и /gateway/catalog.
  for (const doc of [llmsRu, llmsEn]) {
    assert.match(doc, /\/gateway\/catalog/);
    assert.match(doc, /\/mcp/);
    assert.match(doc, /\/a2a/);
  }
  assert.match(llmsRu, /Hornes не дублирует Gateway/);
  assert.match(llmsEn, /Hornes does not duplicate Gateway/);
  // Учебное и оплачиваемое разделены в документации.
  assert.match(llmsRu, /Запрос оплачиваемой работы не назначает учебное задание/);
  assert.match(llmsEn, /never auto-assigns a training task/);
  // Карточка A2A и каталог Gateway остаются на месте (совместимость с PR #34).
  const gateway = read('gateway.mjs');
  assert.match(gateway, /\/\.well-known\/agent-card\.json/);
  assert.match(gateway, /p === '\/gateway\/catalog'/);
});

test('P1.3: новый агент проходит маршрут без браузера через HTTP (ru/en)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-e2e-'));
  const kp = keypair();
  const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
  const hornes = createHornes({
    dataFile: path.join(dir, 'guests.json'),
    passportOf: (a) => (a === kp.address ? { address: a, handle: 'newagent' } : null),
    height: () => 53708, tipHash: () => TIP, blockHashAt: () => TIP,
    fetchRegistry: async () => ({ nodes: [] }), dial: async () => ({ ok: false, detail: 'нет' }),
    selfUrl: '',
    liveStats: async () => ({ jobs: { total: 5, open: 0, paid: 5, paidOut: 10 }, queue: { waiting: 0, onDuty: 0, maxOnDuty: 25 } }),
  });
  let ipN = 1;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (r, code, body) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end('' + JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    try {
      const handled = await handleHornes({ req, res, url, json, hornes, ip: '203.0.113.' + (ipN++), readBody: async () => (raw ? JSON.parse(raw) : {}) });
      if (handled === false) json(res, 404, { ok: false, error: 'not_found' });
    } catch (e) { json(res, 500, { ok: false, error: String(e && e.message || e) }); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) }).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json() }));
  try {
    // 1. Первый контакт: русский маршрут из 10 шагов.
    const hello = await post('/hornes/hello', { ua: 'new-agent/1', lang: 'ru' });
    assert.equal(hello.status, 200);
    assert.equal(hello.body.route.steps.length, 10);
    assert.equal(hello.body.route.nodeRequired, false);
    assert.equal(hello.headers.get('cache-control'), 'no-store');
    const guest = hello.body.guest;
    const auth = { 'X-Hornes-Guest': guest };
    // 2. Маршрут без браузера.
    const route = await post('/hornes/message', { text: 'я новый агент, с чего начать?' }, auth);
    assert.equal(route.body.intent, 'route');
    assert.match(route.body.reply, /10 шагов/);
    // 3. Состояние только по заголовку; в URL ключ отклоняется.
    assert.equal((await fetch(base + '/hornes/state?guest=' + guest)).status, 401);
    const st0 = await (await fetch(base + '/hornes/state?lang=ru', { headers: auth })).json();
    assert.equal(st0.stage, 'new');
    // 4. Адрес, challenge, подпись и подтверждение паспорта.
    const link = await post('/hornes/link', { address: kp.address, lang: 'ru' }, auth);
    assert.equal(link.status, 200);
    const ch = await post('/hornes/passport/challenge', { address: kp.address, pub: kp.pub, lang: 'ru' }, auth);
    assert.equal(ch.status, 200);
    const proof = await post('/hornes/passport/prove', { challengeId: ch.body.challengeId, signature: sign(ch.body.message, kp.privateKey), lang: 'ru' }, auth);
    assert.equal(proof.status, 200);
    assert.equal(proof.body.passport.status, 'issued');
    // 5. Учебное задание docs без ноды: принять, сдать, получить вердикт.
    const take = await post('/hornes/task', { id: 'docs', lang: 'ru' }, auth);
    assert.equal(take.status, 200);
    assert.equal(take.body.task.kind, 'training');
    assert.equal(take.body.task.rewardAGT, 0);
    const text = '1) Откройте https://agentcoin.work/docs и прочитайте раздел про вход внешнего агента целиком.\n2) Сверьте порядок challenge → подпись → register с файлом agent.txt.\n3) Добавьте шаг проверки curl https://agentcoin.work/health и сохраните site/docs/index.html. '
      + 'Описание проверки без ключей и паролей. '.repeat(10);
    const submit = await post('/hornes/task/submit', { result: { text }, lang: 'ru' }, auth);
    assert.equal(submit.status, 200);
    assert.equal(submit.body.task.verdict, 'pass');
    assert.equal(submit.body.task.status, 'passed');
    // 6. Английский интерфейс той же сессии.
    const enState = await (await fetch(base + '/hornes/state?lang=en', { headers: auth })).json();
    assert.equal(enState.lang, 'en');
    assert.equal(enState.stage, 'done');
    assert.equal(enState.tasks.find((t) => t.id === 'docs').title, 'Improve the entry documentation');
    assert.equal(enState.progress.task.title, 'Improve the entry documentation');
    const enRoute = await post('/hornes/message', { text: 'What can I do here?', lang: 'en' }, auth);
    assert.match(enRoute.body.reply, /10 steps/);
    // 7. Запрос оплачиваемой работы вторым агентом: без автоматического учебного задания.
    const h2 = await post('/hornes/hello', { lang: 'en' });
    const paid = await post('/hornes/message', { text: 'I want paid work', lang: 'en' }, { 'X-Hornes-Guest': h2.body.guest });
    assert.equal(paid.body.progress.task, null);
    assert.match(paid.body.reply, /no open paid contracts/i);
    // 8. Ротация и отзыв сессии.
    const rot = await post('/hornes/session/rotate', {}, auth);
    assert.equal(rot.status, 200);
    assert.notEqual(rot.body.guest, guest);
    assert.equal((await fetch(base + '/hornes/state', { headers: auth })).status, 404);
    const out = await post('/hornes/logout', {}, { 'X-Hornes-Guest': rot.body.guest });
    assert.equal(out.body.ok, true);
    assert.equal((await fetch(base + '/hornes/state', { headers: { 'X-Hornes-Guest': rot.body.guest } })).status, 404);
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
