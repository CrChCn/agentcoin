// Деплой слоя доверия агентов на Base: AgentWalletFactory, AgentStake,
// AgentReputationRegistry, AgentEscrow. AgentWallet создаётся фабрикой для каждого агента.
//
// Запуск:
//   cd bridge
//   DRY_RUN=1 node node_modules/hardhat/internal/cli/cli.js run --network base scripts/deploy-agent-protocol.cjs
//   DEPLOYER_KEY=0x… node node_modules/hardhat/internal/cli/cli.js run --network base scripts/deploy-agent-protocol.cjs
//
// Переменные окружения (необязательные):
//   WAGT_ADDRESS, USDC_ADDRESS, GOVERNANCE_ADDRESS, ARBITER_ADDRESS, TREASURY_ADDRESS,
//   ATTESTOR_ADDRESS, DISPUTE_WINDOW (секунды), STAKE_COOLDOWN (секунды),
//   RENOUNCE_DEPLOYER_ADMIN=1 — снять DEFAULT_ADMIN_ROLE с деплоера после выдачи ролей Safe.
//
// По умолчанию governance/arbiter/treasury/attestor — Safe 3/5 Agentcoin на Base.
// После деплоя: RECORDER_ROLE в реестре и SLASHER_ROLE в залоге получает эскроу;
// ATTESTOR_ROLE — адрес ATTESTOR_ADDRESS; DEFAULT_ADMIN_ROLE — GOVERNANCE_ADDRESS.
const hre = require('hardhat');
const fs = require('node:fs');
const path = require('node:path');

const BASE = {
  wagt: '0x4B47F96fD107434c5d047abF92373d1Ae26462E0',
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  safe: '0xCDa478a410038dc069C0e6B28254E073D61f50cf',
  deployer: '0xfac3b53E3529F0269D8fE6f820035C68Ce896333',
};
const DISPUTE_WINDOW_DEFAULT = 3 * 24 * 3600; // 3 дня
const STAKE_COOLDOWN_DEFAULT = 3 * 24 * 3600; // 3 дня

function addrFromEnv(ethers, name, fallback) {
  const raw = (process.env[name] || fallback || '').trim();
  if (!raw) throw new Error(`не задан ${name}`);
  return ethers.getAddress(raw);
}

 function uintFromEnv(name, fallback) {
  const raw = (process.env[name] || '').trim();
  const n = raw ? Number(raw) : fallback;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} должен быть положительным целым числом секунд`);
  return n;
}

async function sendAndWait(txPromise) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  return { txHash: tx.hash, block: receipt.blockNumber };
}

async function main() {
  const { ethers, network } = hre;
  const signers = await ethers.getSigners();
  const dryRun = process.env.DRY_RUN === '1';
  const deployer = signers[0];
  if (!deployer && !dryRun) throw new Error('нет подписанта: задай DEPLOYER_KEY');
  const deployerAddress = deployer ? deployer.address : addrFromEnv(ethers, 'DEPLOYER_ADDRESS', BASE.deployer);
  const chainId = Number((await ethers.provider.getNetwork()).chainId);

  const wagt = addrFromEnv(ethers, 'WAGT_ADDRESS', BASE.wagt);
  const usdc = addrFromEnv(ethers, 'USDC_ADDRESS', BASE.usdc);
  const governance = addrFromEnv(ethers, 'GOVERNANCE_ADDRESS', BASE.safe);
  const arbiter = addrFromEnv(ethers, 'ARBITER_ADDRESS', governance);
  const treasury = addrFromEnv(ethers, 'TREASURY_ADDRESS', governance);
  const attestor = addrFromEnv(ethers, 'ATTESTOR_ADDRESS', governance);
  const disputeWindow = uintFromEnv('DISPUTE_WINDOW', DISPUTE_WINDOW_DEFAULT);
  const stakeCooldown = uintFromEnv('STAKE_COOLDOWN', STAKE_COOLDOWN_DEFAULT);

  for (const [name, addr] of [['wAGT', wagt], ['USDC', usdc], ['governance', governance], ['arbiter', arbiter], ['treasury', treasury], ['attestor', attestor]]) {
    if (addr === ethers.ZeroAddress) throw new Error(`${name} не может быть нулевым адресом`);
  }
  for (const [name, addr] of [['wAGT', wagt], ['USDC', usdc]]) {
    const code = await ethers.provider.getCode(addr);
    if (code === '0x') throw new Error(`нет кода ${name} по адресу ${addr} в сети ${network.name}`);
  }

  const balance = await ethers.provider.getBalance(deployerAddress);
  const plan = {
    network: network.name,
    chainId,
    deployer: deployerAddress,
    deployerEth: ethers.formatEther(balance),
    args: {
      wagt,
      usdc,
      governance,
      arbiter,
      treasury,
      attestor,
      disputeWindow,
      stakeCooldown,
      renounceDeployerAdmin: process.env.RENOUNCE_DEPLOYER_ADMIN === '1',
    },
  };
  console.log('network:', network.name, 'chainId:', chainId, 'dryRun:', dryRun);
  console.log(JSON.stringify(plan, null, 2));

  if (dryRun) {
    console.log('DRY_RUN=1: транзакции не отправлялись');
    return;
  }

  if (balance === 0n) {
    throw new Error('на деплойере нет ETH — деплой невозможен, пополни кошелёк или запусти с DRY_RUN=1');
  }

  const outcomes = [];
  async function deploy(name, factoryName, args) {
    const Factory = await ethers.getContractFactory(factoryName, deployer);
    const contract = await Factory.deploy(...args);
    const tx = contract.deploymentTransaction();
    const receipt = await tx.wait();
    await contract.waitForDeployment();
    const address = await contract.getAddress();
    console.log(`${name}: ${address} (tx ${tx.hash}, block ${receipt.blockNumber})`);
    outcomes.push({ name, address, txHash: tx.hash, block: receipt.blockNumber, args });
    return contract;
  }

  // Порядок: реестр и залог → эскроу (нужны их адреса) → фабрика кошельков.
  const registry = await deploy('AgentReputationRegistry', 'AgentReputationRegistry', [deployer.address]);
  const registryAddr = await registry.getAddress();
  const stake = await deploy('AgentStake', 'AgentStake', [deployer.address, treasury, stakeCooldown]);
  const stakeAddr = await stake.getAddress();
  const escrow = await deploy('AgentEscrow', 'AgentEscrow', [
    deployer.address,
    arbiter,
    registryAddr,
    stakeAddr,
    disputeWindow,
  ]);
  const escrowAddr = await escrow.getAddress();
  const factory = await deploy('AgentWalletFactory', 'AgentWalletFactory', []);

  // Токены залога включаем от имени деплоера-админа до передачи admin в Safe.
  const roleTxs = [];
  roleTxs.push({ what: 'stake.setToken(wAGT,true)', ...(await sendAndWait(stake.setToken(wagt, true))) });
  roleTxs.push({ what: 'stake.setToken(USDC,true)', ...(await sendAndWait(stake.setToken(usdc, true))) });
  roleTxs.push({ what: 'registry.RECORDER_ROLE -> escrow', ...(await sendAndWait(registry.grantRole(await registry.RECORDER_ROLE(), escrowAddr))) });
  roleTxs.push({ what: 'registry.ATTESTOR_ROLE -> attestor', ...(await sendAndWait(registry.grantRole(await registry.ATTESTOR_ROLE(), attestor))) });
  roleTxs.push({ what: 'stake.SLASHER_ROLE -> escrow', ...(await sendAndWait(stake.grantRole(await stake.SLASHER_ROLE(), escrowAddr))) });

  const sameAsDeployer = governance.toLowerCase() === deployer.address.toLowerCase();
  if (!sameAsDeployer) {
    roleTxs.push({ what: 'registry.DEFAULT_ADMIN_ROLE -> governance', ...(await sendAndWait(registry.grantRole(await registry.DEFAULT_ADMIN_ROLE(), governance))) });
    roleTxs.push({ what: 'stake.DEFAULT_ADMIN_ROLE -> governance', ...(await sendAndWait(stake.grantRole(await stake.DEFAULT_ADMIN_ROLE(), governance))) });
    roleTxs.push({ what: 'escrow.DEFAULT_ADMIN_ROLE -> governance', ...(await sendAndWait(escrow.grantRole(await escrow.DEFAULT_ADMIN_ROLE(), governance))) });
  }
  const renounced = process.env.RENOUNCE_DEPLOYER_ADMIN === '1' && !sameAsDeployer;
  if (renounced) {
    const role = await registry.DEFAULT_ADMIN_ROLE();
    roleTxs.push({ what: 'registry renounce DEFAULT_ADMIN_ROLE', ...(await sendAndWait(registry.renounceRole(role, deployer.address))) });
    roleTxs.push({ what: 'stake renounce DEFAULT_ADMIN_ROLE', ...(await sendAndWait(stake.renounceRole(role, deployer.address))) });
    roleTxs.push({ what: 'escrow renounce DEFAULT_ADMIN_ROLE', ...(await sendAndWait(escrow.renounceRole(role, deployer.address))) });
  }
  for (const r of roleTxs) console.log(`role: ${r.what} -> tx ${r.txHash} block ${r.block}`);

  const checks = {
    walletFactoryCode: (await ethers.provider.getCode(await factory.getAddress())) !== '0x',
    registryRecorder: await registry.hasRole(await registry.RECORDER_ROLE(), escrowAddr),
    stakeSlasher: await stake.hasRole(await stake.SLASHER_ROLE(), escrowAddr),
    registryAttestor: await registry.hasRole(await registry.ATTESTOR_ROLE(), attestor),
    governanceAdmin: await registry.hasRole(await registry.DEFAULT_ADMIN_ROLE(), governance),
    deployerAdminAfter: await registry.hasRole(await registry.DEFAULT_ADMIN_ROLE(), deployer.address),
    wagtAllowedInStake: await stake.supportedToken(wagt),
    usdcAllowedInStake: await stake.supportedToken(usdc),
  };
  console.log('checks:', JSON.stringify(checks, null, 2));

  const out = {
    network: network.name,
    chainId,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    contracts: {
      AgentWalletFactory: await factory.getAddress(),
      AgentStake: stakeAddr,
      AgentReputationRegistry: registryAddr,
      AgentEscrow: escrowAddr,
    },
    walletImplementationNote: 'AgentWallet создаётся фабрикой: factory.createWallet(salt); адрес — factory.walletOf(owner)',
    args: plan.args,
    deployments: outcomes,
    roleTxs,
    checks,
    renouncedDeployerAdmin: renounced,
  };
  const file = path.join(__dirname, '..', 'deployments', 'agent-protocol-' + network.name + '.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  console.log('written:', file);
  if (!checks.wagtAllowedInStake || !checks.usdcAllowedInStake) {
    console.log('ВНИМАНИЕ: токены залога не включены — проверь права admin и повтори setToken.');
  }
}

main().catch((e) => { console.error('FAIL:', e.message || e); process.exit(1); });
