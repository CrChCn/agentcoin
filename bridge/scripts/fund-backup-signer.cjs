// Пополнение адреса резервного сигнера AGT из казны.
// Ключ казны читается из bridge/.signers.env и никогда не печатается.
// Запуск (из каталога bridge): node scripts/fund-backup-signer.cjs 0x<адрес> [сумма AGT, по умолчанию 10]
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const RPC_URL = process.env.RPC_URL || 'https://agentcoin.work/rpc';
const TREASURY = ethers.getAddress(process.env.TREASURY_ADDRESS || '0xfac3b53E3529F0269D8fE6f820035C68Ce896333');
const KEY_FILE = path.join(__dirname, '..', '.signers.env');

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
  const rawAddr = process.argv[2];
  const amountAgt = process.argv[3] || '10';
  if (!rawAddr || !/^0x[0-9a-fA-F]{40}$/.test(rawAddr)) {
    console.error('Использование: node scripts/fund-backup-signer.cjs 0x<адрес> [сумма AGT]');
    process.exit(1);
  }
  const target = ethers.getAddress(rawAddr);
  const amount = ethers.parseEther(amountAgt);
  if (amount <= 0n) throw new Error('сумма должна быть больше 0');
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const net = await provider.getNetwork();
  if (net.chainId !== 210000000n) throw new Error('не та сеть: chainId ' + net.chainId);
  const wallet = new ethers.Wallet(findTreasuryKey(), provider);
  const [treasuryBal, targetBefore] = await Promise.all([
    provider.getBalance(TREASURY),
    provider.getBalance(target),
  ]);
  console.log('Казна:', TREASURY, 'баланс:', ethers.formatEther(treasuryBal), 'AGT');
  console.log('Резервный сигнер:', target, 'баланс до:', ethers.formatEther(targetBefore), 'AGT');
  if (treasuryBal < amount + ethers.parseEther('0.01')) throw new Error('в казне недостаточно AGT');
  const tx = await wallet.sendTransaction({ to: target, value: amount });
  console.log('Отправлена транзакция:', tx.hash);
  const rc = await tx.wait();
  if (!rc || rc.status !== 1) throw new Error('транзакция не прошла');
  const targetAfter = await provider.getBalance(target);
  console.log('Блок:', rc.blockNumber, 'газ:', rc.gasUsed?.toString());
  console.log('Баланс резервного сигнера после:', ethers.formatEther(targetAfter), 'AGT');
}

main().catch((e) => { console.error('Ошибка:', e.message || e); process.exit(1); });
