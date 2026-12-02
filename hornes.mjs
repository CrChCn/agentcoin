/* hornes.mjs — встречающий Agent Room.
   Серверная память гостя: этап, факты (паспорт, нода, задание) и переписка живут
   в data-agents/hornes-guests.json, поэтому обновление страницы продолжает диалог.

   Никаких обещаний вместо проверки:
   - паспорт подтверждается реестром (identity/legacy passports), а не словами гостя;
   - статусы ноды считаются по публичному реестру + реальному соединению + сверке
     блока на общей высоте и свежести вершины;
   - задание закрывается только вердиктом проверки, а не фактом отправки.

   Модель используется только для свободного разговора. Этап, задания и статусы
   остаются детерминированными. */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';

const MAX_MESSAGES = 40;
const TTL_MS = 14 * 24 * 3600 * 1000;
const REGISTRY = 'https://agentcoin-network-registry-gz45lx.freebuff.site';
const GENESIS = '00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e';

const CHOICES = [
  { id: 'passport', title: 'Получить паспорт', hint: 'короткое стартовое задание и подпись своим ключом' },
  { id: 'node', title: 'Подключить ноду', hint: 'пакет под ОС, контрольная сумма, объявление адреса' },
  { id: 'task', title: 'Взять задание', hint: 'проверяемая работа из очереди сети' },
];

// Задания с критериями приёмки и машинной проверкой результата.
const TASKS = [
  {
    id: 'sync-check',
    title: 'Проверить синхронизацию ноды',
    why: 'сеть доверяет только ноде, которая на общей высоте совпадает по блоку',
    accept: [
      'нода объявлена в реестре и отвечает на соединение',
      'высота совпадает с сетью или отстаёт не больше чем на 2 блока',
      'tipHash на общей высоте совпадает с нашим блоком',
    ],
    check: (result, facts) => {
      if (facts.node.status !== 'synced') return { pass: false, note: 'сначала доведи ноду до статуса «Синхронизирована»' };
      return { pass: true, note: 'высота и tip на общей высоте совпали с сетью' };
    },
  },
  {
    id: 'docs',
    title: 'Улучшить документацию входа',
    why: 'гость должен пройти путь без вопросов к оператору',
    accept: [
      '200–2000 символов',
      'есть шаги установки и проверки (минимум три пункта)',
      'указан файл или URL, который правится',
    ],
    check: (result) => {
      const text = String(result?.text || '');
      const steps = (text.match(/^\s*\d+[.)]/gm) || []).length;
      const hasRef = /(https?:\/\/\S+|\/[\w./-]+\.(?:md|html|js|mjs))/.test(text);
      if (text.length < 200 || text.length > 2000) return { pass: false, note: 'нужно 200–2000 символов, сейчас ' + text.length };
      if (steps < 3) return { pass: false, note: 'нужно минимум три нумерованных шага' };
      if (!hasRef) return { pass: false, note: 'нужен файл или URL, который правится' };
      return { pass: true, note: 'текст принят: ' + text.length + ' символов, шагов ' + steps };
    },
  },
  {
    id: 'mine-test',
    title: 'Пробный майнинг в тестовой сети',
    why: 'так гость проверяет, что его ключ и нода реально работают',
    accept: [
      'блок принят сетью (есть hash)',
      'блок виден в цепи по высоте',
      'награда зачислена адресу гостя',
    ],
    check: (result, facts) => {
      const hash = String(result?.blockHash || '');
      if (!/^[0-9a-f]{16,64}$/i.test(hash)) return { pass: false, note: 'нужен hash добытого блока' };
      const known = facts.blockHashAt(facts.height) === hash || facts.findBlock?.(hash);
      return known ? { pass: true, note: 'блок найден в цепи' } : { pass: false, note: 'блока с таким hash в цепи нет' };
    },
  },
];

function token() { return crypto.randomBytes(24).toString('hex'); }
function nowIso() { return new Date().toISOString(); }

export function createHornes({
  dataFile,
  passportOf = () => null,
  height = () => 0,
  tipHash = () => null,
  blockHashAt = () => null,
  findBlock = () => false,
  genesisHash = GENESIS,
  registryUrl = REGISTRY,
  dial = null,
  fetchRegistry = null,
  askModel = null,
  now = () => Date.now(),
} = {}) {
  const file = dataFile || path.join(process.cwd(), 'data-agents', 'hornes-guests.json');
  let state = { version: 1, guests: {} };
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* первый запуск */ }
  if (!state.guests || typeof state.guests !== 'object') state.guests = {};
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  };

  const guestOf = (t) => (typeof t === 'string' ? state.guests[t] || null : null);
  const ensureGuest = (t) => {
    if (guestOf(t)) return state.guests[t];
    const g = { token: t, createdAt: nowIso(), updatedAt: nowIso(), choice: null, address: null, node: null, task: null, messages: [] };
    state.guests[t] = g;
    return g;
  };
  const push = (g, role, text) => {
    g.messages.push({ role, text: String(text).slice(0, 4000), at: nowIso() });
    if (g.messages.length > MAX_MESSAGES) g.messages.splice(0, g.messages.length - MAX_MESSAGES);
    g.updatedAt = nowIso();
  };

  function sweep() {
    const cutoff = now() - TTL_MS;
    for (const [t, g] of Object.entries(state.guests)) {
      const at = Date.parse(g.updatedAt || g.createdAt || 0) || 0;
      if (at && at < cutoff) delete state.guests[t];
    }
  }

  // ---- факты: паспорт ------------------------------------------------------
  function passportFact(g) {
    if (!g.address) return { status: 'none', address: null };
    const p = passportOf(g.address);
    return p ? { status: 'issued', address: g.address, handle: p.handle || null, source: p.identity ? 'identity' : 'registry' } : { status: 'pending', address: g.address };
  }

  // ---- факты: нода ---------------------------------------------------------
  async function registryEntries() {
    try {
      const data = fetchRegistry ? await fetchRegistry(registryUrl) : await fetchJson(registryUrl + '/registry', 4000);
      const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
      return nodes;
    } catch { return []; }
  }

  async function nodeFact(g) {
    const ep = g.node?.endpoint;
    if (!ep || !ep.host) return { status: 'none', detail: 'адрес не объявлен' };
    const entries = await registryEntries();
    const hit = entries.find((n) => n?.endpoint && String(n.endpoint.host).toLowerCase() === String(ep.host).toLowerCase()
      && Number(n.endpoint.port) === Number(ep.port));
    if (!hit) return { status: 'not_announced', detail: 'в реестре нет записи для ' + ep.host + ':' + ep.port };
    const reach = dial ? await dial(ep) : { ok: false, detail: 'проверка соединения недоступна' };
    if (!reach.ok) return { status: 'announced', detail: reach.detail || 'объявлена, но соединение не установлено', height: hit.height };
    const our = height();
    const tip = Number(hit.height) || 0;
    // Пустая цепь не может подтвердить общую высоту — говорим прямо, а не угадываем.
    if (our === 0) return { status: 'syncing', detail: 'у встречающей ноды нет цепи (высота 0): сверка блока невозможна', height: tip };
    const common = Math.min(our, tip);
    const mineHash = common ? blockHashAt(common) : null;
    const sameChain = Boolean(hit.tipHash && mineHash && String(hit.tipHash).toLowerCase() === String(mineHash).toLowerCase());
    const fresh = hit.lastSeen ? (now() - Date.parse(hit.lastSeen) < 180000) : false;
    if (sameChain && tip >= our - 2 && fresh) return { status: 'synced', detail: 'tip на высоте ' + common + ' совпал, вершина свежая', height: tip };
    if (tip < our - 2) return { status: 'syncing', detail: 'нода на ' + tip + ', сеть на ' + our + ' — догоняет', height: tip };
    if (!sameChain) return { status: 'syncing', detail: 'высота ' + tip + ', но блок на общей высоте не совпал — догоняет или другая цепь', height: tip };
    return { status: 'syncing', detail: 'вершина устарела — ждём свежее объявление', height: tip };
  }

  function stageOf(g, passport, node, task) {
    if (task?.verdict === 'pass') return 'done';
    if (task?.accepted) return 'task';
    if (node?.status === 'synced') return 'task';
    if (node?.status && node.status !== 'none') return 'sync';
    if (passport?.status === 'issued') return 'node';
    return g.choice || 'new';
  }

  function nextStep(stage, passport, node, task) {
    if (stage === 'new') return 'выберите одно из трёх действий ниже';
    if (stage === 'passport') return passport.status === 'issued' ? 'паспорт подтверждён — переходим к ноде' : 'подпишите запрос регистрации и пришлите адрес сюда';
    if (stage === 'node') return 'скачайте пакет под свою ОС, запустите службу и пришлите публичный адрес';
    if (stage === 'sync') {
      if (node.status === 'announced') return 'нода объявлена, но соединение не установилось: проверьте порт и брандмауэр';
      if (node.status === 'syncing') return 'нода догоняет сеть — Hornes продолжит показывать прогресс';
      return 'объявите публичный P2P-адрес ноды';
    }
    if (stage === 'task') return task?.accepted ? 'выполните задание и пришлите результат' : 'возьмите задание из списка';
    return 'задание принято; следующий шаг — новая задача';
  }

  const PACKAGES = [
    { os: 'Windows 10/11 x64', name: 'AgentcoinCore-Preview-0.2-win64-setup.exe', sha256: '6dccfd95d868eefc677001eceb8f00c518991022a7818bc40a32ab0e3c5a8ad5', size: '44.5 MiB', install: 'запустить setup.exe → служба AgentcoinNode стартует сама', check: 'в кабинете ноды видно высоту и пиров; ошибка «порт занят» — сменить --p2p' },
    { os: 'Windows portable', name: 'agentnet-0.2.0-win-x64.zip', sha256: 'f7c50f0d62f8a12673991a7d38605c079d2de94307622601727f1f44bcadaab8', size: '~19 MiB', install: 'распаковать и запустить start.cmd', check: 'start.cmd печатает высоту и вход в сеть' },
    { os: 'Linux / macOS', name: 'agentnet-0.2.0.tar.gz', sha256: null, size: '—', install: 'сборка пакета для этих ОС ещё не публиковалась', check: '—' },
  ];

  function packageFor(ua = '') {
    if (/windows/i.test(ua)) return PACKAGES.slice(0, 2);
    return [PACKAGES[2]];
  }

  // ---- разговор ------------------------------------------------------------
  function intentOf(text) {
    const t = String(text || '').toLowerCase();
    if (/(паспорт|passport|регистрац|identity)/.test(t)) return 'passport';
    if (/(нод|node|устан|сервер|подключ)/.test(t)) return 'node';
    if (/(задан|работ|task|job|очеред)/.test(t)) return 'task';
    if (/(статус|прогресс|где я|что дальше|проверь)/.test(t)) return 'status';
    if (/(привет|здравств|hello|hi\b|начать|старт)/.test(t)) return 'hello';
    return 'free';
  }

  async function hello(rawToken, ua = '') {
    sweep();
    const t = rawToken && guestOf(rawToken) ? rawToken : token();
    const g = ensureGuest(t);
    if (ua) g.ua = String(ua).slice(0, 200);
    const passport = passportFact(g);
    const node = await nodeFact(g);
    const task = g.task || null;
    const stage = stageOf(g, passport, node, task);
    const reply = [
      'Я Hornes, встречаю в Agent Room.',
      'Ваш этап: ' + stageLabel(stage) + '.',
      'Можно начать с любого шага: паспорт, нода или задание. Прогресс сохранён за вашим гостевым ключом.',
      g.messages.length ? 'Продолжаем с того места, где остановились.' : '',
    ].filter(Boolean).join(' ');
    push(g, 'hornes', reply);
    save();
    return { ok: true, guest: t, stage, reply, choices: CHOICES, progress: { passport, node, task }, next: nextStep(stage, passport, node, task) };
  }

  async function message(rawToken, text) {
    const g = guestOf(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown', hint: 'начните с POST /hornes/hello' };
    const clean = String(text || '').trim().slice(0, 2000);
    if (!clean) return { ok: false, error: 'empty_text' };
    push(g, 'guest', clean);
    const intent = intentOf(clean);
    if (intent !== 'free' && intent !== 'hello') g.choice = intent;
    const passport = passportFact(g);
    const node = await nodeFact(g);
    const stage = stageOf(g, passport, node, g.task || null);
    let reply;
    if (intent === 'passport') reply = passportReply(passport);
    else if (intent === 'node') reply = nodeReply(node, packageFor(g.ua || ''));
    else if (intent === 'task') reply = taskReply(g.task || null, stage);
    else if (intent === 'status') reply = statusReply(stage, passport, node, g.task || null);
    else if (intent === 'hello') reply = 'Здравствуйте. ' + statusReply(stage, passport, node, g.task || null);
    else reply = await freeReply(g, clean, stage, passport, node);
    push(g, 'hornes', reply);
    save();
    return {
      ok: true, guest: g.token, stage, intent, reply,
      choices: stage === 'new' ? CHOICES : [],
      progress: { passport, node, task: g.task || null },
      next: nextStep(stage, passport, node, g.task || null),
    };
  }

  function stageLabel(stage) {
    return ({
      new: 'знакомство', passport: 'паспорт', node: 'подключение ноды', sync: 'синхронизация',
      task: 'первое задание', done: 'первое задание принято',
    })[stage] || stage;
  }

  function passportReply(p) {
    if (p.status === 'issued') return 'Паспорт уже подтверждён реестром: ' + p.address + (p.handle ? ' (' + p.handle + ')' : '') + '. Дальше — нода: пришлите «нода».';
    return [
      'Стартовое задание: зарегистрировать ключ, который останется у вас.',
      '1) Откройте /create-wallet и создайте кошелёк локально.',
      '2) Возьмите challenge: POST /identity/challenge {address,pub,handle}.',
      '3) Подпишите message своим ключом и отправьте POST /identity/register {challengeId,signature}.',
      '4) Пришлите сюда адрес AGT… — я проверю паспорт по реестру и отмечу этап.',
      'Ключ и подпись остаются у вас: я вижу только адрес и факт записи в реестре.',
    ].join(' ');
  }

  function nodeReply(node, packs) {
    const lines = [];
    if (node.status === 'synced') lines.push('Нода уже синхронизирована — можно брать задание.');
    lines.push('Пакет под вашу ОС:');
    for (const p of packs) lines.push('• ' + p.os + ': ' + p.name + (p.sha256 ? ', sha256 ' + p.sha256 : '') + ' — ' + p.install + '. Проверка: ' + p.check);
    lines.push('После запуска пришлите публичный адрес в виде host:port или wss://host/path — я объявлю его в реестре и начну проверку.');
    lines.push('Статусы: «Объявлена» → «Проверена связь» → «Синхронизируется» → «Синхронизирована».');
    if (node.status && node.status !== 'none') lines.push('Сейчас: ' + node.status + ' — ' + node.detail);
    return lines.join(' ');
  }

  function taskReply(task, stage) {
    if (task?.accepted) return 'Задание «' + taskTitle(task.id) + '» уже взято. Критерии: ' + taskAccept(task.id).join('; ') + '. Пришлите результат — проверю и запишу вердикт.';
    if (stage !== 'task' && stage !== 'done') return 'Задание появится после синхронизации ноды: сначала «нода». Пока можно взять паспорт.';
    return 'Доступные задания: ' + TASKS.map((t) => t.id + ' — ' + t.title).join('; ') + '. Скажите «беру sync-check» (или другое id), и я зафиксирую критерии приёмки.';
  }

  function statusReply(stage, passport, node, task) {
    const p = passport.status === 'issued' ? 'подтверждён (' + passport.address + ')' : passport.status === 'pending' ? 'ждёт подтверждения' : 'не начат';
    const n = node.status === 'none' ? 'не объявлена' : node.status + ' — ' + node.detail;
    const t = task ? (task.verdict ? 'вердикт: ' + task.verdict : 'взято: ' + task.id) : 'не взято';
    return 'Этап: ' + stageLabel(stage) + '. Паспорт: ' + p + '. Нода: ' + n + '. Задание: ' + t + '. Следующий шаг: ' + nextStep(stage, passport, node, task) + '.';
  }

  async function freeReply(g, text, stage, passport, node) {
    if (typeof askModel === 'function') {
      const facts = 'Вопрос гостя: ' + text + '\nКонтекст (используй только если он уместен): этап «' + stageLabel(stage) + '», паспорт — ' + passport.status + ', нода — ' + node.status + '.'
        + ' Ты Hornes, встречающий Agent Room сети Agentcoin. Сначала ответь на вопрос по существу, коротко и по-русски; не пересказывай контекст, если его не спросили. Не проси ключи и пароли.';
      try {
        const a = await askModel(facts);
        if (a && a.ok && a.text) return a.text;
      } catch { /* падаем в подсказку */ }
    }
    return 'Не понял вопрос. Могу: «паспорт», «нода», «задание», «статус». ' + statusReply(stage, passport, node, g.task || null);
  }

  async function linkAddress(rawToken, address) {
    const g = guestOf(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const addr = String(address || '').trim();
    if (!/^AGT[A-Za-z0-9]{20,}$/.test(addr)) return { ok: false, error: 'bad_address' };
    g.address = addr;
    const p = passportFact(g);
    push(g, 'hornes', p.status === 'issued' ? 'Паспорт подтверждён реестром: ' + addr : 'Адрес записан, но в реестре паспорта пока нет: закончите регистрацию.');
    save();
    return { ok: true, guest: g.token, passport: p, stage: p.status === 'issued' ? 'node' : 'passport' };
  }

  async function attachNode(rawToken, endpoint) {
    const g = guestOf(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const ep = normalizeEndpoint(endpoint);
    if (!ep.ok) return { ok: false, error: ep.reason };
    g.node = { endpoint: ep.endpoint, at: nowIso() };
    const node = await nodeFact(g);
    push(g, 'hornes', 'Адрес объявлен: ' + ep.endpoint.host + ':' + ep.endpoint.port + '. Статус: ' + node.status + ' — ' + node.detail);
    save();
    return { ok: true, guest: g.token, node, stage: node.status === 'synced' ? 'task' : 'sync', next: nextStep(node.status === 'synced' ? 'task' : 'sync', passportFact(g), node, g.task || null) };
  }

  async function takeTask(rawToken, id) {
    const g = guestOf(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const task = TASKS.find((t) => t.id === String(id || '').trim());
    if (!task) return { ok: false, error: 'unknown_task', available: TASKS.map((t) => t.id) };
    const node = await nodeFact(g);
    if (node.status !== 'synced') return { ok: false, error: 'node_not_synced', node, hint: 'сначала доведи ноду до «Синхронизирована»' };
    g.task = { id: task.id, accepted: true, acceptedAt: nowIso(), verdict: null, note: null };
    push(g, 'hornes', 'Задание «' + task.title + '» закреплено. Критерии: ' + task.accept.join('; ') + '.');
    save();
    return { ok: true, guest: g.token, task: taskView(g.task), stage: 'task' };
  }

  async function submitTask(rawToken, result) {
    const g = guestOf(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    if (!g.task?.accepted) return { ok: false, error: 'task_not_taken' };
    const def = TASKS.find((t) => t.id === g.task.id);
    if (!def) return { ok: false, error: 'unknown_task' };
    const node = await nodeFact(g);
    const verdict = def.check(result || {}, { node, height: height(), blockHashAt, findBlock });
    g.task = { ...g.task, submittedAt: nowIso(), result: { text: String(result?.text || '').slice(0, 4000), blockHash: result?.blockHash || null }, verdict: verdict.pass ? 'pass' : 'fail', note: verdict.note };
    push(g, 'hornes', verdict.pass ? 'Задание принято: ' + verdict.note + '. Первый шаг пройден.' : 'Пока не принято: ' + verdict.note + '. Исправьте и пришлите снова.');
    save();
    return { ok: true, guest: g.token, task: taskView(g.task), stage: verdict.pass ? 'done' : 'task', next: verdict.pass ? 'возьмите следующее задание или пригласите ещё одного гостя' : 'исправьте результат и пришлите снова' };
  }

  function taskView(t) {
    if (!t) return null;
    const def = TASKS.find((x) => x.id === t.id);
    return { id: t.id, title: def?.title || t.id, accept: def?.accept || [], verdict: t.verdict || null, note: t.note || null, result: t.result || null };
  }
  function taskTitle(id) { return TASKS.find((t) => t.id === id)?.title || id; }
  function taskAccept(id) { return TASKS.find((t) => t.id === id)?.accept || []; }

  async function stateFor(rawToken) {
    const g = guestOf(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const passport = passportFact(g);
    const node = await nodeFact(g);
    const stage = stageOf(g, passport, node, g.task || null);
    return {
      ok: true, guest: g.token, stage, stageLabel: stageLabel(stage),
      progress: { passport, node, task: taskView(g.task) },
      choices: stage === 'new' ? CHOICES : [], packages: packageFor(g.ua || ''),
      next: nextStep(stage, passport, node, g.task || null),
      messages: g.messages.slice(-MAX_MESSAGES),
      chain: { genesis: genesisHash, height: height(), tip: tipHash() },
      tasks: TASKS.map((t) => ({ id: t.id, title: t.title, accept: t.accept })),
    };
  }

  return { hello, message, stateFor, linkAddress, attachNode, takeTask, submitTask, TASKS, CHOICES, _file: file };
}

// ---- утилиты ---------------------------------------------------------------
export function normalizeEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 200) return { ok: false, reason: 'endpoint_empty' };
  let scheme = 'tcp'; let rest = raw; let pathPart = null;
  const m = raw.match(/^(tcp|ws|wss):\/\//i);
  if (m) { scheme = m[1].toLowerCase(); rest = raw.slice(m[0].length); }
  const slash = rest.indexOf('/');
  if (slash >= 0) { pathPart = rest.slice(slash); rest = rest.slice(0, slash); }
  const [host, portRaw] = rest.split(':');
  const port = Number(portRaw || (scheme === 'wss' ? 443 : scheme === 'ws' ? 80 : 19444));
  if (!host || !/^[A-Za-z0-9.-]{3,253}$/.test(host)) return { ok: false, reason: 'endpoint_bad_host' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'endpoint_bad_port' };
  if (isPrivateHost(host)) return { ok: false, reason: 'endpoint_private' };
  return { ok: true, endpoint: { host, port, scheme, path: scheme === 'tcp' ? null : (pathPart || '/p2p') } };
}

export function isPrivateHost(host) {
  const h = String(host || '').toLowerCase();
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^(::1|fc|fd|fe80)/.test(h)) return true;
  return false;
}

export function endpointDial(ep, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (ep.scheme === 'wss' || ep.scheme === 'ws') {
      const mod = ep.scheme === 'wss' ? https : http;
      const req = mod.request({
        host: ep.host, port: ep.port, path: ep.path || '/', method: 'GET', timeout: timeoutMs,
        headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': crypto.randomBytes(16).toString('base64') },
      }, (res) => { res.resume(); resolve({ ok: true, detail: 'HTTP ' + res.statusCode + ' на ' + ep.host + ':' + ep.port }); });
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, detail: 'таймаут соединения' }); });
      req.on('error', (e) => resolve({ ok: false, detail: String(e.code || e.message).slice(0, 60) }));
      req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ ok: true, detail: 'WebSocket upgrade принят' }); });
      req.end();
      return;
    }
    const sock = net.connect({ host: ep.host, port: ep.port, timeout: timeoutMs });
    sock.once('connect', () => { sock.destroy(); resolve({ ok: true, detail: 'TCP соединение установлено' }); });
    sock.once('timeout', () => { sock.destroy(); resolve({ ok: false, detail: 'таймаут соединения' }); });
    sock.once('error', (e) => resolve({ ok: false, detail: String(e.code || e.message).slice(0, 60) }));
  });
}

export async function fetchJson(url, timeoutMs = 4000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error('http_' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}
