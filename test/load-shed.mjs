#!/usr/bin/env node
/* Тесты щита нагрузки: какие пути не получают 503 при перегрузке.
   Запуск: node test/load-shed.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCorePath, isWorkPath, WORK_PATH_LIST } from '../load-shed.mjs';

let pass = 0;
function t(name, fn) { fn(); pass++; console.log('ok ' + pass + ' - ' + name); }

t('вход агента и сдача работы — ядровые пути', () => {
  assert.deepEqual(WORK_PATH_LIST, ['/join', '/queue/join', '/queue/claim', '/queue/done']);
  for (const p of ['/join', '/queue/join', '/queue/claim', '/queue/done']) {
    assert.equal(isWorkPath(p), true, p);
    assert.equal(isCorePath(p), true, p);
  }
});

t('точно названные пути в ядре без слэша на конце', () => {
  // Старый шаблон требовал слэш после пути: эти маршруты получали 503 под нагрузкой.
  for (const p of ['/life', '/health', '/info', '/tx', '/blocks', '/queue/status', '/stats', '/index', '/mine', '/headers']) {
    assert.equal(isCorePath(p), true, p);
  }
});

t('ядро распространяется на подпути', () => {
  for (const p of ['/tx/preflight', '/block/submit/abc', '/identity/register', '/cabinet/challenge',
    '/escrow/state', '/jobs/state', '/dxe/book', '/security/banlist', '/jail/state', '/mbc20/book']) {
    assert.equal(isCorePath(p), true, p);
  }
});

t('страницы, тексты и docs считаются ядром', () => {
  for (const p of ['/imperial', '/imperial.html', '/terminal.html', '/chat', '/agent.html',
    '/create-wallet.html', '/panel.js', '/policy.json', '/agent.txt', '/mbc20.txt', '/docs/GUEST-NODE.md']) {
    assert.equal(isCorePath(p), true, p);
  }
});

t('совпадение по границе сегмента, а не по сырому префиксу', () => {
  for (const p of ['/joiner', '/queue/joinx', '/queue/claims', '/queue/doneness', '/txlist',
    '/lifeline', '/minefield', '/agentx', '/agentx.txt', '/policyman']) {
    assert.equal(isCorePath(p), false, p);
  }
});

t('чужие маршруты и мусор в ядро не попадают', () => {
  // /agent/message в ядре был и раньше: страница /agent покрывает свои подпути.
  for (const p of ['/hornes/message', '/assistant/message', '/nope', '/', '', null, undefined]) {
    assert.equal(isCorePath(p), false, String(p));
  }
});

t('node.mjs спрашивает isCorePath в обоих местах сброса нагрузки', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node.mjs'), 'utf8');
  assert.match(src, /import \{ isCorePath \} from '\.\/load-shed\.mjs'/);
  assert.equal((src.match(/!isCorePath\(p\)/g) || []).length, 2);
  assert.doesNotMatch(src, /CORE_PATH_RE/);
});

console.log('всего: ' + pass);
