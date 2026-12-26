// Деплой wAGT и ARC в собственную EVM-сеть Agentcoin (chainId 210000000).
// Работает через локальный RPC geth (127.0.0.1:18547 — SSH-туннель к 127.0.0.1:18545)
// и разблокированный аккаунт-сигнер. Приватные ключи не читаются и не печатаются.
//
// Запуск:
//   RPC_URL=http://127.0.0.1:18547 node scripts/deploy-agentcoin.cjs
//
// Итог:
//   - WrappedAGT: admin = treasury, GATEWAY_ROLE = treasury, начальный выпуск 100 000 wAGT в treasury;
//   - AgentReputationCertificate: admin/attestor = treasury, оплата 1000 wAGT или 0.002 AGT,
//     порог 60. Роль usdc указывает на wAGT (в сети Agentcoin нет USDC), feeUsdc = 1000 wAGT,
//     чтобы вызов purchaseCertificateUSDC не был бесплатным.
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:18547';
const SIGNER = ethers.getAddress(process.env.SIGNER_ADDRESS || '0xa8cc909efa2e4a43cd01c43ec8342cb7c9c6904e');
const TREASURY = ethers.getAddress(process.env.TREASURY_ADDRESS || '0xfac3b53E3529F0269D8fE6f820035C68Ce896333');
const INITIAL_SUPPLY = ethers.parseUnits(process.env.INITIAL_SUPPLY || '100000', 18);
const FEE_WAGT = ethers.parseUnits(process.env.FEE_WAGT || '1000', 18);
const FEE_ETH = ethers.parseEther(process.env.FEE_ETH || '0.002');
const THRESHOLD = Number(process.env.CERT_THRESHOLD || '60');
const EXPECTED_CHAIN_ID = 210000000n;
const ARTIFACTS_DIR = process.env.ARTIFACTS_DIR || 'artifacts-agentcoin';

function artifact(rel) {
  const p = path.join(__dirname, '..', ARTIFACTS_DIR, 'contracts', rel);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL, undefined, { pollingInterval: 1500 });
  const net = await provider.getNetwork();
  if (net.chainId !== EXPECTED_CHAIN_ID) throw new Error(`не та сеть: chainId ${net.chainId}, ожидалась ${EXPECTED_CHAIN_ID}`);
  const signer = await provider.getSigner(SIGNER);
  const signerAddress = await signer.getAddress();
  if (signerAddress.toLowerCase() !== SIGNER.toLowerCase()) throw new Error('адрес сигнера не совпал');

  console.log('chainId:', net.chainId.toString());
  console.log('signer:', signerAddress);
  console.log('treasury:', TREASURY);
  console.log('signer balance:', ethers.formatEther(await provider.getBalance(signerAddress)), 'AGT');

  async function send(label, contract, method, args) {
    const tx = await contract[method](...args);
    console.log(`${label}: tx ${tx.hash}`);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label}: транзакция не прошла`);
    console.log(`${label}: block ${receipt.blockNumber}, gas ${receipt.gasUsed}`);
    return receipt;
  }

  // 1. WrappedAGT
  const wagtArt = artifact('WrappedAGT.sol/WrappedAGT.json');
  const WAGTFactory = new ethers.ContractFactory(wagtArt.abi, wagtArt.bytecode, signer);
  const wagt = await WAGTFactory.deploy(signerAddress);
  const wagtDeployTx = wagt.deploymentTransaction();
  console.log('WrappedAGT deploy tx:', wagtDeployTx.hash);
  await wagt.waitForDeployment();
  const wagtAddress = ethers.getAddress(await wagt.getAddress());
  console.log('WrappedAGT:', wagtAddress);

  const GATEWAY_ROLE = await wagt.GATEWAY_ROLE();
  const DEFAULT_ADMIN_ROLE = await wagt.DEFAULT_ADMIN_ROLE();
  await send('wAGT grant GATEWAY_ROLE signer', wagt, 'grantRole', [GATEWAY_ROLE, signerAddress]);
  await send('wAGT mint initial supply to treasury', wagt, 'mint', [TREASURY, INITIAL_SUPPLY]);
  await send('wAGT grant GATEWAY_ROLE treasury', wagt, 'grantRole', [GATEWAY_ROLE, TREASURY]);
  await send('wAGT grant DEFAULT_ADMIN_ROLE treasury', wagt, 'grantRole', [DEFAULT_ADMIN_ROLE, TREASURY]);
  await send('wAGT renounce GATEWAY_ROLE signer', wagt, 'renounceRole', [GATEWAY_ROLE, signerAddress]);
  await send('wAGT renounce DEFAULT_ADMIN_ROLE signer', wagt, 'renounceRole', [DEFAULT_ADMIN_ROLE, signerAddress]);

  // 2. AgentReputationCertificate
  const arcArt = artifact('AgentReputationCertificate.sol/AgentReputationCertificate.json');
  const ARCFactory = new ethers.ContractFactory(arcArt.abi, arcArt.bytecode, signer);
  // usdc = wagt: в сети Agentcoin нет USDC; feeUsdc = 1000 wAGT, чтобы путь USDC не был бесплатным.
  const arcArgs = [TREASURY, wagtAddress, wagtAddress, TREASURY, FEE_WAGT, FEE_WAGT, FEE_ETH, THRESHOLD];
  const arc = await ARCFactory.deploy(...arcArgs);
  const arcDeployTx = arc.deploymentTransaction();
  console.log('ARC deploy tx:', arcDeployTx.hash);
  await arc.waitForDeployment();
  const arcAddress = ethers.getAddress(await arc.getAddress());
  console.log('ARC:', arcAddress);

  // 3. Проверки
  const [totalSupply, wagtAdmin, wagtGateway, gatewayTreasury, wagtTreasury, usdc, treasury, feeWagt, feeUsdc, feeEth, threshold, totalMinted] = await Promise.all([
    wagt.totalSupply(),
    wagt.hasRole(DEFAULT_ADMIN_ROLE, TREASURY),
    wagt.GATEWAY_ROLE(),
    wagt.hasRole(GATEWAY_ROLE, TREASURY),
    wagt.balanceOf(TREASURY),
    arc.usdc(),
    arc.treasury(),
    arc.feeWagt(),
    arc.feeUsdc(),
    arc.feeEth(),
    arc.certThreshold(),
    arc.totalMinted(),
  ]);
  const arcAdmin = await arc.hasRole(DEFAULT_ADMIN_ROLE, TREASURY);
  const arcAttestor = await arc.hasRole(await arc.ATTESTOR_ROLE(), TREASURY);
  const signerStillAdmin = await wagt.hasRole(DEFAULT_ADMIN_ROLE, signerAddress);
  const signerStillGateway = await wagt.hasRole(GATEWAY_ROLE, signerAddress);
  const checks = {
    'wAGT.name': await wagt.name(),
    'wAGT.symbol': await wagt.symbol(),
    'wAGT.decimals': (await wagt.decimals()).toString(),
    'wAGT.totalSupply': totalSupply.toString(),
    'wAGT.balanceOf(treasury)': wagtTreasury.toString(),
    'wAGT.hasRole(DEFAULT_ADMIN_ROLE, treasury)': wagtAdmin,
    'wAGT.hasRole(GATEWAY_ROLE, treasury)': gatewayTreasury,
    'wAGT.hasRole(DEFAULT_ADMIN_ROLE, signer)': signerStillAdmin,
    'wAGT.hasRole(GATEWAY_ROLE, signer)': signerStillGateway,
    'ARC.wagt': await arc.wagt(),
    'ARC.usdc': usdc,
    'ARC.treasury': treasury,
    'ARC.feeWagt': feeWagt.toString(),
    'ARC.feeUsdc': feeUsdc.toString(),
    'ARC.feeEth': feeEth.toString(),
    'ARC.certThreshold': Number(threshold),
    'ARC.totalMinted': totalMinted.toString(),
    'ARC.hasRole(DEFAULT_ADMIN_ROLE, treasury)': arcAdmin,
    'ARC.hasRole(ATTESTOR_ROLE, treasury)': arcAttestor,
    'ARC.chainId': net.chainId.toString(),
  };
  console.log('checks:', JSON.stringify(checks, null, 2));
  if (checks['wAGT.symbol'] !== 'wAGT' || checks['wAGT.name'] !== 'Wrapped AGT') throw new Error('неверные метаданные wAGT');
  if (wagtTreasury !== INITIAL_SUPPLY) throw new Error('начальный выпуск не совпал');
  if (!wagtAdmin || !gatewayTreasury || signerStillAdmin || signerStillGateway) throw new Error('роли wAGT настроены неверно');
  if (usdc.toLowerCase() !== wagtAddress.toLowerCase() || treasury.toLowerCase() !== TREASURY.toLowerCase()) throw new Error('параметры ARC не совпали');
  if (!arcAdmin || !arcAttestor) throw new Error('роли ARC настроены неверно');

  const out = {
    network: 'agentcoin',
    chainId: Number(net.chainId),
    contract: 'Agentcoin EVM contracts',
    deployedAt: new Date().toISOString(),
    deployer: signerAddress,
    contracts: {
      WrappedAGT: wagtAddress,
      AgentReputationCertificate: arcAddress,
    },
    txs: {
      WrappedAGT: wagtDeployTx.hash,
      AgentReputationCertificate: arcDeployTx.hash,
    },
    WrappedAGT: {
      name: 'Wrapped AGT',
      symbol: 'wAGT',
      decimals: 18,
      initialSupply: INITIAL_SUPPLY.toString(),
      initialHolder: TREASURY,
      admin: TREASURY,
      gatewayRole: TREASURY,
      signerRolesAfterDeploy: false,
    },
    AgentReputationCertificate: {
      admin: TREASURY,
      attestor: TREASURY,
      treasury: TREASURY,
      args: {
        admin: TREASURY,
        wagt: wagtAddress,
        usdc: wagtAddress,
        treasury: TREASURY,
        feeWagt: FEE_WAGT.toString(),
        feeUsdc: FEE_WAGT.toString(),
        feeEth: FEE_ETH.toString(),
        certThreshold: THRESHOLD,
      },
      constructorArgsHex: ethers.AbiCoder.defaultAbiCoder()
        .encode(['address', 'address', 'address', 'address', 'uint256', 'uint256', 'uint256', 'uint16'], arcArgs)
        .slice(2),
      note: 'usdc = wagt: в сети Agentcoin нет USDC; feeUsdc = feeWagt = 1000 wAGT; purchaseCertificateETH платит нативный AGT.',
    },
    checks,
  };
  const file = path.join(__dirname, '..', 'deployments', 'agentcoin.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  console.log('written:', file);
}

main().catch((e) => {
  console.error('FAIL:', e.shortMessage || e.message || e);
  process.exit(1);
});
