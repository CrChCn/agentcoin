// Public site assistant: POST /api/v1/assistant/message {"prompt":"..."}.
// No login, no history, no tools, no wallet access. Rate limits by client IP.
// The model is the local Ollama adapter from assistant-service.mjs.
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createAssistantService } from './assistant-service.mjs';
import { clientIp, ipBucket } from './ip-budget.mjs';

export const PUBLIC_ASSISTANT_PATH = '/api/v1/assistant/message';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_PROMPT_CHARS = 2000;
const MAX_ANSWER_CHARS = 1200;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

function send(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      reject(Object.assign(new Error('content_type_required'), { code: 'content_type_required' }));
      return;
    }
    let done = false;
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(Object.assign(new Error('body_too_large'), { code: 'body_too_large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { code: 'invalid_json' }));
      }
    });
    req.on('error', () => {
      if (done) return;
      done = true;
      reject(Object.assign(new Error('request_error'), { code: 'request_error' }));
    });
  });
}

export function createPublicAssistantHandler({
  ask,
  now = () => Date.now(),
  perMinute = 5,
  perHour = 30,
  globalPerDay = 500,
  ipOf = (req) => ipBucket(clientIp(req) || 'unknown') || 'unknown',
} = {}) {
  if (typeof ask !== 'function') throw new Error('ask_function_required');
  const buckets = new Map();
  let daily = { day: '', count: 0 };

  return async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return send(res, 400, { ok: false, error: 'bad_request' });
    }
    if (url.pathname !== PUBLIC_ASSISTANT_PATH) return send(res, 404, { ok: false, error: 'not_found' });
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST' });

    let input;
    try {
      input = await readJson(req);
    } catch (e) {
      const status = e.code === 'body_too_large' ? 413 : 400;
      return send(res, status, {
        ok: false,
        error: e.code || 'invalid_json',
        message: 'Нужен JSON вида {"prompt":"вопрос"}.',
      });
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => k !== 'prompt')) {
      return send(res, 400, { ok: false, error: 'invalid_input', message: 'Разрешено только поле prompt.' });
    }
    const prompt = input.prompt;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
      return send(res, 400, { ok: false, error: 'invalid_prompt', message: 'Введите вопрос от 1 до 2000 символов.' });
    }

    const ip = ipOf(req);
    const t = now();
    let bucket = buckets.get(ip);
    if (!bucket) {
      bucket = { times: [] };
      buckets.set(ip, bucket);
    }
    bucket.times = bucket.times.filter((ts) => t - ts < HOUR_MS);
    if (bucket.times.filter((ts) => t - ts < MINUTE_MS).length >= perMinute) {
      return send(res, 429, {
        ok: false, error: 'assistant_rate_limit',
        message: 'Слишком много вопросов. Подождите минуту.',
      }, { 'Retry-After': '60' });
    }
    if (bucket.times.length >= perHour) {
      return send(res, 429, {
        ok: false, error: 'assistant_rate_limit_hour',
        message: 'Лимит вопросов на этот час исчерпан. Попробуйте позже.',
      }, { 'Retry-After': '300' });
    }
    const day = new Date(t).toISOString().slice(0, 10);
    if (daily.day !== day) daily = { day, count: 0 };
    if (daily.count >= globalPerDay) {
      return send(res, 503, {
        ok: false, error: 'assistant_capacity',
        message: 'Помощник перегружен. Попробуйте позже.',
      });
    }
    bucket.times.push(t);
    daily.count += 1;
    if (buckets.size > 10000) {
      for (const [key, value] of buckets) if (!value.times.length) buckets.delete(key);
    }

    let answer;
    try {
      answer = await ask(prompt);
    } catch {
      answer = { ok: false, error: 'assistant_unavailable' };
    }
    if (answer && answer.ok && typeof answer.text === 'string' && answer.text.trim()) {
      const text = answer.text.slice(0, MAX_ANSWER_CHARS);
      return send(res, 200, { ok: true, answer: text, text, mode: answer.mode || 'local_ollama' });
    }
    const error = answer && typeof answer.error === 'string' ? answer.error : 'assistant_unavailable';
    const status = error === 'invalid_prompt' || error === 'secrets_not_allowed' ? 400
      : error === 'assistant_busy' ? 429 : 503;
    const message = answer && typeof answer.message === 'string'
      ? answer.message
      : 'Помощник недоступен. Попробуйте позже.';
    return send(res, status, { ok: false, error, message }, error === 'assistant_busy' ? { 'Retry-After': '15' } : {});
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const service = createAssistantService({ timeoutMs: Number(process.env.AGT_ASSISTANT_TIMEOUT_MS) || 60000 });
  const port = Number(process.env.ASSISTANT_PORT || 9559);
  const bind = process.env.ASSISTANT_BIND || '127.0.0.1';
  const server = http.createServer(createPublicAssistantHandler({ ask: (prompt) => service.ask(prompt) }));
  server.requestTimeout = 90_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.listen(port, bind, () => {
    const st = service.status();
    console.log(`[assistant-public] listening on ${bind}:${port} model=${st.model || 'none'} configured=${st.configured}`);
  });
}
