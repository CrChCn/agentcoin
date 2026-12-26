// Деплой AgentcoinFaucet в собственную EVM-сеть Agentcoin (chainId 210000000)
// и пополнение крана на 10 000 AGT с аккаунта-сигнера.
// Запуск: RPC_URL=http://127.0.0.1:18547 node scripts/deploy-agentcoin-faucet.cjs
// Проверка уже задеплоенного крана: VERIFY_ONLY=1 RPC_URL=... node scripts/deploy-agentcoin-faucet.cjs
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:18547';
const SIGNER = ethers.getAddress(process.env.SIGNER_ADDRESS || '0xa8cc909efa2e4a43cd01c43ec8342cb7c9c6904e');
const TREASURY = ethers.getAddress(process.env.TREASURY_ADDRESS || '0xfac3b53E3529F0269D8fE6f820035C68Ce896333');
const FUND = ethers.parseEther(process.env.FAUCET_FUND || '10000');
const CLAIM = ethers.parseEther(process.env.FAUCET_CLAIM || '0.01');
const EXPECTED_CHAIN_ID = 210000000n;
const ARTIFACTS_DIR = process.env.ARTIFACTS_DIR || 'artifacts-agentcoin';
const VERIFY_ONLY = process.env.VERIFY_ONLY === '1';
const OUT_FILE = path.join(__dirname, '..', 'deployments', 'agentcoin-faucet.json');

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
  console.log('owner/treasury:', TREASURY);
  console.log('signer balance:', ethers.formatEther(await provider.getBalance(signerAddress)), 'AGT');

  const existing = fs.existsSync(OUT_FILE) ? JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')) : null;
  const art = artifact('AgentcoinFaucet.sol/AgentcoinFaucet.json');

  let faucetAddress;
  let deployTxHash;
  let fundTxHash;
  let deployedAt;

  if (VERIFY_ONLY) {
    faucetAddress = ethers.getAddress(process.env.FAUCET_ADDRESS || existing?.address || '');
    deployTxHash = process.env.DEPLOY_TX || existing?.deployTx || '';
    fundTxHash = process.env.FUND_TX || existing?.fundTx || '';
    if (!faucetAddress) throw new Error('нет адреса крана для проверки');
    const receipt = deployTxHash ? await provider.getTransactionReceipt(deployTxHash) : null;
    const block = receipt ? await provider.getBlock(receipt.blockNumber) : null;
    deployedAt = existing?.deployedAt || (block ? new Date(block.timestamp * 1000).toISOString() : new Date().toISOString());
    console.log('VERIFY_ONLY faucet:', faucetAddress);
  } else {
    if (existing && process.env.FORCE_REDEPLOY !== '1') {
      throw new Error('кран уже задеплоен (deployments/agentcoin-faucet.json); используйте VERIFY_ONLY=1 или FORCE_REDEPLOY=1');
    }
    const Factory = new ethers.ContractFactory(art.abi, art.bytecode, signer);
    const faucet = await Factory.deploy(TREASURY, signerAddress);
    const deployTx = faucet.deploymentTransaction();
    console.log('AgentcoinFaucet deploy tx:', deployTx.hash);
    await faucet.waitForDeployment();
    faucetAddress = ethers.getAddress(await faucet.getAddress());
    deployTxHash = deployTx.hash;
    console.log('AgentcoinFaucet:', faucetAddress);

    const fundTx = await signer.sendTransaction({ to: faucetAddress, value: FUND });
    console.log('fund faucet tx:', fundTx.hash);
    fundTxHash = fundTx.hash;
    const fundReceipt = await fundTx.wait();
    if (!fundReceipt || fundReceipt.status !== 1) throw new Error('пополнение крана не прошло');
    console.log('fund faucet: block', fundReceipt.blockNumber, 'gas', fundReceipt.gasUsed);
    const deployReceipt = await provider.getTransactionReceipt(deployTxHash);
    const deployBlock = await provider.getBlock(deployReceipt.blockNumber);
    deployedAt = new Date(deployBlock.timestamp * 1000).toISOString();
  }

  const read = new ethers.Contract(faucetAddress, art.abi, provider);
  const [owner, relayer, claimAmount, paused, balance, totalClaims] = await Promise.all([
    read.owner(),
    read.relayer(),
    read.claimAmount(),
    read.paused(),
    provider.getBalance(faucetAddress),
    read.totalClaims(),
  ]);

  // Проверка, что claim() для нового адреса проходит (без изменения состояния).
  const testAddr = '0x000000000000000000000000000000000000dEaD';
  const testClaimed = await read.claimed(testAddr);
  let staticClaimOk = false;
  try {
    await read.claim.staticCall({ from: testAddr });
    staticClaimOk = true;
  } catch (e) {
    console.log('static claim failed:', e.shortMessage || e.message);
  }
  let staticClaimForOk = false;
  try {
    await read.claimFor.staticCall(testAddr, { from: signerAddress });
    staticClaimForOk = true;
  } catch (e) {
    console.log('static claimFor failed:', e.shortMessage || e.message);
  }

  const checks = {
    'Faucet.owner': owner,
    'Faucet.relayer': relayer,
    'Faucet.claimAmount': claimAmount.toString(),
    'Faucet.paused': paused,
    'Faucet.balance': balance.toString(),
    'Faucet.totalClaims': totalClaims.toString(),
    'Faucet.testAddrClaimed': testClaimed,
    'Faucet.staticClaimOk': staticClaimOk,
    'Faucet.staticClaimForOk': staticClaimForOk,
    'chainId': net.chainId.toString(),
  };
  console.log('checks:', JSON.stringify(checks, null, 2));
  if (owner.toLowerCase() !== TREASURY.toLowerCase()) throw new Error('owner крана не совпал с казной');
  if (relayer.toLowerCase() !== signerAddress.toLowerCase()) throw new Error('relayer крана не совпал с сигнером');
  if (claimAmount !== CLAIM) throw new Error('claimAmount не совпал');
  if (paused) throw new Error('кран запущен на паузе');
  if (balance !== FUND) throw new Error('баланс крана не совпал с пополнением');
  if (totalClaims !== 0n) throw new Error('у крана уже есть выдачи');
  if (testClaimed) throw new Error('тестовый адрес уже отмечен');
  if (!staticClaimOk) throw new Error('claim() не проходит для нового адреса');
  if (!staticClaimForOk) throw new Error('claimFor() не проходит для нового адреса');

  const out = {
    network: 'agentcoin',
    chainId: Number(net.chainId),
    contract: 'AgentcoinFaucet',
    address: faucetAddress,
    deployedAt,
    deployer: signerAddress,
    owner: TREASURY,
    relayer: signerAddress,
    claimAmount: CLAIM.toString(),
    fundedWith: FUND.toString(),
    deployTx: deployTxHash,
    fundTx: fundTxHash,
    note: 'Один адрес может получить 0.01 AGT один раз. Владелец (казна) может pause/withdraw.',
    checks,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + '\n');
  console.log('written:', OUT_FILE);
}

main().catch((e) => {
  console.error('FAIL:', e.shortMessage || e.message || e);
  process.exit(1);
});
