// Agentcoin x402 escrow flow — счёт с уникальным invoiceId, оплата через AgentEscrow,
// проверка депозита и подтверждение работы. Требует ethers v6.
//
// Как это работает:
//   1) продавец (API, платный ресурс x402) выставляет счёт createInvoice(...) с уникальным
//      invoiceId и отдаёт его покупателю (JSON, например в ответе HTTP 402);
//   2) покупатель платит по счёту payInvoice(...): approve токена (если нужно) и createDeal;
//   3) продавец проверяет депозит checkDeposit(...) или ждёт его waitForDeposit(...) —
//      поля сделки в цепи сверяются со счётом (эскроу, продавец, токен, сумма, срок, покупатель);
//   4) после выдачи работы покупатель подтверждает её confirmWork(...) — release;
//   5) если покупатель молчит, продавец забирает оплату claimPayment(...) после
//      deadline + disputeWindow.
import fs from 'node:fs';
import { ethers } from 'ethers';
import { invoiceId as makeInvoiceId, parseDeal, DEAL_STATUS } from './agent-trust.mjs';

export const ESCROW_ABI = JSON.parse(
  fs.readFileSync(new URL('../abis/AgentEscrow.json', import.meta.url), 'utf8')
);

export const INVOICE_KIND = 'agentcoin-escrow-invoice';
export const INVOICE_VERSION = 1;

const ZERO = ethers.ZeroAddress;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO32_RE = /^0x0{64}$/;

const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
];

function checksum(value, name) {
  if (!ethers.isAddress(value)) throw new Error(`${name}: нужен адрес 0x…`);
  return ethers.getAddress(value);
}

function tokenAddress(value) {
  if (value === undefined || value === null || value === '' || value === ZERO || value === 'eth' || value === 'ETH') {
    return ZERO;
  }
  return checksum(value, 'token');
}

function toProvider(value) {
  if (!value) throw new Error('нужен provider');
  if (typeof value === 'string') return new ethers.JsonRpcProvider(value);
  return value;
}

function escrowContract(address, runner) {
  return new ethers.Contract(checksum(address, 'escrow'), ESCROW_ABI, runner);
}

function same(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function openDeal(raw) {
  const get = (name, index) => (raw && raw[name] !== undefined ? raw[name] : raw[index]);
  return {
    buyer: get('buyer', 0),
    seller: get('seller', 1),
    token: get('token', 2),
    amount: BigInt(get('amount', 3)),
    invoiceId: String(get('invoiceId', 4)).toLowerCase(),
    deadline: Number(get('deadline', 5)),
    status: Number(get('status', 8)),
    statusName: DEAL_STATUS[Number(get('status', 8))] || 'unknown',
  };
}

async function chainNow(provider) {
  const block = await provider.getBlock('latest');
  return Number(block.timestamp);
}

/**
 * Выставить счёт для AgentEscrow в сценарии x402.
 * Без label invoiceId случайный (32 байта); с label — keccak256(label).
 * Возвращает JSON-безопасный объект (amount — строка в минимальных единицах токена).
 */
export function createInvoice({
  escrow,
  seller,
  token = ZERO,
  amount,
  deadline,
  invoiceId,
  label,
  chainId = 8453,
  ttlSec = 3600,
  now,
  buyer,
  resource,
} = {}) {
  const escrowAddr = checksum(escrow, 'escrow');
  const sellerAddr = checksum(seller, 'seller');
  const tokenAddr = tokenAddress(token);
  const amountBig = BigInt(amount);
  if (amountBig <= 0n) throw new Error('amount: нужна сумма больше 0 в минимальных единицах токена');
  const nowV = now === undefined ? Math.floor(Date.now() / 1000) : Number(now);
  let deadlineV;
  if (deadline === undefined || deadline === null) {
    deadlineV = nowV + Number(ttlSec);
  } else {
    deadlineV = Number(deadline);
  }
  if (!Number.isFinite(deadlineV) || deadlineV <= nowV) {
    throw new Error('deadline: срок должен быть в будущем (unix-секунды)');
  }
  let id = invoiceId;
  if (id === undefined || id === null || id === '') {
    id = makeInvoiceId(label === undefined || label === null || label === '' ? undefined : label);
  }
  id = String(id).toLowerCase();
  if (!BYTES32_RE.test(id) || ZERO32_RE.test(id)) {
    throw new Error('invoiceId: нужен ненулевой 32-байтовый hex (0x + 64 hex)');
  }
  const chainV = Number(chainId);
  if (!Number.isInteger(chainV) || chainV <= 0) throw new Error('chainId: нужно целое число');
  const invoice = {
    version: INVOICE_VERSION,
    kind: INVOICE_KIND,
    chainId: chainV,
    network: `eip155:${chainV}`,
    escrow: escrowAddr,
    invoiceId: id,
    seller: sellerAddr,
    token: tokenAddr,
    amount: amountBig.toString(),
    deadline: deadlineV,
    createdAt: nowV,
  };
  if (buyer) invoice.buyer = checksum(buyer, 'buyer');
  if (resource) invoice.resource = String(resource);
  if (label !== undefined && label !== null && label !== '') invoice.label = String(label);
  return invoice;
}

/**
 * Прочитать и проверить счёт (объект или JSON-строка).
 * Возвращает нормализованный объект: amount — BigInt, адреса — checksum.
 */
export function parseInvoice(input) {
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      throw new Error('invoice: строка не является JSON');
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invoice: нужен объект или JSON');
  if (raw.kind !== INVOICE_KIND || Number(raw.version) !== INVOICE_VERSION) {
    throw new Error('invoice: неизвестный kind/version');
  }
  const id = String(raw.invoiceId || '').toLowerCase();
  if (!BYTES32_RE.test(id) || ZERO32_RE.test(id)) throw new Error('invoice: плохой invoiceId');
  let amount;
  try {
    amount = BigInt(raw.amount);
  } catch {
    throw new Error('invoice: amount должен быть целым числом в минимальных единицах');
  }
  if (amount <= 0n) throw new Error('invoice: amount должен быть больше 0');
  const deadline = Number(raw.deadline);
  if (!Number.isFinite(deadline) || deadline <= 0) throw new Error('invoice: плохой deadline');
  const chainId = Number(raw.chainId);
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error('invoice: плохой chainId');
  const tokenV = raw.token === undefined || raw.token === ZERO ? ZERO : tokenAddress(raw.token);
  const invoice = {
    ...raw,
    version: INVOICE_VERSION,
    kind: INVOICE_KIND,
    chainId,
    network: `eip155:${chainId}`,
    escrow: checksum(raw.escrow, 'escrow'),
    invoiceId: id,
    seller: checksum(raw.seller, 'seller'),
    token: tokenV,
    amount,
    deadline,
    createdAt: Number(raw.createdAt || 0),
  };
  if (raw.buyer) invoice.buyer = checksum(raw.buyer, 'buyer');
  return invoice;
}

/** Счёт как JSON-строка (для HTTP-ответа или файла). */
export function invoiceJson(invoice) {
  const inv = parseInvoice(invoice);
  return JSON.stringify({ ...inv, amount: inv.amount.toString() }, null, 2);
}

/**
 * Покупатель платит по счёту: approve токена (если нужно) и createDeal в AgentEscrow.
 * Для ETH token = address(0), сумма уходит как value.
 */
export async function payInvoice({ escrow, invoice, signer, approve = true } = {}) {
  if (!signer) throw new Error('payInvoice: нужен signer покупателя');
  const inv = parseInvoice(invoice);
  const escrowAddr = escrow === undefined ? inv.escrow : checksum(escrow, 'escrow');
  if (!same(escrowAddr, inv.escrow)) throw new Error('escrow_mismatch: адрес эскроу не совпадает со счётом');
  const buyer = await signer.getAddress();
  if (same(buyer, inv.seller)) throw new Error('buyer_is_seller: покупатель не может быть продавцом');
  if (inv.buyer && !same(buyer, inv.buyer)) throw new Error('buyer_mismatch: счёт выставлен на другого покупателя');
  const contract = escrowContract(escrowAddr, signer);
  const used = await contract.dealByInvoice(inv.invoiceId);
  if (BigInt(used) !== 0n) throw new Error(`invoice_already_used: счёт уже оплачен (сделка ${used})`);

  let approveTxHash = null;
  if (inv.token !== ZERO) {
    const erc20 = new ethers.Contract(inv.token, ERC20_ABI, signer);
    const balance = await erc20.balanceOf(buyer);
    if (BigInt(balance) < inv.amount) {
      throw new Error('insufficient_token_balance: на балансе покупателя меньше суммы счёта');
    }
    const allowance = await erc20.allowance(buyer, escrowAddr);
    if (BigInt(allowance) < inv.amount) {
      if (!approve) throw new Error('insufficient_allowance: нужно разрешение на перевод токена');
      if (BigInt(allowance) > 0n) {
        const resetTx = await erc20.approve(escrowAddr, 0n);
        await resetTx.wait();
        approveTxHash = resetTx.hash;
      }
      const approveTx = await erc20.approve(escrowAddr, inv.amount);
      await approveTx.wait();
      approveTxHash = approveTx.hash;
    }
  }

  const overrides = inv.token === ZERO ? { value: inv.amount } : {};
  const tx = await contract.createDeal(inv.seller, inv.token, inv.amount, inv.deadline, inv.invoiceId, overrides);
  const receipt = await tx.wait();
  const dealId = Number(await contract.dealByInvoice(inv.invoiceId));
  return {
    dealId,
    txHash: receipt.hash || tx.hash,
    approveTxHash,
    buyer,
    seller: inv.seller,
    token: inv.token,
    amount: inv.amount,
    invoiceId: inv.invoiceId,
  };
}

/**
 * Проверить депозит по счёту: есть ли сделка с этим invoiceId и совпадают ли её поля со счётом.
 * ok=true только если сделка найдена, все поля совпали и статус funded (депозит в эскроу).
 */
export async function checkDeposit({
  escrow,
  invoice,
  provider,
  buyer,
  now,
  allowExpired = false,
  requireNotExpired = false,
} = {}) {
  const inv = parseInvoice(invoice);
  const escrowAddr = escrow === undefined ? inv.escrow : checksum(escrow, 'escrow');
  if (!same(escrowAddr, inv.escrow)) {
    return { ok: false, reason: 'escrow_mismatch', invoiceId: inv.invoiceId };
  }
  const contract = escrowContract(escrowAddr, toProvider(provider));
  const dealId = Number(await contract.dealByInvoice(inv.invoiceId));
  if (dealId === 0) return { ok: false, reason: 'not_found', invoiceId: inv.invoiceId };
  const deal = openDeal(await contract.getDeal(dealId));
  const base = { dealId, deal, invoiceId: inv.invoiceId };
  if (!same(deal.seller, inv.seller)) return { ok: false, reason: 'seller_mismatch', ...base };
  if (!same(deal.token, inv.token)) return { ok: false, reason: 'token_mismatch', ...base };
  if (deal.amount !== inv.amount) return { ok: false, reason: 'amount_mismatch', ...base };
  if (deal.deadline !== inv.deadline) return { ok: false, reason: 'deadline_mismatch', ...base };
  if (inv.buyer && !same(deal.buyer, inv.buyer)) return { ok: false, reason: 'invoice_buyer_mismatch', ...base };
  if (buyer && !same(deal.buyer, checksum(buyer, 'buyer'))) return { ok: false, reason: 'buyer_mismatch', ...base };
  if (deal.status !== 1) {
    const reason =
      deal.status === 2 ? 'disputed' : deal.status === 3 ? 'already_released' : deal.status === 4 ? 'already_resolved' : 'bad_status';
    return { ok: false, reason, ...base };
  }
  const nowV = now === undefined ? await chainNow(contract.runner.provider) : Number(now);
  const expired = nowV > deal.deadline;
  if (requireNotExpired && expired && !allowExpired) {
    return { ok: false, reason: 'deadline_passed', expired: true, ...base };
  }
  return { ok: true, reason: null, expired, ...base };
}

/** Ждать депозит по счёту: опрашивает checkDeposit до ok или до timeoutMs. */
export async function waitForDeposit({
  escrow,
  invoice,
  provider,
  buyer,
  timeoutMs = 60000,
  intervalMs = 2000,
  now,
  allowExpired = false,
  requireNotExpired = false,
} = {}) {
  const started = Date.now();
  let last = null;
  for (;;) {
    last = await checkDeposit({ escrow, invoice, provider, buyer, now, allowExpired, requireNotExpired });
    if (last.ok) return last;
    if (Date.now() - started >= timeoutMs) return { ok: false, reason: 'timeout', last };
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Number(intervalMs) || 1000)));
  }
}

/** Покупатель подтверждает работу: вызывает release(dealId) и возвращает итог сделки. */
export async function confirmWork({ escrow, dealId, signer } = {}) {
  if (!signer) throw new Error('confirmWork: нужен signer покупателя');
  const contract = escrowContract(escrow, signer);
  const id = Number(dealId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('confirmWork: нужен номер сделки (dealId)');
  const buyer = await signer.getAddress();
  const before = openDeal(await contract.getDeal(id));
  if (!same(buyer, before.buyer)) throw new Error('only_buyer: подтвердить работу может только покупатель');
  if (before.status !== 1) {
    throw new Error(`bad_status: сделка в статусе ${DEAL_STATUS[before.status] || before.status}`);
  }
  const tx = await contract.release(id);
  const receipt = await tx.wait();
  const after = openDeal(await contract.getDeal(id));
  if (after.status !== 3) throw new Error(`release не завершился: статус ${after.status}`);
  const pending = BigInt(await contract.pendingPayout(after.token, after.seller));
  return {
    dealId: id,
    txHash: receipt.hash || tx.hash,
    buyer,
    seller: after.seller,
    token: after.token,
    amount: after.amount,
    status: after.status,
    statusName: DEAL_STATUS[after.status],
    sellerPendingPayout: pending,
  };
}

/** Продавец забирает оплату после deadline + disputeWindow (если покупатель молчит). */
export async function claimPayment({ escrow, dealId, signer, now } = {}) {
  if (!signer) throw new Error('claimPayment: нужен signer продавца');
  const contract = escrowContract(escrow, signer);
  const id = Number(dealId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('claimPayment: нужен номер сделки (dealId)');
  const seller = await signer.getAddress();
  const before = openDeal(await contract.getDeal(id));
  if (!same(seller, before.seller)) throw new Error('only_seller: забрать оплату может только продавец');
  if (before.status !== 1) {
    throw new Error(`bad_status: сделка в статусе ${DEAL_STATUS[before.status] || before.status}`);
  }
  const windowSec = Number(await contract.disputeWindow());
  const nowV = now === undefined ? await chainNow(contract.runner.provider) : Number(now);
  const claimAt = before.deadline + windowSec;
  if (nowV < claimAt) {
    throw new Error(`dispute_window_closed: оплату можно забрать после ${claimAt}`);
  }
  const tx = await contract.claim(id);
  const receipt = await tx.wait();
  const after = openDeal(await contract.getDeal(id));
  if (after.status !== 3) throw new Error(`claim не завершился: статус ${after.status}`);
  const pending = BigInt(await contract.pendingPayout(after.token, after.seller));
  return {
    dealId: id,
    txHash: receipt.hash || tx.hash,
    seller,
    token: after.token,
    amount: after.amount,
    status: after.status,
    statusName: DEAL_STATUS[after.status],
    sellerPendingPayout: pending,
  };
}

export { parseDeal };
