#!/usr/bin/env node
/* ============================================================
   deploy-twagt.mjs — деплой тестового токена WrappedAgentCoinTest (twAGT)
   на Base Sepolia. Ключ берётся только из окружения и не печатается.

   Запуск (по умолчанию Base Sepolia, chainId 84532):
     cd tools/wagt-cycle
     npx hardhat compile                       # если ещё не собрано
     BASE_SEPOLIA_RPC_URL=... DEPLOYER_KEY=0x... \
     TWAGT_MAX_SUPPLY=1000 TWAGT_MAX_MINT=100 \
       node scripts/deploy-twagt.mjs

   Проверка без отправки транзакции:
     ... DRY_RUN=1 node scripts/deploy-twagt.mjs

   Переменные:
     BASE_SEPOLIA_RPC_URL  RPC сети (обязательно)
     DEPLOYER_KEY          приватный ключ деплоера, 0x + 64 hex (обязательно)
     TWAGT_MAX_SUPPLY      потолок выпуска в токенах, по умолчанию 1000
     TWAGT_MAX_MINT        лимит одной операции в токенах, по умолчанию 100
     TWAGT_OPERATOR        адрес оператора, по умолчанию адрес деплоера
     TWAGT_CHAIN_ID        ожидаемый chainId, по умолчанию 84532
     TWAGT_MINT_TOKENS     сколько выпустить сразу после деплоя, по умолчанию 10
     TWAGT_SKIP_MINT       1 = не выпускать токены после деплоя
     DRY_RUN               1 = только расчёт газа, без транзакции

   Скрипт останавливается, если сеть не та, баланса мало или лимит больше
   потолка. Ничего не подписывает вслепую.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JsonRpcProvider,
  Wallet,
  ContractFactory,
  Interface,
  parseUnits,
  formatUnits,
} from 'ethers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ARTIFACT = path.join(
  ROOT,
  'artifacts/contracts/WrappedAgentCoinTest.sol/WrappedAgentCoinTest.json',
);

const EXPLORERS = {
  84532: 'https://sepolia.basescan.org',
  11155111: 'https://sepolia.etherscan.io',
};

function die(msg) {
  console.error(`СТОП: ${msg}`);
  process.exit(1);
}

function env(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v.trim();
}

const rpcUrl = env('BASE_SEPOLIA_RPC_URL');
const key = env('DEPLOYER_KEY');
const chainId = Number(env('TWAGT_CHAIN_ID', '84532'));
const dryRun = env('DRY_RUN', '0') === '1';
const maxSupplyTokens = env('TWAGT_MAX_SUPPLY', '1000');
const maxMintTokens = env('TWAGT_MAX_MINT', '100');
const mintTokens = env('TWAGT_MINT_TOKENS', '10');
const skipMint = env('TWAGT_SKIP_MINT', '0') === '1';

if (!rpcUrl) die('не задан BASE_SEPOLIA_RPC_URL');
if (!key) die('не задан DEPLOYER_KEY');
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) die('DEPLOYER_KEY должен быть 0x и 64 hex-символа');
if (!fs.existsSync(ARTIFACT)) die('нет артефакта, запусти: npx hardhat compile');

let maxSupply;
let maxMintPerOp;
let mintAmount;
try {
  maxSupply = parseUnits(maxSupplyTokens, 18);
  maxMintPerOp = parseUnits(maxMintTokens, 18);
  mintAmount = parseUnits(mintTokens, 18);
} catch {
  die('TWAGT_MAX_SUPPLY, TWAGT_MAX_MINT и TWAGT_MINT_TOKENS должны быть числом токенов, например 1000');
}
if (!skipMint && mintAmount <= 0n) die('TWAGT_MINT_TOKENS должен быть больше нуля');
if (!skipMint && mintAmount > maxMintPerOp) {
  die(`TWAGT_MINT_TOKENS (${mintTokens}) больше лимита одной операции (${maxMintTokens})`);
}
if (maxSupply <= 0n) die('потолок выпуска должен быть больше нуля');
if (maxMintPerOp <= 0n) die('лимит операции должен быть больше нуля');
if (maxMintPerOp > maxSupply) die('лимит операции больше потолка — контракт откажет (bad_op_limit)');

const artifact = JSON.parse(fs.readFileSync(ARTIFACT, 'utf8'));
const provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: false });
const wallet = new Wallet(key, provider);
const operator = env('TWAGT_OPERATOR', wallet.address);

const net = await provider.getNetwork();
if (Number(net.chainId) !== chainId) {
  die(`RPC отдаёт chainId ${net.chainId}, ожидался ${chainId}. Транзакция не отправлена.`);
}

const balance = await provider.getBalance(wallet.address);
const fee = await provider.getFeeData();
const gasPrice = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
const gasEstimate = await provider.estimateGas({
  from: wallet.address,
  data: artifact.bytecode + encodeArgs(),
});
const need = gasEstimate * (gasPrice > 0n ? gasPrice : 1n);
if (balance < need) {
  die(
    `на ${wallet.address} ${formatUnits(balance, 18)} ETH, нужно ≈${formatUnits(need, 18)} ETH на газ`,
  );
}

function encodeArgs() {
  return new Interface(artifact.abi)
    .encodeDeploy([operator, maxSupply, maxMintPerOp])
    .slice(2);
}

console.log('── План деплоя twAGT');
console.log(`  сеть:      chainId ${chainId}`);
console.log(`  RPC:       ${rpcUrl}`);
console.log(`  деплоер:   ${wallet.address}`);
console.log(`  баланс:    ${formatUnits(balance, 18)} ETH`);
console.log(`  оператор:  ${operator}`);
console.log(`  потолок:   ${maxSupplyTokens} токенов`);
console.log(`  лимит оп.: ${maxMintTokens} токенов`);
console.log(`  газ:       оценка ${gasEstimate.toString()}, цена ${gasPrice.toString()} wei`);
console.log(`  стоимость: ≈${formatUnits(need, 18)} ETH`);
const canMint = !skipMint && operator.toLowerCase() === wallet.address.toLowerCase();
if (skipMint) console.log('  минт:      выключен (TWAGT_SKIP_MINT=1)');
else if (canMint) console.log(`  минт:      ${mintTokens} токенов на деплоера после деплоя`);
else console.log(`  минт:      пропуск — оператор ${operator} не деплоер, права минта у него`);

if (dryRun) {
  console.log('DRY_RUN=1: транзакция не отправлена.');
  process.exit(0);
}

const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
const contract = await factory.deploy(operator, maxSupply, maxMintPerOp);
const tx = contract.deploymentTransaction();
console.log(`\nтранзакция: ${tx.hash}`);
await contract.waitForDeployment();

const address = await contract.getAddress();
console.log(`\n✅ адрес контракта: ${address}`);
if (EXPLORERS[chainId]) {
  console.log(`   tx:      ${EXPLORERS[chainId]}/tx/${tx.hash}`);
  console.log(`   адрес:   ${EXPLORERS[chainId]}/address/${address}`);
}

const [name, symbol, decimals, cap, limit, paused, owner, total] = await Promise.all([
  contract.name(),
  contract.symbol(),
  contract.decimals(),
  contract.maxSupply(),
  contract.maxMintPerOp(),
  contract.mintPaused(),
  contract.owner(),
  contract.totalSupply(),
]);

console.log('\n── Чтение из контракта');
console.log(`  name=${name} symbol=${symbol} decimals=${decimals}`);
console.log(`  maxSupply=${cap} maxMintPerOp=${limit}`);
console.log(`  mintPaused=${paused} owner=${owner} totalSupply=${total}`);

const problems = [];
if (symbol !== 'twAGT') problems.push(`символ ${symbol}, ожидался twAGT`);
if (cap !== maxSupply) problems.push('потолок не совпал');
if (limit !== maxMintPerOp) problems.push('лимит операции не совпал');
if (owner.toLowerCase() !== operator.toLowerCase()) problems.push('оператор не совпал');
if (paused !== false) problems.push('минт на паузе');
if (total !== 0n) problems.push('выпуск не ноль');

if (problems.length) {
  console.log('\n❌ Проблемы:');
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
if (canMint) {
  console.log(`\n── Минт ${mintTokens} токенов на ${wallet.address}`);
  const mintTx = await contract.mint(wallet.address, mintAmount);
  console.log(`  транзакция: ${mintTx.hash}`);
  await mintTx.wait();
  if (EXPLORERS[chainId]) console.log(`  tx:         ${EXPLORERS[chainId]}/tx/${mintTx.hash}`);

  const [balanceAfter, totalAfter, pausedAfter] = await Promise.all([
    contract.balanceOf(wallet.address),
    contract.totalSupply(),
    contract.mintPaused(),
  ]);
  console.log(`  balanceOf(оператор)=${balanceAfter}`);
  console.log(`  totalSupply=${totalAfter}  mintPaused=${pausedAfter}`);

  const mintProblems = [];
  if (balanceAfter !== mintAmount) mintProblems.push('баланс не равен выпуску');
  if (totalAfter !== mintAmount) mintProblems.push('totalSupply не равен выпуску');
  if (mintProblems.length) {
    console.log('\n❌ Минт прошёл, но сверка не сошлась:');
    for (const p of mintProblems) console.log(`  - ${p}`);
    process.exit(1);
  }
  console.log('  сверка: баланс и totalSupply равны выпуску');
}

console.log('\nВсе проверки прошли. Дальше: записать адрес в docs/WRAPPED-AGT-STATUS.md');
