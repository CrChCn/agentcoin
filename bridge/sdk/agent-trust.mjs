// Agentcoin agent trust SDK — помощник для агентов и релейеров.
// Требует ethers v6. Импорт: import * as trust from './sdk/agent-trust.mjs';
import { ethers } from 'ethers';

export const SESSION_DOMAIN_NAME = 'AgentcoinAgentWallet';
export const SESSION_DOMAIN_VERSION = '1';

export const SESSION_CALL_TYPES = {
  SessionCall: [
    { name: 'wallet', type: 'address' },
    { name: 'sessionKey', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

export const DEAL_STATUS = Object.freeze({
  0: 'none',
  1: 'funded',
  2: 'disputed',
  3: 'released',
  4: 'resolved',
});

const ERC20_IFACE = new ethers.Interface([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

function address(value, name) {
  if (!ethers.isAddress(value)) throw new Error(`${name}: нужен адрес 0x…`);
  return ethers.getAddress(value);
}

/** EIP-712 домен кошелька AgentWallet. */
export function sessionDomain({ wallet, chainId }) {
  return {
    name: SESSION_DOMAIN_NAME,
    version: SESSION_DOMAIN_VERSION,
    chainId: Number(chainId),
    verifyingContract: address(wallet, 'wallet'),
  };
}

/** Объект сообщения SessionCall для EIP-712. */
export function sessionMessage({ wallet, sessionKey, target, value = 0n, data = '0x', nonce = 0n, deadline }) {
  return {
    wallet: address(wallet, 'wallet'),
    sessionKey: address(sessionKey, 'sessionKey'),
    target: address(target, 'target'),
    value: BigInt(value),
    data: data ?? '0x',
    nonce: BigInt(nonce),
    deadline: BigInt(deadline),
  };
}

/** Подписать вызов ключом-сессией. signer — ethers.Wallet или другой signer с signTypedData. */
export async function signSessionCall(signer, call) {
  const domain = sessionDomain(call);
  const message = sessionMessage(call);
  return signer.signTypedData(domain, SESSION_CALL_TYPES, message);
}

/** Calldata для ERC-20 transfer (USDC или wAGT). */
export function encodeErc20Transfer(token, to, amount) {
  address(token, 'token');
  return ERC20_IFACE.encodeFunctionData('transfer', [address(to, 'to'), BigInt(amount)]);
}

/** Calldata для ERC-20 approve. */
export function encodeErc20Approve(spender, amount) {
  return ERC20_IFACE.encodeFunctionData('approve', [address(spender, 'spender'), BigInt(amount)]);
}

/** Сумма в USDC (6 знаков) из строки/числа долларов, без плавающей арифметики. */
export function usdcAmount(usd) {
  const s = String(usd).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error('USDC: сумма должна быть числом с не более 6 знаков после точки');
  return ethers.parseUnits(s, 6);
}

/** Уникальный invoiceId для AgentEscrow. Без метки — случайные 32 байта; с меткой — keccak256(метка). */
export function invoiceId(label) {
  if (label === undefined || label === null || label === '') {
    return ethers.hexlify(ethers.randomBytes(32));
  }
  const id = ethers.keccak256(ethers.toUtf8Bytes(String(label)));
  if (id === ethers.ZeroHash) throw new Error('invoiceId не может быть нулевым');
  return id;
}

/** Привести результат getDeal к обычному объекту. */
export function parseDeal(raw) {
  const get = (name, index) => (raw && raw[name] !== undefined ? raw[name] : raw[index]);
  const status = Number(get('status', 8));
  return {
    buyer: get('buyer', 0),
    seller: get('seller', 1),
    token: get('token', 2),
    amount: BigInt(get('amount', 3)),
    invoiceId: get('invoiceId', 4),
    deadline: Number(get('deadline', 5)),
    createdAt: Number(get('createdAt', 6)),
    disputedAt: Number(get('disputedAt', 7)),
    status,
    statusName: DEAL_STATUS[status] || 'unknown',
    sellerShareBps: Number(get('sellerShareBps', 9)),
  };
}
