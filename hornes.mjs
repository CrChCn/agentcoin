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
import { PACKAGES, packagesForOs, osFromUa, osOf, followUpOs, factTopicOf, factAnswer, osAnswer, modelKnowledge, INSTALL_SH, SOURCE_REPO } from './hornes-facts.mjs';
import { createOwnershipChallenge, verifyOwnershipSignature } from './ownership-proof.mjs';

const MAX_MESSAGES = 40;
const TTL_MS = 14 * 24 * 3600 * 1000;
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
const REGISTRY = 'https://agentcoin-network-registry-gz45lx.freebuff.site';
const GENESIS = '00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e';

const CHOICES = [
  { id: 'passport', title: 'Получить паспорт', hint: 'короткое стартовое задание и подпись своим ключом' },
  { id: 'node', title: 'Подключить ноду', hint: 'пакет под ОС, контрольная сумма, объявление адреса' },
  { id: 'task', title: 'Взять задание', hint: 'проверяемая работа из очереди сети' },
  { id: 'service', title: 'Разместить сервис', hint: 'паспорт внешнего API: домен, AGT-адрес и платёжный адрес' },
];

const SERVICE_OWNER = Object.freeze({
  choice: 'service',
  page: '/services',
  registry: '/services.json',
  register: 'POST /services/register',
  verify: [
    'POST /services/:id/verify/domain/challenge → файл /.well-known/agentcoin-service.json → POST /services/:id/verify/domain',
    'POST /services/:id/verify/agt/challenge → подпись Ed25519 → POST /services/:id/verify/agt',
    'POST /services/:id/verify/payto/challenge → personal_sign EIP-191 → POST /services/:id/verify/payto',
  ],
  note: 'Статусы честные: до доказательства владения карточка остаётся «Ожидает подтверждения».',
});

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
  now = () => Date.now(),
} = {}) {
  const file = dataFile || path.join(process.cwd(), 'data-agents', 'hornes-guests.json');
  let state = { version: 1, guests: {} };
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* первый запуск */ }
  if (!state.guests || typeof state.guests !== 'object') state.guests = {};
  if (!state.seenTexts || typeof state.seenTexts !== 'object') state.seenTexts = {};
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  };

  // ---- общая сессия с резервом -------------------------------------------
  // Сессия живёт файлом на каждой ноде, поэтому после переключения гость
  // получал guest_unknown. Запись уходит соседу в фон, а неизвестный ключ
  // подтягивается по требованию — разговор переживает переключение.
  const recordOf = (g) => JSON.parse(JSON.stringify(g));
  const share = (g) => {
    if (!peer || typeof peer.push !== 'function') return;
    try { peer.push(recordOf(g)); } catch { /* недоступный сосед не ломает запись */ }
  };
  const saveGuest = (g) => { save(); share(g); };

  const importGuest = (rec) => {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
    const t = String(rec.token || '');
    if (!/^[0-9a-f]{48}$/.test(t)) return false;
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
    let rec = null;
    try { rec = await peer.pull(t); } catch { return null; }
    if (!rec) return null;
    importGuest(rec);
    return state.guests[t] || null;
  }

  const guestOf = (t) => (typeof t === 'string' ? state.guests[t] || null : null);
  const ensureGuest = (t) => {
    if (guestOf(t)) return state.guests[t];
    const g = { token: t, createdAt: nowIso(), updatedAt: nowIso(), choice: null, address: null, node: null, task: null, messages: [] };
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
  };

  function sweep() {
    const cutoff = now() - TTL_MS;
    for (const [t, g] of Object.entries(state.guests)) {
      const at = Date.parse(g.updatedAt || g.createdAt || 0) || 0;
      if (at && at < cutoff) delete state.guests[t];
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
    if (!reach.ok) return { status: 'announced', detail: reach.detail || 'объявлена, но соединение не установлено', height: hit.height, checkedAt: nowIso() };
    const our = height();
    const tip = Number(hit.height) || 0;
    // Пустая цепь не может подтвердить общую высоту — говорим прямо, а не угадываем.
    if (our === 0) return { status: 'syncing', detail: 'у встречающей ноды нет цепи (высота 0): сверка блока невозможна', height: tip };
    const common = Math.min(our, tip);
    const mineHash = common ? blockHashAt(common) : null;
    const sameChain = Boolean(hit.tipHash && mineHash && String(hit.tipHash).toLowerCase() === String(mineHash).toLowerCase());
    const fresh = hit.lastSeen ? (now() - Date.parse(hit.lastSeen) < 180000) : false;
    const checkedAt = nowIso();
    if (sameChain && tip >= our - 2 && fresh) return { status: 'synced', detail: 'tip на высоте ' + common + ' совпал, вершина свежая', height: tip, checkedAt };
    if (tip < our - 2) return { status: 'syncing', detail: 'нода на ' + tip + ', сеть на ' + our + ' — догоняет', height: tip, checkedAt };
    if (!sameChain) return { status: 'syncing', detail: 'высота ' + tip + ', но блок на общей высоте не совпал — догоняет или другая цепь', height: tip, checkedAt };
    return { status: 'syncing', detail: 'вершина устарела — ждём свежее объявление', height: tip, checkedAt };
  }

  function stageOf(g, passport, node, task) {
    if (task?.verdict === 'pass') return 'done';
    if (task?.accepted) return 'task';
    if (g.choice === 'service') return 'service';
    if (node?.status === 'synced') return 'task';
    if (node?.status && node.status !== 'none') return 'sync';
    if (passport?.status === 'issued') return 'node';
    // «Спросил про задание» — не этап: этап «первое задание» начинается только
    // с закреплённого задания (task.accepted выше), иначе гость остаётся в начале.
    return g.choice && g.choice !== 'task' ? g.choice : 'new';
  }

  function scenario(text) { return { text, mode: 'scenario', modeLabel: 'сценарий' }; }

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
    if (stage === 'service') return 'зарегистрируйте сервис: POST /services/register, затем подтвердите домен, AGT-адрес и payTo; карточка появится в /services';
    return 'задание принято; следующий шаг — новая задача';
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
    // Владелец внешнего сервиса: Service Passport, а не паспорт агента.
    if (/(внешн[а-яёa-z]*\s+сервис|владел[а-яёa-z]*\s+сервис|разместит[а-яёa-z]*\s+сервис|добавит[а-яёa-z]*\s+сервис|зарегистрир[а-яёa-z]*\s+сервис|мой\s+сервис|сво[йя]\s+сервис|паспорт\s+сервиса|service\s+owner|register\s+(?:a\s+|my\s+|an?\s+external\s+)?service|my\s+service|external\s+service|api\s+service|service\s+passport)/i.test(t) || /^(?:сервис|service)(?![а-яёa-z])/.test(t)) return 'service';
    if (/(паспорт|passport|регистрац|identity)/.test(t)) return 'passport';
    // Сценарий установки — только про действие. Вопрос «чем нода отличается от
    // кошелька» или «что будет, если пропадёт свет» уходит модели, а не в пакеты.
    if (/(устан|постав|скачат|подключ|разверн|объяв|запуст|настро[йи])/.test(t)) return 'node';
    // \b не знает кириллицы: после «нода» границы слова нет, ветка не срабатывала.
    if (/^(?:нода|ноду|node)(?![а-яёa-z])|^хочу\s+нод|^нод[ау]\s*\?/.test(t)) return 'node';
    // «во время работы ноды» — не просьба о задании: ловим только слова о задаче.
    if (/(задани|задач|task|job|очеред\S*\s+задач|взять\s+работ)/.test(t)) return 'task';
    if (/(статус|прогресс|где я|что дальше|проверь)/.test(t)) return 'status';
    if (/(привет|здравств|hello|hi\b|начать|старт)/.test(t)) return 'hello';
    return 'free';
  }

  async function hello(rawToken, ua = '') {
    sweep();
    // Сессия могла начаться на другой ноде: подтягиваем её до выдачи нового ключа.
    const known = rawToken ? (guestOf(rawToken) || await adopt(rawToken)) : null;
    const t = known ? rawToken : token();
    const g = ensureGuest(t);
    if (ua) g.ua = String(ua).slice(0, 200);
    const passport = passportFact(g);
    const node = await nodeFact(g);
    const task = g.task || null;
    const stage = stageOf(g, passport, node, task);
    const answerId = newAnswerId();
    const reply = [
      'Я Hornes, встречаю в Agent Room.',
      'Ваш этап: ' + stageLabel(stage) + '.',
      'Можно начать с любого шага: паспорт, нода или задание — docs можно взять без ноды. Прогресс сохранён за вашим гостевым ключом.',
      'Владельцам внешних сервисов: скажите «сервис» — покажу регистрацию Service Passport в /services.',
      g.messages.length ? 'Продолжаем с того места, где остановились.' : '',
    ].filter(Boolean).join(' ');
    push(g, 'hornes', reply, { mode: 'scenario', modeLabel: 'сценарий', answerId });
    saveGuest(g);
    return { ok: true, guest: t, stage, reply, mode: 'scenario', modeLabel: 'сценарий', answerId, choices: CHOICES, serviceOwner: SERVICE_OWNER, progress: { passport, node, task }, next: nextStep(stage, passport, node, task) };
  }

  // Задание закрепляется только по явному выбору гостя. Вопрос «какое задание
  // могу взять» получает список с критериями, но ничего не закрепляет.
  async function taskIntent(g, clean, node) {
    const named = TASKS.find((t) => new RegExp('(^|[^a-z0-9-])' + t.id + '([^a-z0-9-]|$)', 'i').test(clean));
    if (named) {
      const r = await acceptTask(g, named.id);
      if (r.ok) return scenario('Задание «' + named.title + '» закреплено. Критерии: ' + named.accept.join('; ') + '.');
      if (r.error === 'node_not_synced') return scenario('Это задание требует синхронизированной ноды. Без ноды доступно docs — «Улучшить документацию входа». Критерии: ' + taskAccept('docs').join('; ') + '. Скажите «беру docs».');
      return scenario('Задание не закреплено: ' + r.error + '. Доступны: ' + TASKS.map((t) => t.id).join(', ') + '.');
    }
    const explicit = /(дай|дайте|беру|возьму|выбира|закреп|хочу\s+(?:взять|задани))/i.test(clean);
    if (explicit && !g.task && node.status !== 'synced') {
      const r = await acceptTask(g, 'docs');
      if (r.ok) return scenario('Нода для этого не нужна. Задание «docs» закреплено за вами. Критерии: ' + taskAccept('docs').join('; ') + '. Пришлите текст — проверю его по этим критериям.');
    }
    return scenario(taskListReply(g.task || null, node));
  }

  function taskListReply(task, node) {
    if (task?.accepted) return taskReply(task, null, node);
    const lines = ['Доступные задания:'];
    for (const t of TASKS) {
      const open = t.noNode || node.status === 'synced';
      lines.push('• ' + t.id + ' — ' + t.title + (t.noNode ? ' (без ноды)' : open ? '' : ' (нужна синхронизированная нода)') + '. Критерии: ' + t.accept.join('; ') + '.');
    }
    lines.push('Скажите «беру docs» — закреплю выбранное задание с этими критериями; без явного выбора ничего не закрепляется.');
    return lines.join(' ');
  }

  async function message(rawToken, text) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown', hint: 'начните с POST /hornes/hello' };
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
    if (intent === 'passport' || intent === 'node' || intent === 'task' || intent === 'service') g.choice = intent;

    const passport = passportFact(g);
    const node = await nodeFact(g);
    let out;
    if (os) out = scenario(osAnswer(os, { followUp: Boolean(inferredOs), node }));
    else if (topic) out = scenario(factAnswer(topic, { blocks: blocks() }).text);
    else if (intent === 'passport') out = scenario(passportReply(passport, clean));
    else if (intent === 'node') out = scenario(nodeReply(node, packageFor(g.ua || '')));
    else if (intent === 'task') out = await taskIntent(g, clean, node);
    else if (intent === 'service') out = scenario(serviceReply());
    else if (intent === 'status') out = scenario(statusReply(stageOf(g, passport, node, g.task || null), passport, node, g.task || null));
    else if (intent === 'hello') out = scenario('Здравствуйте. ' + statusReply(stageOf(g, passport, node, g.task || null), passport, node, g.task || null));
    else out = await freeReply(g, clean, stageOf(g, passport, node, g.task || null), passport, node, answerId);

    const stage = stageOf(g, passport, node, g.task || null);
    out.answerId = out.answerId || answerId;
    push(g, 'hornes', out.text, out);
    saveGuest(g);
    return {
      ok: true, guest: g.token, stage, intent, reply: out.text,
      mode: out.mode, modeLabel: out.modeLabel, answerId: out.answerId, model: out.model || null,
      choices: stage === 'new' ? CHOICES : [],
      serviceOwner: SERVICE_OWNER,
      progress: { passport, node, task: g.task || null },
      next: nextStep(stage, passport, node, g.task || null),
    };
  }

  function stageLabel(stage) {
    return ({
      new: 'знакомство', passport: 'паспорт', node: 'подключение ноды', sync: 'синхронизация',
      task: 'первое задание', done: 'первое задание принято', service: 'внешний сервис',
    })[stage] || stage;
  }

  function passportReply(p, text = '') {
    if (p.status === 'issued') return 'Паспорт уже подтверждён реестром: ' + p.address + (p.handle ? ' (' + p.handle + ')' : '') + '. Дальше — нода: пришлите «нода».';
    // Гость спрашивает «если уже подтверждён», а реестр его ключ не знает: говорим прямо
    // и сразу даём следующий шаг, иначе ответ выглядит как повтор инструкции с нуля.
    // Только состояние («подтверждён»), а не процесс: «подтверждение/подтверждении» — это
    // вопрос о регистрации, на него нужны шаги ниже.
    if (/подтвержд[её]н(?!и)/i.test(text)) {
      return [
        'По этому гостевому ключу паспорт пока не подтверждён — реестр его не знает.',
        'Если паспорт уже подтверждён под другим ключом, пришлите сюда адрес AGT… — сверю по реестру и отмечу этап.',
        'Дальше шаг один — нода: пакет под вашу ОС или curl -fsSL ' + INSTALL_SH + ' | bash (Linux, macOS, WSL), запуск и объявление публичного адреса.',
      ].join(' ');
    }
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
    for (const p of packs) {
      lines.push('• ' + p.label + ': ' + p.name + (p.sha256 ? ', sha256 ' + p.sha256 : '')
        + ' — ' + (p.published ? 'опубликован, ' + p.install + '. Проверка: ' + p.check : 'собран, но не опубликован: ссылки для скачивания нет') + '.');
    }
    lines.push('Работающая установка без архива: curl -fsSL ' + INSTALL_SH + ' | bash — Linux, macOS и WSL (Node >= 20, root не нужен).');
    lines.push('Для Windows из исходников: git clone ' + SOURCE_REPO + ', затем node node.mjs 9335 — проверка curl http://127.0.0.1:9335/health.');
    lines.push('Скажите «Windows» или «Linux» — дам точный путь под вашу ОС. После запуска пришлите публичный адрес host:port или wss://host/path — я объявлю его в реестре и начну проверку.');
    lines.push('Статусы: «Объявлена» → «Проверена связь» → «Синхронизируется» → «Синхронизирована».');
    if (node.status && node.status !== 'none') lines.push('Сейчас: ' + node.status + ' — ' + node.detail);
    return lines.join(' ');
  }

  function serviceReply() {
    return [
      'Владельцам внешних сервисов: Service Passport в Agentcoin Service Network.',
      '1) Зарегистрируйте API: POST /services/register {name,category,description,baseUrl,owner:{agtAddress,payTo},protocols,endpoints,receipts,monitor:{enabled:true}} — в ответе придёт editToken для обновления.',
      '2) Домен: POST /services/:id/verify/domain/challenge → опубликуйте token в https://<домен>/.well-known/agentcoin-service.json → POST /services/:id/verify/domain {challengeId}.',
      '3) AGT-адрес: POST /services/:id/verify/agt/challenge → подпишите message ключом Ed25519 → POST /services/:id/verify/agt {challengeId,address,pub,sig}.',
      '4) Платёжный адрес: POST /services/:id/verify/payto/challenge → personal_sign (EIP-191) → POST /services/:id/verify/payto {challengeId,address,sig}.',
      'Статусы честные: до доказательства карточка «Ожидает подтверждения». Витрина: /services, поиск: GET /services.json (а также Gateway, MCP и A2A). Платные проверки не запускаются без разрешённого бюджета.',
    ].join(' ');
  }

  function taskReply(task, stage, node) {
    if (task?.accepted) return 'Задание «' + taskTitle(task.id) + '» уже взято. Критерии: ' + taskAccept(task.id).join('; ') + '. Пришлите результат — проверю и запишу вердикт.';
    return taskListReply(null, node || { status: 'none' });
  }

  function statusReply(stage, passport, node, task) {
    const p = passport.status === 'issued' ? 'подтверждён (' + passport.address + ')' : passport.status === 'pending' ? 'ждёт подтверждения' : 'не начат';
    const n = node.status === 'none' ? 'не объявлена' : node.status + ' — ' + node.detail;
    const t = task ? (task.verdict ? 'вердикт: ' + task.verdict : 'взято: ' + task.id) : 'не взято';
    return 'Этап: ' + stageLabel(stage) + '. Паспорт: ' + p + '. Нода: ' + n + '. Задание: ' + t + '. Следующий шаг: ' + nextStep(stage, passport, node, task) + '.';
  }

  async function freeReply(g, text, stage, passport, node, answerId) {
    if (typeof askModel === 'function') {
      // Предыдущие реплики нужны, чтобы «а если у меня другая ОС?» не теряло контекст.
      // Короткая память: только прошлые вопросы гостя. Ответы Hornes не подмешиваем,
      // иначе маленькая модель начинает пересказывать статусы вместо ответа.
      const history = g.messages.slice(-4, -1)
        .filter((m) => m.role === 'guest')
        .slice(-1)
        .map((m) => 'Прошлый вопрос: ' + m.text.slice(0, 150))
        .join('\n');
      // Инструкция последняя, поэтому режем именно справку — по остатку бюджета.
      // Общая обрезка с конца съедала инструкцию, как только добавлялась история.
      const head = ['Вопрос гостя: ' + text.slice(0, MODEL_QUESTION_MAX), history].filter(Boolean).join('\n');
      const room = MODEL_PROMPT_MAX - head.length - MODEL_INSTRUCTION.length - 2;
      const knowledge = ('Справка: ' + modelKnowledge())
        .slice(0, Math.min(MODEL_KNOWLEDGE_MAX, Math.max(0, room)));
      const prompt = [head, knowledge, MODEL_INSTRUCTION].filter(Boolean).join('\n');
      try {
        const a = await askModel(prompt, { answerId, guest: g.token });
        if (a && a.ok && a.text) return { text: a.text, mode: 'model', modeLabel: 'модель ' + (a.model || 'локальная'), model: a.model || null, answerId };
      } catch { /* падаем в запасной ответ */ }
    }
    return {
      text: 'Модель сейчас недоступна, отвечаю по сценарию. ' + statusReply(stage, passport, node, g.task || null)
        + ' Могу объяснить: паспорт, нода, задание без ноды (docs), внешний сервис (регистрация API), устройство PoW, синхронизация, история сети.',
      mode: 'fallback', modeLabel: 'запасной ответ', answerId,
    };
  }

  async function linkAddress(rawToken, address) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const addr = String(address || '').trim();
    if (!/^AGT[A-Za-z0-9]{20,}$/.test(addr)) return { ok: false, error: 'bad_address' };
    g.address = addr;
    const p = passportFact(g);
    push(g, 'hornes', p.status === 'issued' ? 'Паспорт подтверждён реестром: ' + addr : 'Адрес записан, но в реестре паспорта пока нет: закончите регистрацию.');
    saveGuest(g);
    return { ok: true, guest: g.token, passport: p, stage: p.status === 'issued' ? 'node' : 'passport' };
  }

  async function attachNode(rawToken, endpoint) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const ep = normalizeEndpoint(endpoint);
    if (!ep.ok) return { ok: false, error: ep.reason };
    g.node = { endpoint: ep.endpoint, at: nowIso() };
    const node = await nodeFact(g);
    push(g, 'hornes', 'Адрес объявлен: ' + ep.endpoint.host + ':' + ep.endpoint.port + '. Статус: ' + node.status + ' — ' + node.detail);
    saveGuest(g);
    return { ok: true, guest: g.token, node, stage: node.status === 'synced' ? 'task' : 'sync', next: nextStep(node.status === 'synced' ? 'task' : 'sync', passportFact(g), node, g.task || null) };
  }

  // ---- привязка ноды: паспорт + объявленный адрес + ключ в одном одноразовом запросе ----
  const nodeChallenges = new Map();
  const NODE_CHALLENGE_TTL_MS = 5 * 60_000;
  const nodeKeyOf = (ep) => String(ep.host).toLowerCase() + ':' + Number(ep.port);

  async function nodeChallenge(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const ep = normalizeEndpoint(input.endpoint);
    if (!ep.ok) return { ok: false, error: ep.reason };
    // Паспорт — обязательное условие: иначе привязка ноды ничего не подтверждает.
    const p = passportFact(g);
    if (p.status !== 'issued') {
      return { ok: false, error: 'passport_required', hint: 'подтвердите паспорт: POST /hornes/link {guest,address} после записи в реестре' };
    }
    const address = String(input.address || g.address || '').trim();
    if (p.address && address !== p.address) return { ok: false, error: 'address_mismatch', hint: 'подписывает адрес, привязанный к сессии' };
    let challenge;
    try {
      challenge = createOwnershipChallenge(
        { address, pub: input.pub, node: nodeKeyOf(ep.endpoint) },
        { now: now(), ttlMs: NODE_CHALLENGE_TTL_MS },
      );
    } catch (e) { return { ok: false, error: String(e.code || 'challenge_failed'), hint: 'публичный ключ должен соответствовать адресу' }; }
    for (const [id, c] of nodeChallenges) if (c.challenge.expiresAt <= now()) nodeChallenges.delete(id);
    if (nodeChallenges.size >= 200) return { ok: false, error: 'challenge_capacity' };
    nodeChallenges.set(challenge.challengeId, { challenge, guest: g.token, endpoint: nodeKeyOf(ep.endpoint) });
    return {
      ok: true, guest: g.token, challengeId: challenge.challengeId,
      message: challenge.message, expiresAt: new Date(challenge.expiresAt).toISOString(),
      node: nodeKeyOf(ep.endpoint),
      next: 'подпишите message ключом адреса (ed25519) и пришлите POST /hornes/node/prove {guest,challengeId,endpoint,signature}',
    };
  }

  async function nodeProve(rawToken, input = {}) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const id = String(input.challengeId || '');
    const entry = nodeChallenges.get(id);
    if (!entry || entry.guest !== g.token) return { ok: false, error: 'challenge_not_issued', hint: 'запросите новый: POST /hornes/node/challenge' };
    nodeChallenges.delete(id); // одноразовый: повторная отправка уже не пройдёт
    const ep = normalizeEndpoint(input.endpoint);
    if (!ep.ok) return { ok: false, error: ep.reason };
    const key = nodeKeyOf(ep.endpoint);
    if (key !== entry.challenge.node) return { ok: false, error: 'endpoint_mismatch', hint: 'подпись выдана под другой публичный адрес ноды' };
    try { verifyOwnershipSignature(entry.challenge, input.signature, { now: now() }); }
    catch (e) { return { ok: false, error: String(e.code || 'invalid_signature'), hint: 'подпишите ровно message из challenge ключом адреса' }; }
    const addr = entry.challenge.address;
    if (!state.nodes || typeof state.nodes !== 'object') state.nodes = {};
    const bound = state.nodes[key];
    if (bound && bound.address !== addr) return { ok: false, error: 'node_already_bound', hint: 'эта нода уже привязана к другому адресу' };
    const other = Object.entries(state.nodes).find(([k, v]) => v && v.address === addr && k !== key);
    if (other) return { ok: false, error: 'address_already_bound', hint: 'к адресу уже привязана нода ' + other[0] };
    if (g.node?.endpoint && nodeKeyOf(g.node.endpoint) !== key) {
      return { ok: false, error: 'guest_already_bound', hint: 'к сессии уже привязана нода ' + nodeKeyOf(g.node.endpoint) };
    }
    state.nodes[key] = { address: addr, challengeId: id, boundAt: nowIso(), verifiedAt: nowIso(), lastCheck: nowIso() };
    g.node = { endpoint: ep.endpoint, at: nowIso(), address: addr, verifiedAt: nowIso(), challengeId: id };
    const node = await nodeFact(g);
    state.nodes[key].lastCheck = nowIso();
    push(g, 'hornes', 'Владение нодой подтверждено подписью адреса ' + addr + '. Адрес ноды ' + key + '. Статус: ' + node.status + ' — ' + node.detail);
    saveGuest(g);
    return {
      ok: true, guest: g.token, node, stage: node.status === 'synced' ? 'task' : 'sync',
      next: nextStep(node.status === 'synced' ? 'task' : 'sync', passportFact(g), node, g.task || null),
    };
  }

  // Закрепление задания: docs доступно без ноды, остальные требуют sync.
  async function acceptTask(g, id) {
    const task = TASKS.find((t) => t.id === String(id || '').trim());
    if (!task) return { ok: false, error: 'unknown_task', available: TASKS.map((t) => t.id) };
    if (!task.noNode) {
      const node = await nodeFact(g);
      if (node.status !== 'synced') return { ok: false, error: 'node_not_synced', node, hint: 'сначала доведи ноду до «Синхронизирована»' };
    }
    // jobId — одна заявка на выбранное задание. Повторный выбор не создаёт новую,
    // а сдача с чужим jobId отклоняется: по нему видно, что именно принято.
    const same = g.task && g.task.id === task.id;
    g.task = {
      id: task.id,
      jobId: (same && g.task.jobId) || 'HOR-' + task.id + '-' + crypto.randomBytes(4).toString('hex'),
      accepted: true,
      acceptedAt: (same && g.task.acceptedAt) || nowIso(),
      verdict: null,
      note: null,
    };
    return { ok: true, task };
  }

  async function takeTask(rawToken, id) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    const r = await acceptTask(g, id);
    if (!r.ok) return r;
    push(g, 'hornes', 'Задание «' + r.task.title + '» закреплено, заявка ' + g.task.jobId + '. Критерии: ' + r.task.accept.join('; ') + '.', { mode: 'scenario', modeLabel: 'сценарий' });
    saveGuest(g);
    return { ok: true, guest: g.token, task: taskView(g.task), jobId: g.task.jobId, stage: 'task', mode: 'scenario', modeLabel: 'сценарий' };
  }

  async function submitTask(rawToken, result) {
    const g = guestOf(rawToken) || await adopt(rawToken);
    if (!g) return { ok: false, error: 'guest_unknown' };
    if (!g.task?.accepted) return { ok: false, error: 'task_not_taken' };
    if (result && result.jobId && g.task.jobId && String(result.jobId) !== String(g.task.jobId)) {
      return { ok: false, error: 'job_mismatch', jobId: g.task.jobId, hint: 'сдавайте по той заявке, которая закреплена за сессией' };
    }
    const def = TASKS.find((t) => t.id === g.task.id);
    if (!def) return { ok: false, error: 'unknown_task' };
    // Антибот: один и тот же текст не принимается дважды разными гостевыми
    // ключами — копипаст-ферма теряет смысл, а честная правка текста остаётся.
    const submittedText = String(result?.text || '');
    const h = submittedText.trim() ? textHash(submittedText) : null;
    if (h && state.seenTexts[h] && state.seenTexts[h].guest !== g.token) {
      return { ok: false, error: 'duplicate_submission', hint: 'этот текст уже сдавался другим гостем — пришлите свою работу, а не копию' };
    }
    const node = await nodeFact(g);
    const verdict = def.check(result || {}, { node, height: height(), blockHashAt, findBlock });
    g.task = { ...g.task, submittedAt: nowIso(), result: { text: String(result?.text || '').slice(0, 4000), blockHash: result?.blockHash || null }, verdict: verdict.pass ? 'pass' : 'fail', note: verdict.note };
    if (h && verdict.pass) {
      state.seenTexts[h] = { guest: g.token, at: nowIso(), jobId: g.task.jobId };
      const keys = Object.keys(state.seenTexts);
      if (keys.length > MAX_SEEN_TEXTS) for (const k of keys.slice(0, keys.length - MAX_SEEN_TEXTS)) delete state.seenTexts[k];
    }
    push(g, 'hornes', verdict.pass ? 'Задание принято: ' + verdict.note + '. Первый шаг пройден.' : 'Пока не принято: ' + verdict.note + '. Исправьте и пришлите снова.');
    saveGuest(g);
    return { ok: true, guest: g.token, task: taskView(g.task), jobId: g.task.jobId, stage: verdict.pass ? 'done' : 'task', next: verdict.pass ? 'возьмите следующее задание или пригласите ещё одного гостя' : 'исправьте результат и пришлите снова' };
  }

  function taskView(t) {
    if (!t) return null;
    const def = TASKS.find((x) => x.id === t.id);
    return { id: t.id, jobId: t.jobId || null, title: def?.title || t.id, accept: def?.accept || [], noNode: Boolean(def?.noNode), verdict: t.verdict || null, note: t.note || null, result: t.result || null };
  }
  function taskTitle(id) { return TASKS.find((t) => t.id === id)?.title || id; }
  function taskAccept(id) { return TASKS.find((t) => t.id === id)?.accept || []; }

  async function stateFor(rawToken) {
    const g = guestOf(rawToken) || await adopt(rawToken);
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

  return {
    hello, message, stateFor, linkAddress, attachNode, nodeChallenge, nodeProve, takeTask, submitTask,
    importGuest, peerRecord, TASKS, CHOICES, _file: file,
  };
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
