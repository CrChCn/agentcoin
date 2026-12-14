// swap-weth-wagt.mjs — малый реальный обмен WETH → wAGT в пуле Uniswap V3 на Base.
// Ключ берётся из bridge/.admin.env (DEPLOYER_KEY), в чат не печатается.
// Запуск: node bridge/scripts/swap-weth-wagt.mjs [эфир] [мин. wAGT]
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const { ethers } = require('ethers');

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = Object.fromEntries(
  readFileSync(join(BASE, '.admin.env'), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].trim()]),
);

const WETH = '0x4200000000000000000000000000000000000006';
const WAGT = '0x4B47F96fD107434c5d047abF92373d1Ae26462E0';
const POOL = '0xB311c8A7cfEC8898aCF8E30522338676fB91989f';
const ROUTER = '0x2626664c2603336E57B271c5C0b26F421741e481'; // SwapRouter02, Base
const FEE = 3000;
const DEPLOYER = '0xfac3b53E3529F0269D8fE6f820035C68Ce896333';

const ethIn = process.argv[2] || '0.0002';

const p = new ethers.JsonRpcProvider('https://mainnet.base.org', 8453, { staticNetwork: true });

const die = (m) => { console.error('СТОП:', m); process.exit(1); };

// Ключ деплоера ищем во всех локальных файлах ключей: берём тот, чей адрес совпал.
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
    const w = new ethers.Wallet(k);
    if (w.address.toLowerCase() === DEPLOYER.toLowerCase()) return k;
  }
  return null;
}

const ikey = findDeployerKey();
if (!ikey) die('в .admin.env и .signers.env нет ключа деплоера');
const wallet = new ethers.Wallet(ikey, p);

const pool = new ethers.Contract(POOL, [
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)',
], p);
const weth = new ethers.Contract(WETH, [
  'function deposit() payable',
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
], wallet);
const wagt = new ethers.Contract(WAGT, ['function balanceOf(address) view returns (uint256)'], p);
const router = new ethers.Contract(ROUTER, [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)',
], wallet);

const [code, balEth, wagtBefore, s0] = await Promise.all([
  p.getCode(ROUTER), p.getBalance(wallet.address), wagt.balanceOf(wallet.address), pool.slot0(),
]);
if (code === '0x') die('по адресу роутера нет кода');
const priceEthPerWagt = 1 / ((Number(s0.sqrtPriceX96) / 2 ** 96) ** 2);
const amountIn = ethers.parseEther(ethIn);
const expected = Number(ethers.formatEther(amountIn)) / priceEthPerWagt;
const minOut = ethers.parseUnits((expected * 0.95).toFixed(6), 18);

console.log('деплоер:', wallet.address);
console.log('ETH на газ и обмен:', ethers.formatEther(balEth));
console.log('цена до:', priceEthPerWagt.toExponential(4), 'ETH за 1 wAGT');
console.log('план: обменять', ethIn, 'ETH → ожидаем', expected.toFixed(2), 'wAGT, минимум', ethers.formatUnits(minOut, 18));
if (balEth < amountIn + ethers.parseEther('0.00002')) die('мало ETH на газ');

const tx1 = await weth.deposit({ value: amountIn });
console.log('1) WETH.deposit:', tx1.hash);
await tx1.wait();

const tx2 = await weth.approve(ROUTER, amountIn);
console.log('2) approve:', tx2.hash);
await tx2.wait();

const tx3 = await router.exactInputSingle({
  tokenIn: WETH,
  tokenOut: WAGT,
  fee: FEE,
  recipient: wallet.address,
  amountIn,
  amountOutMinimum: minOut,
  sqrtPriceLimitX96: 0,
}, { gasLimit: 400000n });
console.log('3) обмен:', tx3.hash);
const rc = await tx3.wait();
console.log('   статус:', rc.status, '| газ:', rc.gasUsed.toString(), '| блок:', rc.blockNumber);

const [wagtAfter, s1, wethLeft] = await Promise.all([
  wagt.balanceOf(wallet.address), pool.slot0(), weth.balanceOf(wallet.address),
]);
const got = Number(ethers.formatUnits(wagtAfter - wagtBefore, 18));
const price2 = 1 / ((Number(s1.sqrtPriceX96) / 2 ** 96) ** 2);
console.log('получено wAGT:', got.toFixed(6));
console.log('цена после:', price2.toExponential(4), 'ETH за 1 wAGT | тик', Number(s1.tick));
console.log('WETH на кошельке осталось:', ethers.formatEther(wethLeft));
console.log('https://dexscreener.com/base/' + POOL);
