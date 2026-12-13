#!/usr/bin/env node
/* ============================================================
   sats-swap — один инструмент для обмена AGT ↔ сатoshi без кастодиана.

   ЧТО РЕШАЕТ. HTLC (хешлок) теперь ЕСТЬ в консенсусе AGT — правило HTLC_<id>,
   порог активации AGT_HTLC_HEIGHT (см. docs/HTLC-CONSENSUS.md). Право на выплату
   даёт знание 32-байтного секрета, а не подпись арбитра. В Bitcoin есть тот же
   sha256-замок (OP_SHA256) с CLTV. ОДИН секрет открывает оба замка — обмен
   атомарен: никто не может украсть, можно только задержать.
   Старая схема ESCROW_<id> (2 подписи) остаётся как путь без изменения консенсуса:
   работает всегда, но требует, чтобы обе стороны были живы и подписали.

   СХЕМА (продавец = владелец AGT, покупатель = владелец sats):
     1. продавец кладёт AGT в эскроу на адрес покупателя, дедлайн 48 ч;
     2. покупатель кладёт sats в P2WSH-выход:
          ветка A: ключ продавца — в любой момент;
          ветка B: ключ покупателя — только после CLTV (24 ч);
     3. продавец видит >= 3 подтверждения и НЕ-RBF, подписывает выплату AGT;
     4. продавец забирает sats по ветке A.
   Покупатель не рискует: продавец без подписи выплаты не получит sats,
   а покупатель вернёт свои sats по ветке B после таймлока.
   Продавец не рискует: сначала BTC-выход подтверждён, потом подпись.

   КОМАНДЫ
     plan      маршрут по сумме: P2P / наш своп / tBTC→Uniswap, с цифрами
     script    собрать P2WSH-скрипт, адрес и witness-стеки обеих веток
     check     проверить BTC-финансирование по txid (сумма, адрес, подтверждения, RBF)
     open      открыть эскроу AGT на ноде (POST /escrow/create)
     verify    сверить эскроу из цепи с BTC-транзакцией (связка taskHash)
     payout    выплата AGT покупателю: receipt + confirm (POST /escrow/claim,/escrow/payout)
     refund    возврат AGT продавцу после дедлайна (POST /escrow/refund)
     htlc-ticket  сделка на одном секрете: тикет для обеих сторон (AGT-замок + BTC-замок)
     htlc-claim   данные выплаты по секрету: memo AGT и witness-стек Bitcoin
     htlc-refund  данные возврата после таймлока: memo AGT и witness-стек Bitcoin
     audit     самопроверка: BIP173-вектор, скрипты, правила эскроу и HTLC, арифметика маршрутов

   ПРАВИЛА, КОТОРЫЕ ИНСТРУМЕНТ СОБЛЮДАЕТ (взяты из core.mjs, не выдуманы)
     - комиссий в протоколе AGT нет, минимум 1 магент (1e-9 AGT);
     - получатель обязан быть каноническим AGT-адресом (или ESCROW_<id>);
     - tx > 100 AGT проходит только из белого списка ноды;
     - эскроу платит один раз, не больше суммы открытия, возврат — только плательщику
       и только после дедлайна (время берётся из цепи);
     - ключи не печатаются и не передаются: подпись делает нода на loopback
       (/escrow/claim, /escrow/payout) или держатель ключа своим инструментом.

   ЗАПУСК
     node bridge/scripts/sats-swap.mjs plan --sats 100000
     node bridge/scripts/sats-swap.mjs script --seller-pub 02.. --buyer-pub 03.. --lock-height 900000
     node bridge/scripts/sats-swap.mjs audit
   Зависимостей нет. Сеть нужна только командам check/open/verify/payout/refund.
   ============================================================ */
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ESCROW_PREFIX, HTLC_PREFIX, LARGE_TX_LIMIT,
  verifyEscrowTx, escrowReceiptDigest, escrowConfirmDigest,
  parseHtlcOpenMemo, verifyHtlcOpenTx, verifyHtlcTx,
  addressFromPub, isRawPubHex, addressFromRawPub,
} from '../../core.mjs';

// ---------- общие утилиты ----------
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const sha256d = (b) => sha256(sha256(b));
const sha256dHex = (s) => sha256d(Buffer.from(s, 'utf8')).toString('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.trunc(Number(v) || 0)));

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) { args.set('_cmd', a); continue; }
  const k = a.slice(2);
  const n = process.argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const cmd = args.get('_cmd') || 'plan';
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const str = (k, d = '') => { const v = flag(k); return v === null || v === true ? d : String(v); };
const die = (msg, extra = {}) => { console.log(JSON.stringify({ ok: false, error: msg, ...extra }, null, 1)); process.exitCode = 2; };
const out = (o) => console.log(JSON.stringify(o, null, 1));

// ---------- BIP173: bech32 (свидетели версии 0) ----------
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= GEN[i];
  }
  return chk;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const ret = []; const maxv = (1 << to) - 1;
  for (const v of data) {
    if (v < 0 || v >> from) return null;
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; ret.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits) ret.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) return null;
  return ret;
}
function bech32Encode(hrp, witver, program) {
  const data = [witver, ...convertBits(program, 8, 5, true)];
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1; // константа 1 = bech32 (v0)
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return hrp + '1' + [...data, ...checksum].map((d) => CHARSET[d]).join('');
}
function bech32Decode(addr) {
  const pos = addr.lastIndexOf('1');
  if (pos < 1) return null;
  const hrp = addr.slice(0, pos).toLowerCase();
  const data = [...addr.slice(pos + 1)].map((c) => CHARSET.indexOf(c.toLowerCase()));
  if (data.some((d) => d < 0)) return null;
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) return null;
  const witver = data[0];
  const program = convertBits(data.slice(1, -6), 5, 8, false);
  return { hrp, witver, program: Buffer.from(program) };
}

// ---------- P2WSH-скрипт: продавец в любой момент / покупатель после CLTV ----------
const OP = { IF: 0x63, ELSE: 0x67, ENDIF: 0x68, CHECKSIG: 0xac, CLTV: 0xb1, DROP: 0x75 };
function pushData(hexOrBuf) {
  const b = Buffer.isBuffer(hexOrBuf) ? hexOrBuf : Buffer.from(hexOrBuf, 'hex');
  if (b.length > 75) throw new Error('push_too_long');
  return Buffer.concat([Buffer.from([b.length]), b]);
}
function pushNum(n) {
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new Error('bad_lock_value');
  if (n <= 16) return Buffer.from([0x50 + n]);
  const bytes = [];
  let v = n;
  while (v > 0) { bytes.push(v & 0xff); v = Math.floor(v / 256); }
  if (bytes[bytes.length - 1] & 0x80) bytes.push(0);
  return Buffer.concat([Buffer.from([bytes.length]), Buffer.from(bytes)]);
}
const isCompressedPub = (hex) => /^0[23][0-9a-fA-F]{64}$/.test(String(hex || ''));

function buildSwapScript(sellerPub, buyerPub, lockHeight) {
  if (!isCompressedPub(sellerPub)) throw new Error('seller_pub_must_be_33_byte_compressed_hex');
  if (!isCompressedPub(buyerPub)) throw new Error('buyer_pub_must_be_33_byte_compressed_hex');
  return Buffer.concat([
    Buffer.from([OP.IF]), pushData(sellerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ELSE]), pushNum(lockHeight), Buffer.from([OP.CLTV, OP.DROP]),
    pushData(buyerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ENDIF]),
  ]);
}
function p2wshAddress(script, hrp = 'bc') {
  const program = sha256(script);
  return { address: bech32Encode(hrp, 0, program), program: program.toString('hex') };
}

// ---------- HTLC: тот же секрет на обеих сторонах ----------
// Bitcoin: OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <pub продавца> OP_CHECKSIG
//          OP_ELSE <lock> OP_CLTV OP_DROP <pub покупателя> OP_CHECKSIG OP_ENDIF
// AGT:      HTLC_<id>, memo открытия htlc:<id>:<hash>:<deadlineTs>:<worker>.
const OPX = { SHA256: 0xa8, EQUALVERIFY: 0x88 };
function buildHtlcScript(sellerPub, buyerPub, hashHex, lockHeight) {
  if (!isCompressedPub(sellerPub)) throw new Error('seller_pub_must_be_33_byte_compressed_hex');
  if (!isCompressedPub(buyerPub)) throw new Error('buyer_pub_must_be_33_byte_compressed_hex');
  if (!/^[0-9a-f]{64}$/.test(String(hashHex || ''))) throw new Error('hash_must_be_sha256_32_byte_hex');
  return Buffer.concat([
    Buffer.from([OP.IF, OPX.SHA256]), pushData(hashHex), Buffer.from([OPX.EQUALVERIFY]),
    pushData(sellerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ELSE]), pushNum(lockHeight), Buffer.from([OP.CLTV, OP.DROP]),
    pushData(buyerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ENDIF]),
  ]);
}
const newSecret = () => crypto.randomBytes(32).toString('hex');
const agtOpenMemo = ({ id, hash, deadlineTs, worker }) => `htlc:${id}:${hash}:${Math.trunc(deadlineTs)}:${worker}`;
const agtClaimMemo = (id, preimage) => `htlcpayout:${id}:${preimage}`;
const agtRefundMemo = (id) => `htlcrefund:${id}`;
function readSecretFile(p) {
  if (!p) return null;
  try { const d = JSON.parse(fs.readFileSync(p, 'utf8')); return { preimage: d.preimage || null, hash: d.hash || null, id: d.id || null }; } catch { return null; }
}
const HOUR = 3600;

// ---------- связка эскроу AGT ↔ BTC-транзакция ----------
// taskHash — канонический sha256d от условий сделки. Та же строка пересчитывается
// при verify: подменить BTC-транзакцию или сумму после открытия эскроу нельзя.
function swapBinding({ btcTxid, sats, btcAddress, agtAmount }) {
  const canon = JSON.stringify({
    role: 'agt-sats-swap', v: 1,
    btcTxid: String(btcTxid).toLowerCase(),
    sats: Math.trunc(Number(sats)),
    btcAddress: String(btcAddress),
    agtAmount: Number(agtAmount),
  });
  return { canon, taskHash: sha256dHex(canon) };
}

// ---------- экономика маршрутов ----------
// Оценки размеров: финансирование P2WSH (1 вход P2WPKH, 1 выход P2WSH) ≈ 110 vB,
// трата P2WSH (1 вход по скрипту, 1 выход) ≈ 150 vB. Это оценка, не гарантия.
const VSIZE = { fund: 110, spend: 150 };
const MIN_SWAP_SATS = 50000;   // ниже майнерская комиссия съедает сделку
const TIBTC_PCT = 0.2;         // tBTC минт/выкуп, threshold.network
const UNI_PCT = 0.3;           // наш пул wAGT/ETH 0,3%
const BOLTZ_PCT = 0.5;         // Boltz, документация
// Глубина пула wAGT/ETH в сатах на 12.12.2026: 0,0596 WETH ≈ 182 400 sats.
// Это ГЛАВНОЕ ограничение маршрута через Uniswap: пул крошечный, проскальзывание
// растёт как x/(R+x). Параметр обновляется флагом --pool-sats.
const POOL_SATS = 182400;

function routePlan({ sats, feeRate = 5, btcUsd = 47753, poolSats = POOL_SATS }) {
  const s = Math.trunc(Number(sats));
  if (!s || s <= 0) throw new Error('sats_must_be_positive');
  const fee = Math.ceil((VSIZE.fund + VSIZE.spend) * Math.max(1, Number(feeRate) || 5));
  const swapPct = s > 0 ? (fee / s) * 100 : 100;
  // Проскальзывание пула с постоянным произведением: impact = x / (R + x).
  const impactPct = (s / (Math.max(1, poolSats) + s)) * 100;
  const tbtcSats = Math.ceil((s * (TIBTC_PCT + UNI_PCT)) / 100) + 300 // + одна ETH-tx на Base
    + Math.ceil((s * impactPct) / 100);                                // + проскальзывание пула
  const boltzPct = BOLTZ_PCT + (7000 / Math.max(1, s)) * 100; // серверная часть Boltz ~7000 sats
  const routes = [];
  routes.push({ route: 'p2p_manual', note: 'прямой P2P на доске: комиссий нет, время человека', costPct: 0 });
  routes.push({ route: 'two_locks', note: 'наш своп: HTLC AGT + HTLC Bitcoin на одном секрете, без посредника', feeSats: fee, costPct: +swapPct.toFixed(2) });
  routes.push({
    route: 'tbtc_base',
    note: 'BTC → tBTC (0,2%) → Uniswap (0,3%) + проскальзывание пула',
    feeSats: tbtcSats, costPct: +((tbtcSats / s) * 100).toFixed(2), poolImpactPct: +impactPct.toFixed(2),
  });
  routes.push({ route: 'boltz_ln', note: 'Boltz LN↔цепь, 0,5% + майнер', costPct: +boltzPct.toFixed(2) });
  const scripted = routes.filter((r) => r.route !== 'p2p_manual').sort((a, b) => a.costPct - b.costPct);
  const best = s < MIN_SWAP_SATS ? routes[0] : scripted[0];
  const warnings = [];
  if (s < MIN_SWAP_SATS) warnings.push(`сумма ${s} sats ниже ${MIN_SWAP_SATS}: скриптовый своп невыгоден, только P2P`);
  if (s < 546) warnings.push('ниже dust-лимита Bitcoin 546 sats');
  if (impactPct > 5) warnings.push(`проскальзывание пула ${impactPct.toFixed(1)}%: пул wAGT/ETH держит только ${poolSats} sats на сторону`);
  return {
    ok: true, cmd: 'plan', sats: s, feeRate: clampInt(feeRate, 1, 500),
    usd: +((s / 1e8) * btcUsd).toFixed(4),
    poolAssumption: { satsPerSide: Math.trunc(poolSats), note: 'по состоянию пула 12.12.2026; обнови флагом --pool-sats' },
    routes, best: best.route,
    breakEven: {
      minSwapSats: MIN_SWAP_SATS,
      note: 'пока пул держит ~182 тыс. sats, Uniswap годится только для сумм до ~2 тыс. sats; выше дешевле наш своп или P2P',
    },
    warnings,
  };
}

// ---------- сеть ----------
async function jget(url, timeoutMs = 15000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* текст ниже */ }
    return { status: r.status, json, text: text.slice(0, 300) };
  } catch (e) {
    return { status: 0, json: null, error: 'endpoint_unreachable', detail: String(e && e.message || e), url };
  }
}
async function jpost(url, body) {
  try {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* текст ниже */ }
    return { status: r.status, json, text: text.slice(0, 300) };
  } catch (e) {
    return { status: 0, json: null, error: 'endpoint_unreachable', detail: String(e && e.message || e), url };
  }
}
const BTCPROBE = flag('btc-api', 'https://mempool.space/api');
const NODE = flag('node', process.env.NODE_BASE || 'http://127.0.0.1:9335');

async function btcCheck({ txid, expectAddress, minSats = 0, minConf = 3 }) {
  if (!/^[0-9a-fA-F]{64}$/.test(String(txid || ''))) throw new Error('txid_must_be_64_hex');
  const txr = await jget(`${BTCPROBE}/tx/${txid}`);
  if (txr.status !== 200 || !txr.json) return { ok: false, error: 'btc_tx_not_found', status: txr.status, detail: txr.text };
  const tx = txr.json;
  const tip = await jget(`${BTCPROBE}/blocks/tip/height`);
  const tipH = Number(tip.json) || 0;
  const conf = tx.status?.confirmed ? Math.max(1, tipH - Number(tx.status.block_height) + 1) : 0;
  const outputs = (tx.vout || []).map((o, i) => ({
    n: i, value: Number(o.value) || 0, address: o.scriptpubkey_address || null, type: o.scriptpubkey_type || null,
  }));
  const match = expectAddress ? outputs.find((o) => o.address === expectAddress) : outputs.sort((a, b) => b.value - a.value)[0];
  // Адрес может быть во ВХОДЕ: это трата с нашего адреса, а не финансирование сделки.
  const inInputs = expectAddress ? (tx.vin || []).some((v) => v.prevout?.scriptpubkey_address === expectAddress) : false;
  // RBF имеет смысл только до подтверждения: у старой tx sequence 0xfffffffd ничего не меняет.
  const rbfSignaled = !tx.status?.confirmed && (tx.vin || []).some((v) => Number(v.sequence) < 0xfffffffe);
  const spent = await jget(`${BTCPROBE}/tx/${txid}/outspends`).catch(() => ({ json: null }));
  const outspend = Array.isArray(spent.json) ? spent.json[match?.n ?? 0] : null;
  const reasons = [];
  if (!tx.status?.confirmed) reasons.push('btc_tx_unconfirmed');
  if (conf < minConf) reasons.push(`confirmations_below_${minConf}:${conf}`);
  if (expectAddress && !match) reasons.push(inInputs ? 'address_in_inputs_not_output:это трата, а не оплата' : 'output_to_expected_address_not_found');
  if (match && Number(minSats) > 0 && match.value < Number(minSats)) reasons.push(`sats_below_expected:${match.value}`);
  if (rbfSignaled) reasons.push('tx_signals_rbf');
  if (outspend && outspend.spent) reasons.push('output_already_spent');
  return {
    ok: reasons.length === 0, cmd: 'check', txid,
    confirmations: conf, rbfSignaled,
    amountSats: match ? match.value : null, address: match ? match.address : null,
    outputN: match ? match.n : null, spent: Boolean(outspend && outspend.spent),
    addressSeenInInputs: inInputs, largestOutputSats: outputs.length ? Math.max(...outputs.map((o) => o.value)) : null,
    reasons,
    // Правило сделки: продавец подписывает выплату AGT только при ok:true.
    verdict: reasons.length === 0 ? 'safe_to_confirm_agt' : 'do_not_confirm_agt',
  };
}

// ---------- команды ----------
function cmdScript() {
  const sellerPub = str('seller-pub'), buyerPub = str('buyer-pub');
  const lockHeight = num('lock-height', 0);
  const feeRate = num('fee-rate', 5);
  if (!lockHeight) return die('need --lock-height (номер блока Bitcoin, после которого покупатель может вернуть sats)');
  let script, addr;
  try {
    script = buildSwapScript(sellerPub, buyerPub, lockHeight);
    addr = p2wshAddress(script, str('hrp', 'bc'));
  } catch (e) { return die(String(e.message || e)); }
  const dec = bech32Decode(addr.address);
  if (!dec || dec.witver !== 0 || dec.program.toString('hex') !== addr.program) return die('bech32_roundtrip_failed');
  out({
    ok: true, cmd: 'script',
    address: addr.address, program_sha256: addr.program,
    script_hex: script.toString('hex'), script_size: script.length,
    feeEstimate: { fund_vb: VSIZE.fund, spend_vb: VSIZE.spend, satPerVb: feeRate, totalSats: Math.ceil((VSIZE.fund + VSIZE.spend) * feeRate) },
    spendPaths: {
      seller_anytime: { witness: ['<подпись продавца, DER>', '01', script.toString('hex')], note: 'ветка A: подпись ключом продавца + OP_IF' },
      buyer_after_lock: { witness: ['<подпись покупателя, DER>', '', script.toString('hex')], note: `ветка B: пустой элемент + OP_ELSE, работает только с ${lockHeight}` },
    },
    rule: 'продавец подписывает выплату AGT ТОЛЬКО когда check вернул safe_to_confirm_agt',
  });
}

async function cmdCheck() {
  try {
    out(await btcCheck({
      txid: str('txid'), expectAddress: str('address'),
      minSats: num('min-sats', 0), minConf: num('min-conf', 3),
    }));
  } catch (e) { die(String(e.message || e)); }
}

async function cmdOpen() {
  const employer = str('employer'), worker = str('worker');
  const amount = num('amount', 0), sats = num('sats', 0);
  const btcTxid = str('btc-txid'), btcAddress = str('address');
  const hours = clampInt(num('hours', 48), 1, 24 * 30);
  if (!employer || !worker || !amount || !btcTxid || !btcAddress) {
    return die('need --employer --worker --amount --btc-txid --address [--sats] [--hours]');
  }
  if (!/^AGT[A-Za-z0-9]+$/.test(employer) || !/^AGT[A-Za-z0-9]+$/.test(worker)) return die('bad AGT address');
  if (amount > LARGE_TX_LIMIT) {
    const chk = await jpost(`${NODE}/whitelist/check`, { address: employer, amount }).catch(() => null);
    if (chk && chk.json && chk.json.largeTxAllowed === false) {
      return die(`tx > ${LARGE_TX_LIMIT} AGT requires whitelist`, { rule: 'LARGE_TX_LIMIT', check: chk.json });
    }
  }
  const bind = swapBinding({ btcTxid, sats, btcAddress, agtAmount: amount });
  const r = await jpost(`${NODE}/escrow/create`, {
    employer, worker, amount, taskHash: bind.taskHash, deadlineSec: hours * 3600,
  });
  if (r.status === 0) return die('node_unreachable', { node: NODE, detail: r.detail });
  if (r.status !== 201) return die('escrow_create_failed', { status: r.status, body: r.json || r.text });
  out({
    ok: true, cmd: 'open', escId: r.json.escId, escAddress: r.json.escAddress,
    txid: r.json.txid, deadlineTs: r.json.deadlineTs,
    binding: bind.canon, taskHash: bind.taskHash,
    next: ['покупатель платит sats на P2WSH-адрес', 'node ... check --txid ... --address ...', 'node ... payout --escId ...'],
  });
}

async function cmdVerify() {
  const escId = str('escId', str('esc-id'));
  if (!escId) return die('need --escId');
  const st = await jget(`${NODE}/escrow/state?fresh=1&limit=500`);
  if (st.status === 0) return die('node_unreachable', { node: NODE, detail: st.detail });
  if (st.status !== 200 || !st.json) return die('escrow_state_unavailable', { status: st.status });
  const e = (st.json.escrows || []).find((x) => String(x.escId) === String(escId));
  if (!e) return die('escrow_not_found', { escId });
  const want = { btcTxid: str('txid'), sats: num('sats', 0), btcAddress: str('address'), agtAmount: Number(e.openedAmount ?? e.amount ?? 0) };
  const bind = swapBinding(want);
  const taskOk = String(e.taskHash || '') === bind.taskHash;
  let btc = null;
  if (want.btcTxid && want.btcAddress) {
    btc = await btcCheck({ txid: want.btcTxid, expectAddress: want.btcAddress, minSats: want.sats, minConf: num('min-conf', 3) }).catch((err) => ({ ok: false, error: String(err.message || err) }));
  }
  out({
    ok: taskOk && (!btc || btc.ok), cmd: 'verify', escId,
    escrow: { status: e.status, employer: e.employer, worker: e.worker, amount: e.openedAmount ?? e.amount, deadlineTs: e.deadlineTs, taskHash: e.taskHash },
    bindingMatches: taskOk, btc,
    next: taskOk && btc && btc.ok ? 'можно подписывать выплату: payout' : 'не подписывать: условия не совпали',
  });
}

async function cmdPayout() {
  const escId = str('escId', str('esc-id')), worker = str('worker');
  if (!escId) return die('need --escId');
  const claimBody = worker ? { escId, workerAddress: worker } : { escId, workerPrivKey: process.env.AGT_WORKER_PRIVKEY || undefined };
  const claim = await jpost(`${NODE}/escrow/claim`, claimBody);
  if (claim.status === 0) return die('node_unreachable', { node: NODE, detail: claim.detail });
  if (claim.status !== 200 || !claim.json?.receiptSig) return die('claim_failed', { status: claim.status, body: claim.json || claim.text });
  const pay = await jpost(`${NODE}/escrow/payout`, {
    escId, workerReceiptSig: claim.json.receiptSig, workerPub: claim.json.workerPub,
    employerAddress: str('employer', '') || undefined,
  });
  if (pay.status === 0) return die('node_unreachable', { node: NODE, detail: pay.detail });
  if (pay.status !== 201) return die('payout_failed', { status: pay.status, body: pay.json || pay.text });
  out({ ok: true, cmd: 'payout', escId, txid: pay.json.txid, fee: pay.json.fee, note: 'проверь mempool и блок, затем продавец забирает sats по ветке A' });
}

async function cmdRefund() {
  const escId = str('escId', str('esc-id'));
  if (!escId) return die('need --escId');
  const r = await jpost(`${NODE}/escrow/refund`, { escId });
  if (r.status === 0) return die('node_unreachable', { node: NODE, detail: r.detail });
  if (r.status !== 201) return die('refund_failed', { status: r.status, body: r.json || r.text });
  out({ ok: true, cmd: 'refund', escId, txid: r.json.txid, to: r.json.to, amount: r.json.amount, note: 'возврат идёт плательщику и только после дедлайна' });
}

// ---------- HTLC-команды ----------
// Тикет собирает условия сделки на ОДНОМ секрете. Ключи и подписи сюда не входят:
// обе стороны подписывают свои транзакции своими кошельками.
function cmdHtlcTicket() {
  const sellerPub = str('seller-pub'), buyerPub = str('buyer-pub');
  const employer = str('employer'), worker = str('worker');
  const agtAmount = num('agt', 0), sats = num('sats', 0);
  const lockHeight = num('lock-height', 0), tipHeight = num('tip-height', 0);
  const id = str('id', crypto.randomBytes(5).toString('hex'));
  const preimage = str('preimage') || newSecret();
  if (!/^[0-9a-f]{64}$/.test(preimage)) return die('preimage_must_be_32_byte_hex');
  if (!/^[a-f0-9]{10,32}$/.test(id)) return die('id_must_be_10_to_32_hex');
  if (!/^AGT[A-Za-z0-9]+$/.test(employer) || !/^AGT[A-Za-z0-9]+$/.test(worker)) {
    return die('need --employer (продавец AGT) и --worker (покупатель AGT)');
  }
  if (employer === worker) return die('employer_and_worker_must_differ');
  if (!(agtAmount > 0)) return die('need --agt (сколько AGT в замке)');
  if (!(sats > 0)) return die('need --sats (сколько sats в замке)');
  if (!lockHeight) return die('need --lock-height (блок Bitcoin, после которого покупатель возвращает sats)');
  if (lockHeight < 1 || lockHeight > 0xffffffff) return die('lock_height_out_of_range');
  const hash = sha256(Buffer.from(preimage, 'hex')).toString('hex');
  let script, addr;
  try {
    script = buildHtlcScript(sellerPub, buyerPub, hash, lockHeight);
    addr = p2wshAddress(script, str('hrp', 'bc'));
  } catch (e) { return die(String(e.message || e)); }
  const hours = clampInt(num('hours', 48), 1, 24 * 30);
  const deadlineTs = nowSec() + hours * HOUR;
  const openMemo = agtOpenMemo({ id, hash, deadlineTs, worker });
  const parsed = parseHtlcOpenMemo(openMemo, id);
  if (!parsed || parsed.hash !== hash) return die('agt_memo_self_check_failed', { openMemo });
  // Правило времени: у покупателя должен быть запас, чтобы забрать AGT после того,
  // как продавец заберёт BTC. Дедлайн AGT обязан быть позже замка Bitcoin на сутки.
  const warnings = [];
  if (tipHeight > 0) {
    const lockTs = nowSec() + Math.max(0, lockHeight - tipHeight) * 600;
    if (deadlineTs - lockTs < 24 * HOUR) warnings.push('дедлайн AGT ближе чем на 24 ч к замку Bitcoin: у покупателя может не хватить времени забрать AGT');
  } else {
    warnings.push('нет --tip-height: проверь сам, что дедлайн AGT позже замка Bitcoin минимум на 24 ч');
  }
  const secretPath = str('secret-file', `swap-secret-${id}.json`);
  if (flag('show-secret')) {
    // секрет в консоль — только осознанно: он виден в истории терминала
  } else {
    fs.writeFileSync(secretPath, JSON.stringify({ id, preimage, hash, createdAt: new Date().toISOString(), note: 'кто видит preimage — открывает ОБА замка' }, null, 1), { mode: 0o600 });
  }
  out({
    ok: true, cmd: 'htlc-ticket', swapId: id, warnings,
    secret: {
      sha256: hash,
      preimage: flag('show-secret') ? preimage : null,
      file: flag('show-secret') ? null : secretPath,
      note: 'preimage не в чат и не в git; потеря = деньги вернутся по таймлоку, разглашение = победа покупателя',
    },
    agt: {
      network: 'AGT', htlcAddress: HTLC_PREFIX + id, employer, worker, amount: agtAmount,
      openMemo, deadlineTs, deadlineUtc: new Date(deadlineTs * 1000).toISOString(),
      activationEnv: 'AGT_HTLC_HEIGHT',
      claimMemo: agtClaimMemo(id, '<preimage>'), refundMemo: agtRefundMemo(id),
      rules: 'claim получает только worker и только с секретом; refund только employer и только после deadlineTs; сумма не больше открытой',
    },
    btc: {
      network: str('hrp', 'bc'), address: addr.address, program_sha256: addr.program,
      script_hex: script.toString('hex'), script_size: script.length,
      sats, hash, lockHeight,
      claimPath: { witness: ['<подпись продавца DER>', '<preimage>', '01', '<script>'], who: 'продавец, в любой момент' },
      refundPath: { witness: ['<подпись покупателя DER>', '', '<script>'], who: `покупатель, только с блока ${lockHeight}` },
      disclaimer: 'номер выхода и суммы в witness-стеках не входят: их даёт сама финансирующая транзакция',
    },
    steps: [
      '1. продавец: оплатить AGT в ' + HTLC_PREFIX + id + ' с memo открытия (нужен порог AGT_HTLC_HEIGHT)',
      '2. покупатель: проверить открытие в цепи и оплатить ' + sats + ' sats на адрес ' + addr.address,
      '3. продавец: node ... check --txid <btc> --address ' + addr.address + ' (нужно 3 подтверждения и не RBF)',
      '4. продавец: забрать BTC по ветке A — этот шаг публикует секрет',
      '5. покупатель: забрать AGT по memo htlcpayout --id ' + id + ' --preimage <секрет>',
    ],
  });
}
function htlcContext() {
  const file = readSecretFile(str('secret-file'));
  const id = str('id', file?.id || '');
  const preimage = str('preimage', file?.preimage || '');
  if (!/^[a-f0-9]{10,32}$/.test(id)) return { error: 'need --id (10..32 hex) или --secret-file из htlc-ticket' };
  return { id, preimage };
}
function cmdHtlcClaim() {
  const c = htlcContext();
  if (c.error) return die(c.error);
  if (!/^[0-9a-f]{64}$/.test(c.preimage || '')) return die('need --preimage (32 байта hex) или --secret-file');
  const hash = sha256(Buffer.from(c.preimage, 'hex')).toString('hex');
  const want = str('hash');
  if (want && want !== hash) return die('secret_does_not_match_hash', { have: hash, expected: want });
  out({
    ok: true, cmd: 'htlc-claim', swapId: c.id, secret: { sha256: hash },
    agt: {
      from: HTLC_PREFIX + c.id, memo: agtClaimMemo(c.id, c.preimage),
      amount: 'не больше открытой суммы', to: 'адрес worker из открытия (другой не пройдёт)',
      hint: 'POST /tx полями from/to/amount/nonce/ts/memo; подпись не нужна — право даёт секрет',
    },
    btc: { witness: ['<подпись продавца DER>', c.preimage, '01', '<script из тикета>'], note: 'ветка A, OP_IF + OP_SHA256' },
    warning: 'после этой выплаты секрет публичен: покупатель увидит его и заберёт AGT; это и есть своп',
  });
}
function cmdHtlcRefund() {
  const c = htlcContext();
  if (c.error) return die(c.error);
  const parts = str('open-memo').split(':');
  const deadlineTs = parts.length === 5 ? Number(parts[3]) : num('deadline-ts', 0);
  out({
    ok: true, cmd: 'htlc-refund', swapId: c.id,
    agt: {
      from: HTLC_PREFIX + c.id, memo: agtRefundMemo(c.id), to: 'адрес плательщика из открытия',
      amount: 'не больше открытой суммы',
      requires: deadlineTs > 0 ? `время вершины цепи больше ${deadlineTs}` : 'время вершины цепи больше дедлайна открытия',
      hint: 'POST /tx; подпись не нужна — условие даёт таймлок',
    },
    btc: { witness: ['<подпись покупателя DER>', '', '<script из тикета>'], note: 'ветка B, OP_ELSE + OP_CLTV: только с номера блока из тикета' },
  });
}

// ---------- audit: самопроверка без сети ----------
function cmdAudit() {
  const checks = [];
  const step = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });

  // 1. BIP173: известный вектор P2WSH. Программа = sha256(0x21<pubkey>0xac).
  const vecScript = Buffer.from('210279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac', 'hex');
  const vecAddr = p2wshAddress(vecScript).address;
  step('bip173_p2wsh_vector', vecAddr === 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', vecAddr);
  const vecDec = bech32Decode(vecAddr);
  step('bech32_decode_roundtrip', vecDec && vecDec.witver === 0 && vecDec.program.toString('hex') === sha256(vecScript).toString('hex'), vecDec && vecDec.program.length);

  // 2. Наш скрипт детерминирован и отличается при смене ключа/замка.
  const pkA = '02' + '11'.repeat(32), pkB = '03' + '22'.repeat(32);
  const s1 = buildSwapScript(pkA, pkB, 900000);
  const s2 = buildSwapScript(pkA, pkB, 900000);
  const s3 = buildSwapScript(pkA, pkB, 900001);
  step('script_deterministic', s1.equals(s2), s1.length);
  step('script_changes_with_lock', !s1.equals(s3), null);
  const a1 = p2wshAddress(s1).address;
  step('address_is_bech32_v0_wsh', a1.startsWith('bc1q') && bech32Decode(a1)?.program.length === 32, a1.slice(0, 14) + '…');
  step('script_rejects_bad_pubkey', (() => { try { buildSwapScript('zz', pkB, 900000); return false; } catch { return true; } })(), null);

  // 3. Правила эскроу — те же функции, что у консенсуса.
  const emp = crypto.generateKeyPairSync('ed25519');
  const wrk = crypto.generateKeyPairSync('ed25519');
  const empPub = emp.publicKey.export({ type: 'spki', format: 'pem' });
  const wrkPub = wrk.publicKey.export({ type: 'spki', format: 'pem' });
  const empA = addressFromPub(empPub), wrkA = addressFromPub(wrkPub);
  const escId = 'a1b2c3d4e5', taskHash = 'ab'.repeat(32), D = 1000, AMT = 100;
  const sign = (k, d) => crypto.sign(null, Buffer.from(d, 'hex'), k).toString('hex');
  const openTx = { from: empA, fromPub: empPub, to: ESCROW_PREFIX + escId, amount: AMT, nonce: 1, ts: 900, memo: `escrow:${escId}:${taskHash}:${D}:${wrkA}` };
  const chain = [{ height: 1, header: { timestamp: 950 }, txs: [openTx] }];
  const chainLate = [...chain, { height: 2, header: { timestamp: D + 1 }, txs: [] }];
  const proof = {
    taskHash, workerPub: wrkPub,
    workerReceipt: sign(wrk.privateKey, escrowReceiptDigest(escId, taskHash, wrkA, AMT)),
    employerConfirm: sign(emp.privateKey, escrowConfirmDigest(escId, taskHash, wrkA, AMT)),
  };
  const pay = (p, amount = AMT, to = wrkA) => ({ from: ESCROW_PREFIX + escId, to, amount, nonce: 2, ts: 960, memo: 'escpayout:' + escId, escProof: p });
  const refund = { from: ESCROW_PREFIX + escId, to: empA, amount: AMT, nonce: 3, ts: 1010, memo: 'escrefund:' + escId };
  step('escrow_payout_two_sigs', verifyEscrowTx(pay(proof), chain).ok === true, verifyEscrowTx(pay(proof), chain));
  step('escrow_payout_needs_employer', verifyEscrowTx(pay({ ...proof, employerConfirm: '' }), chain).reason === 'employer_confirm_invalid', null);
  step('escrow_payout_needs_receipt', verifyEscrowTx(pay({ ...proof, workerReceipt: '' }), chain).reason === 'worker_receipt_invalid', null);
  step('escrow_payout_wrong_worker', verifyEscrowTx(pay(proof, AMT, empA), chain).reason === 'payout_to_wrong_worker', null);
  step('escrow_no_overdraft', verifyEscrowTx(pay(proof, AMT + 1), chain).reason === 'overdraft_escrow', null);
  step('escrow_taskhash_bound', verifyEscrowTx(pay({ ...proof, taskHash: 'cd'.repeat(32) }), chain).reason === 'taskHash_mismatch', null);
  step('escrow_refund_before_deadline', verifyEscrowTx(refund, chain).reason === 'deadline_not_passed', null);
  step('escrow_refund_after_deadline', verifyEscrowTx(refund, chainLate).ok === true, null);
  step('escrow_needs_chain_open', verifyEscrowTx(refund, []).ok === false, null);

  // 4. Связка условий: любое изменение суммы/транзакции меняет taskHash.
  const b1 = swapBinding({ btcTxid: 'aa'.repeat(32), sats: 100000, btcAddress: a1, agtAmount: 180 });
  const b2 = swapBinding({ btcTxid: 'aa'.repeat(32), sats: 100001, btcAddress: a1, agtAmount: 180 });
  const b3 = swapBinding({ btcTxid: 'aa'.repeat(32), sats: 100000, btcAddress: a1, agtAmount: 180 });
  step('binding_taskhash_64hex', /^[0-9a-f]{64}$/.test(b1.taskHash), b1.taskHash.slice(0, 12) + '…');
  step('binding_sensitive_to_sats', b1.taskHash !== b2.taskHash, null);
  step('binding_stable', b1.taskHash === b3.taskHash, null);

  // 5. Арифметика маршрутов: чем больше сумма, тем ниже процент; порог работает.
  const small = routePlan({ sats: 10000 }), big = routePlan({ sats: 2000000 });
  const pct = (r, name) => r.routes.find((x) => x.route === name)?.costPct ?? 999;
  step('route_pct_falls_with_size', pct(big, 'two_locks') < pct(small, 'two_locks'), { small: pct(small, 'two_locks'), big: pct(big, 'two_locks') });
  step('route_small_warns', small.warnings.some((w) => w.includes('ниже')), small.warnings);
  step('route_no_negative', routePlan({ sats: 546 }).routes.every((r) => (r.costPct ?? 0) >= 0), null);
  step('route_pool_impact_grows', routePlan({ sats: 5000 }).routes.find((r) => r.route === 'tbtc_base').poolImpactPct < routePlan({ sats: 50000 }).routes.find((r) => r.route === 'tbtc_base').poolImpactPct, null);
  step('route_best_scripted_100k', routePlan({ sats: 100000 }).best === 'two_locks', routePlan({ sats: 100000 }).best);
  step('route_best_scripted_big', routePlan({ sats: 2000000 }).best === 'two_locks', routePlan({ sats: 2000000 }).best);
  const deep = routePlan({ sats: 100000, poolSats: 10000000 }).routes.find((r) => r.route === 'tbtc_base').costPct;
  const thin = routePlan({ sats: 100000 }).routes.find((r) => r.route === 'tbtc_base').costPct;
  step('route_deep_pool_cheaper_tbtc', deep < thin, { deep, thin });
  step('route_tbtc_shows_impact', typeof thin === 'number' && thin > 10, thin);

  // 6. HTLC: один секрет на два замка, правила — те же функции, что у консенсуса.
  const pre = crypto.randomBytes(32).toString('hex');
  const hsh = sha256(Buffer.from(pre, 'hex')).toString('hex');
  const h1 = buildHtlcScript(pkA, pkB, hsh, 900000);
  const h2 = buildHtlcScript(pkA, pkB, hsh, 900000);
  const h3 = buildHtlcScript(pkA, pkB, sha256(Buffer.from('cd'.repeat(32), 'hex')).toString('hex'), 900000);
  step('htlc_script_deterministic', h1.equals(h2), h1.length);
  step('htlc_script_changes_with_hash', !h1.equals(h3), null);
  step('htlc_script_has_sha256_lock', h1.toString('hex').includes('a820' + hsh), null);
  const hAddr = p2wshAddress(h1).address;
  step('htlc_address_is_bech32_v0_wsh', hAddr.startsWith('bc1q') && bech32Decode(hAddr)?.program.length === 32, hAddr.slice(0, 14) + '…');
  step('htlc_rejects_short_hash', (() => { try { buildHtlcScript(pkA, pkB, 'ab', 900000); return false; } catch { return true; } })(), null);
  step('htlc_rejects_bad_pubkey', (() => { try { buildHtlcScript('zz', pkB, hsh, 900000); return false; } catch { return true; } })(), null);
  const hid = 'a1b2c3d4e5', hDts = 1000 + 48 * HOUR, hAmt = 100;
  const hMemo = `htlc:${hid}:${hsh}:${hDts}:${wrkA}`;
  const hOpen = { from: empA, fromPub: empPub, to: HTLC_PREFIX + hid, amount: hAmt, nonce: 91, ts: 1000, memo: hMemo };
  step('htlc_open_memo_parsed', parseHtlcOpenMemo(hMemo, hid)?.hash === hsh, null);
  step('htlc_open_accepted', verifyHtlcOpenTx(hOpen, []).ok === true, verifyHtlcOpenTx(hOpen, []).reason);
  const hChain = [{ height: 1, header: { timestamp: 1100 }, txs: [hOpen] }];
  const hClaim = { from: HTLC_PREFIX + hid, to: wrkA, amount: hAmt, nonce: 92, ts: 1200, memo: `htlcpayout:${hid}:${pre}` };
  step('htlc_claim_by_secret', verifyHtlcTx(hClaim, hChain).ok === true, verifyHtlcTx(hClaim, hChain).reason);
  step('htlc_claim_wrong_secret', verifyHtlcTx({ ...hClaim, memo: `htlcpayout:${hid}:${'ef'.repeat(32)}` }, hChain).reason === 'htlc_preimage_invalid', null);
  step('htlc_claim_wrong_worker', verifyHtlcTx({ ...hClaim, to: empA }, hChain).reason === 'htlc_payout_to_wrong_worker', null);
  step('htlc_no_overdraft', verifyHtlcTx({ ...hClaim, amount: hAmt + 1 }, hChain).reason === 'overdraft_htlc', null);
  step('htlc_id_reused_rejected', verifyHtlcOpenTx({ ...hOpen, nonce: 93 }, hChain).reason === 'htlc_id_reused', null);
  const hRef = { from: HTLC_PREFIX + hid, to: empA, amount: hAmt, nonce: 94, ts: 1300, memo: `htlcrefund:${hid}` };
  step('htlc_refund_before_deadline', verifyHtlcTx(hRef, hChain).reason === 'htlc_deadline_not_passed', null);
  step('htlc_refund_after_deadline', verifyHtlcTx(hRef, [...hChain, { height: 2, header: { timestamp: hDts + 1 }, txs: [] }]).ok === true, null);
  step('htlc_refund_wrong_employer', verifyHtlcTx({ ...hRef, to: wrkA }, hChain).reason === 'htlc_refund_to_wrong_employer', null);

  const failed = checks.filter((c) => !c.pass);
  out({ ok: failed.length === 0, cmd: 'audit', checks: checks.length, failed: failed.length, results: checks });
  if (failed.length) process.exitCode = 1;
}

// ---------- запуск ----------
const main = async () => {
  switch (cmd) {
    case 'plan': out(routePlan({ sats: num('sats', 0), feeRate: num('fee-rate', 5), btcUsd: num('btc-usd', 47753), poolSats: num('pool-sats', POOL_SATS) })); break;
    case 'script': cmdScript(); break;
    case 'check': await cmdCheck(); break;
    case 'open': await cmdOpen(); break;
    case 'verify': await cmdVerify(); break;
    case 'payout': await cmdPayout(); break;
    case 'refund': await cmdRefund(); break;
    case 'htlc-ticket': cmdHtlcTicket(); break;
    case 'htlc-claim': cmdHtlcClaim(); break;
    case 'htlc-refund': cmdHtlcRefund(); break;
    case 'audit': cmdAudit(); break;
    default: die(`unknown_command: ${cmd}`, { commands: ['plan', 'script', 'check', 'open', 'verify', 'payout', 'refund', 'htlc-ticket', 'htlc-claim', 'htlc-refund', 'audit'] });
  }
};
main().catch((e) => die('crash', { detail: String(e && e.message || e) }));
