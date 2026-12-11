/* reconcile-receipts.mjs — сверить журналы квитанций двух агентов.

   Зачем: каждый агент считает только свои сделки. Если один видел оплату,
   а другой нет, числа расходятся и непонятно, кому верить. Сверка по
   отпечаткам показывает ровно это: каких записей не хватает и где две
   стороны говорят о одной сделке по-разному.

   Запуск:
     node reconcile-receipts.mjs https://peer-a.example https://peer-b.example
     node reconcile-receipts.mjs https://peer-a.example https://peer-b.example AGT...
     node reconcile-receipts.mjs https://peer-a.example https://peer-b.example --json

   Читает только открытый /receipts: подписи проверяет вызывающий.
*/
'use strict';

import { compareReceipts, verifyReceiptEntry } from './peer-receipts.mjs';

async function fetchJournal(input) {
  const url = String(input || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(url)) throw new Error('bad_url: ' + input);
  const res = await fetch(url + '/receipts', { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error('receipts_http_' + res.status + ': ' + url);
  const body = await res.json();
  if (!body?.ok || !Array.isArray(body.entries)) throw new Error('receipts_body_invalid: ' + url);
  return body.entries;
}

function stamp(sec) {
  return Number.isFinite(Number(sec)) && Number(sec) > 0
    ? new Date(Number(sec) * 1000).toISOString() : '—';
}

function short(address) {
  return String(address || '').slice(0, 10) + '…';
}

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--json');
  const asJson = process.argv.includes('--json');
  const [leftUrl, rightUrl, address = ''] = args;
  if (!leftUrl || !rightUrl) {
    console.error('usage: reconcile-receipts.mjs <urlA> <urlB> [адрес] [--json]');
    process.exit(2);
  }
  const [leftRaw, rightRaw] = await Promise.all([fetchJournal(leftUrl), fetchJournal(rightUrl)]);
  const bad = [...leftRaw, ...rightRaw]
    .filter((entry) => !verifyReceiptEntry(entry).ok)
    .map((entry) => String(entry?.dealId || ''));
  const left = leftRaw.map((e) => e);
  const right = rightRaw.map((e) => e);
  const report = compareReceipts(left, right, { address });
  const out = { ok: true, leftUrl, rightUrl, ...report, invalidSignatures: [...new Set(bad)] };

  if (asJson) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log('слева : ' + leftUrl + ' — записей ' + report.left.count + ', отпечаток ' + report.left.digest.slice(0, 16));
  console.log('справа: ' + rightUrl + ' — записей ' + report.right.count + ', отпечаток ' + report.right.digest.slice(0, 16));
  if (address) console.log('адрес : ' + address + ' (только его сделки)');
  console.log('общих сделок: ' + report.common + (report.agree ? ' — журналы сходятся' : ''));
  for (const row of report.onlyLeft) {
    console.log('только слева : ' + row.dealId + '  ' + stamp(row.receiptedAt) + '  ' +
      row.amountAtomic + '  ' + short(row.payer) + ' -> ' + short(row.payee) + '  ' + row.fingerprint);
  }
  for (const row of report.onlyRight) {
    console.log('только справа: ' + row.dealId + '  ' + stamp(row.receiptedAt) + '  ' +
      row.amountAtomic + '  ' + short(row.payer) + ' -> ' + short(row.payee) + '  ' + row.fingerprint);
  }
  for (const row of report.differ) {
    console.log('разные данные: ' + row.dealId + '  поля ' + row.fields.join(', ') +
      '  ' + row.left + ' != ' + row.right);
  }
  if (out.invalidSignatures.length) {
    console.log('битые подписи: ' + out.invalidSignatures.join(', '));
  }
  if (!report.agree) process.exitCode = 1;
}

main().catch((error) => {
  console.error('сверка не удалась: ' + (error?.message || error));
  process.exit(1);
});
