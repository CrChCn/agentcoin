#!/usr/bin/env node
/* ============================================================
   htlc-open — открыть замок HTLC_<id>: положить AGT с memo открытия.

   Зачем отдельный скрипт: agt-lock.mjs пускает только адреса AGT+40hex и
   memo моста wagt:. Замок HTLC живёт на адресе HTLC_<id> и требует memo
   htlc:<id>:<hash>:<deadlineTs>:<worker>. Это другой контракт, поэтому
   проверки здесь свои, а не ослабленные в общем переводе.

   ЧТО ПРОВЕРЯЕТСЯ ДО ОТПРАВКИ (fail-closed, ничего не тратится при отказе)
     1. формат: id 10..32 hex, hash 64 hex, worker — канонический AGT-адрес,
        from ≠ worker, amount > 0;
     2. memo: собирается и заново разбирается parseHtlcOpenMemo из core.mjs —
        id, hash, дедлайн и worker должны совпасть с аргументами;
     3. секрет: если дан --secret-file или --preimage, sha256(preimage) = hash;
     4. дедлайн: в будущем минимум на час, не дальше 30 суток; меньше суток
        до конца — предупреждение (покупателю может не хватить времени);
     5. правило: на ноде activations.htlc задан и уже наступил, иначе нода
        отвергнет tx после траты nonce;
     6. деньги: баланс --from хватает, замок HTLC_<id> ещё пуст;
     7. сумма > 100 AGT — только из белого списка (/whitelist/check);
     8. verifyHtlcOpenTx из core.mjs — та же функция, что у консенсуса.

   КЛЮЧИ: читаются из файла кошельков (--wallets, по умолчанию AGT_WALLETS
   или /opt/agentcoin-node/data/wallets.json) и никогда не печатаются.

   ЗАПУСК
     # просмотр без отправки (по умолчанию)
     node bridge/scripts/htlc-open.mjs --from AGT… --id a1b2c3d4e5 \
       --hash <64hex> --worker AGT… --amount 100 --hours 48 --wallets keys.json

     # отправка
     ... --execute

   Переменные: AGT_NODE_URL, AGT_WALLETS, AGT_CORE, AGT_WAIT_S.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const NODE_URL = (process.env.AGT_NODE_URL || 'http://127.0.0.1:9335').replace(/\/+$/, '');
const WALLETS = process.env.AGT_WALLETS || '/opt/agentcoin-node/data/wallets.json';
const CORE = process.env.AGT_CORE || '/opt/agentcoin-node/current/core.mjs';
const WAIT_S = Number(process.env.AGT_WAIT_S || 180);
const EXECUTE = process.argv.includes('--execute');
const HOUR = 3600;

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1 || i + 1 >= process.argv.length) return fallback;
  return process.argv[i + 1];
}
function die(msg, extra = {}) {
  console.log(JSON.stringify({ ok: false, error: msg, ...extra }, null, 1));
  process.exitCode = 2;
  throw new Error(msg);
}
const nowSec = () => Math.floor(Date.now() / 1000);

async function api(method, route, body = null) {
  try {
    const res = await fetch(NODE_URL + route, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text.slice(0, 200) }; }
    return { status: res.status, body: parsed };
  } catch (e) {
    return { status: 0, body: {}, detail: String(e && e.message || e) };
  }
}

// Аргументы
const FROM = arg('from');
const ID = arg('id');
const WORKER = arg('worker');
const AMOUNT = Number(arg('amount'));
const HASH_ARG = arg('hash');
const PREIMAGE_ARG = arg('preimage');
const SECRET_FILE = arg('secret-file');
const HOURS = Number(arg('hours', 48));
const DEADLINE_ARG = arg('deadline-ts');
const WALLET_FILE = arg('wallets', WALLETS);

if (!FROM || !ID || !WORKER || !AMOUNT) {
  die('нужны --from, --id, --worker и --amount. Пример: --from AGT… --id a1b2c3d4e5 --worker AGT… --amount 100 --hours 48');
}

if (FROM === WORKER) die('from и worker совпадают: продавец не может быть покупателем');

if (!fs.existsSync(CORE)) die(`нет core.mjs по пути ${CORE} — задай AGT_CORE`);
const core = await import(pathToFileURL(CORE).href);
const {
  HTLC_PREFIX, LARGE_TX_LIMIT, txDigest, signTransaction, isCanonicalAddress,
  parseHtlcOpenMemo, verifyHtlcOpenTx, htlcHashOf, htlcIdOk,
} = core;
if (typeof verifyHtlcOpenTx !== 'function' || typeof parseHtlcOpenMemo !== 'function') {
  die(`в ${CORE} нет правил HTLC — нужен код с коммитом 1166942 или новее`);
}

// 1. Формат
if (!htlcIdOk(ID)) die('--id: нужно 10..32 символа в нижнем hex');
if (!isCanonicalAddress(FROM)) die('--from: не канонический AGT-адрес');
if (!isCanonicalAddress(WORKER)) die('--worker: не канонический AGT-адрес');
if (!(AMOUNT > 0)) die('--amount: нужно положительное число AGT');

// 2. Секрет и хеш
let hash = String(HASH_ARG || '').toLowerCase();
let preimage = PREIMAGE_ARG ? String(PREIMAGE_ARG).toLowerCase() : null;
if (SECRET_FILE) {
  if (!fs.existsSync(SECRET_FILE)) die(`нет файла секрета ${SECRET_FILE}`);
  const s = JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8'));
  preimage = String(s.preimage || preimage || '').toLowerCase();
  hash = hash || String(s.hash || '').toLowerCase();
  if (s.id && s.id !== ID) die('id в файле секрета не совпадает с --id', { fileId: s.id, id: ID });
}
if (preimage) {
  const h = htlcHashOf(preimage);
  if (!h) die('--preimage: нужно 32 байта hex');
  if (hash && h !== hash) die('preimage_does_not_match_hash', { hash, fromPreimage: h });
  hash = h;
}
if (!/^[a-f0-9]{64}$/.test(hash)) die('--hash: нужно 32 байта hex (или дай --secret-file)');

// 3. Дедлайн
let deadlineTs = DEADLINE_ARG ? Number(DEADLINE_ARG) : nowSec() + Math.round(HOURS * HOUR);
if (!Number.isInteger(deadlineTs) || deadlineTs < 1) die('--deadline-ts: нужно целое число секунд Unix');
const now = nowSec();
if (deadlineTs <= now + HOUR) die('deadline_too_soon', { deadlineTs, now, min: now + HOUR, hint: 'дедлайн минимум на час вперёд' });
if (deadlineTs > now + 30 * 24 * HOUR) die('deadline_too_far', { deadlineTs, maxDays: 30 });

// 4. Memo: собираем и сразу разбираем той же функцией, что у консенсуса
const memo = `htlc:${ID}:${hash}:${deadlineTs}:${WORKER}`;
const parsed = parseHtlcOpenMemo(memo, ID);
if (!parsed) die('open_memo_invalid', { memo, hint: 'проверь id, hash, дедлайн и worker' });
if (parsed.hash !== hash || parsed.deadlineTs !== deadlineTs || parsed.worker !== WORKER) {
  die('open_memo_roundtrip_mismatch', { memo, parsed });
}

// 5. Нода и правило
const info = await api('GET', '/info');
if (info.status !== 200) die(`нода ${NODE_URL} не отвечает`, { status: info.status, detail: info.detail });
const act = info.body.activations || {};
const threshold = Number(act.htlc);
const blocks = Number(info.body.blocks);
const ruleActive = Number.isFinite(threshold) && Number.isFinite(blocks) && blocks >= threshold;
if (!ruleActive) {
  die('htlc_not_active_on_node', {
    node: NODE_URL, blocks, htlc: Number.isFinite(threshold) ? threshold : null,
    hint: Number.isFinite(threshold)
      ? `правило включится на высоте ${threshold}, сейчас ${blocks}`
      : 'на ноде старый код без поля activations — сначала выкладка (docs/HTLC-ROLLOUT.md)',
  });
}

// 6. Деньги: баланс продавца и пустой замок.
// Внимание: /cabinet принимает только AGT-адреса, HTLC_<id> там не смотрится —
// баланс берём из /balances, иначе проверка молча пропускает занятый id.
async function balancesMap() {
  const r = await api('GET', '/balances?fresh=1&limit=500');
  if (r.status !== 200) return null;
  const list = r.body.balances || r.body.items || r.body;
  const map = {};
  if (Array.isArray(list)) for (const row of list) map[row.address] = Number(row.balance ?? row.amount ?? 0);
  else if (list && typeof list === 'object') for (const [a, v] of Object.entries(list)) map[a] = Number(v && typeof v === 'object' ? (v.balance ?? 0) : v);
  return map;
}
const balances = await balancesMap();
if (!balances) die('node_balances_unavailable', { node: NODE_URL });
const fromBalance = balances[FROM] || 0;
if (fromBalance < AMOUNT) die('insufficient_agt', { from: FROM, have: fromBalance, need: AMOUNT });

const vaultBalance = balances[HTLC_PREFIX + ID] || 0;
if (vaultBalance > 0) {
  die('htlc_id_already_funded', { vault: HTLC_PREFIX + ID, balance: vaultBalance, hint: 'возьми другой id' });
}

// 7. Большая сумма — только из белого списка
const warnings = [];
if (AMOUNT > LARGE_TX_LIMIT) {
  const wl = await api('POST', '/whitelist/check', { address: FROM, amount: AMOUNT });
  if (wl.status !== 200 || wl.body?.largeTxAllowed === false) {
    die(`amount_above_${LARGE_TX_LIMIT}_needs_whitelist`, { amount: AMOUNT, check: wl.body });
  }
}
if (deadlineTs - now < 24 * HOUR) {
  warnings.push(`дедлайн через ${((deadlineTs - now) / HOUR).toFixed(1)} ч: у покупателя мало времени забрать AGT после публикации секрета`);
}

// 8. Ключ и сама tx
if (!fs.existsSync(WALLET_FILE)) die(`нет файла кошельков ${WALLET_FILE} — задай --wallets или AGT_WALLETS`);
const all = JSON.parse(fs.readFileSync(WALLET_FILE, 'utf8'));
const wallet = all[FROM];
if (!wallet || !wallet.privKey || !wallet.pub) die(`ключа от ${FROM} нет в ${WALLET_FILE} — подписать нечем`);

const tx = {
  from: FROM, fromPub: wallet.pub, to: HTLC_PREFIX + ID, amount: AMOUNT,
  nonce: Date.now() * 1000, ts: now, memo,
};
const verdict = verifyHtlcOpenTx(tx, []);
if (!verdict.ok) die('consensus_rejects_open', verdict);

tx.txid = txDigest(tx);
tx.signature = signTransaction(tx, wallet.privKey);

// Своя сверка до отправки: ключ в файле должен быть ключом этого адреса.
if (typeof core.verifyTransaction === 'function' && !core.verifyTransaction(tx)) {
  let derived = null;
  try { derived = core.addressFromPub(wallet.pub); } catch (e) { derived = 'error: ' + String(e.message || e); }
  die('local_signature_self_check_failed', {
    from: FROM, addressFromPub: derived,
    pubHead: String(wallet.pub).slice(0, 32).replace(/\n/g, ' '),
    hint: 'ключ в файле кошельков не от этого адреса',
  });
}

// 9. Read-only preflight самой ноды: подпись, формат, баланс, nonce
const pre = await api('POST', '/tx/preflight', tx);
const preVerdict = pre.body?.verdict ?? null;

const out = {
  ok: true, cmd: 'htlc-open', sent: false,
  node: NODE_URL, blockHeight: blocks, htlcActivation: threshold,
  htlcId: ID, vault: HTLC_PREFIX + ID, from: FROM, worker: WORKER,
  amountAgt: AMOUNT, fromBalance,
  memo, hash, deadlineTs, deadlineUtc: new Date(deadlineTs * 1000).toISOString(),
  txid: tx.txid, preflight: preVerdict, warnings,
  secretSource: preimage ? (SECRET_FILE || '--preimage') : 'hash only',
};

if (!EXECUTE) {
  out.hint = 'это просмотр: tx не отправлена. Добавь --execute.';
  out.preflightBody = pre.body;
} else {
  const sent = await api('POST', '/tx', tx);
  if (sent.status !== 200 && sent.status !== 201) {
    die('node_rejected_open', { status: sent.status, body: sent.body, txid: tx.txid });
  }
  out.sent = true;
  out.nodeReply = sent.body;

  let hit = null;
  for (let i = 0; i < Math.ceil(WAIT_S / 3) && !hit; i++) {
    const p = await api('GET', '/txproof/' + tx.txid);
    if (p.status === 200 && Number.isFinite(Number(p.body?.height))) hit = p.body;
    else await new Promise((r) => setTimeout(r, 3000));
  }
  if (hit) {
    out.height = Number(hit.height);
    const after = await balancesMap();
    out.vaultBalance = after ? (after[HTLC_PREFIX + ID] || 0) : null;
    out.verifiedOnChain = out.vaultBalance !== null && out.vaultBalance >= AMOUNT - 1e-9;
  } else {
    out.warning = `txid ${tx.txid} ещё не в блоке; не открывай второй замок — сначала проверь этот`;
    process.exitCode = 2;
  }
}

console.log(JSON.stringify(out, null, 1));
