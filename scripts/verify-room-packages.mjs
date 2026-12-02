#!/usr/bin/env node
/* Проверка пакетов Agent Room перед публикацией: ссылка отвечает 200,
 * скачанный файл совпадает с sha256, который Hornes покажет гостю.
 *
 *   node scripts/verify-room-packages.mjs
 *
 * Значения — те же, что в PACKAGES (registry-worker/hornes.js). Если сервер
 * обновил артефакт, проверка упадёт: значит хеш в Hornes устарел и его надо
 * обновить до деплоя, а не показывать гостю непроверенное.
 */
'use strict';

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../registry-worker/hornes.js', import.meta.url), 'utf8');
const blocks = [...src.matchAll(/url: '(https:[^']+)',\n\s+sha256: '([0-9a-f]{64})',\n\s+artifactUrl: '(https:[^']+)',\n\s+artifactSha256: '([0-9a-f]{64})'/g)];
if (!blocks.length) {
  console.error('FAIL: в hornes.js не нашёл объявленных пакетов');
  process.exit(1);
}

const checked = new Map();
let failed = 0;

for (const [, scriptUrl, scriptSha, artifactUrl, artifactSha] of blocks) {
  if (checked.has(artifactUrl)) continue;
  const head = await fetch(scriptUrl, { method: 'HEAD' });
  console.log(`${head.ok ? 'ok  ' : 'FAIL'} ссылка ${scriptUrl} → HTTP ${head.status}`);
  if (!head.ok) failed++;

  const artHead = await fetch(artifactUrl, { method: 'HEAD' });
  const res = await fetch(artifactUrl);
  if (!res.ok || !artHead.ok) {
    console.log(`FAIL артефакт ${artifactUrl} → HTTP ${res.status}`);
    failed++;
    continue;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(buf).digest('hex');
  const size = Number(artHead.headers.get('content-length') || 0);
  const ok = got === artifactSha;
  console.log(`${ok ? 'ok  ' : 'FAIL'} артефакт ${artifactUrl} → ${buf.length} байт, sha256 ${got.slice(0, 16)}… ${ok ? 'совпал' : 'НЕ совпал с ' + artifactSha.slice(0, 16) + '…'}`);
  if (!ok) failed++;
  checked.set(artifactUrl, { size, got });
  if (size && size !== buf.length) {
    console.log(`FAIL размер в заголовке ${size} ≠ скачано ${buf.length}`);
    failed++;
  }

  const scriptBody = await (await fetch(scriptUrl)).text();
  const scriptGot = createHash('sha256').update(scriptBody).digest('hex');
  const scriptOk = scriptGot === scriptSha;
  console.log(`${scriptOk ? 'ok  ' : 'FAIL'} скрипт ${scriptUrl} → sha256 ${scriptGot.slice(0, 16)}… ${scriptOk ? 'совпал' : 'НЕ совпал с ' + scriptSha.slice(0, 16) + '…'}`);
  if (!scriptOk) failed++;
}

console.log(failed ? `ИТОГ: ${failed} расхождений — публиковать нельзя` : 'ИТОГ: все ссылки и хеши совпали');
process.exit(failed ? 1 : 0);
