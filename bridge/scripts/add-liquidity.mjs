#!/usr/bin/env node
/* ============================================================
   add-liquidity.mjs — пул wAGT/WETH в Uniswap V3 на Base.

   Два режима, по состоянию пула:
     пула нет или он пуст — создаёт пул, задаёт цену из --eth и --wagt,
                             кладёт позицию на весь диапазон;
     в пуле есть ликвидность — добавляет позицию вокруг текущей цены
                             на --eth, wAGT считает сам по этой цене.

   Что делает по шагам:
     1) читает состояние Base: ETH и wAGT у владельца ключа, состояние пула;
     2) считает цену (режим создания) или ликвидность (режим добавления);
     3) createPool + initialize — только если пула нет;
     4) approve wAGT на NonfungiblePositionManager;
     5) mint позиции, ETH уходит как value;
     6) записывает вход в bridge/deployments/base.json.

   Режимы:
     без --execute — только проверка и план, транзакций нет;
     --execute     — реальные транзакции в Base mainnet.

   Переменные и флаги:
     POOL_ETH    сколько ETH вложить (по умолчанию 0.005)
     POOL_WAGT   сколько wAGT вложить при создании пула (по умолчанию 5000)
     POOL_FEE    комиссия пула в сотых долях bip (3000 = 0.3%)
     POOL_SPAN   ширина диапазона при добавлении, % от цены (по умолчанию 10)
     POOL_TO     кому уйдёт позиция: адрес или слово dead (сжигание). По умолчанию — владелец ключа
     BASE_RPC_URL, BRIDGE_DEPLOYMENT — как у mint-base.mjs
     BRIDGE_SIGNER_KEYS или bridge/.signers.env — ключ владельца wAGT

   Примеры:
     node bridge/scripts/add-liquidity.mjs --check
     node bridge/scripts/add-liquidity.mjs --eth 0.0045 --span 10 --execute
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
const Q96 = 1n << 96n;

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

const ethText = String(arg('eth', process.env.POOL_ETH || '0.005'));
const wagtText = String(arg('wagt', process.env.POOL_WAGT || '5000'));
const spanPct = Number(arg('span', process.env.POOL_SPAN || '10'));
const toArg = String(arg('to', process.env.POOL_TO || ''));
const DEAD = '0x000000000000000000000000000000000000dEaD';
const recipientArg = toArg === 'dead' ? DEAD : toArg ? ethers.getAddress(toArg) : null;
const fee = Number(arg('fee', process.env.POOL_FEE || '3000'));
if (!/^\d+(\.\d{1,18})?$/.test(ethText)) die(`--eth «${ethText}»: нужно число`);
if (!/^\d+(\.\d{1,18})?$/.test(wagtText)) die(`--wagt «${wagtText}»: нужно число`);
if (!Number.isInteger(fee) || fee <= 0) die('--fee: целое число (3000 = 0.3%)');
if (!(spanPct > 0 && spanPct < 100)) die('--span: от 0 до 100, в процентах');

const ETH_IN = ethers.parseEther(ethText);
if (ETH_IN <= 0n) die('сумма ETH должна быть больше нуля');
const WAGT_SEED = ethers.parseUnits(wagtText, 18);

const WAGT_ABI = [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
];
const FACTORY_ABI = [
  'function getPool(address,address,uint24) view returns (address)',
  'function createPool(address,address,uint24) returns (address)',
  'function feeAmountTickSpacing(uint24) view returns (int24)',
];
const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)',
  'function liquidity() view returns (uint128)',
  'function initialize(uint160)',
];
const NPM_ABI = [
  'function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)',
  'function refundETH() payable',
  'function factory() view returns (address)',
  'function WETH9() view returns (address)',
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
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

/* sqrt(1.0001^tick) * 2^96 — та же шкала, что у цены пула. */
function sqrtAtTick(tick) {
  const s = Math.sqrt(Math.pow(1.0001, tick));
  return BigInt(Math.floor(s * 2 ** 96));
}

const fmt = (wei) => ethers.formatUnits(wei, 18);
const group = (n, digits = 2) =>
  n.toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits });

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

/* Сколько ETH нужно, чтобы сдвинуть цену на buyEth при ликвидности L (оценка). */
function priceAfterBuy(ethWei, L) {
  const s0 = Number(Q96) / 1; // шкала не важна: считаем в долях sqrt-цены
  return { s0 };
}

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
  const [token0, token1] = [ethers.getAddress(WETH), wagtAddr].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  if (token0 !== ethers.getAddress(WETH)) die('ожидался token0 = WETH; проверь адреса');

  const spacing = Number(await factory.feeAmountTickSpacing(fee));
  if (!spacing) die(`в Uniswap нет пулов с комиссией ${fee}`);

  const poolAddr = await factory.getPool(token0, token1, fee);
  const hasPool = poolAddr && poolAddr !== ethers.ZeroAddress;
  let pool = null;
  let slot0 = null;
  let poolLiquidity = 0n;
  if (hasPool) {
    pool = new ethers.Contract(poolAddr, POOL_ABI, provider);
    [slot0, poolLiquidity] = await Promise.all([pool.slot0(), pool.liquidity()]);
  }
  const adding = hasPool && poolLiquidity > 0n;

  log(`сеть:        Base chainId ${network.chainId}, комиссия пула ${fee / 10000}%`);
  log(`токен:       ${wagtAddr} wAGT, всего ${fmt(await wagt.totalSupply())}`);
  log(`пул:         ${hasPool ? poolAddr : 'нет, будет создан'}`);

  /* Итог: цена, диапазон, суммы. */
  let sqrtPriceX96, tickLower, tickUpper, amount0, amount1, mode;

  if (!adding) {
    mode = 'создание пула';
    amount0 = ETH_IN;
    amount1 = WAGT_SEED;
    if (hasPool) die(`пул ${poolAddr} уже создан, но пуст (цена ${slot0.sqrtPriceX96}). Запусти с --span, чтобы войти вокруг цены`);
    /* sqrtPriceX96 = sqrt(wagtWei / ethWei) * 2^96 — целые числа, без плавающей точки. */
    sqrtPriceX96 = isqrt((amount1 << 192n) / amount0);
    tickLower = Math.ceil(-887272 / spacing) * spacing;
    tickUpper = Math.floor(887272 / spacing) * spacing;
  } else {
    mode = 'добавление к цене';
    sqrtPriceX96 = BigInt(slot0.sqrtPriceX96);
    const tick = Number(slot0.tick);
    const spanTicks = Math.round(Math.log(1 + spanPct / 100) / Math.log(1.0001));
    tickLower = Math.floor((tick - spanTicks) / spacing) * spacing;
    tickUpper = Math.ceil((tick + spanTicks) / spacing) * spacing;
    const sqrtL = sqrtAtTick(tickLower);
    const sqrtU = sqrtAtTick(tickUpper);
    if (sqrtPriceX96 <= sqrtL || sqrtPriceX96 >= sqrtU) die('текущая цена вне диапазона: увеличь --span');
    /* L из суммы ETH: amount0 = L*(sqrtU-sqrtP)/(sqrtP*sqrtU). */
    const L = (ETH_IN * sqrtPriceX96 * sqrtU) / ((sqrtU - sqrtPriceX96) * Q96);
    /* Вторая сторона по той же цене: amount1 = L*(sqrtP-sqrtL)/2^96. */
    const amount1Raw = (L * (sqrtPriceX96 - sqrtL)) / Q96;
    amount0 = ETH_IN;
    amount1 = amount1Raw + amount1Raw / 100n; /* +1% запас: лишнее останется в кошельке */
  }

  const priceWagtPerEth = Number((sqrtPriceX96 * sqrtPriceX96 * 10n ** 18n) / (Q96 * Q96)) / 1e18;
  const ethPerWagt = 1 / priceWagtPerEth;

  log(`действие:    ${mode}`);
  log(`цена:        1 wAGT = ${ethPerWagt.toExponential(6)} ETH, 1 ETH = ${group(priceWagtPerEth, 0)} wAGT`);
  log(`диапазон:    ${tickLower}…${tickUpper} (шаг ${spacing}), это ${spanPct}% вокруг цены`);
  log(`вложение:    ${fmt(amount0)} ETH и ${fmt(amount1)} wAGT`);
  log(`sqrtPriceX96 ${sqrtPriceX96}`);

  const keys = loadKeys();
  if (!keys.length) die('ключей нет: BRIDGE_SIGNER_KEYS=0x… или bridge/.signers.env');
  const rows = [];
  for (const k of keys) {
    const w = new ethers.Wallet(k).connect(provider);
    rows.push({ w, wagt: await wagt.balanceOf(w.address), eth: await provider.getBalance(w.address) });
  }
  const owner = rows.filter((r) => r.wagt > 0n).sort((a, b) => (a.wagt > b.wagt ? -1 : 1))[0];
  for (const r of rows) log(`ключ ${r.w.address}: ${fmt(r.wagt)} wAGT, ${ethers.formatEther(r.eth)} ETH`);
  if (!owner) die('ни на одном ключе нет wAGT');
  if (owner.wagt < amount1) die(`на ${owner.w.address} ${fmt(owner.wagt)} wAGT, нужно ${fmt(amount1)}`);
  if (owner.eth <= amount0) die(`на ${owner.w.address} ${ethers.formatEther(owner.eth)} ETH: не хватит на ${fmt(amount0)} и газ`);

  /* Оценка глубины после входа: как двигает цену покупка на 0.001…0.01 ETH.
     Считаем весь пул: ликвидность, которая уже в пуле, плюс новая позиция.
     Новая позиция даёт L из сторон wAGT: L = amount1 / (sqrtP - sqrtLower).
     Когда цена выйдет за её нижний тик, работает только ликвидность пула. */
  try {
    const sqrtP = Number(sqrtPriceX96) / Number(Q96);
    const sqrtLp = Number(sqrtAtTick(tickLower)) / Number(Q96);
    const lNew = Number(amount1) / (sqrtP - sqrtLp);
    const lPool = Number(poolLiquidity);
    const lTotal = lPool + lNew;
    if (!(lTotal > 0) || !(lNew > 0)) throw new Error('ликвидность нулевая');
    const invP = 1 / sqrtP;
    const invLp = 1 / sqrtLp;
    /* Сколько ETH уводит цену на нижнюю границу новой позиции. */
    const dxToEdge = Math.max(0, (invLp - invP) * lTotal);
    const move = (dx) => {
      const x = dx <= dxToEdge || !(lPool > 0) ? invP + dx / lTotal : invLp + (dx - dxToEdge) / lPool;
      return ((1 / x) ** 2) / (sqrtP * sqrtP);
    };
    log('\nглубина после входа (покупка wAGT за ETH, рост цены wAGT):');
    log(`  ликвидность: пул ${group(lPool, 0)} + позиция ${group(lNew, 0)} = ${group(lTotal, 0)}`);
    for (const buy of [0.001, 0.005, 0.01]) {
      const dx = buy * 1e18;
      if (lPool <= 0 && dx > dxToEdge) { log(`  ${buy} ETH: упирается в границу диапазона`); continue; }
      const p = move(dx);
      log(`  ${buy} ETH: цена +${group((1 / p - 1) * 100, 1)}%`);
    }
  } catch { /* оценка не критична */ }

  const allowance = await wagt.allowance(owner.w.address, NPM);
  log(`\nразрешение:  ${fmt(allowance)} wAGT на позицию (нужно ${fmt(amount1)})`);

  if (!EXECUTE) {
    log('это проверка: транзакций нет. Добавь --execute, чтобы выполнить.');
    return;
  }

  const wagtAsOwner = wagt.connect(owner.w);
  if (!hasPool) {
    const tx = await factory.connect(owner.w).createPool(token0, token1, fee);
    log(`\ncreatePool: ${tx.hash}`);
    await tx.wait();
    log(`пул создан: ${await factory.getPool(token0, token1, fee)}`);
    pool = new ethers.Contract(await factory.getPool(token0, token1, fee), POOL_ABI, owner.w);
  }
  if ((await pool.slot0()).sqrtPriceX96 === 0n) {
    const tx = await pool.connect(owner.w).initialize(sqrtPriceX96);
    log(`initialize: ${tx.hash}`);
    await tx.wait();
    log(`цена задана: ${(await pool.slot0()).sqrtPriceX96}`);
  }

  if (allowance < amount1) {
    const tx = await wagtAsOwner.approve(NPM, amount1);
    log(`approve:    ${tx.hash}`);
    await tx.wait();
  }

  const params = {
    token0, token1, fee, tickLower, tickUpper,
    amount0Desired: amount0, amount1Desired: amount1,
    /* Позиция возьмёт часть запаса (у amount1 он +1%), поэтому минимум считаем от точной суммы. */
    amount0Min: (amount0 * 995n) / 1000n, amount1Min: ((amount1 * 100n) / 101n * 995n) / 1000n,
    recipient: recipientArg || owner.w.address,
    deadline: Math.floor(Date.now() / 1000) + 1200,
  };
  const [tokenId] = await npm.connect(owner.w).mint.staticCall(params, { value: amount0 });
  log(`\nпозиция уйдёт на ${recipientArg || owner.w.address}`);
  log(`проверка mint прошла: tokenId ${tokenId}`);

  const sent = await npm.connect(owner.w).mint(params, { value: amount0 });
  log(`mint:       ${sent.hash}`);
  const rc = await sent.wait();
  log(`подтверждено в блоке ${rc.blockNumber}, газ ${rc.gasUsed}`);

  /* Суммы берём из чека: mint может взять меньше, чем просили (запас +1%). */
  let minted0 = amount0;
  let minted1 = amount1;
  for (const entry of rc.logs) {
    if (ethers.getAddress(entry.address) !== ethers.getAddress(NPM)) continue;
    let parsed = null;
    try {
      parsed = npm.interface.parseLog({ topics: [...entry.topics], data: entry.data });
    } catch { continue; }
    if (parsed && parsed.name === 'IncreaseLiquidity') {
      minted0 = parsed.args.amount0;
      minted1 = parsed.args.amount1;
    }
  }
  log(`вложено по чеку: ${fmt(minted0)} ETH и ${fmt(minted1)} wAGT (просили ${fmt(amount0)} и ${fmt(amount1)})`);

  const poolAddrNow = ethers.getAddress(await factory.getPool(token0, token1, fee));
  const fresh = new ethers.Contract(poolAddrNow, POOL_ABI, provider);
  const [liq, after] = await Promise.all([fresh.liquidity(), fresh.slot0()]);
  log(`итог: ликвидность ${liq}, цена ${after.sqrtPriceX96}`);

  const doc = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
  doc.pools = Array.isArray(doc.pools) ? doc.pools : [];
  let entry = doc.pools.find((p) => p.pool === poolAddrNow);
  if (!entry) {
    entry = { dex: 'Uniswap V3', pool: poolAddrNow, token0: 'WETH', token1: 'wAGT', fee, adds: [] };
    doc.pools.push(entry);
  }
  entry.adds = Array.isArray(entry.adds) ? entry.adds : [];
  entry.adds.push({
    eth: fmt(minted0), wagt: fmt(minted1),
    tickLower, tickUpper, tokenId: tokenId.toString(),
    recipient: recipientArg || owner.w.address,
    sqrtPriceX96: sqrtPriceX96.toString(),
    tx: sent.hash, at: new Date().toISOString(),
  });
  fs.writeFileSync(deployFile, JSON.stringify(doc, null, 2) + '\n');
  log(`запись добавлена в ${path.relative(process.cwd(), deployFile)}`);
}

main().catch((e) => die(e.shortMessage || e.message));
