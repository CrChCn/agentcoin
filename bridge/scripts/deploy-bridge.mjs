#!/usr/bin/env node
/* ============================================================
   deploy-bridge.mjs — развёртывание стенда v1: wAGT + BridgeGateway.

   Что делает по шагам:
     1) проверяет параметры и баланс деплоера;
     2) деплоит WrappedAGT(admin = деплоер);
     3) деплоит BridgeGateway(admin, pauser, wAGT, chainId AGT, подписанты, порог, лимиты);
     4) выдаёт шлюзу GATEWAY_ROLE на wAGT — без этого mint невозможен;
     5) перечитывает состояние из контрактов и пишет deployments/<network>.json.

   Запуск (по умолчанию — локальная hardhat-сеть, денег не тратит):
     cd bridge && node node_modules/hardhat/internal/cli/cli.js run scripts/deploy-bridge.mjs

   Sepolia / любой тестнет — только осознанно, с явным подтверждением:
     CONFIRM_DEPLOY=sepolia SEPOLIA_RPC_URL=... SEPOLIA_DEPLOYER_KEY=0x... \
       node node_modules/hardhat/internal/cli/cli.js run --network sepolia scripts/deploy-bridge.mjs

   Переменные (все необязательны, кроме ключа на реальном тестнете):
     AGENTCOIN_CHAIN_ID     id сети Agentcoin, единица выпуска (по умолчанию 0 = стенд)
     BRIDGE_SIGNERS         список адресов через запятую; по умолчанию 5 аккаунтов hardhat
     BRIDGE_THRESHOLD       порог подписей (по умолчанию 3)
     MAX_MINT_PER_OP        лимит на одну операцию, wei wAGT (по умолчанию 1000 AGT)
     WINDOW_VOLUME_CAP      лимит объёма в окне, wei (по умолчанию 10000 AGT)
     NET_OUTSTANDING_CAP    потолок выпущенного, wei (по умолчанию 100000 AGT)
     DEPLOY_PAUSER          адрес роли PAUSER (по умолчанию — деплоер)

   Ключи не печатаются и в файл артефакта не попадают.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import hardhat from 'hardhat';

const { ethers, network, artifacts } = hardhat;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.resolve(HERE, '..');
const OUT_DIR = path.join(BRIDGE_DIR, 'deployments');

const AGT = 10n ** 18n; // 1 AGT = 1e18 wei wAGT

// Останов без падения: на Windows process.exit() во время работы hardhat
// печатает ложное «Assertion failed» из libuv. Код выхода всё равно 1.
class Stop extends Error {}
function die(msg) {
  console.error('error: ' + msg);
  process.exitCode = 1;
  throw new Stop(msg);
}

function envBig(name, def) {
  const raw = process.env[name];
  if (!raw) return def;
  if (!/^\d+$/.test(raw)) die(`${name} должен быть целым числом в wei`);
  return BigInt(raw);
}

function networkKind() {
  if (network.name === 'hardhat' || network.name === 'localhost') return 'local';
  return 'remote';
}

async function main() {
  const kind = networkKind();
  const confirm = process.env.CONFIRM_DEPLOY || '';
  if (kind === 'remote' && confirm !== network.name) {
    die(
      `сеть "${network.name}" считается внешней. Подтверди осознанно: CONFIRM_DEPLOY=${network.name} ` +
        `(это развернёт контракты и потратит газ с ключа деплоера)`
    );
  }

  const [deployer] = await ethers.getSigners();
  const balance = await ethers.provider.getBalance(deployer.address);
  const net = await ethers.provider.getNetwork();

  const signers = (process.env.BRIDGE_SIGNERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (signers.length === 0) {
    const all = await ethers.getSigners();
    if (all.length < 5) die('нужно минимум 5 подписантов для стенда 3-of-5 (или задай BRIDGE_SIGNERS)');
    for (let i = 0; i < 5; i++) signers.push(all[i].address);
  }
  const threshold = Number(process.env.BRIDGE_THRESHOLD || 3);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > signers.length) {
    die(`порог ${threshold} не согласуется с числом подписантов ${signers.length}`);
  }

  const agentcoinChainId = BigInt(process.env.AGENTCOIN_CHAIN_ID || '0');
  const pauser = process.env.DEPLOY_PAUSER || deployer.address;
  const maxMintPerOp = envBig('MAX_MINT_PER_OP', 1000n * AGT);
  const windowVolumeCap = envBig('WINDOW_VOLUME_CAP', 10000n * AGT);
  const netOutstandingCap = envBig('NET_OUTSTANDING_CAP', 100000n * AGT);

  console.log('сеть:        ' + network.name + ' (chainId ' + net.chainId + ')');
  console.log('деплоер:     ' + deployer.address);
  console.log('баланс:      ' + ethers.formatEther(balance) + ' (нативный токен газа)');
  console.log('подписанты:  ' + signers.join(', '));
  console.log('порог:       ' + threshold + '-of-' + signers.length);
  console.log('chainId AGT: ' + agentcoinChainId.toString());
  console.log('лимиты:      ' + ethers.formatUnits(maxMintPerOp, 18) + ' на операцию, ' +
    ethers.formatUnits(windowVolumeCap, 18) + ' в окне, ' + ethers.formatUnits(netOutstandingCap, 18) + ' потолок');
  if (balance === 0n) die('на деплоера нет газа — деплой невозможен (никаких транзакций не отправлено)');

  const wagArt = await artifacts.readArtifact('WrappedAGT');
  const gwArt = await artifacts.readArtifact('BridgeGateway');

  // Предварительная оценка: если контракты не влезают в лимит газа/денег — узнаем до отправки.
  const wagFactory = new ethers.ContractFactory(wagArt.abi, wagArt.bytecode, deployer);
  const wagDeployTx = await wagFactory.getDeployTransaction(deployer.address);
  const wagGas = await ethers.provider.estimateGas({ ...wagDeployTx, from: deployer.address }).catch(() => null);
  if (wagGas) console.log('газ wAGT:    ~' + wagGas.toString());

  console.log('\n[1/4] WrappedAGT...');
  const wag = await wagFactory.deploy(deployer.address);
  const wagTx = wag.deploymentTransaction();
  await wag.waitForDeployment();
  const wagAddr = await wag.getAddress();
  console.log('      wAGT: ' + wagAddr + ' (tx ' + wagTx.hash + ')');

  const gwFactory = new ethers.ContractFactory(gwArt.abi, gwArt.bytecode, deployer);
  const gwArgs = [
    deployer.address,
    pauser,
    wagAddr,
    agentcoinChainId,
    signers,
    threshold,
    maxMintPerOp,
    windowVolumeCap,
    netOutstandingCap,
  ];
  const gwDeployTx = await gwFactory.getDeployTransaction(...gwArgs);
  const gwGas = await ethers.provider.estimateGas({ ...gwDeployTx, from: deployer.address }).catch(() => null);
  if (gwGas) console.log('газ gateway: ~' + gwGas.toString());

  console.log('\n[2/4] BridgeGateway...');
  const gateway = await gwFactory.deploy(...gwArgs);
  const gwTx = gateway.deploymentTransaction();
  await gateway.waitForDeployment();
  const gwAddr = await gateway.getAddress();
  console.log('      gateway: ' + gwAddr + ' (tx ' + gwTx.hash + ')');

  console.log('\n[3/4] GATEWAY_ROLE на wAGT...');
  const role = await wag.GATEWAY_ROLE();
  const hasAlready = await wag.hasRole(role, gwAddr);
  if (hasAlready) {
    console.log('      роль уже выдана');
  } else {
    const rt = await wag.grantRole(role, gwAddr);
    await rt.wait();
    console.log('      выдана (' + rt.hash + ')');
  }

  console.log('\n[4/4] Проверка состояния из контрактов...');
  const checks = {
    'gateway.wag() == wAGT': (await gateway.wag()) === wagAddr,
    'wAGT.hasRole(GATEWAY_ROLE, gateway)': await wag.hasRole(role, gwAddr),
    'gateway.dstChainId == chainId сети': (await gateway.dstChainId()) === net.chainId,
    'gateway.agentcoinChainId == заданному': (await gateway.agentcoinChainId()) === agentcoinChainId,
    'gateway.threshold == заданному': Number(await gateway.threshold()) === threshold,
  };
  let failed = 0;
  for (const [name, ok] of Object.entries(checks)) {
    console.log('      ' + (ok ? 'OK   ' : 'FAIL ') + name);
    if (!ok) failed++;
  }
  if (failed) {
    console.error('\nсостояние не совпало с ожидаемым — не используй эти адреса');
    process.exit(2);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, network.name + '.json');
  const record = {
    network: network.name,
    chainId: Number(net.chainId),
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    contracts: { WrappedAGT: wagAddr, BridgeGateway: gwAddr },
    txs: { WrappedAGT: wagTx.hash, BridgeGateway: gwTx.hash },
    config: {
      agentcoinChainId: agentcoinChainId.toString(),
      signers,
      threshold,
      pauser,
      maxMintPerOp: maxMintPerOp.toString(),
      windowVolumeCap: windowVolumeCap.toString(),
      netOutstandingCap: netOutstandingCap.toString(),
    },
    checks,
  };
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  console.log('\nартефакт: ' + file);
  console.log('ключей в файле нет; это адреса и параметры стенда.');
}

main().catch((e) => {
  if (e instanceof Stop) return; // сообщение уже напечатано, код выхода 1
  console.error(e);
  process.exitCode = 1;
});
