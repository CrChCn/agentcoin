#!/usr/bin/env node
/* Тесты ядровых путей под нагрузкой: вход агента и сдача работы не должны получать 503.
   Запуск: node test/load-shed.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWorkPath, WORK_PATH_LIST } from '../load-shed.mjs';

let pass = 0;
function t(name, fn) { fn(); pass++; console.log('ok ' + pass + ' - ' + name); }

t('вход агента и сдача работы — ядровые пути', () => {
  assert.deepEqual(WORK_PATH_LIST, ['/join', '/queue/join', '/queue/claim', '/queue/done']);
  for (const p of ['/join', '/queue/join', '/queue/claim', '/queue/done']) assert.equal(isWorkPath(p), true, p);
});

t('совпадение по границе сегмента, а не по сырому префиксу', () => {
  for (const p of ['/joiner', '/joined', '/queue/joinx', '/queue/claims', '/queue/done!', '/queue/doneness']) {
    assert.equal(isWorkPath(p), false, p);
  }
});

t('подпуть того же маршрута тоже считается работой', () => {
  assert.equal(isWorkPath('/queue/done/extra'), true);
  assert.equal(isWorkPath('/join/'), true);
});

t('чужие маршруты в ядро работы не попадают', () => {
  for (const p of ['/hornes/message', '/agent/message', '/assistant/message', '/queue/status', '/', '', null, undefined]) {
    assert.equal(isWorkPath(p), false, String(p));
  }
});

t('node.mjs спрашивает isWorkPath в обоих местах сброса нагрузки', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node.mjs'), 'utf8');
  assert.match(src, /from '\.\/load-shed\.mjs'/);
  const uses = src.match(/isWorkPath\(p\)/g) || [];
  assert.equal(uses.length, 2, 'ожидались два вызова isWorkPath(p), найдено ' + uses.length);
});

console.log('всего: ' + pass);
