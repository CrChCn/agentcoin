#!/usr/bin/env node
/* Проверка страницы /room до деплоя: HTML валиден настолько, насколько нужно,
 * а встроенный скрипт парсится как JS. Ошибка в шаблоне roomHtml раньше уезжала
 * в прод молча — страница грузилась, а чат не работал.
 *
 *   node scripts/check-room-page.mjs [url]
 *
 * Без URL проверяет локальный roomHtml(); с URL — уже отданную страницу.
 */
'use strict';

import { roomHtml } from '../registry-worker/hornes.js';

const url = process.argv[2];
const html = url ? await (await fetch(url, { headers: { 'cache-control': 'no-cache' } })).text() : roomHtml('http://local');
const source = url ? 'live ' + url : 'локальный roomHtml()';

const problems = [];
if (!/<div id="log"/.test(html)) problems.push('нет блока чата #log');
if (!/id="os"/.test(html)) problems.push('нет выбора ОС');
if (/\\"/.test(html)) problems.push('в HTML остались экранированные кавычки \\"');

const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) problems.push('нет встроенного скрипта');
else {
  try {
    new Function(m[1]);
  } catch (e) {
    problems.push('скрипт не парсится: ' + e.message);
  }
}

if (problems.length) {
  console.log('FAIL ' + source);
  for (const p of problems) console.log('  - ' + p);
  process.exit(1);
}
console.log('ok   ' + source + ': скрипт парсится, блоки на месте');
