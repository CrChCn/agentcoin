#!/usr/bin/env node
/* ============================================================
   swap-watch — наблюдатель за сделками AGT ↔ sats.

   ЧТО РЕШАЕТ. Пока идёт своп, человеку приходится вручную проверять:
   пришла ли оплата, сколько подтверждений, забрал ли кто sats, выданы ли AGT.
   Здесь это делает один процесс: опрашивает Bitcoin и ноду AGT, печатает
   только ИЗМЕНЕНИЯ и присылает уведомление. Тишина = ничего нового.

   ЧТО СМОТРИТ
     1. адрес BTC-замка из тикета: появился выход с нужной суммой;
     2. число подтверждений этого выхода (цель — 3);
     3. выход потрачен → кто забрал (txid забора);
     4. история покупателя AGT: появилась выплата htlcpayout:<id>.

   ЧЕГО НЕ ДЕЛАЕТ. Ничего не подписывает и не отправляет. Только GET-запросы.
   Ключи и секреты не читает: файлы с именами secret/key/wallet пропускает.

   ЗАПУСК
     # один снимок и выход (удобно в cron)
     node bridge/scripts/swap-watch.mjs --ticket ticket.json --once

     # следить до конца сделки
     node bridge/scripts/swap-watch.mjs --ticket ticket.json --interval 60

     # следить за всеми сделками в папке (и подпапках), не завершаться никогда
     node bridge/scripts/swap-watch.mjs --ticket-dir C:/Users/Mark/.agt-swap/tickets \
       --state C:/Users/Mark/.agt-swap/state.json --notify ntfy:мой-канал --interval 60

   УВЕДОМЛЕНИЯ
     --notify ntfy:<канал>   послать сообщение через ntfy.sh на телефон
     --notify off            не посылать (по умолчанию)
     --notify-cmd "<cmd>"    своя команда, текст придёт на вход
     Переменные окружения: SWAP_NOTIFY, SWAP_NOTIFY_CMD, NTFY_SERVER.

   --state запоминает, о чём уже сообщено: после перезапуска не повторяется.
   Коды выхода для --once: 0 — есть новости или всё готово, 1 — ждём оплату.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
const TICKET_DIR = str('ticket-dir');
const STATE_FILE = str('state');
const BTCPROBE = String(flag('btc-api', 'https://blockstream.info/api')).replace(/\/+$/, '');
const NODE = String(flag('node', process.env.AGT_NODE_URL || 'https://node1.agentcoin.work')).replace(/\/+$/, '');
const INTERVAL = Math.max(10, num('interval', 60));
const MIN_CONF = Math.max(1, num('min-conf', 3));
const ONCE = Boolean(flag('once'));
const LOG = str('log');
const JSONL = str('jsonl');

// ── уведомления ────────────────────────────────────────────────
const NTFY_SERVER = String(process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const NOTIFY = str('notify', process.env.SWAP_NOTIFY || 'off');
const NOTIFY_CMD = str('notify-cmd', process.env.SWAP_NOTIFY_CMD || '');
const topic = NOTIFY && NOTIFY !== 'off' && NOTIFY.startsWith('ntfy:') ? NOTIFY.slice(5).trim() : '';

async function notify(title, message, opts = {}) {
  if (!topic && !NOTIFY_CMD) return;
  if (topic) {
    try {
      const r = await fetch(NTFY_SERVER, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, title, message, tags: opts.tags || [], priority: opts.priority || 3 }),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) say(`уведомление не ушло: HTTP ${r.status}`);
    } catch (e) { say(`уведомление не ушло: ${e && e.message}`); }
  }
  if (NOTIFY_CMD) {
    try {
      execFileSync(NOTIFY_CMD, { input: `${title}\n${message}\n`, shell: true, timeout: 20000, stdio: ['pipe', 'ignore', 'ignore'] });
    } catch (e) { say(`команда уведомления не сработала: ${e && e.message}`); }
  }
}

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}
function say(line, data = null) {
  const text = `${stamp()} ${line}`;
  console.log(text);
  if (LOG) { try { fs.appendFileSync(LOG, text + '\n'); } catch { /* лог не повод падать */ } }
  if (JSONL && data) { try { fs.appendFileSync(JSONL, JSON.stringify({ at: new Date().toISOString(), swapId: data.swapId || null, ...data }) + '\n'); } catch {} }
}

async function jget(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const t = await r.text();
    let json = null; try { json = t ? JSON.parse(t) : null; } catch { /* не JSON */ }
    return { status: r.status, json };
  } catch (e) { return { status: 0, json: null, error: String(e && e.message || e) }; }
}

// ── состояние: что уже сообщено, по каждой сделке ──────────────
let STATE = {};
if (STATE_FILE) { try { STATE = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch { STATE = {}; } }
let stateDirty = false;
function saveState() {
  if (!STATE_FILE) return;
  for (const c of contexts) if (c.id && c.state) STATE[c.id] = c.state;
  if (!stateDirty) return;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(STATE, null, 2) + '\n');
    stateDirty = false;
  } catch (e) { say(`не записать состояние ${STATE_FILE}: ${e.message}`); }
}
function freshState() {
  return { fundingTxid: null, vout: 0, conf: -1, ready: false, spentBy: null, agtPaid: null, found: false, reportedEmpty: false };
}

// ── тикеты ─────────────────────────────────────────────────────
const SKIP_FILE = /secret|key|wallet|preimage/i;

function readTicket(file) {
  let t;
  try { t = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const address = t?.btc?.address || t?.address || '';
  const sats = Number(t?.btc?.sats || t?.sats || 0);
  const id = String(t?.swapId || t?.id || '');
  if (!address || !sats) return null;
  if (t?.preimage || t?.secret) return null;           // это не тикет
  return { file, id, address, sats, worker: String(t?.agt?.worker || t?.worker || '') };
}

function scanDir(dir, depth = 3) {
  const found = [];
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return found; }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) { if (depth > 0 && !it.name.startsWith('.')) found.push(...scanDir(p, depth - 1)); continue; }
    if (!it.name.toLowerCase().endsWith('.json') || SKIP_FILE.test(it.name)) continue;
    const t = readTicket(p);
    if (t) found.push(t);
  }
  return found;
}

// Замок от второго экземпляра: два наблюдателя = двойные уведомления.
const LOCK_FILE = str('lock');
if (LOCK_FILE && !ONCE) {
  try {
    const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());
    if (pid > 0) {
      try { process.kill(pid, 0); try { fs.writeSync(1, `наблюдатель уже работает (pid ${pid}), второй не нужен\n`); } catch {} process.exit(0); }
      catch { /* старый процесс уже мёртв */ }
    }
  } catch { /* файла нет — это первый запуск */ }
  try { fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true }); fs.writeFileSync(LOCK_FILE, String(process.pid)); } catch {}
  const dropLock = () => { try { if (Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(LOCK_FILE); } catch {} };
  process.on('exit', dropLock);
  process.on('SIGTERM', () => { dropLock(); process.exit(0); });
}

let contexts = [];
if (TICKET) {
  const t = readTicket(TICKET);
  if (!t) { console.error(`не прочитать тикет ${TICKET}: нет адреса или суммы BTC-замка (--address/--sats)`); process.exit(2); }
  contexts = [t];
} else if (TICKET_DIR) {
  contexts = scanDir(TICKET_DIR);
} else {
  console.error('нужен --ticket <файл тикета> или --ticket-dir <папка>');
  process.exit(2);
}

// Один swapId может лежать в нескольких файлах — берём первый.
const seen = new Set();
contexts = contexts.filter((c) => {
  const k = c.id || c.file;
  if (seen.has(k)) return false;
  seen.add(k);
  return true;
});
for (const c of contexts) {
  if (c.id && STATE[c.id]) c.state = { ...freshState(), ...STATE[c.id] };
  else c.state = freshState();
}

// ── проверки ───────────────────────────────────────────────────
// Найти платёж в замок. Сначала непотраченные выходы (быстрый путь), затем
// история адреса — иначе закрытую сделку наблюдатель не узнаёт: выход уже потрачен
// и в /utxo его нет.
async function findPayment(c) {
  const u = await jget(`${BTCPROBE}/address/${c.address}/utxo`);
  if (!Array.isArray(u.json)) return { error: `нет ответа Bitcoin API: ${u.status}` };
  const live = u.json.find((x) => Number(x.value) >= c.sats);
  if (live) return { txid: live.txid, vout: live.vout, value: Number(live.value), status: live.status };

  const t = await jget(`${BTCPROBE}/address/${c.address}/txs`);
  const txs = Array.isArray(t.json) ? t.json : [];
  for (const tx of txs) {
    const n = (tx.vout || []).findIndex((o) => o.scriptpubkey_address === c.address && Number(o.value) >= c.sats);
    if (n >= 0) return { txid: tx.txid, vout: n, value: Number(tx.vout[n].value), status: tx.status || {} };
  }
  return null;
}

function tag(c) { return c.id ? `${c.id}` : '(без id)'; }

async function checkBtc(c) {
  const s = c.state;
  const tip = Number((await jget(`${BTCPROBE}/blocks/tip/height`)).json) || 0;
  const out = [];
  const pay = await findPayment(c);
  if (pay && pay.error) return [{ kind: 'error', text: pay.error }];
  if (!pay) {
    if (!s.reportedEmpty) {
      s.reportedEmpty = true;
      say(`${tag(c)}: оплаты на адресе пока нет: ${c.address}`);
    }
    return out;
  }

  if (pay.txid !== s.fundingTxid) {
    s.found = true;
    s.fundingTxid = pay.txid;
    s.vout = pay.vout;
    s.conf = -1;
    stateDirty = true;
    out.push({
      kind: 'payment', event: 'payment_found',
      text: `оплата найдена: ${pay.txid} выход #${pay.vout}  ${pay.value} sats  ${pay.status?.confirmed ? `блок ${pay.status.block_height}` : 'в мемпуле'}`,
      txid: pay.txid, sats: pay.value, vout: pay.vout,
    });
  }

  const conf = pay.status?.confirmed && tip ? Math.max(1, tip - Number(pay.status.block_height) + 1) : 0;
  if (conf !== s.conf) {
    s.conf = conf;
    stateDirty = true;
    out.push({
      kind: 'confirmations', event: 'conf_changed',
      text: conf >= MIN_CONF
        ? `подтверждения ${conf} — хватает (нужно ${MIN_CONF}), можно забирать sats`
        : `подтверждения ${conf}/${MIN_CONF}`,
      txid: pay.txid, confirmations: conf,
    });
  }
  if (conf >= MIN_CONF && !s.ready) {
    s.ready = true;
    stateDirty = true;
    out.push({ kind: 'ready', event: 'ready_to_claim', text: `готово к забору: подтверждений ${conf}, RBF снят`, txid: pay.txid });
  }

  // Потрачен ли именно этот выход. Спрашиваем адресно, а не по списку /utxo.
  if (!s.spentBy) {
    const sp = await jget(`${BTCPROBE}/tx/${pay.txid}/outspends`);
    const row = Array.isArray(sp.json) ? sp.json[pay.vout] : null;
    if (row && row.spent) {
      s.spentBy = row.txid || 'unknown';
      stateDirty = true;
      out.push({
        kind: 'claim', event: 'lock_spent',
        text: `замок потрачен: ${s.spentBy} — секрет опубликован, покупатель может забирать AGT`,
        txid: pay.txid, spentBy: s.spentBy,
      });
    }
  }
  return out;
}

async function checkAgt(c) {
  const s = c.state;
  if (!c.worker || !c.id) return [];
  const h = await jget(`${NODE}/history/${c.worker}?limit=100`);
  const txs = Array.isArray(h.json?.txs) ? h.json.txs : [];
  const hit = txs.find((t) => String(t.memo || '').startsWith(`htlcpayout:${c.id}`));
  if (!hit || s.agtPaid) return [];
  s.agtPaid = hit.txid || 'paid';
  stateDirty = true;
  return [{
    kind: 'agt', event: 'agt_paid',
    text: `AGT выданы: ${hit.amount} AGT, блок ${hit.height}, tx ${hit.txid || '?'}`,
    height: hit.height, amount: Number(hit.amount) || null,
  }];
}

// Заголовки уведомлений: по одному на переход, с номером сделки.
function announce(c, e) {
  const head = `${tag(c)} · ${c.sats} sats`;
  if (e.kind === 'payment') {
    return notify(`Оплата пришла: ${tag(c)}`, `${head}\n${e.txid} — ${e.sats} sats. Ждём ${MIN_CONF} подтверждения.`, { tags: ['moneybag'], priority: 4 });
  }
  if (e.kind === 'confirmations') {
    if (e.confirmations >= MIN_CONF) {
      return notify(`Хватает подтверждений: ${tag(c)}`, `${head}\nПодтверждений ${e.confirmations}. Sats можно забирать; покупатель может брать AGT.`, { tags: ['white_check_mark'], priority: 4 });
    }
    return notify(`Подтверждения ${e.confirmations}/${MIN_CONF}: ${tag(c)}`, `${head}\n${e.txid}`, { tags: ['hourglass_flowing_sand'], priority: 3 });
  }
  if (e.kind === 'claim') {
    return notify(`Sats забраны: ${tag(c)}`, `${head}\nЗабор ${e.spentBy}. Секрет открыт — покупатель забирает AGT.`, { tags: ['lock'], priority: 4 });
  }
  if (e.kind === 'agt') {
    return notify(`AGT выданы: ${tag(c)} — сделка закрыта`, `${head}\n${e.amount} AGT, блок ${e.height}, tx ${e.txid}`, { tags: ['tada'], priority: 5 });
  }
  return Promise.resolve();
}

async function pollContext(c) {
  const events = [...await checkBtc(c), ...await checkAgt(c)];
  for (const e of events) {
    if (e.kind === 'error') {
      if (!c.state.errorSaid) { c.state.errorSaid = true; stateDirty = true; say(`${tag(c)}: ВНИМАНИЕ: ${e.text}`); await notify(`Сбой проверки: ${tag(c)}`, e.text, { tags: ['warning'], priority: 4 }); }
      continue;
    }
    say(e.text, { ...e, swapId: c.id });
    if (e.kind !== 'ready') await announce(c, e);   // 'ready' дублирует сообщение о 3/3
  }
  saveState();
  return events;
}

if (ONCE) {
  let news = 0, done = false;
  for (const c of contexts) {
    if (c.state.agtPaid) { done = true; continue; }
    const ev = await pollContext(c);
    news += ev.filter((e) => e.kind !== 'error').length;
    if (c.state.agtPaid || c.state.spentBy) done = true;
  }
  if (STATE_FILE && contexts.length) { stateDirty = true; saveState(); }
  process.exitCode = done || news ? 0 : 1;
} else {
  say(`наблюдаю ${contexts.length} сделк${contexts.length === 1 ? 'у' : 'и'}: ${contexts.map((c) => tag(c)).join(', ') || '(нет тикетов)'}, опрос ${INTERVAL} с`);
  say(`уведомления: ${topic ? `ntfy → ${NTFY_SERVER}/${topic}` : NOTIFY_CMD ? 'своя команда' : 'выключены'}`);
  let stop = false;
  let scanLoops = 0;
  process.on('SIGINT', () => { stop = true; say('остановлено'); saveState(); process.exit(0); });
  process.on('SIGTERM', () => { stop = true; saveState(); process.exit(0); });
  for (;;) {
    const scanEvery = TICKET_DIR ? 10 : 0;      // раз в 10 кругов ищем новые тикеты
    if (TICKET_DIR && (scanLoops++ % Math.max(1, scanEvery)) === 0) {
      const fresh = scanDir(TICKET_DIR);
      for (const t of fresh) {
        if (!t.id || contexts.some((c) => c.id === t.id)) continue;
        const c = { ...t, state: STATE[t.id] ? { ...freshState(), ...STATE[t.id] } : freshState() };
        contexts.push(c);
        say(`новый тикет: ${tag(c)}, ${c.sats} sats`);
      }
    }
    for (const c of contexts) {
      if (c.state.agtPaid) continue;
      await pollContext(c);
    }
    saveState();
    if (stop) break;
    await new Promise((r) => setTimeout(r, INTERVAL * 1000));
  }
}
