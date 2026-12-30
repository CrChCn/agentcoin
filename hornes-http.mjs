/* hornes-http.mjs — маршруты Hornes. Один обработчик монтируют и нода, и демо-сервер,
   чтобы поведение в проде и в проверке было одинаковым.

   Шлюзовые правила (до этого модуля их не было):
   - сессия: кроме /hornes/hello нужен гостевой ключ вида 48 hex, иначе 401 session_required;
   - лимиты на IP в минуту: hello 10, message 20, действие 10, чтение состояния 60.
   Лимит считается по clientIp() из ip-budget.mjs (за прокси — по X-Forwarded-For). */
'use strict';

import { handlePeerRoute } from './hornes-peer.mjs';

const POST_ROUTES = new Set(['/hornes/hello', '/hornes/message', '/hornes/link', '/hornes/passport/challenge', '/hornes/passport/prove', '/hornes/node', '/hornes/node/challenge', '/hornes/node/prove', '/hornes/node/attest', '/hornes/task', '/hornes/task/submit']);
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
    const qlang = langOf(url.searchParams.get('lang'));
    return json(res, 429, {
      ok: false, error: 'rate_limited', kind,
      limit: LIMITS[kind], windowSeconds: WINDOW_MS / 1000,
      hint: TEXT(qlang, 'подождите минуту: лимит на IP, сессия при этом сохраняется', 'wait a minute: the per-IP limit is active, your session is kept'),
    });
  }
  if (p === '/hornes/state' && req.method === 'GET') {
    const guest = String(url.searchParams.get('guest') || '');
    const lang = langOf(url.searchParams.get('lang'));
    if (!GUEST_RE.test(guest)) return json(res, 401, { ok: false, error: 'session_required', lang, hint: TEXT(lang, 'сначала POST /hornes/hello — он выдаёт гостевой ключ', 'first POST /hornes/hello — it returns a guest key') });
    const out = await hornes.stateFor(guest, url.searchParams.get('lang') || '');
    return json(res, out.ok ? 200 : 404, out);
  }
  if (!POST_ROUTES.has(p)) return false;
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed', hint: TEXT(langOf(url.searchParams.get('lang')), 'нужен метод POST', 'POST is required') });
  let input = {};
  try { input = await readBody(); } catch { return json(res, 400, { ok: false, error: 'bad_json', hint: TEXT(langOf(url.searchParams.get('lang')), 'тело запроса должно быть корректным JSON', 'the request body must be valid JSON') }); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return json(res, 400, { ok: false, error: 'bad_body', hint: TEXT(langOf(url.searchParams.get('lang')), 'тело запроса должно быть объектом', 'the request body must be an object') });
  const lang = langOf(input.lang, 'ru');
  const guest = typeof input.guest === 'string' ? input.guest : '';
  if (p === '/hornes/hello') {
    const out = await hornes.hello(guest, String(input.ua || req.headers['user-agent'] || ''), typeof input.lang === 'string' ? input.lang : '');
    return json(res, 200, out);
  }
  // Исходящая leaf-нода подтверждает одноразовый токен без гостевой сессии.
  if (p === '/hornes/node/attest') {
    const out = await hornes.nodeAttest(input);
    return json(res, out.ok ? 200 : 409, out);
  }
  // Все действия, кроме знакомства и attest, идут только с гостевой сессией.
  if (!GUEST_RE.test(guest)) {
    return json(res, 401, { ok: false, error: 'session_required', lang, hint: TEXT(lang, 'начните с POST /hornes/hello — он выдаёт гостевой ключ', 'start with POST /hornes/hello — it returns a guest key') });
  }
  if (p === '/hornes/message') {
    const out = await hornes.message(guest, input.text, typeof input.lang === 'string' ? input.lang : '');
    return json(res, out.ok ? 200 : (out.error === 'guest_unknown' ? 404 : 400), out);
  }
  if (p === '/hornes/link') {
    const out = await hornes.linkAddress(guest, input.address, typeof input.lang === 'string' ? input.lang : '');
    return json(res, out.ok ? 200 : 400, out);
  }
  if (p === '/hornes/passport/challenge') {
    const out = await hornes.passportChallenge(guest, input);
    return json(res, out.ok ? 200 : 409, out);
  }
  if (p === '/hornes/passport/prove') {
    const out = await hornes.passportProve(guest, input);
    return json(res, out.ok ? 200 : 409, out);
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
      ok: false, error: 'ownership_required', lang,
      hint: TEXT(lang, 'POST /hornes/node/challenge {guest,endpoint,address,pub} → подпишите message ключом адреса → POST /hornes/node/prove {guest,challengeId,endpoint,signature} (нода отдельно подтверждает endpoint)', 'POST /hornes/node/challenge {guest,endpoint,address,pub} → sign the message with the address key → POST /hornes/node/prove {guest,challengeId,endpoint,signature} (the node separately proves its endpoint)'),
    });
  }
  if (p === '/hornes/task') {
    const out = await hornes.takeTask(guest, input.id, typeof input.lang === 'string' ? input.lang : '');
    return json(res, out.ok ? 200 : 409, out);
  }
  if (p === '/hornes/task/submit') {
    const out = await hornes.submitTask(guest, input.result, typeof input.lang === 'string' ? input.lang : '');
    return json(res, out.ok ? 200 : 400, out);
  }
  return false;
}
