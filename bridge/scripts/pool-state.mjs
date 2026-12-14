// pool-state.mjs — состояние пула wAGT/WETH на Base: резерв, цена, ликвидность и доля заблокированной.
// Только чтение, без ключей. Запуск: node bridge/scripts/pool-state.mjs
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const record = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'deployments', 'base.json'), 'utf8'));
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';

const WETH = '0x4200000000000000000000000000000000000006';
const NPM = '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const Q96 = 1n << 96n;

const poolEntry = (record.pools || []).find((p) => p.pool);
if (!poolEntry) {
  console.error('error: в deployments/base.json нет пула');
  process.exit(1);
}
const POOL = ethers.getAddress(poolEntry.pool);
const WAGT = ethers.getAddress(record.contracts.WrappedAGT);

const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)'];
const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)',
  'function liquidity() view returns (uint128)',
];
const NPM_ABI = [
  'function ownerOf(uint256) view returns (address)',
  'function positions(uint256) view returns (uint96 nonce,address operator,address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256 feeGrowthInside0LastX128,uint256 feeGrowthInside1LastX128,uint128 tokensOwed0,uint128 tokensOwed1)',
];

const provider = new ethers.JsonRpcProvider(RPC);
const pool = new ethers.Contract(POOL, POOL_ABI, provider);
const npm = new ethers.Contract(NPM, NPM_ABI, provider);
const weth = new ethers.Contract(WETH, ERC20, provider);
const wagt = new ethers.Contract(WAGT, ERC20, provider);

const [slot0, activeLiquidity, wethBal, wagtBal] = await Promise.all([
  pool.slot0(),
  pool.liquidity(),
  weth.balanceOf(POOL),
  wagt.balanceOf(POOL),
]);

/* Цена из sqrtPriceX96. token0 = WETH, token1 = wAGT, поэтому (sqrtP/2^96)^2 = wAGT за 1 WETH.
   Считаем целыми, без плавающей точки; цену wAGT в ETH берём обратной. */
const sqrtP = BigInt(slot0.sqrtPriceX96);
const wagtPerEth = Number((sqrtP * sqrtP * 10n ** 18n) / (Q96 * Q96)) / 1e18;
const priceWagtInEth = 1 / wagtPerEth;

const ethPrice = await (async () => {
  try {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/base/tokens/${WETH}`, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    return Number(j?.data?.attributes?.price_usd) || null;
  } catch { return null; }
})();

const ids = new Set();
for (const l of poolEntry.locks || []) ids.add(String(l.tokenId));
if (poolEntry.tokenId) ids.add(String(poolEntry.tokenId));
for (const a of poolEntry.adds || []) if (a.tokenId) ids.add(String(a.tokenId));

const lockedOwners = new Set([DEAD.toLowerCase(), WAGT.toLowerCase()]);
let lockedLiq = 0n;
const rows = [];
for (const id of ids) {
  try {
    const [owner, pos] = await Promise.all([npm.ownerOf(id), npm.positions(id)]);
    const liquid = BigInt(pos.liquidity);
    const locked = lockedOwners.has(String(owner).toLowerCase());
    if (locked) lockedLiq += liquid;
    rows.push({ id, owner, liquid: liquid.toString(), locked, tickLower: Number(pos.tickLower), tickUpper: Number(pos.tickUpper) });
  } catch { /* позиция могла быть сожжена как NFT — тогда её нет в ownerOf */ }
}

const share = activeLiquidity > 0n ? (Number(lockedLiq) / Number(activeLiquidity)) * 100 : 0;
const reserveUsd = ethPrice ? (Number(ethers.formatEther(wethBal)) + Number(ethers.formatEther(wagtBal)) * priceWagtInEth) * ethPrice : null;

const out = {
  pool: POOL,
  tick: Number(slot0.tick),
  priceWagtInEth,
  priceUsd: ethPrice ? priceWagtInEth * ethPrice : null,
  ethInWagt: wagtPerEth,
  reserveWeth: ethers.formatEther(wethBal),
  reserveWagt: ethers.formatEther(wagtBal),
  reserveUsd,
  liquidity: activeLiquidity.toString(),
  lockedLiquidity: lockedLiq.toString(),
  lockedSharePct: Number(share.toFixed(2)),
  positions: rows,
};
console.log(JSON.stringify(out, null, 1));
