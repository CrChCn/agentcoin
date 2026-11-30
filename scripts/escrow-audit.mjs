#!/usr/bin/env node
// Аудит эскроу по файлу цепи: что открыто, что выплачено, что возвращено, и что
// заперто (деньги ушли на ESCROW_, но ни payout, ни refund невозможны).
// Только чтение: ни подписей, ни отправки tx.
//
//   node scripts/escrow-audit.mjs [chain.json] [--strict] [--anchor=N] [--legacy-memo]
//
// --strict      → exit 1, если есть запертые эскроу или открытия без привязки к tx.to
// --anchor      → высота, с которой findEscrowOpen требует tx.to === ESCROW_<escId>
//                 (по умолчанию env AGT_ESCROW_OPEN_ANCHOR_HEIGHT или Infinity)
// --legacy-memo → разбирать memo старым строгим regex (taskHash только hex) —
//                 так «до» видно, что именно было заперто фиксом
import fs from 'node:fs';
import { ESCROW_PREFIX, findEscrowOpen, parseEscrowOpenMemo } from '../core.mjs';

const args = process.argv.slice(2);
const strict = args.includes('--strict');
const legacyMemo = args.includes('--legacy-memo');
const LEGACY_MEMO_RE = /^escrow:([a-f0-9]{10,32}):([a-f0-9]{16,64}):(\d+):(AGT[A-Za-z0-9]+)$/;
const parseMemo = legacyMemo
  ? (memo) => {
    const m = typeof memo === 'string' ? memo.match(LEGACY_MEMO_RE) : null;
    return m ? { escId: m[1], taskHash: m[2], deadlineTs: Number(m[3]), worker: m[4] } : null;
  }
  : (memo) => parseEscrowOpenMemo(memo);
const anchorArg = args.find(a => a.startsWith('--anchor='));
const file = args.find(a => !a.startsWith('--')) || process.env.AGT_CHAIN_FILE || '/opt/agentcoin-node/data/chain.json';
const anchor = anchorArg ? Number(anchorArg.slice('--anchor='.length)) : undefined;
const opts = anchor === undefined ? {} : { escrowOpenAnchor: anchor };

let chain;
try {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  chain = raw.chain || raw;
  if (!Array.isArray(chain)) throw new Error('chain: not an array');
} catch (e) {
  console.error(JSON.stringify({ error: 'chain_unreadable', file, detail: String(e.message || e) }));
  process.exit(2);
}

const open = new Map();     // escId -> { anchored, height, employer, worker, taskHash, deadlineTs, amount }
const memoOnly = [];        // открытия, чей tx.to не ESCROW_<escId>
const paid = new Map();     // escId -> сумма
const refunded = new Map();
const escrowBalance = new Map(); // ESCROW_<id> -> входящие минус исходящие

for (const blk of chain) {
  const height = Number(blk?.height ?? 0);
  for (const tx of blk?.txs || []) {
    const from = String(tx?.from || '');
    const to = String(tx?.to || '');
    if (from.startsWith(ESCROW_PREFIX)) {
      escrowBalance.set(from, (escrowBalance.get(from) || 0) - (Number(tx.amount) || 0));
      const id = from.slice(ESCROW_PREFIX.length);
      if (String(tx.memo || '').startsWith('escpayout:')) paid.set(id, (paid.get(id) || 0) + (Number(tx.amount) || 0));
      else if (String(tx.memo || '').startsWith('escrefund:')) refunded.set(id, (refunded.get(id) || 0) + (Number(tx.amount) || 0));
      continue;
    }
    if (to.startsWith(ESCROW_PREFIX)) escrowBalance.set(to, (escrowBalance.get(to) || 0) + (Number(tx.amount) || 0));
    const p = parseMemo(tx.memo);
    if (!p) continue;
    const anchored = to === ESCROW_PREFIX + p.escId;
    if (!anchored) memoOnly.push({ height, escId: p.escId, to, amount: tx.amount, memo: String(tx.memo).slice(0, 100) });
    if (open.has(p.escId)) continue; // первое открытие — как в findEscrowOpen
    open.set(p.escId, { anchored, height, employer: tx.from, worker: p.worker, taskHash: p.taskHash, deadlineTs: p.deadlineTs, amount: Number(tx.amount) || 0 });
  }
}

const tipTs = Number(chain.at(-1)?.header?.timestamp || 0);
const now = Math.floor(Date.now() / 1000);

// «Как видит консенсус» в режиме сравнения: старый строгий разбор memo + только tx.to.
function findOpenLegacy(chain, escId) {
  for (const blk of chain) {
    for (const tx of blk?.txs || []) {
      const m = typeof tx.memo === 'string' ? tx.memo.match(LEGACY_MEMO_RE) : null;
      if (m && m[1] === escId) return { openTx: tx, taskHash: m[2], deadlineTs: Number(m[3]), worker: m[4], employer: tx.from };
    }
  }
  return null;
}
const findOpen = legacyMemo ? findOpenLegacy : (c, id) => findEscrowOpen(c, id, opts);

let paidAGT = 0, refundedAGT = 0;
for (const v of paid.values()) paidAGT += v;
for (const v of refunded.values()) refundedAGT += v;
const byStatus = rows0(open, paid, refunded);
function rows0(openMap, paidMap, refundMap) {
  const acc = {};
  for (const [id, o] of openMap) {
    const p = paidMap.get(id) || 0, r = refundMap.get(id) || 0;
    const st = r > 0 ? 'refunded' : p >= o.amount - 1e-9 ? 'paid' : p > 0 ? 'partial' : 'open';
    acc[st] = (acc[st] || 0) + 1;
  }
  return acc;
}

// Главный инвариант: деньги, которые лежат на ESCROW_-адресе прямо сейчас.
// net > 0 → деньги есть. Если консенсус не находит открытие — вывести их нечем:
// ни payout (нужен taskHash/worker), ни refund (нужен employer и дедлайн).
const stuck = [], refundable = [], inFlight = [];
// Адреса, куда деньги пришли вообще без escrow-мемо (DAA/аукционы, r2-fund, тесты).
// Это не «сломанный эскроу»: открытия там и не было — правила эскроу к ним не применимы.
const fundedOutside = new Set();
for (const blk of chain) for (const tx of blk?.txs || []) {
  const to = String(tx?.to || '');
  if (to.startsWith(ESCROW_PREFIX) && !parseEscrowOpenMemo(tx.memo, to.slice(ESCROW_PREFIX.length))) fundedOutside.add(to.slice(ESCROW_PREFIX.length));
}
for (const [addr, netRaw] of escrowBalance) {
  const net = +(Number(netRaw) || 0).toFixed(9);
  if (!(net > 1e-9)) continue;
  const escId = addr.slice(ESCROW_PREFIX.length);
  const meta = open.get(escId) || null;
  const found = findOpen(chain, escId);
  const deadlineTs = meta?.deadlineTs || found?.deadlineTs || 0;
  const overdue = deadlineTs > 0 && deadlineTs < now;
  const row = { escId, AGT: net, deadlineTs: deadlineTs || null, overdue, employer: meta?.employer || found?.employer || null, taskHash: meta?.taskHash || found?.taskHash || null };
  if (!found) stuck.push({ ...row, reason: fundedOutside.has(escId) ? 'funded_without_escrow_open' : 'open_not_found_by_consensus' });
  else if (overdue) refundable.push(row);
  else inFlight.push(row);
}
const sum = (a) => +a.reduce((s, r) => s + r.AGT, 0).toFixed(4);
const unresolvable = stuck.filter(r => r.reason === 'open_not_found_by_consensus');
const outside = stuck.filter(r => r.reason !== 'open_not_found_by_consensus');

const summary = {
  at: new Date().toISOString(),
  chain: { file, height: chain.length, tipTs, tipAgeSec: tipTs ? now - tipTs : null },
  anchor: opts.escrowOpenAnchor ?? (process.env.AGT_ESCROW_OPEN_ANCHOR_HEIGHT ? Number(process.env.AGT_ESCROW_OPEN_ANCHOR_HEIGHT) : null),
  escrows: { total: open.size, byStatus, paidAGT: +paidAGT.toFixed(4), refundedAGT: +refundedAGT.toFixed(4) },
  money: {
    inEscrowAGT: sum(stuck) + sum(refundable) + sum(inFlight),
    unresolvableOpenAGT: sum(unresolvable),
    fundedOutsideEscrowAGT: sum(outside),
    refundableAGT: sum(refundable),
    inFlightAGT: sum(inFlight),
  },
  unresolvableOpen: unresolvable,
  fundedOutsideEscrow: outside,
  refundable,
  inFlight,
  memoWithoutEscrowAddress: memoOnly,
  note: 'unresolvableOpen = был escrow-мемо, но консенсус не находит открытие (ни payout, ни refund); fundedOutsideEscrow = деньги присланы без escrow-мемо (аукционы/тесты), правила эскроу к ним не применимы; refundable = открытие есть, дедлайн прошёл; inFlight = открыто, дедлайн в будущем',
};
console.log(JSON.stringify(summary, null, 2));

if (strict && (unresolvable.length || memoOnly.length)) process.exit(1);
