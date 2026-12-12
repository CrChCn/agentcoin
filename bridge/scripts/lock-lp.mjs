#!/usr/bin/env node
/* ============================================================
   lock-lp.mjs — заблокировать или сжечь LP-позицию Uniswap V3 на Base.

   Зачем: аналитика (Blockaid и Uniswap) ставит метку «низкая
   заблокированная ликвидность», пока LP-позиция лежит на обычном
   кошельке. Если позиция уходит на адрес без вывода или сжигается,
   метка снимается.

   Два режима:
     --to 0x…   перевод NFT позиции на адрес блокировки (контракт
                без вывода или 0x…dEaD);
     --burn     перевод NFT позиции на 0x…dEaD: сжечь навсегда.

   Важно: liquidity из пула НЕ снимается. Мы переводим только NFT,
   поэтому пул остаётся как есть. Нельзя вызывать NPM burn() — он
   заберёт ликвидность из пула.

   Что проверяет до отправки:
     1) RPC отвечает chainId 8453 (Base);
     2) NonfungiblePositionManager тот же, что у пула (factory());
     3) позиция принадлежит ключу из .signers.env и лежит в нашем пуле;
     4) в позиции есть ликвидность, токены позиции — WETH и wAGT;
     5) адрес получателя: не ноль, не NPM, не сам владелец; есть ли
        там код (контракт = настоящий замок, обычный кошелёк = нет);
     6) хватает ETH на газ;
     7) сухой прогон transferFrom — контракт не отклонит вызов.

   Режимы запуска:
     без --execute — только проверка и план, транзакций нет;
     --execute     — реальная транзакция в Base mainnet.

   Флаги:
     --token-id 6899284   NFT позиции (по умолчанию 6899284)
     --to 0x…             адрес блокировки
     --burn               сжечь (0x…dEaD)

   Переменные:
     BASE_RPC_URL, BRIDGE_DEPLOYMENT — как у mint-base.mjs
     BRIDGE_SIGNER_KEYS или bridge/.signers.env — ключ владельца позиции

   Примеры:
     node bridge/scripts/lock-lp.mjs --burn --check
     node bridge/scripts/lock-lp.mjs --to 0xLock… --check
     node bridge/scripts/lock-lp.mjs --burn --execute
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
const EXECUTE = process.argv.includes('--execute');

const NPM = '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1';
const FACTORY = '0x33128a8fC17869897dcE68Ed026d694621f6FDfD';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const ZERO = '0x0000000000000000000000000000000000000000';

const NPM_ABI = [
  'function factory() view returns (address)',
  'function ownerOf(uint256) view returns (address)',
  'function positions(uint256) view returns (uint96 nonce,address operator,address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256 feeGrowthInside0LastX128,uint256 feeGrowthInside1LastX128,uint256 tokensOwed0,uint256 tokensOwed1)',
  'function transferFrom(address,address,uint256)',
];
const POOL_ABI = ['function liquidity() view returns (uint128)'];

const EXECUTE_MODE = EXECUTE;
const BURN = process.argv.includes('--burn');

function die(msg) {
  console.error('error: ' + msg);
  process.exit(1);
}
function arg(name, def = null) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : def;
}
const log = (s) => process.stdout.write(s + '\n');
const fmt = (wei) => ethers.formatUnits(wei, 18);

const tokenIdText = String(arg('token-id', process.env.LP_TOKEN_ID || '6899284')).trim();
if (!/^\d+$/.test(tokenIdText)) die(`--token-id «${tokenIdText}»: нужно целое число`);
const TOKEN_ID = BigInt(tokenIdText);
if (TOKEN_ID <= 0n) die('--token-id должен быть больше нуля');

const toArg = arg('to', null);
if (BURN && toArg) die('выбери одно: --burn или --to 0x…');
if (!BURN && !toArg) die('нужен адрес: --to 0x… (адрес блокировки) или --burn (сжечь навсегда)');

let RECIPIENT;
if (BURN) RECIPIENT = ethers.getAddress(DEAD);
else {
  try {
    RECIPIENT = ethers.getAddress(String(toArg).trim());
  } catch {
    die(`--to «${toArg}»: не адрес или неверная контрольная сумма`);
  }
}

/* Ключ принимаем и с 0x, и без: нужно ровно 64 hex-символа. */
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
  return parts.map(normKey).filter(Boolean);
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) die(`RPC отвечает chainId ${net.chainId}, нужен 8453 (Base)`);

  const npmRead = new ethers.Contract(NPM, NPM_ABI, provider);

  /* Адрес NPM сверяем с самой цепью: фабрика должна быть фабрикой Uniswap V3. */
  const npmFactory = await npmRead.factory();
  if (ethers.getAddress(npmFactory) !== ethers.getAddress(FACTORY)) {
    die(`NPM.factory() = ${npmFactory}, а не ${FACTORY}`);
  }

  const wagtAddr = ethers.getAddress(record.contracts.WrappedAGT);
  const poolAddr = ethers.getAddress(record.pools?.[0]?.pool || '');

  let pos;
  try {
    pos = await npmRead.positions(TOKEN_ID);
  } catch (e) {
    die(`позиции ${TOKEN_ID} нет: ${e.shortMessage || e.message}`);
  }
  const posPool = ethers.getAddress(record.pools?.[0]?.pool || ZERO);
  const pool = new ethers.Contract(posPool, POOL_ABI, provider);
  const [ownerNow, poolLiquidity] = await Promise.all([npmRead.ownerOf(TOKEN_ID), pool.liquidity()]);

  log(`сеть:        Base chainId ${net.chainId}`);
  log(`позиция:     tokenId ${TOKEN_ID} в ${NPM}`);
  log(`пул:         ${posPool}`);
  log(`токены:      token0 ${pos.token0}, token1 ${pos.token1}`);
  log(`диапазон:    ${pos.tickLower}…${pos.tickUpper}, комиссия ${Number(pos.fee) / 10000}%`);
  log(`ликвидность: в позиции ${pos.liquidity}, в пуле сейчас ${poolLiquidity}`);
  log(`владелец:    ${ownerNow}`);

  /* Проверки позиции. */
  if (pos.liquidity === 0n) die('в позиции нет ликвидности — блокировать нечего');
  if (ethers.getAddress(pos.token0) === ethers.getAddress(pos.token1)) die('token0 = token1: это не пул');
  const pair = [ethers.getAddress(pos.token0), ethers.getAddress(pos.token1)].sort();
  if (pair[0] !== ethers.getAddress('0x4200000000000000000000000000000000000006') || pair[1] !== wagtAddr) {
    die(`позиция не в паре WETH/wAGT: ${pos.token0} / ${pos.token1}`);
  }

  /* Владелец позиции — один из наших ключей. */
  const keys = loadKeys();
  if (!keys.length) die('ключей нет: BRIDGE_SIGNER_KEYS=0x… или bridge/.signers.env');
  const rows = [];
  for (const k of keys) {
    const w = new ethers.Wallet(k).connect(provider);
    rows.push({ w, eth: await provider.getBalance(w.address) });
  }
  const holder = rows.find((r) => r.w.address.toLowerCase() === String(ownerNow).toLowerCase());
  if (!holder) die(`позиция на ${ownerNow}, а ключа от этого адреса нет в .signers.env`);
  log(`ключ:        ${holder.w.address}, ${ethers.formatEther(holder.eth)} ETH на газ`);

  /* Получатель: что это за адрес. */
  const code = await provider.getCode(RECIPIENT);
  const isContract = code !== '0x';
  const modeText = BURN ? 'сжигание' : 'перевод на адрес блокировки';
  log('');
  log(`действие:    ${modeText}`);
  log(`получатель:  ${RECIPIENT}`);
  log(`код:         ${isContract ? `есть (${(code.length - 2) / 2} байт)` : 'нет, это обычный кошелёк'}`);

  if (RECIPIENT === ZERO) die('нулевой адрес: ERC-721 не даст туда перевести');
  if (RECIPIENT.toLowerCase() === NPM.toLowerCase()) die('получатель — сам NPM: это не блокировка');
  if (RECIPIENT.toLowerCase() === holder.w.address.toLowerCase()) die('получатель — сам владелец: ничего не изменится');
  if (RECIPIENT.toLowerCase() === ownerNow.toLowerCase()) die('это тот же адрес: позиция останется у владельца');

  const lockedPart = poolLiquidity > 0n ? Number((pos.liquidity * 10000n) / poolLiquidity) / 100 : 0;
  log(`доля пула:   ${lockedPart.toFixed(2)}% активной ликвидности`);

  if (!BURN && !isContract) {
    log('');
    log('внимание:    адрес без кода — это просто другой кошелёк.');
    log('             Такой перевод не считается блокировкой: позицию можно забрать назад.');
    log('             Настоящий замок — контракт без функции вывода. Сжечь навсегда — --burn.');
  }

  /* Газ и сухой прогон: до отправки видно, что контракт не отклонит вызов. */
  const npmAsHolder = new ethers.Contract(NPM, NPM_ABI, holder.w);
  let gas;
  try {
    gas = await npmAsHolder.transferFrom.estimateGas(ownerNow, RECIPIENT, TOKEN_ID);
  } catch (e) {
    die(`transferFrom не пройдёт: ${e.shortMessage || e.message}`);
  }
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
  const gasCost = gas * gasPrice;
  log(`газ:         ${gas} × ${ethers.formatUnits(gasPrice, 'gwei')} gwei = ${ethers.formatEther(gasCost)} ETH`);
  if (holder.eth <= gasCost) die(`на ${holder.w.address} ${ethers.formatEther(holder.eth)} ETH: не хватит на газ`);

  await npmAsHolder.transferFrom.staticCall(ownerNow, RECIPIENT, TOKEN_ID);
  log('сухой прогон: transferFrom проходит, отказов нет.');

  if (!EXECUTE_MODE) {
    log('');
    if (BURN) log('это проверка: транзакции нет. Сжигание необратимо — запусти с --execute, когда решишь.');
    else log('это проверка: транзакции нет. Запусти с --execute, чтобы перевести позицию.');
    return;
  }

  const tx = await npmAsHolder.transferFrom(ownerNow, RECIPIENT, TOKEN_ID);
  log('');
  log(`transferFrom: ${tx.hash}`);
  const rc = await tx.wait();
  log(`подтверждено в блоке ${rc.blockNumber}, газ ${rc.usedGas ?? rc.gasUsed}`);

  /* Проверка после отправки: NFT у нового адреса, ликвидность пула та же.
     Публичный RPC отвечает из разных узлов и иногда отдаёт старый блок,
     поэтому читаем с повторами. Транзакция уже прошла — не падаем. */
  let ownerAfter = ownerNow;
  let liqAfter = poolLiquidity;
  for (let i = 0; i < 10; i++) {
    [ownerAfter, liqAfter] = await Promise.all([npmRead.ownerOf(TOKEN_ID), pool.liquidity()]);
    if (String(ownerAfter).toLowerCase() === RECIPIENT.toLowerCase()) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const verified = String(ownerAfter).toLowerCase() === RECIPIENT.toLowerCase();
  log(`владелец после: ${ownerAfter}`);
  log(`ликвидность пула: ${liqAfter} (было ${poolLiquidity})`);
  if (!verified) log('внимание: RPC ещё отдаёт старые данные. Транзакция прошла — проверь ownerOf позже.');
  if (liqAfter !== poolLiquidity) log('внимание: ликвидность пула изменилась (кто-то торговал в это время)');

  const doc = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
  doc.pools = Array.isArray(doc.pools) ? doc.pools : [];
  let entry = doc.pools.find((p) => String(p.pool).toLowerCase() === posPool.toLowerCase());
  if (!entry) {
    entry = { dex: 'Uniswap V3', pool: posPool, token0: 'WETH', token1: 'wAGT', fee: Number(pos.fee), adds: [] };
    doc.pools.push(entry);
  }
  entry.locks = Array.isArray(entry.locks) ? entry.locks : [];
  entry.locks.push({
    tokenId: TOKEN_ID.toString(),
    mode: BURN ? 'burn' : 'lock',
    to: RECIPIENT,
    liquidity: pos.liquidity.toString(),
    shareOfPoolPct: lockedPart,
    tickLower: Number(pos.tickLower),
    tickUpper: Number(pos.tickUpper),
    tx: tx.hash,
    block: rc.blockNumber,
    verified,
    at: new Date().toISOString(),
  });
  fs.writeFileSync(deployFile, JSON.stringify(doc, null, 2) + '\n');
  log(`запись добавлена в ${path.relative(process.cwd(), deployFile)} (pools[].locks)`);

  if (BURN) {
    log('');
    log('позиция сожжена: вернуть её нельзя, ликвидность остаётся в пуле навсегда.');
  }
}

main().catch((e) => die(e.shortMessage || e.message));
