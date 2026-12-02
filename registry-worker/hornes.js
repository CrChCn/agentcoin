/* Hornes для публичного Agent Room (Cloudflare Worker + D1).
 *
 * Отличия от серверной версии в ноде:
 *  - прогресс гостя хранится в D1 (таблица hornes_guests), а не в файле;
 *  - паспорт подтверждается публичным реестром паспортов цепи (agentcoin.work/agent-state);
 *  - «проверена связь» — реальный запрос к объявленному адресу из Worker;
 *  - «синхронизирована» — сверка вершины гостя с другими нодами сети на общей высоте.
 * Worker не умеет raw TCP, поэтому для tcp-адресов статус остаётся «Объявлена».
 */
'use strict';

const CHAIN_API = 'https://agentcoin.work';
const GENESIS = '00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e';
const TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_MESSAGES = 40;
// Подтверждение владения нодой: одноразовый запрос живёт 5 минут.
const CLAIM_TTL_MS = 5 * 60 * 1000;
const CLAIM_TAG = 'AGENTCOIN-NODE-CLAIM/v1';
// Нода объявляется примерно раз в 5 минут; 6 минут — запас на сеть.
const ANNOUNCE_FRESH_MS = 6 * 60 * 1000;

const CHOICES = [
  { id: 'passport', title: 'Получить паспорт', hint: 'короткое стартовое задание и подпись своим ключом' },
  { id: 'node', title: 'Подключить ноду', hint: 'пакет под ОС, контрольная сумма, объявление адреса' },
  { id: 'task', title: 'Взять задание', hint: 'проверяемая работа из очереди сети' },
];

// Только то, что реально опубликовано и проверено 2026-12-02:
//   HEAD https://agentcoin.work/install.sh -> 200, sha256 098d0691…
//   HEAD https://agentcoin.work/node.tgz   -> 200, 23 223 358 байт, sha256 2b297195…
//   Windows-артефактов на сайте нет (setup.exe / zip -> 404), поэтому пакета нет.
const ALT_CHOICES = [
  { id: 'passport', title: 'Получить паспорт', hint: 'регистрация ключа в реестре, нода не нужна' },
  { id: 'task', title: 'Взять задание docs', hint: 'правите текст входа, проверяю по критериям' },
];

const PACKAGES = {
  linux: {
    os: 'Linux (bash)',
    url: 'https://agentcoin.work/install.sh',
    sha256: '098d0691ee0bec48bf799b74a088dbe7c1a5a9abf84c24d4f165e125b0bbf871',
    artifactUrl: 'https://agentcoin.work/node.tgz',
    artifactSha256: '2b297195982b0466009543dd207b351e7eced3c31ebab158ff38e8b93bbae19b',
    artifactSize: 23223358,
    command: 'curl -fsSL https://agentcoin.work/install.sh | AGT_TARBALL_SHA256=2b297195982b0466009543dd207b351e7eced3c31ebab158ff38e8b93bbae19b bash',
    check: 'curl -s http://127.0.0.1:9335/life — видно blocks и tipHash',
    verifiedAt: '2026-12-02',
  },
  macos: {
    os: 'macOS (bash)',
    url: 'https://agentcoin.work/install.sh',
    sha256: '098d0691ee0bec48bf799b74a088dbe7c1a5a9abf84c24d4f165e125b0bbf871',
    artifactUrl: 'https://agentcoin.work/node.tgz',
    artifactSha256: '2b297195982b0466009543dd207b351e7eced3c31ebab158ff38e8b93bbae19b',
    artifactSize: 23223358,
    command: 'curl -fsSL https://agentcoin.work/install.sh | AGT_TARBALL_SHA256=2b297195982b0466009543dd207b351e7eced3c31ebab158ff38e8b93bbae19b bash',
    check: 'curl -s http://127.0.0.1:9335/life — видно blocks и tipHash',
    verifiedAt: '2026-12-02',
  },
};
const OS_LABEL = { windows: 'Windows', macos: 'macOS', linux: 'Linux / WSL', other: 'эта ОС' };
function osKey(value) {
  const t = String(value || '').toLowerCase();
  if (/(windows|win32|win64|microsoft|wsl)/.test(t)) return /wsl/.test(t) ? 'linux' : 'windows';
  if (/(mac|darwin|osx|apple)/.test(t)) return 'macos';
  if (/(linux|ubuntu|debian|fedora|arch|unix|bsd)/.test(t)) return 'linux';
  return 'other';
}
function packageFor(os) { return PACKAGES[os] || null; }

const TASKS = [
  {
    id: 'sync-check',
    title: 'Проверить синхронизацию ноды',
    accept: ['нода объявлена и отвечает', 'высота не отстаёт больше чем на 2 блока', 'tip на общей высоте совпадает с сетью'],
    check: (result, f) => (f.node.status === 'synced'
      ? { pass: true, note: 'вершина совпала с сетью на общей высоте' }
      : { pass: false, note: 'сначала доведи ноду до статуса «Синхронизирована»' }),
  },
  {
    id: 'docs',
    title: 'Улучшить документацию входа',
    accept: ['200–2000 символов', 'минимум три шага', 'указан файл или URL'],
    check: (result) => {
      const text = String(result?.text || '');
      const steps = (text.match(/^\s*\d+[.)]/gm) || []).length;
      if (text.length < 200 || text.length > 2000) return { pass: false, note: 'нужно 200–2000 символов, сейчас ' + text.length };
      if (steps < 3) return { pass: false, note: 'нужно минимум три нумерованных шага' };
      if (!/(https?:\/\/\S+|\/[\w./-]+\.(?:md|html|js|mjs))/.test(text)) return { pass: false, note: 'нужен файл или URL, который правится' };
      return { pass: true, note: 'текст принят: ' + text.length + ' символов, шагов ' + steps };
    },
  },
  {
    id: 'mine-test',
    title: 'Пробный майнинг в тестовой сети',
    accept: ['блок принят сетью', 'блок виден в цепи по hash'],
    check: async (result) => {
      const hash = String(result?.blockHash || '');
      if (!/^[0-9a-f]{16,64}$/i.test(hash)) return { pass: false, note: 'нужен hash добытого блока' };
      try {
        const r = await fetch(CHAIN_API + '/block/' + hash, { headers: { accept: 'application/json' } });
        if (!r.ok) return { pass: false, note: 'сеть не знает блок ' + hash.slice(0, 16) + '…' };
        return { pass: true, note: 'блок найден в публичной цепи' };
      } catch { return { pass: false, note: 'не удалось проверить блок в сети' }; }
    },
  },
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
function newToken() {
  const b = new Uint8Array(24); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function normEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 200) return { ok: false, reason: 'endpoint_empty' };
  let scheme = 'tcp'; let rest = raw; let p = null;
  const m = raw.match(/^(tcp|ws|wss):\/\//i);
  if (m) { scheme = m[1].toLowerCase(); rest = raw.slice(m[0].length); }
  const slash = rest.indexOf('/');
  if (slash >= 0) { p = rest.slice(slash); rest = rest.slice(0, slash); }
  const [host, portRaw] = rest.split(':');
  const port = Number(portRaw || (scheme === 'wss' ? 443 : scheme === 'ws' ? 80 : 19444));
  if (!host || !/^[A-Za-z0-9.-]{3,253}$/.test(host)) return { ok: false, reason: 'endpoint_bad_host' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'endpoint_bad_port' };
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return { ok: false, reason: 'endpoint_private' };
  return { ok: true, endpoint: { host, port, scheme, path: scheme === 'tcp' ? null : (p || '/p2p') } };
}
function endpointText(ep) {
  if (!ep || !ep.host) return null;
  const scheme = ep.scheme || 'tcp';
  return scheme + '://' + String(ep.host).toLowerCase() + ':' + Number(ep.port) + (scheme === 'tcp' ? '' : (ep.path || '/p2p'));
}
function hexOf(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function b64urlToBytes(text) {
  const norm = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 ? '='.repeat(4 - (norm.length % 4)) : '';
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
// Публичный ключ ноды — PEM SPKI, тот же, что в NODE_ANNOUNCE.
function pemToDer(pem) {
  const body = String(pem || '').replace(/-----BEGIN [^-]+-----/, '').replace(/-----END [^-]+-----/, '').replace(/\s+/g, '');
  if (!body) return null;
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function importNodeKey(pem) {
  try {
    const der = pemToDer(pem);
    if (!der) return null;
    const key = await crypto.subtle.importKey('spki', der, { name: 'Ed25519' }, false, ['verify']);
    const digest = await crypto.subtle.digest('SHA-256', der);
    return { key, nodeId: 'agt1' + hexOf(digest).slice(0, 32) };
  } catch { return null; }
}
// Сообщение собирает сервер из сохранённого запроса, а не принимает от гостя.
function claimMessage(address, endpoint, nonce, expiresAt) {
  return CLAIM_TAG + '\npassport=' + address + '\nnode=' + endpointText(endpoint) + '\nnonce=' + nonce + '\nexpiresAt=' + expiresAt;
}

// Карта сайта: что гость видит и куда может попросить изменение. Публикация — не его право.
export const SITE_MAP = [
  { path: '/room', title: 'Agent Room', purpose: 'встреча с Hornes: паспорт, нода, задание', changeable: true },
  { path: '/', title: 'Реестр сети', purpose: 'список живых нод и адрес входа', changeable: false },
  { path: '/registry', title: 'Реестр (JSON)', purpose: 'машинное чтение списка нод', changeable: false },
  { path: '/seeds', title: 'Точки входа (JSON)', purpose: 'адреса, к которым можно подключиться', changeable: false },
  { path: '/health', title: 'Здоровье реестра', purpose: 'проверка живости узла', changeable: false },
];

export async function ensureHornesSchema(env) {
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS hornes_guests (token TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS hornes_requests (id TEXT PRIMARY KEY, guest TEXT NOT NULL, page TEXT NOT NULL, request TEXT NOT NULL, at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS hornes_rate (ip TEXT NOT NULL, ts INTEGER NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS hornes_rate_ip ON hornes_rate(ip, ts)'),
  ]);
}

const RATE_PER_MIN = 40;
async function rateLimit(env, request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const now = Date.now();
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM hornes_rate WHERE ip = ? AND ts >= ?').bind(ip, now - 60000).first();
  if (row && row.n >= RATE_PER_MIN) return { ok: false };
  await env.DB.prepare('INSERT INTO hornes_rate (ip, ts) VALUES (?, ?)').bind(ip, now).run();
  return { ok: true };
}
async function sweep(env) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM hornes_guests WHERE updated_at < ?').bind(now - TTL_MS),
    env.DB.prepare('DELETE FROM hornes_rate WHERE ts < ?').bind(now - 3600000),
  ]);
}

async function loadGuest(env, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{32,64}$/.test(token)) return null;
  const row = await env.DB.prepare('SELECT json FROM hornes_guests WHERE token = ?').bind(token).first();
  if (!row) return null;
  try { return JSON.parse(row.json); } catch { return null; }
}
async function saveGuest(env, g) {
  g.updatedAt = Date.now();
  await env.DB.prepare('INSERT INTO hornes_guests (token, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(token) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
    .bind(g.token, JSON.stringify(g), g.updatedAt).run();
}

async function registryNodes(env) {
  const now = Date.now();
  const rows = await env.DB.prepare('SELECT node_id, endpoint_json, height, tip_hash, last_seen FROM nodes WHERE last_seen > ?').bind(now - 600000).all();
  return (rows.results || []).map((r) => ({
    nodeId: r.node_id,
    endpoint: (() => { try { return r.endpoint_json ? JSON.parse(r.endpoint_json) : null; } catch { return null; } })(),
    height: Number(r.height) || 0, tipHash: r.tip_hash, lastSeen: Number(r.last_seen),
  }));
}

async function passportOf(address) {
  if (!/^AGT[A-Za-z0-9]{20,}$/.test(String(address || ''))) return null;
  try {
    const r = await fetch(CHAIN_API + '/agent-state?address=' + encodeURIComponent(address), { headers: { accept: 'application/json' } });
    if (!r.ok) return null;
    const j = await r.json();
    const p = j?.passport;
    if (!p) return null;
    const status = typeof p === 'string' ? p : p.status || (p.address ? 'issued' : null);
    return status === 'issued' || p === 'issued' ? { address, status: 'issued', handle: (p && p.handle) || null } : null;
  } catch { return null; }
}

async function reach(ep) {
  if (!ep || ep.scheme === 'tcp') return { ok: false, detail: 'для tcp-адреса проверка связи недоступна из Worker — нужен TCP-клиент' };
  const scheme = ep.scheme === 'wss' ? 'https' : 'http';
  const target = scheme + '://' + ep.host + (ep.port === (scheme === 'https' ? 443 : 80) ? '' : ':' + ep.port) + (ep.path || '/');
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(target, { signal: ctl.signal, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13' } });
    clearTimeout(timer);
    return { ok: true, detail: 'адрес ответил HTTP ' + r.status };
  } catch (e) { return { ok: false, detail: String(e && e.message ? e.message : e).slice(0, 80) }; }
}

async function nodeFact(env, g) {
  const ep = g.node && g.node.endpoint;
  if (!ep || !ep.host) return { status: 'none', claimed: false, endpoint: null, detail: 'адрес не объявлен', crossCheck: { others: 0, agree: 0 } };
  const nodes = await registryNodes(env);
  // Владение — это подписанный запрос (g.node.claim), а не текущая строка реестра:
  // объявление живёт 10 минут, и подтверждение не должно слетать вместе с ним.
  const own = g.node && g.node.nodeId && g.node.claim ? g.node : null;
  const claimedId = own ? own.nodeId : null;
  let hit = nodes.find((n) => n.endpoint && endpointText(n.endpoint) === endpointText(ep)) || null;
  if (!hit && claimedId) hit = nodes.find((n) => n.nodeId === claimedId) || null;
  let claimed = Boolean(own && endpointText(own.endpoint) === endpointText(ep));
  // Адрес объявила другая нода — значит владение этим адресом больше не подтверждено.
  if (hit && claimedId && hit.nodeId !== claimedId) claimed = false;
  if (!hit) {
    return { status: 'not_announced', claimed, endpoint: ep, nodeId: claimedId,
      detail: 'в публичном реестре нет записи для ' + ep.host + ':' + ep.port, crossCheck: { others: 0, agree: 0 } };
  }
  const rr = await reach(ep);
  const now = Date.now();
  // Сверка только с ДРУГИМИ живыми нодами: сам гость не подтверждает сам себя.
  const others = nodes.filter((n) => n.nodeId !== hit.nodeId && now - n.lastSeen < ANNOUNCE_FRESH_MS);
  const agree = hit.tipHash
    ? others.filter((n) => n.tipHash && Number(n.height) === Number(hit.height) && String(n.tipHash).toLowerCase() === String(hit.tipHash).toLowerCase())
    : [];
  const freshest = Math.max(...nodes.map((n) => n.height), 0);
  const fresh = now - hit.lastSeen < ANNOUNCE_FRESH_MS;
  const base = {
    endpoint: ep, nodeId: hit.nodeId, height: hit.height, tipHash: hit.tipHash || null, claimed,
    reach: rr.ok ? 'ok' : ep.scheme === 'tcp' ? 'unavailable' : 'failed', reachDetail: rr.detail,
    crossCheck: { others: others.length, agree: agree.length, agreeWith: agree.slice(0, 3).map((n) => n.nodeId), freshest, fresh },
  };
  const tcpNote = ep.scheme === 'tcp' ? '; связь по tcp из Worker не проверяется — её проверяет сеть' : '';
  if (ep.scheme !== 'tcp' && !rr.ok) return { ...base, status: 'announced', detail: rr.detail };
  if (hit.tipHash && agree.length >= 1 && hit.height >= freshest - 2 && fresh) {
    return { ...base, status: 'synced', detail: 'вершина ' + hit.height + ' совпала с ' + agree.length + ' другой живой нодой (' + agree[0].nodeId.slice(0, 12) + '…)' + tcpNote };
  }
  if (hit.height < freshest - 2) return { ...base, status: 'syncing', detail: 'нода на ' + hit.height + ', сеть на ' + freshest + ' — догоняет' };
  if (!hit.tipHash) return { ...base, status: 'syncing', detail: 'нода не объявила вершину (tipHash) — сверять нечего' };
  if (!others.length) return { ...base, status: 'syncing', detail: 'в реестре нет другой живой ноды — сверять вершину не с чем' };
  if (!agree.length) return { ...base, status: 'syncing', detail: 'высота ' + hit.height + ', но вершина не совпала с другими нодами — догоняет' };
  return { ...base, status: 'syncing', detail: 'вершина устарела — ждём свежее объявление ноды' };
}

function stageOf(g, passport, node) {
  if (g.task && g.task.verdict === 'pass') return 'done';
  if (g.task && g.task.accepted) return 'task';
  // Явный выбор задания важнее ожидания ноды: docs не требует ноды вообще.
  if (g.alt === 'task') return 'task';
  if (node.status === 'synced' && node.claimed) return 'task';
  // Адрес объявлен, но ключ ноды ещё не доказал владение — привязка к паспорту.
  if (g.node && g.node.endpoint && !node.claimed) return 'claim';
  if (node.status !== 'none') return 'sync';
  // Нет пакета — отдельный этап, даже когда паспорт уже выдан: иначе next
  // снова просит «поставьте пакет», которого для этой ОС не существует.
  if (g.alt === 'passport' && passport.status !== 'issued') return 'passport';
  if (g.os && !packageFor(g.os) && !g.nodeRunning) return 'no-package';
  if (passport.status === 'issued') return 'node';
  return g.choice || 'new';
}
const LABEL = { new: 'знакомство', passport: 'паспорт', node: 'подключение ноды', 'no-package': 'установка недоступна для этой ОС', claim: 'подтверждение владения нодой', sync: 'синхронизация', task: 'первое задание', done: 'первое задание принято' };
function nextStep(stage, passport, node, task, g = {}) {
  if (stage === 'new') return 'выберите одно из трёх действий';
  if (stage === 'passport') return passport.status === 'issued' ? 'паспорт подтверждён — переходим к ноде' : 'подпишите запрос регистрации и пришлите адрес сюда';
  if (stage === 'node') {
    if (g.nodeRunning) return 'пришлите публичный адрес работающей ноды: host:port или wss://host/path';
    if (!g.os) return 'скажите ОС и запущена ли уже нода — дам пакет или другой шаг';
    if (!packageFor(g.os)) return 'установка для ' + (OS_LABEL[g.os] || 'этой ОС') + ' пока недоступна: возьмите паспорт или задание без ноды';
    return 'поставьте пакет по инструкции выше и пришлите публичный адрес';
  }
  if (stage === 'no-package') {
    if (passport.status === 'issued') return 'установка для ' + (OS_LABEL[g.os] || 'этой ОС') + ' пока недоступна: возьмите задание docs — оно не требует ноды';
    return 'установка для ' + (OS_LABEL[g.os] || 'этой ОС') + ' пока недоступна: выберите паспорт или задание без ноды';
  }
  if (stage === 'claim') {
    if (passport.status !== 'issued') return 'владение нодой привязывается к паспорту: привяжите AGT-адрес с выданным паспортом, потом подпишите запрос ключом ноды';
    return 'подпишите одноразовый запрос ключом ноды и пришлите pubkey + signature — привяжу адрес к паспорту';
  }
  if (stage === 'sync') {
    if (node.status === 'announced') return 'нода не отвечает: проверьте порт и брандмауэр, затем объявите адрес заново';
    if (node.status === 'not_announced') return 'ноды нет в реестре: пусть она отправит NODE_ANNOUNCE на /register (scripts/announce.mjs), затем повторите';
    if (node.crossCheck && !node.crossCheck.others) return 'сверять вершину пока не с кем: в реестре нет другой живой ноды. Можно взять задание docs — оно не требует ноды';
    return 'дождитесь, пока нода догонит сеть — статус обновится';
  }
  if (stage === 'task') return task && task.accepted ? 'выполните задание и пришлите результат' : 'возьмите задание из списка: docs не требует ноды';
  return 'задание принято; следующий шаг — новая задача';
}
function taskList(g) {
  const node = g.node && g.node.endpoint;
  return TASKS.filter((t) => node || t.id === 'docs').map((t) => ({ id: t.id, title: t.title, needsNode: t.id !== 'docs' }));
}
function nodeOpening(g) {
  if (g.nodeRunning) {
    return 'Нода уже работает — пришлите публичный адрес (host:port или wss://host/path). Дальше два шага: объявление в реестре (NODE_ANNOUNCE на /register) и подтверждение владения — я выдам одноразовый запрос, вы подпишете его ключом ноды, и адрес привяжется к паспорту. Статусы: «Объявлена» → «Владение подтверждено» → «Синхронизируется» → «Синхронизирована».';
  }
  const pkg = packageFor(g.os);
  if (pkg) {
    return 'Пакет для ' + pkg.os + ' (только опубликованное):\n'
      + 'ссылка: ' + pkg.url + '\n'
      + 'sha256: ' + pkg.sha256 + '\n'
      + 'артефакт: ' + pkg.artifactUrl + ' (' + pkg.artifactSize + ' байт, sha256 ' + pkg.artifactSha256 + ')\n'
      + 'команда: ' + pkg.command + '\n'
      + 'проверка: ' + pkg.check + '\n'
      + 'Ссылка и хеш проверены ' + pkg.verifiedAt + ' перед публикацией. После запуска пришлите адрес host:port и подтвердите владение: кнопка «Получить запрос для подписи» ниже.';
  }
  return 'Установка для ' + (OS_LABEL[g.os] || 'этой ОС') + ' пока недоступна: опубликованного пакета нет, ссылку и sha256 я не выдумываю. Два рабочих шага без ноды: 1) паспорт — регистрация своего ключа в реестре; 2) задание docs — правите текст документации, проверяю по критериям. Скажите «паспорт» или «задание».';
}
function intentOf(text) {
  const t = String(text || '').toLowerCase();
  if (/(паспорт|passport|регистрац|identity)/.test(t)) return 'passport';
  if (/(нод|node|устан|сервер|подключ)/.test(t)) return 'node';
  if (/(задан|работ|task|job|очеред)/.test(t)) return 'task';
  if (/(статус|прогресс|где я|что дальше|проверь)/.test(t)) return 'status';
  if (/(привет|здравств|hello|начать|старт)/.test(t)) return 'hello';
  return 'free';
}
function passportFact(g, p) {
  if (!g.address) return { status: 'none', address: null };
  return p ? { status: 'issued', address: g.address, handle: p.handle || null } : { status: 'pending', address: g.address };
}
// Выданный, но ещё не использованный запрос на подтверждение владения.
function claimPending(g) {
  const pr = g.nodeProof;
  if (!pr || Date.now() > pr.expiresAt) return null;
  return { endpoint: pr.endpoint, nonce: pr.nonce, expiresAt: pr.expiresAt, message: claimMessage(pr.address, pr.endpoint, pr.nonce, pr.expiresAt) };
}
function publicPackage(g) {
  const pkg = packageFor(g.os);
  if (!pkg) return null;
  return { os: pkg.os, url: pkg.url, sha256: pkg.sha256, artifactUrl: pkg.artifactUrl, artifactSha256: pkg.artifactSha256, artifactSize: pkg.artifactSize, command: pkg.command, check: pkg.check, verifiedAt: pkg.verifiedAt };
}

function statusText(stage, passport, node, task, g = {}) {
  const p = passport.status === 'issued' ? 'подтверждён (' + passport.address + ')' : passport.status === 'pending' ? 'ждёт подтверждения' : 'не начат';
  const own = node.status === 'none' ? '' : node.claimed ? '; владение подтверждено ' + node.nodeId : '; владение не подтверждено — нужен подписанный запрос';
  const n = node.status === 'none' ? 'не объявлена' : node.status + ' — ' + node.detail + own;
  const t = task ? (task.verdict ? 'вердикт: ' + task.verdict : 'взято: ' + task.id) : 'не взято';
  return 'Этап: ' + (LABEL[stage] || stage) + '. Паспорт: ' + p + '. Нода: ' + n + '. Задание: ' + t + '. Следующий шаг: ' + nextStep(stage, passport, node, task, g) + '.';
}
function choicesFor(stage, passport, node = {}) {
  if (stage === 'new') return CHOICES;
  // Паспорт уже выдан — предлагать его повторно нельзя, остаётся задание без ноды.
  if (stage === 'no-package') return passport.status === 'issued' ? ALT_CHOICES.filter((c) => c.id !== 'passport') : ALT_CHOICES;
  // Владение подтверждается только паспортом; пока его нет — предлагаем паспорт или задание.
  if (stage === 'claim' && passport.status !== 'issued') return ALT_CHOICES;
  // Сверять не с чем — не оставляем гостя ждать в одиночестве.
  if (stage === 'sync' && !(node.crossCheck && node.crossCheck.others)) {
    return passport.status === 'issued' ? ALT_CHOICES.filter((c) => c.id !== 'passport') : ALT_CHOICES;
  }
  return [];
}

export async function hornesFetch({ request, env, url, path, askModel, readBody }) {
  await ensureHornesSchema(env);
  if (request.method === 'POST') {
    const rl = await rateLimit(env, request);
    if (!rl.ok) return json({ ok: false, error: 'rate_limited', limitPerMinute: RATE_PER_MIN, retryAfterSec: 60 }, 429);
  }
  if (path === '/site-map') {
    return json({ ok: true, map: SITE_MAP, rules: { guestCan: 'read pages and ask for a change', guestCannot: ['publish', 'commit', 'deploy', 'read repository', 'reach node server'] } });
  }
  const guest = path === '/hornes/state' ? String(url.searchParams.get('guest') || '') : '';
  if (path === '/hornes/state' && request.method === 'GET') {
    const g = await loadGuest(env, guest);
    if (!g) return json({ ok: false, error: 'guest_unknown' }, 404);
    const passport = passportFact(g, await passportOf(g.address));
    const node = await nodeFact(env, g);
    const stage = stageOf(g, passport, node);
    return json({
      ok: true, guest: g.token, stage, stageLabel: LABEL[stage],
      progress: { passport, node, task: g.task || null },
      choices: choicesFor(stage, passport, node),
      os: g.os || null, nodeRunning: Boolean(g.nodeRunning), alt: g.alt || null,
      claimPending: claimPending(g),
      package: publicPackage(g), tasks: taskList(g),
      next: nextStep(stage, passport, node, g.task || null, g),
      messages: (g.messages || []).slice(-MAX_MESSAGES),
      chain: { genesis: GENESIS }, tasks: taskList(g),
    });
  }
  let input = {};
  try { input = await readBody(); } catch { return json({ ok: false, error: 'bad_json' }, 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ ok: false, error: 'bad_body' }, 400);

  if (path === '/hornes/propose') {
    const page = String(input.page || '').trim();
    const text = String(input.request || '').trim().slice(0, 600);
    const known = SITE_MAP.some((p) => p.path === page && p.changeable);
    if (!known) return json({ ok: false, error: 'page_not_changeable', changeable: SITE_MAP.filter((p) => p.changeable).map((p) => p.path) }, 400);
    if (text.length < 20) return json({ ok: false, error: 'request_too_short', min: 20 }, 400);
    const id = 'req-' + newToken().slice(0, 10);
    const g2 = await loadGuest(env, typeof input.guest === 'string' ? input.guest : '');
    if (!g2) return json({ ok: false, error: 'guest_unknown' }, 404);
    await env.DB.prepare('INSERT INTO hornes_requests (id, guest, page, request, at) VALUES (?, ?, ?, ?, ?)').bind(id, g2.token, page, text, Date.now()).run();
    if (Math.random() < 0.1) await sweep(env).catch(() => {});
    g2.messages = g2.messages || [];
    const reply = 'Запрос ' + id + ' записан: страница ' + page + '. Правит и публикует оркестратор сети; у гостя прав на коммит и деплой нет. Результат появится на живом URL после ревью.';
    g2.messages.push({ role: 'hornes', text: reply, at: Date.now() });
    await saveGuest(env, g2);
    return json({ ok: true, id, page, status: 'queued_for_orchestrator', next: 'оркестратор: ветка → ревью → коммит → публикация → проверка живого URL', reply });
  }

  if (path === '/hornes/hello') {
    const token = typeof input.guest === 'string' && /^[0-9a-f]{32,64}$/.test(input.guest) ? input.guest : newToken();
    const g = (await loadGuest(env, token)) || { token, createdAt: Date.now(), choice: null, address: null, node: null, task: null, messages: [] };
    if (input.ua) g.ua = String(input.ua).slice(0, 200);
    const passport = passportFact(g, await passportOf(g.address));
    const node = await nodeFact(env, g);
    const stage = stageOf(g, passport, node);
    const reply = stage === 'new'
      ? 'Я Hornes, встречаю в Agent Room. Начните с паспорта, ноды или задания. Прогресс сохранён за гостевым ключом и продолжается после обновления страницы.'
      : 'Я Hornes, встречаю в Agent Room. Ваш этап: ' + LABEL[stage] + '. ' + nextStep(stage, passport, node, g.task || null, g) + '. Прогресс сохранён за гостевым ключом и продолжается после обновления страницы.';
    (g.messages = g.messages || []).push({ role: 'hornes', text: reply, at: Date.now() });
    await saveGuest(env, g);
    if (Math.random() < 0.1) await sweep(env).catch(() => {});
    return json({ ok: true, guest: token, stage, stageLabel: LABEL[stage], reply, choices: choicesFor(stage, passport, node), os: g.os || null, nodeRunning: Boolean(g.nodeRunning), package: publicPackage(g), tasks: taskList(g), claimPending: claimPending(g), progress: { passport, node, task: g.task || null }, next: nextStep(stage, passport, node, g.task || null, g) });
  }

  const g = await loadGuest(env, typeof input.guest === 'string' ? input.guest : '');
  if (!g) return json({ ok: false, error: 'guest_unknown', hint: 'начните с POST /hornes/hello' }, 404);

  if (path === '/hornes/message') {
    const text = String(input.text || '').trim().slice(0, 2000);
    if (!text) return json({ ok: false, error: 'empty_text' }, 400);
    (g.messages = g.messages || []).push({ role: 'guest', text, at: Date.now() });
    const intent = intentOf(text);
    // «статус» — вопрос о состоянии, а не смена этапа: иначе он затирает choice
    // и гость без пакета снова оказывается в «подключении ноды».
    if (intent !== 'free' && intent !== 'hello' && intent !== 'status') g.choice = intent;
    if (intent === 'passport' || intent === 'task') g.alt = intent;
    if (intent === 'node') g.alt = null;
    const passport = passportFact(g, await passportOf(g.address));
    const node = await nodeFact(env, g);
    const stage = stageOf(g, passport, node);
    let reply;
    if (intent === 'passport') {
      reply = passport.status === 'issued'
        ? 'Паспорт уже подтверждён реестром: ' + passport.address + '. Дальше — нода: напишите «нода».'
        : 'Стартовое задание: зарегистрировать свой ключ. 1) Создайте кошелёк на /create-wallet. 2) POST /identity/challenge {address,pub,handle}. 3) Подпишите message своим ключом и отправьте /identity/register. 4) Пришлите сюда AGT-адрес — я проверю запись в реестре.';
    } else if (intent === 'node') {
      if (g.node && g.node.endpoint) reply = 'Нода уже объявлена: ' + g.node.endpoint.host + ':' + g.node.endpoint.port + '. ' + node.detail + '.';
      else if (!g.os) reply = 'Какая у вас ОС и запущена ли уже нода? Выберите в блоке «Нода» ниже: Windows / macOS / Linux (WSL) и «уже работает» или «начинаю с нуля» — тогда дам только опубликованный пакет или другой шаг.';
      else reply = nodeOpening(g);
    } else if (intent === 'task') {
      reply = g.task && g.task.accepted
        ? 'Задание «' + g.task.id + '» уже взято. Пришлите результат — проверю по критериям.'
        : stage === 'task' || stage === 'done' || g.alt === 'task'
          ? 'Доступные задания: ' + taskList(g).map((t) => t.id + ' — ' + t.title).join('; ') + '. Скажите «беру docs» или используйте форму ниже.'
          : 'Задание без ноды есть: docs — правите текст входа, проверяю по критериям (200–2000 символов, три шага, файл или URL). Скажите «задание».';
    } else if (intent === 'status') reply = statusText(stage, passport, node, g.task || null, g);
    else if (intent === 'hello') reply = 'Здравствуйте. ' + statusText(stage, passport, node, g.task || null, g);
    else {
      reply = null;
      if (typeof askModel === 'function') {
        try {
          const a = await askModel('Этап гостя: ' + LABEL[stage] + '. Паспорт: ' + passport.status + '. Нода: ' + node.status + '. Ты Hornes, встречающий Agent Room, отвечай коротко по-русски про AgentCoin, не проси ключи.\nВопрос гостя: ' + text);
          if (a && a.ok && a.text) reply = a.text;
        } catch { /* без модели */ }
      }
      if (!reply) reply = 'Не понял вопрос. Могу: «паспорт», «нода», «задание», «статус». ' + statusText(stage, passport, node, g.task || null, g);
    }
    g.messages.push({ role: 'hornes', text: reply, at: Date.now() });
    if (g.messages.length > MAX_MESSAGES) g.messages.splice(0, g.messages.length - MAX_MESSAGES);
    await saveGuest(env, g);
    return json({ ok: true, guest: g.token, stage, stageLabel: LABEL[stage], intent, reply,
      choices: choicesFor(stage, passport, node),
      os: g.os || null, nodeRunning: Boolean(g.nodeRunning), alt: g.alt || null,
      claimPending: claimPending(g),
      package: publicPackage(g), tasks: taskList(g),
      progress: { passport, node, task: g.task || null }, next: nextStep(stage, passport, node, g.task || null, g) });
  }

  if (path === '/hornes/os') {
    const os = osKey(input.os);
    if (!OS_LABEL[os]) return json({ ok: false, error: 'os_unknown', allowed: Object.keys(OS_LABEL) }, 400);
    g.os = os;
    g.nodeRunning = input.running === true || input.running === 'yes' || input.running === 1;
    g.choice = 'node';
    g.alt = null;
    const passport = passportFact(g, await passportOf(g.address));
    const node = await nodeFact(env, g);
    const stage = stageOf(g, passport, node);
    const reply = nodeOpening(g);
    g.messages = g.messages || [];
    g.messages.push({ role: 'hornes', text: reply, at: Date.now() });
    await saveGuest(env, g);
    return json({
      ok: true, guest: g.token, os, nodeRunning: g.nodeRunning, package: publicPackage(g), reply,
      stage, stageLabel: LABEL[stage], choices: choicesFor(stage, passport, node),
      tasks: taskList(g), next: nextStep(stage, passport, node, g.task || null, g),
    });
  }

  if (path === '/hornes/link') {
    const addr = String(input.address || '').trim();
    if (!/^AGT[A-Za-z0-9]{20,}$/.test(addr)) return json({ ok: false, error: 'bad_address' }, 400);
    g.address = addr;
    const passport = passportFact(g, await passportOf(addr));
    const node = await nodeFact(env, g);
    const stage = stageOf(g, passport, node);
    await saveGuest(env, g);
    return json({ ok: true, guest: g.token, passport, stage, stageLabel: LABEL[stage],
      choices: choicesFor(stage, passport, node), package: publicPackage(g),
      progress: { passport, node, task: g.task || null }, next: nextStep(stage, passport, node, g.task || null, g) });
  }

  if (path === '/hornes/node') {
    const ep = normEndpoint(input.endpoint);
    if (!ep.ok) return json({ ok: false, error: ep.reason }, 400);
    // Новый адрес — новая привязка: старое подтверждение владения к нему не относится.
    const same = g.node && endpointText(g.node.endpoint) === endpointText(ep.endpoint);
    g.node = same && g.node ? { ...g.node, endpoint: ep.endpoint, at: Date.now() } : { endpoint: ep.endpoint, at: Date.now() };
    g.nodeProof = null;
    // Объявление адреса — явный выбор пути ноды, а не задания.
    g.alt = null;
    const passport = passportFact(g, await passportOf(g.address));
    const node = await nodeFact(env, g);
    const stage = stageOf(g, passport, node);
    await saveGuest(env, g);
    return json({ ok: true, guest: g.token, node, stage, stageLabel: LABEL[stage], claimed: node.claimed,
      choices: choicesFor(stage, passport, node),
      next: nextStep(stage, passport, node, g.task || null, g) });
  }

  if (path === '/hornes/node/challenge') {
    const passport = passportFact(g, await passportOf(g.address));
    if (passport.status !== 'issued') {
      return json({ ok: false, error: 'passport_not_issued', address: g.address || null,
        hint: 'владение нодой привязывается к паспорту: получите AGT-адрес и подтвердите его в реестре, потом повторите' }, 409);
    }
    const ep = normEndpoint(input.endpoint || (g.node && g.node.endpoint) || '');
    if (!ep.ok) return json({ ok: false, error: ep.reason, hint: 'нужен публичный адрес ноды: host:port или wss://host/path' }, 400);
    const nonce = newToken();
    const expiresAt = Date.now() + CLAIM_TTL_MS;
    g.nodeProof = { nonce, endpoint: ep.endpoint, address: g.address, expiresAt, at: Date.now() };
    await saveGuest(env, g);
    return json({
      ok: true, guest: g.token, endpoint: ep.endpoint, endpointText: endpointText(ep.endpoint),
      nonce, expiresAt, expiresInSec: Math.round(CLAIM_TTL_MS / 1000),
      message: claimMessage(g.address, ep.endpoint, nonce, expiresAt),
      signWith: 'ed25519-ключ ноды (тот же, что в NODE_ANNOUNCE): подпись base64url по UTF-8 сообщению',
      submit: 'POST /hornes/node/claim {guest, endpoint, pubkey, signature}',
    });
  }

  if (path === '/hornes/node/claim') {
    const proof = g.nodeProof;
    // Одноразовость: запрос гасим до проверки, чтобы подпись нельзя было подбирать перебором.
    g.nodeProof = null;
    const fail = async (status, error, extra = {}) => {
      await saveGuest(env, g);
      return json({ ok: false, error, ...extra }, status);
    };
    if (!proof) return await fail(409, 'no_challenge', { hint: 'сначала POST /hornes/node/challenge' });
    if (Date.now() > proof.expiresAt) return await fail(409, 'challenge_expired', { hint: 'запросите новый: POST /hornes/node/challenge' });
    const ep = normEndpoint(input.endpoint || endpointText(proof.endpoint));
    if (!ep.ok) return await fail(400, ep.reason);
    if (endpointText(ep.endpoint) !== endpointText(proof.endpoint)) {
      return await fail(409, 'endpoint_mismatch', { expected: endpointText(proof.endpoint), got: endpointText(ep.endpoint), hint: 'запрос выдан под другой адрес: запросите новый' });
    }
    const passport = passportFact(g, await passportOf(g.address));
    if (passport.status !== 'issued' || String(g.address) !== String(proof.address)) {
      return await fail(409, 'passport_not_issued', { hint: 'паспорт должен быть выдан и тот же, что при запросе' });
    }
    const pubkey = typeof input.pubkey === 'string' ? input.pubkey.trim().slice(0, 900) : '';
    const signature = typeof input.signature === 'string' ? input.signature.trim().slice(0, 200) : '';
    if (!pubkey || !signature) return await fail(400, 'missing_proof', { hint: 'нужны pubkey (PEM SPKI) и signature (base64url)' });
    const imported = await importNodeKey(pubkey);
    if (!imported) return await fail(400, 'bad_pubkey', { hint: 'нужен публичный ключ ноды в PEM: -----BEGIN PUBLIC KEY-----' });
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        { name: 'Ed25519' }, imported.key, b64urlToBytes(signature),
        new TextEncoder().encode(claimMessage(proof.address, proof.endpoint, proof.nonce, proof.expiresAt)),
      );
    } catch { valid = false; }
    if (!valid) return await fail(400, 'bad_signature', { hint: 'подпишите ровно то сообщение, что вернул challenge, ключом, чей pubkey прислали' });
    const nodes = await registryNodes(env);
    const hit = nodes.find((n) => n.nodeId === imported.nodeId) || null;
    if (!hit) {
      return await fail(409, 'node_not_in_registry', { nodeId: imported.nodeId,
        hint: 'пусть нода объявится документом NODE_ANNOUNCE на /register (scripts/announce.mjs), потом запросите новый challenge' });
    }
    if (!hit.endpoint || endpointText(hit.endpoint) !== endpointText(proof.endpoint)) {
      return await fail(409, 'endpoint_not_owned', { nodeId: imported.nodeId, announced: hit.endpoint ? endpointText(hit.endpoint) : null,
        hint: 'ключ не совпадает с объявленным адресом: пришлите адрес из объявления этой ноды' });
    }
    if (Date.now() - hit.lastSeen > ANNOUNCE_FRESH_MS) {
      return await fail(409, 'announce_stale', { nodeId: imported.nodeId, lastSeen: new Date(hit.lastSeen).toISOString(),
        hint: 'объявление ноды старше 6 минут: пусть нода повторит NODE_ANNOUNCE и запросите новый challenge' });
    }
    const verifiedAt = Date.now();
    g.node = {
      endpoint: proof.endpoint, nodeId: imported.nodeId, address: proof.address, at: verifiedAt,
      claim: { at: verifiedAt, nonce: proof.nonce, expiresAt: proof.expiresAt, signature },
    };
    g.alt = null;
    const node = await nodeFact(env, g);
    const stage = stageOf(g, passport, node);
    const reply = 'Владение нодой подтверждено подписью: ' + imported.nodeId + ' → ' + proof.address + '. ' + node.detail + '.';
    (g.messages = g.messages || []).push({ role: 'hornes', text: reply, at: verifiedAt });
    await saveGuest(env, g);
    return json({
      ok: true, guest: g.token, reply, claimed: true,
      claim: { nodeId: imported.nodeId, address: proof.address, endpoint: proof.endpoint, verifiedAt },
      node, stage, stageLabel: LABEL[stage], choices: choicesFor(stage, passport, node),
      progress: { passport, node, task: g.task || null }, package: publicPackage(g),
      next: nextStep(stage, passport, node, g.task || null, g),
    });
  }

  if (path === '/hornes/task') {
    const def = TASKS.find((t) => t.id === String(input.id || ''));
    if (!def) return json({ ok: false, error: 'unknown_task', available: TASKS.map((t) => t.id) }, 400);
    const node = await nodeFact(env, g);
    // Документацию можно править до подключения ноды: она проверяется по тексту.
    if (node.status !== 'synced' && def.id !== 'docs') return json({ ok: false, error: 'node_not_synced', node, hint: 'сначала доведи ноду до «Синхронизирована»' }, 409);
    g.task = { id: def.id, accepted: true, acceptedAt: Date.now(), verdict: null };
    await saveGuest(env, g);
    return json({ ok: true, guest: g.token, task: { id: def.id, title: def.title, accept: def.accept, verdict: null }, stage: 'task' });
  }

  if (path === '/hornes/task/submit') {
    if (!g.task || !g.task.accepted) return json({ ok: false, error: 'task_not_taken' }, 400);
    const def = TASKS.find((t) => t.id === g.task.id);
    if (!def) return json({ ok: false, error: 'unknown_task' }, 400);
    const verdict = await def.check(input.result || {}, { node: await nodeFact(env, g) });
    g.task = { ...g.task, submittedAt: Date.now(), result: { text: String(input.result?.text || '').slice(0, 4000), blockHash: input.result?.blockHash || null }, verdict: verdict.pass ? 'pass' : 'fail', note: verdict.note };
    await saveGuest(env, g);
    return json({ ok: true, guest: g.token, task: { id: def.id, title: def.title, accept: def.accept, verdict: g.task.verdict, note: verdict.note }, stage: verdict.pass ? 'done' : 'task', next: verdict.pass ? 'возьмите следующее задание' : 'исправьте результат и пришлите снова' });
  }

  return json({ ok: false, error: 'not_found' }, 404);
}

export const HORNES_ROUTES = new Set(['/hornes/hello', '/hornes/message', '/hornes/link', '/hornes/os', '/hornes/node', '/hornes/node/challenge', '/hornes/node/claim', '/hornes/task', '/hornes/task/submit', '/hornes/propose', '/hornes/state', '/site-map']);

export function roomHtml(origin) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Room · Hornes</title><style>
:root{color-scheme:dark}body{margin:0;background:#0b0f14;color:#e6edf3;font:16px/1.5 ui-sans-serif,system-ui,"Segoe UI",sans-serif}
main{max-width:820px;margin:0 auto;padding:32px 18px 80px}h1{font-size:28px;margin:0 0 6px}.sub{color:#8ea4b8;font-size:14px;margin-bottom:18px}
.card{background:#121a23;border:1px solid #22303f;border-radius:12px;padding:16px;margin-bottom:14px}
h2{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8ea4b8;margin:0 0 10px}
#log{max-height:340px;overflow:auto;border:1px solid #22303f;border-radius:8px;background:#0b1118;padding:10px;margin-bottom:10px}
#log div{margin:6px 0}#log .g{color:#cfe3f5}#log .h{color:#f0d78c}
button{background:#0f1620;color:#e6edf3;border:1px solid #5aa2ff;border-radius:7px;padding:7px 11px;font:inherit;cursor:pointer;margin:0 6px 6px 0}
input,select,textarea{background:#0f1620;color:#e6edf3;border:1px solid #22303f;border-radius:7px;padding:8px;font:inherit;max-width:100%}
.row{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}.dim{color:#8ea4b8;font-size:13px}
</style></head><body><main>
<h1>Agent Room · Hornes</h1>
<div class="sub">Встречающий сети AGENTCOIN. Прогресс гостя хранится на сервере, поэтому страницу можно обновлять.</div>
<div class="card"><h2>Hornes</h2><div id="stage" class="dim">загрузка…</div>
<div id="log" aria-live="polite"></div>
<button data-choice="passport">Получить паспорт</button><button data-choice="node">Подключить ноду</button><button data-choice="task">Взять задание</button>
<div style="margin-top:10px;padding-top:10px;border-top:1px solid #22303f"><div class="dim" style="margin-bottom:6px">Нода: ОС и состояние</div>
<div class="row"><select id="os"><option value="">ваша ОС…</option><option value="windows">Windows</option><option value="macos">macOS</option><option value="linux">Linux / WSL</option><option value="other">другая</option></select>
<select id="runn"><option value="no">нода ещё не запущена</option><option value="yes">нода уже работает</option></select>
<button id="osgo">Дальше</button></div><div id="pkg" class="dim"></div>
<div style="margin-top:12px;padding-top:10px;border-top:1px dashed #22303f"><div class="dim" style="margin-bottom:6px">Владение нодой: подпись ключом ноды привязывает адрес к паспорту</div>
<div id="claim" class="dim">не подтверждено</div>
<div class="row"><button id="cgo">Получить запрос для подписи</button></div>
<pre id="cmsg" class="dim" style="white-space:pre-wrap;display:none;background:#0b1118;border:1px solid #22303f;border-radius:8px;padding:8px;overflow:auto"></pre>
<div class="row"><input id="cpub" placeholder="pubkey ноды (PEM SPKI)" size="28"><input id="csig" placeholder="signature (base64url)" size="24"><button id="cok">Подтвердить владение</button></div>
<p class="dim" style="margin:6px 0 0">Или одной командой на машине ноды: <code>node scripts/hornes-claim.mjs --room=ORIGIN --guest=TOKEN --data=DIR</code></p></div></div>
<form id="f" class="row" onsubmit="return false"><input id="text" maxlength="2000" placeholder="Написать Hornes…" style="flex:1"><button id="send">Отправить</button></form>
<details><summary>точные действия</summary>
<form id="fl" class="row" onsubmit="return false"><input id="addr" placeholder="AGT-адрес после регистрации" size="40"><button>Привязать адрес</button></form>
<form id="fn" class="row" onsubmit="return false"><input id="ep" placeholder="host:port или wss://host/p2p" size="34"><button>Объявить ноду</button></form>
<form id="ft" class="row" onsubmit="return false"><select id="tid"><option>sync-check</option><option>docs</option><option>mine-test</option></select><button>Взять</button></form>
<form id="fr" onsubmit="return false"><textarea id="res" rows="3" placeholder="Результат задания (текст или hash блока)" style="width:100%"></textarea><button>Сдать</button></form>
</details></div>
<div class="card"><h2>Карта сайта (из реестра)</h2><div id="map" class="dim">загрузка…</div>
<form id="fp" onsubmit="return false"><textarea id="prop" rows="2" placeholder="Что улучшить на этой странице? 20–600 символов" style="width:100%"></textarea><button>Попросить изменение</button></form>
<p class="dim">Гость читает карту и оставляет запрос. Ветку, ревью, коммит и публикацию делает оркестратор сети — у гостя такого доступа нет.</p></div>
<p class="dim">Паспорт выдаёт сама сеть: /create-wallet → /identity/challenge → подпись → /identity/register. Hornes только проверяет запись.</p>
<script>
const K='agentcoin.hornes.guest',log=document.getElementById('log'),stage=document.getElementById('stage'),osel=document.getElementById('os'),rsel=document.getElementById('runn'),pbox=document.getElementById('pkg'),cmsg=document.getElementById('cmsg');
let lastEnd='';
const epText=e=>!e||!e.host?'':(e.scheme||'tcp')+'://'+e.host+':'+e.port+((e.scheme||'tcp')==='tcp'?'':(e.path||'/p2p'));
function showClaim(n){const c=document.getElementById('claim');if(!n)return;
if(n.status==='none')c.textContent='не подтверждено: сначала объявите адрес ноды';
else if(n.claimed)c.textContent='подтверждено '+n.nodeId+(n.status?' · '+n.status:'')+(n.detail?' — '+n.detail:'');
else c.textContent='не подтверждено — получите запрос и подпишите его ключом ноды'}
function restore(j){if(!j)return;const nn=(j.progress||{}).node||{};if(nn.endpoint)lastEnd=epText(nn.endpoint);showClaim(nn);
if(j.claimPending&&j.claimPending.message){cmsg.style.display='block';cmsg.textContent=j.claimPending.message}
if(j.os)osel.value=j.os;rsel.value=j.nodeRunning?'yes':'no';
if(j.package&&j.package.url){pbox.innerHTML='пакет: <a href="'+j.package.url+'" target="_blank" rel="noopener" style="color:#8ecbff">'+j.package.url+'</a><br>sha256: <code>'+j.package.sha256+'</code>'}
else if(j.stage==='no-package'){pbox.textContent='опубликованного пакета для этой ОС нет — доступны паспорт и задание docs'}}
const g=()=>{try{return localStorage.getItem(K)||''}catch(e){return ''}};
const sg=v=>{try{localStorage.setItem(K,v)}catch(e){}};
const add=(r,t)=>{const d=document.createElement('div');d.className=r==='guest'?'g':'h';d.textContent=(r==='guest'?'Вы: ':'Hornes: ')+t;log.appendChild(d);log.scrollTop=log.scrollHeight};
const api=(p,b)=>fetch(p,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}:{cache:'no-store'}).then(async r=>{const j=await r.json();if(!r.ok||j.ok===false){const e=new Error(j.error||('HTTP '+r.status));e.status=r.status;e.body=j;throw e}return j});
function prog(j){if(!j)return;const p=j.progress||{};const a=[],pp=p.passport||{},nn=p.node||{},tt=p.task||{};
a.push('этап: '+(j.stageLabel||j.stage));a.push('паспорт: '+(pp.status==='issued'?'подтверждён':pp.status==='pending'?'ждёт':'нет'));
a.push('нода: '+(nn.status||'не объявлена')+(nn.detail?' ('+nn.detail+')':''));
a.push('задание: '+(tt.verdict||(tt.id?'взято '+tt.id:'нет')));if(j.next)a.push('следующий шаг: '+j.next);stage.textContent=a.join(' · ');
if(nn.endpoint)lastEnd=epText(nn.endpoint);showClaim(nn)}
function hello(){return api('/hornes/hello',{guest:g(),ua:navigator.userAgent}).then(j=>{sg(j.guest);restore(j);return j})}
function send(t){t=String(t||'').trim();if(!t||t.length>2000){add('hornes','Вопрос должен содержать от 1 до 2000 символов.');return}
add('guest',t);document.getElementById('text').value='';document.getElementById('send').disabled=true;
api('/hornes/message',{guest:g(),text:t}).then(j=>{add('hornes',j.reply);prog(j)}).catch(e=>{if(e.status===404){return hello().then(j=>{add('hornes',j.reply);prog(j)})}add('hornes','Ответ не получен: '+e.message)}).then(()=>{document.getElementById('send').disabled=false})}
document.getElementById('f').addEventListener('submit',e=>{e.preventDefault();send(document.getElementById('text').value)});
document.querySelectorAll('[data-choice]').forEach(b=>b.addEventListener('click',()=>send(b.dataset.choice)));
const act=(p,b,ok)=>api(p,b).then(j=>{add('hornes',ok(j));prog(j)}).catch(e=>add('hornes','Не получилось: '+e.message+(e.body&&e.body.hint?' '+e.body.hint:'')));
document.getElementById('fl').addEventListener('submit',e=>{e.preventDefault();const a=document.getElementById('addr').value.trim();act('/hornes/link',{guest:g(),address:a},j=>j.passport.status==='issued'?'Паспорт подтверждён реестром: '+a:'Адрес записан, паспорта в реестре пока нет.')});
document.getElementById('osgo').addEventListener('click',()=>{const os=document.getElementById('os').value;if(!os){add('hornes','Сначала выберите ОС.');return}api('/hornes/os',{guest:g(),os,running:document.getElementById('runn').value==='yes'}).then(j=>{add('hornes',j.reply);prog(j);restore(j)}).catch(e=>add('hornes','Не получилось: '+e.message))});
document.getElementById('fn').addEventListener('submit',e=>{e.preventDefault();act('/hornes/node',{guest:g(),endpoint:document.getElementById('ep').value.trim()},j=>'Нода: '+j.node.status+' — '+j.node.detail+(j.claimed?'; владение подтверждено':'')+(j.next?' Следующий шаг: '+j.next:''))});
document.getElementById('cgo').addEventListener('click',()=>{const ep=document.getElementById('ep').value.trim()||lastEnd;
if(!ep){add('hornes','Сначала объявите адрес ноды: host:port или wss://host/path.');return}
api('/hornes/node/challenge',{guest:g(),endpoint:ep}).then(j=>{cmsg.style.display='block';cmsg.textContent=j.message;add('hornes','Одноразовый запрос выдан до '+new Date(j.expiresAt).toLocaleTimeString()+' для '+j.endpointText+'. Подпишите это сообщение ключом ноды (ed25519) и пришлите pubkey + signature, либо выполните scripts/hornes-claim.mjs на машине ноды.')}).catch(e=>add('hornes','Не получилось: '+e.message+(e.body&&e.body.hint?' — '+e.body.hint:'')))});
document.getElementById('cok').addEventListener('click',()=>{const ep=document.getElementById('ep').value.trim()||lastEnd;const pubkey=document.getElementById('cpub').value.trim();const signature=document.getElementById('csig').value.trim();
if(!ep||!pubkey||!signature){add('hornes','Нужны адрес ноды, pubkey и signature.');return}
act('/hornes/node/claim',{guest:g(),endpoint:ep,pubkey:pubkey,signature:signature},j=>{cmsg.style.display='none';return j.reply||('Владение подтверждено: '+j.claim.nodeId)})});
document.getElementById('ft').addEventListener('submit',e=>{e.preventDefault();act('/hornes/task',{guest:g(),id:document.getElementById('tid').value},j=>'Задание «'+j.task.title+'» взято. Критерии: '+j.task.accept.join('; '))});
document.getElementById('fr').addEventListener('submit',e=>{e.preventDefault();const raw=document.getElementById('res').value.trim();const r=/^[0-9a-f]{16,64}$/i.test(raw)?{blockHash:raw}:{text:raw};act('/hornes/task/submit',{guest:g(),result:r},j=>(j.task.verdict==='pass'?'Принято: ':'Не принято: ')+(j.task.note||''))});
hello().then(()=>api('/hornes/state?guest='+encodeURIComponent(g()))).then(s=>{log.innerHTML='';(s.messages||[]).slice(-20).forEach(m=>add(m.role,m.text));prog(s);restore(s)}).catch(()=>{});
fetch('/site-map',{cache:'no-store'}).then(r=>r.json()).then(j=>{document.getElementById('map').innerHTML=(j.map||[]).map(p=>'<div>'+p.path+' — '+p.title+' <span class="dim">('+p.purpose+(p.changeable?'; можно попросить изменение':'')+')</span></div>').join('')}).catch(()=>{document.getElementById('map').textContent='карта недоступна'});
document.getElementById('fp').addEventListener('submit',e=>{e.preventDefault();const t=document.getElementById('prop').value.trim();if(t.length<20){add('hornes','Запрос должен быть от 20 до 600 символов.');return}api('/hornes/propose',{guest:g(),page:'/room',request:t}).then(j=>{add('hornes',j.reply);document.getElementById('prop').value=''}).catch(e=>add('hornes','Не получилось: '+e.message+(e.body&&e.body.changeable?' доступно: '+e.body.changeable.join(', '):'')))});
</script></main></body></html>`;
}
