#!/usr/bin/env node
/* ============================================================
   relay-deposits.mjs — мост AGT → wAGT без ручных команд.

   Что делает:
     1) читает блоки цепи Agentcoin с курсора (GET /blocks?from=&limit=);
     2) ждёт подтверждений (RELAY_CONFIRMATIONS) и ищет переводы на адрес
        кастоди с memo вида  wagt:0x<40 hex>  (адрес получателя в Base);
     3) строит eventId ТОЛЬКО из настоящего txid блокировки:
        keccak256("agt-lock:v1:" + txid) — повтор того же txid невозможен;
     4) ставит депозит в очередь и выпускает wAGT через mintAttested
        подписями федерации (BRIDGE_SIGNER_KEYS, порог из контракта);
     5) пишет курсор и очередь в deployments/relay-state.json — рестарт
        не теряет депозиты и не выпускает дважды (плюс executed[] в контракте).

   Режимы:
     без --execute  — сухой прогон: печатает, что выпустил бы; ключи не нужны,
                      Base не опрашивается (можно гонять где угодно);
     --execute      — реальные транзакции в Base (нужны ключи и газ на них).

   Переменные:
     AGT_NODE_URL            нода Agentcoin (по умолчанию http://127.0.0.1:9335)
     BRIDGE_DEPOSIT_ADDRESS  адрес кастоди в цепи Agentcoin
                             (по умолчанию казна AGT85ee0f…2943e2)
     BRIDGE_SIGNER_KEYS      ключи подписантов через запятую; если не заданы,
                             читаются из bridge/.signers.env
     RELAY_CONFIRMATIONS     глубина подтверждения, блоков (по умолчанию 6)
     RELAY_MIN_AGT           минимальный депозит в AGT (по умолчанию 1)
     RELAY_POLL_MS           пауза между проходами (по умолчанию 30000)
     RELAY_FROM_HEIGHT       стартовая высота (по умолчанию — вершина − 200)
     RELAY_STATE             файл состояния
     BASE_RPC_URL, BRIDGE_DEPLOYMENT — как у mint-base.mjs

   Примеры:
     node bridge/scripts/relay-deposits.mjs --once     # посмотреть, что нашёл
     BRIDGE_SIGNER_KEYS=0x..,0x..,0x.. node bridge/scripts/relay-deposits.mjs --execute
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.resolve(HERE, '..');

const deployFile = process.env.BRIDGE_DEPLOYMENT || path.join(BRIDGE_DIR, 'deployments', 'base.json');
const stateFile = process.env.RELAY_STATE || path.join(BRIDGE_DIR, 'deployments', 'relay-state.json');
const record = JSON.parse(fs.readFileSync(deployFile, 'utf8'));

const AGT_NODE = (process.env.AGT_NODE_URL || 'http://127.0.0.1:9335').replace(/\/+$/, '');
const DEPOSIT_ADDRESS = process.env.BRIDGE_DEPOSIT_ADDRESS
  || 'AGT85ee0f073931b0c22907dc7beea91552152943e2';
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
const CONFIRMATIONS = Math.max(0, Number(process.env.RELAY_CONFIRMATIONS ?? 6));
const MIN_WEI = ethers.parseUnits(String(process.env.RELAY_MIN_AGT || '1'), 18);
const POLL_MS = Math.max(1000, Number(process.env.RELAY_POLL_MS || 30000));
const PAGE = 200;

const EXECUTE = process.argv.includes('--execute');
const ONCE = process.argv.includes('--once');

/* memo: wagt:0x<адрес в Base>. Префикс обязателен: случайный перевод с адресом
   в тексте не должен выпускать токен. */
const MEMO = /^wagt:(0x[0-9a-fA-F]{40})$/;

function log(line) {
  process.stdout.write(new Date().toISOString() + ' ' + line + '\n');
}
function die(msg) {
  console.error('error: ' + msg);
  process.exit(1);
}
const short = (h) => (h ? h.slice(0, 16) + '…' : '—');
const agt = (wei) => ethers.formatUnits(wei, 18);

/* eventId из настоящего txid блокировки: одна блокировка — один выпуск,
   повторная доставка отсекается executed[] в контракте. */
function eventIdFor(txid) {
  return ethers.keccak256(ethers.toUtf8Bytes('agt-lock:v1:' + String(txid).toLowerCase()));
}

/* Ключ принимаем и с 0x, и без него: нужно ровно 64 hex-символа. */
function normKey(s) {
  const h = String(s || '').trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(h) ? '0x' + h : null;
}

function loadKeys() {
  const parts = [];
  const env = (process.env.BRIDGE_SIGNER_KEYS || '').trim();
  if (env) parts.push(...env.split(','));
  else {
    const file = path.join(BRIDGE_DIR, '.signers.env');
    if (!fs.existsSync(file)) return [];
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const value = line.includes('=') ? line.slice(line.indexOf('=') + 1) : line;
      parts.push(...value.split(','));
    }
  }
  const out = [];
  let bad = 0;
  for (const part of parts) {
    if (!part.trim()) continue;
    const k = normKey(part);
    if (k) out.push(k);
    else { bad += 1; console.warn(`внимание: ключ №${out.length + bad} отброшен — нужно 64 hex-символа (0x не обязателен)`); }
  }
  return out;
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return {
      cursor: Number(s.cursor ?? 0),
      queue: Array.isArray(s.queue) ? s.queue : [],
      history: Array.isArray(s.history) ? s.history.slice(-300) : [],
    };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { cursor: 0, queue: [], history: [] };
  }
}

function writeState(state) {
  // Сухой прогон ничего не запоминает: повторный запуск показывает те же депозиты.
  if (!EXECUTE) return;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = stateFile + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

async function agtGet(route) {
  const res = await fetch(AGT_NODE + route, { headers: { accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${route} -> ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/* Перевод в кастоди с корректным memo и суммой → запись очереди.
   Всё остальное (нет memo, чужой адрес, кривая сумма) не трогаем. */
function parseDeposit(tx, height) {
  if (!tx || String(tx.to) !== DEPOSIT_ADDRESS) return null;
  const memo = typeof tx.memo === 'string' ? tx.memo.trim() : '';
  const m = MEMO.exec(memo);
  if (!m) return null;
  const recipient = ethers.getAddress(m[1]);
  const amountText = String(tx.amount);
  if (!/^\d+(\.\d{1,9})?$/.test(amountText)) {
    return { bad: 'amount_precision', txid: tx.txid, height, amountText, memo, recipient };
  }
  const amountWei = ethers.parseUnits(amountText, 18);
  if (amountWei <= 0n) return null;
  return {
    eventId: eventIdFor(tx.txid),
    txid: String(tx.txid),
    height,
    sender: String(tx.from),
    recipient,
    amountWei: amountWei.toString(),
    status: 'new',
    attempts: 0,
    reason: null,
  };
}

function seen(state, eventId) {
  return state.queue.some((d) => d.eventId === eventId) ||
    state.history.some((d) => d.eventId === eventId);
}

/* --- проход по цепи Agentcoin ------------------------------------------- */
async function scan(state) {
  let info;
  try {
    info = await agtGet('/blocks?n=1');
  } catch (e) {
    log('нода Agentcoin недоступна: ' + e.message);
    return 0;
  }
  const tip = Number(info.height ?? (info.blocks?.[0]?.height ?? 0));
  const safe = tip - CONFIRMATIONS;
  if (!Number.isFinite(safe) || safe < 1) return 0;

  if (!state.cursor) {
    state.cursor = Number(process.env.RELAY_FROM_HEIGHT || Math.max(1, safe - 200));
    log(`курсор установлен на высоту ${state.cursor} (вершина ${tip}, подтверждений ${CONFIRMATIONS})`);
  }
  // Цепь короче курсора → у ноды другой genesis или откат: не угадываем.
  if (state.cursor > tip + 1000) {
    die(`курсор ${state.cursor} выше вершины ${tip} — это другая цепь. Проверь AGT_NODE_URL или сбрось RELAY_STATE`);
  }

  let added = 0;
  while (state.cursor <= safe) {
    const page = await agtGet(`/blocks?from=${state.cursor}&limit=${PAGE}`);
    const blocks = Array.isArray(page.blocks) ? page.blocks : [];
    if (!blocks.length) break;
    for (const block of blocks) {
      const height = Number(block.height ?? block.header?.height);
      if (height > safe) break;
      for (const tx of Array.isArray(block.txs) ? block.txs : []) {
        const d = parseDeposit(tx, height);
        if (!d) continue;
        if (d.bad) {
          log(`пропуск блока ${height} tx ${short(d.txid)}: ${d.bad} (сумма «${d.amountText}» не кратна 1e-9 AGT)`);
          continue;
        }
        if (seen(state, d.eventId)) continue;
        state.queue.push(d);
        added += 1;
        log(`депозит: блок ${height} ${d.amountWei ? agt(d.amountWei) : '?'} AGT от ${d.sender.slice(0, 12)}… → ${d.recipient} tx ${short(d.txid)}`);
      }
      state.cursor = height + 1;
    }
    writeState(state);
    if (!page.more) break;
  }
  if (added) log(`новых депозитов: ${added}`);
  return added;
}

/* --- выпуск ------------------------------------------------------------- */
async function main() {
  const keys = loadKeys();
  const threshold = Number(record.config.threshold);
  let provider = null;
  let gateway = null;
  let wagt = null;
  let wallets = [];

  if (EXECUTE) {
    if (keys.length < threshold) {
      die(`для --execute нужно ${threshold} ключа подписантов, найдено ${keys.length}. ` +
        'Задай BRIDGE_SIGNER_KEYS=0x…,0x…,0x… или положи ключи в bridge/.signers.env');
    }
    provider = new ethers.JsonRpcProvider(RPC);
    gateway = new ethers.Contract(record.contracts.BridgeGateway, [
      'function attestationInner(bytes32,address,uint256) view returns (bytes32)',
      'function mintAttested(bytes32,address,uint256,bytes[])',
      'function threshold() view returns (uint256)',
      'function mintPaused() view returns (bool)',
      'function maxMintPerOp() view returns (uint256)',
      'function executed(bytes32) view returns (bool)',
    ], provider);
    wagt = new ethers.Contract(record.contracts.WrappedAGT, [
      'function totalSupply() view returns (uint256)',
      'function balanceOf(address) view returns (uint256)',
    ], provider);
    wallets = keys.map((k) => new ethers.Wallet(k, provider));
    const onchain = Number(await gateway.threshold());
    if (onchain !== threshold) die(`порог в контракте ${onchain}, в файле деплоя ${threshold} — обнови base.json`);
    if (await gateway.mintPaused()) die('выпуск на паузе (mintPaused=true) — сними паузу ключом паузера');
    const addrs = wallets.map((w) => w.address);
    for (const a of addrs) {
      if (!record.config.signers.some((s) => s.toLowerCase() === a.toLowerCase())) {
        die(`ключ ${a} не входит в config.signers`);
      }
    }
    log(`режим: РЕАЛЬНЫЙ, подписантов ${wallets.length}, порог ${threshold}, ` +
      `кастоди ${DEPOSIT_ADDRESS}, лимит операции ${agt(await gateway.maxMintPerOp())} AGT`);
  } else {
    log(`режим: сухой прогон (без --execute). Ключей найдено: ${keys.length}`);
  }
  log(`нода Agentcoin ${AGT_NODE}, кастоди ${DEPOSIT_ADDRESS}, подтверждений ${CONFIRMATIONS}`);

  const state = readState();
  let stop = false;
  const onSignal = (s) => { log(`получен ${s}, завершаю после текущего прохода`); stop = true; };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));

  for (;;) {
    await scan(state);

    for (const d of state.queue) {
      if (d.status === 'minted') continue;
      const amountWei = BigInt(d.amountWei);
      const tag = `${agt(amountWei)} AGT → ${d.recipient} (tx ${short(d.txid)})`;

      if (amountWei < MIN_WEI) {
        if (d.reason !== 'below_min') log(`ожидание: ${tag} — меньше минимума ${agt(MIN_WEI)} AGT`);
        d.reason = 'below_min';
        continue;
      }

      if (!EXECUTE) {
        if (d.status !== 'would_mint') log(`выпустил бы: ${tag} eventId ${short(d.eventId)}`);
        d.status = 'would_mint';
        continue;
      }

      try {
        const cap = await gateway.maxMintPerOp();
        if (amountWei > cap) {
          if (d.reason !== 'over_per_op') {
            log(`удержан: ${tag} — больше лимита операции ${agt(cap)} AGT. ` +
              'Подними лимит (set-limits.mjs) или верни депозит; выпуск пойдёт сам после изменения лимита');
          }
          d.reason = 'over_per_op';
          continue;
        }
        if (await gateway.executed(d.eventId)) {
          d.status = 'minted';
          d.reason = 'already_executed';
          log(`уже выпущен раньше (executed=true): ${tag}`);
          continue;
        }

        const inner = await gateway.attestationInner(d.eventId, d.recipient, amountWei);
        const sigs = [];
        for (const w of wallets) {
          sigs.push(await w.signMessage(ethers.getBytes(inner)));
          if (sigs.length >= threshold) break;
        }
        await gateway.connect(wallets[0]).mintAttested.staticCall(d.eventId, d.recipient, amountWei, sigs);
        const tx = await gateway.connect(wallets[0]).mintAttested(d.eventId, d.recipient, amountWei, sigs);
        const rc = await tx.wait();
        d.status = 'minted';
        d.mintedTx = tx.hash;
        d.block = rc.blockNumber;
        d.attempts = (d.attempts || 0) + 1;
        log(`выпущено: ${tag} → Base tx ${tx.hash} block ${rc.blockNumber}`);
      } catch (e) {
        d.attempts = (d.attempts || 0) + 1;
        d.reason = String(e.shortMessage || e.message).slice(0, 200);
        log(`ошибка выпуска: ${tag} — ${d.reason} (попытка ${d.attempts}, повторю)`);
      }
      writeState(state);
    }

    // Готовые записи уходят из очереди в историю: состояние не растёт бесконечно.
    const doneNow = state.queue.filter((d) => d.status === 'minted');
    if (doneNow.length) {
      state.queue = state.queue.filter((d) => d.status !== 'minted');
      state.history.push(...doneNow);
      writeState(state);
      if (EXECUTE && wagt) {
        log(`wAGT: totalSupply ${agt(await wagt.totalSupply())}`);
      }
    }

    if (ONCE || stop) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  const held = state.queue.filter((d) => d.status !== 'minted');
  log(`итог: выпущено ${state.history.length} всего, в ожидании ${held.length}, курсор ${state.cursor}`);
  if (!EXECUTE) log('это был сухой прогон: транзакций в Base нет');
}

main().catch((e) => die(e.shortMessage || e.message));
