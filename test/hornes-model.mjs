import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHornesModel } from '../hornes-model.mjs';

const okBody = (text) => new Response(JSON.stringify({ message: { role: 'assistant', content: text } }), { status: 200 });

test('hornes-model: локальный ответ проходит и не ходит мимо Ollama', async () => {
  const calls = [];
  const model = createHornesModel({
    model: 'qwen2.5:1.5b',
    fetchFn: async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return okBody('Нода ставится пакетом с сайта, ключ остаётся у вас.'); },
  });
  const out = await model.ask('Этап гостя: знакомство. Вопрос: зачем мне нода?');
  assert.equal(out.ok, true);
  assert.match(out.text, /Нода/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(calls[0].body.model, 'qwen2.5:1.5b');
});

test('hornes-model: секреты и пустой вопрос не уходят в модель', async () => {
  let called = 0;
  const model = createHornesModel({ model: 'qwen2.5:1.5b', fetchFn: async () => { called++; return okBody('x'); } });
  assert.equal((await model.ask('private_key = abc123')).error, 'secrets_not_allowed');
  assert.equal((await model.ask('   ')).error, 'invalid_prompt');
  assert.equal(called, 0);
});

test('hornes-model: служебные метки промпта не попадают в ответ', async () => {
  const model = createHornesModel({ model: 'qwen2.5:1.5b', fetchFn: async () => okBody('Вопрос гостя: зачем монеты?\n\nОтвет: Чтобы платить за работу.') });
  const out = await model.ask('зачем монеты?');
  assert.equal(out.ok, true);
  assert.equal(out.text, 'Чтобы платить за работу.');
  const model2 = createHornesModel({ model: 'qwen2.5:1.5b', fetchFn: async () => okBody('Вот ответ гостю:\n\nПроверка: Всё в порядке.') });
  const out2 = await model2.ask('всё хорошо?');
  assert.equal(out2.text, 'Всё в порядке.');
});

test('hornes-model: журнал связывает answerId с моделью и результатом', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-model-'));
  const logFile = path.join(dir, 'calls.jsonl');
  const model = createHornesModel({ model: 'qwen2.5:1.5b', logFile, fetchFn: async () => okBody('Короткий ответ.') });
  const guest = 'a'.repeat(48);
  const out = await model.ask('вопрос', { answerId: 'h-test-1', guest });
  assert.equal(out.answerId, 'h-test-1');
  const line = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
  assert.equal(line.answerId, 'h-test-1');
  assert.equal(line.model, 'qwen2.5:1.5b');
  assert.equal(line.result, 'ok');
  assert.equal(line.ok, true);
  assert.ok(line.guestRef);
  assert.equal(JSON.stringify(line).includes(guest), false);
});

test('hornes-model: при одном слоте второй гость ждёт слот, а не получает отказ', async () => {
  let active = 0;
  let peak = 0;
  const model = createHornesModel({
    model: 'qwen2.5:1.5b', slots: 1,
    fetchFn: async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 40));
      active -= 1;
      return okBody('Ответ по очереди.');
    },
  });
  const [a, b] = await Promise.all([model.ask('первый'), model.ask('второй')]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(peak, 1);
});

test('hornes-model: два слота отвечают параллельно', async () => {
  let active = 0, peak = 0, calls = 0;
  const model = createHornesModel({
    model: 'qwen2.5:1.5b', slots: 2,
    fetchFn: async () => {
      calls += 1; active += 1; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 60));
      active -= 1;
      return okBody('Параллельный ответ.');
    },
  });
  const out = await Promise.all([model.ask('a'), model.ask('b')]);
  assert.equal(out.every((o) => o.ok), true);
  assert.equal(calls, 2);
  assert.equal(peak, 2);
});

test('hornes-model: очередь отдаёт слот в порядке прихода', async () => {
  const started = [];
  let active = 0, peak = 0;
  const model = createHornesModel({
    model: 'qwen2.5:1.5b', slots: 1, queueMax: 4,
    fetchFn: async (_url, opts) => {
      started.push(JSON.parse(opts.body).messages[1].content);
      active += 1; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 30));
      active -= 1;
      return okBody('Ответ из очереди.');
    },
  });
  const out = await Promise.all([model.ask('в1'), model.ask('в2'), model.ask('в3')]);
  assert.equal(out.every((o) => o.ok), true);
  assert.equal(peak, 1);
  assert.deepEqual(started, ['в1', 'в2', 'в3']);
});

test('hornes-model: переполненная очередь отвечает честно, а не молчаливым сценарием', async () => {
  const model = createHornesModel({
    model: 'qwen2.5:1.5b', slots: 1, queueMax: 1,
    fetchFn: async () => { await new Promise((r) => setTimeout(r, 60)); return okBody('Ответ.'); },
  });
  const first = model.ask('1');
  const second = model.ask('2');
  await new Promise((r) => setTimeout(r, 5));
  const third = await model.ask('3');
  assert.equal(third.ok, false);
  assert.equal(third.error, 'assistant_queue_full');
  assert.match(third.message, /Очередь Hornes заполнена/);
  const rest = await Promise.all([first, second]);
  assert.equal(rest.every((o) => o.ok), true);
});

test('hornes-model: ожидание дольше своего бюджета даёт queue_timeout', async () => {
  const model = createHornesModel({
    model: 'qwen2.5:1.5b', slots: 1, waitMs: 1000, timeoutMs: 5000,
    fetchFn: async () => { await new Promise((r) => setTimeout(r, 1500)); return okBody('Медленный ответ.'); },
  });
  const first = model.ask('долгий');
  await new Promise((r) => setTimeout(r, 20));
  const second = await model.ask('ждёт');
  assert.equal(second.ok, false);
  assert.equal(second.error, 'assistant_queue_timeout');
  await first;
});

test('hornes-model: ожидание в очереди не съедает бюджет ответа', async () => {
  const model = createHornesModel({
    model: 'qwen2.5:1.5b', slots: 1, waitMs: 5000, timeoutMs: 400,
    fetchFn: async () => { await new Promise((r) => setTimeout(r, 250)); return okBody('Ответ после ожидания.'); },
  });
  const t0 = Date.now();
  const [a, b] = await Promise.all([model.ask('первый'), model.ask('второй')]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  // Второй ждал слот ~250 мс и потом ещё ~250 мс отвечал: с общим бюджетом 400 мс
  // он получил бы сценарий, с двумя бюджетами — свой ответ.
  assert.equal(b.mode, 'model');
  assert.ok(Date.now() - t0 >= 450);
});

test('hornes-model: status показывает оба бюджета', async () => {
  const st = createHornesModel({ model: 'qwen2.5:1.5b', waitMs: 90000 }).status();
  assert.equal(st.waitMs, 90000);
  assert.equal(st.timeoutMs, 60000);
});

test('hornes-model: status показывает слоты, занятость и очередь', async () => {
  const model = createHornesModel({ model: 'qwen2.5:1.5b', slots: 3, queueMax: 5 });
  const st = model.status();
  assert.equal(st.slots, 3);
  assert.equal(st.queueMax, 5);
  assert.equal(st.active, 0);
  assert.equal(st.waiting, 0);
  const two = createHornesModel({ model: 'qwen2.5:1.5b' });
  assert.equal(two.status().slots, 2);
});

test('hornes-model: без модели честно сообщает, что не настроена', async () => {
  const model = createHornesModel({ model: '' });
  const st = model.status();
  assert.equal(st.configured, false);
  assert.equal((await model.ask('привет')).error, 'assistant_unavailable');
});

test('hornes-model: модель держится в памяти и получает вопрос без потерь', async () => {
  let body = null;
  const model = createHornesModel({
    model: 'qwen2.5:1.5b',
    fetchFn: async (_url, opts) => { body = JSON.parse(opts.body); return okBody('Короткий ответ.'); },
  });
  const out = await model.ask('зачем нужна нода?');
  assert.equal(out.ok, true);
  assert.equal(body.messages[1].content, 'зачем нужна нода?');
  assert.equal(body.keep_alive, '30m');
  assert.equal(body.options.num_predict, 120);
});

test('hornes-model: битый ответ провайдера не превращается в текст', async () => {
  const model = createHornesModel({ model: 'qwen2.5:1.5b', fetchFn: async () => new Response('{"message":{"role":"assistant","content":""}}', { status: 200 }) });
  const out = await model.ask('привет');
  assert.equal(out.ok, false);
  assert.equal(out.error, 'invalid_response');
});
