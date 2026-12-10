#!/usr/bin/env node
/* verify-receipts.mjs — проверить журнал квитанций чужой ноды.

   Использование:
     node verify-receipts.mjs https://peer-a.example
     node verify-receipts.mjs receipts.json      # файл с ответом /receipts

   Проверка не доверяет хосту: подпись журнала сверяется с ключом из самого
   журнала, адрес — с этим ключом, каждая запись — по четырём подписям.
   Печать короткая: сколько записей, сколько AGT, что не сошлось.
*/
'use strict';

import fs from 'node:fs';
import {
  verifyReceiptJournal, verifyReceiptEntry,
} from './peer-receipts.mjs';

function fail(text) {
  process.stderr.write(text + '\n');
  process.exit(1);
}

async function load(input) {
  if (/^https?:\/\//i.test(input)) {
    const url = input.replace(/\/+$/, '') + '/receipts';
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) fail('http_' + res.status + ' ' + url);
    return res.json();
  }
  return JSON.parse(fs.readFileSync(input, 'utf8'));
}

const input = process.argv[2];
if (!input) fail('usage: verify-receipts.mjs <url|file>');

const body = await load(input);
const entries = Array.isArray(body?.entries) ? body.entries : [];
const journal = body?.journal;

const out = verifyReceiptJournal(journal, { entries, maxAgeSec: 0 });
if (!out.ok) fail('journal: ' + out.reason);

let bad = 0;
for (const entry of entries) {
  const check = verifyReceiptEntry(entry);
  if (!check.ok) {
    bad += 1;
    process.stderr.write('bad ' + String(entry?.dealId || '?').slice(0, 12) + ': ' + check.reason + '\n');
  }
}

process.stdout.write(JSON.stringify({
  ok: bad === 0,
  address: out.address,
  count: out.count,
  paidAtomic: out.paidAtomic,
  bad,
}, null, 2) + '\n');
if (bad) process.exit(2);
