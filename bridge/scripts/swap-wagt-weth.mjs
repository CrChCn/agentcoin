// swap-wagt-weth.mjs — малый реальный обмен wAGT → WETH в пуле Uniswap V3 на Base.
// Нужен, чтобы у пула был поток в две стороны: покупки и продажи.
// Ключ берётся из bridge/.admin.env или bridge/.signers.env, в чат не печатается.
// Запуск: node bridge/scripts/swap-wagt-weth.mjs [wagt]
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const { ethers } = require('ethers');

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
const WETH = '0x4200000000000000000000000000000000000006';
const WAGT = '0x4B47F96fD107434c5d047abF92373d1Ae26462E0';
const POOL = '0xB311c8A7cfEC8898aCF8E30522338676fB91989f';
const ROUTER = '0x2626664c2603336E57B271c5C0b26F421741e481'; // SwapRouter02, Base
const FEE = 3000;
const DEPLOYER = '0xfac3b53E3529F0269D8fE6f820035C68Ce896333';

const amountIn = ethers.parseEther(process.argv[2] || '200');
const p = new ethers.JsonRpcProvider('https://mainnet.base.org', 8453, { staticNetwork: true });
const die = (m) => {
  console.error('СТОП:', m);
  process.exit(1);
};

function findDeployerKey() {
  const candidates = [];
  for (const f of ['.admin.env', '.signers.env']) {
    const p2 = join(BASE, f);
    if (!existsSync(p2)) continue;
    for (const line of readFileSync(p2, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^[A-Z_]+=(.*)$/);
      if (!m) continue;
      for (const part of m[1].split(',')) {
        const k = part.trim().replace(/^"|"$/g, '');
        if (/^(0x)?[0-9a-fA-F]{64}$/.test(k)) candidates.push(k.startsWith('0x') ? k : '0x' + k);
      }
    }
  }
  for (const k of candidates) {
    if (new ethers.Wallet(k).address.toLowerCase() === DEPLOYER.toLowerCase()) return k;
  }
  return null;
}

const key = findDeployerKey();
if (!key) die('в .admin.env и .signers.env нет ключа деплоера');
const wallet = new ethers.Wallet(key, p);

const pool = new ethers.Contract(POOL, [
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)',
], p);
const wagt = new ethers.Contract(WAGT, [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
], wallet);
const router = new ethers.Contract(ROUTER, [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)',
], wallet);

const [balEth, balWagt, wethBal, s0] = await Promise.all([
  p.getBalance(wallet.address),
  wagt.balanceOf(wallet.address),
  new ethers.Contract(WETH, ['function balanceOf(address) view returns (uint256)'], p).balanceOf(wallet.address),
  pool.slot0(),
]);
if (balWagt < amountIn) die(`на ${wallet.address} ${ethers.formatEther(balWagt)} wAGT, нужно ${ethers.formatEther(amountIn)}`);

// token0 = WETH, token1 = wAGT: (sqrtPriceX96/2^96)^2 — это wAGT за 1 WETH.
const wagtPerEth = (Number(s0.sqrtPriceX96) / 2 ** 96) ** 2;
const priceEthPerWagt = 1 / wagtPerEth;
const expected = Number(ethers.formatEther(amountIn)) * priceEthPerWagt;
const minOut = ethers.parseEther((expected * 0.95).toFixed(18));

console.log('деплоер:', wallet.address);
console.log('ETH на газ:', ethers.formatEther(balEth));
console.log('wAGT на кошельке:', ethers.formatEther(balWagt));
console.log('цена до:', priceEthPerWagt.toExponential(4), 'ETH за 1 wAGT');
console.log('план: продать', ethers.formatEther(amountIn), 'wAGT → ожидаем', expected.toFixed(6), 'ETH, минимум', ethers.formatEther(minOut));
if (balEth < ethers.parseEther('0.00002')) die('мало ETH на газ');

const tx1 = await wagt.approve(ROUTER, amountIn);
console.log('1) approve wAGT:', tx1.hash);
await tx1.wait();

const tx2 = await router.exactInputSingle({
  tokenIn: WAGT,
  tokenOut: WETH,
  fee: FEE,
  recipient: wallet.address,
  amountIn,
  amountOutMinimum: minOut,
  sqrtPriceLimitX96: 0,
}, { gasLimit: 400000n });
console.log('2) обмен:', tx2.hash);
const rc = await tx2.wait();
console.log('   статус:', rc.status, '| газ:', rc.gasUsed.toString(), '| блок:', rc.blockNumber);

const [wethAfter, s1] = await Promise.all([
  new ethers.Contract(WETH, ['function balanceOf(address) view returns (uint256)'], p).balanceOf(wallet.address),
  pool.slot0(),
]);
const price2 = 1 / (Number(s1.sqrtPriceX96) / 2 ** 96) ** 2;
console.log('получено WETH:', ethers.formatEther(wethAfter - wethBal));
console.log('цена после:', price2.toExponential(4), 'ETH за 1 wAGT | тик', Number(s1.tick));
console.log('https://dexscreener.com/base/' + POOL);
