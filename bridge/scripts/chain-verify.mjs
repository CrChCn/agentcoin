#!/usr/bin/env node
/* ============================================================
   chain-verify — прогон ЖИВОЙ цепи через текущий валидатор.

   Зачем: перед хардфорком надо доказать, что новый код не меняет вердикт
   ни одному уже записанному блоку. Скрипт берёт снимок цепи, идёт от генезиса
   и зовёт тот же validateBlockAgainstChain, что и нода.

   Снимок берётся с живой ноды (только чтение):
     curl -s -o chain.json "https://node1.agentcoin.work/chain/snapshot?format=json"

   ЗАПУСК
     node bridge/scripts/chain-verify.mjs --file chain.json
     node bridge/scripts/chain-verify.mjs --file chain.json --htlc-height 1

   --htlc-height H   включить правило HTLC с высоты H (проверка, что история его проходит)
   --from N --to M   только участок цепи
   --quiet           без промежуточного прогресса
   ============================================================ */
'use strict';

import fs from 'node:fs';
import { validateBlockAgainstChain, balancesOf, htlcActivationHeight } from '../../core.mjs';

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
const die = (m, e = {}) => { console.log(JSON.stringify({ ok: false, error: m, ...e }, null, 1)); process.exitCode = 2; };

function main() {
  const file = String(flag('file', ''));
  if (!file) return die('need --file (снимок /chain/snapshot?format=json)');

  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return die('snapshot_read_failed', { file, detail: String(e && e.message || e) });
  }
  const full = Array.isArray(data) ? data : data.chain;
  if (!Array.isArray(full) || full.length < 2) return die('snapshot_has_no_chain', { blocks: Array.isArray(full) ? full.length : null });

  const from = Math.max(1, num('from', 1));
  const to = Math.min(full.length - 1, num('to', full.length - 1));
  const htlcHeight = num('htlc-height', 0);
  const quiet = Boolean(flag('quiet', false));
  const maxFail = Math.max(1, num('max-fail', 10));
  const opts = {};
  if (htlcHeight > 0) opts.htlcActivation = htlcHeight;
  try {
    const envValue = htlcActivationHeight(opts);
    if (htlcHeight > 0 && envValue !== htlcHeight) return die('htlc_threshold_not_applied', { asked: htlcHeight, got: envValue });
  } catch (e) {
    return die('htlc_threshold_invalid', { detail: String(e.message || e) });
  }

  const prefix = [];
  const failures = [];
  const t0 = Date.now();
  let checked = 0;
  for (let i = 0; i < full.length; i++) {
    const block = full[i];
    if (!block || typeof block.height !== 'number' || block.height !== i) {
      failures.push({ height: i, reason: 'bad_block_shape_or_height_gap', gotHeight: block?.height ?? null });
      break;
    }
    if (i < from) { prefix.push(block); continue; }
    if (i > to) break;
    const reason = validateBlockAgainstChain(block, prefix, opts);
    checked++;
    if (reason) {
      failures.push({ height: i, hash: block.hash, reason, txs: (block.txs || []).length });
      if (failures.length >= maxFail) break;
    }
    prefix.push(block);
    if (!quiet && checked % 25000 === 0) {
      console.log(`  ... ${checked} блоков, h=${i}, ошибок ${failures.length}, ${Math.round((Date.now() - t0) / 1000)} c`);
    }
  }

  const bal = balancesOf(prefix);
  const negative = Object.entries(bal).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v < -1e-9);
  const supply = Object.values(bal).reduce((s, v) => s + Math.max(0, Number(v) || 0), 0);
  const tip = prefix.length ? prefix[prefix.length - 1] : null;

  const summary = {
    ok: failures.length === 0,
    cmd: 'chain-verify',
    file, blocksInSnapshot: full.length,
    checkedBlocks: checked, from, to,
    mode: htlcHeight > 0 ? `htlc_active_from_${htlcHeight}` : 'legacy',
    tipHeight: tip ? tip.height : null,
    tipHash: tip ? tip.hash : null,
    supply: +supply.toFixed(9),
    negativeBalances: negative.length,
    ms: Date.now() - t0,
    failures,
  };
  console.log(JSON.stringify(summary, null, 1));
  if (failures.length) process.exitCode = 1;
}

main();
