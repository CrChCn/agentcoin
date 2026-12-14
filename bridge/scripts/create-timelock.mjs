#!/usr/bin/env node
/* ============================================================
   create-timelock.mjs — увести управление wAGT и шлюза с деплоера
   на таймлок с задержкой.

   Что делает (по порядку, каждый шаг проверяется чтением цепи):
     1) разворачивает AgencyTimelock(задержка, [деплоер], []);
     2) wAGT.grantRole(DEFAULT_ADMIN_ROLE, тaймлок);
     3) wAGT.renounceRole(DEFAULT_ADMIN_ROLE, деплоер);
     4) шлюз.grantRole(DEFAULT_ADMIN_ROLE, тaймлок);
     5) шлюз.renounceRole(DEFAULT_ADMIN_ROLE, деплоер).

   После шага 5 у деплоера нет admin-прав: роли и лимиты меняются
   только через таймлок, с задержкой. Право pauser у деплоера
   остаётся: пауза только останавливает новый выпуск, она не
   двигает средства и не меняет выпуск.

   Без --execute — только план и цена газа, без транзакций.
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
const DELAY = BigInt(process.env.TIMELOCK_DELAY_SECONDS || String(2 * 24 * 3600));
const ADMIN = ethers.ZeroHash;

const die = (m) => {
  console.error('error: ' + m);
  process.exit(1);
};
const log = (s) => process.stdout.write(s + '\n');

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

const ABIS = {
  role: [
    'function hasRole(bytes32,address) view returns (bool)',
    'function grantRole(bytes32,address)',
    'function renounceRole(bytes32,address)',
  ],
};

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) die(`RPC отвечает chainId ${net.chainId}, нужен 8453 (Base)`);

  const wagtAddr = ethers.getAddress(record.contracts.WrappedAGT);
  const gwAddr = ethers.getAddress(record.contracts.BridgeGateway);
  const wagt = new ethers.Contract(wagtAddr, ABIS.role, provider);
  const gw = new ethers.Contract(gwAddr, ABIS.role, provider);

  const art = JSON.parse(fs.readFileSync(path.join(BRIDGE_DIR, 'artifacts', 'contracts', 'AgencyTimelock.sol', 'AgencyTimelock.json'), 'utf8'));
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, provider);

  const keys = loadKeys();
  if (!keys.length) die('ключей нет: BRIDGE_SIGNER_KEYS=0x… или bridge/.signers.env');
  const wallets = keys.map((k) => new ethers.Wallet(k).connect(provider));

  const deployer = record.deployer;
  const wallet = wallets.find((w) => w.address.toLowerCase() === String(deployer).toLowerCase());
  if (!wallet) die(`ключа от деплоера ${deployer} нет`);

  if ((await wagt.hasRole(ADMIN, wallet.address)) !== true) die('у деплоера уже нет admin на wAGT — шаг сделан раньше?');
  if ((await gw.hasRole(ADMIN, wallet.address)) !== true) die('у деплоера уже нет admin на шлюзе — шаг сделан раньше?');

  const eth = await provider.getBalance(wallet.address);
  log(`сеть:        Base 8453`);
  log(`деплоер:     ${wallet.address}, ${ethers.formatEther(eth)} ETH`);
  log(`задержка:    ${Number(DELAY)} с = ${(Number(DELAY) / 86400).toFixed(1)} сут`);
  log(`admin wAGT:  ${wagtAddr}`);
  log(`admin шлюза: ${gwAddr}`);

  const deployTx = await factory.getDeployTransaction(DELAY, [wallet.address], []);
  const deployGas = await provider.estimateGas({ ...deployTx, from: wallet.address });
  const fee = await provider.getFeeData();
  const gasPrice = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
  const totalGas = deployGas * 5n + 400000n; // деплой + 4 транзакции ролей с запасом
  const cost = totalGas * gasPrice;
  log(`газ деплоя:  ${deployGas} (оценка со всеми шагами ~${totalGas})`);
  log(`цена:        ${ethers.formatUnits(gasPrice, 'gwei')} gwei → ${ethers.formatEther(cost)} ETH`);
  if (eth <= cost) die(`на деплое ${ethers.formatEther(eth)} ETH: не хватит на газ`);

  if (!EXECUTE) {
    log('');
    log('это план: транзакций нет. Запусти с --execute.');
    return;
  }

  log('');
  const tl = await factory.connect(wallet).deploy(DELAY, [wallet.address], []);
  const tlTx = tl.deploymentTransaction();
  log(`1) таймлок отправлен: ${tlTx.hash}`);
  await tl.waitForDeployment();
  await tlTx.wait();
  const tlAddr = await tl.getAddress();
  log(`   адрес: ${tlAddr}`);

  const wagtW = new ethers.Contract(wagtAddr, ABIS.role, wallet);
  const gwW = new ethers.Contract(gwAddr, ABIS.role, wallet);

  const step = async (label, fn) => {
    const tx = await fn();
    log(`${label}: ${tx.hash}`);
    await tx.wait();
  };

  await step('2) grantRole admin на wAGT → таймлок', () => wagtW.grantRole(ADMIN, tlAddr));
  await step('3) renounceRole admin на wAGT у деплоера', () => wagtW.renounceRole(ADMIN, wallet.address));
  await step('4) grantRole admin на шлюзе → таймлок', () => gwW.grantRole(ADMIN, tlAddr));
  await step('5) renounceRole admin на шлюзе у деплоера', () => gwW.renounceRole(ADMIN, wallet.address));

  const [a1, a2, b1, b2] = await Promise.all([
    wagt.hasRole(ADMIN, tlAddr),
    wagt.hasRole(ADMIN, wallet.address),
    gw.hasRole(ADMIN, tlAddr),
    gw.hasRole(ADMIN, wallet.address),
  ]);
  log('');
  log(`проверка: таймлок admin на wAGT ${a1}, деплоер admin на wAGT ${a2}`);
  log(`проверка: таймлок admin на шлюзе ${b1}, деплоер admin на шлюзе ${b2}`);
  if (!a1 || a2 || !b1 || b2) die('состояние ролей не совпало с целью — проверь вручную');

  const doc = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
  doc.governance = {
    timelock: tlAddr,
    contract: 'AgencyTimelock (OpenZeppelin TimelockController 5.6.1)',
    minDelaySeconds: Number(DELAY),
    proposer: wallet.address,
    executor: 'any address after delay',
    deployTx: tlTx.hash,
    adminMovedAt: new Date().toISOString(),
    rolesAfter: { wagtAdmin: tlAddr, gatewayAdmin: tlAddr, deployerAdmin: false, deployerPauser: true },
  };
  fs.writeFileSync(deployFile, JSON.stringify(doc, null, 2) + '\n');
  log('');
  log('готово: admin на обоих контрактах у таймлока, у деплоера admin нет.');
}

main().catch((e) => die(e.shortMessage || e.message));
