#!/usr/bin/env node
/* ============================================================
   reserve-to-multisig.mjs — перенос резерва wAGT с деплоера
   на мультисиг (Safe) 3 из 5.

   Резерв — это wAGT, которые лежат у деплоера и обеспечивают
   залог AGT в кастоди. Это обычные токены ERC-20: контракт
   wAGT не имеет блокировок и комиссий, поэтому перенос — одна
   транзакция transfer(мультисиг, весь остаток). Выпуск, роли и
   обеспечение 1:1 при этом не меняются.

   Что делает по шагам (каждый шаг — чтение цепи):
     1) проверяет сеть Base (chainId 8453) и контракт wAGT;
     2) читает остаток деплоера и общий выпуск;
     3) читает мультисиг как Safe: код, версия, владельцы, порог, nonce;
     4) проверяет, что владельцев 5 и порог 3, а деплоер не владелец;
     5) считает перевод: сумма, газ, цена газа, стоимость в ETH;
     6) делает сухой вызов transfer (staticCall) — отказ, если реверт;
     7) печатает поля транзакции для ручной подписи.

   Режимы:
     без флагов        — только проверка и план, транзакций нет;
     --safe 0x…        — проверять этот мультисиг;
     --execute         — отправить перевод (только вручную, после проверки).

   Флаги и переменные:
     --safe 0x…        адрес мультисига (обязателен для --execute)
     --amount 733018.17  сколько перевести (по умолчанию весь остаток)
     --owners 0x…,0x…  ожидаемые владельцы: сверить состав, а не только число
     BASE_RPC_URL      RPC Base (по умолчанию https://mainnet.base.org)
     BRIDGE_SIGNER_KEYS или bridge/.signers.env — ключ деплоера

   Примеры:
     node bridge/scripts/reserve-to-multisig.mjs
     node bridge/scripts/reserve-to-multisig.mjs --safe 0x… --owners 0x…,0x…
     node bridge/scripts/reserve-to-multisig.mjs --safe 0x… --execute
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

const WANT_OWNERS = 5;
const WANT_THRESHOLD = 3;

const die = (m) => {
  console.error('error: ' + m);
  process.exit(1);
};
const log = (s) => process.stdout.write(s + '\n');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : def;
}

const fmt = (wei) => ethers.formatUnits(wei, 18);
const group = (n, digits = 2) =>
  n.toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits });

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

const WAGT_ABI = [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)',
  'function hasRole(bytes32,address) view returns (bool)',
];
const SAFE_ABI = [
  'function getThreshold() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getNonce() view returns (uint256)',
  'function VERSION() view returns (string)',
  'function getModulesPaginated(address,uint256) view returns (address[] array,address next)',
];
const GATEWAY_ROLE = ethers.keccak256(ethers.toUtf8Bytes('GATEWAY_ROLE'));

const safeArg = arg('safe', '');
const ownersArg = String(arg('owners', '')).trim();
const amountArg = String(arg('amount', '')).trim();

const SAFE = safeArg ? ethers.getAddress(safeArg) : null;
if (amountArg && !/^\d+(\.\d{1,18})?$/.test(amountArg)) die(`--amount «${amountArg}»: нужно число`);
const AMOUNT_IN = amountArg ? ethers.parseUnits(amountArg, 18) : null;
const EXPECTED_OWNERS = ownersArg
  ? ownersArg.split(',').map((s) => ethers.getAddress(s.trim())).filter(Boolean)
  : null;

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) die(`RPC отвечает chainId ${net.chainId}, нужен 8453 (Base)`);

  const wagtAddr = ethers.getAddress(record.contracts.WrappedAGT);
  const deployer = ethers.getAddress(record.deployer);
  const wagt = new ethers.Contract(wagtAddr, WAGT_ABI, provider);

  if ((await provider.getCode(wagtAddr)) === '0x') die(`на ${wagtAddr} нет кода: это не тот адрес`);
  const [supply, reserve, ethBal, block] = await Promise.all([
    wagt.totalSupply(),
    wagt.balanceOf(deployer),
    provider.getBalance(deployer),
    provider.getBlockNumber(),
  ]);

  log(`сеть:        Base 8453, блок ${block}`);
  log(`токен:       ${wagtAddr} wAGT, всего ${fmt(supply)}`);
  log(`деплоер:     ${deployer}`);
  log(`резерв:      ${fmt(reserve)} wAGT (${group(Number(fmt(reserve)) / Number(fmt(supply)) * 100)}% выпуска)`);
  log(`ETH деплоера: ${ethers.formatEther(ethBal)}`);

  if (reserve === 0n) {
    log('');
    log('резерв уже не на деплое: переносить нечего.');
    return;
  }

  /* Мультисиг: до перевода проверяем не имя, а цепь. */
  if (!SAFE) {
    log('');
    log('мультисиг не задан: добавь --safe 0x… — скрипт проверит его до перевода.');
    log('получателя без --safe скрипт не подставляет: адрес мультисига берётся только из флага.');
    return;
  }
  if (SAFE.toLowerCase() === deployer.toLowerCase()) die('получатель равен деплоеру: это не перенос');
  const code = await provider.getCode(SAFE);
  if (code === '0x') die(`на ${SAFE} нет кода: сначала создай мультисиг`);

  const safe = new ethers.Contract(SAFE, SAFE_ABI, provider);
  let owners = [];
  let threshold = 0n;
  let version = '';
  let safeNonce = 0n;
  try {
    [owners, threshold, version, safeNonce] = await Promise.all([
      safe.getOwners(),
      safe.getThreshold(),
      safe.VERSION().catch(() => ''),
      safe.getNonce(),
    ]);
  } catch (e) {
    die(`не читаются getOwners/getThreshold у ${SAFE}: это не Safe? ${e.shortMessage || e.message}`);
  }
  owners = owners.map((a) => ethers.getAddress(a));

  log('');
  log(`мультисиг:   ${SAFE}`);
  log(`Safe:        версия ${version || 'неизвестна'}, nonce ${safeNonce}`);
  log(`владельцы:   ${owners.length}, порог ${threshold}`);
  for (const a of owners) log(`  ${a}${a.toLowerCase() === deployer.toLowerCase() ? '  ← это деплоер' : ''}`);

  const fails = [];
  if (owners.length !== WANT_OWNERS) fails.push(`владельцев ${owners.length}, нужно ${WANT_OWNERS}`);
  if (BigInt(threshold) !== BigInt(WANT_THRESHOLD)) fails.push(`порог ${threshold}, нужно ${WANT_THRESHOLD}`);
  if (new Set(owners.map((a) => a.toLowerCase())).size !== owners.length) fails.push('есть повтор владельцев');
  if (owners.some((a) => a.toLowerCase() === deployer.toLowerCase())) fails.push('деплоер входит во владельцы');
  if (EXPECTED_OWNERS) {
    const have = new Set(owners.map((a) => a.toLowerCase()));
    const want = EXPECTED_OWNERS.map((a) => a.toLowerCase());
    const missing = want.filter((a) => !have.has(a));
    if (missing.length) fails.push(`в мультисиге нет владельцев: ${missing.join(', ')}`);
    if (want.length !== owners.length) fails.push(`в списке --owners ${want.length} адресов, в мультисиге ${owners.length}`);
  }

  try {
    const [modules] = await safe.getModulesPaginated(ethers.ZeroAddress, 10);
    if (modules.length) log(`модули:      ${modules.join(', ')} — проверь их вручную`);
  } catch { /* старые версии Safe не имеют этой функции */ }

  const amount = AMOUNT_IN ?? reserve;
  if (amount > reserve) die(`просили ${fmt(amount)} wAGT, на деплое ${fmt(reserve)}`);
  const left = reserve - amount;

  log('');
  log(`перевод:     ${fmt(amount)} wAGT на ${SAFE}`);
  log(`останется:   ${fmt(left)} wAGT на деплое`);

  /* Сухой вызов: тот же transfer, но без транзакции. */
  const ok = await wagt.connect(provider).transfer.staticCall(SAFE, amount, { from: deployer });
  log(`staticCall:  ${ok ? 'true, реверта нет' : 'false'}`);

  const keys = loadKeys();
  const wallet = keys.map((k) => new ethers.Wallet(k)).find(
    (w) => w.address.toLowerCase() === deployer.toLowerCase(),
  );
  if (!wallet) die(`ключа от деплоера ${deployer} нет: нужен BRIDGE_SIGNER_KEYS или bridge/.signers.env`);

  const data = wagt.interface.encodeFunctionData('transfer', [SAFE, amount]);
  const nonce = await provider.getTransactionCount(deployer);
  const fee = await provider.getFeeData();
  const gasPrice = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
  const gas = await provider.estimateGas({ from: deployer, to: wagtAddr, data });
  const cost = gas * gasPrice;

  log('');
  log(`nonce:       ${nonce}`);
  log(`газ:         ${gas} × ${ethers.formatUnits(gasPrice, 'gwei')} gwei = ${ethers.formatEther(cost)} ETH`);
  log(`баланс ETH:  ${ethers.formatEther(ethBal)} — ${ethBal > cost ? 'хватает на газ' : 'НЕ хватает на газ'}`);
  log('поля транзакции для подписи:');
  log(`  to:    ${wagtAddr}`);
  log(`  data:  ${data}`);
  log('  value: 0');
  log(`  chainId: 8453, nonce: ${nonce}`);

  if (fails.length) {
    log('');
    log('СТОП: мультисиг не прошёл проверку:');
    for (const f of fails) log('  - ' + f);
    die('перевод не готов; исправь мультисиг или флаги');
  }
  if (ethBal <= cost) die('на деплое не хватает ETH на газ');

  if (!EXECUTE) {
    log('');
    log('это проверка: транзакций нет. Для отправки добавь --execute.');
    return;
  }

  const sent = await wagt.connect(wallet).transfer(SAFE, amount);
  log('');
  log(`transfer отправлен: ${sent.hash}`);
  const rc = await sent.wait();
  log(`подтверждено в блоке ${rc.blockNumber}, газ ${rc.gasUsed}`);

  const [afterDeployer, afterSafe, afterSupply] = await Promise.all([
    wagt.balanceOf(deployer),
    wagt.balanceOf(SAFE),
    wagt.totalSupply(),
  ]);
  log('');
  log(`проверка: деплоер ${fmt(afterDeployer)} wAGT, мультисиг ${fmt(afterSafe)} wAGT, всего ${fmt(afterSupply)}`);
  const noGatewayRole = !(await wagt.hasRole(GATEWAY_ROLE, SAFE));
  log(`проверка: у мультисига нет GATEWAY_ROLE — ${noGatewayRole} (резерв не может сам выпускать wAGT)`);
  if (afterDeployer !== left) die('остаток деплоера не совпал с ожидаемым');
  if (afterSafe !== amount) die('баланс мультисига не совпал с ожидаемым');
  if (afterSupply !== supply) die('выпуск изменился: так быть не должно');

  const doc = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
  doc.reserve = {
    holder: SAFE,
    holderType: 'Safe multisig',
    threshold: Number(threshold),
    owners: owners.length,
    amount: fmt(amount),
    movedFrom: deployer,
    tx: sent.hash,
    block: rc.blockNumber,
    at: new Date().toISOString(),
    note: 'резерв обеспечения 1:1: не выпуск, не сжигается; circulating считают как выпуск минус этот остаток',
  };
  fs.writeFileSync(deployFile, JSON.stringify(doc, null, 2) + '\n');
  log('');
  log(`запись reserve добавлена в ${path.relative(process.cwd(), deployFile)}`);
  log('дальше: обнови circulating в доках (выпуск минус резерв уже в мультисиге) и перепроверь метки Uniswap.');
}

main().catch((e) => die(e.shortMessage || e.message));
