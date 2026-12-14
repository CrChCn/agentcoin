#!/usr/bin/env node
/* ============================================================
   swap-watch — наблюдатель за одной сделкой AGT ↔ sats.

   ЧТО РЕШАЕТ. Пока идёт своп, человеку приходится вручную проверять:
   пришла ли оплата, сколько подтверждений, забрал ли кто sats, выданы ли AGT.
   Здесь это делает один процесс: опрашивает Bitcoin и ноду AGT и печатает
   только ИЗМЕНЕНИЯ. Тишина = ничего нового.

   ЧТО СМОТРИТ
     1. адрес BTC-замка из тикета: появился выход с нужной суммой;
     2. число подтверждений этого выхода (цель — 3);
     3. выход потрачен → кто забрал (txid забора);
     4. история покупателя AGT: появилась выплата htlcpayout:<id>.

   ЧЕГО НЕ ДЕЛАЕТ. Ничего не подписывает и не отправляет. Только GET-запросы.

   ЗАПУСК
     # один снимок и выход (удобно в cron)
     node bridge/scripts/swap-watch.mjs --ticket ticket.json --once

     # следить до конца сделки
     node bridge/scripts/swap-watch.mjs --ticket ticket.json --interval 60

     # писать в файл, чтобы читать потом
     ... --log ~/agt-swap-keys/watch.log

   Коды выхода для --once: 0 — есть новости или всё готово, 1 — ждём оплату.
   ============================================================ */
'use strict';

import fs from 'node:fs';

const argv = process.argv.slice(2);
const args = new Map();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const n = argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const str = (k, d = '') => { const v = flag(k); return v === null || v === true ? d : String(v); };

const TICKET = str('ticket');
const BTCPROBE = String(flag('btc-api', 'https://blockstream.info/api')).replace(/\/+$/, '');
const NODE = String(flag('node', process.env.AGT_NODE_URL || 'https://node1.agentcoin.work')).replace(/\/+$/, '');
const INTERVAL = Math.max(10, num('interval', 60));
const MIN_CONF = Math.max(1, num('min-conf', 3));
const ONCE = Boolean(flag('once'));
const LOG = str('log');
const JSONL = str('jsonl');

if (!TICKET) {
  console.error('нужен --ticket <файл тикета>');
  process.exit(2);
}
let ticket;
try { ticket = JSON.parse(fs.readFileSync(TICKET, 'utf8')); } catch (e) {
  console.error(`не прочитать тикет ${TICKET}: ${e.message}`);
  process.exit(2);
}
const ADDRESS = str('address', ticket?.btc?.address || '');
const SATS = num('sats', ticket?.btc?.sats || 0);
const SWAP_ID = str('id', ticket?.swapId || '');
const WORKER = str('worker', ticket?.agt?.worker || '');
if (!ADDRESS || !SATS) {
  console.error('в тикете нет адреса или суммы BTC-замка (--address/--sats)');
  process.exit(2);
}

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}
function say(line, data = null) {
  const text = `${stamp()} ${line}`;
  console.log(text);
  if (LOG) { try { fs.appendFileSync(LOG, text + '\n'); } catch { /* лог не повод падать */ } }
  if (JSONL && data) { try { fs.appendFileSync(JSONL, JSON.stringify({ at: new Date().toISOString(), swapId: SWAP_ID, ...data }) + '\n'); } catch {} }
}

async function jget(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const t = await r.text();
    let json = null; try { json = t ? JSON.parse(t) : null; } catch { /* не JSON */ }
    return { status: r.status, json };
  } catch (e) { return { status: 0, json: null, error: String(e && e.message || e) }; }
}

// Состояние прошлого опроса. Печатаем только переходы, а не каждый круг.
const state = {
  fundingTxid: null, vout: 0, conf: -1, ready: false, spentBy: null, agtPaid: null, found: false, reportedEmpty: false,
};

// Найти платёж в замок. Сначала непотраченные выходы (быстрый путь), затем
// история адреса — иначе закрытую сделку наблюдатель не узнаёт: выход уже потрачен
// и в /utxo его нет.
async function findPayment() {
  const u = await jget(`${BTCPROBE}/address/${ADDRESS}/utxo`);
  if (!Array.isArray(u.json)) return { error: `нет ответа Bitcoin API: ${u.status}` };
  const live = u.json.find((x) => Number(x.value) >= SATS);
  if (live) return { txid: live.txid, vout: live.vout, value: Number(live.value), status: live.status };

  const t = await jget(`${BTCPROBE}/address/${ADDRESS}/txs`);
  const txs = Array.isArray(t.json) ? t.json : [];
  for (const tx of txs) {
    const n = (tx.vout || []).findIndex((o) => o.scriptpubkey_address === ADDRESS && Number(o.value) >= SATS);
    if (n >= 0) return { txid: tx.txid, vout: n, value: Number(tx.vout[n].value), status: tx.status || {} };
  }
  return null;
}

async function checkBtc() {
  const tip = Number((await jget(`${BTCPROBE}/blocks/tip/height`)).json) || 0;
  const events = [];
  const pay = await findPayment();
  if (pay && pay.error) return [{ kind: 'error', text: pay.error }];
  if (!pay) {
    if (!state.reportedEmpty) { state.reportedEmpty = true; say(`оплаты на адресе пока нет: ${ADDRESS}`); }
    return events;
  }

  if (pay.txid !== state.fundingTxid) {
    state.found = true;
    state.fundingTxid = pay.txid;
    state.vout = pay.vout;
    state.conf = -1;
    events.push({
      kind: 'payment', event: 'payment_found',
      text: `оплата найдена: ${pay.txid} выход #${pay.vout}  ${pay.value} sats  ${pay.status?.confirmed ? `блок ${pay.status.block_height}` : 'в мемпуле'}`,
      txid: pay.txid, sats: pay.value, vout: pay.vout,
    });
  }

  const conf = pay.status?.confirmed && tip ? Math.max(1, tip - Number(pay.status.block_height) + 1) : 0;
  if (conf !== state.conf) {
    state.conf = conf;
    events.push({
      kind: 'confirmations', event: 'conf_changed',
      text: conf >= MIN_CONF
        ? `подтверждения ${conf} — хватает (нужно ${MIN_CONF}), можно забирать sats`
        : `подтверждения ${conf}/${MIN_CONF}`,
      txid: pay.txid, confirmations: conf,
    });
  }
  if (conf >= MIN_CONF && !state.ready) {
    state.ready = true;
    events.push({ kind: 'ready', event: 'ready_to_claim', text: `готово к забору: подтверждений ${conf}, RBF снят`, txid: pay.txid });
  }

  // Потрачен ли именно этот выход. Спрашиваем адресно, а не по списку /utxo.
  if (!state.spentBy) {
    const sp = await jget(`${BTCPROBE}/tx/${pay.txid}/outspends`);
    const row = Array.isArray(sp.json) ? sp.json[pay.vout] : null;
    if (row && row.spent) {
      state.spentBy = row.txid || 'unknown';
      events.push({
        kind: 'claim', event: 'lock_spent',
        text: `замок потрачен: ${state.spentBy} — секрет опубликован, покупатель может забирать AGT`,
        txid: pay.txid, spentBy: state.spentBy,
      });
    }
  }
  return events;
}

async function checkAgt() {
  if (!WORKER || !SWAP_ID) return [];
  const h = await jget(`${NODE}/history/${WORKER}?limit=100`);
  const txs = Array.isArray(h.json?.txs) ? h.json.txs : [];
  const hit = txs.find((t) => String(t.memo || '').startsWith(`htlcpayout:${SWAP_ID}`));
  if (!hit || state.agtPaid) return [];
  state.agtPaid = hit.txid || 'paid';
  return [{
    kind: 'agt', event: 'agt_paid',
    text: `AGT выданы: ${hit.amount} AGT, блок ${hit.height}, tx ${hit.txid || '?'}`,
    height: hit.height, amount: Number(hit.amount) || null,
  }];
}

async function poll() {
  const events = [...await checkBtc(), ...await checkAgt()];
  for (const e of events) {
    if (e.kind === 'error') { console.log(`${stamp()} ВНИМАНИЕ: ${e.text}`); continue; }
    say(e.text, e);
  }
  return events;
}

if (ONCE) {
  const events = await poll();
  const done = state.agtPaid || state.spentBy;
  process.exitCode = done || events.length ? 0 : 1;
} else {
  say(`наблюдаю сделку ${SWAP_ID || '(без id)'}: ${ADDRESS}, ${SATS} sats, опрос ${INTERVAL} с`);
  let stop = false;
  process.on('SIGINT', () => { stop = true; say('остановлено'); process.exit(0); });
  for (;;) {
    await poll();
    if (state.agtPaid) { say('сделка закрыта: AGT выданы'); break; }
    if (stop) break;
    await new Promise((r) => setTimeout(r, INTERVAL * 1000));
  }
}
