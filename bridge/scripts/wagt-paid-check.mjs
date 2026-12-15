#!/usr/bin/env node
/* ============================================================
   wagt-paid-check.mjs — безопасная проверка реального платежа 50 wAGT
   для wAGT Engine (https://agentcoin.work/engine).

   Без --execute: только показывает план, балансы и оценку газа. Транзакций нет.
   С --execute: отправляет 50 wAGT на казну (сейчас это самоперевод казны,
   так как других доступных ключей с wAGT нет), затем вызывает платный
   эндпоинт с PAYMENT-SIGNATURE: {"txHash":"0x…"} и печатает результат.

   С --tx 0x…: не отправляет ничего, только проверяет уже отправленный
   платёж через платный эндпоинт.

   Ключи читаются из bridge/.signers.env или BRIDGE_SIGNER_KEYS.
   Ключи никогда не печатаются. Приватный ключ нужен только для --execute.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.resolve(HERE, '..');
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
const WAGT = '0x4B47F96fD107434c5d047abF92373d1Ae26462E0';
const TREASURY = '0xfac3b53E3529F0269D8fE6f820035C68Ce896333';
const EXECUTE = process.argv.includes('--execute');

function arg(name, def = null) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : def;
}
function die(msg) {
  console.error('error: ' + msg);
  process.exit(1);
}
const log = (s) => process.stdout.write(s + '\n');
const API = String(arg('api', process.env.WAGT_ENGINE_API || 'https://agentcoin.work/engine')).replace(/\/+$/, '');
const AMOUNT_TEXT = String(arg('amount', '50'));
const TX_ARG = arg('tx', null) || arg('tx-hash', null);

if (!/^\d+(\.\d{1,18})?$/.test(AMOUNT_TEXT)) die('нужно --amount, например 50');
const AMOUNT = ethers.parseUnits(AMOUNT_TEXT, 18);
if (AMOUNT <= 0n) die('сумма должна быть больше нуля');

function normKey(s) {
  const h = String(s || '').trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(h) ? '0x' + h : null;
}
function loadKeys() {
  const parts = [];
  const env = (process.env.BRIDGE_SIGNER_KEYS || '').trim();
  if (env) {
    parts.push(...env.split(','));
  } else {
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

async function callPaid(txHash) {
  const url = `${API}/api/v1/paid/market`;
  log(`GET ${url} с PAYMENT-SIGNATURE`);
  const res = await fetch(url, {
    headers: { 'PAYMENT-SIGNATURE': JSON.stringify({ txHash }) },
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* не JSON */ }
  if (res.status !== 200 || !j?.paid?.ok) {
    console.error('PAID_CHECK_FAILED', res.status);
    console.error(text.slice(0, 1000));
    process.exitCode = 1;
    return false;
  }
  log(JSON.stringify({
    httpStatus: res.status,
    paid: j.paid,
    data: {
      asOf: j.data?.asOf,
      block: j.data?.block,
      priceEth: j.data?.priceEth,
      priceUsd: j.data?.priceUsd,
      reserveWeth: j.data?.reserveWeth,
      reserveWagt: j.data?.reserveWagt,
      tvlUsd: j.data?.tvlUsd,
    },
  }, null, 1));
  return true;
}

async function main() {
  if (TX_ARG) {
    const txHash = String(TX_ARG).trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) die('--tx: нужен хеш 0x + 64 hex');
    const ok = await callPaid(txHash);
    process.exitCode = ok ? 0 : 1;
    return;
  }

  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) die(`RPC отвечает chainId ${net.chainId}, нужен 8453 (Base)`);

  const wagt = new ethers.Contract(WAGT, [
    'function balanceOf(address) view returns (uint256)',
    'function transfer(address,uint256) returns (bool)',
  ], provider);

  const keys = loadKeys();
  const rows = [];
  for (const k of keys) {
    const w = new ethers.Wallet(k);
    const addr = w.address;
    if (rows.some((r) => r.address === addr)) continue;
    const [balance, eth] = await Promise.all([wagt.balanceOf(addr), provider.getBalance(addr)]);
    rows.push({ address: addr, wallet: w, balance, eth });
  }
  const treasury = ethers.getAddress(TREASURY);
  const payer = rows.find((r) => r.address.toLowerCase() === treasury.toLowerCase() && r.balance > 0n);
  if (!payer) die('нет доступного ключа с wAGT на адресе казны');
  if (payer.address.toLowerCase() !== treasury.toLowerCase()) die('ключ казны не совпадает с TREASURY');

  const balance = payer.balance;
  const ethBalance = payer.eth;
  log('== План проверки платежа ==');
  log('сеть:        Base (8453)');
  log('wAGT:        ' + WAGT);
  log('отправитель: ' + payer.address + ' (казна)');
  log('получатель:  ' + treasury + ' (казна)');
  log('сумма:       ' + ethers.formatUnits(AMOUNT, 18) + ' wAGT');
  log('баланс wAGT: ' + ethers.formatUnits(balance, 18));
  log('баланс ETH:  ' + ethers.formatEther(ethBalance));
  log('API:         ' + API);
  if (balance < AMOUNT) die('недостаточно wAGT на казне');
  if (ethBalance === 0n) die('нет ETH на газ');

  let gasEstimate = null;
  try {
    gasEstimate = await wagt.transfer.estimateGas(treasury, AMOUNT, { from: payer.address });
    log('оценка газа: ' + gasEstimate.toString());
  } catch (e) {
    log('оценка газа: не удалась (' + (e?.shortMessage || e?.message || e) + ')');
  }

  log('');
  log('Это самоперевод казны на 50 wAGT: баланс wAGT не меняется, тратится только газ.');
  log('После отправки скрипт передаст txHash в PAYMENT-SIGNATURE и проверит выдачу /api/v1/paid/market.');

  if (!EXECUTE) {
    log('');
    log('Это просмотр: транзакции нет. Для реальной проверки:');
    log('  node bridge/scripts/wagt-paid-check.mjs --execute');
    log('Или проверьте уже отправленный платёж:');
    log('  node bridge/scripts/wagt-paid-check.mjs --tx 0x…');
    return;
  }

  const connected = payer.wallet.connect(provider);
  const wagtSigner = wagt.connect(connected);
  const tx = await wagtSigner.transfer(treasury, AMOUNT);
  log('');
  log('txHash: ' + tx.hash);
  const rc = await tx.wait(1);
  if (!rc || rc.status !== 1) die('транзакция не подтвердилась');
  log('подтверждено: блок ' + rc.blockNumber + ', газ ' + rc.gasUsed.toString());
  const after = await wagt.balanceOf(treasury);
  log('баланс казны wAGT после: ' + ethers.formatUnits(after, 18));
  log('');
  const ok = await callPaid(tx.hash);
  if (typeof provider.destroy === 'function') provider.destroy();
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => die(String(e?.shortMessage || e?.message || e)));
