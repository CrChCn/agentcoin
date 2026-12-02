/* hornes-http.mjs — маршруты Hornes. Один обработчик монтируют и нода, и демо-сервер,
   чтобы поведение в проде и в проверке было одинаковым. */
'use strict';

const POST_ROUTES = new Set(['/hornes/hello', '/hornes/message', '/hornes/link', '/hornes/node', '/hornes/task', '/hornes/task/submit']);

export function isHornesRoute(p) { return p === '/hornes/state' || POST_ROUTES.has(p); }

export async function handleHornes({ req, res, url, json, readBody, hornes }) {
  const p = url.pathname;
  if (p === '/hornes/state' && req.method === 'GET') {
    const guest = String(url.searchParams.get('guest') || '');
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
    const out = await hornes.hello(guest, String(input.ua || req.headers['user-agent'] || ''));
    return json(res, 200, out);
  }
  if (p === '/hornes/message') {
    const out = await hornes.message(guest, input.text);
    return json(res, out.ok ? 200 : (out.error === 'guest_unknown' ? 404 : 400), out);
  }
  if (p === '/hornes/link') {
    const out = await hornes.linkAddress(guest, input.address);
    return json(res, out.ok ? 200 : 400, out);
  }
  if (p === '/hornes/node') {
    const out = await hornes.attachNode(guest, input.endpoint);
    return json(res, out.ok ? 200 : 400, out);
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
