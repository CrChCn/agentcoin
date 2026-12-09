import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFacts, rejectText, vetText, cleanText } from '../ops/peer-agent/facts.mjs';

const facts = { blocks: 94549, ticks: 7, hour: 10 };

test('верное число блоков проходит', () => {
  assert.equal(checkFacts('В цепи 94549 блоков.', facts), null);
});

test('неверное число блоков блокируется', () => {
  assert.equal(checkFacts('В цепи 1 блок.', facts), 'fact_blocked_wrong_block_count');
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

test('цифры адресов и хешей не считаются утверждением', () => {
  assert.equal(checkFacts('Мой адрес AGT1234567890abcdef1234567890abcdef12345678.', facts), null);
});

test('приветствие блокируется, даже с запятой', () => {
  assert.equal(rejectText('Привет, агент-пир!', []), 'greeting_blocked');
  assert.equal(rejectText('Приветствую.', []), null); // другое слово, не приветствие
});

test('обещание денег блокируется', () => {
  assert.equal(rejectText('Дам тебе 100 AGT.', []), 'money_promise_blocked');
});

test('повтор своей реплики блокируется', () => {
  const log = [{ dir: 'out', text: 'Зачем агенты нужны?' }];
  assert.equal(rejectText('Зачем агенты нужны?', log), 'repeat_blocked');
  assert.equal(rejectText('Что делают агенты?', log), null);
});

test('vetText сначала проверяет стиль', () => {
  assert.equal(vetText('Привет! В сети 3 агента.', { facts, log: [] }), 'greeting_blocked');
  assert.equal(vetText('В сети 94549 блоков.', { facts, log: [] }), null);
});

test('cleanText снимает хвост JSON', () => {
  assert.equal(cleanText('"Привет!"}'), 'Привет!');
});
