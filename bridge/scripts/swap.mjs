#!/usr/bin/env node
/* ============================================================
   swap — один скрипт на весь обмен AGT ↔ sats.

   ЧТО РЕШАЕТ. Раньше своп — это пять команд руками: тикет, AGT-замок,
   ожидание BTC, забор BTC, выплата AGT. Здесь это одна команда. Шаги те же,
   правила те же (bridge/scripts/sats-swap.mjs, htlc-open.mjs, btc-htlc.mjs),
   меняется только обвязка: пауза на 3 подтверждения, проверки между шагами,
   журнал сделки.

   ПО УМОЛЧАНИЮ — DRY-RUN. Без --execute скрипт ничего не отправляет:
   читает сеть, проверяет тикет и ключи, печатает, что сделал бы.
   Деньги двигаются только с --execute, и только после того, как проверка
   Bitcoin-платежа вернула safe_to_confirm_agt.

   КОМАНДЫ: есть run, fund, status, refund, quote.
     run      весь своп: тикет → AGT-замок → ждать BTC → 3 подтверждения →
              забрать sats → забрать AGT (dry-run по умолчанию)
     fund     платёж в BTC-замок из своего UTXO (когда нет отдельного кошелька покупателя)
     status   только чтение: что уже сделано и что ждём (работает на закрытой сделке)
     quote    расчёт сделки по правилу цены: курс, комиссия, что получит каждая
              сторона. Только арифметика, в сеть не ходит
     report   итоги по журналу: сделки, sats, комиссии, средний процент
     refund   возврат своей стороны после таймлока (dry-run по умолчанию)

   ОДНА КОМАНДА. run --fund-utxo <txid:vout:sats> сам финансирует замок:
   если у покупателя нет отдельного кошелька, деньги на BTC-сторону берутся
   из своего UTXO (P2WPKH → P2WSH-замок + сдача). Подпись проверяется до отправки.

   КЛЮЧИ И СЕКРЕТ. Читаются из файлов (--keys, --ticket, --secret-file) и
   не печатаются. Секрет публикуется сам, в witness забора BTC — так и задумано.

   СЕТЬ. Нода AGT: --node (или AGT_NODE_URL), по умолчанию node1.
   Биткоин: --btc-api, по умолчанию Blockstream. Обе сети только читаются,
   пока не задан --execute.

   ЗАПУСК
     # показать состояние закрытой сделки, ничего не отправляя
     node bridge/scripts/swap.mjs status --ticket ticket.json \
       --btc-txid <платёж> --claim-txid <забор> --agt-claim-txid <выплата>

     # полный своп, просмотр
     node bridge/scripts/swap.mjs run --agt 100 --sats 50000 --keys ~/agt-swap-keys

     # полный своп, отправка
     ... --execute
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  sha256, bech32Decode, pubkeyOf, p2wpkhAddress, hash160,
  sighashV0, signWitness, verifySig, p2wpkhSpk, toSpk, serTx, txidOf, vsizeOf,
} from '../btc.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CORE = process.env.AGT_CORE || path.join(REPO, 'core.mjs');
const core = await import(pathToFileURL(CORE).href);
const { HTLC_PREFIX, txDigest, parseHtlcOpenMemo } = core;

// ---------- аргументы ----------
const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) { args.set('_cmd', a); continue; }
  const k = a.slice(2);
  const n = process.argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const cmd = args.get('_cmd') || 'status';
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const str = (k, d = '') => { const v = flag(k); return v === null || v === true ? d : String(v); };
const EXECUTE = Boolean(flag('execute')) && !flag('dry-run');
const JSON_OUT = Boolean(flag('json'));
const NODE = String(flag('node', process.env.AGT_NODE_URL || 'https://node1.agentcoin.work')).replace(/\/+$/, '');
const BTCPROBE = String(flag('btc-api', 'https://blockstream.info/api')).replace(/\/+$/, '');
const KEYS = flag('keys', process.env.AGT_SWAP_KEYS || '');
const SAT_PER_VB = num('fee-rate', 2);
const MIN_CONF = num('min-conf', 3);
// Лимиты сервиса. Нода их не знает: она видит только AGT и правило
// LARGE_TX_LIMIT = 100 AGT. Минимум в sats — забота свопа: ниже 50 000
// комиссии съедают сделку. --ignore-limits нужен только для малых проверок.
const MIN_SWAP_SATS = 50000;
const MAX_SWAP_AGT = 100;
// Адрес комиссии сервиса. Забор sats платит продавцу сумму минус комиссия,
// остаток уходит сюда вторым выходом в той же транзакции.
const SERVICE_BTC = str('service-address', process.env.SWAP_SERVICE_BTC || 'bc1q79fwtak08qsvahhwlkjfqwka6adskl0vgzjyfn');
function checkSwapLimits({ agt, sats }) {
  const errors = [];
  if (!(Number(sats) >= MIN_SWAP_SATS)) errors.push(`sats_below_min: ${sats} < ${MIN_SWAP_SATS}`);
  if (!(Number(agt) > 0) || Number(agt) > MAX_SWAP_AGT) errors.push(`agt_above_max: ${agt} > ${MAX_SWAP_AGT}`);
  return { ok: errors.length === 0, errors };
}
function enforceLimits({ agt, sats }, where) {
  const r = checkSwapLimits({ agt, sats });
  if (r.ok) return true;
  if (flag('ignore-limits')) {
    say(`      ВНИМАНИЕ: лимиты обойдены (--ignore-limits): ${r.errors.join('; ')}`);
    return true;
  }
  die('swap_limit_exceeded', { where, errors: r.errors, limits: { minSats: MIN_SWAP_SATS, maxAgt: MAX_SWAP_AGT } });
  return false;
}

// ---------- правило цены ----------
// Курс фиксированный: 1 AGT = 1 000 sats. Курс не рыночный — биржи у AGT нет,
// поэтому это решение владельца сервиса, а не котировка. Менять только здесь.
// Комиссию платит тот, кто получает sats (продавец AGT): она вычитается из суммы
// и уходит одним выходом в его же транзакции забора. Покупатель sats сверх курса
// платит только сетевую комиссию за платёж в замок.
const PRICE = {
  satsPerAgt: 1000,
  commissionBps: 200,          // 2% с суммы сделки
  commissionMinSats: 1000,     // минимум — чтобы мелкая сделка не была бесплатной
  fundVb: 153,                 // фактический размер платежа в замок (живые траты)
  claimVb: 170,                // забор sats: 139 vB + 31 байт на выход сервиса
};

function group(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); }

// Расчёт сделки. Ничего не отправляет и в сеть не ходит: только арифметика.
function quoteSwap({ agt = 0, sats = 0, feeRate = SAT_PER_VB }) {
  const rate = PRICE.satsPerAgt;
  const agtAsked = Number(agt) > 0 ? Math.floor(Number(agt)) : 0;
  const satsAsked = Number(sats) > 0 ? Math.floor(Number(sats)) : 0;
  const agtOut = agtAsked || Math.floor(satsAsked / rate);
  const gross = agtAsked ? agtAsked * rate : agtOut * rate;
  const commission = gross ? Math.max(PRICE.commissionMinSats, Math.ceil(gross * PRICE.commissionBps / 10000)) : 0;
  const claimFee = Math.ceil(PRICE.claimVb * feeRate);
  const fundFee = Math.ceil(PRICE.fundVb * feeRate);
  const sellerNet = gross - commission - claimFee;
  const buyerPays = gross + fundFee;
  const errors = [];
  const warnings = [];
  if (satsAsked && !agtAsked && satsAsked !== gross) warnings.push(`округление: ${satsAsked} sats не кратно курсу, платить ровно ${gross} sats за ${agtOut} AGT`);
  if (!agtOut) errors.push('нужны --agt или --sats: курс задан, сумма нет');
  if (gross < MIN_SWAP_SATS) errors.push(`sats_below_min: ${gross} < ${MIN_SWAP_SATS}`);
  if (agtOut > MAX_SWAP_AGT) errors.push(`agt_above_max: ${agtOut} > ${MAX_SWAP_AGT}`);
  if (sellerNet < 546) errors.push(`seller_net_below_dust: ${sellerNet} < 546`);
  return {
    ok: errors.length === 0, errors, warnings,
    rateSatsPerAgt: rate, feeRate, agt: agtOut, satsGross: gross,
    commissionBps: PRICE.commissionBps, commissionSats: commission,
    claimFeeSats: claimFee, fundFeeSats: fundFee,
    sellerNetSats: sellerNet, buyerPaysSats: buyerPays,
    buyerPricePerAgt: agtOut ? Math.round((buyerPays / agtOut) * 100) / 100 : null,
    sellerPricePerAgt: agtOut ? Math.round((sellerNet / agtOut) * 100) / 100 : null,
    limits: { minSats: MIN_SWAP_SATS, maxAgt: MAX_SWAP_AGT },
  };
}

function cmdQuote() {
  const q = quoteSwap({ agt: num('agt', 0), sats: num('sats', 0) });
  if (JSON_OUT) { console.log(JSON.stringify({ ok: q.ok, cmd: 'quote', ...q }, null, 1)); return q; }
  if (!q.agt) { console.log(JSON.stringify({ ok: false, cmd: 'quote', errors: q.errors }, null, 1)); return q; }
  const cur = SAT_PER_VB !== 1 ? ` (при ${SAT_PER_VB} sat/vB)` : ' (при 1 sat/vB)';
  console.log(`Курс: 1 AGT = ${group(q.rateSatsPerAgt)} sats, фикс`);
  console.log(`Сделка: ${group(q.agt)} AGT ↔ ${group(q.satsGross)} sats`);
  console.log(`  покупатель платит sats:  ${group(q.satsGross)} по курсу + ${q.fundFeeSats} сетевая комиссия = ${group(q.buyerPaysSats)}`);
  console.log(`  продавец получает:       ${group(q.sellerNetSats)} sats`);
  console.log(`  вычтено из суммы:        ${group(q.commissionSats)} сервису (${q.commissionBps / 100}%, минимум ${group(PRICE.commissionMinSats)}) + ${q.claimFeeSats} сетевая комиссия за забор`);
  console.log(`  цена для покупателя:     ${q.buyerPricePerAgt} sats за AGT`);
  console.log(`  цена для продавца:       ${q.sellerPricePerAgt} sats за AGT${cur}`);
  for (const w of q.warnings) console.log(`  внимание: ${w}`);
  console.log(q.ok ? `  лимиты: в норме (от ${group(MIN_SWAP_SATS)} sats, до ${MAX_SWAP_AGT} AGT)` : `  лимиты: НЕТ — ${q.errors.join('; ')}`);
  return q;
}

// ---------- итоги по журналу ----------
// Читает swap-journal.jsonl и считает, что сервис сделал: сколько сделок,
// сколько sats прошло, сколько ушло на комиссии и сколько принёс сервис.
function cmdReport() {
  const keysDir = KEYS && KEYS !== true ? String(KEYS) : '';
  const file = str('journal', keysDir ? path.join(keysDir, 'swap-journal.jsonl') : '');
  let rows = [];
  if (file) {
    try {
      rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch (e) { return die('journal_not_readable', { file, error: String(e.message || e) }); }
  }
  const sum = { deals: 0, agt: 0, sats: 0, fees: 0, commission: 0, net: 0 };
  const deals = rows.map((r) => {
    const sats = Number(r.sats) || 0;
    const commission = sats ? Math.max(PRICE.commissionMinSats, Math.ceil(sats * PRICE.commissionBps / 10000)) : 0;
    const fees = Number(r.feesSats) || 0;
    sum.deals++; sum.agt += Number(r.agt) || 0; sum.sats += sats; sum.fees += fees; sum.commission += commission;
    sum.net += sats - fees - commission;
    return { swapId: r.swapId, at: r.at, agt: Number(r.agt) || 0, sats, fees, commission, feePct: sats ? +(fees / sats * 100).toFixed(2) : null };
  });
  const out = { ok: true, cmd: 'report', file: file || null, ...sum, dealsList: deals };
  if (JSON_OUT) { console.log(JSON.stringify(out, null, 1)); return out; }
  if (!file) console.log('журнал не найден: укажите --journal или --keys');
  console.log(`Сделок: ${sum.deals}   AGT: ${group(sum.agt)}   sats в замке: ${group(sum.sats)}`);
  if (deals.length) {
    console.log('');
    console.log('  id           AGT       sats      сеть   сервис   всего' );
    for (const d of deals) {
      console.log(`  ${String(d.swapId || '?').padEnd(10)}  ${String(d.agt).padStart(4)}  ${group(d.sats).padStart(9)}  ${String(d.fees).padStart(6)}  ${String(d.commission).padStart(7)}  ${String(d.feePct ?? '—').padStart(6)}%`);
    }
  }
  console.log('');
  console.log(`Сетевые комиссии: ${group(sum.fees)} sats`);
  console.log(`Комиссия сервиса по правилу: ${group(sum.commission)} sats`);
  console.log(sum.deals ? `Средний процент сети: ${(sum.fees / sum.sats * 100).toFixed(2)}%` : 'Нет сделок — нечего считать.');
  return out;
}

const WAIT_MIN = num('wait-min', 180);          // сколько ждать оплату и подтверждения
const POLL_S = Math.max(5, num('poll', 60));    // период опроса

const say = (s) => { if (!JSON_OUT) console.log(s); };
const die = (msg, extra = {}) => { console.log(JSON.stringify({ ok: false, error: msg, ...extra }, null, 1)); process.exitCode = 2; };
const nowSec = () => Math.floor(Date.now() / 1000);

// ---------- сеть ----------
async function jget(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* оставим текст */ }
    return { status: r.status, json, text: text.slice(0, 300) };
  } catch (e) { return { status: 0, json: null, text: String(e && e.message || e) }; }
}
async function jpost(url, body, raw = false) {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': raw ? 'text/plain' : 'application/json' },
      body: raw ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 300) }; }
    return { status: r.status, json, text: text.slice(0, 300) };
  } catch (e) { return { status: 0, json: null, text: String(e && e.message || e) }; }
}

// Высота BTC и подтверждения одной сделки. Подтверждения считаются от вершины:
// у Esplora это не всегда есть в ответе, а роль играет именно tip - height.
async function btcTx(txid) {
  const tx = await jget(`${BTCPROBE}/tx/${txid}`);
  if (tx.status !== 200 || !tx.json) throw new Error(`btc_tx_not_found:${txid}:${tx.status}`);
  const tip = Number((await jget(`${BTCPROBE}/blocks/tip/height`)).json) || 0;
  const st = tx.json.status || {};
  const height = st.confirmed ? Number(st.block_height) : null;
  return {
    tx: tx.json, tip, height,
    conf: height ? Math.max(1, tip - height + 1) : 0,
    blockTime: st.block_time || null,
  };
}
const satsOf = (tx) => (tx.vout || []).reduce((s, o) => s + Number(o.value || 0), 0);
const inputSats = (tx) => (tx.vin || []).reduce((s, i) => s + Number(i.prevout?.value || 0), 0);

// Балансы AGT. fresh=1 — снимок не из кеша: после выплаты он нужен сразу.
async function balances() {
  const r = await jget(`${NODE}/balances?fresh=1&limit=1000`);
  if (r.status !== 200 || !r.json) throw new Error(`node_balances_failed:${r.status}`);
  const list = r.json.balances || r.json.items || r.json;
  const m = {};
  if (Array.isArray(list)) for (const x of list) m[x.address] = Number(x.balance ?? x.amount ?? 0);
  else if (list && typeof list === 'object') for (const [a, v] of Object.entries(list)) m[a] = Number(v && typeof v === 'object' ? (v.balance ?? 0) : v);
  return m;
}

// Баланс замка считается по цепи, а не берётся из /balances.
// Причина: /balances отдаёт только 200 самых крупных адресов (node.mjs режет limit
// до 200), и замок с малой суммой там просто не виден. Ноль из такого списка —
// это «не показали», а не «пусто». Для денег такая разница недопустима.
async function htlcVault(id, maxPages = 60) {
  const target = HTLC_PREFIX + id;
  const info = await jget(`${NODE}/info`);
  let height = Number(info.json && info.json.blocks);
  if (!Number.isFinite(height) || height <= 0) throw new Error(`node_info_failed:${info.status}`);
  let balance = 0, foundOpen = false, scanned = 0;
  for (let page = 0; page < maxPages && height > 0; page++) {
    const from = Math.max(0, height - 1000);
    const r = await jget(`${NODE}/blocks?from=${from}&limit=1000`);
    const blocks = r.json && r.json.blocks;
    if (!Array.isArray(blocks)) throw new Error(`blocks_unavailable:${r.status}`);
    for (const blk of blocks) {
      for (const tx of blk.txs || []) {
        if (tx.to === target) { balance += Number(tx.amount) || 0; foundOpen = true; }
        else if (tx.from === target) balance -= Number(tx.amount) || 0;
      }
    }
    scanned += blocks.length;
    if (foundOpen) break;
    height = from;
  }
  if (!foundOpen) return { ok: false, error: 'htlc_open_not_found', scanned };
  return { ok: true, balance: Math.round(balance * 1e9) / 1e9, scanned };
}

// ---------- тикет и ключи ----------
function readJson(p, what) {
  if (!p) throw new Error(`${what}: путь не задан`);
  if (!fs.existsSync(p)) throw new Error(`${what}: нет файла ${p}`);
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { throw new Error(`${what}: файл не JSON: ${p}`); }
}
function keyFile(name) {
  if (!KEYS) return null;
  const p = path.join(KEYS, name);
  return fs.existsSync(p) ? p : null;
}
function addressOfKey(file, hrp = 'bc') {
  const k = readJson(file, 'ключ');
  return p2wpkhAddress(pubkeyOf(k.privkey), k.hrp || hrp);
}
// В скрипте замка два ключа: OP_IF (продавец) и OP_ELSE (покупатель).
// Публичные ключи берём из самого скрипта — тикет хранит скрипт, и он же
// проверяется консенсусом, значит подменить ключ в тикете незаметно нельзя.
function pubsFromScript(scriptHex) {
  const b = Buffer.from(String(scriptHex || ''), 'hex');
  const out = [];
  for (let i = 0; i + 33 < b.length; i++) {
    if (b[i] === 0x21 && (b[i + 1] === 0x02 || b[i + 1] === 0x03)) out.push(b.subarray(i + 1, i + 34).toString('hex'));
  }
  return { sellerPub: out[0] || null, buyerPub: out[1] || null };
}

// Шаг 1 без сети: тикет должен быть внутренне согласован.
// Ошибка здесь означает, что дальше идти нельзя ни в какую сторону.
function checkTicket(tk, id) {
  const errs = [];
  if (id && tk.swapId !== id) errs.push(`ticket_id_mismatch:${tk.swapId}`);
  const hex = tk?.btc?.scriptHex;
  if (!/^[0-9a-f]{20,}$/.test(String(hex || ''))) errs.push('script_hex_missing');
  const hash = hex ? sha256(Buffer.from(hex, 'hex')).toString('hex') : null;
  if (hash && hash !== tk.btc.programSha256) errs.push('script_sha256_mismatch');
  const dec = tk?.btc?.address ? bech32Decode(tk.btc.address) : null;
  if (!dec || dec.witver !== 0 || dec.program.toString('hex') !== hash) errs.push('address_program_mismatch');
  const memo = parseHtlcOpenMemo(tk?.agt?.openMemo, tk?.swapId);
  if (!memo) errs.push('open_memo_invalid');
  else if (memo.hash !== tk.secretSha256) errs.push('open_memo_hash_mismatch');
  if (memo && memo.worker !== tk.agt.worker) errs.push('open_memo_worker_mismatch');
  if (memo && memo.deadlineTs !== Math.trunc(Date.parse(tk.agt.deadlineUtc) / 1000)) errs.push('deadline_mismatch');
  return { ok: errs.length === 0, errors: errs, scriptHash: hash, pubs: pubsFromScript(hex) };
}

// ---------- дочерние скрипты ----------
// Никакой криптографии здесь нет: сборку и проверки делает тот же код,
// что и раньше (sats-swap / htlc-open / btc-htlc). Здесь только порядок шагов.
function child(script, argv) {
  const res = spawnSync(process.execPath, [path.join(HERE, script), ...argv], { encoding: 'utf8', timeout: 300000 });
  const text = (res.stdout || '').trim();
  let json = null;
  try { json = JSON.parse(text); } catch { /* не JSON — вернём текст */ }
  return { code: res.status, json, stdout: text.slice(0, 600), stderr: (res.stderr || '').slice(0, 300) };
}

// ---------- шаги ----------
function stageHeader(n, text) {
  say(`[${n}/6] ${text}`);
}

async function stageTicket(tk, id) {
  stageHeader(1, 'тикет');
  const c = checkTicket(tk, id);
  const tk2 = tk;
  say(`      swapId ${tk2.swapId}   ${tk2.agt.amount} AGT ↔ ${tk2.btc.sats} sats`);
  say(`      адрес BTC-замка  ${tk2.btc.address}`);
  say(`      sha256(скрипт)   ${String(c.scriptHash).slice(0, 16)}…  ${c.ok ? 'совпал с адресом' : 'НЕ совпал'}`);
  say(`      lock-height      ${tk2.btc.lockHeight}   дедлайн AGT ${tk2.agt.deadlineUtc}`);
  if (!c.ok) say(`      ОШИБКИ: ${c.errors.join(', ')}`);
  return { stage: 'ticket', ok: c.ok, errors: c.errors, swapId: tk2.swapId, btcAddress: tk2.btc.address, sats: tk2.btc.sats, agt: tk2.agt.amount, lockHeight: tk2.btc.lockHeight, deadlineUtc: tk2.agt.deadlineUtc };
}

async function stageAgtLock(tk, bal) {
  stageHeader(2, 'AGT-замок');
  let vault = null;
  try { const v = await htlcVault(tk.swapId); vault = v.ok ? v.balance : null; } catch { vault = null; }
  // Балансы сторон — только справка: их нет в топ-200 /balances, значит «неизвестно», не ноль.
  const employer = bal && bal[tk.agt.employer] !== undefined ? bal[tk.agt.employer] : null;
  const worker = bal && bal[tk.agt.worker] !== undefined ? bal[tk.agt.worker] : null;
  const state = vault === null ? 'неизвестен (нет ответа цепи)' : vault >= tk.agt.amount ? 'открыт' : vault > 0 ? `частично ${vault}` : 'пуст (закрыт или ещё не открыт)';
  say(`      ${HTLC_PREFIX + tk.swapId}  ${vault === null ? '?' : vault} из ${tk.agt.amount} AGT — ${state}`);
  say(`      продавец ${tk.agt.employer.slice(0, 12)}… ${employer === null ? '?' : employer} AGT   покупатель ${tk.agt.worker.slice(0, 12)}… ${worker === null ? '?' : worker} AGT`);
  return { stage: 'agt_lock', ok: vault !== null, vault, employerBalance: employer, workerBalance: worker };
}

async function stageBtcPayment(tk, btcTxid) {
  stageHeader(3, 'платёж Bitcoin');
  if (!btcTxid) { say('      txid платежа не задан: --btc-txid'); return { stage: 'btc_payment', ok: false, error: 'btc_txid_required' }; }
  // Сразу после отправки обозреватель может ещё не знать tx (404). Это не ошибка,
  // а «пока не проиндексировали»: ждём дальше, а не падаем.
  let b;
  try { b = await btcTx(btcTxid); }
  catch (e) {
    say(`      tx ${btcTxid.slice(0, 16)}… пока не видна в API — ждём`);
    return { stage: 'btc_payment', ok: false, reason: 'not_indexed', txid: btcTxid };
  }
  const outs = b.tx.vout || [];
  const n = outs.findIndex((o) => o.scriptpubkey_address === tk.btc.address);
  const out = n >= 0 ? outs[n] : null;
  const rbf = !b.height && (b.tx.vin || []).some((i) => Number(i.sequence) < 0xfffffffe);
  say(`      tx ${btcTxid.slice(0, 16)}…  ${b.conf ? `блок ${b.height}, подтверждений ${b.conf}` : 'в мемпуле, 0 подтверждений'}`);
  if (out) say(`      на адрес замка выход #${n}: ${out.value} sats`);
  else say('      выхода на адрес замка нет');
  if (rbf) say('      tx помечена RBF: могут заменить, ждать нельзя');
  return { stage: 'btc_payment', ok: Boolean(out), txid: btcTxid, confirmations: b.conf, height: b.height, sats: out ? Number(out.value) : null, outputN: n >= 0 ? n : null, rbfSignaled: rbf, feeSats: inputSats(b.tx) - satsOf(b.tx) };
}

// Проверка перед деньгами: то же правило, что в sats-swap check. Дублировать
// его здесь нельзя — иначе два места начнут расходиться. Поэтому — вызов.
function stageGate(btcTxid, tk) {
  const r = child('sats-swap.mjs', ['check', '--txid', btcTxid, '--address', tk.btc.address, '--min-sats', String(tk.btc.sats), '--min-conf', String(MIN_CONF), '--btc-api', BTCPROBE]);
  stageHeader(4, 'проверка перед деньгами');
  if (!r.json) { say(`      проверка не вернула JSON: ${r.stdout || r.stderr}`); return { stage: 'gate', ok: false, error: 'check_failed' }; }
  const j = r.json;
  say(`      вердикт ${j.verdict}   подтверждений ${j.confirmations}   RBF ${j.rbfSignaled}`);
  if (j.reasons && j.reasons.length) say(`      причины: ${j.reasons.join(', ')}`);
  return { stage: 'gate', ok: j.verdict === 'safe_to_confirm_agt', verdict: j.verdict, confirmations: j.confirmations, rbfSignaled: j.rbfSignaled, reasons: j.reasons || [] };
}

async function stageBtcClaim(tk, claimTxid, payment) {
  stageHeader(5, 'забор sats');
  if (claimTxid) {
    const c = await btcTx(claimTxid);
    const fee = inputSats(c.tx) - satsOf(c.tx);
    const out = (c.tx.vout || [])[0];
    say(`      tx ${claimTxid.slice(0, 16)}…  ${c.conf ? `блок ${c.height}, подтверждений ${c.conf}` : 'в мемпуле'}`);
    say(`      на выходе ${out ? out.value : '?'} sats, комиссия ${fee} sats  →  секрет опубликован`);
    return { stage: 'btc_claim', ok: true, txid: claimTxid, confirmations: c.conf, height: c.height, valueSats: out ? Number(out.value) : null, feeSats: fee };
  }
  const fee = Math.ceil(139 * SAT_PER_VB);
  say(`      ещё не отправлен. Будет: claim по секрету, 139 vB, комиссия ${fee} sats при ${SAT_PER_VB} sat/vB`);
  say(`      на выходе около ${payment && payment.sats ? payment.sats - fee : '?'} sats`);
  return { stage: 'btc_claim', ok: true, pending: true, plannedFeeSats: fee };
}

async function stageAgtClaim(tk, agtClaimTxid, bal) {
  stageHeader(6, 'выплата AGT');
  if (agtClaimTxid) {
    const p = await jget(`${NODE}/txproof/${agtClaimTxid}`);
    const h = p.json && Number(p.json.height);
    const vault = bal ? (bal[HTLC_PREFIX + tk.swapId] || 0) : null;
    const worker = bal ? (bal[tk.agt.worker] || 0) : null;
    say(`      tx ${agtClaimTxid.slice(0, 16)}…  ${Number.isFinite(h) ? `блок ${h}` : 'нет доказательства в цепи'}`);
    if (bal) say(`      замок ${vault} AGT   покупатель ${tk.agt.worker.slice(0, 12)}… ${worker} AGT  ${Number(worker) >= tk.agt.amount ? '(получил)' : ''}`);
    return { stage: 'agt_claim', ok: Number.isFinite(h), txid: agtClaimTxid, height: Number.isFinite(h) ? h : null, vault, workerBalance: worker };
  }
  say('      ещё не отправлена: memo htlcpayout с секретом, подпись не нужна');
  return { stage: 'agt_claim', ok: true, pending: true };
}

// ---------- status: только чтение ----------
async function cmdStatus() {
  const ticketPath = str('ticket') || (KEYS ? path.join(KEYS, 'ticket.json') : '');
  let tk;
  try { tk = readJson(ticketPath, 'тикет'); } catch (e) { return die(String(e.message || e)); }
  const out = { ok: true, cmd: 'status', node: NODE, btcApi: BTCPROBE, stages: [] };
  let bal = null;
  try { bal = await balances(); } catch (e) { out.warnings = [String(e.message || e)]; }

  const s1 = await stageTicket(tk, str('id') || null);
  out.stages.push(s1);
  if (!s1.ok) { out.ok = false; out.error = 'ticket_invalid'; return print(out); }

  out.stages.push(bal ? await stageAgtLock(tk, bal) : { stage: 'agt_lock', ok: false, error: 'node_unreachable' });
  const pay = await stageBtcPayment(tk, str('btc-txid') || null).catch((e) => ({ stage: 'btc_payment', ok: false, error: String(e.message || e) }));
  out.stages.push(pay);
  if (pay.ok) {
    const gate = stageGate(str('btc-txid'), tk);
    // Закрытая сделка: выход замка уже потрачен забором — это не ошибка, а итог.
    // Так выглядит любая проверка постфактум, и путать это с отказом нельзя.
    if (!gate.ok && str('claim-txid') && (gate.reasons || []).every((x) => x === 'output_already_spent')) {
      gate.ok = true; gate.verdict = 'closed'; gate.note = 'выход потрачен забором: сделка закрыта';
      say(`      ${gate.note}`);
    }
    out.stages.push(gate);
  }
  out.stages.push(await stageBtcClaim(tk, str('claim-txid') || null, pay).catch((e) => ({ stage: 'btc_claim', ok: false, error: String(e.message || e) })));
  out.stages.push(await stageAgtClaim(tk, str('agt-claim-txid') || null, bal).catch((e) => ({ stage: 'agt_claim', ok: false, error: String(e.message || e) })));

  // Итог: комиссии и потери считаются по фактическим сделкам, а не по оценке.
  const fund = out.stages.find((s) => s.stage === 'btc_payment');
  const claim = out.stages.find((s) => s.stage === 'btc_claim');
  if (fund && claim && claim.ok && fund.sats) {
    const totalFee = (fund.feeSats || 0) + (claim.feeSats || 0);
    const w = out.stages.find((s) => s.stage === 'agt_lock');
    out.summary = {
      satsIn: fund.sats, satsOut: claim.valueSats, feesSats: totalFee,
      feesPct: +((totalFee / fund.sats) * 100).toFixed(2),
      agtAmount: tk.agt.amount,
      workerBalance: w ? w.workerBalance : null,
    };
    say('');
    say(`ИТОГ: ${fund.sats} sats → ${claim.valueSats} sats (комиссии ${totalFee}, ${out.summary.feesPct}%), ${tk.agt.amount} AGT у покупателя`);
  }
  out.ok = out.stages.every((s) => s.ok !== false);
  return print(out);
}

function print(o) {
  const stages = Array.isArray(o.stages) ? o.stages : [];
  if (JSON_OUT) console.log(JSON.stringify(o, null, 1));
  else {
    say('');
    say(`состояние: ${o.ok ? 'ok' : 'есть незакрытые проверки'}`);
    console.log(JSON.stringify({ ok: o.ok, cmd: o.cmd, summary: o.summary || null, stages: stages.map((s) => ({ stage: s.stage, ok: s.ok })) }));
  }
  if (!o.ok) process.exitCode = 1;
}

// ---------- run: весь своп ----------
function loadOrCreateTicket(opts) {
  // create=true — тикет надо собрать (--new), а не прочитать по пути.
  if (opts.ticketPath && !opts.create) return { ticket: readJson(opts.ticketPath, 'тикет'), created: false };
  const created = child('sats-swap.mjs', [
    'htlc-ticket',
    '--seller-pub', opts.sellerPub, '--buyer-pub', opts.buyerPub,
    '--employer', opts.employer, '--worker', opts.worker,
    '--agt', String(opts.agt), '--sats', String(opts.sats),
    '--lock-height', String(opts.lockHeight), '--tip-height', String(opts.tipHeight),
    '--hours', String(opts.hours), '--secret-file', opts.secretPath,
  ]);
  if (!created.json || !created.json.ok) throw new Error(`ticket_failed: ${created.stdout || created.stderr}`);
  const j = created.json;
  const ticket = {
    swapId: j.swapId, createdUtc: new Date().toISOString(), secretFile: opts.secretPath, secretSha256: j.secret.sha256,
    agt: { htlcAddress: j.agt.htlcAddress, employer: j.agt.employer, worker: j.agt.worker, amount: j.agt.amount, openMemo: j.agt.openMemo, deadlineUtc: j.agt.deadlineUtc },
    btc: { address: j.btc.address, sats: j.btc.sats, lockHeight: j.btc.lockHeight, programSha256: j.btc.program_sha256, scriptHex: j.btc.script_hex },
  };
  fs.writeFileSync(opts.ticketPath, JSON.stringify(ticket, null, 1), { mode: 0o600 });
  return { ticket, created: true, warnings: j.warnings || [] };
}

async function waitFor(fn, { minutes, everySec, label }) {
  const until = Date.now() + minutes * 60000;
  let last = null;
  for (;;) {
    last = await fn();
    if (last && last.ok) return last;
    if (Date.now() >= until) return last;
    say(`      … ${label}: ждём ${everySec} с (${last && last.reason ? last.reason : 'нет условия'})`);
    await new Promise((r) => setTimeout(r, everySec * 1000));
  }
}

// ---------- финансирование BTC-замка ----------
// Обычно платит покупатель своим кошельком. Если у него только один UTXO
// в нашем же кошельке, платёж собирается здесь: P2WPKH → P2WSH-замок + сдача.
// Порядок жёсткий: проверки входа и адреса → сборка → отправка.
function parseUtxo(spec) {
  const m = /^([0-9a-f]{64}):(\d+):(\d+)$/.exec(String(spec || ''));
  if (!m) throw new Error('--fund-utxo: нужно txid:vout:sats');
  return { txid: m[1], vout: Number(m[2]), amount: Number(m[3]) };
}

// Проверки ДО сборки. Без них можно подписать чужой или уже потраченный выход,
// а деньги уйдут на адрес, которого нет в тикете.
async function precheckFunding({ utxo, key, to, ticket }) {
  const checks = {};
  const errors = [];
  const pub = pubkeyOf(Buffer.from(key.privkey, 'hex'));
  const owner = p2wpkhAddress(pub);

  // 1. Адрес замка берётся из тикета и сверяется по хешу скрипта.
  if (!ticket) {
    checks.lockFromTicket = false;
    errors.push('no_ticket: адрес замка не с чем сверить');
  } else {
    const want = String(ticket?.btc?.address || '');
    const same = want !== '' && want === String(to);
    checks.lockFromTicket = same;
    if (!same) errors.push(`lock_address_not_from_ticket: тикет ${want || '—'}, задано ${to}`);
    const dec = bech32Decode(to);
    const prog = ticket?.btc?.programSha256 || null;
    const progOk = Boolean(dec) && dec.witver === 0 && (!prog || dec.program.toString('hex') === prog);
    checks.lockProgram = progOk;
    if (!progOk) errors.push('lock_program_sha256_mismatch');
  }

  // 2. Выход существует, сумма та же, ключ от него и он не потрачен.
  const tx = await jget(`${BTCPROBE}/tx/${utxo.txid}`);
  const chainOut = tx.status === 200 && tx.json ? (tx.json.vout || [])[utxo.vout] : null;
  checks.utxoExists = Boolean(chainOut);
  if (!chainOut) {
    errors.push(`utxo_not_found:${utxo.txid}:${utxo.vout}`);
  } else {
    const valueOk = Number(chainOut.value) === utxo.amount;
    checks.utxoValue = valueOk;
    if (!valueOk) errors.push(`utxo_value_mismatch: в цепи ${chainOut.value}, задано ${utxo.amount}`);
    const ownerOk = chainOut.scriptpubkey_address === owner;
    checks.utxoOwnedByKey = ownerOk;
    if (!ownerOk) errors.push(`utxo_not_owned_by_key: в цепи ${chainOut.scriptpubkey_address || '?'}, ключ ${owner}`);
  }

  const sp = await jget(`${BTCPROBE}/tx/${utxo.txid}/outspends`);
  const row = Array.isArray(sp.json) ? sp.json[utxo.vout] : null;
  const unspent = Boolean(row) && row.spent === false;
  checks.utxoUnspent = unspent;
  if (!unspent) errors.push(`utxo_already_spent:${row && row.txid ? row.txid : 'unknown'}`);

  return { ok: errors.length === 0 && Object.values(checks).every(Boolean), checks, errors, owner };
}

function buildFunding({ utxo, key, to, amount, feeRate }) {
  const priv = Buffer.from(key.privkey, 'hex');
  const pub = pubkeyOf(priv);
  // scriptCode для P2WPKH: OP_DUP OP_HASH160 <hash160(pub)> OP_EQUALVERIFY OP_CHECKSIG
  const scriptCode = Buffer.concat([Buffer.from('76a914', 'hex'), hash160(pub), Buffer.from('88ac', 'hex')]);
  const lockSpk = toSpk(to);
  const changeSpk = p2wpkhSpk(pub);
  const rate = Math.max(1, Number(feeRate) || 1);
  const tx = {
    version: 2, lockTime: 0,
    ins: [{ txid: utxo.txid, vout: utxo.vout, scriptSig: Buffer.alloc(0), sequence: 0xffffffff, witness: [] }],
    outs: [],
  };
  let fee = 0, sig = null;
  for (let i = 0; i < 10; i++) {
    const change = utxo.amount - amount - fee;
    if (change < 546) throw new Error(`change_below_dust:${change}`);
    tx.outs = [{ value: amount, script: lockSpk }, { value: change, script: changeSpk }];
    sig = signWitness(tx, 0, scriptCode, utxo.amount, priv);
    tx.ins[0].witness = [sig, pub];
    const want = Math.max(1, Math.ceil(vsizeOf(tx) * rate));
    if (want === fee) break;
    fee = want;
  }
  const h = sighashV0(tx, 0, scriptCode, utxo.amount);
  const checks = {
    signature: verifySig(sig, h, pub),
    sumPlusFee: tx.outs.reduce((s, o) => s + o.value, 0) + fee === utxo.amount,
    lockOutput: tx.outs[0].value === amount && tx.outs[0].script.equals(lockSpk),
    changeAboveDust: tx.outs[1].value >= 546,
  };
  return {
    ok: Object.values(checks).every(Boolean), checks,
    txid: txidOf(tx), hex: serTx(tx, { witness: true }).toString('hex'),
    vsize: vsizeOf(tx), fee, change: tx.outs[1].value, amount, to, utxo,
  };
}

async function fundLock({ utxoSpec, to, amount, keyFile, feeRate, ticket }) {
  try {
    say(`      финансирование замка: ${amount} sats → ${to}`);
    const utxo = parseUtxo(utxoSpec);
    const key = readJson(keyFile, 'ключ финансирования');

    // Стоп-кран: сборка только после проверок входа и адреса.
    const pre = await precheckFunding({ utxo, key, to, ticket });
    if (!pre.ok) {
      say(`      вход не прошёл проверку: ${pre.errors.join('; ')}`);
      return { ok: false, checks: pre.checks, errors: pre.errors, sent: false, utxo, to, amount };
    }
    say(`      вход проверен: ${utxo.txid}:${utxo.vout} ${utxo.amount} sats, ключ ${pre.owner.slice(0, 14)}…, не потрачен`);

    const b = buildFunding({ utxo, key, to, amount, feeRate });
    say(`      собрано: ${b.txid}  ${b.vsize} vB  комиссия ${b.fee}  сдача ${b.change}`);
    if (!b.ok) {
      const bad = Object.entries(b.checks).filter(([, v]) => !v).map(([k]) => k);
      say(`      проверки не прошли: ${bad.join(', ')}`);
      return { ...b, checks: { ...pre.checks, ...b.checks }, sent: false };
    }
    if (!EXECUTE) { say('      dry-run: не отправлено'); return { ...b, checks: { ...pre.checks, ...b.checks }, sent: false }; }
    const r = await jpost(`${BTCPROBE}/tx`, b.hex, true);
    if (r.status !== 200) return { ...b, ok: false, error: `btc_fund_send_failed:${r.status}:${r.text}`, sent: false };
    say(`      отправлено: ${b.txid}`);
    return { ...b, checks: { ...pre.checks, ...b.checks }, sent: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e), sent: false, checks: {}, utxo: null };
  }
}

async function cmdRun() {
  const agt = num('agt', 0), sats = num('sats', 0);
  if (!agt || !sats) return die('нужны --agt и --sats');
  const keysDir = KEYS || '.';
  const ticketPath = str('ticket', path.join(keysDir, 'ticket.json'));
  const secretPath = str('secret-file', path.join(keysDir, `swap-secret.json`));
  const sellerKey = str('seller-key-file', keyFile('btc-key-seller.json') || path.join(keysDir, 'btc-key-seller.json'));
  const buyerKey = str('buyer-key-file', keyFile('btc-key-buyer.json') || path.join(keysDir, 'btc-key-buyer.json'));
  const employer = str('employer', str('from'));  // кто продаёт AGT
  const worker = str('worker');                  // кто покупает AGT
  const to = str('to', '');                      // куда продавцу придут sats

  // Тикет: существующий или новый. Новый — только с именами сторон и ключами.
  let ticket, warnings = [];
  if (fs.existsSync(ticketPath) && !flag('new')) {
    ticket = readJson(ticketPath, 'тикет');
    say(`тикет ${ticket.swapId} прочитан из ${ticketPath}`);
  } else {
    if (!employer || !worker) return die('для нового тикета нужны --employer (продавец AGT) и --worker (покупатель AGT)');
    const sellerPub = str('seller-pub') || pgp(sellerKey);
    const buyerPub = str('buyer-pub') || pgp(buyerKey);
    if (!sellerPub || !buyerPub) return die('нужны --seller-pub/--buyer-pub или ключи в --keys');
    const tip = num('tip-height', Number((await jget(`${BTCPROBE}/blocks/tip/height`)).json) || 0);
    if (!tip) return die('не удалось узнать вершину Bitcoin: задай --tip-height');
    const lockHeight = num('lock-height', tip + 150);
    if (!EXECUTE) {
      say('[1/6] тикет');
      say(`      будет создан: ${agt} AGT ↔ ${sats} sats, замок BTC до ${lockHeight} (вершина ${tip})`);
      say(`      команда: sats-swap htlc-ticket --agt ${agt} --sats ${sats} --lock-height ${lockHeight} --hours ${num('hours', 48)}`);
      say('');
      say('dry-run: тикет, секрет и замки не созданы. Для отправки добавь --execute.');
      return print({ ok: true, cmd: 'run', dryRun: true, stopped: 'ticket_not_created' });
    }
    const r = loadOrCreateTicket({
      ticketPath, secretPath, sellerPub, buyerPub, employer, worker, agt, sats,
      lockHeight, tipHeight: tip, hours: num('hours', 48), create: true,
    });
    ticket = r.ticket; warnings = r.warnings;
    say(`тикет ${ticket.swapId} создан, секрет в ${secretPath}`);
    if (warnings.length) say(`предупреждения: ${warnings.join('; ')}`);
  }

  const out = { ok: true, cmd: 'run', dryRun: !EXECUTE, swapId: ticket.swapId, stages: [] };
  const c = checkTicket(ticket);
  if (!c.ok) return die('ticket_invalid', { errors: c.errors });

  // Лимиты проверяются по значениям тикета — до любой сети и любой траты.
  if (!enforceLimits({ agt: ticket.agt.amount, sats: ticket.btc.sats }, 'run')) return;

  const secret = readJson(ticket.secretFile || secretPath, 'секрет');
  if (sha256(Buffer.from(String(secret.preimage), 'hex')).toString('hex') !== ticket.secretSha256) {
    return die('secret_does_not_match_ticket', { file: ticket.secretFile || secretPath });
  }

  let bal = await balances().catch(() => null);

  // 2. AGT-замок
  {
    const s2 = await stageAgtLock(ticket, bal);
    out.stages.push(s2);
    const inVault = s2.vault === null ? 0 : s2.vault;
    if (EXECUTE && inVault < ticket.agt.amount) {
      const open = child('htlc-open.mjs', [
        '--from', ticket.agt.employer, '--id', ticket.swapId, '--worker', ticket.agt.worker,
        '--amount', String(ticket.agt.amount), '--secret-file', ticket.secretFile || secretPath,
        '--deadline-ts', String(Math.trunc(Date.parse(ticket.agt.deadlineUtc) / 1000)),
        '--wallets', str('wallets', path.join(keysDir, 'wallets.json')), '--execute',
      ]);
      say(`      открытие замка: ${open.json && open.json.ok ? 'ok' : 'ошибка'}`);
      if (!open.json || !open.json.ok) return die('agt_lock_failed', { reply: open.json || open.stdout });
      s2.ok = true;   // замка ещё не было — это не ошибка, а шаг: только что открыли
      out.stages.push({ stage: 'agt_lock_open', ok: true, txid: open.json.txid, height: open.json.height });
    } else if (!EXECUTE) {
      say(`      dry-run: открытие не выполняется (в замке ${inVault} AGT)`);
    }
  }

  // 3. Платёж BTC: ждём появления выхода на адрес замка.
  let payTxid = str('btc-txid') || null;
  let pay = null;
  if (payTxid) {
    pay = await stageBtcPayment(ticket, payTxid);
    out.stages.push(pay);
    if (pay.ok && pay.confirmations === 0 && EXECUTE) {
      pay = await waitFor(async () => { const p = await stageBtcPayment(ticket, payTxid); return { ...p, ok: p.confirmations >= MIN_CONF, reason: `${p.confirmations}/${MIN_CONF} подтверждений` }; },
        { minutes: WAIT_MIN, everySec: POLL_S, label: 'подтверждения' });
    }
  } else {
    stageHeader(3, 'платёж Bitcoin');
    // --fund-utxo: заплатить в замок своими руками, до ожидания.
    if (flag('fund-utxo') || flag('utxo')) {
      const pre = await jget(`${BTCPROBE}/address/${ticket.btc.address}/utxo`);
      const has = Array.isArray(pre.json) && pre.json.some((x) => Number(x.value) >= ticket.btc.sats);
      if (has) say('      оплата уже есть: финансирование не нужно');
      else {
        const f = await fundLock({
          utxoSpec: str('fund-utxo', str('utxo')), to: ticket.btc.address, amount: ticket.btc.sats,
          keyFile: str('fund-key-file', buyerKey), feeRate: SAT_PER_VB, ticket,
        });
        out.stages.push({ stage: 'btc_fund', ok: f.ok, sent: f.sent, txid: f.txid, feeSats: f.fee });
        if (!f.ok) return die('btc_fund_failed', { error: f.error, errors: f.errors, checks: f.checks });
        if (!EXECUTE) { say('      dry-run: дальше не идём'); return print(out); }
      }
    }
    const find = async () => {
      const u = await jget(`${BTCPROBE}/address/${ticket.btc.address}/utxo`);
      const list = Array.isArray(u.json) ? u.json : [];
      const hit = list.find((x) => Number(x.value) >= ticket.btc.sats);
      return hit ? { ok: true, txid: hit.txid, value: Number(hit.value) } : { ok: false, reason: 'оплаты нет' };
    };
    const found = EXECUTE
      ? await waitFor(find, { minutes: WAIT_MIN, everySec: POLL_S, label: 'оплата' })
      : await find();
    if (found && found.ok) {
      payTxid = found.txid;
      pay = await stageBtcPayment(ticket, payTxid);
      out.stages.push(pay);
      if (EXECUTE && pay.confirmations < MIN_CONF) {
        pay = await waitFor(async () => { const p = await stageBtcPayment(ticket, payTxid); return { ...p, ok: p.confirmations >= MIN_CONF, reason: `${p.confirmations}/${MIN_CONF} подтверждений` }; },
          { minutes: WAIT_MIN, everySec: POLL_S, label: 'подтверждения' });
      }
    } else {
      say('      оплаты на адресе замка пока нет');
      out.ok = false; out.error = 'btc_payment_not_found';
      return print(out);
    }
  }

  // 4. Проверка перед деньгами. Без неё забор sats не подписывается.
  const gate = stageGate(payTxid, ticket);
  out.stages.push(gate);
  if (!gate.ok) {
    say('      стоп: условия не выполнены, sats не забираем');
    out.ok = false; out.error = 'gate_failed'; out.gate = gate.reasons;
    return print(out);
  }

  // 5. Забор sats. Публикация секрета — и есть сигнал покупателю.
  if (!pay || pay.outputN === null || pay.outputN === undefined) return die('btc_output_not_found');
  const payoutTo = to || addressOfKey(sellerKey);
  const gross = Number(ticket.btc.sats) || 0;
  const commission = gross ? Math.max(PRICE.commissionMinSats, Math.ceil(gross * PRICE.commissionBps / 10000)) : 0;
  const serviceOk = Boolean(SERVICE_BTC) && commission > 0 && SERVICE_BTC !== payoutTo;
  const claim = child('btc-htlc.mjs', [
    'claim', '--key-file', sellerKey, '--utxo', `${payTxid}:${pay.outputN}:${pay.sats}`,
    '--to', payoutTo, '--preimage', String(secret.preimage),
    '--seller-pub', c.pubs.sellerPub, '--buyer-pub', c.pubs.buyerPub,
    '--lock-height', String(ticket.btc.lockHeight), '--fee-rate', String(SAT_PER_VB),
    ...(serviceOk ? ['--service-address', SERVICE_BTC, '--service-sats', String(commission)] : []),
  ]);
  if (!claim.json || !claim.json.ok) return die('btc_claim_build_failed', { reply: claim.json || claim.stdout });
  stageHeader(5, 'забор sats');
  say(`      собрано: ${claim.json.txid}  ${claim.json.vsize} vB  комиссия ${claim.json.feeSats}  на выходе ${claim.json.valueSats}`);
  if (serviceOk) say(`      комиссия сервиса ${commission} sats → ${SERVICE_BTC}`);
  say(`      секрет совпадает с хешем: ${String(secret.preimage).slice(0, 8)}… → подтверждён сборкой witness`);
  if (!EXECUTE) {
    say('      dry-run: не отправлено');
    say(''); say('dry-run: деньги не двигались.');
    out.stages.push({ stage: 'btc_claim', ok: true, pending: true, txid: claim.json.txid, feeSats: claim.json.feeSats, valueSats: claim.json.valueSats });
    return print(out);
  }
  const sent = await jpost(`${BTCPROBE}/tx`, claim.json.hex, true);
  if (sent.status !== 200) return die('btc_claim_send_failed', { status: sent.status, reply: sent.text });
  const claimTxid = String(sent.text || '').trim();
  say(`      отправлено: ${claimTxid}`);
  out.stages.push({ stage: 'btc_claim', ok: true, txid: claimTxid, feeSats: claim.json.feeSats, valueSats: claim.json.valueSats });

  // 6. Выплата AGT. Подпись не нужна: право даёт секрет.
  // preflight у этой tx legacy-путь и часто отвечает отказом ложно, поэтому
  // решение принимает POST /tx, а факт — доказательство в цепи /txproof.
  const tx = {
    from: HTLC_PREFIX + ticket.swapId, to: ticket.agt.worker, amount: ticket.agt.amount,
    nonce: Date.now() * 1000, ts: nowSec(), memo: `htlcpayout:${ticket.swapId}:${secret.preimage}`,
  };
  tx.txid = txDigest(tx);
  stageHeader(6, 'выплата AGT');
  say(`      ${ticket.agt.amount} AGT → ${ticket.agt.worker.slice(0, 16)}…   txid ${tx.txid}`);
  const posted = await jpost(`${NODE}/tx`, tx);
  if (posted.status !== 201 && posted.status !== 200) return die('agt_claim_failed', { status: posted.status, reply: posted.json });
  const proof = await waitFor(async () => {
    const p = await jget(`${NODE}/txproof/${tx.txid}`);
    const h = p.json && Number(p.json.height);
    return Number.isFinite(h) ? { ok: true, height: h } : { ok: false, reason: 'нет доказательства' };
  }, { minutes: 15, everySec: 5, label: 'доказательство' });
  bal = await balances().catch(() => null);
  say(`      блок ${proof.height || '?'}   замок ${bal ? bal[HTLC_PREFIX + ticket.swapId] || 0 : '?'} AGT   покупатель ${bal ? bal[ticket.agt.worker] || 0 : '?'} AGT`);
  out.stages.push({ stage: 'agt_claim', ok: Boolean(proof.ok), txid: tx.txid, height: proof.height || null });

  // Журнал: одна строка на сделку, чтобы не собирать цифры по памяти.
  const journal = str('journal', path.join(keysDir, 'swap-journal.jsonl'));
  const totalFee = (pay.feeSats || 0) + claim.json.feeSats;
  const entry = { at: new Date().toISOString(), swapId: ticket.swapId, agt: ticket.agt.amount, sats: ticket.btc.sats, paymentTxid: payTxid, claimTxid, agtClaimTxid: tx.txid, feesSats: totalFee, feesPct: +((totalFee / ticket.btc.sats) * 100).toFixed(2), payoutTo };
  try { fs.appendFileSync(journal, JSON.stringify(entry) + '\n'); } catch { /* журнал не повод падать */ }
  out.journal = entry;
  say('');
  say(`ГОТОВО: ${ticket.btc.sats} sats → ${claim.json.valueSats}, комиссии ${totalFee} sat (${entry.feesPct}%), ${ticket.agt.amount} AGT у покупателя`);
  return print(out);
}

function pgp(file) {
  if (!file) return null;
  try { const k = readJson(file, 'ключ'); return pubkeyOf(k.privkey).toString('hex'); } catch { return null; }
}

// ---------- refund ----------
async function cmdRefund() {
  const ticketPath = str('ticket') || (KEYS ? path.join(KEYS, 'ticket.json') : '');
  let tk;
  try { tk = readJson(ticketPath, 'тикет'); } catch (e) { return die(String(e.message || e)); }
  const dec = parseHtlcOpenMemo(tk.agt.openMemo, tk.swapId);
  if (!dec) return die('open_memo_invalid');

  // Сумма возврата — только из цепи. В тикете лежит задуманная сумма, а в замке
  // может лежать меньше (часть уже выплачена) или больше (долив). Нода и есть истина.
  let vault;
  try {
    const v = await htlcVault(tk.swapId);
    if (!v.ok) return die('htlc_open_not_found_in_chain', { id: tk.swapId, scanned: v.scanned });
    vault = v.balance;
  } catch (e) { return die('chain_read_failed', { node: NODE, detail: String(e.message || e) }); }

  const tip = nowSec();
  const out = { ok: true, cmd: 'refund', swapId: tk.swapId, dryRun: !EXECUTE, memo: `htlcrefund:${tk.swapId}`, vault };
  say(`в замке ${HTLC_PREFIX + tk.swapId}: ${vault} AGT (по ноде, не по тикету ${tk.agt.amount})`);
  if (vault <= 0) {
    say('возвращать нечего: замок пуст');
    out.ok = false; out.error = 'vault_empty';
    return print(out);
  }
  if (tip <= dec.deadlineTs) {
    say(`возврат ещё нельзя: дедлайн ${new Date(dec.deadlineTs * 1000).toISOString()}, сейчас ${new Date(tip * 1000).toISOString()}`);
    out.ok = false; out.error = 'deadline_not_passed';
    return print(out);
  }
  out.from = HTLC_PREFIX + tk.swapId;
  out.to = tk.agt.employer;
  out.amount = vault;
  if (!EXECUTE) { say(`вернул бы ${out.amount} AGT на ${out.to}`); say('dry-run: не отправлено'); return print(out); }
  const tx = { from: out.from, to: out.to, amount: out.amount, nonce: Date.now() * 1000, ts: nowSec(), memo: out.memo };
  tx.txid = txDigest(tx);
  const posted = await jpost(`${NODE}/tx`, tx);
  if (posted.status !== 201 && posted.status !== 200) return die('refund_failed', { status: posted.status, reply: posted.json });
  out.txid = tx.txid;
  say(`возврат отправлен: ${tx.txid}`);
  return print(out);
}

// ---------- fund: только платёж в BTC-замок ----------
async function cmdFund() {
  const ticketPath = str('ticket') || (KEYS ? path.join(KEYS, 'ticket.json') : '');
  let tk = null;
  if (ticketPath) { try { tk = readJson(ticketPath, 'тикет'); } catch { tk = null; } }
  const to = str('to') || (tk && tk.btc && tk.btc.address) || '';
  const amount = num('amount', tk && tk.btc ? tk.btc.sats : 0);
  if (!to) return die('нужны --to (адрес BTC-замка) или --ticket');
  if (!amount) return die('нужны --amount или --ticket с суммой');
  const fundKey = str('fund-key-file', keyFile('btc-key-buyer.json') || (KEYS ? path.join(KEYS, 'btc-key-buyer.json') : ''));
  if (!tk) return die('нужен --ticket: адрес замка сверяется с тикетом');
  if (!enforceLimits({ agt: tk?.agt?.amount, sats: amount }, 'fund')) return;
  const r = await fundLock({ utxoSpec: str('fund-utxo', str('utxo')), to, amount, keyFile: fundKey, feeRate: SAT_PER_VB, ticket: tk });
  return print({
    ok: r.ok, cmd: 'fund', dryRun: !EXECUTE, txid: r.txid, feeSats: r.fee, changeSats: r.change,
    sent: r.sent, error: r.error || null, errors: r.errors || null, checks: r.checks,
  });
}

// ---------- старт ----------
if (cmd === 'quote') cmdQuote();
else if (cmd === 'report') cmdReport();
else if (cmd === 'status') await cmdStatus();
else if (cmd === 'fund') await cmdFund();
else if (cmd === 'run') await cmdRun();
else if (cmd === 'refund') await cmdRefund();
else die(`неизвестная команда: ${cmd} (есть run, fund, status, refund)`);
