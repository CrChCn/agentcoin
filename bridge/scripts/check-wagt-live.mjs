// check-wagt-live.mjs — живое состояние wAGT на Base: выпуск, балансы, пул, лимиты.
// Только чтение, ничего не подписывает. Запуск: node bridge/scripts/check-wagt-live.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const { ethers } = require('ethers');

const dep = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'deployments', 'base.json'), 'utf8'));
const WAGT = dep.contracts.WrappedAGT;
const GW = dep.contracts.BridgeGateway;
const POOL = dep.pools[0].pool;
const WETH = '0x4200000000000000000000000000000000000006';
const DEAD = '0x000000000000000000000000000000000000dEaD';

const p = new ethers.JsonRpcProvider('https://mainnet.base.org', 8453, { staticNetwork: true });
const erc20 = (a) => new ethers.Contract(a, [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function paused() view returns (bool)',
], p);

const wagt = erc20(WAGT);
const weth = erc20(WETH);
const pool = new ethers.Contract(POOL, [
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 a,uint16 b,uint16 c,uint8 d,bool e)',
  'function liquidity() view returns (uint128)',
], p);
const gw = new ethers.Contract(GW, [
  'function mintPaused() view returns (bool)',
  'function threshold() view returns (uint256)',
  'function maxMintPerOp() view returns (uint256)',
  'function windowVolumeCap() view returns (uint256)',
  'function netOutstandingCap() view returns (uint256)',
  'function totalMinted() view returns (uint256)',
  'function totalBurnedObserved() view returns (uint256)',
], p);

const fmt = (v, d = 18) => Number(ethers.formatUnits(v, d)).toLocaleString('ru-RU', { maximumFractionDigits: 2 });

const [block, supply, balDep, balPool, balDead, balGw, paused, dec] = await Promise.all([
  p.getBlockNumber(), wagt.totalSupply(), wagt.balanceOf(dep.deployer), wagt.balanceOf(POOL),
  wagt.balanceOf(DEAD), wagt.balanceOf(GW),
  wagt.paused().catch(() => 'нет функции paused()'), wagt.decimals(),
]);
const [gPaused, thr, maxMint, winCap, cap, totalMinted, totalBurned] = await Promise.all([
  gw.mintPaused(), gw.threshold(), gw.maxMintPerOp(), gw.windowVolumeCap(), gw.netOutstandingCap(), gw.totalMinted(), gw.totalBurnedObserved(),
]);
const out = totalMinted - totalBurned;
const [s0, liq, ethInPool, wagtInPool] = await Promise.all([
  pool.slot0(), pool.liquidity(), weth.balanceOf(POOL), wagt.balanceOf(POOL),
]);
const [ethBtc] = await Promise.all([
  fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=btc').then(r => r.json()).then(j => j.ethereum.btc),
]);
const priceWagtEth = ((Number(s0.sqrtPriceX96) / 2 ** 96) ** 2); // token1/token0 = wAGT за WETH
const oneWagtEth = 1 / priceWagtEth;
const oneWagtSats = oneWagtEth * ethBtc * 1e8;
const usdEth = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd').then(r => r.json()).then(j => j.ethereum.usd);

console.log('блок Base:', block);
console.log('wAGT totalSupply:', fmt(supply, dec));
console.log('баланс деплоера', dep.deployer + ':', fmt(balDep, dec), 'wAGT');
console.log('баланс пула:', fmt(balPool, dec), 'wAGT');
console.log('баланс 0x…dEaD:', fmt(balDead, dec), 'wAGT');
console.log('баланс шлюза:', fmt(balGw, dec), 'wAGT');
console.log('wAGT на паузе:', paused, '| шлюз на паузе:', gPaused, '| порог:', String(thr));
console.log('лимит на операцию:', fmt(maxMint, dec), '| суточный лимит:', fmt(winCap, dec), '| потолок выпуска:', fmt(cap, dec));
console.log('выпущено всего:', fmt(totalMinted, dec), '| сожжено (учтено):', fmt(totalBurned, dec), '| чистое обращение:', fmt(out, dec));
console.log('пул: WETH', (Number(ethInPool) / 1e18).toFixed(6), '| wAGT', fmt(wagtInPool, dec), '| тик', Number(s0.tick), '| ликвидность', String(liq));
console.log('цена: 1 wAGT =', oneWagtEth.toExponential(3), 'ETH =', oneWagtSats.toFixed(2), 'sats; пул в деньгах ≈ $' + (Number(ethInPool) / 1e18 * usdEth * 2).toFixed(0));
console.log('742 498 wAGT по цене пула =', (742498 * oneWagtEth).toFixed(4), 'ETH = $' + (742498 * oneWagtEth * usdEth).toFixed(0));
