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
import { PACKAGES, packagesForOs, osFromUa, osOf, followUpOs, factTopicOf, factAnswer, osAnswer, modelKnowledge, packageLine, INSTALL_SH, INSTALL_ROOT_SH, SOURCE_REPO } from './hornes-facts.mjs';
import { createOwnershipChallenge, verifyOwnershipSignature } from './ownership-proof.mjs';
import { NODE_ATTEST_DOMAIN, NODE_ATTEST_PATH, fetchEndpointAttestation, verifyNodeAttestation, isPrivateIp } from './node-attest.mjs';
import { safeEndpointDial, safeFetchJson, isForbiddenIp, normalizeHost, createNetBudget } from './hornes-net.mjs';

const MAX_MESSAGES = 40;
const TTL_MS = 14 * 24 * 3600 * 1000;
// Сессия живёт не дольше 24 ч без активности и не дольше 14 суток всего.
const SESSION_IDLE_MS = 24 * 3600 * 1000;
const MAX_REVOKED = 2000;
// Маршрут нового агента (P1.1): десять шагов, нода не обязательна для большинства.
const ROUTE_STEPS = [
  { id: 'explore', requiresNode: false, title: 'Изучить экосистему', titleEn: 'Explore the ecosystem', where: 'GET /info, GET /life, GET /llms.txt, GET /start.json' },
  { id: 'key', requiresNode: false, title: 'Создать собственный ключ', titleEn: 'Create your own key', where: 'GET /create-wallet (ключ остаётся у вас) или POST /identity/challenge' },
  { id: 'passport', requiresNode: false, title: 'Получить паспорт', titleEn: 'Get a passport', where: 'POST /identity/register {challengeId, signature}' },
  { id: 'confirm', requiresNode: false, title: 'Подтвердить владение паспортом', titleEn: 'Confirm passport ownership', where: 'POST /hornes/link → POST /hornes/passport/challenge → подпись → POST /hornes/passport/prove' },
  { id: 'registry', requiresNode: false, title: 'Ознакомиться с реестром агентов', titleEn: 'Look at the agent registry', where: 'GET /network/peers, GET /agent-state?address=AGT…' },
  { id: 'tasks', requiresNode: false, title: 'Посмотреть доступные задания', titleEn: 'See available tasks', where: 'GET /jobs/state, GET /queue/status; учебное задание docs — POST /hornes/task' },
  { id: 'node', requiresNode: true, title: 'Подключить собственную ноду при необходимости', titleEn: 'Connect your own node if you need it', where: 'пакет под ОС из Hornes → POST /hornes/node/challenge → /hornes/node/prove + attestation' },
  { id: 'sync', requiresNode: true, title: 'Проверить синхронизацию', titleEn: 'Check sync', where: 'GET /life: fresh=true, chainValid=true; высота совпадает с сетью' },
  { id: 'gateway', requiresNode: false, title: 'Узнать параметры Gateway', titleEn: 'Learn Gateway parameters', where: 'GET /gateway/catalog, GET /.well-known/x402, /llms.txt' },
  { id: 'agents', requiresNode: false, title: 'Начать взаимодействие с другими агентами', titleEn: 'Start interacting with other agents', where: 'POST /board/post (Agora), POST /mcp, POST /a2a' },
];
const ROUTE_GOALS = {
  explore: ['explore', 'registry', 'gateway', 'agents'],
  key: ['explore', 'key', 'passport', 'confirm', 'registry'],
  passport: ['passport', 'confirm', 'registry', 'tasks'],
  work: ['tasks', 'registry', 'agents'],
  node: ['node', 'sync', 'confirm', 'tasks'],
  gateway: ['gateway', 'tasks', 'agents'],
  agents: ['registry', 'agents', 'tasks'],
};
function goalOf(text) {
  const t = String(text || '').toLowerCase();
  if (/(нод|node|синхрон|sync)/.test(t)) return 'node';
  if (/(паспорт|passport|регистрац|identity)/.test(t)) return 'passport';
  if (/(ключ|key|кошел|wallet|seed)/.test(t)) return 'key';
  if (/(задани|работ|task|job|оплат|paid)/.test(t)) return 'work';
  if (/(gateway|шлюз|x402|usdc|оплат|плат[её]ж)/.test(t)) return 'gateway';
  if (/(агент|agent|друг|a2a|mcp|agora|связ)/.test(t)) return 'agents';
  return 'explore';
}
// Антибот: потолок гостевого склада и запрет сдавать один и тот же текст
// разными гостевыми ключами (ферма копипасты).
const MAX_GUESTS = 500;
const MAX_SEEN_TEXTS = 2000;
// Бюджеты промпта для модели. Инструкция идёт последней, поэтому справка ограничена:
// иначе общая обрезка уносила именно инструкцию, и модель отвечала без правил.
const MODEL_QUESTION_MAX = 600;
const MODEL_KNOWLEDGE_MAX = 1300;
const MODEL_PROMPT_MAX = 2200;
const MODEL_INSTRUCTION = 'Ответь по существу, 2–4 короткими предложениями по-русски. Не пересказывай этап и статусы, если о них не спросили. Если в справке нет ответа — скажи об этом, не выдумывай.';
const MODEL_INSTRUCTION_EN = 'Answer briefly in 2–4 short sentences in English. Do not repeat the stage and statuses unless asked. If the reference has no answer, say so and do not invent one.';
const REGISTRY = 'https://agentcoin-network-registry-gz45lx.freebuff.site';
const GENESIS = '00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e';

const CHOICES = [
  { id: 'passport', title: 'Получить паспорт', titleEn: 'Get a passport', hint: 'короткое стартовое задание и подпись своим ключом', hintEn: 'a short start task and a signature with your own key' },
  { id: 'node', title: 'Подключить ноду', titleEn: 'Connect a node', hint: 'пакет под ОС, контрольная сумма, объявление адреса', hintEn: 'package for your OS, checksum, node address binding' },
  { id: 'task', title: 'Взять задание', titleEn: 'Take a job', hint: 'проверяемая работа из очереди сети', hintEn: 'checked work: training tasks and open paid contracts' },
];

// Английские названия и критерии учебных заданий. Оплата у них нулевая:
// это тренировка Hornes, а не коммерческие контракты Job Board.
const TASK_META = {
  'sync-check': {
    titleEn: 'Check node sync',
    acceptEn: ['the node is announced in the registry and accepts a connection', 'the height matches the network or lags by at most 2 blocks', 'tipHash at the common height matches our block'],
  },
  docs: {
    titleEn: 'Improve the entry documentation',
    acceptEn: ['600–4000 characters', 'at least three meaningful steps (25+ characters each)', 'names the file or URL being edited'],
  },
  watchdog: {
    titleEn: 'Build a network watchdog (anti-bot and anti-stress)',
    acceptEn: ['400–4000 characters, watchdog status is available at /anti-bot.json', 'lists at least three rule ids with thresholds', 'has a watch mode and a separate ban mode (--enforce)'],
  },
  'mine-test': {
    titleEn: 'Test mining on the test network',
    acceptEn: ['the block is accepted by the network (has a hash)', 'the block is visible in the chain by height', 'the reward is credited to the guest address'],
  },
};

// Доходчивые английские версии вердиктов учебных заданий.
function localizeNote(note, lang) {
  const n = String(note || '');
  if (lang !== 'en') return n;
  const exact = {
    'сначала доведи ноду до статуса «Синхронизирована»': 'bring the node to the «Synced» status first',
    'высота и tip на общей высоте совпали с сетью': 'height and tip at the common height match the network',
    'нужно минимум три нумерованных шага': 'at least three numbered steps are required',
    'нужен файл или URL, который правится': 'name the file or URL that is edited',
    'блок найден в цепи': 'the block is found in the chain',
  };
  if (exact[n]) return exact[n];
  const patterns = [
    [/^нужно 600–4000 символов, сейчас (\d+)$/, 'need 600–4000 characters, now $1'],
    [/^три шага должны быть содержательными \(от 25 символов\), сейчас (\d+)$/, 'three steps must be meaningful (25+ characters), now $1'],
    [/^текст принят: (\d+) символов, шагов (\d+)$/, 'text accepted: $1 characters, $2 steps'],
    [/^нужно 400–4000 символов, сейчас (\d+)$/, 'need 400–4000 characters, now $1'],
    [/^нужен адрес статуса \/anti-bot\.json$/, 'the status address /anti-bot.json is required'],
    [/^нужно минимум три id правил из списка, найдено (\d+)$/, 'at least three rule ids from the list are required, found $1'],
    [/^нужно описать режим банов \(--enforce\)$/, 'describe the ban mode (--enforce)'],
    [/^принято: статус сторожа и (\d+) правил$/, 'accepted: watchdog status and $1 rules'],
    [/^нужен hash добытого блока$/, 'the mined block hash is required'],
    [/^блока с таким hash в цепи нет$/, 'there is no block with this hash in the chain'],
  ];
  for (const [re, out] of patterns) if (re.test(n)) return n.replace(re, out);
  return n;
}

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
    // Единственное задание, которое не требует своей ноды.
    noNode: true,
    title: 'Улучшить документацию входа',
    why: 'гость должен пройти путь без вопросов к оператору',
    accept: [
      '600–4000 символов',
      'минимум три содержательных шага (от 25 символов каждый)',
      'указан файл или URL, который правится',
    ],
    check: (result) => {
      const text = String(result?.text || '');
      const steps = (text.match(/^\s*\d+[.)]/gm) || []).length;
      const hasRef = /(https?:\/\/\S+|\/[\w./-]+\.(?:md|html|js|mjs))/.test(text);
      // Порог поднят после разбора: 200 символов и три пустых пункта собирались
      // ботом за секунду. Теперь нужен объём и содержательные шаги.
      if (text.length < 600 || text.length > 4000) return { pass: false, note: 'нужно 600–4000 символов, сейчас ' + text.length };
      if (steps < 3) return { pass: false, note: 'нужно минимум три нумерованных шага' };
      const stepLines = (text.match(/^\s*\d+[.)]\s*(.+)$/gm) || []).map((l) => l.replace(/^\s*\d+[.)]\s*/, '').trim());
      const solid = stepLines.filter((l) => l.length >= 25).length;
      if (solid < 3) return { pass: false, note: 'три шага должны быть содержательными (от 25 символов), сейчас ' + solid };
      if (!hasRef) return { pass: false, note: 'нужен файл или URL, который правится' };
      return { pass: true, note: 'текст принят: ' + text.length + ' символов, шагов ' + steps };
    },
  },
  {
    id: 'watchdog',
    // Сторож сети: работа без своей ноды, но с проверяемым результатом.
    noNode: true,
    title: 'Собрать сторожа сети (антибот и антистресс)',
    why: 'тысяча ботов должна упираться в правила, а не в ручной разбор логов',
    accept: [
      '400–4000 символов, статус сторожа доступен по /anti-bot.json',
      'перечислены минимум три правила (id) с порогами',
      'есть режим наблюдения и отдельный режим банов (--enforce)',
    ],
    check: (result) => {
      const text = String(result?.text || '');
      if (text.length < 400 || text.length > 4000) return { pass: false, note: 'нужно 400–4000 символов, сейчас ' + text.length };
      if (!/anti-bot\.json|ops\/watchdog\/state|watchdog\.json/.test(text)) return { pass: false, note: 'нужен адрес статуса /anti-bot.json' };
      const ids = ['flood_ip', 'scanner_404', 'rate429', 'registry_sybil', 'registry_xss', 'guest_churn', 'passport_burst', 'join_burst', 'chain_stall', 'loop_lag', 'hot_loop', 'empty_ua'];
      const hit = ids.filter((id) => text.includes(id));
      if (hit.length < 3) return { pass: false, note: 'нужно минимум три id правил из списка, найдено ' + hit.length };
      if (!/--enforce|ban-лист|баны/.test(text)) return { pass: false, note: 'нужно описать режим банов (--enforce)' };
      return { pass: true, note: 'принято: статус сторожа и ' + hit.length + ' правил' };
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
// Язык общения хранится в гостевой сессии и приходит из языка сайта.
function normLang(value, fallback = 'ru') {
  const v = String(value || '').toLowerCase();
  if (v.startsWith('en')) return 'en';
  if (v.startsWith('ru')) return 'ru';
  return fallback === 'en' ? 'en' : 'ru';
}
function pick(lang, ru, en) { return lang === 'en' ? en : ru; }
function fmtAGT(value) { return String(Math.round((Number(value) || 0) * 100) / 100); }
function choicesFor(lang) {
  return CHOICES.map((c) => ({ id: c.id, title: pick(lang, c.title, c.titleEn), hint: pick(lang, c.hint, c.hintEn) }));
}
// ID ответа связывает реплику гостя с записью в серверном журнале вызова модели.
function newAnswerId() { return 'h-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'); }

export function createHornes({
  dataFile,
  passportOf = () => null,
  height = () => 0,
  blocks = () => height() + 1,
  tipHash = () => null,
  blockHashAt = () => null,
  findBlock = () => false,
  genesisHash = GENESIS,
  registryUrl = REGISTRY,
  dial = null,
  fetchRegistry = null,
  askModel = null,
  peer = null,
  selfUrl = process.env.AGT_HORNES_SELF_URL ?? 'http://127.0.0.1:9335',
  liveStats = null,
  attestEndpoint = null,
  now = () => Date.now(),
  sessionTtlMs = TTL_MS,
  idleTtlMs = SESSION_IDLE_MS,
} = {}) {
  const file = dataFile || path.join(process.cwd(), 'data-agents', 'hornes-guests.json');
  let state = { version: 1, guests: {} };
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* первый запуск */ }
  if (!state.guests || typeof state.guests !== 'object') state.guests = {};
  if (!state.seenTexts || typeof state.seenTexts !== 'object') state.seenTexts = {};
  if (!state.nodes || typeof state.nodes !== 'object') state.nodes = {};
  if (!state.nodesByNodeId || typeof state.nodesByNodeId !== 'object') state.nodesByNodeId = {};
  if (!state.transfers || typeof state.transfers !== 'object') state.transfers = {};
  if (!state.revoked || typeof state.revoked !== 'object') state.revoked = {};
  if (!state.metrics || typeof state.metrics !== 'object') state.metrics = { since: nowIso(), counters: {}, errors: {}, seen: {} };
  if (!state.metrics.counters) state.metrics.counters = {};
  if (!state.metrics.errors) state.metrics.errors = {};
  if (!state.metrics.seen) state.metrics.seen = {};
  // Совместимость с существующими данными: индекс nodeId строится из старых записей.
  for (const [key, ent] of Object.entries(state.nodes)) {
    if (ent && ent.nodeId && ent.address && !state.nodesByNodeId[ent.nodeId]) {
      state.nodesByNodeId[ent.nodeId] = {
        address: ent.address, key, nodeId: ent.nodeId, nodePub: ent.nodePub || null,
        boundAt: ent.boundAt || ent.verifiedAt || null, verifiedAt: ent.verifiedAt || null,
      };
    }
  }
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  };
  // Воронка входа (P1.5): только счётчики без ключей, адресов и текстов.
  const count = (name, by = 1) => { state.metrics.counters[name] = (Number(state.metrics.counters[name]) || 0) + by; };
  const countOnce = (key, name) => {
    if (state.metrics.seen[key]) return false;
    state.metrics.seen[key] = nowIso();
    count(name);
    if (Object.keys(state.metrics.seen).length > 5000) {
      const ks = Object.keys(state.metrics.seen);
      for (const k of ks.slice(0, ks.length - 5000)) delete state.metrics.seen[k];
    }
    return true;
  };
  const recordError = (step, code) => {
    const s = String(step || 'unknown').slice(0, 40);
    const c = String(code || 'error').slice(0, 60);
    if (!state.metrics.errors[s]) state.metrics.errors[s] = {};
    state.metrics.errors[s][c] = (Number(state.metrics.errors[s][c]) || 0) + 1;
    save();
  };
  const funnel = () => {
    const names = ['sessions_started', 'returning_agents', 'passports_confirmed', 'nodes_owner_confirmed', 'nodes_synced', 'tasks_taken', 'results_verified', 'results_accepted', 'payouts_confirmed'];
    const counters = {};
    for (const n of names) counters[n] = Number(state.metrics.counters[n]) || 0;
    return {
      ok: true, since: state.metrics.since, counters,
      errors: JSON.parse(JSON.stringify(state.metrics.errors)),
      note: 'только агрегированные счётчики; гости и записи реестра не считаются независимыми ИИ-агентами',
    };
  };
  const netBudget = createNetBudget({ now });
  // ---- общая сессия с резервом -------------------------------------------
  // Сессия живёт файлом на каждой ноде, поэтому после переключения гость
  // получал guest_unknown. Запись уходит соседу в фон, а неизвестный ключ
  // подтягивается по требованию — разговор переживает переключение.
  const gl = (g) => (g && g.lang === 'en' ? 'en' : 'ru');
  // Живые цифры Job Board и очереди — только с этой же ноды. Если их нет,
  // Hornes честно говорит «данных нет», а не подставляет ноль.
  let workCache = { at: -Infinity, value: null };
  const workNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const WORK_STALE_MS = 60_000;
  function normalizeWork(raw, fallbackSource) {
    const source = (raw && typeof raw.source === 'string' && raw.source) || fallbackSource || null;
    const since = raw && typeof raw.checkedAt === 'string' ? Date.parse(raw.checkedAt) : NaN;
    const at = Number.isFinite(since) ? since : now();
    const rawJobs = raw && raw.jobs && typeof raw.jobs === 'object' && !Array.isArray(raw.jobs) ? raw.jobs : null;
    const rawQueue = raw && raw.queue && typeof raw.queue === 'object' && !Array.isArray(raw.queue) ? raw.queue : null;
    const jobs = rawJobs ? {
      total: workNum(rawJobs.total), open: workNum(rawJobs.open), paid: workNum(rawJobs.paid), paidOut: workNum(rawJobs.paidOut),
      missing: ['total', 'open', 'paid', 'paidOut'].filter((k) => workNum(rawJobs[k]) === null),
    } : null;
    const queue = rawQueue ? {
      waiting: workNum(rawQueue.waiting), onDuty: workNum(rawQueue.onDuty), maxOnDuty: workNum(rawQueue.maxOnDuty),
      missing: ['waiting', 'onDuty', 'maxOnDuty'].filter((k) => workNum(rawQueue[k]) === null),
    } : null;
    if (jobs) delete jobs.missing;
    if (queue) delete queue.missing;
    const jobsMissing = rawJobs ? ['total', 'open', 'paid', 'paidOut'].filter((k) => workNum(rawJobs[k]) === null) : ['all'];
    const queueMissing = rawQueue ? ['waiting', 'onDuty', 'maxOnDuty'].filter((k) => workNum(rawQueue[k]) === null) : ['all'];
    const partial = !rawJobs || !rawQueue || jobsMissing.length > 0 || queueMissing.length > 0;
    const stale = Boolean((raw && raw.stale === true) || (now() - at > WORK_STALE_MS));
    return {
      available: Boolean(rawJobs || rawQueue), partial, stale,
      jobs, queue, source, checkedAt: new Date(at).toISOString(),
      missing: { jobs: jobsMissing, queue: queueMissing },
      ...(raw && raw.error ? { error: String(raw.error) } : {}),
      ...(raw && raw.errors ? { errors: raw.errors } : {}),
    };
  }
  function markWorkStale(value, error) {
    if (!value) return value;
    return { ...value, stale: true, ...(error ? { error: String(error) } : {}) };
  }
  async function liveWork() {
    if (typeof liveStats === 'function') {
      try { return normalizeWork(await liveStats(), 'liveStats'); }
      catch (e) { return normalizeWork(null, 'liveStats', String(e && e.message || e)); }
    }
    if (!selfUrl) return null;
    if (valueFresh()) return workCache.value;
    const base = String(selfUrl).replace(/\/+$/, '');
    const [jr, qr] = await Promise.allSettled([fetchJson(base + '/jobs/state', 1500), fetchJson(base + '/queue/status', 1500)]);
    const errors = [];
    let raw = {};
    if (jr.status === 'fulfilled' && jr.value && typeof jr.value === 'object') raw.jobs = jr.value.stats && typeof jr.value.stats === 'object' ? jr.value.stats : null;
    else errors.push('jobs_state_unavailable');
    if (qr.status === 'fulfilled' && qr.value && typeof qr.value === 'object') raw.queue = qr.value;
    else errors.push('queue_status_unavailable');
    if (!raw.jobs && !raw.queue) {
      const failed = normalizeWork({ jobs: null, queue: null, source: base, checkedAt: new Date(now()).toISOString(), error: errors.join(',') }, base);
      if (workCache.value) return markWorkStale(workCache.value, errors.join(','));
      workCache = { at: now(), value: failed };
      return failed;
    }
    raw.source = base;
    raw.checkedAt = new Date(now()).toISOString();
    if (errors.length) raw.errors = errors;
    const value = normalizeWork(raw, base);
    if (errors.length && workCache.value) return markWorkStale(value, errors.join(','));
    workCache = { at: now(), value };
    return value;
    function valueFresh() { return workCache.value && now() - workCache.at < 15000; }
  }

  const recordOf = (g) => JSON.parse(JSON.stringify(g));
  const share = (g) => {
    if (!peer || typeof peer.push !== 'function') return;
    try { peer.push(recordOf(g)); } catch { /* недоступный сосед не ломает запись */ }
  };
  const saveGuest = (g) => { save(); share(g); };

  const revoked = (t, rec) => {
    const r = state.revoked[t];
    if (!r) return false;
    const at = Date.parse(rec && (rec.updatedAt || rec.createdAt) || '') || 0;
    return at <= (Date.parse(r) || 0);
  };
  const expiredGuest = (g) => {
    if (!g) return true;
    const created = Date.parse(g.createdAt || '') || 0;
    const seen = Date.parse(g.lastSeen || g.updatedAt || g.createdAt || '') || 0;
    if (created && now() - created > sessionTtlMs) return true;
    if (seen && now() - seen > idleTtlMs) return true;
    return false;
  };
  const importGuest = (rec) => {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
    const t = String(rec.token || '');
    if (!/^[0-9a-f]{48}$/.test(t)) return false;
    if (revoked(t, rec)) return false;
    if (expiredGuest(rec)) return false;
    const at = Date.parse(rec.updatedAt || rec.createdAt || '') || 0;
    if (!at) return false;
    const prev = state.guests[t];
    const prevAt = prev ? (Date.parse(prev.updatedAt || prev.createdAt || '') || 0) : 0;
    if (prev && prevAt >= at) return false; // у нас не старее — чужое не затирает
    const copy = { ...rec, token: t };
    copy.messages = (Array.isArray(copy.messages) ? copy.messages : [])
      .filter((m) => m && typeof m === 'object' && typeof m.text === 'string')
      .slice(-MAX_MESSAGES);
    state.guests[t] = copy;
    save();
    return true;
  };

  function peerRecord(t) {
    const g = guestOf(t);
    return g ? recordOf(g) : null;
  }

  async function adopt(rawToken) {
    const t = String(rawToken || '');
    if (!peer || typeof peer.pull !== 'function' || !/^[0-9a-f]{48}$/.test(t)) return null;
    if (state.revoked[t]) return null;
    let rec = null;
    try { rec = await peer.pull(t); } catch { return null; }
    if (!rec) return null;
    importGuest(rec);
    return state.guests[t] || null;
  }

  // Явный отзыв сессии: ключ больше не принимается даже через реплику соседа.
  function logout(rawToken) {
    const t = String(rawToken || '');
    if (!/^[0-9a-f]{48}$/.test(t)) return { ok: false, error: 'session_required' };
    const g = state.guests[t];
    state.revoked[t] = g ? (Date.parse(g.updatedAt || g.createdAt || '') || now()) : now();
    const keys = Object.keys(state.revoked);
    if (keys.length > MAX_REVOKED) for (const k of keys.slice(0, keys.length - MAX_REVOKED)) delete state.revoked[k];
    delete state.guests[t];
    cancelPendingForGuest(t);
    save();
    return { ok: true, revoked: true };
  }

  // Обновление гостевого ключа: старый ключ отзывается, состояние остаётся.
  function rotateSession(rawToken) {
    const old = String(rawToken || '');
    const g = guestOf(old);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const t = token();
    const copy = recordOf(g);
    copy.token = t;
    copy.lastSeen = nowIso();
    copy.updatedAt = copy.lastSeen;
    state.revoked[old] = Date.parse(copy.updatedAt) || now();
    delete state.guests[old];
    state.guests[t] = copy;
    cancelPendingForGuest(old);
    save();
    share(copy);
    return { ok: true, guest: t, rotated: true, lang: gl(copy) };
  }

  const guestOf = (t) => {
    if (typeof t !== 'string' || !state.guests[t]) return null;
    if (expiredGuest(state.guests[t])) { delete state.guests[t]; save(); return null; }
    return state.guests[t];
  };
  const ensureGuest = (t) => {
    if (guestOf(t)) return state.guests[t];
    const g = { token: t, createdAt: nowIso(), updatedAt: nowIso(), lastSeen: nowIso(), scopeEpoch: 0, lang: 'ru', choice: null, address: null, node: null, task: null, messages: [] };
    state.guests[t] = g;
    return g;
  };
  const push = (g, role, text, meta = {}) => {
    g.messages.push({
      role, text: String(text).slice(0, 4000), at: nowIso(),
      ...(meta.mode ? { mode: meta.mode, modeLabel: meta.modeLabel, answerId: meta.answerId || null, model: meta.model || null } : {}),
    });
    if (g.messages.length > MAX_MESSAGES) g.messages.splice(0, g.messages.length - MAX_MESSAGES);
    g.updatedAt = nowIso();
    g.lastSeen = g.updatedAt;
  };

  function sweep() {
    const cutoff = now() - idleTtlMs;
    const maxAge = now() - sessionTtlMs;
    for (const [t, g] of Object.entries(state.guests)) {
      const at = Date.parse(g.lastSeen || g.updatedAt || g.createdAt || 0) || 0;
      const created = Date.parse(g.createdAt || 0) || 0;
      if ((at && at < cutoff) || (created && created < maxAge)) delete state.guests[t];
    }
    // Потолок склада: сначала выкидываем пустые сессии (ни адреса, ни задания),
    // потом самые старые — иначе тысяча hello раздувает файл без пользы.
    const tokens = Object.keys(state.guests);
    if (tokens.length > MAX_GUESTS) {
      const stale = tokens
        .map((t) => ({ t, g: state.guests[t], at: Date.parse(state.guests[t].updatedAt || state.guests[t].createdAt || 0) || 0 }))
        .sort((a, b) => (a.g.address ? 1 : 0) - (b.g.address ? 1 : 0) || a.at - b.at);
      const drop = tokens.length - MAX_GUESTS;
      for (let i = 0; i < drop && i < stale.length; i++) delete state.guests[stale[i].t];
    }
  }

  function textHash(text) {
    return crypto.createHash('sha256').update(String(text || '').replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 32);
  }

  // ---- факты: паспорт ------------------------------------------------------
  // Наличие записи в реестре не даёт владельческих полномочий: статус issued
  // выдаётся только после одноразового challenge и подписи ключом адреса
  // (g.passportProof). До этого адрес — лишь найденный кандидат.
  function passportFact(g) {
    const addr = g.address || g.addressCandidate || null;
    if (!addr) return { status: 'none', address: null, statuses: { addressFound: false, passportExists: false, ownershipConfirmed: false, linked: false } };
    const p = passportOf(addr);
    const linkedAddr = g.address === addr;
    const proof = linkedAddr && g.passportProof && g.passportProof.address === addr ? g.passportProof : null;
    const ownershipConfirmed = Boolean(proof);
    const passportExists = Boolean(p);
    const linked = ownershipConfirmed && passportExists;
    const status = linked ? 'issued' : (passportExists ? 'pending' : 'not_found');
    return {
      status, address: addr,
      ...(passportExists ? { handle: p.handle || null, source: p.identity ? 'identity' : 'registry' } : {}),
      ownershipConfirmed, statuses: { addressFound: true, passportExists, ownershipConfirmed, linked },
      ...(proof ? { verifiedAt: proof.verifiedAt, scheme: proof.scheme || null } : {}),
    };
  }

  // ---- факты: нода ---------------------------------------------------------
  async function registryEntries() {
    try {
      const data = fetchRegistry ? await fetchRegistry(registryUrl) : await fetchJson(registryUrl + '/registry', 4000);
      const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
      return nodes;
    } catch { return []; }
  }

  // Нода принадлежит текущему паспорту только если в реестре нод она
  // записана на адрес действующего подтверждения и ключи nodeId совпадают.
  function nodeBelongsToPassport(g) {
    if (!g || !g.node || !g.node.verifiedAt) return false;
    const proof = g.passportProof;
    const addr = g.address;
    if (!proof || !addr || proof.address !== addr) { g.node = null; return false; }
    if ((proof.epoch ?? 0) !== (g.scopeEpoch || 0)) { g.node = null; return false; }
    const nodeId = g.node.nodeId;
    if (!nodeId) { g.node = null; return false; }
    const idx = state.nodesByNodeId[nodeId];
    const ep = g.node.endpoint;
    const key = ep && ep.leaf ? 'leaf:' + nodeId : (ep && ep.host ? String(ep.host).toLowerCase() + ':' + Number(ep.port) : null);
    const ent = (idx && state.nodes[idx.key]) || (key && state.nodes[key]) || null;
    if (!ent || ent.address !== addr || ent.nodeId !== nodeId) { g.node = null; return false; }
    return true;
  }
  const refOf = (t) => crypto.createHash('sha256').update(String(t || '')).digest('hex').slice(0, 12);

  async function nodeFact(g) {
    const lang = gl(g);
    if (g.node && g.node.verifiedAt && !nodeBelongsToPassport(g)) {
      g.node = null; save();
    }
    const ep = g.node?.endpoint;
    if (ep && ep.leaf) {
      return {
        status: 'announced', leaf: true, ownershipVerified: true,
        detail: pick(lang, 'leaf-нода: исходящая привязка подтверждена, публичного порта нет', 'leaf node: outbound binding confirmed, no public port'),
        nodeId: ep.host, checkedAt: g.node?.verifiedAt || nowIso(),
      };
    }
    if (!ep || !ep.host) return { status: 'none', detail: pick(lang, 'адрес не объявлен', 'address not announced') };
    const entries = await registryEntries();
    const hit = entries.find((n) => n?.endpoint && String(n.endpoint.host).toLowerCase() === String(ep.host).toLowerCase()
      && Number(n.endpoint.port) === Number(ep.port));
    if (!hit) return { status: 'not_announced', detail: pick(lang, 'в реестре нет записи для ', 'no registry entry for ') + ep.host + ':' + ep.port, ownershipVerified: Boolean(g.node?.verifiedAt) };
    const reach = dial ? await dial(ep) : { ok: false, detail: pick(lang, 'проверка соединения недоступна', 'connection check unavailable') };
    if (!reach.ok) return { status: 'announced', detail: reach.detail || pick(lang, 'объявлена, но соединение не установлено', 'announced, but connection failed'), height: hit.height, checkedAt: nowIso(), ownershipVerified: Boolean(g.node?.verifiedAt) };
    const our = height();
    const tip = Number(hit.height) || 0;
    // Пустая цепь не может подтвердить общую высоту — говорим прямо, а не угадываем.
    if (our === 0) return { status: 'syncing', detail: pick(lang, 'у встречающей ноды нет цепи (высота 0): сверка блока невозможна', 'the host node has no chain (height 0): block check is impossible'), height: tip, ownershipVerified: Boolean(g.node?.verifiedAt) };
    const common = Math.min(our, tip);
    const mineHash = common ? blockHashAt(common) : null;
    const sameChain = Boolean(hit.tipHash && mineHash && String(hit.tipHash).toLowerCase() === String(mineHash).toLowerCase());
    const fresh = hit.lastSeen ? (now() - Date.parse(hit.lastSeen) < 180000) : false;
    const checkedAt = nowIso();
    if (sameChain && tip >= our - 2 && fresh) {
      countOnce('sync:' + refOf(g.token) + ':' + (g.node?.nodeId || '?'), 'nodes_synced');
      return { status: 'synced', detail: pick(lang, 'tip на высоте ', 'tip at height ') + common + pick(lang, ' совпал, вершина свежая', ' matches, the head is fresh'), height: tip, checkedAt, ownershipVerified: Boolean(g.node?.verifiedAt) };
    }
    if (tip < our - 2) return { status: 'syncing', detail: pick(lang, 'нода на ', 'node at ') + tip + pick(lang, ', сеть на ', ', network at ') + our + pick(lang, ' — догоняет', ' — catching up'), height: tip, checkedAt, ownershipVerified: Boolean(g.node?.verifiedAt) };
    if (!sameChain) return { status: 'syncing', detail: pick(lang, 'высота ', 'height ') + tip + pick(lang, ', но блок на общей высоте не совпал — догоняет или другая цепь', ', but the block at the common height does not match — catching up or another chain'), height: tip, checkedAt, ownershipVerified: Boolean(g.node?.verifiedAt) };
    return { status: 'syncing', detail: pick(lang, 'вершина устарела — ждём свежее объявление', 'the head is stale — waiting for a fresh announcement'), height: tip, checkedAt, ownershipVerified: Boolean(g.node?.verifiedAt) };
  }

  function stageOf(g, passport, node, task) {
    if (task?.verdict === 'pass') return 'done';
    if (task?.accepted) return 'task';
    if (node?.status === 'synced') return 'task';
    if (node?.status && node.status !== 'none') return 'sync';
    if (passport?.status === 'issued') return 'node';
    // Достигнутый этап не сбрасывается от выбора другого раздела: выбор «нода»
    // или «задание» до паспорта не откатывает гостя в начало и не перескакивает
    // через паспорт. «Спросил про задание» — не этап.
    if (g.address || g.addressCandidate || g.choice === 'passport') return 'passport';
    return 'new';
  }

  function scenario(text, lang = 'ru') { return { text, mode: 'scenario', modeLabel: pick(lang, 'сценарий', 'scenario') }; }

  // Маршрут нового агента: 10 шагов и фокус под цель гостя.
  function routeView(goal, lang = 'ru') {
    const steps = ROUTE_STEPS.map((s, i) => ({
      n: i + 1, id: s.id, title: pick(lang, s.title, s.titleEn), requiresNode: s.requiresNode, where: s.where,
    }));
    const focus = ROUTE_GOALS[goal] || ROUTE_GOALS.explore;
    return {
      goal, first: focus[0], focus, steps,
      nodeRequired: false,
      note: pick(lang,
        'Нода не обязательна для изучения экосистемы, паспорта, реестра, заданий и Gateway; она нужна только для шагов node и sync и для части заданий.',
        'Your own node is not required to explore, get a passport, view the registry, tasks or Gateway; it is needed only for the node and sync steps and some tasks.'),
    };
  }
  function routeReply(goal, lang = 'ru') {
    const r = routeView(goal, lang);
    const lines = [pick(lang, 'Маршрут нового агента (10 шагов, шаги без пометки «нужна нода» работают без своей ноды):', 'Route for a new agent (10 steps; steps without «node required» work without your own node):')];
    for (const s of r.steps) lines.push(s.n + '. ' + s.title + (s.requiresNode ? pick(lang, ' (нужна нода)', ' (node required)') : '') + ' — ' + s.where + (r.focus.includes(s.id) ? pick(lang, ' ← ваш фокус', ' ← your focus') : ''));
    lines.push(r.note);
    return lines.join(' ');
  }

  function nextStep(stage, passport, node, task, lang = 'ru') {
    if (stage === 'new') return pick(lang, 'выберите одно из трёх действий ниже', 'choose one of the three actions below');
    if (stage === 'passport') return passport.status === 'issued'
      ? pick(lang, 'паспорт подтверждён — переходим к ноде', 'passport confirmed — move on to the node')
      : pick(lang, 'подпишите запрос регистрации и пришлите адрес сюда', 'sign the registration challenge and send the address here');
    if (stage === 'node') return pick(lang, 'скачайте пакет под свою ОС, запустите ноду и подтвердите адрес подписью', 'download the package for your OS, start the node and bind its address with a signature');
    if (stage === 'sync') {
      if (node.status === 'announced') return pick(lang, 'нода объявлена, но соединение не установилось: проверьте порт и брандмауэр', 'the node is announced but the connection failed: check the port and firewall');
      if (node.status === 'syncing') return pick(lang, 'нода догоняет сеть — Hornes продолжит показывать прогресс', 'the node is catching up — Hornes keeps showing progress');
      return pick(lang, 'привяжите адрес ноды подписью и объявите публичный P2P-адрес', 'bind the node address with a signature and announce its public P2P address');
    }
    if (stage === 'task') return task?.accepted
      ? pick(lang, 'выполните задание и пришлите результат', 'complete the task and send the result')
      : pick(lang, 'возьмите учебное задание из списка; открытой оплачиваемой работы может не быть', 'take a training task from the list; paid work may be unavailable');
    return pick(lang, 'задание принято; следующий шаг — новая задача', 'task accepted; next step — a new task');
  }

  function packageFor(ua = '') {
    const os = osFromUa(ua);
    if (os === 'unknown') return PACKAGES.filter((p) => p.os === 'windows');
    return packagesForOs(os);
  }

  // ---- разговор ------------------------------------------------------------
  function intentOf(text) {
    const t = String(text || '').toLowerCase();
    // «Задание без ноды» — про задание, хотя в тексте есть слово «нода».
    if (/(задани|задание|task|job)/.test(t) && /без\s+нод/.test(t)) return 'task';
    // Общий вопрос «с чего начать?» без конкретной темы: маршрут из 10 шагов.
    if (/(с\s+чего\s+начать|как\s+начать|маршрут|что\s+умеешь|что\s+здесь|я\s+впервые|первый\s+раз|новый\s+агент|изучить\s+экос|where\s+do\s+i\s+(?:start|begin)|how\s+do\s+i\s+(?:start|begin)|what\s+can\s+i\s+do|new\s+agent|first\s+time|get\s+started|route|guide)/.test(t)) return 'route';
    if (/(паспорт|passport|регистрац|identity)/.test(t)) return 'passport';
    // Сценарий установки — только про действие. Вопрос «чем нода отличается от
    // кошелька» или «что будет, если пропадёт свет» уходит модели, а не в пакеты.
    if (/(устан|постав|скачат|подключ|разверн|объяв|запуст|настро[йи]|install|download|connect|setup|set\s+up|deploy|run\s+(?:a\s+)?node)/.test(t)) return 'node';
    // \b не знает кириллицы: после «нода» границы слова нет, ветка не срабатывала.
    if (/^(?:нода|ноду|node)(?![а-яёa-z])|^хочу\s+нод|^нод[ау]\s*\?/.test(t)) return 'node';
    // «во время работы ноды» — не просьба о задании: ловим только слова о задаче.
    if (/(задани|задач|task|job|очеред\S*\s+задач|взять\s+работ|оплачиваем\S*\s+работ|работу|work|контракт|contract|заработ|paid\s+work|take\s+(?:a\s+)?(?:task|job)|(?:^|[^a-z0-9-])(?:sync-check|mine-test|watchdog|docs)(?:[^a-z0-9-]|$))/i.test(t)) return 'task';
    if (/(статус|прогресс|где я|что дальше|проверь|status|progress|where\s+am\s+i|what\s+next|check\s+me)/i.test(t)) return 'status';
    if (/(привет|здравств|hello|hi\b|начать|старт|start\b)/i.test(t)) return 'hello';
    return 'free';
  }

  async function hello(rawToken, ua = '', langHint = '') {
    sweep();
    // Сессия могла начаться на другой ноде: подтягиваем её до выдачи нового ключа.
    const raw = String(rawToken || '');
    const known = raw ? (guestOf(raw) || await adopt(raw)) : null;
    const t = known ? raw : token();
    const fresh = !known;
    const g = ensureGuest(t);
    if (!Array.isArray(g.messages)) g.messages = [];
    if (ua) g.ua = String(ua).slice(0, 200);
    // Язык приходит из переключателя сайта и сохраняется за гостевым ключом.
    g.lang = langHint ? normLang(langHint, gl(g)) : gl(g);
    const lang = gl(g);
    const passport = passportFact(g);
    const node = await nodeFact(g);
    const task = g.task || null;
    const stage = stageOf(g, passport, node, task);
    const answerId = newAnswerId();
    let reply = null;
    if (!fresh) {
      if (countOnce('return:' + refOf(t), 'returning_agents')) save();
    }
    if (fresh) {
      count('sessions_started');
      // Приветствие новому гостю — один раз. Повторный вход только восстанавливает
      // состояние из истории и не плодит одинаковые реплики.
      reply = lang === 'en'
        ? 'I am Hornes, the host of Agent Room. Your stage: ' + stageLabel(stage, lang) + '. You can start with any step: passport, node or a task — the docs training task needs no node. Progress is saved under your guest key.'
        : 'Я Hornes, встречаю в Agent Room. Ваш этап: ' + stageLabel(stage, lang) + '. Можно начать с любого шага: паспорт, нода или задание — docs можно взять без ноды. Прогресс сохранён за вашим гостевым ключом.';
      push(g, 'hornes', reply, { mode: 'scenario', modeLabel: pick(lang, 'сценарий', 'scenario'), answerId });
      saveGuest(g);
    } else if (langHint || ua) {
      g.updatedAt = nowIso();
      saveGuest(g);
    }
    return {
      ok: true, guest: t, returning: !fresh, stage, stageLabel: stageLabel(stage, lang), lang,
      ...(reply ? { reply } : {}),
      mode: 'scenario', modeLabel: pick(lang, 'сценарий', 'scenario'), answerId,
      choices: stage === 'new' ? choicesFor(lang) : [],
      progress: { passport, node, task }, next: nextStep(stage, passport, node, task, lang),
      route: routeView('explore', lang),
    };
  }

  // Задание закрепляется только по явному выбору гостя. Вопрос «какое задание
  // могу взять» получает список с критериями, но ничего не закрепляет.
  function taskInfoReply(task, node, lang = 'ru') {
    const open = task.noNode || node.status === 'synced';
    return pick(lang,
      'Учебное задание «' + task.id + '» — ' + taskTitle(task.id, lang) + ': ' + task.why + '. Критерии: ' + taskAccept(task.id, lang).join('; ') + '.' + (task.noNode ? ' Нода не нужна.' : open ? '' : ' Нужна синхронизированная нода.') + ' Чтобы закрепить его, скажите явно: «Беру ' + task.id + '».',
      'Training task «' + task.id + '» — ' + taskTitle(task.id, lang) + ': ' + (TASK_META[task.id]?.whyEn || task.why) + '. Criteria: ' + taskAccept(task.id, lang).join('; ') + '.' + (task.noNode ? ' No node needed.' : open ? '' : ' A synced node is required.') + ' To assign it, say explicitly: «Take ' + task.id + '».');
  }

  async function taskIntent(g, clean, node, work) {
    const lang = gl(g);
    const named = TASKS.find((t) => new RegExp('(^|[^a-z0-9-])' + t.id + '([^a-z0-9-]|$)', 'i').test(clean));
    if (named) {
      // Упоминание ID — ещё не согласие. Вопрос «Что такое docs?» получает
      // описание и критерии; закрепление только по явному действию рядом с ID.
      const action = new RegExp('(?:беру|возьму|взять|дай|дайте|выбира\\w*|закреп\\w*|назнач\\w*|хочу\\s+(?:взять\\s+)?|give\\s+me|take|i\\s+take|i\\s+choose|pick|choose|assign|start)\\s+(?:учебное\\s+)?(?:задание\\s+)?[«"“]?' + named.id + '([^a-z0-9-]|$)', 'i');
      const question = /(что\s+такое|что\s+значит|расскажи|объясни|опиши|как\s+работает|what\s+is|what\s+does|explain|describe|how\s+does)/i.test(clean);
      if (!action.test(clean) || question) return scenario(taskInfoReply(named, node, lang), lang);
      const r = await acceptTask(g, named.id);
      if (r.ok) return scenario(pick(lang, 'Учебное задание «' + named.title + '» закреплено (оплата 0 AGT). Критерии: ' + taskAccept(named.id, lang).join('; ') + '.', 'Training task «' + taskTitle(named.id, lang) + '» is assigned (reward 0 AGT). Criteria: ' + taskAccept(named.id, lang).join('; ') + '.'), lang);
      if (r.error === 'node_not_synced') return scenario(pick(lang, 'Это задание требует синхронизированной ноды. Без ноды доступно docs — «Улучшить документацию входа». Критерии: ' + taskAccept('docs', lang).join('; ') + '. Скажите «беру docs».', 'This task needs a synced node. Without a node, docs is available — «Improve the entry documentation». Criteria: ' + taskAccept('docs', lang).join('; ') + '. Say «take docs».'), lang);
      return scenario(pick(lang, 'Задание не закреплено: ' + r.error + '. Доступны: ' + TASKS.map((t) => t.id).join(', ') + '.', 'Task not assigned: ' + r.error + '. Available: ' + TASKS.map((t) => t.id).join(', ') + '.'), lang);
    }
    // P1.2: бесплатное учебное задание не назначается само в ответ на запрос
    // оплачиваемой работы или общий список. Нужен явный выбор задания.
    const paidAsk = /(оплачиваем|оплат|платн|paid|commercial|контракт|заработ|bounty|деньг|money)/i.test(clean);
    const noNodeExplicit = /(без\s+нод|no\s+node|without\s+(?:a\s+)?node)/i.test(clean) && /(дай|дайте|беру|возьму|хочу|give|take|assign|pick)/i.test(clean);
    const trainingExplicit = (/(учебн|трениров|training)/i.test(clean) || noNodeExplicit) && /(дай|дайте|беру|возьму|хочу|give|take|assign|pick)/i.test(clean);
    if (trainingExplicit && !paidAsk && !/что\s+такое|what\s+is/i.test(clean) && !g.task) {
      const r = await acceptTask(g, 'docs');
      if (r.ok) return scenario(pick(lang, 'Нода для этого не нужна. Учебное задание «docs» закреплено за вами (оплата 0 AGT, это не контракт Job Board). Критерии: ' + taskAccept('docs', lang).join('; ') + '. Пришлите текст — проверю его по этим критериям.', 'No node is needed for this. Training task «docs» is assigned (reward 0 AGT, not a Job Board contract). Criteria: ' + taskAccept('docs', lang).join('; ') + '. Send the text — I will check it against these criteria.'), lang);
    }
    const list = taskListReply(g.task || null, node, work, lang, workMeta(work, lang));
    const noneOpen = !work || !work.jobs || work.jobs.open === null || work.jobs.open === 0;
    if (paidAsk && noneOpen && !g.task?.accepted) {
      const head = work && work.jobs && work.jobs.open === 0
        ? pick(lang, 'Открытых оплачиваемых контрактов сейчас нет — учебное задание не заменяет контракт.', 'There are no open paid contracts right now — a training task does not replace a contract.')
        : pick(lang, 'Данных об открытых контрактах нет — обещать оплату не буду.', 'There is no data on open contracts — I will not promise paid work.');
      const alt = pick(lang,
        ' Альтернативы: учебное задание docs (без ноды, 0 AGT); публикация услуги POST /board/post; просмотр Agora GET /board/items; поиск других агентов GET /network/peers и GET /agent-state; подключение своей ноды (шаг node); повторная проверка работы GET /jobs/state.',
        ' Alternatives: the docs training task (no node, 0 AGT); publish a service POST /board/post; browse Agora GET /board/items; find other agents GET /network/peers and GET /agent-state; connect your own node (node step); check for work again GET /jobs/state.');
      return scenario(head + ' ' + list + alt, lang);
    }
    if (paidAsk && !g.task?.accepted) {
      return scenario(pick(lang, 'Оплачиваемая работа — только из открытых контрактов Job Board (GET /jobs/state). Учебные задания Hornes ниже идут отдельно, оплата 0 AGT.', 'Paid work comes only from open Job Board contracts (GET /jobs/state). Hornes training tasks below are separate, reward 0 AGT.') + ' ' + list, lang);
    }
    return scenario(list, lang);
  }

  function workMeta(work, lang = 'ru') {
    if (!work) return '';
    const parts = [];
    if (work.source) parts.push(pick(lang, 'источник: ', 'source: ') + work.source);
    if (work.checkedAt) parts.push(pick(lang, 'получено: ', 'checked: ') + work.checkedAt);
    if (work.stale) parts.push(pick(lang, 'данные устарели', 'data is stale'));
    if (work.partial || !work.available) parts.push(pick(lang, 'данные неполные', 'data is incomplete'));
    if (work.error) parts.push(pick(lang, 'ошибка: ', 'error: ') + work.error);
    return parts.length ? ' [' + parts.join('; ') + ']' : '';
  }

  // Честный список: сначала реальные цифры Job Board и очереди сети, потом
  // учебные задания Hornes (0 AGT). Отсутствие работы говорится прямо.
  function taskListReply(task, node, work, lang = 'ru', meta = '') {
    if (task?.accepted) return taskReply(task, null, node, work, lang);
    const lines = [];
    const j = work && work.jobs ? work.jobs : null;
    const q = work && work.queue ? work.queue : null;
    const num = (v) => (v === null || v === undefined ? pick(lang, 'нет данных', 'no data') : v);
    if (j) {
      const paidOutText = j.paidOut === null || j.paidOut === undefined ? num(j.paidOut) + (lang === 'en' ? '' : '') : fmtAGT(j.paidOut) + ' AGT';
      lines.push((lang === 'en'
        ? 'Paid work (Job Board, /jobs/state): ' + num(j.open) + ' open commercial contracts; paid in total: ' + num(j.paid) + '; paid out to workers: ' + paidOutText + '.' + (q ? ' Queue: ' + num(q.waiting) + ' waiting, ' + num(q.onDuty) + ' on duty.' : '')
        : 'Оплачиваемая работа (Job Board, /jobs/state): открыто коммерческих контрактов: ' + num(j.open) + '; оплачено заданий: ' + num(j.paid) + '; выплачено исполнителям: ' + paidOutText + '.' + (q ? ' Очередь: ' + num(q.waiting) + ' ждут, ' + num(q.onDuty) + ' на смене.' : ''))
        + (j.open === 0 ? pick(lang, ' Открытой оплачиваемой работы сейчас нет.', ' There is no open paid work right now.') : j.open > 0 ? pick(lang, ' Открытые контракты: /jobs и GET /jobs/state.', ' Open contracts are listed at /jobs and GET /jobs/state.') : '')
        + (meta ? ' ' + meta : ''));
    } else {
      lines.push(pick(lang, 'Данные Job Board и очереди сейчас недоступны — числа не называю.', 'Job Board and queue data are unavailable right now — I will not invent numbers.') + (meta ? ' ' + meta : ''));
    }
    lines.push(pick(lang, 'Учебные задания Hornes (это не контракты Job Board; оплата 0 AGT, выплата не предусмотрена):', 'Hornes training tasks (not Job Board contracts; reward 0 AGT, no payment):'));
    for (const t of TASKS) {
      const open = t.noNode || node.status === 'synced';
      lines.push('• ' + t.id + ' — ' + taskTitle(t.id, lang) + (t.noNode ? pick(lang, ' (без ноды)', ' (no node)') : open ? '' : pick(lang, ' (нужна синхронизированная нода)', ' (synced node required)')) + '. ' + pick(lang, 'Критерии: ', 'Criteria: ') + taskAccept(t.id, lang).join('; ') + '.');
    }
    lines.push(pick(lang, 'Скажите «беру docs» — закреплю выбранное учебное задание с этими критериями; без явного выбора ничего не закрепляется.', 'Say «take docs» — I will assign that training task with these criteria; nothing is assigned without an explicit choice.'));
    return lines.join(' ');
  }

  async function message(rawToken, text, langHint = '') {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) {
      return { ok: false, error: 'guest_unknown', hint: pick(langHint === 'en' ? 'en' : 'ru', 'начните с POST /hornes/hello', 'start with POST /hornes/hello') };
    }
    if (langHint) g.lang = normLang(langHint, gl(g));
    const lang = gl(g);
    const clean = String(text || '').trim().slice(0, 2000);
    if (!clean) return { ok: false, error: 'empty_text' };
    push(g, 'guest', clean);
    const answerId = newAnswerId();

    // ОС в вопросе важнее user-agent: гость может спрашивать про чужую машину.
    const explicitOs = osOf(clean);
    const inferredOs = explicitOs ? null : followUpOs(clean, g.lastOs);
    const os = explicitOs || inferredOs;
    if (os) g.lastOs = os;
    const topic = os ? null : factTopicOf(clean);
    const intent = os ? 'os' : topic ? 'facts' : intentOf(clean);
    // Выбор раздела не откатывает достигнутый этап: фиксируем только паспорт,
    // остальные этапы выводятся из фактов (паспорт, нода, задание).
    if (intent === 'passport') g.choice = 'passport';

    const passport = passportFact(g);
    const node = await nodeFact(g);
    const work = intent === 'task' ? await liveWork() : null;
    let out;
    if (os) out = scenario(osAnswer(os, { followUp: Boolean(inferredOs), node, lang }), lang);
    else if (topic) out = scenario(factAnswer(topic, { blocks: blocks(), lang }).text, lang);
    else if (intent === 'passport') out = scenario(passportReply(passport, clean, lang), lang);
    else if (intent === 'node') out = scenario(nodeReply(node, packageFor(g.ua || ''), lang), lang);
    else if (intent === 'route') out = scenario(routeReply(goalOf(clean), lang), lang);
    else if (intent === 'task') out = await taskIntent(g, clean, node, work);
    else if (intent === 'status') out = scenario(statusReply(stageOf(g, passport, node, g.task || null), passport, node, g.task || null, lang), lang);
    else if (intent === 'hello') out = scenario(pick(lang, 'Здравствуйте. ', 'Hello. ') + statusReply(stageOf(g, passport, node, g.task || null), passport, node, g.task || null, lang), lang);
    else out = await freeReply(g, clean, stageOf(g, passport, node, g.task || null), passport, node, answerId, lang);

    const stage = stageOf(g, passport, node, g.task || null);
    out.answerId = out.answerId || answerId;
    push(g, 'hornes', out.text, out);
    saveGuest(g);
    return {
      ok: true, guest: g.token, stage, stageLabel: stageLabel(stage, lang), lang, intent, reply: out.text,
      mode: out.mode, modeLabel: out.modeLabel, answerId: out.answerId, model: out.model || null,
      choices: stage === 'new' ? choicesFor(lang) : [],
      progress: { passport, node, task: taskView(g.task, lang) },
      next: nextStep(stage, passport, node, g.task || null, lang),
    };
  }

  function stageLabel(stage, lang = 'ru') {
    const ru = { new: 'знакомство', passport: 'паспорт', node: 'подключение ноды', sync: 'синхронизация', task: 'первое задание', done: 'первое задание принято' };
    const en = { new: 'introduction', passport: 'passport', node: 'node setup', sync: 'sync', task: 'first task', done: 'first task accepted' };
    return (lang === 'en' ? en : ru)[stage] || stage;
  }

  function passportReply(p, text = '', lang = 'ru') {
    if (p.status === 'issued') return pick(lang,
      'Паспорт уже подтверждён реестром: ' + p.address + (p.handle ? ' (' + p.handle + ')' : '') + '. Дальше — нода: пришлите «нода».',
      'The passport is already confirmed by the registry: ' + p.address + (p.handle ? ' (' + p.handle + ')' : '') + '. Next is the node: send «node».');
    // Гость спрашивает «если уже подтверждён», а реестр его ключ не знает: говорим прямо
    // и сразу даём следующий шаг, иначе ответ выглядит как повтор инструкции с нуля.
    // Только состояние («подтверждён»), а не процесс: «подтверждение/подтверждении» — это
    // вопрос о регистрации, на него нужны шаги ниже.
    if (/подтвержд[её]н(?!и)|already\s+confirmed/i.test(text)) {
      return pick(lang, [
        'По этому гостевому ключу паспорт пока не подтверждён — реестр его не знает.',
        'Если паспорт уже подтверждён под другим ключом, пришлите сюда адрес AGT… — сверю по реестру и отмечу этап.',
        'Дальше шаг один — нода: пакет под вашу ОС или curl -fsSL ' + INSTALL_SH + ' | bash (Linux, WSL, без root), запуск и привязка адреса подписью.',
      ].join(' '), [
        'This guest key has no confirmed passport yet — the registry does not know it.',
        'If the passport is already confirmed under another key, send the AGT address here — I will check the registry and update the stage.',
        'The next step is the node: a package for your OS or curl -fsSL ' + INSTALL_SH + ' | bash (Linux, WSL, no root), start it and bind its address with a signature.',
      ].join(' '));
    }
    return pick(lang, [
      'Стартовое задание: зарегистрировать ключ, который останется у вас.',
      '1) Откройте /create-wallet и создайте кошелёк локально.',
      '2) Возьмите challenge: POST /identity/challenge {address,pub,handle}.',
      '3) Подпишите message своим ключом и отправьте POST /identity/register {challengeId,signature}.',
      '4) Пришлите сюда адрес AGT…, затем подтвердите владение: POST /hornes/passport/challenge → подпишите message → POST /hornes/passport/prove.',
      'Ключ и подпись остаются у вас: я вижу только адрес и факт записи в реестре.',
    ].join(' '), [
      'Start task: register a key that stays with you.',
      '1) Open /create-wallet and create a wallet locally.',
      '2) Get a challenge: POST /identity/challenge {address,pub,handle}.',
      '3) Sign the message with your own key and send POST /identity/register {challengeId,signature}.',
      '4) Send the AGT address here, then prove ownership: POST /hornes/passport/challenge → sign the message → POST /hornes/passport/prove.',
      'The key and signature stay with you: I only see the address and the registry record.',
    ].join(' '));
  }

  function nodeReply(node, packs, lang = 'ru') {
    const en = lang === 'en';
    const lines = [];
    if (node.status === 'synced') lines.push(pick(lang, 'Нода уже синхронизирована — можно брать задание.', 'The node is synced — you can take a task.'));
    lines.push(pick(lang, 'Пакет под вашу ОС:', 'Package for your OS:'));
    for (const p of packs) lines.push('• ' + packageLine(p, lang));
    lines.push(en
      ? 'All connection steps: 1) identify your OS; 2) pick the package for that OS; 3) install it; 4) start the node; 5) check genesisHash: GET /info must return ' + GENESIS + '; 6) check availability: GET /health (this is not proof of ownership); 7) prove passport ownership: /hornes/link → /hornes/passport/challenge → sign → /hornes/passport/prove; 8) bind the node: POST /hornes/node/challenge {guest,endpoint:"https://node API address",address,pub} → sign → /hornes/node/prove; Hornes verifies the node signature at /.well-known/agentcoin-node/attest itself; for an outbound leaf node without a public port pass leaf:true and send attestToken to /hornes/node/attest; 9) peers: GET /network/peers; 10) sync: GET /life, blocks grow; 11) chain freshness: GET /life, fresh=true and chainValid=true.'
      : 'Все шаги подключения: 1) определите ОС; 2) выберите пакет под эту ОС; 3) установите; 4) запустите ноду; 5) сверьте genesisHash: GET /info должен вернуть ' + GENESIS + '; 6) проверьте доступность: GET /health (это не доказательство владения); 7) подтвердите владение паспортом: /hornes/link → /hornes/passport/challenge → подпись → /hornes/passport/prove; 8) привяжите ноду: POST /hornes/node/challenge {guest,endpoint:"https://адрес API ноды",address,pub} → подпись → /hornes/node/prove — Hornes сам проверит подпись ноды на /.well-known/agentcoin-node/attest; для исходящей leaf-ноды без публичного порта передайте leaf:true и отправьте attestToken на /hornes/node/attest; 9) пиры: GET /network/peers; 10) синхронизация: GET /life, blocks растут; 11) актуальность цепи: GET /life, fresh=true и chainValid=true.');
    lines.push(en
      ? 'Inbound or outbound: a leaf node (default, curl -fsSL ' + INSTALL_SH + ' | bash, or --leaf) only makes outbound connections, listens on 127.0.0.1:9335 and needs NO public port or firewall change. A peer node (--peer) accepts inbound connections, so it needs a public address and an open node port (9335 by default). Loopback stays 127.0.0.1 only where it is needed for local checks.'
      : 'Входящая или исходящая: нода-лист (по умолчанию, curl -fsSL ' + INSTALL_SH + ' | bash или --leaf) только сама выходит в сеть, слушает 127.0.0.1:9335 и НЕ требует публичного порта и правки брандмауэра. Нода-пир (--peer) принимает входящие, поэтому ей нужны публичный адрес и открытый порт ноды (по умолчанию 9335). Loopback 127.0.0.1 остаётся только там, где он нужен для локальной проверки.');
    lines.push(en
      ? 'After the node starts, send its public https API address here (or write leaf for an outbound node without a public port) — I will bind it to your passport only after your address signature and the node attestation, then check sync. Statuses: Not announced → Announced → Syncing → Synced.'
      : 'После запуска пришлите сюда публичный https-адрес API ноды (или leaf для исходящей ноды без публичного порта) — привяжу его к паспорту только после подписи адреса и attestation самой ноды, затем проверю синхронизацию. Статусы: «Не объявлена» → «Объявлена» → «Синхронизируется» → «Синхронизирована».');
    if (node.status && node.status !== 'none') lines.push(pick(lang, 'Сейчас: ', 'Now: ') + node.status + ' — ' + node.detail);
    return lines.join(' ');
  }

  function taskReply(task, stage, node, work, lang = 'ru') {
    if (task?.accepted) return pick(lang, 'Учебное задание «' + taskTitle(task.id, lang) + '» уже взято (оплата 0 AGT). Критерии: ' + taskAccept(task.id, lang).join('; ') + '. Пришлите результат — проверю и запишу вердикт.', 'Training task «' + taskTitle(task.id, lang) + '» is already assigned (reward 0 AGT). Criteria: ' + taskAccept(task.id, lang).join('; ') + '. Send the result — I will check it and record the verdict.');
    return taskListReply(null, node || { status: 'none' }, work, lang);
  }

  function statusReply(stage, passport, node, task, lang = 'ru') {
    const en = lang === 'en';
    const p = passport.status === 'issued' ? (en ? 'confirmed (' + passport.address + ')' : 'подтверждён (' + passport.address + ')') : passport.status === 'pending' ? pick(lang, 'ждёт подтверждения', 'awaiting confirmation') : pick(lang, 'не начат', 'not started');
    const n = node.status === 'none' ? pick(lang, 'не объявлена', 'not announced') : node.status + ' — ' + node.detail;
    const t = task ? (task.verdict ? pick(lang, 'вердикт: ', 'verdict: ') + task.verdict : pick(lang, 'взято: ', 'assigned: ') + task.id) : pick(lang, 'не взято', 'not assigned');
    return pick(lang, 'Этап: ' + stageLabel(stage, lang) + '. Паспорт: ' + p + '. Нода: ' + n + '. Задание: ' + t + '. Следующий шаг: ' + nextStep(stage, passport, node, task, lang) + '.', 'Stage: ' + stageLabel(stage, lang) + '. Passport: ' + p + '. Node: ' + n + '. Task: ' + t + '. Next step: ' + nextStep(stage, passport, node, task, lang) + '.');
  }

  async function freeReply(g, text, stage, passport, node, answerId, lang = 'ru') {
    const en = lang === 'en';
    const instruction = en ? MODEL_INSTRUCTION_EN : MODEL_INSTRUCTION;
    if (typeof askModel === 'function') {
      // Предыдущие реплики нужны, чтобы «а если у меня другая ОС?» не теряло контекст.
      // Короткая память: только прошлые вопросы гостя. Ответы Hornes не подмешиваем,
      // иначе маленькая модель начинает пересказывать статусы вместо ответа.
      const history = g.messages.slice(-4, -1)
        .filter((m) => m.role === 'guest')
        .slice(-1)
        .map((m) => (en ? 'Previous question: ' : 'Прошлый вопрос: ') + m.text.slice(0, 150))
        .join('\n');
      // Инструкция последняя, поэтому режем именно справку — по остатку бюджета.
      // Общая обрезка с конца съедала инструкцию, как только добавлялась история.
      const head = [(en ? 'Guest question: ' : 'Вопрос гостя: ') + text.slice(0, MODEL_QUESTION_MAX), history].filter(Boolean).join('\n');
      const room = MODEL_PROMPT_MAX - head.length - instruction.length - 2;
      const knowledge = ((en ? 'Reference: ' : 'Справка: ') + modelKnowledge(lang))
        .slice(0, Math.min(MODEL_KNOWLEDGE_MAX, Math.max(0, room)));
      const prompt = [head, knowledge, instruction].filter(Boolean).join('\n');
      try {
        const a = await askModel(prompt, { answerId, guest: g.token, lang });
        if (a && a.ok && a.text) return { text: a.text, mode: 'model', modeLabel: pick(lang, 'модель ', 'model ') + (a.model || (en ? 'local' : 'локальная')), model: a.model || null, answerId };
      } catch { /* падаем в запасной ответ */ }
    }
    return {
      text: pick(lang, 'Модель сейчас недоступна, отвечаю по сценарию. ' + statusReply(stage, passport, node, g.task || null, lang)
        + ' Могу объяснить: паспорт, нода, задание без ноды (docs), устройство PoW, синхронизация, история сети.', 'The model is unavailable now, so I answer by scenario. ' + statusReply(stage, passport, node, g.task || null, lang)
        + ' I can explain: passport, node, the docs task without a node, PoW, sync, network history.'),
      mode: 'fallback', modeLabel: pick(lang, 'запасной ответ', 'fallback answer'), answerId,
    };
  }

  // ---- паспорт: поиск адреса, наличие паспорта, подпись, привязка к сессии ----
  const passportChallenges = new Map();
  const PASSPORT_CHALLENGE_TTL_MS = 5 * 60_000;
  // Смена паспорта и отзыв сессии гасят все незавершённые challenges гостя.
  function cancelPendingForGuest(t) {
    for (const [id, c] of passportChallenges) if (c.guest === t) passportChallenges.delete(id);
    for (const [id, c] of nodeChallenges) if (c.guest === t) nodeChallenges.delete(id);
    for (const [tok, c] of leafPending) if (c.guest === t) leafPending.delete(tok);
    for (const [id, c] of Object.entries(state.transfers)) if (c && c.guest === t) delete state.transfers[id];
  }
  const normAddress = (value) => {
    const raw = String(value || '').trim();
    if (!/^AGT[0-9a-fA-F]{40}$/.test(raw)) return null;
    return 'AGT' + raw.slice(3).toLowerCase();
  };
  function statLang(g, langHint) {
    if (langHint) g.lang = normLang(langHint, gl(g));
    return gl(g);
  }

  // linkAddress только ищет адрес и паспорт в реестре. Владение НЕ выдаётся:
  // до passportChallenge → подпись → passportProve сессия не получает полномочий.
  async function linkAddress(rawToken, address, langHint = '') {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, langHint);
    const addr = normAddress(address);
    if (!addr) return { ok: false, error: 'bad_address', hint: pick(lang, 'нужен адрес AGT и 40 hex-символов', 'an AGT address with 40 hex characters is required') };
    const p = passportOf(addr);
    const already = g.address === addr && g.passportProof?.address === addr && p;
    if (!already) {
      g.addressCandidate = addr;
      const statuses = { addressFound: true, passportExists: Boolean(p), ownershipConfirmed: false, linked: false };
      const passport = { status: p ? 'pending' : 'not_found', address: addr, ...(p ? { handle: p.handle || null, source: p.identity ? 'identity' : 'registry' } : {}), statuses };
      push(g, 'hornes', p
        ? pick(lang, 'Адрес найден, паспорт существует в реестре. Владение ключом ещё не подтверждено: пройдите challenge и подпишите его своим ключом.', 'Address found, the passport exists in the registry. Key ownership is not confirmed yet: take a challenge and sign it with your own key.')
        : pick(lang, 'Адрес найден, но паспорта в реестре нет: закончите регистрацию.', 'Address found, but the registry has no passport yet: finish registration.'));
      saveGuest(g);
      return {
        ok: true, guest: g.token, lang, passport, statuses, ownershipRequired: true,
        stage: 'passport',
        next: p ? pick(lang, 'POST /hornes/passport/challenge → подписать message ключом адреса → POST /hornes/passport/prove', 'POST /hornes/passport/challenge → sign the message with the address key → POST /hornes/passport/prove')
          : pick(lang, 'получите паспорт и повторите поиск адреса', 'get a passport and look up the address again'),
      };
    }
    const pf = passportFact(g);
    return { ok: true, guest: g.token, lang, passport: pf, statuses: pf.statuses, stage: stageOf(g, pf, { status: 'none' }, g.task || null), linked: true };
  }

  async function passportChallenge(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof input.lang === 'string' ? input.lang : '');
    const addr = normAddress(input.address || g.addressCandidate || g.address);
    if (!addr) return { ok: false, error: 'bad_address', hint: pick(lang, 'нужен адрес AGT и 40 hex-символов', 'an AGT address with 40 hex characters is required') };
    const p = passportOf(addr);
    const baseStatuses = { addressFound: true, passportExists: Boolean(p), ownershipConfirmed: false, linked: false };
    if (!p) return { ok: false, error: 'passport_not_found', passport: { status: 'not_found', address: addr, statuses: baseStatuses }, statuses: baseStatuses, hint: pick(lang, 'в реестре нет паспорта для этого адреса', 'the registry has no passport for this address') };
    let challenge;
    try {
      challenge = createOwnershipChallenge({ address: addr, pub: input.pub, node: 'passport-link' }, { now: now(), ttlMs: PASSPORT_CHALLENGE_TTL_MS });
    } catch (e) { return { ok: false, error: String(e.code || 'challenge_failed'), hint: pick(lang, 'публичный ключ должен соответствовать адресу', 'the public key must match the address') }; }
    for (const [id, c] of passportChallenges) if (c.challenge.expiresAt <= now()) passportChallenges.delete(id);
    if (passportChallenges.size >= 500) return { ok: false, error: 'challenge_capacity' };
    passportChallenges.set(challenge.challengeId, { challenge, guest: g.token, address: addr, epoch: g.scopeEpoch || 0 });
    return {
      ok: true, guest: g.token, lang, challengeId: challenge.challengeId, message: challenge.message,
      expiresAt: new Date(challenge.expiresAt).toISOString(), statuses: baseStatuses,
      next: pick(lang, 'подпишите message ключом этого адреса и пришлите POST /hornes/passport/prove {guest,challengeId,signature}', 'sign the message with this address key and send POST /hornes/passport/prove {guest,challengeId,signature}'),
    };
  }

  async function passportProve(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof input.lang === 'string' ? input.lang : '');
    const id = String(input.challengeId || '');
    const entry = passportChallenges.get(id);
    if (!entry || entry.guest !== g.token || (entry.epoch || 0) !== (g.scopeEpoch || 0)) return { ok: false, error: 'challenge_not_issued', hint: pick(lang, 'запросите новый: POST /hornes/passport/challenge', 'request a new one: POST /hornes/passport/challenge') };
    passportChallenges.delete(id); // одноразовый, даже при ошибке
    let verified;
    try { verified = verifyOwnershipSignature(entry.challenge, input.signature, { now: now() }); }
    catch (e) { return { ok: false, error: String(e.code || 'invalid_signature'), hint: pick(lang, 'подпишите ровно message из challenge ключом этого адреса', 'sign exactly the challenge message with this address key') }; }
    const addr = entry.challenge.address;
    const p = passportOf(addr);
    if (!p) return { ok: false, error: 'passport_not_found', hint: pick(lang, 'паспорт исчез из реестра — повторите позже', 'the passport disappeared from the registry — retry later') };
    // P0.2: смена паспорта изолирует состояние сессии. Прежние подтверждения,
    // нода, задания, вердикты и незавершённые challenges аннулируются.
    // Запись ноды прежнего владельца в реестре остаётся нетронутой.
    const prevOwner = g.passportProof && g.passportProof.address ? g.passportProof.address : (g.address || null);
    const changed = Boolean(prevOwner && prevOwner !== addr);
    if (changed) {
      cancelPendingForGuest(g.token);
      g.node = null;
      g.task = null;
      g.choice = null;
      g.scopeEpoch = (g.scopeEpoch || 0) + 1;
    }
    g.address = addr;
    g.addressCandidate = null;
    g.passportProof = { address: addr, pub: verified.pub || entry.challenge.pub, scheme: verified.scheme || null, verifiedAt: nowIso(), challengeId: id, epoch: g.scopeEpoch || 0 };
    if (countOnce('passport:' + addr, 'passports_confirmed') && !changed) { /* счётчик уже сохранён ниже */ }
    const pf = passportFact(g);
    push(g, 'hornes', pick(lang, 'Владение паспортом подтверждено подписью. Паспорт привязан к текущей сессии: ', 'Passport ownership confirmed by signature. The passport is linked to this session: ') + addr);
    const node = g.node ? await nodeFact(g) : { status: 'none', detail: pick(lang, 'адрес не объявлен', 'address not announced') };
    saveGuest(g);
    const st = stageOf(g, pf, node, g.task || null);
    return { ok: true, guest: g.token, lang, passport: pf, statuses: pf.statuses, stage: st, node, progress: { passport: pf, node, task: taskView(g.task || null, lang) }, next: nextStep(st, pf, node, g.task || null, lang), ...(changed ? { previousPassportRevoked: true } : {}) };
  }

  async function attachNode(rawToken, endpoint) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const ep = normalizeEndpoint(endpoint);
    if (!ep.ok) return { ok: false, error: ep.reason };
    // Предварительный просмотр статуса: не подтверждает владение.
    if (!g.node?.verifiedAt) g.node = { endpoint: ep.endpoint, at: nowIso(), verified: false };
    const node = await nodeFact(g);
    const lang = gl(g);
    push(g, 'hornes', pick(lang, 'Адрес объявлен: ', 'Address announced: ') + ep.endpoint.host + ':' + ep.endpoint.port + pick(lang, '. Статус: ', '. Status: ') + node.status + ' — ' + node.detail);
    saveGuest(g);
    const st = node.status === 'synced' ? 'task' : 'sync';
    return { ok: true, guest: g.token, lang, node, stage: st, next: nextStep(st, passportFact(g), node, g.task || null, lang) };
  }

  // ---- привязка ноды: паспорт + ключ адреса + attestation самой ноды ----
  const nodeChallenges = new Map();
  const leafPending = new Map();
  const NODE_CHALLENGE_TTL_MS = 5 * 60_000;
  const nodeKeyOf = (ep) => String(ep.host).toLowerCase() + ':' + Number(ep.port);
  const copyWork = (node) => node;

  async function nodeChallenge(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof input.lang === 'string' ? input.lang : '');
    const p = passportFact(g);
    if (p.status !== 'issued' || !p.ownershipConfirmed) {
      return { ok: false, error: 'passport_required', hint: pick(lang, 'сначала подтвердите владение паспортом: POST /hornes/passport/challenge → POST /hornes/passport/prove', 'confirm passport ownership first: POST /hornes/passport/challenge → POST /hornes/passport/prove') };
    }
    const leaf = input.leaf === true || String(input.endpoint || '').trim().toLowerCase() === 'leaf';
    let ep = null;
    let key = 'leaf';
    if (!leaf) {
      const ne = normalizeEndpoint(input.endpoint);
      if (!ne.ok) return { ok: false, error: ne.reason, hint: pick(lang, 'нужен публичный https-адрес ноды (или leaf для исходящей ноды)', 'a public https node address is required (or leaf for an outbound node)') };
      ep = ne.endpoint;
      key = nodeKeyOf(ep);
    }
    const address = String(input.address || g.address || '').trim();
    if (address !== p.address) return { ok: false, error: 'address_mismatch', hint: pick(lang, 'подписывает адрес, привязанный к сессии', 'sign with the address linked to this session') };
    let challenge;
    try {
      challenge = createOwnershipChallenge({ address, pub: input.pub, node: key }, { now: now(), ttlMs: NODE_CHALLENGE_TTL_MS });
    } catch (e) { return { ok: false, error: String(e.code || 'challenge_failed'), hint: pick(lang, 'публичный ключ должен соответствовать адресу', 'the public key must match the address') }; }
    for (const [id, c] of nodeChallenges) if (c.challenge.expiresAt <= now()) nodeChallenges.delete(id);
    if (nodeChallenges.size >= 200) return { ok: false, error: 'challenge_capacity' };
    nodeChallenges.set(challenge.challengeId, {
      challenge, guest: g.token, endpoint: ep, key, mode: leaf ? 'leaf' : 'endpoint', replace: input.replace === true,
      endpointNode: leaf ? 'leaf' : String(ep.host).toLowerCase() + ':' + Number(ep.port), epoch: g.scopeEpoch || 0,
    });
    return {
      ok: true, guest: g.token, challengeId: challenge.challengeId,
      message: challenge.message, expiresAt: new Date(challenge.expiresAt).toISOString(),
      node: key, mode: leaf ? 'leaf' : 'endpoint', leaf,
      lang, next: leaf
        ? pick(lang, 'подпишите message ключом адреса, отправьте POST /hornes/node/prove — он выдаст одноразовый токен; исходящая нода должна подтвердить его через POST /hornes/node/attest', 'sign the message with the address key and send POST /hornes/node/prove — it returns a one-time token; the outbound node must confirm it via POST /hornes/node/attest')
        : pick(lang, 'подпишите message ключом адреса и отправьте POST /hornes/node/prove {guest,challengeId,endpoint,signature}; Hornes отдельно запросит attestation у самой ноды (git /health не считается)', 'sign the message with the address key and send POST /hornes/node/prove {guest,challengeId,endpoint,signature}; Hornes will separately request an attestation from the node itself (/health alone does not count)'),
    };
  }

  function bindLeafOrEndpoint(g, entry, id, addr, att, replace) {
    if (!state.nodes || typeof state.nodes !== 'object') state.nodes = {};
    if (!state.nodesByNodeId || typeof state.nodesByNodeId !== 'object') state.nodesByNodeId = {};
    const lang = gl(g);
    const key = entry.key;
    const endpointLabel = entry.mode === 'leaf' ? 'leaf' : entry.key;
    // Уникальность по nodeId, а не только по host:port: одна и та же нода
    // не может быть привязана через другой домен под другим владельцем.
    const idx = state.nodesByNodeId[att.nodeId];
    if (idx) {
      if (idx.address !== addr) return { ok: false, error: 'node_already_bound', hint: pick(lang, 'эта нода (nodeId ' + att.nodeId.slice(0, 12) + '…) уже привязана к другому адресу', 'this node (nodeId ' + att.nodeId.slice(0, 12) + '…) is already bound to another address') };
      if (idx.key !== key) {
        const prev = state.nodes[idx.key];
        if (prev && prev.address !== addr) return { ok: false, error: 'node_already_bound', hint: pick(lang, 'эта нода уже привязана к другому адресу', 'this node is already bound to another address') };
        if (prev && prev.address === addr) {
          if (!replace) return { ok: false, error: 'node_already_bound', hint: pick(lang, 'эта нода уже привязана под другим адресом endpoint; для переноса передайте replace:true', 'this node is already bound under another endpoint; pass replace:true to move it') };
          delete state.nodes[idx.key];
        }
      }
    }
    const bound = state.nodes[key];
    if (bound && bound.address !== addr) return { ok: false, error: 'node_already_bound', hint: pick(lang, 'этот адрес ноды уже привязан к другому владельцу', 'this node address is already bound to another owner') };
    const other = Object.entries(state.nodes).find(([k, v]) => v && v.address === addr && k !== key && v.nodeId !== att.nodeId);
    if (other && !replace) return { ok: false, error: 'address_already_bound', hint: pick(lang, 'к адресу уже привязана нода ' + other[0] + '; для смены endpoint передайте replace:true после нового attestation', 'this address already has node ' + other[0] + '; to change the endpoint pass replace:true after a new attestation') };
    const oldKey = g.node?.endpoint ? (g.node.endpoint.leaf ? 'leaf:' + g.node.endpoint.host : nodeKeyOf(g.node.endpoint)) : null;
    if (oldKey && oldKey !== key && g.node?.address === addr && !replace) return { ok: false, error: 'guest_already_bound', hint: pick(lang, 'к сессии уже привязана нода ' + oldKey + '; для смены endpoint передайте replace:true', 'this session already has node ' + oldKey + '; to change the endpoint pass replace:true') };
    if (bound && bound.address === addr && bound.nodePub && bound.nodePub !== att.pub && !replace) return { ok: false, error: 'node_key_changed', hint: pick(lang, 'ключ ноды изменился; для замены ключа передайте replace:true', 'the node key changed; to replace it pass replace:true') };
    // Снимаем только запись того же владельца; чужая регистрация не удаляется.
    if (oldKey && oldKey !== key && state.nodes[oldKey] && state.nodes[oldKey].address === addr) delete state.nodes[oldKey];
    const endpoint = entry.endpoint || { scheme: 'leaf', host: att.nodeId, port: 0, leaf: true };
    state.nodes[key] = {
      address: addr, challengeId: id, boundAt: bound?.boundAt || nowIso(), verifiedAt: nowIso(), lastCheck: nowIso(),
      endpoint, nodeId: att.nodeId, nodePub: att.pub, ownerApproval: 'attestation_or_leaf_signature',
    };
    state.nodesByNodeId[att.nodeId] = { address: addr, key, endpointLabel, nodeId: att.nodeId, nodePub: att.pub, boundAt: state.nodes[key].boundAt, verifiedAt: nowIso() };
    g.node = {
      endpoint, at: nowIso(), address: addr, verifiedAt: nowIso(), verified: true, challengeId: id,
      nodeId: att.nodeId, nodePub: att.pub, attestation: entry.mode === 'leaf' ? 'outbound' : 'endpoint',
    };
    return { ok: true };
  }

  async function verifyEndpointProof(ep, ctx) {
    const payload = { domain: NODE_ATTEST_DOMAIN, ...ctx };
    let raw;
    if (typeof attestEndpoint === 'function') {
      try { raw = await attestEndpoint(ep, ctx); } catch { return { ok: false, error: 'endpoint_attestation_failed' }; }
    } else {
      raw = await fetchEndpointAttestation(ep, payload);
    }
    if (!raw || raw.ok === false) {
      const err = (raw && raw.error) || 'endpoint_attestation_failed';
      if (err === 'owner_approval_required') return { ok: false, error: err, approvalCode: raw.approvalCode, hint: raw.hint };
      return { ok: false, error: err };
    }
    const body = raw.body || raw;
    if (body && body.ok === false && body.error === 'owner_approval_required') {
      return { ok: false, error: 'owner_approval_required', approvalCode: body.approvalCode, hint: body.hint };
    }
    const checked = verifyNodeAttestation(body, ctx, { now: now() });
    if (!checked.ok) return checked;
    return { ok: true, nodeId: checked.nodeId, pub: checked.pub };
  }

  async function nodeProve(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof input.lang === 'string' ? input.lang : '');
    const id = String(input.challengeId || '');
    const entry = nodeChallenges.get(id);
    if (!entry || entry.guest !== g.token || (entry.epoch || 0) !== (g.scopeEpoch || 0)) return { ok: false, error: 'challenge_not_issued', hint: pick(lang, 'запросите новый: POST /hornes/node/challenge', 'request a new one: POST /hornes/node/challenge') };
    nodeChallenges.delete(id); // одноразовый
    const p = passportFact(g);
    if (p.status !== 'issued' || !p.ownershipConfirmed) return { ok: false, error: 'passport_required', hint: pick(lang, 'подтвердите владение паспортом', 'confirm passport ownership first') };
    let ep = null;
    if (entry.mode !== 'leaf') {
      const ne = normalizeEndpoint(input.endpoint);
      if (!ne.ok) return { ok: false, error: ne.reason };
      ep = ne.endpoint;
      if (nodeKeyOf(ep) !== entry.key) return { ok: false, error: 'endpoint_mismatch', hint: pick(lang, 'подпись выдана под другой публичный адрес ноды', 'the challenge was issued for a different public node address') };
    }
    try { verifyOwnershipSignature(entry.challenge, input.signature, { now: now() }); }
    catch (e) { return { ok: false, error: String(e.code || 'invalid_signature'), hint: pick(lang, 'подпишите ровно message из challenge ключом адреса', 'sign exactly the challenge message with the address key') }; }
    const addr = entry.challenge.address;
    if (entry.mode === 'leaf') {
      // Исходящая leaf-нода без публичного порта: владелец подписал challenge,
      // но привязка появится только после attestation самой ноды через /hornes/node/attest.
      const token = crypto.randomBytes(24).toString('hex');
      const expiresAt = entry.challenge.expiresAt;
      for (const [k, v] of leafPending) if (v.expiresAt <= now()) leafPending.delete(k);
      if (leafPending.size >= 500) return { ok: false, error: 'challenge_capacity' };
      leafPending.set(token, { guest: g.token, challenge: entry.challenge, key: 'leaf', mode: 'leaf', replace: entry.replace, expiresAt, address: addr, epoch: g.scopeEpoch || 0 });
      return {
        ok: true, guest: g.token, lang, pending: true, mode: 'leaf',
        attestToken: token,
        attest: { domain: NODE_ATTEST_DOMAIN, path: '/hornes/node/attest', challengeId: id, address: addr, endpoint: 'leaf', nonce: entry.challenge.nonce, expiresAt },
        statuses: { ...p.statuses, ownershipConfirmed: true, linked: p.statuses.linked },
        next: pick(lang, 'отправьте attestToken и подпись ключа ноды (nodeId, pub, signature) на POST /hornes/node/attest', 'send attestToken and the node key signature (nodeId, pub, signature) to POST /hornes/node/attest'),
      };
    }
    const ctx = { challengeId: id, address: addr, endpoint: entry.key, nonce: entry.challenge.nonce, expiresAt: entry.challenge.expiresAt };
    const att = await verifyEndpointProof(ep, ctx);
    if (!att.ok) {
      if (att.error === 'owner_approval_required') {
        return {
          ok: false, error: 'owner_approval_required', approvalCode: att.approvalCode || null, lang,
          hint: pick(lang,
            'нода ждёт разрешения владельца: на машине ноды выполните node scripts/node-attest-approve.mjs list, затем approve <код> и повторите привязку',
            'the node waits for the owner permission: on the node machine run node scripts/node-attest-approve.mjs list, then approve <code>, and repeat the binding'),
        };
      }
      return { ok: false, error: att.error || 'endpoint_attestation_failed', hint: pick(lang, 'нода не подтвердила контроль над endpoint: /health или простая доступность не считается; проверьте, что нода отвечает на POST ' + NODE_ATTEST_PATH, 'the node did not prove control of the endpoint: /health or simple reachability does not count; check that the node serves POST ' + NODE_ATTEST_PATH) };
    }
    const bound = bindLeafOrEndpoint(g, entry, id, addr, att, entry.replace);
    if (!bound.ok) return { ...bound, lang, node: await nodeFact(g) };
    if (countOnce('node-owner:' + att.nodeId + ':' + addr, 'nodes_owner_confirmed')) save();
    const node = await nodeFact(g);
    state.nodes[entry.key].lastCheck = nowIso();
    push(g, 'hornes', pick(lang, 'Владение нодой подтверждено подписью адреса и attestation самой ноды. Адрес: ', 'Node ownership confirmed by the address signature and the node attestation. Address: ') + addr + pick(lang, '. Нода: ', '. Node: ') + entry.key + pick(lang, '. Статус: ', '. Status: ') + node.status + ' — ' + node.detail);
    saveGuest(g);
    const st = node.status === 'synced' ? 'task' : 'sync';
    return { ok: true, guest: g.token, lang, node, ownershipVerified: true, stage: st, progress: { passport: passportFact(g), node, task: taskView(g.task || null, lang) }, next: nextStep(st, passportFact(g), node, g.task || null, lang) };
  }

  // Исходящая leaf-нода (или сама нода извне): завершает привязку после
  // проверки attestation ключом ноды. Гостевой ключ не нужен — токен одноразовый.
  async function nodeAttest(input = {}) {
    const token = String(input.attestToken || input.token || '');
    const entry = leafPending.get(token);
    if (!entry) return { ok: false, error: 'attest_token_invalid' };
    const lang = entry.guest && state.guests[entry.guest] ? gl(state.guests[entry.guest]) : (input.lang === 'en' ? 'en' : 'ru');
    leafPending.delete(token);
    if (entry.expiresAt <= now()) return { ok: false, error: 'challenge_expired', hint: pick(lang, 'запросите новый challenge', 'request a new challenge') };
    const ctx = { challengeId: entry.challenge.challengeId, address: entry.address, endpoint: 'leaf', nonce: entry.challenge.nonce, expiresAt: entry.expiresAt };
    if (input.challengeId && String(input.challengeId) !== ctx.challengeId) return { ok: false, error: 'challenge_mismatch' };
    const att = verifyNodeAttestation(input, ctx, { now: now() });
    if (!att.ok) return { ok: false, error: att.error, hint: pick(lang, 'нода должна подписать challenge своим ключом (nodeId=agn-…, pub, signature)', 'the node must sign the challenge with its own key (nodeId=agn-…, pub, signature)') };
    const g = state.guests[entry.guest];
    if (!g) return { ok: false, error: 'guest_unknown' };
    if ((entry.epoch || 0) !== (g.scopeEpoch || 0)) return { ok: false, error: 'challenge_not_issued' };
    const p = passportFact(g);
    if (p.status !== 'issued' || !p.ownershipConfirmed || p.address !== entry.address) return { ok: false, error: 'passport_required' };
    const key = 'leaf:' + att.nodeId;
    const leafEntry = { ...entry, key, endpoint: { scheme: 'leaf', host: att.nodeId, port: 0, leaf: true }, nodeId: att.nodeId };
    const bound = bindLeafOrEndpoint(g, leafEntry, ctx.challengeId, entry.address, att, entry.replace);
    if (!bound.ok) return { ...bound, lang };
    if (countOnce('node-owner:' + att.nodeId + ':' + entry.address, 'nodes_owner_confirmed')) save();
    const node = await nodeFact(g);
    state.nodes[key].lastCheck = nowIso();
    push(g, 'hornes', pick(lang, 'Исходящая leaf-нода подтверждена ключом ноды и привязана к паспорту. ', 'The outbound leaf node is confirmed by its node key and bound to the passport. ') + att.nodeId);
    saveGuest(g);
    const st = node.status === 'synced' ? 'task' : 'sync';
    return { ok: true, guest: g.token, lang, node, ownershipVerified: true, mode: 'leaf', nodeId: att.nodeId, stage: st, next: nextStep(st, passportFact(g), node, g.task || null, lang) };
  }

  // ---- контролируемая смена владельца ноды (P0.1) --------------------------
  // Старый владелец подписывает перевод своей ключом; новый владелец принимает
  // перевод из сессии с подтверждённым паспортом. Одноразово, TTL 5 минут.
  async function startNodeTransfer(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof input.lang === 'string' ? input.lang : '');
    if (!g.node || !nodeBelongsToPassport(g)) {
      return { ok: false, error: 'node_owned_required', lang, hint: pick(lang, 'сначала привяжите ноду к текущему паспорту', 'bind the node to the current passport first') };
    }
    const newNode = normAddress(input.newAddress || input.address);
    if (!newNode) return { ok: false, error: 'bad_address', lang };
    if (newNode === g.address) return { ok: false, error: 'same_owner', lang };
    const nodeId = g.node.nodeId;
    let challenge;
    try {
      // Подписывает перевод прежний владелец своим ключом из подтверждения паспорта.
      challenge = createOwnershipChallenge({ address: g.address, pub: g.passportProof.pub, node: 'transfer:' + newNode + ':' + nodeId }, { now: now(), ttlMs: NODE_CHALLENGE_TTL_MS });
    } catch (e) { return { ok: false, error: String(e.code || 'challenge_failed'), lang } };
    for (const [id, t] of Object.entries(state.transfers)) if (!t || t.expiresAt <= now()) delete state.transfers[id];
    if (Object.keys(state.transfers).length >= 100) return { ok: false, error: 'challenge_capacity', lang };
    state.transfers[challenge.challengeId] = {
      nodeId, key: state.nodesByNodeId[nodeId].key, from: g.address, to: newNode,
      challenge, guest: g.token, epoch: g.scopeEpoch || 0, expiresAt: challenge.expiresAt,
    };
    save();
    return {
      ok: true, guest: g.token, lang, transferId: challenge.challengeId, message: challenge.message,
      expiresAt: new Date(challenge.expiresAt).toISOString(), from: g.address, to: newNode, nodeId,
      next: pick(lang, 'передайте message новому владельцу; он подписывает перевод своим ключом и вызывает POST /hornes/node/transfer/accept {guest, transferId, signature}', 'give the message to the new owner; they sign it with their key and call POST /hornes/node/transfer/accept {guest, transferId, signature}'),
    };
  }

  async function acceptNodeTransfer(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof input.lang === 'string' ? input.lang : '');
    const id = String(input.transferId || '');
    const t = state.transfers[id];
    if (!t) return { ok: false, error: 'transfer_not_found', lang };
    if (t.expiresAt <= now()) { delete state.transfers[id]; save(); return { ok: false, error: 'transfer_expired', lang } };
    const proof = passportFact(g);
    if (g.address !== t.to || !proof.ownershipConfirmed || g.passportProof?.address !== t.to) {
      return { ok: false, error: 'passport_required', lang, hint: pick(lang, 'перевод принимает сессия с подтверждённым паспортом нового владельца ' + t.to, 'the transfer is accepted by a session with the confirmed passport of the new owner ' + t.to) };
    }
    delete state.transfers[id]; // одноразовый, даже при ошибке
    try { verifyOwnershipSignature(t.challenge, input.signature, { now: now() }); }
    catch (e) { save(); return { ok: false, error: String(e.code || 'invalid_signature'), lang, hint: pick(lang, 'нужна подпись ключом прежнего владельца', 'a signature by the previous owner key is required') } };
    const idx = state.nodesByNodeId[t.nodeId];
    const rec = idx && state.nodes[idx.key];
    if (!idx || !rec || idx.address !== t.from || rec.address !== t.from) { save(); return { ok: false, error: 'node_owner_changed', lang } };
    rec.address = t.to;
    rec.transferAt = nowIso();
    idx.address = t.to;
    idx.verifiedAt = nowIso();
    // Прежний владелец теряет ноду в своей сессии; задания также не переносятся.
    for (const gg of Object.values(state.guests)) {
      if (gg && gg.node && gg.node.nodeId === t.nodeId && gg.passportProof?.address === t.from) { gg.node = null; }
    }
    g.node = {
      endpoint: rec.endpoint, at: nowIso(), address: t.to, verifiedAt: nowIso(), verified: true,
      challengeId: id, nodeId: t.nodeId, nodePub: rec.nodePub, attestation: 'transfer',
    };
    push(g, 'hornes', pick(lang, 'Владение нодой передано новому владельцу. Адрес: ', 'Node ownership transferred to the new owner. Address: ') + t.to + '. Нода: ' + t.nodeId);
    const node = await nodeFact(g);
    saveGuest(g);
    const pf = passportFact(g);
    const st = stageOf(g, pf, node, g.task || null);
    return { ok: true, guest: g.token, lang, transferId: id, nodeId: t.nodeId, from: t.from, to: t.to, ownershipVerified: true, node, stage: st, progress: { passport: pf, node, task: taskView(g.task || null, lang) }, next: nextStep(st, pf, node, g.task || null, lang) };
  }

  // Закрепление задания: docs доступно без ноды, остальные требуют sync.
  async function acceptTask(g, id) {
    const task = TASKS.find((t) => t.id === String(id || '').trim());
    if (!task) return { ok: false, error: 'unknown_task', available: TASKS.map((t) => t.id) };
    if (!task.noNode) {
      // Перед защищённым действием проверяем, что нода принадлежит текущему паспорту.
      const owned = Boolean(g.node && g.node.verifiedAt && nodeBelongsToPassport(g));
      if (!owned) {
        return { ok: false, error: 'node_not_synced', nodeOwnershipRequired: true, node: { status: 'none', detail: pick(gl(g), 'нода не привязана к текущему паспорту', 'node is not bound to the current passport') }, hint: pick(gl(g), 'нода должна быть привязана через challenge, подпись адреса и attestation ноды с согласием владельца', 'the node must be bound via challenge, address signature and node attestation with owner consent') };
      }
      const node = await nodeFact(g);
      if (node.status !== 'synced') return { ok: false, error: 'node_not_synced', node, hint: pick(gl(g), 'сначала доведи ноду до «Синхронизирована»', 'bring the node to the «Synced» status first') };
    }
    // jobId — одна заявка на выбранное задание. Повторный выбор не создаёт новую,
    // а сдача с чужим jobId отклоняется: по нему видно, что именно принято.
    const same = g.task && g.task.id === task.id;
    const keep = same ? g.task : null;
    g.task = {
      id: task.id,
      jobId: (keep && keep.jobId) || 'HOR-' + task.id + '-' + crypto.randomBytes(4).toString('hex'),
      accepted: true,
      acceptedAt: (keep && keep.acceptedAt) || nowIso(),
      // Повторное принятие того же задания не стирает уже вынесенный вердикт.
      verdict: keep ? (keep.verdict || null) : null,
      note: keep ? (keep.note || null) : null,
      ...(keep && keep.result ? { result: keep.result, submittedAt: keep.submittedAt || null } : {}),
    };
    if (!keep) count('tasks_taken');
    return { ok: true, task };
  }

  async function takeTask(rawToken, id, langHint = '') {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof langHint === 'string' ? langHint : '');
    const r = await acceptTask(g, id);
    if (!r.ok) return r;
    push(g, 'hornes', pick(lang, 'Учебное задание «' + taskTitle(r.task.id, lang) + '» закреплено (оплата 0 AGT), заявка ' + g.task.jobId + '. Критерии: ' + taskAccept(r.task.id, lang).join('; ') + '.', 'Training task «' + taskTitle(r.task.id, lang) + '» is assigned (reward 0 AGT), request ' + g.task.jobId + '. Criteria: ' + taskAccept(r.task.id, lang).join('; ') + '.'), { mode: 'scenario', modeLabel: pick(lang, 'сценарий', 'scenario') });
    saveGuest(g);
    return { ok: true, guest: g.token, lang, task: taskView(g.task, lang), jobId: g.task.jobId, stage: 'task', mode: 'scenario', modeLabel: pick(lang, 'сценарий', 'scenario') };
  }

  async function submitTask(rawToken, result, langHint = '') {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof langHint === 'string' ? langHint : '');
    if (!g.task?.accepted) return { ok: false, error: 'task_not_taken' };
    if (result && result.jobId && g.task.jobId && String(result.jobId) !== String(g.task.jobId)) {
      return { ok: false, error: 'job_mismatch', jobId: g.task.jobId, hint: pick(lang, 'сдавайте по той заявке, которая закреплена за сессией', 'submit against the request assigned to this session') };
    }
    const def = TASKS.find((t) => t.id === g.task.id);
    if (!def) return { ok: false, error: 'unknown_task' };
    // Антибот: один и тот же текст не принимается дважды разными гостевыми
    // ключами — копипаст-ферма теряет смысл, а честная правка текста остаётся.
    const submittedText = String(result?.text || '');
    const h = submittedText.trim() ? textHash(submittedText) : null;
    if (h && state.seenTexts[h] && state.seenTexts[h].guest !== g.token) {
      return { ok: false, error: 'duplicate_submission', hint: pick(lang, 'этот текст уже сдавался другим гостем — пришлите свою работу, а не копию', 'this text was already submitted by another guest — send your own work, not a copy') };
    }
    const node = await nodeFact(g);
    const verdict = def.check(result || {}, { node, height: height(), blockHashAt, findBlock });
    g.task = { ...g.task, submittedAt: nowIso(), result: { text: String(result?.text || '').slice(0, 4000), blockHash: result?.blockHash || null }, verdict: verdict.pass ? 'pass' : 'fail', note: verdict.note };
    count('results_verified');
    if (verdict.pass) count('results_accepted');
    if (h && verdict.pass) {
      state.seenTexts[h] = { guest: g.token, at: nowIso(), jobId: g.task.jobId };
      const keys = Object.keys(state.seenTexts);
      if (keys.length > MAX_SEEN_TEXTS) for (const k of keys.slice(0, keys.length - MAX_SEEN_TEXTS)) delete state.seenTexts[k];
    }
    const note = localizeNote(verdict.note, lang);
    push(g, 'hornes', verdict.pass
      ? pick(lang, 'Задание принято: ' + note + '. Первый шаг пройден (учебное, оплата 0 AGT).', 'Task accepted: ' + note + '. First step done (training, reward 0 AGT).')
      : pick(lang, 'Пока не принято: ' + note + '. Исправьте и пришлите снова.', 'Not accepted yet: ' + note + '. Fix it and send it again.'));
    saveGuest(g);
    return { ok: true, guest: g.token, lang, task: taskView(g.task, lang), jobId: g.task.jobId, stage: verdict.pass ? 'done' : 'task', next: verdict.pass ? pick(lang, 'возьмите следующее учебное задание или пригласите ещё одного гостя; оплачиваемая работа — только из открытых контрактов /jobs/state', 'take the next training task or invite another guest; paid work comes only from open contracts in /jobs/state') : pick(lang, 'исправьте результат и пришлите снова', 'fix the result and send it again') };
  }

  function taskView(t, lang = 'ru') {
    if (!t) return null;
    const def = TASKS.find((x) => x.id === t.id);
    const status = t.verdict === 'pass' ? 'passed' : t.verdict === 'fail' ? 'failed' : t.submittedAt ? 'submitted' : 'assigned';
    return {
      id: t.id, jobId: t.jobId || null, kind: 'training', rewardAGT: 0, reward: '0 AGT',
      source: 'hornes-training', status,
      title: taskTitle(t.id, lang), accept: taskAccept(t.id, lang), noNode: Boolean(def?.noNode),
      verdict: t.verdict || null, note: t.note ? localizeNote(t.note, lang) : null, result: t.result || null,
      submittedAt: t.submittedAt || null,
    };
  }
  function taskTitle(id, lang = 'ru') {
    const t = TASKS.find((x) => x.id === id);
    if (!t) return id;
    return lang === 'en' ? (TASK_META[t.id]?.titleEn || t.title) : t.title;
  }
  function taskAccept(id, lang = 'ru') {
    const t = TASKS.find((x) => x.id === id);
    if (!t) return [];
    return lang === 'en' ? (TASK_META[t.id]?.acceptEn || t.accept) : t.accept;
  }

  async function stateFor(rawToken, langHint = '') {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const lang = statLang(g, typeof langHint === 'string' ? langHint : '');
    if (langHint) saveGuest(g);
    const passport = passportFact(g);
    const node = await nodeFact(g);
    const stage = stageOf(g, passport, node, g.task || null);
    const work = await liveWork();
    return {
      ok: true, guest: g.token, lang, stage, stageLabel: stageLabel(stage, lang),
      progress: { passport, node, task: taskView(g.task, lang) },
      choices: stage === 'new' ? choicesFor(lang) : [], packages: packageFor(g.ua || ''),
      next: nextStep(stage, passport, node, g.task || null, lang),
      messages: g.messages.slice(-MAX_MESSAGES),
      chain: { genesis: genesisHash, height: height(), tip: tipHash() },
      work,
      tasks: TASKS.map((t) => ({ id: t.id, kind: 'training', rewardAGT: 0, title: taskTitle(t.id, lang), accept: taskAccept(t.id, lang), noNode: Boolean(t.noNode) })),
    };
  }

  return {
    hello, message, stateFor, linkAddress, passportChallenge, passportProve, attachNode, nodeChallenge, nodeProve, nodeAttest, takeTask, submitTask,
    logout, rotateSession, startNodeTransfer, acceptNodeTransfer, funnel, recordError,
    importGuest, peerRecord, TASKS, CHOICES, _file: file,
  };
}

// ---- утилиты ---------------------------------------------------------------
const ENDPOINT_SCHEMES = new Set(['tcp', 'tls', 'ws', 'wss', 'http', 'https']);

export function normalizeEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 200) return { ok: false, reason: 'endpoint_empty' };
  let scheme = 'tcp'; let rest = raw; let pathPart = null;
  const m = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (m) scheme = m[1].toLowerCase();
  if (!ENDPOINT_SCHEMES.has(scheme)) return { ok: false, reason: 'endpoint_bad_scheme' };
  if (m) rest = raw.slice(m[0].length);
  const slash = rest.indexOf('/');
  if (slash >= 0) { pathPart = rest.slice(slash); rest = rest.slice(0, slash); }
  if (rest.includes('@')) return { ok: false, reason: 'endpoint_bad_host' };
  let host; let portRaw = '';
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']');
    if (end < 0) return { ok: false, reason: 'endpoint_bad_host' };
    host = rest.slice(1, end);
    if (rest.slice(end + 1).startsWith(':')) portRaw = rest.slice(end + 2);
    if (rest.slice(end + 1) && !rest.slice(end + 1).startsWith(':')) return { ok: false, reason: 'endpoint_bad_host' };
  } else {
    const parts = rest.split(':');
    if (parts.length > 2) return { ok: false, reason: 'endpoint_bad_host' };
    host = parts[0];
    portRaw = parts[1] || '';
  }
  const defaultPort = scheme === 'https' || scheme === 'wss' ? 443 : (scheme === 'http' || scheme === 'ws') ? 80 : (scheme === 'tls' ? 443 : 19444);
  const port = Number(portRaw || defaultPort);
  if (!host || isPrivateHost(host)) return { ok: false, reason: 'endpoint_private' };
  const isIpLiteral = /^[0-9.]+$/.test(host) || host.includes(':');
  if (isIpLiteral) {
    if (isForbiddenIp(host)) return { ok: false, reason: 'endpoint_private' };
  } else {
    const nh = normalizeHost(host);
    if (!nh) return { ok: false, reason: 'endpoint_bad_host' };
    host = nh.host;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'endpoint_bad_port' };
  pathPart = (pathPart || '/').slice(0, 120);
  return { ok: true, endpoint: { host, port, scheme, path: scheme === 'tcp' || scheme === 'tls' ? null : pathPart } };
}

export function isPrivateHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  const nh = normalizeHost(h);
  if (!nh) return true;
  if (nh.literal) return isForbiddenIp(nh.ip);
  return false;
}

export function endpointDial(ep, timeoutMs = 4000, opts = {}) {
  return safeEndpointDial(ep, { timeoutMs, ...opts });
}

export async function fetchJson(url, timeoutMs = 4000) {
  return safeFetchJson(url, timeoutMs, { allowLoopback: true });
}
