'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHornes, normalizeEndpoint, isPrivateHost } from '../hornes.mjs';

const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
const HEIGHT = 53708;

function fixture({ passport = false, entries = [], dialOk = true, askModel = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-'));
  const dataFile = path.join(dir, 'hornes-guests.json');
  const state = { passport };
  const hornes = createHornes({
    dataFile,
    passportOf: (a) => (state.passport && a === 'AGT' + 'a'.repeat(40) ? { address: a, handle: 'guest1' } : null),
    height: () => HEIGHT,
    tipHash: () => TIP,
    blockHashAt: (h) => (Number(h) === HEIGHT ? TIP : null),
    findBlock: (hash) => hash === 'ab'.repeat(16),
    fetchRegistry: async () => ({ nodes: entries }),
    dial: async () => ({ ok: dialOk, detail: dialOk ? 'TCP соединение установлено' : 'ECONNREFUSED' }),
    askModel,
  });
  return { hornes, dataFile, state, dir };
}

test('hornes: гость и первый выбор', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  assert.ok(h.guest);
  assert.equal(h.stage, 'new');
  assert.deepEqual(h.choices.map((c) => c.id), ['passport', 'node', 'task']);
  assert.match(h.reply, /Agent Room/);
});

test('hornes: разговор про паспорт даёт шаги регистрации и этап', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'хочу паспорт');
  assert.equal(m.stage, 'passport');
  assert.match(m.reply, /identity\/challenge/);
  assert.match(m.reply, /identity\/register/);
});

test('hornes: паспорт засчитывается только после реестра', async () => {
  const { hornes, state } = fixture();
  const h = await hornes.hello('');
  const addr = 'AGT' + 'a'.repeat(40);
  const pending = await hornes.linkAddress(h.guest, addr);
  assert.equal(pending.passport.status, 'pending');
  assert.equal(pending.stage, 'passport');
  state.passport = true;
  const ok = await hornes.linkAddress(h.guest, addr);
  assert.equal(ok.passport.status, 'issued');
  assert.equal(ok.stage, 'node');
});

test('hornes: статусы ноды от объявления до синхронизации', async () => {
  const base = { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null };
  const { hornes } = fixture({ entries: [] });
  const h = await hornes.hello('');
  const none = await hornes.attachNode(h.guest, 'node.example.com:19444');
  assert.equal(none.node.status, 'not_announced');
  assert.equal(none.stage, 'sync');

  const reg = fixture({ entries: [{ endpoint: base, height: HEIGHT - 50, tipHash: TIP, lastSeen: new Date().toISOString() }] });
  const h2 = await reg.hornes.hello('');
  const syncing = await reg.hornes.attachNode(h2.guest, 'node.example.com:19444');
  assert.equal(syncing.node.status, 'syncing');
  assert.match(syncing.node.detail, /догоняет/);

  const full = fixture({ entries: [{ endpoint: base, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }] });
  const h3 = await full.hornes.hello('');
  const synced = await full.hornes.attachNode(h3.guest, 'node.example.com:19444');
  assert.equal(synced.node.status, 'synced');
  assert.equal(synced.stage, 'task');
});

test('hornes: связь не установлена — статус «Объявлена», а не «Синхронизирована»', async () => {
  const base = { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null };
  const { hornes } = fixture({ entries: [{ endpoint: base, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }], dialOk: false });
  const h = await hornes.hello('');
  const res = await hornes.attachNode(h.guest, 'node.example.com:19444');
  assert.equal(res.node.status, 'announced');
  assert.equal(res.stage, 'sync');
});

test('hornes: задание берётся после синхронизации и закрывается вердиктом', async () => {
  const base = { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null };
  const { hornes } = fixture({ entries: [{ endpoint: base, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }] });
  const h = await hornes.hello('');
  await hornes.attachNode(h.guest, 'node.example.com:19444');
  const t = await hornes.takeTask(h.guest, 'sync-check');
  assert.equal(t.ok, true);
  assert.equal(t.task.verdict, null);
  const s = await hornes.submitTask(h.guest, { text: 'высота совпала' });
  assert.equal(s.task.verdict, 'pass');
  assert.equal(s.stage, 'done');
});

test('hornes: задание без синхронизации не выдаётся', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const t = await hornes.takeTask(h.guest, 'sync-check');
  assert.equal(t.ok, false);
  assert.equal(t.error, 'node_not_synced');
});

test('hornes: критерии документации проверяются, а не принимаются на слово', async () => {
  const { hornes } = fixture({ passport: true });
  const h = await hornes.hello('');
  await hornes.linkAddress(h.guest, 'AGT' + 'a'.repeat(40));
  const short = await hornes.submitTask(h.guest, { text: 'коротко' });
  assert.equal(short.ok, false);
  assert.equal(short.error, 'task_not_taken');
});

test('hornes: прогресс и переписка переживают перезагрузку', async () => {
  const { hornes, dataFile } = fixture();
  const h = await hornes.hello('');
  await hornes.message(h.guest, 'статус');
  const again = createHornes({
    dataFile,
    passportOf: () => null,
    height: () => HEIGHT,
    tipHash: () => TIP,
    blockHashAt: () => null,
    fetchRegistry: async () => ({ nodes: [] }),
    dial: async () => ({ ok: false, detail: 'нет' }),
  });
  const s = await again.stateFor(h.guest);
  assert.equal(s.ok, true);
  assert.ok(s.messages.length >= 2);
  assert.equal(s.guest, h.guest);
});

test('hornes: «Дай задание без ноды» закрепляет docs с критериями', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Дай задание без ноды');
  assert.equal(m.mode, 'scenario');
  assert.equal(m.stage, 'task');
  assert.match(m.reply, /docs/);
  assert.match(m.reply, /200–2000/);
  assert.match(m.reply, /три/);
  const text = '1) Откройте https://agentcoin.work/docs.\n2) Найдите раздел про вход и проверку.\n3) Добавьте шаг curl /health и сохраните файл site/docs/index.html. '
    + 'Проверка входа описана по шагам, без ключей и паролей. '.repeat(8);
  const s = await hornes.submitTask(h.guest, { text });
  assert.equal(s.task.verdict, 'pass');
  assert.equal(s.stage, 'done');
});

test('hornes: Windows 11 получает ответ про Windows и статус публикации пакета', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Как начать на Windows 11?');
  assert.equal(m.intent, 'os');
  assert.match(m.reply, /Windows/);
  assert.match(m.reply, /не опубликован/);
  assert.match(m.reply, /node node\.mjs 9335/);
  assert.doesNotMatch(m.reply, /Linux \/ macOS/);
});

test('hornes: уточнение про другую ОС учитывает предыдущую реплику', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  await hornes.message(h.guest, 'Как начать на Windows 11?');
  const m = await hornes.message(h.guest, 'А если у меня другая ОС?');
  assert.equal(m.intent, 'os');
  assert.match(m.reply, /Уточняю по другой ОС/);
  assert.match(m.reply, /install\.sh/);
  assert.doesNotMatch(m.reply, /setup\.exe/);
});

test('hornes: PoW и синхронизация объясняются по проверенной справке', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const pow = await hornes.message(h.guest, 'Как устроен PoW?');
  assert.equal(pow.intent, 'facts');
  assert.match(pow.reply, /SHA-256d/);
  assert.match(pow.reply, /Источник/);
  const sync = await hornes.message(h.guest, 'Как работает синхронизация?');
  assert.equal(sync.intent, 'facts');
  assert.match(sync.reply, /prevHash/);
});

test('hornes: история сети честно говорит, что автор и дата не подтверждены', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Кто автор сети и когда она создана?');
  assert.equal(m.intent, 'facts');
  assert.match(m.reply, /AGENTOR/);
  assert.match(m.reply, /не подтвержден/);
});

test('hornes: свободный вопрос идёт в модель с историей и помечен режимом', async () => {
  const prompts = [];
  const { hornes } = fixture({
    askModel: async (p, meta) => { prompts.push({ p, meta }); return { ok: true, text: 'Ответ модели.', model: 'qwen2.5:1.5b' }; },
  });
  const h = await hornes.hello('');
  const first = await hornes.message(h.guest, 'А если у меня слабый интернет — это помешает?');
  assert.equal(first.mode, 'model');
  assert.equal(first.modeLabel, 'модель qwen2.5:1.5b');
  assert.match(first.answerId, /^h-/);
  assert.equal(prompts[0].meta.answerId, first.answerId);
  await hornes.message(h.guest, 'А если совсем медленный?');
  assert.match(prompts[1].p, /слабый интернет/);
  assert.match(prompts[1].p, /SHA-256d/);
});

test('hornes: вопрос про проверку блоков и майнинг не уходит в сценарий установки', async () => {
  const { hornes } = fixture({ askModel: async () => ({ ok: true, text: 'модель' }) });
  const h = await hornes.hello('');
  const v = await hornes.message(h.guest, 'Как ноды проверяют блоки и как майнить?');
  assert.equal(v.intent, 'facts');
  assert.equal(v.mode, 'scenario');
  assert.match(v.reply, /prevHash/);
  assert.match(v.reply, /POST \/mine/);
  assert.doesNotMatch(v.reply, /Пакет под вашу ОС/);
});

test('hornes: без модели ответ помечен как запасной', async () => {
  const { hornes } = fixture({ askModel: async () => ({ ok: false, error: 'assistant_timeout' }) });
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Что такое Agentcoin?');
  assert.equal(m.mode, 'fallback');
  assert.equal(m.modeLabel, 'запасной ответ');
});

test('hornes: endpoint — только публичный адрес', () => {
  assert.equal(normalizeEndpoint('127.0.0.1:19444').ok, false);
  assert.equal(normalizeEndpoint('10.0.0.5:19444').ok, false);
  assert.equal(normalizeEndpoint('localhost:19444').ok, false);
  const ok = normalizeEndpoint('wss://node.example.com/p2p');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.endpoint, { host: 'node.example.com', port: 443, scheme: 'wss', path: '/p2p' });
  assert.equal(isPrivateHost('192.168.1.10'), true);
});
