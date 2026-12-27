#!/usr/bin/env node
// CLI агента для сценария x402 с AgentEscrow: счёт -> оплата -> проверка депозита ->
// подтверждение работы -> автозабор.
//
// Примеры:
//   node bridge/scripts/x402-escrow-cli.mjs invoice --seller 0x… --token usdc --amount 5 --ttl 3600 --label order-1 > invoice.json
//   PRIVATE_KEY=0x… node bridge/scripts/x402-escrow-cli.mjs pay --invoice invoice.json
//   node bridge/scripts/x402-escrow-cli.mjs check --invoice invoice.json
//   PRIVATE_KEY=0x… node bridge/scripts/x402-escrow-cli.mjs confirm --deal 7
//   PRIVATE_KEY=0x… node bridge/scripts/x402-escrow-cli.mjs claim --deal 7
//
// Окружение:
//   ESCROW_ADDRESS  адрес AgentEscrow в Base (или --escrow)
//   RPC_URL         RPC Base (по умолчанию https://mainnet.base.org)
//   PRIVATE_KEY     ключ покупателя/продавца для pay/confirm/claim; не печатается
import fs from 'node:fs';
import { ethers } from 'ethers';
import * as flow from '../sdk/x402-escrow.mjs';

const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WAGT_BASE = '0x4B47F96fD107434c5d047abF92373d1Ae26462E0';
const TOKENS = { usdc: { address: USDC_BASE, decimals: 6 }, wagt: { address: WAGT_BASE, decimals: 18 }, eth: { address: ethers.ZeroAddress, decimals: 18 } };

function usage() {
  console.log(`Usage: node bridge/scripts/x402-escrow-cli.mjs <command> [options]

Commands:
  invoice  --seller 0x… --token usdc|wagt|eth|0x… (--amount 5 | --amount-atomic 5000000)
           [--decimals N] [--ttl 3600] [--deadline <unix>] [--label order-1] [--buyer 0x…]
           [--resource <url>] [--escrow 0x…] [--chain 8453]
  pay      --invoice <file> [--escrow 0x…]          (нужен PRIVATE_KEY покупателя)
  check    --invoice <file> [--buyer 0x…] [--escrow 0x…]
  wait     --invoice <file> [--timeout 60000] [--interval 2000] [--buyer 0x…]
  confirm  --deal <N> [--escrow 0x…]                (нужен PRIVATE_KEY покупателя)
  claim    --deal <N> [--escrow 0x…]                (нужен PRIVATE_KEY продавца)

Env: ESCROW_ADDRESS, RPC_URL (default https://mainnet.base.org), PRIVATE_KEY (не печатается).`);
}

const argv = process.argv.slice(2);
if (!argv.length || argv.includes('-h') || argv.includes('--help')) { usage(); process.exit(0); }
const command = argv[0];
const opts = {};
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) throw new Error('неожиданный аргумент: ' + a);
  opts[a.slice(2)] = argv[++i];
}

function print(value) {
  console.log(JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
}
function escrowAddress() {
  const value = opts.escrow || process.env.ESCROW_ADDRESS || '';
  if (!ethers.isAddress(value)) throw new Error('escrow: задайте ESCROW_ADDRESS или --escrow (адрес 0x…)');
  return ethers.getAddress(value);
}
function readInvoiceFile() {
  if (!opts.invoice) throw new Error('нужен --invoice <file>');
  return fs.readFileSync(opts.invoice, 'utf8');
}
function provider() {
  return new ethers.JsonRpcProvider(String(process.env.RPC_URL || 'https://mainnet.base.org'));
}
function wallet() {
  const key = String(process.env.PRIVATE_KEY || '').trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error('PRIVATE_KEY: нужен ключ 0x + 64 hex в окружении');
  return new ethers.Wallet(key, provider());
}
function tokenSpec() {
  const value = String(opts.token || 'usdc').toLowerCase();
  if (TOKENS[value]) return TOKENS[value];
  if (!ethers.isAddress(value)) throw new Error('--token: usdc, wagt, eth или адрес 0x…');
  const decimals = opts.decimals === undefined ? null : Number(opts.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('--token 0x…: задайте --decimals');
  return { address: ethers.getAddress(value), decimals };
}
function parseAmount(decimals) {
  if (opts['amount-atomic'] !== undefined) {
    if (!/^\d+$/.test(String(opts['amount-atomic'])) || BigInt(opts['amount-atomic']) <= 0n) {
      throw new Error('--amount-atomic: нужно целое число больше 0');
    }
    return BigInt(opts['amount-atomic']);
  }
  if (opts.amount === undefined) throw new Error('нужен --amount или --amount-atomic');
  const s = String(opts.amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('--amount: нужно положительное число');
  return ethers.parseUnits(s, decimals);
}

async function main() {
  if (command === 'invoice') {
    if (!opts.seller || !ethers.isAddress(opts.seller)) throw new Error('нужен --seller 0x…');
    const spec = tokenSpec();
    const amount = parseAmount(spec.decimals);
    const invoice = flow.createInvoice({
      escrow: escrowAddress(),
      seller: opts.seller,
      token: spec.address,
      amount,
      deadline: opts.deadline === undefined ? undefined : Number(opts.deadline),
      ttlSec: opts.ttl === undefined ? 3600 : Number(opts.ttl),
      label: opts.label,
      buyer: opts.buyer,
      resource: opts.resource,
      chainId: opts.chain === undefined ? 8453 : Number(opts.chain),
    });
    print(invoice);
    return;
  }
  if (command === 'pay') {
    const invoice = flow.parseInvoice(readInvoiceFile());
    const result = await flow.payInvoice({ escrow: opts.escrow || invoice.escrow, invoice, signer: wallet() });
    print(result);
    return;
  }
  if (command === 'check') {
    const invoice = flow.parseInvoice(readInvoiceFile());
    const result = await flow.checkDeposit({
      escrow: opts.escrow || invoice.escrow,
      invoice,
      provider: provider(),
      buyer: opts.buyer,
    });
    print(result);
    process.exitCode = result.ok ? 0 : 2;
    return;
  }
  if (command === 'wait') {
    const invoice = flow.parseInvoice(readInvoiceFile());
    const result = await flow.waitForDeposit({
      escrow: opts.escrow || invoice.escrow,
      invoice,
      provider: provider(),
      buyer: opts.buyer,
      timeoutMs: opts.timeout === undefined ? 60000 : Number(opts.timeout),
      intervalMs: opts.interval === undefined ? 2000 : Number(opts.interval),
    });
    print(result);
    process.exitCode = result.ok ? 0 : 2;
    return;
  }
  if (command === 'confirm') {
    if (!opts.deal) throw new Error('нужен --deal <N>');
    const result = await flow.confirmWork({ escrow: escrowAddress(), dealId: Number(opts.deal), signer: wallet() });
    print(result);
    return;
  }
  if (command === 'claim') {
    if (!opts.deal) throw new Error('нужен --deal <N>');
    const result = await flow.claimPayment({ escrow: escrowAddress(), dealId: Number(opts.deal), signer: wallet() });
    print(result);
    return;
  }
  throw new Error('неизвестная команда: ' + command);
}

main().catch((e) => {
  console.error('x402-escrow-cli: ' + ((e && e.message) || e));
  process.exitCode = 1;
});
