#!/usr/bin/env node
/* ============================================================
   add-liquidity.mjs — первый пул wAGT/WETH в Uniswap V3 на Base.

   Зачем: без пула у wAGT нет цены, и обмен в MetaMask/Uniswap не работает.
   Скрипт создаёт пул, задаёт начальную цену и кладёт ликвидность
   на весь диапазон от имени владельца wAGT.

   Что делает по шагам:
     1) читает состояние Base: ETH и wAGT у владельца ключа, есть ли пул;
     2) считает цену из двух сумм: --eth (ETH в пул) и --wagt (wAGT в пул);
     3) createPool + initialize с этой ценой (только если пула нет);
     4) approve wAGT на NonfungiblePositionManager;
     5) mint позиции на весь диапазон, ETH уходит как value;
     6) записывает пул в bridge/deployments/base.json.

   Режимы:
     без --execute — только проверка и план, транзакций нет;
     --execute     — реальные транзакции в Base mainnet.

   Переменные:
     POOL_ETH    сколько ETH в пул (по умолчанию 0.005)
     POOL_WAGT   сколько wAGT в пул (по умолчанию 5000)
     POOL_FEE    комиссия пула в сотых долях bip (3000 = 0.3%)
     BASE_RPC_URL, BRIDGE_DEPLOYMENT — как у mint-base.mjs
     BRIDGE_SIGNER_KEYS или bridge/.signers.env — ключ владельца wAGT

   Примеры:
     node bridge/scripts/add-liquidity.mjs --check
     node bridge/scripts/add-liquidity.mjs --eth 0.005 --wagt 5000 --execute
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

const WETH = '0x4200000000000000000000000000000000000006';
const NPM = '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1';
const FACTORY = '0x33128a8fC17869897dcE68Ed026d694621f6FDfD';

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
const short = (h) => (h ? h.slice(0, 12) + '…' : '—');

const ethText = String(arg('eth', process.env.POOL_ETH || '0.005'));
const wagtText = String(arg('wagt', process.env.POOL_WAGT || '5000'));
const fee = Number(arg('fee', process.env.POOL_FEE || '3000'));
if (!/^\d+(\.\d{1,18})?$/.test(ethText)) die(`--eth «${ethText}»: нужно число`);
if (!/^\d+(\.\d{1,18})?$/.test(wagtText)) die(`--wagt «${wagtText}»: нужно число`);
if (!Number.isInteger(fee) || fee <= 0) die('--fee: целое число (3000 = 0.3%)');

const ETH_IN = ethers.parseEther(ethText);
const WAGT_IN = ethers.parseUnits(wagtText, 18);
if (ETH_IN <= 0n || WAGT_IN <= 0n) die('суммы должны быть больше нуля');

const WAGT_ABI = [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function symbol() view returns (string)',
];
const FACTORY_ABI = [
  'function getPool(address,address,uint24) view returns (address)',
  'function createPool(address,address,uint24) returns (address)',
  'function feeAmountTickSpacing(uint24) view returns (int24)',
];
const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function initialize(uint160)',
];
const NPM_ABI = [
  'function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)',
  'function refundETH() payable',
  'function factory() view returns (address)',
  'function WETH9() view returns (address)',
];

/* Корень целого числа без плавающей точки: нужен для sqrtPriceX96. */
function isqrt(n) {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/* Ключ принимаем и с 0x, и без: нужно ровно 64 hex-символа. */
function normKey(s) {
  const h = String(s || '').trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(h) ? '0x' + h : null;
}

/* Ключи: окружение или закрытый файл. Значения не печатаются. */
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

const fmt = (wei) => ethers.formatUnits(wei, 18);

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const network = await provider.getNetwork();
  if (network.chainId !== 8453n) die(`RPC отвечает chainId ${network.chainId}, нужен 8453 (Base)`);

  const wagtAddr = ethers.getAddress(record.contracts.WrappedAGT);
  const wagt = new ethers.Contract(wagtAddr, WAGT_ABI, provider);
  const factory = new ethers.Contract(FACTORY, FACTORY_ABI, provider);
  const npm = new ethers.Contract(NPM, NPM_ABI, provider);

  /* Адреса Uniswap сверяем с самой цепью, а не с памятью. */
  const [npmFactory, npmWeth] = await Promise.all([npm.factory(), npm.WETH9()]);
  if (ethers.getAddress(npmFactory) !== ethers.getAddress(FACTORY)) die(`NPM.factory() = ${npmFactory}, а не ${FACTORY}`);
  if (ethers.getAddress(npmWeth) !== ethers.getAddress(WETH)) die(`NPM.WETH9() = ${npmWeth}, а не ${WETH}`);

  /* Порядок токенов в пуле задаёт адрес, не мы. */
  const [token0, token1] = [WETH, wagtAddr]
    .map((a) => ethers.getAddress(a))
    .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  if (token0 !== ethers.getAddress(WETH)) die('ожидался token0 = WETH; проверь адреса');

  const spacing = Number(await factory.feeAmountTickSpacing(fee));
  if (!spacing) die(`в Uniswap нет пулов с комиссией ${fee}`);
  /* Границы диапазона кратны шагу цены и не выходят за ±887272. */
  const tickLower = Math.ceil(-887272 / spacing) * spacing;
  const tickUpper = Math.floor(887272 / spacing) * spacing;

  /* Цена пула = token1 (wAGT) за один token0 (WETH), в сырых единицах.
     sqrtPriceX96 = sqrt(wagtWei / ethWei) * 2^96 — считаем в целых числах. */
  const sqrtPriceX96 = isqrt((WAGT_IN << 192n) / ETH_IN);
  const priceOfWagtInEth = Number(ETH_IN) / Number(WAGT_IN);

  log(`сеть:        Base chainId ${network.chainId}, комиссия пула ${fee / 10000}%`);
  log(`токен:       ${wagtAddr} wAGT, всего ${fmt(await wagt.totalSupply())}`);
  log(`пара:        WETH/wAGT, шаг цены ${spacing}, диапазон ${tickLower}…${tickUpper}`);
  log(`в пул:       ${fmt(ETH_IN)} ETH и ${fmt(WAGT_IN)} wAGT`);
  log(`цена:        1 wAGT = ${priceOfWagtInEth} ETH (1 ETH = ${(1 / priceOfWagtInEth).toLocaleString('en-US')} wAGT)`);
  log(`sqrtPriceX96: ${sqrtPriceX96}`);

  const poolAddr = await factory.getPool(token0, token1, fee);
  const hasPool = poolAddr && poolAddr !== ethers.ZeroAddress;
  log(`пул:         ${hasPool ? poolAddr : 'нет, будет создан'}`);
  if (hasPool) {
    const pool = new ethers.Contract(poolAddr, POOL_ABI, provider);
    const [slot0, liquidity] = await Promise.all([pool.slot0(), pool.liquidity()]);
    log(`состояние:   цена ${slot0.sqrtPriceX96}, ликвидность ${liquidity}`);
    if (liquidity > 0n) {
      log('в пуле уже есть ликвидность: цене задать нельзя, addLiquidity только по диапазону вокруг текущей цены.');
      die('этот пул не пустой — смени параметры или добавляй позицию вручную');
    }
  }

  const keys = loadKeys();
  if (!keys.length) die('ключей нет: BRIDGE_SIGNER_KEYS=0x… или bridge/.signers.env');
  const candidates = keys.map((k) => new ethers.Wallet(k).connect(provider));
  const rows = [];
  for (const w of candidates) {
    rows.push({ w, wagt: await wagt.balanceOf(w.address), eth: await provider.getBalance(w.address) });
  }
  const owner = rows.filter((r) => r.wagt > 0n).sort((a, b) => (a.wagt > b.wagt ? -1 : 1))[0];
  for (const r of rows) log(`ключ ${r.w.address}: ${fmt(r.wagt)} wAGT, ${ethers.formatEther(r.eth)} ETH`);
  if (!owner) die('ни на одном ключе нет wAGT');
  if (owner.wagt < WAGT_IN) die(`на ${owner.w.address} только ${fmt(owner.wagt)} wAGT, нужно ${fmt(WAGT_IN)}`);
  if (owner.eth <= ETH_IN) die(`на ${owner.w.address} ${ethers.formatEther(owner.eth)} ETH: не хватит на пул ${fmt(ETH_IN)} и газ`);

  const allowance = await wagt.allowance(owner.w.address, NPM);
  log(`разрешение:  ${fmt(allowance)} wAGT на позицию (нужно ${fmt(WAGT_IN)})`);

  if (!EXECUTE) {
    log('\nэто проверка: транзакций нет. Добавь --execute, чтобы создать пул.');
    return;
  }

  const wagtAsOwner = wagt.connect(owner.w);
  const factoryAsOwner = factory.connect(owner.w);
  const npmAsOwner = npm.connect(owner.w);

  if (!hasPool) {
    const tx = await factoryAsOwner.createPool(token0, token1, fee);
    log(`\ncreatePool: ${tx.hash}`);
    await tx.wait();
    const created = await factory.getPool(token0, token1, fee);
    log(`пул создан: ${created}`);
  }
  const poolAddrNow = ethers.getAddress(await factory.getPool(token0, token1, fee));
  const pool = new ethers.Contract(poolAddrNow, POOL_ABI, owner.w);
  const slot0 = await pool.slot0();
  if (slot0.sqrtPriceX96 === 0n) {
    const tx = await pool.initialize(sqrtPriceX96);
    log(`initialize: ${tx.hash}`);
    await tx.wait();
    log(`цена задана: sqrtPriceX96 ${(await pool.slot0()).sqrtPriceX96}`);
  } else if (slot0.sqrtPriceX96 !== sqrtPriceX96) {
    die(`пул уже инициализирован с ценой ${slot0.sqrtPriceX96}, а нужна ${sqrtPriceX96}`);
  }

  if (allowance < WAGT_IN) {
    const tx = await wagtAsOwner.approve(NPM, WAGT_IN);
    log(`approve:    ${tx.hash}`);
    await tx.wait();
  }

  const params = {
    token0, token1, fee, tickLower, tickUpper,
    amount0Desired: ETH_IN, amount1Desired: WAGT_IN,
    amount0Min: 0, amount1Min: 0,
    recipient: owner.w.address,
    deadline: Math.floor(Date.now() / 1000) + 1200,
  };
  const [tokenId, liquidity] = await npm.connect(owner.w).mint.staticCall(params, { value: ETH_IN });
  log(`\nпроверка mint прошла: tokenId ${tokenId}, ликвидность ${liquidity}`);

  const sent = await npmAsOwner.mint(params, { value: ETH_IN });
  log(`mint:       ${sent.hash}`);
  const rc = await sent.wait();
  log(`подтверждено в блоке ${rc.blockNumber}, газ ${rc.gasUsed}`);

  const [liq, slot0After] = await Promise.all([pool.liquidity(), pool.slot0()]);
  log(`итог: пул ${poolAddrNow}, ликвидность ${liq}, цена ${slot0After.sqrtPriceX96}`);

  /* Запись в журнал деплоя: адрес пула и параметры первого входа. */
  const fresh = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
  fresh.pools = Array.isArray(fresh.pools) ? fresh.pools : [];
  fresh.pools.push({
    dex: 'Uniswap V3', pool: poolAddrNow, token0: 'WETH', token1: 'wAGT', fee,
    sqrtPriceX96: sqrtPriceX96.toString(),
    priceOneWagtInEth: priceOfWagtInEth,
    seededEth: ethText, seededWagt: wagtText,
    tokenId: tokenId.toString(), liquidity: liq.toString(),
    tx: sent.hash, at: new Date().toISOString(),
  });
  fs.writeFileSync(deployFile, JSON.stringify(fresh, null, 2) + '\n');
  log(`запись добавлена в ${path.relative(process.cwd(), deployFile)}`);
}

main().catch((e) => die(e.shortMessage || e.message));
