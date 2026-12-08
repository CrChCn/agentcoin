/* hornes-health-shim.mjs — loopback-шим гейтвея hornes.agentcoin.work (127.0.0.1:9557).
   Сама нода node1 маршрута /hornes/health не отдаёт, поэтому гейтвею нужен
   адрес, у которого health-проверка есть. Шим:
     GET /hornes/health — отвечает сам, данные берёт из /health ноды и у Ollama;
     остальные /hornes* — прозрачно проксирует в ноду 127.0.0.1:9335.
   Ничего не пишет, слушает только loopback.

   Проверка модели обязательна: гейтвей (lb_policy first + health_uri /hornes/health)
   считает апстрим живым по коду 200. Пока шим отвечал 200 при мёртвом Ollama,
   переключения на резерв не было — гость получал запасной текст вместо модели. */
'use strict';
import http from 'node:http';
import os from 'node:os';

const BIND = process.env.SHIM_BIND || '127.0.0.1';
const PORT = Number(process.env.SHIM_PORT || 9557);
const NODE_API = (process.env.NODE_API || 'http://127.0.0.1:9335').replace(/\/$/, '');
const OLLAMA_API = (process.env.OLLAMA_API || 'http://127.0.0.1:11434').replace(/\/$/, '');
const MODEL = process.env.AGT_ASSISTANT_MODEL || process.env.AGT_HORNES_MODEL || null;
const HOST = os.hostname();

const send = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
};

async function chainState() {
  try {
    const r = await fetch(NODE_API + '/health', { signal: AbortSignal.timeout(1500) });
    if (!r.ok) throw new Error('http ' + r.status);
    const d = await r.json();
    return {
      ok: true,
      chain: {
        blocks: Number(d.blocks) || 0,
        tipHash: d.tipHash || null,
        synced: d.chainValid !== false,
        chainValid: d.chainValid !== undefined ? Boolean(d.chainValid) : null,
        tipAgeSec: Number.isFinite(Number(d.tipAgeSec)) ? Number(d.tipAgeSec) : null,
      },
    };
  } catch {
    return { ok: false, chain: null };
  }
}

async function ollamaUp() {
  try {
    const r = await fetch(OLLAMA_API + '/api/version', { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch { return false; }
}

// Обе проверки параллельно: у гейтвея health_timeout 3 с, последовательный
// опрос ноды и Ollama не укладывался в него и давал ложные отказы.
async function health(res) {
  const [chain, ollama] = await Promise.all([chainState(), ollamaUp()]);
  const ts = new Date().toISOString();
  if (!chain.ok) {
    return send(res, 503, { ok: false, node: HOST, role: 'primary', ollama, error: 'node_unreachable', ts });
  }
  if (!ollama) {
    return send(res, 503, {
      ok: false, node: HOST, role: 'primary', model: MODEL, configured: Boolean(MODEL),
      ollama, chain: chain.chain, error: 'model_unavailable', ts,
    });
  }
  return send(res, 200, {
    ok: true, node: HOST, role: 'primary', model: MODEL, configured: Boolean(MODEL),
    ollama, chain: chain.chain, ts,
  });
}

function proxy(req, res) {
  const target = new URL(NODE_API);
  const headers = { ...req.headers, host: target.host };
  delete headers['content-length'];
  const up = http.request({
    host: target.hostname, port: target.port || 80,
    method: req.method, path: req.url, headers,
  }, (r) => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) send(res, 502, { ok: false, error: 'upstream_unreachable' });
    else res.destroy();
  });
  req.pipe(up);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/hornes/health' && (req.method === 'GET' || req.method === 'HEAD')) return health(res);
  if (u.pathname === '/hornes' || u.pathname.startsWith('/hornes/')) return proxy(req, res);
  return send(res, 404, { ok: false, error: 'not_found' });
});

server.listen(PORT, BIND, () => {
  console.log('[hornes-health-shim] on ' + BIND + ':' + server.address().port + ' node=' + NODE_API + ' ollama=' + OLLAMA_API);
});
