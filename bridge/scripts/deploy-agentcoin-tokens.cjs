// Деплой AGTC, AGTV, AGTQ в сеть Agentcoin (chainId 210000000).
// Начальный выпуск каждого токена: 1 000 000, 18 знаков, держатель и админ — казна.
// Запуск: RPC_URL=http://127.0.0.1:18547 node scripts/deploy-agentcoin-tokens.cjs
// Проверка: VERIFY_ONLY=1 RPC_URL=... node scripts/deploy-agentcoin-tokens.cjs
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:18547';
const SIGNER = ethers.getAddress(process.env.SIGNER_ADDRESS || '0xa8cc909efa2e4a43cd01c43ec8342cb7c9c6904e');
const TREASURY = ethers.getAddress(process.env.TREASURY_ADDRESS || '0xfac3b53E3529F0269D8fE6f820035C68Ce896333');
const SUPPLY = ethers.parseEther(process.env.TOKEN_SUPPLY || '1000000');
const EXPECTED_CHAIN_ID = 210000000n;
const ARTIFACTS_DIR = process.env.ARTIFACTS_DIR || 'artifacts-agentcoin';
const VERIFY_ONLY = process.env.VERIFY_ONLY === '1';
const OUT_FILE = path.join(__dirname, '..', 'deployments', 'agentcoin-tokens.json');
const TOKENS = [
  { key: 'AGTC', name: 'AGTC', symbol: 'AGTC' },
  { key: 'AGTV', name: 'AGTV', symbol: 'AGTV' },
  { key: 'AGTQ', name: 'AGTQ', symbol: 'AGTQ' },
];

function artifact(rel) {
  const p = path.join(__dirname, '..', ARTIFACTS_DIR, 'contracts', rel);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL, undefined, { pollingInterval: 1500 });
  const net = await provider.getNetwork();
  if (net.chainId !== EXPECTED_CHAIN_ID) throw new Error(`не та сеть: chainId ${net.chainId}`);
  const signer = await provider.getSigner(SIGNER);
  const signerAddress = await signer.getAddress();
  if (signerAddress.toLowerCase() !== SIGNER.toLowerCase()) throw new Error('адрес сигнера не совпал');
  console.log('chainId:', net.chainId.toString(), 'signer:', signerAddress);
  console.log('signer balance:', ethers.formatEther(await provider.getBalance(signerAddress)), 'AGT');

  const existing = fs.existsSync(OUT_FILE) ? JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')) : null;
  const art = artifact('AgentcoinToken.sol/AgentcoinToken.json');
  const out = existing || { network: 'agentcoin', chainId: Number(net.chainId), tokens: {}, checks: {} };

  for (const t of TOKENS) {
    const prev = out.tokens[t.key];
    let address;
    if (VERIFY_ONLY) {
      if (!prev || !prev.address) throw new Error(`нет адреса ${t.key}`);
      address = ethers.getAddress(prev.address);
    } else if (prev && prev.address) {
      address = ethers.getAddress(prev.address);
      console.log(`${t.key}: уже задеплоен`, address);
    } else {
      const Factory = new ethers.ContractFactory(art.abi, art.bytecode, signer);
      const token = await Factory.deploy(t.name, t.symbol, SUPPLY, TREASURY, TREASURY);
      const tx = token.deploymentTransaction();
      console.log(`${t.key} deploy tx:`, tx.hash);
      await token.waitForDeployment();
      address = ethers.getAddress(await token.getAddress());
      const receipt = await provider.getTransactionReceipt(tx.hash);
      const block = await provider.getBlock(receipt.blockNumber);
      out.tokens[t.key] = {
        name: t.name,
        symbol: t.symbol,
        decimals: 18,
        initialSupply: SUPPLY.toString(),
        initialHolder: TREASURY,
        admin: TREASURY,
        address,
        deployTx: tx.hash,
        block: receipt.blockNumber,
        deployedAt: new Date(block.timestamp * 1000).toISOString(),
      };
      console.log(`${t.key}:`, address);
    }
    const read = new ethers.Contract(address, art.abi, provider);
    const [name, symbol, decimals, totalSupply, balTreasury, adminRole, minterRole, code] = await Promise.all([
      read.name(),
      read.symbol(),
      read.decimals(),
      read.totalSupply(),
      read.balanceOf(TREASURY),
      read.hasRole(await read.DEFAULT_ADMIN_ROLE(), TREASURY),
      read.hasRole(await read.MINTER_ROLE(), TREASURY),
      provider.getCode(address),
    ]);
    const c = {
      name, symbol, decimals: decimals.toString(), totalSupply: totalSupply.toString(),
      treasuryBalance: balTreasury.toString(), treasuryIsAdmin: adminRole,
      treasuryIsMinter: minterRole, hasCode: code !== '0x',
    };
    out.checks[t.key] = c;
    console.log(t.key, 'checks:', JSON.stringify(c));
    if (name !== t.name || symbol !== t.symbol) throw new Error(`${t.key}: неверные метаданные`);
    if (totalSupply !== SUPPLY || balTreasury !== SUPPLY) throw new Error(`${t.key}: выпуск не совпал`);
    if (!adminRole || !minterRole || code === '0x') throw new Error(`${t.key}: роли или код неверны`);
  }

  out.checkedAt = new Date().toISOString();
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + '\n');
  console.log('saved', OUT_FILE);
}

main().catch((e) => { console.error(e); process.exit(1); });
