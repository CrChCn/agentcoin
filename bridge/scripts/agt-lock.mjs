#!/usr/bin/env node
/* agt-lock.mjs — перевод AGT в кастоди моста с memo wagt:0x<адрес в Base>.
   Скрипт запускается там, где лежит файл ключей ноды (обычно node1), ключ
   читается с диска и никогда не печатается. Подпись строится локально.

   Шаги:
     1) проверка аргументов: откуда, кому, сколько, memo;
     2) проверка баланса и того, что ключ от адреса есть в wallets.json;
     3) сборка tx, txid = txDigest(tx), подпись signTransaction;
     4) отправка на POST /tx и ожидание txid в блоке.

   Режимы:
     без --execute — только проверка и план (ничего не отправляет);
     --execute     — отправить настоящую транзакцию.

   Переменные:
     AGT_NODE_URL   нода Agentcoin (по умолчанию http://127.0.0.1:9335)
     AGT_WALLETS    файл ключей (по умолчанию /opt/agentcoin-node/data/wallets.json)
     AGT_CORE       путь к core.mjs ноды (по умолчанию /opt/agentcoin-node/src/core.mjs)
     AGT_WAIT_S     сколько секунд ждать попадания в блок (по умолчанию 180)

   Пример:
     node bridge/scripts/agt-lock.mjs --from AGT5476bf… --to AGT85ee0… \
       --amount 240000 --memo wagt:0xfac3…

   Для трат из казны (адрес политики 2-of-3) добавь --sig2 AGT<адрес подписанта>:
     node bridge/scripts/agt-lock.mjs --from AGT85ee0… --to AGT… --amount 800000 \
       --memo wagt:0x… --sig2 AGTc0eba97… --execute
   ============================================================ */
'use strict';

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const NODE_URL = (process.env.AGT_NODE_URL || 'http://127.0.0.1:9335').replace(/\/+$/, '');
const WALLETS = process.env.AGT_WALLETS || '/opt/agentcoin-node/data/wallets.json';
const CORE = process.env.AGT_CORE || '/opt/agentcoin-node/src/core.mjs';
const WAIT_S = Number(process.env.AGT_WAIT_S || 180);
const EXECUTE = process.argv.includes('--execute');

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1 || i + 1 >= process.argv.length) return fallback;
  return process.argv[i + 1];
}
function die(msg) {
  console.error('error: ' + msg);
  process.exit(1);
}
function log(msg) {
  console.log(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FROM = arg('from');
const TO = arg('to');
const AMOUNT = Number(arg('amount'));
const MEMO = arg('memo', '');

if (!FROM || !TO || !AMOUNT) {
  die('нужны --from, --to и --amount. Пример: --from AGT… --to AGT… --amount 240000 --memo wagt:0x…');
}
if (!/^AGT[0-9a-f]{40}$/i.test(FROM) || !/^AGT[0-9a-f]{40}$/i.test(TO)) {
  die('адреса должны быть в формате AGT + 40 hex-символов');
}
// Перевод самому себе — единственный способ сделать настоящую блокировку без второго
// кастоди: баланс не меняется, а tx с memo попадает в цепь.
if (FROM === TO && !process.argv.includes('--allow-self')) {
  die('отправитель и получатель совпадают: добавь --allow-self, если это блокировка');
}
if (!Number.isFinite(AMOUNT) || AMOUNT <= 0) die('--amount должен быть положительным числом');
// memo моста — строго wagt:0x<40 hex>; другой memo разрешён для служебных переводов.
if (MEMO.startsWith('wagt:') && !/^wagt:0x[0-9a-fA-F]{40}$/.test(MEMO)) {
  die('memo моста должно быть ровно wagt:0x + 40 hex-символов (адрес в Base)');
}
if (MEMO.length > 120) die('memo длиннее 120 символов — нода отклонит');

if (!fs.existsSync(WALLETS)) die(`нет файла ключей ${WALLETS} — запусти скрипт на node1`);
if (!fs.existsSync(CORE)) die(`нет core.mjs по пути ${CORE} — задай AGT_CORE`);

const all = JSON.parse(fs.readFileSync(WALLETS, 'utf8'));
const wallet = all[FROM];
if (!wallet || !wallet.privKey || !wallet.pub) {
  die(`ключа от ${FROM} нет в ${WALLETS} — подписать нечем`);
}

const core = await import(pathToFileURL(CORE).href);
const { signTransaction, txDigest } = core;
if (typeof signTransaction !== 'function' || typeof txDigest !== 'function') {
  die(`в ${CORE} нет signTransaction/txDigest`);
}

async function api(method, route, body = null) {
  const res = await fetch(NODE_URL + route, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text.slice(0, 200) }; }
  return { status: res.status, body: parsed };
}

async function balanceOf(address) {
  const r = await api('GET', '/cabinet/' + address);
  if (r.status !== 200) die(`нода не отдала баланс ${address}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  const b = Number(r.body.balance ?? r.body.bal);
  if (!Number.isFinite(b)) die('нода вернула баланс в неожиданном формате');
  return b;
}

const info = await api('GET', '/info');
if (info.status !== 200) die(`нода ${NODE_URL} не отвечает: ${info.status}`);
log(`нода:        ${NODE_URL} (высота ${info.body.blocks})`);

const [balFrom, balTo] = [await balanceOf(FROM), await balanceOf(TO)];
log(`откуда:      ${FROM} — ${balFrom} AGT`);
log(`кастоди:     ${TO} — ${balTo} AGT`);
log(`перевод:     ${AMOUNT} AGT`);
log(`memo:        ${MEMO || '(без memo)'}`);

if (balFrom < AMOUNT) die(`на ${FROM} только ${balFrom} AGT, нужно ${AMOUNT}`);

const tx = {
  from: FROM,
  fromPub: wallet.pub,
  to: TO,
  amount: AMOUNT,
  nonce: Date.now(),
  ts: Math.floor(Date.now() / 1000),
  memo: MEMO,
};
tx.txid = txDigest(tx);
tx.signature = signTransaction(tx, wallet.privKey);
log(`txid:        ${tx.txid}`);
log(`подпись:     есть (ключ не печатался)`);

// Вторая подпись казны (2-of-3): нужна, когда from — адрес политики.
const SIG2 = arg('sig2');
if (SIG2) {
  if (!/^AGT[0-9a-f]{40}$/i.test(SIG2)) die('--sig2: нужен AGT-адрес подписанта казны');
  if (SIG2 === FROM) die('--sig2 совпадает с отправителем: нужен второй ключ, не тот же');
  const second = all[SIG2];
  if (!second || !second.privKey || !second.pub) die(`ключа от ${SIG2} нет в ${WALLETS}`);
  tx.sig2 = signTransaction(tx, second.privKey);
  tx.sig2Pub = second.pub;
  log(`вторая подпись: есть, от ${SIG2} (ключ не печатался)`);
}

if (!EXECUTE) {
  log('\nэто был просмотр: транзакция НЕ отправлена. Добавь --execute.');
  process.exit(0);
}

const sent = await api('POST', '/tx', tx);
if (sent.status !== 200 && sent.status !== 201) {
  die(`нода отклонила перевод: ${sent.status} ${JSON.stringify(sent.body).slice(0, 300)}`);
}
log(`\nотправлено в mempool: ${JSON.stringify(sent.body).slice(0, 200)}`);

async function findTx(txid) {
  const page = await api('GET', '/blocks?from=0&limit=1').catch(() => null);
  const tip = Number(page?.body?.blocks?.[0]?.height ?? 0);
  const from = Math.max(0, tip - 200);
  const r = await api('GET', `/blocks?from=${from}&limit=200`).catch(() => null);
  for (const b of r?.body?.blocks || []) {
    for (const t of b.txs || []) if (String(t.txid).toLowerCase() === txid.toLowerCase()) return { height: b.height, tx: t };
  }
  return null;
}

let hit = await findTx(tx.txid);
for (let i = 0; i < WAIT_S / 3 && !hit; i++) {
  await sleep(3000);
  hit = await findTx(tx.txid);
}
if (!hit) {
  log(`\nвнимание: txid ${tx.txid} пока не в блоке. Не создавай новый перевод — сначала проверь этот.`);
  process.exit(2);
}
log(`\nв блоке ${hit.height}: ${JSON.stringify(hit.tx).slice(0, 300)}`);
log(`баланс кастоди после: ${await balanceOf(TO)} AGT`);
log(`TXID=${tx.txid}`);
