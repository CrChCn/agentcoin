// Передача стартовой доли AGTC, AGTV, AGTQ из казны на адрес пользователя.
// Ключ казны читается из bridge/.signers.env и никогда не печатается.
// Запуск: node scripts/distribute-agentcoin-tokens.cjs
// Проверка: VERIFY_ONLY=1 node scripts/distribute-agentcoin-tokens.cjs
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const RPC_URL = process.env.RPC_URL || 'https://agentcoin.work/rpc';
const TREASURY = ethers.getAddress(process.env.TREASURY_ADDRESS || '0xfac3b53E3529F0269D8fE6f820035C68Ce896333');
const USER = ethers.getAddress(process.env.USER_ADDRESS || '0x449f82ccb0cd45EF761E10a2bb7010D524d71498');
const AMOUNT = ethers.parseEther(process.env.START_AMOUNT || '100000');
const VERIFY_ONLY = process.env.VERIFY_ONLY === '1';
const DEPLOY_FILE = path.join(__dirname, '..', 'deployments', 'agentcoin-tokens.json');
const KEY_FILE = path.join(__dirname, '..', '.signers.env');
const ERC20_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)',
];

function findTreasuryKey() {
  const text = fs.readFileSync(KEY_FILE, 'utf8');
  for (const m of text.matchAll(/(?:0x)?([0-9a-fA-F]{64})/g)) {
    const key = '0x' + m[1];
    try {
      if (new ethers.Wallet(key).address.toLowerCase() === TREASURY.toLowerCase()) return key;
    } catch { /* не ключ secp256k1 */ }
  }
  throw new Error('ключ казны не найден в .signers.env');
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const net = await provider.getNetwork();
  if (net.chainId !== 210000000n) throw new Error(`не та сеть: chainId ${net.chainId}`);
  const dep = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
  const wallet = VERIFY_ONLY ? null : new ethers.Wallet(findTreasuryKey(), provider);
  if (wallet) console.log('treasury signer:', wallet.address, 'balance:', ethers.formatEther(await provider.getBalance(wallet.address)), 'AGT');

  for (const key of ['AGTC', 'AGTV', 'AGTQ']) {
    const t = dep.tokens[key];
    const c = new ethers.Contract(t.address, ERC20_ABI, wallet || provider);
    if (!VERIFY_ONLY) {
      const bal = await c.balanceOf(TREASURY);
      const have = await c.balanceOf(USER);
      if (bal < AMOUNT) throw new Error(`${key}: в казне мало токенов (${ethers.formatEther(bal)})`);
      if (have >= AMOUNT) {
        console.log(`${key}: у пользователя уже ${ethers.formatEther(have)}, перевод не нужен`);
      } else {
        const tx = await c.transfer(USER, AMOUNT);
        console.log(`${key} transfer tx:`, tx.hash);
        const rc = await tx.wait();
        if (!rc || rc.status !== 1) throw new Error(`${key}: перевод не прошёл`);
        t.distribution = { ...(t.distribution || {}), to: USER, amount: AMOUNT.toString(), tx: tx.hash, block: rc.blockNumber };
        console.log(`${key}: блок ${rc.blockNumber}, газ ${rc.gasUsed}`);
      }
    }
    const [sym, dec, treasuryBal, userBal] = await Promise.all([c.symbol(), c.decimals(), c.balanceOf(TREASURY), c.balanceOf(USER)]);
    console.log(`${key} (${sym}, ${dec}): казна ${ethers.formatEther(treasuryBal)}, пользователь ${ethers.formatEther(userBal)}`);
    t.holderBalances = { treasury: treasuryBal.toString(), user: userBal.toString() };
    if (userBal < AMOUNT) throw new Error(`${key}: у пользователя меньше ${ethers.formatEther(AMOUNT)}`);
  }
  dep.holders = { treasury: TREASURY, user: USER, startAmount: AMOUNT.toString() };
  dep.checkedAt = new Date().toISOString();
  if (!VERIFY_ONLY) fs.writeFileSync(DEPLOY_FILE, JSON.stringify(dep, null, 2) + '\n');
  console.log('saved', DEPLOY_FILE);
}

main().catch((e) => { console.error(e); process.exit(1); });
