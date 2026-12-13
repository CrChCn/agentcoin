#!/usr/bin/env node
/* ============================================================
   htlc-e2e — сквозная проверка замка HTLC на ЖИВОЙ ноде.

   Что проверяет (не только правила, а весь путь):
     кошельки → майнинг → открытие замка (подписанная tx) → блок →
     забор по секрету без подписи → блок → балансы →
     второй замок с просроченным дедлайном → возврат по таймлоку → блок.

   Нода должна быть с активным правилом: /info → activations.htlc <= blocks.
   Ключи живут только в памяти процесса: в вывод не попадают и на диск не пишутся.

   ЗАПУСК
     node bridge/scripts/htlc-e2e.mjs --node http://127.0.0.1:9336 --amount 10 --blocks 3

   Только для тестовой ноды: скрипт майнит блоки и двигает AGT этой цепи.
   ============================================================ */
'use strict';

import crypto from 'node:crypto';
import {
  HTLC_PREFIX, signTransaction, txDigest,
} from '../../core.mjs';

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) { args.set('_cmd', a); continue; }
  const k = a.slice(2);
  const n = process.argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const NODE = String(flag('node', 'http://127.0.0.1:9336')).replace(/\/+$/, '');
const AMOUNT = num('amount', 10);
const BLOCKS = Math.max(2, num('blocks', 3));
const nowSec = () => Math.floor(Date.now() / 1000);

const checks = [];
const step = (name, pass, detail = null) => {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? '  ok  ' : 'FAIL  '}${name}${detail !== null && !pass ? ' :: ' + JSON.stringify(detail) : ''}`);
};
function die(msg, extra = {}) {
  console.log(JSON.stringify({ ok: false, error: msg, ...extra }, null, 1));
  process.exitCode = 2;
  throw new Error(msg);
}

async function api(method, path, bodyObj) {
  const url = NODE + path;
  try {
    const r = await fetch(url, {
      method,
      headers: bodyObj === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    let j = null;
    try { j = text ? JSON.parse(text) : null; } catch { /* текст ниже */ }
    return { status: r.status, json: j, text: text.slice(0, 300) };
  } catch (e) {
    return { status: 0, json: null, error: 'node_unreachable', detail: String(e && e.message || e), url };
  }
}

async function mine(miner) {
  for (let i = 0; i < 30; i++) {
    const r = await api('POST', '/mine', { miner });
    if (r.status === 200 && r.json?.mined) return r.json.mined;
    if (r.status === 202) continue; // слайс кончился, майнер продолжает
    die('mine_failed', { status: r.status, body: r.json || r.text });
  }
  die('mine_slice_exhausted_30_tries');
}

async function newWallet(label) {
  const r = await api('POST', '/wallet/create', { label });
  if (r.status !== 201 || !r.json?.address) die('wallet_create_failed', { status: r.status, body: r.json || r.text });
  return { address: r.json.address, pub: r.json.pub, privKey: r.json.privKey };
}

async function balances() {
  // fresh=1: снимок /balances кешируется на 5 с, а блоки в тесте идут быстрее
  const r = await api('GET', '/balances?fresh=1&limit=200');
  const j = r.json || {};
  const list = j.balances || j.items || j;
  const map = {};
  if (Array.isArray(list)) for (const row of list) map[row.address] = Number(row.balance ?? row.amount ?? 0);
  else if (list && typeof list === 'object') for (const [a, v] of Object.entries(list)) map[a] = Number(v && typeof v === 'object' ? (v.balance ?? 0) : v);
  return map;
}

const main = async () => {
  // 0. порог на ноде
  const info = await api('GET', '/info');
  if (!info.json) die('node_unreachable', { node: NODE, status: info.status, detail: info.detail });
  const act = info.json.activations || {};
  step('node_has_htlc_field', Boolean(info.json.activations), info.json.activations ?? null);
  step('htlc_threshold_active', Number.isFinite(act.htlc) && info.json.blocks >= act.htlc, { htlc: act.htlc, blocks: info.json.blocks });
  if (!(Number.isFinite(act.htlc) && info.json.blocks >= act.htlc)) {
    die('htlc_not_active_on_node', { htlc: act.htlc ?? null, blocks: info.json.blocks });
  }

  const emp = await newWallet('htlc-e2e-employer');
  const wrk = await newWallet('htlc-e2e-worker');
  step('wallets_created', /^AGT[0-9a-f]{40}$/.test(emp.address) && /^AGT[0-9a-f]{40}$/.test(wrk.address));

  for (let i = 0; i < BLOCKS; i++) await mine(emp.address);
  const b0 = await balances();
  step('employer_funded', (b0[emp.address] || 0) >= AMOUNT, b0[emp.address] || 0);

  // 1. открытие замка: подписанная tx работодателя на HTLC_<id>
  const id = crypto.randomBytes(5).toString('hex');
  const preimage = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
  const deadlineTs = nowSec() + 3600;
  const open = {
    from: emp.address, fromPub: emp.pub, to: HTLC_PREFIX + id, amount: AMOUNT,
    nonce: Date.now() * 1000 + 1, ts: nowSec(),
    memo: `htlc:${id}:${hash}:${deadlineTs}:${wrk.address}`,
  };
  open.signature = signTransaction(open, emp.privKey);
  open.txid = txDigest(open);
  const rOpen = await api('POST', '/tx', open);
  step('open_accepted_by_node', rOpen.status === 201, { status: rOpen.status, body: rOpen.json || rOpen.text });
  await mine(emp.address);
  const pOpen = await api('GET', '/txproof/' + open.txid);
  step('open_in_block', pOpen.status === 200 && Number.isFinite(pOpen.json?.height), { status: pOpen.status });

  const b1 = await balances();
  step('vault_holds_amount', Math.abs((b1[HTLC_PREFIX + id] || 0) - AMOUNT) < 1e-9, b1[HTLC_PREFIX + id] || 0);

  // 2. забор по секрету: подписи нет, право даёт preimage
  const claim = {
    from: HTLC_PREFIX + id, to: wrk.address, amount: AMOUNT,
    nonce: Date.now() * 1000 + 2, ts: nowSec(),
    memo: `htlcpayout:${id}:${preimage}`,
  };
  claim.txid = txDigest(claim);
  const rClaim = await api('POST', '/tx', claim);
  step('claim_accepted_by_node', rClaim.status === 201, { status: rClaim.status, body: rClaim.json || rClaim.text });
  await mine(emp.address);
  const pClaim = await api('GET', '/txproof/' + claim.txid);
  step('claim_in_block', pClaim.status === 200 && Number.isFinite(pClaim.json?.height), { status: pClaim.status });
  const b2 = await balances();
  step('vault_empty_after_claim', Math.abs(b2[HTLC_PREFIX + id] || 0) < 1e-9, b2[HTLC_PREFIX + id] || 0);
  step('worker_paid', Math.abs((b2[wrk.address] || 0) - AMOUNT) < 1e-9, b2[wrk.address] || 0);

  // 3. чужой секрет и чужая выплата: нода обязана отказать
  const bad = { ...claim, memo: `htlcpayout:${id}:${'00'.repeat(32)}`, nonce: claim.nonce + 1 };
  bad.txid = txDigest(bad);
  const rBad = await api('POST', '/tx', bad);
  step('wrong_secret_rejected', rBad.status === 400, { status: rBad.status });

  // 4. возврат по таймлоку на втором замке с просроченным дедлайном
  const id2 = crypto.randomBytes(5).toString('hex');
  const pastDeadline = nowSec() - 60;
  const open2 = {
    from: emp.address, fromPub: emp.pub, to: HTLC_PREFIX + id2, amount: AMOUNT,
    nonce: Date.now() * 1000 + 3, ts: nowSec(),
    memo: `htlc:${id2}:${hash}:${pastDeadline}:${wrk.address}`,
  };
  open2.signature = signTransaction(open2, emp.privKey);
  open2.txid = txDigest(open2);
  const rOpen2 = await api('POST', '/tx', open2);
  step('second_lock_accepted', rOpen2.status === 201, { status: rOpen2.status });
  await mine(emp.address);

  const beforeRefund = (await balances())[emp.address] || 0;
  const refund = {
    from: HTLC_PREFIX + id2, to: emp.address, amount: AMOUNT,
    nonce: Date.now() * 1000 + 4, ts: nowSec(), memo: `htlcrefund:${id2}`,
  };
  refund.txid = txDigest(refund);
  const rRefund = await api('POST', '/tx', refund);
  step('refund_accepted_after_deadline', rRefund.status === 201, { status: rRefund.status, body: rRefund.json || rRefund.text });
  await mine(emp.address);
  const pRefund = await api('GET', '/txproof/' + refund.txid);
  step('refund_in_block', pRefund.status === 200 && Number.isFinite(pRefund.json?.height), { status: pRefund.status });
  const afterRefund = (await balances())[emp.address] || 0;
  step('payer_got_money_back', afterRefund - beforeRefund >= AMOUNT - 1e-9, { beforeRefund, afterRefund });

  // 5. тот же замок второй раз уже пуст
  const twin = { ...refund, nonce: refund.nonce + 1, txid: '' };
  twin.txid = txDigest(twin);
  const rTwin = await api('POST', '/tx', twin);
  step('second_spend_rejected', rTwin.status === 400, { status: rTwin.status });

  const failed = checks.filter((c) => !c.pass);
  console.log(JSON.stringify({
    ok: failed.length === 0, cmd: 'htlc-e2e', node: NODE, amountAgt: AMOUNT,
    checks: checks.length, failed: failed.length,
    swap: { htlcId: id, claimHeight: pClaim.json?.height ?? null, refundHeight: pRefund.json?.height ?? null },
  }, null, 1));
  if (failed.length) process.exitCode = 1;
};

main().catch((e) => {
  if (!process.exitCode) die('crash', { detail: String(e && e.message || e) });
});
