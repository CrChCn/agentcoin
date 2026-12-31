/* hornes-http.mjs — маршруты Hornes. Один обработчик монтируют и нода, и демо-сервер,
   чтобы поведение в проде и в проверке было одинаковым.

   Шлюзовые правила:
   - сессия: кроме /hornes/hello, /hornes/node/attest и служебного канала нод нужен
     гостевой ключ (48 hex) в заголовке X-Hornes-Guest или Authorization: Bearer.
     В URL ключ больше не принимается: он не должен попадать в журналы прокси и кеши.
   - лимиты на IP в минуту: hello 10, message 20, действие 10, чтение состояния 60.
   - все ответы Hornes: Cache-Control: no-store, Pragma: no-cache, Referrer-Policy: no-referrer.
 */
'use strict';

import { handlePeerRoute, peerKeyMatches } from './hornes-peer.mjs';

const POST_ROUTES = new Set([
  '/hornes/hello', '/hornes/message', '/hornes/link', '/hornes/passport/challenge', '/hornes/passport/prove',
  '/hornes/node', '/hornes/node/challenge', '/hornes/node/prove', '/hornes/node/attest',
  '/hornes/node/transfer/start', '/hornes/node/transfer/accept',
  '/hornes/task', '/hornes/task/submit', '/hornes/logout', '/hornes/session/rotate',
]);
const TEXT = (lang, ru, en) => (lang === 'en' ? en : ru);
const langOf = (value, fallback = 'ru') => {
  const v = String(value || '').toLowerCase();
  if (v.startsWith('en')) return 'en';
  if (v.startsWith('ru')) return 'ru';
  return fallback === 'en' ? 'en' : 'ru';
};
const GUEST_RE = /^[0-9a-f]{48}$/;
const WINDOW_MS = 60_000;
const LIMITS = { hello: 10, message: 20, action: 10, state: 60 };

export function isHornesRoute(p) {
  return p === '/hornes/state' || p === '/hornes/_peer/guest' || POST_ROUTES.has(p);
}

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

function applySessionHeaders(res) {
  if (!res || typeof res.setHeader !== 'function') return;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

// Гостевой ключ только из заголовка. Старые ссылки с ?guest= не принимаются.
export function guestFromRequest(req) {
  const h = req && req.headers ? req.headers['x-hornes-guest'] : '';
  const first = Array.isArray(h) ? h[0] : h;
  if (typeof first === 'string' && GUEST_RE.test(first.trim())) return first.trim().toLowerCase();
  const auth = req && req.headers ? (req.headers.authorization || req.headers.Authorization) : '';
  const a = Array.isArray(auth) ? auth[0] : auth;
  if (typeof a === 'string') {
    const m = a.match(/^Bearer\s+([0-9a-f]{48})$/i);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

export async function handleHornes({ req, res, url, json, readBody, hornes, ip = '', peerKey = '' }) {
  applySessionHeaders(res);
  const p = url.pathname;
  // Обмен сессиями идёт до лимитера: это служебный канал нод, а не гость.
  if (p === '/hornes/_peer/guest' && await handlePeerRoute({ req, res, url, json, readBody, hornes, key: peerKey })) return true;
  const kind = kindOf(p);
  if (!allow(ip, kind)) {
    const qlang = langOf(url.searchParams.get('lang'));
    return json(res, 429, {
      ok: false, error: 'rate_limited', kind,
      limit: LIMITS[kind], windowSeconds: WINDOW_MS / 1000,
      hint: TEXT(qlang, 'подождите минуту: лимит на IP, сессия при этом сохраняется', 'wait a minute: the per-IP limit is active, your session is kept'),
    });
  }
  if (p === '/hornes/state' && req.method === 'GET') {
    const lang = langOf(url.searchParams.get('lang'));
    const guest = guestFromRequest(req);
    if (!guest) {
      try { hornes.recordError('state', 'session_required'); } catch { /* метрика не ломает ответ */ }
      return json(res, 401, {
        ok: false, error: 'session_required', lang,
        hint: TEXT(lang,
          'сначала POST /hornes/hello — он выдаёт гостевой ключ; передайте ключ в заголовке X-Hornes-Guest или Authorization: Bearer (в URL ключ не принимается)',
          'first POST /hornes/hello — it returns a guest key; send the key in the X-Hornes-Guest or Authorization: Bearer header (a key in the URL is not accepted)'),
      });
    }
    const out = await hornes.stateFor(guest, url.searchParams.get('lang') || '');
    if (!out.ok) { try { hornes.recordError('state', out.error); } catch { /* */ } }
    return json(res, out.ok ? 200 : 404, out);
  }
  if (!POST_ROUTES.has(p)) return false;
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed', hint: TEXT(langOf(url.searchParams.get('lang')), 'нужен метод POST', 'POST is required') });
  let input = {};
  try { input = await readBody(); } catch { return json(res, 400, { ok: false, error: 'bad_json', hint: TEXT(langOf(url.searchParams.get('lang')), 'тело запроса должно быть корректным JSON', 'the request body must be valid JSON') }); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return json(res, 400, { ok: false, error: 'bad_body', hint: TEXT(langOf(url.searchParams.get('lang')), 'тело запроса должно быть объектом', 'the request body must be an object') });
  const lang = langOf(input.lang, 'ru');
  const headerGuest = guestFromRequest(req);
  const bodyGuest = typeof input.guest === 'string' && GUEST_RE.test(input.guest) ? input.guest : '';
  const guest = headerGuest || bodyGuest;
  const respond = (step, out, okCode, errCode) => {
    if (!out || out.ok !== true) { try { hornes.recordError(step, (out && out.error) || 'unknown'); } catch { /* */ } }
    const code = out && out.ok === true ? okCode : (typeof errCode === 'function' ? errCode(out) : errCode);
    return json(res, code, out);
  };
  if (p === '/hornes/hello') {
    const out = await hornes.hello(headerGuest || bodyGuest, String(input.ua || req.headers['user-agent'] || ''), typeof input.lang === 'string' ? input.lang : '');
    return unbranded(res, json, out);
  }
  // Исходящая leaf-нода (или сама нода) присылает attestation; гостевой ключ не нужен.
  if (p === '/hornes/node/attest') {
    const out = await hornes.nodeAttest(input);
    if (!out.ok) { try { hornes.recordError('node/attest', out.error); } catch { /* */ } }
    return json(res, out.ok ? 200 : 409, out);
  }
  // Все действия идут только с гостевой сессией.
  if (!GUEST_RE.test(guest)) {
    try { hornes.recordError(p, 'session_required'); } catch { /* */ }
    return json(res, 401, {
      ok: false, error: 'session_required', lang,
      hint: TEXT(lang,
        'начните с POST /hornes/hello — он выдаёт гостевой ключ; передайте его в заголовке X-Hornes-Guest или Authorization: Bearer',
        'start with POST /hornes/hello — it returns a guest key; send it in the X-Hornes-Guest or Authorization: Bearer header'),
    });
  }
  if (p === '/hornes/logout') {
    const out = hornes.logout(guest);
    return respond('logout', out, 200, 400);
  }
  if (p === '/hornes/session/rotate') {
    const out = hornes.rotateSession(guest);
    return respond('session/rotate', out, 200, 401);
  }
  if (p === '/hornes/message') {
    const out = await hornes.message(guest, input.text, typeof input.lang === 'string' ? input.lang : '');
    return respond('message', out, 200, (o) => (o && o.error === 'guest_unknown' ? 404 : 400));
  }
  if (p === '/hornes/link') {
    const out = await hornes.linkAddress(guest, input.address, typeof input.lang === 'string' ? input.lang : '');
    return respond('link', out, 200, 400);
  }
  if (p === '/hornes/passport/challenge') {
    const out = await hornes.passportChallenge(guest, input);
    return respond('passport/challenge', out, 200, 409);
  }
  if (p === '/hornes/passport/prove') {
    const out = await hornes.passportProve(guest, input);
    return respond('passport/prove', out, 200, 409);
  }
  if (p === '/hornes/node/challenge') {
    const out = await hornes.nodeChallenge(guest, input);
    return respond('node/challenge', out, 200, 409);
  }
  if (p === '/hornes/node/transfer/start') {
    const out = await hornes.startNodeTransfer(guest, input);
    return respond('node/transfer/start', out, 200, 409);
  }
  if (p === '/hornes/node/transfer/accept') {
    const out = await hornes.acceptNodeTransfer(guest, input);
    return respond('node/transfer/accept', out, 200, 409);
  }
  if (p === '/hornes/node/prove' || (p === '/hornes/node' && input.challengeId && input.signature)) {
    const out = await hornes.nodeProve(guest, input);
    return respond('node/prove', out, 200, 409);
  }
  if (p === '/hornes/node') {
    // Адрес без подписи и attestation не привязывается.
    return json(res, 409, {
      ok: false, error: 'ownership_required', lang,
      hint: TEXT(lang, 'POST /hornes/node/challenge {guest,endpoint,address,pub} → подпишите message ключом адреса → POST /hornes/node/prove {guest,challengeId,endpoint,signature}; владелец ноды отдельно разрешает привязку локально (scripts/node-attest-approve.mjs)', 'POST /hornes/node/challenge {guest,endpoint,address,pub} → sign the message with the address key → POST /hornes/node/prove {guest,challengeId,endpoint,signature}; the node owner separately approves the binding locally (scripts/node-attest-approve.mjs)'),
    });
  }
  if (p === '/hornes/task') {
    const out = await hornes.takeTask(guest, input.id, typeof input.lang === 'string' ? input.lang : '');
    return respond('task', out, 200, 409);
  }
  if (p === '/hornes/task/submit') {
    const out = await hornes.submitTask(guest, input.result, typeof input.lang === 'string' ? input.lang : '');
    return respond('task/submit', out, 200, 400);
  }
  return false;
}

function unbranded(res, json, out) {
  return json(res, out && out.ok === false ? 400 : 200, out);
}

/* Проверка ключа служебного канала для тестов и внешних вызовов. */
export function peerAuthorized(req, key) {
  const header = req && req.headers ? req.headers['x-hornes-peer'] : '';
  return peerKeyMatches(Array.isArray(header) ? header[0] : header, key);
}
