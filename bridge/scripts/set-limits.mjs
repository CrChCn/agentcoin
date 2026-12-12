#!/usr/bin/env node
/* ============================================================
   set-limits.mjs — лимиты выпуска wAGT в шлюзе (setLimits).

   Выпуск больше maxMintPerOp контракт не пропустит, поэтому перед
   крупной партией лимиты поднимают, а после партии возвращают
   к публичным значениям.

   Режимы:
     без --execute — только показать старые и новые лимиты (ключ не нужен);
     --execute     — отправить setLimits (нужен ключ админа).

   Переменные:
     DEPLOYER_KEY            ключ админа шлюза; если не задан, читается
                             из bridge/.admin.env (строка DEPLOYER_KEY=0x…)
     MAX_MINT_PER_OP_AGT     лимит одной операции, AGT (по умолчанию 800000)
     WINDOW_VOLUME_CAP_AGT   лимит за сутки, AGT (по умолчанию 800000)
     NET_OUTSTANDING_CAP_AGT потолок чистого обращения, AGT (по умолчанию 800000)
     BASE_RPC_URL, BRIDGE_DEPLOYMENT — как у relay-deposits.mjs

   Примеры:
     node bridge/scripts/set-limits.mjs                       # что изменится
     DEPLOYER_KEY=0x… node bridge/scripts/set-limits.mjs --execute
     MAX_MINT_PER_OP_AGT=10000 WINDOW_VOLUME_CAP_AGT=100000 \
       NET_OUTSTANDING_CAP_AGT=800000 node bridge/scripts/set-limits.mjs --execute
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
const agtOf = (name, def) => ethers.parseUnits(String(arg(name, process.env[name] || def)), 18);
const fmt = (wei) => ethers.formatUnits(wei, 18);

const MAX_OP = agtOf('MAX_MINT_PER_OP_AGT', '800000');
const WIN_CAP = agtOf('WINDOW_VOLUME_CAP_AGT', '800000');
const NET_CAP = agtOf('NET_OUTSTANDING_CAP_AGT', '800000');

/* Ключ принимаем и с 0x, и без него: нужно ровно 64 hex-символа. */
function normKey(s) {
  const h = String(s || '').trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(h) ? '0x' + h : null;
}

/* Все ключи, которые есть под рукой: окружение, .admin.env, .signers.env. */
function candidateKeys() {
  const list = [];
  const push = (v) => { const k = normKey(v); if (k && !list.includes(k)) list.push(k); };
  push(process.env.DEPLOYER_KEY);
  for (const name of ['.admin.env', '.signers.env']) {
    const file = path.join(BRIDGE_DIR, name);
    if (!fs.existsSync(file)) continue;
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const value = line.includes('=') ? line.slice(line.indexOf('=') + 1) : line;
      for (const part of value.split(',')) push(part);
    }
  }
  return list;
}

/* Выбирает ключ, у адреса которого есть DEFAULT_ADMIN_ROLE. */
async function pickAdminKey(gateway) {
  const role = await gateway.DEFAULT_ADMIN_ROLE();
  const tried = [];
  for (const k of candidateKeys()) {
    const w = new ethers.Wallet(k);
    tried.push(w.address);
    if (await gateway.hasRole(role, w.address)) return { key: k, tried };
  }
  return { key: null, tried };
}

const ABI = [
  'function setLimits(uint256,uint256,uint256)',
  'function maxMintPerOp() view returns (uint256)',
  'function windowVolumeCap() view returns (uint256)',
  'function netOutstandingCap() view returns (uint256)',
  'function totalMinted() view returns (uint256)',
  'function totalBurnedObserved() view returns (uint256)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function DEFAULT_ADMIN_ROLE() view returns (bytes32)',
];

async function main() {
  if (MAX_OP <= 0n || WIN_CAP <= 0n || NET_CAP <= 0n) die('лимиты должны быть больше нуля');
  if (MAX_OP > NET_CAP) die('maxMintPerOp больше потолка обращения: выпуск упрётся в OverNetCap');
  if (MAX_OP > WIN_CAP) die('maxMintPerOp больше суточного окна: выпуск упрётся в OverWindowCap');

  const provider = new ethers.JsonRpcProvider(RPC);
  const gateway = new ethers.Contract(record.contracts.BridgeGateway, ABI, provider);

  const [oldOp, oldWin, oldNet, minted, burned, network] = await Promise.all([
    gateway.maxMintPerOp(),
    gateway.windowVolumeCap(),
    gateway.netOutstandingCap(),
    gateway.totalMinted(),
    gateway.totalBurnedObserved(),
    provider.getNetwork(),
  ]);

  console.log(`сеть:        Base chainId ${network.chainId}`);
  console.log(`шлюз:        ${record.contracts.BridgeGateway}`);
  console.log(`сейчас:      операция ${fmt(oldOp)} AGT · сутки ${fmt(oldWin)} AGT · потолок ${fmt(oldNet)} AGT`);
  console.log(`выпущено:    ${fmt(minted)} AGT, сожжено (учёт) ${fmt(burned)} AGT`);
  console.log(`станет:      операция ${fmt(MAX_OP)} AGT · сутки ${fmt(WIN_CAP)} AGT · потолок ${fmt(NET_CAP)} AGT`);

  const picked = await pickAdminKey(gateway);
  const key = picked.key;
  if (!key) {
    console.log('\nключ админа не найден: ни один ключ из .admin.env, .signers.env и окружения не имеет DEFAULT_ADMIN_ROLE.');
    if (picked.tried.length) console.log('проверены адреса: ' + picked.tried.join(', '));
    console.log('это был просмотр: транзакции нет.');
    if (EXECUTE) die('для --execute нужен ключ админа (0xfac3…6333)');
    return;
  }

  const wallet = new ethers.Wallet(key, provider);
  console.log(`админ:       ${wallet.address}`);
  console.log(`газ:         ${ethers.formatEther(await provider.getBalance(wallet.address))} ETH`);

  if (oldOp === MAX_OP && oldWin === WIN_CAP && oldNet === NET_CAP) {
    console.log('\nлимиты уже такие: транзакция не нужна.');
    return;
  }
  if (!EXECUTE) {
    console.log('\nэто был просмотр: добавь --execute, чтобы отправить setLimits.');
    return;
  }

  const contract = gateway.connect(wallet);
  await contract.setLimits.staticCall(MAX_OP, WIN_CAP, NET_CAP);
  const tx = await contract.setLimits(MAX_OP, WIN_CAP, NET_CAP);
  console.log(`\nотправлено: ${tx.hash}`);
  const rc = await tx.wait();
  console.log(`подтверждено в блоке ${rc.blockNumber}, газ ${rc.gasUsed}`);

  const [nowOp, nowWin, nowNet] = await Promise.all([
    gateway.maxMintPerOp(),
    gateway.windowVolumeCap(),
    gateway.netOutstandingCap(),
  ]);
  console.log(`после tx:    операция ${fmt(nowOp)} AGT · сутки ${fmt(nowWin)} AGT · потолок ${fmt(nowNet)} AGT`);
}

main().catch((e) => die(e.shortMessage || e.message));
