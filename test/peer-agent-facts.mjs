import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFacts, rejectText, vetText, cleanText } from '../ops/peer-agent/facts.mjs';

const facts = { blocks: 94549, ticks: 7, hour: 10, model: 'qwen2.5:7b-instruct-q2_K', service: 'agt-node', node: 'agentcoin-staging' };

test('верное число блоков проходит', () => {
  assert.equal(checkFacts('В цепи 94549 блоков.', facts), null);
});

test('неверное число блоков блокируется', () => {
  assert.equal(checkFacts('В цепи 1 блок.', facts), 'fact_blocked_wrong_block_count');
});

test('высота цепи сверяется с блоками', () => {
  assert.equal(checkFacts('Высота цепи 94549.', facts), null);
  assert.equal(checkFacts('Высота цепи 12.', facts), 'fact_blocked_wrong_block_count');
});

test('блоки без фактов блокируются', () => {
  assert.equal(checkFacts('В цепи много блоков.', {}), 'fact_blocked_no_facts');
});

test('выдуманное число агентов блокируется', () => {
  assert.equal(checkFacts('В сети 3 агента.', facts), 'fact_blocked_unknown_number_3');
});

test('верное число тиков проходит, неверное — нет', () => {
  assert.equal(checkFacts('У меня 7 тиков.', facts), null);
  assert.equal(checkFacts('У меня 2 тика.', facts), 'fact_blocked_wrong_tick_count');
});

test('цена или курс блокируются', () => {
  assert.equal(checkFacts('Курс AGT сегодня растёт.', facts), 'fact_blocked_price_claim');
  assert.equal(checkFacts('Цена — 10 долларов.', facts), 'fact_blocked_price_claim');
});

test('своя модель проходит, чужая — нет', () => {
  assert.equal(checkFacts('Я работаю на qwen2.5:7b.', facts), null);
  assert.equal(checkFacts('Я работаю на llama3.2:3b.', facts), 'fact_blocked_wrong_model');
  assert.equal(checkFacts('Я работаю на gpt-4.', facts), 'fact_blocked_wrong_model');
});

test('модель без фактов блокируется', () => {
  assert.equal(checkFacts('Я работаю на qwen2.5:7b.', {}), 'fact_blocked_no_facts');
});

test('верный сервис проходит, чужой — нет', () => {
  assert.equal(checkFacts('Сервис agt-node отвечает.', facts), null);
  assert.equal(checkFacts('Сервис fake-node-2 отвечает.', facts), 'fact_blocked_wrong_service');
});

test('верная нода проходит, чужая — нет', () => {
  assert.equal(checkFacts('Нода agentcoin-staging держит цепь.', facts), null);
  assert.equal(checkFacts('Нода node9-remote держит цепь.', facts), 'fact_blocked_wrong_service');
});

test('обычные слова после «сервис» и «нода» не сверяются', () => {
  assert.equal(checkFacts('Сервис сети работает.\nНода города далеко.', facts), null);
});

test('цифры адресов и хешей не считаются утверждением', () => {
  assert.equal(checkFacts('Мой адрес AGT1234567890abcdef1234567890abcdef12345678.', facts), null);
});

test('приветствие блокируется, даже с запятой', () => {
  assert.equal(rejectText('Привет, агент-пир!', []), 'greeting_blocked');
  assert.equal(rejectText('Приветствую.', []), null);
});

test('обещание денег блокируется', () => {
  assert.equal(rejectText('Дам тебе 100 AGT.', []), 'money_promise_blocked');
});

test('мусор из точек блокируется', () => {
  assert.equal(rejectText('...', []), 'too_short_blocked');
  assert.equal(rejectText('ок.', []), 'too_short_blocked');
  assert.equal(rejectText('Цепь растёт, блоки идут.', []), null);
});

test('повтор своей реплики блокируется', () => {
  const log = [{ dir: 'out', text: 'Зачем агенты нужны?' }];
  assert.equal(rejectText('Зачем агенты нужны?', log), 'repeat_blocked');
  assert.equal(rejectText('Что делают агенты?', log), null);
});

test('близкий повтор блокируется', () => {
  const log = [{ dir: 'out', text: 'Найдем собеседника для дискуссии.' }];
  assert.equal(rejectText('Найдем собеседника для дискуссии на-Agentcoin-сети.', log), 'near_repeat_blocked');
});

test('новая мысль после близкой фразы проходит', () => {
  const log = [{ dir: 'out', text: 'Найдем собеседника для дискуссии.' }];
  assert.equal(rejectText('Цепь держит один блок, проверять надо сам.', log), null);
});

test('входящие не считаются своими повторами', () => {
  const log = [{ dir: 'in', text: 'Найдем собеседника для дискуссии.' }];
  assert.equal(rejectText('Найдем собеседника для дискуссии.', log), null);
});

test('vetText сначала проверяет стиль', () => {
  assert.equal(vetText('Привет! В сети 3 агента.', { facts, log: [] }), 'greeting_blocked');
  assert.equal(vetText('В цепи 94549 блоков.', { facts, log: [] }), null);
});

test('cleanText снимает хвост JSON', () => {
  assert.equal(cleanText('"Привет!"}'), 'Привет!');
});
