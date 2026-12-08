/* hornes-peer.mjs — репликация гостевых сессий между основной нодой и резервом.

   Сессии хранятся файлом на каждой ноде, поэтому при переключении гость
   получал guest_unknown и разговор обрывался. Здесь два конца одного канала:
   - клиент: push после каждой записи (в фон, без ожидания) и pull по требованию,
     когда сессии на этой ноде нет;
   - сервер: GET/POST /hornes/_peer/guest под общим ключом.

   Канал выключен, пока не задан HORNES_PEER_KEY: без ключа маршрут не отвечает,
   чтобы не выдавать его существование. Ошибки сети не пробрасываются наружу —
   недоступный сосед не должен ломать ответ гостю. */
'use strict';
import crypto from 'node:crypto';

const GUEST_RE = /^[0-9a-f]{48}$/;
const ROUTE = '/hornes/_peer/guest';

export function createHornesPeer({ url = '', key = '', name = '', timeoutMs = 1500, fetchFn = globalThis.fetch } = {}) {
  const base = String(url || '').replace(/\/+$/, '');
  const enabled = Boolean(base && key && typeof fetchFn === 'function');
  const headers = { 'x-hornes-peer': String(key || ''), 'content-type': 'application/json' };
  async function call(pathAndQuery, init = {}) {
    try {
      const r = await fetchFn(base + pathAndQuery, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }
  return {
    enabled,
    name,
    // Запись уходит в фон: гость не ждёт соседа, а если сосед лежит — сессия
    // останется только здесь и подтянется по pull при следующем переключении.
    push(record) {
      if (!enabled || !record || !GUEST_RE.test(String(record.token || ''))) return;
      call(ROUTE, { method: 'POST', body: JSON.stringify({ record, from: name }) }).catch(() => {});
    },
    async pull(token) {
      const t = String(token || '');
      if (!enabled || !GUEST_RE.test(t)) return null;
      const out = await call(ROUTE + '?guest=' + t, { method: 'GET' });
      return out && out.ok && out.record ? out.record : null;
    },
  };
}

export function peerKeyMatches(given, key) {
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(String(key || ''), 'utf8');
  if (!b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* Серверная сторона. Возвращает true, если запрос обработан здесь;
   false — канал не настроен, пусть маршрут отвечает как обычный 404. */
export async function handlePeerRoute({ req, res, url, json, readBody, hornes, key }) {
  if (!key) return false;
  const header = req.headers['x-hornes-peer'];
  if (!peerKeyMatches(Array.isArray(header) ? header[0] : header, key)) {
    json(res, 401, { ok: false, error: 'peer_denied' });
    return true;
  }
  if (req.method === 'GET') {
    const token = String(url.searchParams.get('guest') || '');
    const record = hornes.peerRecord(token);
    if (!record) json(res, 404, { ok: false, error: 'guest_unknown' });
    else json(res, 200, { ok: true, record });
    return true;
  }
  if (req.method === 'POST') {
    let body = null;
    try { body = await readBody(); } catch { body = null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      json(res, 400, { ok: false, error: 'bad_json' });
      return true;
    }
    const saved = hornes.importGuest(body.record);
    json(res, saved ? 200 : 400, saved ? { ok: true, imported: true } : { ok: false, error: 'bad_record' });
    return true;
  }
  json(res, 405, { ok: false, error: 'method_not_allowed' });
  return true;
}
