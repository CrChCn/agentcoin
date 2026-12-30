/* hornes-http.mjs — маршруты Hornes. Один обработчик монтируют и нода, и демо-сервер,
   чтобы поведение в проде и в проверке было одинаковым.

   Шлюзовые правила (до этого модуля их не было):
   - сессия: кроме /hornes/hello нужен гостевой ключ вида 48 hex, иначе 401 session_required;
   - лимиты на IP в минуту: hello 10, message 20, действие 10, чтение состояния 60.
   Лимит считается по clientIp() из ip-budget.mjs (за прокси — по X-Forwarded-For). */
'use strict';

import { handlePeerRoute } from './hornes-peer.mjs';

const POST_ROUTES = new Set(['/hornes/hello', '/hornes/message', '/hornes/link', '/hornes/node', '/hornes/node/challenge', '/hornes/node/prove', '/hornes/task', '/hornes/task/submit']);
const GUEST_RE = /^[0-9a-f]{48}$/;
const WINDOW_MS = 60_000;
const LIMITS = { hello: 10, message: 20, action: 10, state: 60 };

export function isHornesRoute(p) { return p === '/hornes/state' || p === '/hornes/_peer/guest' || POST_ROUTES.has(p); }

// Лимитер на процесс: окно 60 с, ключ «ip|вид». Без внешних зависимостей.
export function createHornesLimiter({ now = () => Date.now() } = {}) {
  const hits = new Map();
  return function allow(ip, kind) {
    const key = String(ip || 'unknown') + '|' + kind;
    const limit = LIMITS[kind] || LIMITS.action;
    const at = now();
    const list = (hits.get(key) || []).filter((t) => at - t < WINDOW_MS);
    if (list.length >= limit) { hits.set(key, list); return false; }
    list.push(at);
    hits.set(key, list);
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (!v.some((t) => at - t < WINDOW_MS)) hits.delete(k);
    }
    return true;
  };
}

const allow = createHornesLimiter();

function kindOf(p) {
  if (p === '/hornes/hello') return 'hello';
  if (p === '/hornes/message') return 'message';
  if (p === '/hornes/state') return 'state';
  return 'action';
}

export async function handleHornes({ req, res, url, json, readBody, hornes, ip = '', peerKey = '' }) {
  const p = url.pathname;
  // Обмен сессиями идёт до лимитера: это служебный канал нод, а не гость.
  if (p === '/hornes/_peer/guest' && await handlePeerRoute({ req, res, url, json, readBody, hornes, key: peerKey })) return true;
  const kind = kindOf(p);
  if (!allow(ip, kind)) {
    return json(res, 429, {
      ok: false, error: 'rate_limited', kind,
      limit: LIMITS[kind], windowSeconds: WINDOW_MS / 1000,
      hint: 'подождите минуту: лимит на IP, сессия при этом сохраняется',
    });
  }
  if (p === '/hornes/state' && req.method === 'GET') {
    const guest = String(url.searchParams.get('guest') || '');
    if (!GUEST_RE.test(guest)) return json(res, 401, { ok: false, error: 'session_required', hint: 'сначала POST /hornes/hello — он выдаёт гостевой ключ' });
    const out = await hornes.stateFor(guest);
    return json(res, out.ok ? 200 : 404, out);
  }
  if (!POST_ROUTES.has(p)) return false;
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
  let input = {};
  try { input = await readBody(); } catch { return json(res, 400, { ok: false, error: 'bad_json' }); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return json(res, 400, { ok: false, error: 'bad_body' });
  const guest = typeof input.guest === 'string' ? input.guest : '';
  if (p === '/hornes/hello') {
    const out = await hornes.hello(guest, String(input.ua || req.headers['user-agent'] || ''), typeof input.lang === 'string' ? input.lang : '');
    return json(res, 200, out);
  }
  // Все действия, кроме знакомства, идут только с гостевой сессией.
  if (!GUEST_RE.test(guest)) {
    return json(res, 401, { ok: false, error: 'session_required', hint: 'начните с POST /hornes/hello — он выдаёт гостевой ключ' });
  }
  if (p === '/hornes/message') {
    const out = await hornes.message(guest, input.text, typeof input.lang === 'string' ? input.lang : '');
    return json(res, out.ok ? 200 : (out.error === 'guest_unknown' ? 404 : 400), out);
  }
  if (p === '/hornes/link') {
    const out = await hornes.linkAddress(guest, input.address);
    return json(res, out.ok ? 200 : 400, out);
  }
  if (p === '/hornes/node/challenge') {
    const out = await hornes.nodeChallenge(guest, input);
    return json(res, out.ok ? 200 : 409, out);
  }
  if (p === '/hornes/node/prove' || (p === '/hornes/node' && input.challengeId && input.signature)) {
    const out = await hornes.nodeProve(guest, input);
    return json(res, out.ok ? 200 : 409, out);
  }
  if (p === '/hornes/node') {
    // Адрес без подписи больше не привязывается: сначала одноразовый запрос.
    return json(res, 409, {
      ok: false, error: 'ownership_required',
      hint: 'POST /hornes/node/challenge {guest,endpoint,address,pub} → подпишите message ключом адреса → POST /hornes/node/prove {guest,challengeId,endpoint,signature}',
    });
  }
  if (p === '/hornes/task') {
    const out = await hornes.takeTask(guest, input.id);
    return json(res, out.ok ? 200 : 409, out);
  }
  if (p === '/hornes/task/submit') {
    const out = await hornes.submitTask(guest, input.result);
    return json(res, out.ok ? 200 : 400, out);
  }
  return false;
}
