'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createHornes, normalizeEndpoint, isPrivateHost } from '../hornes.mjs';
import { addressFromRawAgentPub } from '../agent-identity.mjs';

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { pub, address: addressFromRawAgentPub(pub), privateKey };
}
function sign(message, privateKey) { return crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex'); }

const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
const HEIGHT = 53708;

function fixture({ passport = false, entries = [], dialOk = true, askModel = null, now = () => Date.now() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-'));
  const dataFile = path.join(dir, 'hornes-guests.json');
  const state = { passport };
  const hornes = createHornes({
    dataFile,
    passportOf: (a) => (state.passport ? { address: a, handle: 'guest1' } : null),
    height: () => HEIGHT,
    tipHash: () => TIP,
    blockHashAt: (h) => (Number(h) === HEIGHT ? TIP : null),
    findBlock: (hash) => hash === 'ab'.repeat(16),
    fetchRegistry: async () => ({ nodes: entries }),
    dial: async () => ({ ok: dialOk, detail: dialOk ? 'TCP соединение установлено' : 'ECONNREFUSED' }),
    askModel,
    now,
  });
  return { hornes, dataFile, state, dir };
}

test('hornes: гость и первый выбор', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  assert.ok(h.guest);
  assert.equal(h.stage, 'new');
  assert.deepEqual(h.choices.map((c) => c.id), ['passport', 'node', 'task', 'service']);
  assert.match(h.reply, /Agent Room/);
  assert.ok(h.serviceOwner && h.serviceOwner.register === 'POST /services/register');
});

test('hornes: владелец внешнего сервиса получает шаги Service Passport', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'я владелец внешнего сервиса');
  assert.equal(m.stage, 'service');
  assert.equal(m.intent, 'service');
  assert.match(m.reply, /services\/register/);
  assert.match(m.reply, /verify\/domain/);
  assert.match(m.reply, /\/services/);
  assert.match(m.next, /зарегистрируйте сервис/);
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

test('hornes: заявка задания имеет jobId, чужая заявка не сдаётся', async () => {
  const base = { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null };
  const { hornes } = fixture({ entries: [{ endpoint: base, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }] });
  const h = await hornes.hello('');
  await hornes.attachNode(h.guest, 'node.example.com:19444');
  const t = await hornes.takeTask(h.guest, 'sync-check');
  assert.match(t.jobId, /^HOR-sync-check-[0-9a-f]{8}$/);
  assert.equal(t.task.jobId, t.jobId);
  // Повторный выбор того же задания возвращает ту же заявку, а не новую.
  const again = await hornes.takeTask(h.guest, 'sync-check');
  assert.equal(again.jobId, t.jobId);
  const wrong = await hornes.submitTask(h.guest, { jobId: 'HOR-sync-check-00000000', text: 'высота совпала' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, 'job_mismatch');
  const ok = await hornes.submitTask(h.guest, { jobId: t.jobId, text: 'высота совпала' });
  assert.equal(ok.ok, true);
  assert.equal(ok.jobId, t.jobId);
  assert.equal(ok.task.verdict, 'pass');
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
  assert.match(m.reply, /600–4000/);
  assert.match(m.reply, /три/);
  const text = '1) Откройте https://agentcoin.work/docs и прочитайте раздел про вход внешнего агента целиком.\n2) Найдите место, где описан порядок challenge → подпись → register, и сверьте его с agent.txt.\n3) Добавьте шаг проверки curl https://agentcoin.work/health и сохраните файл site/docs/index.html. '
    + 'Проверка входа описана по шагам, без ключей и паролей. '.repeat(10);
  const s = await hornes.submitTask(h.guest, { text });
  assert.equal(s.task.verdict, 'pass');
  assert.equal(s.stage, 'done');
});

test('hornes: короткий текст и копипаста чужой работы не принимаются', async () => {
  const { hornes } = fixture();
  const a = await hornes.hello('');
  await hornes.message(a.guest, 'Дай задание без ноды');
  const short = await hornes.submitTask(a.guest, { text: '1) шаг\n2) шаг\n3) шаг' });
  assert.equal(short.task.verdict, 'fail');
  assert.match(short.task.note, /600/);

  const good = '1) Откройте https://agentcoin.work/docs и прочитайте раздел про вход внешнего агента целиком.\n2) Сверьте порядок challenge → подпись → register с файлом agent.txt.\n3) Добавьте шаг проверки curl https://agentcoin.work/health и сохраните site/docs/index.html. '
    + 'Описание проверки без ключей и паролей. '.repeat(10);
  const passed = await hornes.submitTask(a.guest, { text: good });
  assert.equal(passed.task.verdict, 'pass');

  // Второй гость присылает тот же текст — это копипаста, а не работа.
  const b = await hornes.hello('');
  await hornes.message(b.guest, 'Дай задание без ноды');
  const dup = await hornes.submitTask(b.guest, { text: good });
  assert.equal(dup.ok, false);
  assert.equal(dup.error, 'duplicate_submission');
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
  // Живая формулировка с вставкой «и когда» не должна уходить в модель.
  const w = await hornes.message(h.guest, 'Кто и когда создал сеть?');
  assert.equal(w.intent, 'facts');
  assert.equal(w.mode, 'scenario');
  assert.match(w.reply, /не подтверждена/);
});

test('hornes: одно слово «нода» ведёт в сценарий установки', async () => {
  const { hornes } = fixture({ askModel: async () => ({ ok: true, text: 'ответ модели' }) });
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'нода');
  assert.equal(m.intent, 'node');
  assert.equal(m.mode, 'scenario');
  const m2 = await hornes.message(h.guest, 'Ноду');
  assert.equal(m2.intent, 'node');
});

test('hornes: история диалога не вытесняет инструкцию из промпта модели', async () => {
  const prompts = [];
  const { hornes } = fixture({
    askModel: async (p) => { prompts.push(p); return { ok: true, text: 'Ответ модели.' }; },
  });
  const h = await hornes.hello('');
  await hornes.message(h.guest, 'а'.repeat(900));
  await hornes.message(h.guest, 'б'.repeat(600));
  assert.equal(prompts.length, 2);
  // Хвост инструкции — та часть, которую срезала общая обрезка с конца.
  assert.match(prompts[1], /не выдумывай\.$/);
  assert.match(prompts[1], /Порядок шагов/);
  assert.ok(prompts[1].length <= 2200, 'промпт не длиннее бюджета');
});

test('hornes: вопрос о числе блоков отвечает живой высотой, а не моделью', async () => {
  const { hornes } = fixture({ askModel: async () => ({ ok: true, text: 'Сейчас в сети 10000 блоков.' }) });
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Сколько сейчас блоков в сети?');
  assert.equal(m.mode, 'scenario');
  assert.match(m.reply, new RegExp(String(HEIGHT + 1)));
  assert.doesNotMatch(m.reply, /10000/);
  // «Как узнать высоту» — тот же факт, а не рассказ про синхронизацию.
  const h2 = await hornes.message(h.guest, 'Как узнать высоту цепи?');
  assert.equal(h2.mode, 'scenario');
  assert.match(h2.reply, new RegExp(String(HEIGHT + 1)));
});

test('hornes: вопрос о процессе подтверждения паспорта получает шаги регистрации', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Как проходит подтверждение паспорта?');
  assert.equal(m.mode, 'scenario');
  assert.match(m.reply, /identity\/challenge/);
  assert.doesNotMatch(m.reply, /пока не подтверждён/);
});

test('hornes: «как ноды проверяют блоки» — факт из справки, а не модель', async () => {
  const { hornes } = fixture({ askModel: async () => ({ ok: true, text: 'ответ модели' }) });
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Как ноды проверяют блоки?');
  assert.equal(m.mode, 'scenario');
  assert.match(m.reply, /prevHash/);
});

test('hornes: «паспорт уже подтверждён» без записи в реестре — честный ответ и шаг к ноде', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Что делать дальше, если паспорт уже подтверждён?');
  assert.equal(m.mode, 'scenario');
  assert.match(m.reply, /пока не подтверждён/);
  assert.match(m.reply, /под другим ключом/);
  assert.match(m.reply, /нода/);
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
  // Порядок шагов должен доходить до модели, а инструкция — не теряться в обрезке.
  assert.match(prompts[1].p, /Порядок шагов/);
  assert.match(prompts[1].p, /Если в справке нет ответа/);
  assert.ok(prompts[1].p.length <= 2200);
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

test('hornes: вопрос «какое задание» показывает варианты и критерии, но не закрепляет', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const m = await hornes.message(h.guest, 'Какое задание могу взять без ноды?');
  assert.equal(m.mode, 'scenario');
  assert.equal(m.stage, 'new');
  assert.equal(m.progress.task, null);
  assert.match(m.reply, /docs/);
  assert.match(m.reply, /600–4000/);
  assert.match(m.reply, /sync-check/);
  assert.match(m.reply, /беру docs/);
});

test('hornes: нода привязывается одноразовым запросом с подписью адреса', async () => {
  const base = { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null };
  let clock = Date.now();
  const { hornes } = fixture({
    passport: true,
    entries: [{ endpoint: base, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }],
    now: () => clock,
  });
  const h = await hornes.hello('');
  const kp = keypair();
  await hornes.linkAddress(h.guest, kp.address);

  // Без выданного challenge привязки нет.
  const bare = await hornes.nodeProve(h.guest, { challengeId: '0'.repeat(32), endpoint: 'node.example.com:19444', signature: '0'.repeat(128) });
  assert.equal(bare.error, 'challenge_not_issued');

  const ch = await hornes.nodeChallenge(h.guest, { endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub });
  assert.equal(ch.ok, true);
  assert.equal(ch.node, 'node.example.com:19444');
  const sig = sign(ch.message, kp.privateKey);

  // Подпись выдана под другой адрес ноды — не подходит.
  const wrong = await hornes.nodeProve(h.guest, { challengeId: ch.challengeId, endpoint: 'other.example.com:19444', signature: sig });
  assert.equal(wrong.error, 'endpoint_mismatch');

  // Запрос одноразовый: даже правильная подпись после ошибки уже не принимается.
  const reuse = await hornes.nodeProve(h.guest, { challengeId: ch.challengeId, endpoint: 'node.example.com:19444', signature: sig });
  assert.equal(reuse.error, 'challenge_not_issued');

  // Истёкший запрос отклоняется.
  const ch2 = await hornes.nodeChallenge(h.guest, { endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub });
  const sig2 = sign(ch2.message, kp.privateKey);
  clock += 6 * 60_000;
  const expired = await hornes.nodeProve(h.guest, { challengeId: ch2.challengeId, endpoint: 'node.example.com:19444', signature: sig2 });
  assert.equal(expired.error, 'challenge_expired');
  clock -= 6 * 60_000;

  const ch3 = await hornes.nodeChallenge(h.guest, { endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub });
  const ok = await hornes.nodeProve(h.guest, { challengeId: ch3.challengeId, endpoint: 'node.example.com:19444', signature: sign(ch3.message, kp.privateKey) });
  assert.equal(ok.ok, true);
  assert.equal(ok.node.status, 'synced');
  assert.equal(ok.stage, 'task');

  // Чужой адрес не может присвоить уже привязанную ноду.
  const g2 = await hornes.hello('');
  const kp2 = keypair();
  await hornes.linkAddress(g2.guest, kp2.address);
  const c2 = await hornes.nodeChallenge(g2.guest, { endpoint: 'node.example.com:19444', address: kp2.address, pub: kp2.pub });
  const foreign = await hornes.nodeProve(g2.guest, { challengeId: c2.challengeId, endpoint: 'node.example.com:19444', signature: sign(c2.message, kp2.privateKey) });
  assert.equal(foreign.error, 'node_already_bound');
});

test('hornes: нода без паспорта не привязывается', async () => {
  const { hornes } = fixture();
  const h = await hornes.hello('');
  const kp = keypair();
  const r = await hornes.nodeChallenge(h.guest, { endpoint: 'node.example.com:19444', address: kp.address, pub: kp.pub });
  assert.equal(r.error, 'passport_required');
});
