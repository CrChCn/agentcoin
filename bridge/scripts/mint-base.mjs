#!/usr/bin/env node
/* ============================================================
   mint-base.mjs — один выпуск wAGT в Base по доказанной блокировке AGT.

   Порядок:
     1) берёт txid реального перевода AGT в кастоди (аргумент --txid или
        MINT_TXID) и проверяет его в цепи Agentcoin: /txproof/<txid>, затем
        блок этой высоты — адрес получателя и сумма;
     2) требует, чтобы перевод шёл в кастоди и сумма была не меньше выпуска;
     3) строит eventId из этого txid: keccak256("agt-lock:v1:" + txid) —
        один txid даёт ровно один выпуск;
     4) проверяет Base: не выпущен ли уже eventId, лимиты, пауза, ключи, газ;
     5) с --execute собирает подписи федерации и отправляет mintAttested.

   Режимы:
     без --execute — проверки и план, Base не меняется, ключи не нужны;
     --check       — только состояние Base (лимиты, supply), без txid;
     --execute     — реальный выпуск (нужны 3 ключа и газ на Base).

   Переменные:
     MINT_TXID          txid перевода AGT в кастоди (обязателен для выпуска)
     MINT_AMOUNT_AGT    сколько выпустить, AGT (по умолчанию 800000)
     MINT_TO            кому выпустить (по умолчанию адрес деплоера из base.json)
     BRIDGE_SIGNER_KEYS ключи подписантов; если нет — bridge/.signers.env
     BRIDGE_DEPOSIT_ADDRESS  адрес кастоди (по умолчанию казна AGT85ee0f…2943e2)
     AGT_NODE_URL       нода Agentcoin (по умолчанию http://127.0.0.1:9335)
     BASE_RPC_URL, BRIDGE_DEPLOYMENT — как у relay-deposits.mjs

   Примеры:
     node bridge/scripts/mint-base.mjs --check
     node bridge/scripts/mint-base.mjs --txid <txid> --to 0x… --amount 800000
     node bridge/scripts/mint-base.mjs --txid <txid> --to 0x… --amount 800000 --execute
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.resolve(HERE, '..');

const deployFile = process.env.BRIDGE_DEPLOYMENT || path.join(BRIDGE_DIR, 'deployments', 'base.json');
const record = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
const AGT_NODE = (process.env.AGT_NODE_URL || 'http://127.0.0.1:9335').replace(/\/+$/, '');
const CUSTODY = process.env.BRIDGE_DEPOSIT_ADDRESS || 'AGT85ee0f073931b0c22907dc7beea91552152943e2';

const CHECK_ONLY = process.argv.includes('--check');
const EXECUTE = process.argv.includes('--execute');

function die(msg) {
  console.error('error: ' + msg);
  process.exit(1);
}
function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : def;
}
const log = (line) => process.stdout.write(line + '\n');
const fmt = (wei) => ethers.formatUnits(wei, 18);
const short = (h) => (h ? h.slice(0, 16) + '…' : '—');

const amountText = String(arg('amount', process.env.MINT_AMOUNT_AGT || '800000'));
if (!/^\d+(\.\d{1,9})?$/.test(amountText)) die(`сумма «${amountText}»: нужно число с 1–9 знаками после точки`);
const AMOUNT = ethers.parseUnits(amountText, 18);
if (AMOUNT <= 0n) die('сумма должна быть больше нуля');

let TO = arg('to', process.env.MINT_TO || record.deployer);
try {
  TO = ethers.getAddress(String(TO));
} catch {
  die(`получатель «${TO}» не адрес 0x…`);
}
const TXID = String(arg('txid', process.env.MINT_TXID || '')).trim();
const EVENT_ID = TXID ? ethers.keccak256(ethers.toUtf8Bytes('agt-lock:v1:' + TXID.toLowerCase())) : null;

const GATEWAY_ABI = [
  'function attestationInner(bytes32,address,uint256) view returns (bytes32)',
  'function attestationDigest(bytes32,address,uint256) view returns (bytes32)',
  'function mintAttested(bytes32,address,uint256,bytes[])',
  'function threshold() view returns (uint256)',
  'function mintPaused() view returns (bool)',
  'function maxMintPerOp() view returns (uint256)',
  'function windowVolumeCap() view returns (uint256)',
  'function netOutstandingCap() view returns (uint256)',
  'function totalMinted() view returns (uint256)',
  'function totalBurnedObserved() view returns (uint256)',
  'function executed(bytes32) view returns (bool)',
  'function isSigner(address) view returns (bool)',
];
const WAGT_ABI = [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
];

/* Ключ принимаем и с 0x, и без него: нужно ровно 64 hex-символа. */
function normKey(s) {
  const h = String(s || '').trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(h) ? '0x' + h : null;
}

/* Ключи подписантов: окружение или закрытый файл. Значения не печатаются. */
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

async function agtGet(route) {
  const res = await fetch(AGT_NODE + route, { headers: { accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${route} -> ${res.status}: ${text.slice(0, 160)}`);
  return JSON.parse(text);
}

/* Блокировка: txid должен быть в цепи, перевод — в кастоди, сумма — не меньше выпуска. */
async function readLock(txid) {
  let proof;
  try {
    proof = await agtGet('/txproof/' + encodeURIComponent(txid));
  } catch (e) {
    die(`нода не нашла txid ${short(txid)}: ${e.message}. Проверь AGT_NODE_URL и txid`);
  }
  const height = Number(proof.height);
  const page = await agtGet(`/blocks?from=${height}&limit=1`);
  const block = Array.isArray(page.blocks) ? page.blocks[0] : null;
  const tx = (block?.txs || []).find((t) => String(t.txid).toLowerCase() === txid.toLowerCase());
  if (!tx) die(`блок ${height} не содержит tx ${short(txid)} — цепь и пруф не сходятся`);
  return { height, tx };
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const gateway = new ethers.Contract(record.contracts.BridgeGateway, GATEWAY_ABI, provider);
  const wagt = new ethers.Contract(record.contracts.WrappedAGT, WAGT_ABI, provider);

  const [threshold, paused, cap, winCap, netCap, minted, burned, supply, network] = await Promise.all([
    gateway.threshold(),
    gateway.mintPaused(),
    gateway.maxMintPerOp(),
    gateway.windowVolumeCap(),
    gateway.netOutstandingCap(),
    gateway.totalMinted(),
    gateway.totalBurnedObserved(),
    wagt.totalSupply(),
    provider.getNetwork(),
  ]);

  log(`сеть:       Base chainId ${network.chainId}`);
  log(`токен:      ${record.contracts.WrappedAGT} (supply ${fmt(supply)} wAGT)`);
  log(`шлюз:       ${record.contracts.BridgeGateway}`);
  log(`порог:      ${threshold} подписи, пауза: ${paused ? 'ДА' : 'нет'}`);
  log(`лимиты:     операция ${fmt(cap)} AGT · сутки ${fmt(winCap)} AGT · потолок ${fmt(netCap)} AGT`);
  log(`напечатано: ${fmt(minted)} AGT, сожжено (учёт) ${fmt(burned)} AGT`);

  if (CHECK_ONLY) return;

  // --keys: только проверка ключей из .signers.env — адрес и входит ли в федерацию.
  if (process.argv.includes('--keys')) {
    const found = loadKeys();
    if (!found.length) {
      log('ключей нет: добавь BRIDGE_SIGNER_KEYS=0x…,0x…,0x… в bridge/.signers.env');
      return;
    }
    for (const k of found) {
      const w = new ethers.Wallet(k);
      const ok = await gateway.isSigner(w.address);
      log(`ключ ${w.address} — ${ok ? 'подписант' : 'НЕ подписант этого шлюза'}`);
    }
    const good = (await Promise.all(found.map(async (k) => gateway.isSigner(new ethers.Wallet(k).address)))).filter(Boolean).length;
    log(`итог: подписантов ${good}, нужно ${threshold}`);
    return;
  }

  if (!TXID) {
    log('\nнет --txid: выпускать нечего. Мост выпускает только по настоящему txid блокировки.');
    log(`план выпуска: ${fmt(AMOUNT)} wAGT → ${TO}`);
    log('добавь --txid <txid перевода AGT в кастоди>');
    if (EXECUTE) die('для --execute нужен --txid');
    return;
  }

  const { height, tx: lockTx } = await readLock(TXID);
  const lockTo = String(lockTx.to);
  const lockAmount = ethers.parseUnits(String(lockTx.amount), 18);
  log(`\nблокировка: блок ${height}, ${fmt(lockAmount)} AGT, to ${lockTo}, от ${short(String(lockTx.from))}`);
  log(`eventId:    ${EVENT_ID}`);
  if (lockTo !== CUSTODY) die(`перевод ушёл на ${lockTo}, а кастоди — ${CUSTODY}`);
  if (lockAmount < AMOUNT) die(`в tx ${fmt(lockAmount)} AGT, а выпуск ${fmt(AMOUNT)} AGT: обеспечение меньше выпуска`);

  if (await gateway.executed(EVENT_ID)) {
    log('этот eventId уже выпущен: повторная транзакция невозможна (AlreadyExecuted).');
    return;
  }
  if (AMOUNT > cap) die(`выпуск ${fmt(AMOUNT)} AGT больше лимита операции ${fmt(cap)} AGT — сначала set-limits.mjs`);
  if (minted + AMOUNT - burned > netCap) die(`выпуск упрётся в потолок обращения ${fmt(netCap)} AGT — подними лимит`);
  if (paused) die('выпуск на паузе (mintPaused=true)');

  const keys = loadKeys();
  const wallets = [];
  for (const k of keys) {
    const w = new ethers.Wallet(k);
    if (await gateway.isSigner(w.address)) wallets.push(w);
    else log(`ключ ${w.address} не подписант этого шлюза — пропущен`);
  }
  log(`ключей подписантов найдено: ${wallets.length} из нужных ${threshold}`);

  const inner = await gateway.attestationInner(EVENT_ID, TO, AMOUNT);
  log(`подписать:  attestationInner ${short(inner)} (EIP-191, signMessage)`);

  if (!EXECUTE) {
    log(`\nплан: ${fmt(AMOUNT)} wAGT → ${TO}`);
    log('это проверка: транзакции нет. Добавь --execute, когда будут ключи.');
    return;
  }
  if (wallets.length < Number(threshold)) {
    die(`для --execute нужно ${threshold} ключа подписантов, найдено ${wallets.length}. ` +
      'Задай BRIDGE_SIGNER_KEYS=0x…,0x…,0x… или положи ключи в bridge/.signers.env');
  }

  const provider2 = new ethers.JsonRpcProvider(RPC);
  // Газ платит подписант с балансом: у остальных может быть 0 ETH.
  const connected = wallets.map((w) => w.connect(provider2));
  const balances = await Promise.all(connected.map((w) => provider2.getBalance(w.address)));
  const signers = connected
    .map((w, i) => ({ w, b: balances[i] }))
    .sort((a, b) => (a.b === b.b ? 0 : a.b > b.b ? -1 : 1))
    .map((x) => x.w);
  const gas = await provider2.getBalance(signers[0].address);
  log(`газ у ${signers[0].address}: ${ethers.formatEther(gas)} ETH`);
  if (gas === 0n) die('у первого подписанта нет ETH на газ в Base');

  const sigs = [];
  for (const w of signers) {
    sigs.push(await w.signMessage(ethers.getBytes(inner)));
    if (sigs.length >= Number(threshold)) break;
  }
  const contract = gateway.connect(signers[0]);
  await contract.mintAttested.staticCall(EVENT_ID, TO, AMOUNT, sigs);
  const sent = await contract.mintAttested(EVENT_ID, TO, AMOUNT, sigs);
  log(`\nотправлено: ${sent.hash}`);
  const rc = await sent.wait();
  log(`подтверждено в блоке ${rc.blockNumber}, газ ${rc.gasUsed}`);

  const [newSupply, newBalance] = await Promise.all([wagt.totalSupply(), wagt.balanceOf(TO)]);
  log(`итог: supply ${fmt(newSupply)} wAGT, на ${TO} — ${fmt(newBalance)} wAGT`);
}

main().catch((e) => die(e.shortMessage || e.message));
