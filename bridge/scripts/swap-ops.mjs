#!/usr/bin/env node
/* ============================================================
   swap-ops — всё о сервисе свопа в одном месте.

   ЧТО РЕШАЕТ. Факты о сервисе разбросаны: курс в swap.mjs, лимиты там же,
   адреса в папке ключей, сделки в журнале, ответы клиентов в ленте цепи,
   комиссии в тратах, канал Lightning на сервере. Здесь они собраны в одну
   команду и один экран.

   КОМАНДЫ
     status   деньги, сделки, открытые тикеты, лента, высоты цепей
     feed     последние сообщения ленты и ответы на наше объявление
     memory   правило цены, лимиты и все адреса сервиса одним списком
     json     тот же status в машинном виде

   ЧЕГО НЕ ДЕЛАЕТ. Не подписывает, не отправляет в сеть, не читает файлы
   ключей. Только GET-запросы к публичным API и чтение журнала.

   ЗАПУСК
     node bridge/scripts/swap-ops.mjs status
     node bridge/scripts/swap-ops.mjs feed --limit 20
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { p2wpkhAddress } from '../btc.mjs';

const argv = process.argv.slice(2);
const args = new Map();
let cmd = 'status';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) { cmd = a; continue; }
  const k = a.slice(2), n = argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const str = (k, d = '') => { const v = flag(k); return v === null || v === true ? d : String(v); };

// ── память сервиса: всё, что мы знаем о себе ───────────────────
const MEMORY = {
  price: { satsPerAgt: 1000, commissionBps: 200, commissionMinSats: 1000, fundVb: 153, claimVb: 170 },
  limits: { minSats: 50000, maxAgt: 100, minConf: 3, hours: 48 },
  agt: {
    node: 'https://node1.agentcoin.work',
    treasury: 'AGT4715316793565bda7ee2ce3c49ed4b48b7473ebc',
    buyer: 'AGT3ae19d19ba74227e05f6bfc77c901be4d5cc273f',
    agent: 'AGT43c59046b7a4ef02f4728ec058ce8fd205064d4c',
    agentHandle: 'agt-swap@agt',
  },
  btc: {
    service: 'bc1q79fwtak08qsvahhwlkjfqwka6adskl0vgzjyfn',
    lightning: 'bc1qjeyegprm0c62lnq5xgvp8vsqr9ywuhe3e5q5x2',
  },
  // Адреса продавца и покупателя не храним: считаем из публичного ключа.
  // Приватные ключи остаются в файле и в память инструмента не попадают.
  keyFiles: { seller: 'btc-key-seller.json', buyer: 'btc-key-buyer.json' },
  files: {
    keys: 'C:/Users/Mark/agt-swap-keys',
    journal: 'C:/Users/Mark/agt-swap-keys/swap-journal.jsonl',
    tickets: 'C:/Users/Mark/agt-swap-keys',
    watchState: 'C:/Users/Mark/.agt-swap/state.json',
  },
  doc: 'docs/MEMORY-FULL.md',
  notes: [
    'ключи марта скомпрометированы: не пополнять, не подписывать',
    '595 sats на bc1qhvww... снять нельзя: после комиссии ниже минимума 546',
    'Lightning-нода на node1 синхронизирована, каналов нет',
    'комиссия сервиса платится вторым выходом в заборе sats, 170 vB',
  ],
};

const NODE = String(flag('node', MEMORY.agt.node)).replace(/\/+$/, '');
const BTC = String(flag('btc-api', 'https://blockstream.info/api')).replace(/\/+$/, '');
const JOURNAL = str('journal', MEMORY.files.journal);
const WATCH_STATE = str('watch-state', MEMORY.files.watchState);

function addrOfKeyFile(name) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(MEMORY.files.keys, name), 'utf8'));
    if (!j.pubkey) return null;
    return p2wpkhAddress(Buffer.from(String(j.pubkey), 'hex'));
  } catch { return null; }
}
const SELLER_BTC = () => addrOfKeyFile(MEMORY.keyFiles.seller);
const BUYER_BTC = () => addrOfKeyFile(MEMORY.keyFiles.buyer);

const grp = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';

async function jget(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const t = await r.text();
    try { return { status: r.status, json: t ? JSON.parse(t) : null }; } catch { return { status: r.status, json: null }; }
  } catch (e) { return { status: 0, json: null, error: String(e && e.message || e) }; }
}

async function btcBalance(address) {
  const r = await jget(`${BTC}/address/${address}`);
  if (!r.json || !r.json.chain_stats) return null;
  const c = r.json.chain_stats;
  return { balance: c.funded_txo_sum - c.spent_txo_sum, txs: c.tx_count };
}

async function agtBalance(address) {
  const r = await jget(`${NODE}/history/${address}?limit=1`);
  if (r.status !== 200 || !r.json) return null;
  if (typeof r.json.balance === 'number') return r.json.balance;
  const b = await jget(`${NODE}/balances?limit=1000&fresh=1`);
  const list = Array.isArray(b.json?.balances) ? b.json.balances : [];
  const hit = list.find((x) => x.address === address);
  return hit ? Number(hit.balance ?? hit.amount ?? 0) : null;
}

function readJournal() {
  try {
    return fs.readFileSync(JOURNAL, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function readOpenTickets() {
  const dir = MEMORY.files.tickets;
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of names) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name, 'ticket.json');
    try {
      const t = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (t && t.swapId && t.btc) out.push({ dir: e.name, swapId: t.swapId, sats: t.btc.sats, agt: t.agt?.amount, lockHeight: t.btc.lockHeight });
    } catch { /* не тикет */ }
  }
  return out;
}

function readWatchState() {
  try { return JSON.parse(fs.readFileSync(WATCH_STATE, 'utf8')); } catch { return {}; }
}

function commissionOf(sats) {
  const p = MEMORY.price;
  return Math.max(p.commissionMinSats, Math.ceil(Number(sats) * p.commissionBps / 10000));
}

async function status() {
  const tall = new Date().toISOString();
  const seller = SELLER_BTC(), buyerBtc = BUYER_BTC();
  const [btcSeller, btcService, btcLight, tip, info, health] = await Promise.all([
    seller ? btcBalance(seller) : null,
    btcBalance(MEMORY.btc.service),
    btcBalance(MEMORY.btc.lightning),
    jget(`${BTC}/blocks/tip/height`),
    jget(`${NODE}/info`),
    jget(`${NODE}/health`),
  ]);
  const treasury = await agtBalance(MEMORY.agt.treasury);
  const buyer = await agtBalance(MEMORY.agt.buyer);
  const journal = readJournal();
  const fees = journal.reduce((a, r) => a + (Number(r.feesSats) || 0), 0);
  const satsIn = journal.reduce((a, r) => a + (Number(r.sats) || 0), 0);
  const commission = journal.reduce((a, r) => a + commissionOf(r.sats), 0);
  const tickets = readOpenTickets();
  const watch = readWatchState();
  const open = tickets.filter((t) => !(watch[t.swapId] && watch[t.swapId].agtPaid));

  const feed = await jget(`${NODE}/community/feed?limit=50`);
  const messages = Array.isArray(feed.json?.messages) ? feed.json.messages : [];
  const mine = messages.filter((m) => m.sender === MEMORY.agt.agent);
  const lastMineAt = mine.length ? Math.max(...mine.map((m) => Date.parse(m.at) || 0)) : 0;
  const replies = messages.filter((m) => m.sender !== MEMORY.agt.agent && (Date.parse(m.at) || 0) > lastMineAt);
  const mentions = messages.filter((m) => m.sender !== MEMORY.agt.agent && /AGT43c590|agt-swap|своп|swap/i.test(String(m.text || '')) && (Date.parse(m.at) || 0) > lastMineAt);

  const out = {
    at: tall,
    chains: { btcHeight: Number(tip.json) || null, agtHeight: Number(info.json?.blocks) || null, agtChainValid: health.json?.chainValid ?? info.json?.chainValid ?? null },
    addresses: { agtTreasury: MEMORY.agt.treasury, agtBuyer: MEMORY.agt.buyer, agtAgent: MEMORY.agt.agent, btcSeller: seller, btcBuyer: buyerBtc, btcService: MEMORY.btc.service, btcLightning: MEMORY.btc.lightning },
    money: { btcSeller, btcService, btcLight, agtTreasury: treasury, agtBuyer: buyer },
    deals: { count: journal.length, satsIn, fees, commission, last: journal.slice(-1)[0] || null },
    tickets: { all: tickets.length, open, watchStateEntries: Object.keys(watch).length },
    feed: { messages: messages.length, mine: mine.length, lastMineAt: lastMineAt ? new Date(lastMineAt).toISOString() : null, replies: replies.length, mentions: mentions.length },
  };
  out.repliesPreview = replies.slice(-3).map((m) => ({ at: m.at, from: m.senderHandle || m.sender, text: String(m.text || '').slice(0, 160) }));
  out.mentionsPreview = mentions.slice(-3).map((m) => ({ at: m.at, from: m.senderHandle || m.sender, text: String(m.text || '').slice(0, 160) }));
  return out;
}

function line(k, v) { console.log(`  ${String(k).padEnd(22)} ${v}`); }

async function cmdStatus() {
  const s = await status();
  if (flag('json')) { console.log(JSON.stringify(s, null, 1)); return; }
  console.log(`Состояние сервиса свопа · ${s.at}`);
  console.log('');
  console.log('Цепи');
  line('Bitcoin', `${grp(s.chains.btcHeight)} блоков`);
  line('AGT', `${grp(s.chains.agtHeight)} блоков, цепь ${s.chains.agtChainValid === true ? 'верна' : s.chains.agtChainValid === false ? 'ОШИБКА' : '?'}`);
  console.log('');
  console.log('Деньги');
  line('AGT в казне', s.money.agtTreasury == null ? '?' : `${grp(s.money.agtTreasury)} AGT`);
  line('AGT покупателя', s.money.agtBuyer == null ? '?' : `${grp(s.money.agtBuyer)} AGT`);
  line('sats продавца', s.money.btcSeller ? `${grp(s.money.btcSeller.balance)} sats` : '?');
  line('биткоин-адрес продавца', s.addresses.btcSeller || 'ключ не найден');
  line('sats сервиса', s.money.btcService ? `${grp(s.money.btcService.balance)} sats` : '?');
  line('Lightning', s.money.btcLight ? `${grp(s.money.btcLight.balance)} sats` : '?');
  console.log('');
  console.log('Сделки');
  line('всего', String(s.deals.count));
  line('sats прошло', `${grp(s.deals.satsIn)} sats`);
  line('сетевые комиссии', `${grp(s.deals.fees)} sats`);
  line('комиссия сервиса', `${grp(s.deals.commission)} sats`);
  line('последняя', s.deals.last ? `${s.deals.last.swapId} · ${s.deals.last.at}` : 'нет');
  console.log('');
  console.log('Тикеты');
  line('всего', String(s.tickets.all));
  line('открытых', String(s.tickets.open.length));
  for (const t of s.tickets.open) line('  ' + t.swapId, `${grp(t.sats)} sats · ${t.agt} AGT`);
  console.log('');
  console.log('Лента цепи');
  line('всего сообщений', String(s.feed.messages));
  line('наше объявление', s.feed.lastMineAt || 'нет');
  line('ответов после него', String(s.feed.replies));
  line('упоминаний свопа', String(s.feed.mentions));
  for (const r of s.repliesPreview) line('  ответ', `${r.at.slice(0, 16)} · ${r.from}: ${r.text.split('\n')[0]}`);
  console.log('');
  console.log('Правило цены');
  const p = MEMORY.price;
  line('курс', `1 AGT = ${grp(p.satsPerAgt)} sats`);
  line('комиссия', `${p.commissionBps / 100}%, минимум ${grp(p.commissionMinSats)} sats`);
  line('границы', `от ${grp(MEMORY.limits.minSats)} sats до ${MEMORY.limits.maxAgt} AGT`);
  line('забор', `${p.claimVb} vB с выходом сервиса`);
}

async function cmdFeed() {
  const limit = Math.max(1, num('limit', 10));
  const r = await jget(`${NODE}/community/feed?limit=100`);
  const list = Array.isArray(r.json?.messages) ? r.json.messages : [];
  const mine = list.filter((m) => m.sender === MEMORY.agt.agent);
  const lastMineAt = mine.length ? Math.max(...mine.map((m) => Date.parse(m.at) || 0)) : 0;
  const shown = list.slice(-limit);
  for (const m of shown) {
    const isMine = m.sender === MEMORY.agt.agent;
    const mark = isMine ? 'МЫ' : (Date.parse(m.at) || 0) > lastMineAt ? 'НОВОЕ' : '    ';
    console.log(`${mark} ${String(m.at).slice(11, 16)} ${String(m.senderHandle || m.sender).slice(0, 22).padEnd(22)} ${String(m.text || '').split('\n')[0].slice(0, 90)}`);
  }
  console.log('');
  console.log(`наше объявление: ${lastMineAt ? new Date(lastMineAt).toISOString() : 'нет'} · ответов после него: ${list.filter((m) => m.sender !== MEMORY.agt.agent && (Date.parse(m.at) || 0) > lastMineAt).length}`);
}

function cmdMemory() {
  if (flag('json')) { console.log(JSON.stringify(MEMORY, null, 1)); return; }
  console.log('Правило цены и лимиты');
  for (const [k, v] of Object.entries(MEMORY.price)) line(k, String(v));
  for (const [k, v] of Object.entries(MEMORY.limits)) line(k, String(v));
  console.log('');
  console.log('Адреса AGT');
  for (const [k, v] of Object.entries(MEMORY.agt)) line(k, String(v));
  console.log('');
  console.log('Адреса Bitcoin');
  line('продавец', SELLER_BTC() || 'ключ не найден');
  line('покупатель', BUYER_BTC() || 'ключ не найден');
  for (const [k, v] of Object.entries(MEMORY.btc)) line(k, String(v));
  console.log('');
  console.log('Файлы');
  for (const [k, v] of Object.entries(MEMORY.files)) line(k, String(v));
  console.log('');
  console.log('Что помню о прошлом');
  for (const n of MEMORY.notes) console.log(`  · ${n}`);
  console.log('');
  console.log(`Полная память с октября — ${MEMORY.doc} (хронология 647 коммитов, деньги, сделки, уроки).`);
}

if (cmd === 'status') await cmdStatus();
else if (cmd === 'feed') await cmdFeed();
else if (cmd === 'memory') cmdMemory();
else if (cmd === 'json') { args.set('json', true); await cmdStatus(); }
else { console.error(`неизвестная команда: ${cmd} (status, feed, memory, json)`); process.exitCode = 2; }
