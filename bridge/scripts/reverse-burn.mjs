#!/usr/bin/env node
/* ============================================================
   reverse-burn.mjs — обратный мост, сторона Base: сжечь wAGT.

   Что делает:
     1) читает wAGT в Base: баланс влaдельца ключа, лимиты, totalSupply;
     2) проверяет сумму: кратна 1e-9 AGT (1 магнет) и не больше баланса;
     3) вызывает burnWithRecipient(amount, "AGT…") — контракт сжигает wAGT
        и записывает получателя в событие BurnRegistered;
     4) пишет запись в bridge/deployments/base.json (burns[]), чтобы выплата
        AGT не потерялась;
     5) печатает готовую команду выплаты из кастоди на ноде (agt-lock.mjs).
        Выплата — отдельный шаг: ключи кастоди лежат на сервере, не здесь.

   Режимы:
     без --execute — только проверка и план, транзакций нет;
     --execute     — реальная транзакция в Base mainnet.

   Флаги:
     --amount 1000       сколько wAGT сжечь
     --to AGT5476bf…     кому отдать AGT в цепи Agentcoin (обязателен)
     --from AGT85ee0f…   кастоди, из которого пойдёт выплата (по умолчанию казна моста)

   Переменные:
     BASE_RPC_URL, BRIDGE_DEPLOYMENT — как у mint-base.mjs
     BRIDGE_SIGNER_KEYS или bridge/.signers.env — ключ держателя wAGT

   Примеры:
     node bridge/scripts/reverse-burn.mjs --amount 100 --to AGT… --check
     node bridge/scripts/reverse-burn.mjs --amount 100 --to AGT… --execute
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
const MAGNET = 10n ** 9n;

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

const amountText = String(arg('amount', ''));
const toAgt = String(arg('to', '')).trim();
const custody = String(arg('from', 'AGT85ee0f073931b0c22907dc7beea91552152943e2')).trim();

if (!/^\d+(\.\d{1,18})?$/.test(amountText)) die('нужно --amount, например --amount 100');
const AMOUNT = ethers.parseUnits(amountText, 18);
if (AMOUNT <= 0n) die('сумма должна быть больше нуля');
if (!/^AGT[0-9a-fA-F]{40}$/.test(toAgt)) die('--to: нужен адрес вида AGT + 40 hex-символов');
if (!/^AGT[0-9a-fA-F]{40}$/.test(custody)) die('--from: нужен адрес кастоди AGT…');

if (AMOUNT % MAGNET !== 0n) die('сумма должна быть кратна 1e-9 AGT (1 магнет): мост не принимает дробнее');

const ABIS = [
  'function balanceOf(address) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function burnWithRecipient(uint256,string)',
];
const GATEWAY_ABI = [
  'function burnPaused() view returns (bool)',
  'function maxBurnPerOp() view returns (uint256)',
  'function netOutstandingCap() view returns (uint256)',
];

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

  const wagtAddr = ethers.getAddress(record.contracts.WrappedAGT);
  const gatewayAddr = ethers.getAddress(record.contracts.BridgeGateway);
  const wagt = new ethers.Contract(wagtAddr, ABIS, provider);
  const gateway = new ethers.Contract(gatewayAddr, GATEWAY_ABI, provider);

  const keys = loadKeys();
  if (!keys.length) die('ключей нет: BRIDGE_SIGNER_KEYS=0x… или bridge/.signers.env');
  const rows = [];
  for (const k of keys) {
    const w = new ethers.Wallet(k).connect(provider);
    rows.push({ w, wagt: await wagt.balanceOf(w.address), eth: await provider.getBalance(w.address) });
  }
  const owner = rows.filter((r) => r.wagt > 0n).sort((a, b) => (a.wagt > b.wagt ? -1 : 1))[0];
  const [supply, burnPaused, cap, netCap] = await Promise.all([
    wagt.totalSupply(),
    gateway.burnPaused().catch(() => null),
    gateway.maxBurnPerOp().catch(() => null),
    gateway.netOutstandingCap().catch(() => null),
  ]);

  log(`сеть:        Base chainId ${net.chainId}`);
  log(`wAGT:        ${wagtAddr}`);
  log(`шлюз:        ${gatewayAddr}`);
  log(`supply:      ${ethers.formatUnits(supply, 18)} wAGT`);
  if (cap !== null) log(`лимит на сжигание за операцию: ${ethers.formatUnits(cap, 18)} wAGT`);
  if (netCap !== null) log(`лимит непогашенного выпуска:   ${ethers.formatUnits(netCap, 18)} wAGT`);
  if (burnPaused !== null) log(`сжигание на паузе: ${burnPaused}`);
  for (const r of rows) {
    log(`ключ ${r.w.address}: ${ethers.formatUnits(r.wagt, 18)} wAGT, ${ethers.formatEther(r.eth)} ETH`);
  }
  if (!owner) die('ни на одном ключе нет wAGT');
  log('');
  log(`сжечь:       ${ethers.formatUnits(AMOUNT, 18)} wAGT с ${owner.w.address}`);
  log(`получатель:  ${toAgt} (цепь Agentcoin 7777)`);
  log(`выплата из:  ${custody}`);

  if (owner.wagt < AMOUNT) die(`на ${owner.w.address} только ${ethers.formatUnits(owner.wagt, 18)} wAGT`);
  if (burnPaused === true) die('сжигание на паузе (burnPaused=true) — сначала сними паузу');
  if (cap !== null && AMOUNT > cap) die(`сумма больше лимита операции ${ethers.formatUnits(cap, 18)} wAGT`);
  if (owner.eth === 0n) die(`на ${owner.w.address} нет ETH на газ`);

  const burn = wagt.connect(owner.w);

  if (!EXECUTE) {
    await burn.burnWithRecipient.staticCall(AMOUNT, toAgt);
    log('\nпроверка вызова прошла: контракт сожжёт сумму и запишет получателя.');
    log('это просмотр: транзакции нет. Добавь --execute, чтобы сжечь.');
    return;
  }

  const tx = await burn.burnWithRecipient(AMOUNT, toAgt);
  log(`\nburn: ${tx.hash}`);
  const rc = await tx.wait();
  log(`подтверждено в блоке ${rc.blockNumber}, газ ${rc.gasUsed}`);
  const left = await wagt.totalSupply();
  log(`supply после: ${ethers.formatUnits(left, 18)} wAGT`);

  const doc = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
  doc.burns = Array.isArray(doc.burns) ? doc.burns : [];
  doc.burns.push({
    amount: ethers.formatUnits(AMOUNT, 18),
    burner: owner.w.address,
    recipient: toAgt,
    custody,
    tx: tx.hash,
    block: rc.blockNumber,
    status: 'waiting-payout',
    at: new Date().toISOString(),
  });
  fs.writeFileSync(deployFile, JSON.stringify(doc, null, 2) + '\n');
  log(`запись добавлена в ${path.relative(process.cwd(), deployFile)} (status waiting-payout)`);

  log('\nвыплата AGT — один шаг на ноде Agentcoin (ключи кастоди там, не здесь):');
  log(`  node bridge/scripts/agt-lock.mjs --from ${custody} --to ${toAgt} \\`);
  log(`    --amount ${ethers.formatUnits(AMOUNT, 18)} --memo bridge-reverse:${tx.hash} --execute`);
  log('если кастоди под политикой 2-of-3 — добавь --sig2 <AGT-адрес второго подписанта>.');
}

main().catch((e) => die(e.shortMessage || e.message));
