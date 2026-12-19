import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createPublicAssistantHandler, PUBLIC_ASSISTANT_PATH } from '../assistant-public.mjs';

async function start(t, options = {}) {
  const calls = [];
  const handler = createPublicAssistantHandler({
    ask: options.ask || (async (prompt) => { calls.push(prompt); return { ok: true, text: 'Ответ модели.', mode: 'local_ollama' }; }),
    ipOf: (req) => String(req.headers['x-test-ip'] || '203.0.113.5'),
    ...options,
  });
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, headers = {}) => fetch(base + PUBLIC_ASSISTANT_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { base, post, calls };
}

test('public assistant: only POST JSON with one prompt field', async (t) => {
  const { base, post, calls } = await start(t);
  assert.equal((await fetch(base + PUBLIC_ASSISTANT_PATH)).status, 405);
  assert.equal((await fetch(base + '/api/v1/assistant/other', { method: 'POST' })).status, 404);
  assert.equal((await fetch(base + PUBLIC_ASSISTANT_PATH, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"prompt":"x"}' })).status, 400);
  assert.equal((await post('{bad json')).status, 400);
  assert.equal((await post({ prompt: 'x', address: 'AGT' + 'a'.repeat(40) })).status, 400);
  assert.equal((await post({ prompt: '   ' })).status, 400);
  assert.equal((await post({ prompt: 'x'.repeat(2001) })).status, 400);
  assert.equal((await post({})).status, 400);
  assert.equal(calls.length, 0);
});

test('public assistant: answers without login and returns text only', async (t) => {
  const { post, calls } = await start(t);
  const res = await post({ prompt: 'Что такое AgentCoin?' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.deepEqual(body, { ok: true, answer: 'Ответ модели.', text: 'Ответ модели.', mode: 'local_ollama' });
  assert.deepEqual(calls, ['Что такое AgentCoin?']);
});

test('public assistant: long model text is cut to a short answer', async (t) => {
  const { post } = await start(t, { ask: async () => ({ ok: true, text: 'а'.repeat(5000) }) });
  const res = await post({ prompt: 'расскажи всё' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.answer.length, 1200);
  assert.equal(body.text.length, 1200);
});

test('public assistant: per-IP rate limits and global daily cap', async (t) => {
  const { post, calls } = await start(t, { perMinute: 2, perHour: 3, globalPerDay: 3 });
  assert.equal((await post({ prompt: 'one' }, { 'x-test-ip': '203.0.113.7' })).status, 200);
  assert.equal((await post({ prompt: 'two' }, { 'x-test-ip': '203.0.113.7' })).status, 200);
  const limited = await post({ prompt: 'three' }, { 'x-test-ip': '203.0.113.7' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal((await post({ prompt: 'other ip' }, { 'x-test-ip': '203.0.113.8' })).status, 200);
  assert.equal((await post({ prompt: 'cap' }, { 'x-test-ip': '203.0.113.9' })).status, 503);
  assert.equal((await post({ prompt: 'cap' }, { 'x-test-ip': '203.0.113.9' })).status, 503);
  assert.deepEqual(calls, ['one', 'two', 'other ip']);
});

test('public assistant: model and secret errors are mapped to safe statuses', async (t) => {
  const results = [
    { ok: false, error: 'secrets_not_allowed', message: 'Не отправляйте ключи, мнемонику, пароли или токены.' },
    { ok: false, error: 'assistant_busy', message: 'Помощник занят.' },
    { ok: false, error: 'assistant_unavailable', message: 'Локальная модель не настроена.' },
  ];
  const { post } = await start(t, { ask: async () => results.shift(), perMinute: 10 });
  assert.equal((await post({ prompt: 'key=...' })).status, 400);
  const busy = await post({ prompt: 'q2' });
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get('retry-after'), '15');
  assert.equal((await post({ prompt: 'q3' })).status, 503);
});

test('public assistant: oversized body is rejected', async (t) => {
  const { post, calls } = await start(t);
  const res = await post({ prompt: 'x', pad: 'y'.repeat(20 * 1024) });
  assert.equal(res.status, 413);
  assert.equal(calls.length, 0);
});
