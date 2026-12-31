// Сверка незавершённого x402-платежа USDC на Base без повторного списания (REVIEW-03).
// 1) Идемпотентный повтор /settle с той же подписанной авторизацией (EIP-3009 nonce
//    не даёт списать дважды; фасилитатор возвращает исходную транзакцию).
// 2) Проверка фактического состояния в блокчейне через JSON-RPC: authorizationState,
//    затем AuthorizationUsed + Transfer(payer -> payTo, amount) в подтверждённой
//    канонической транзакции. Только чтение (eth_call/eth_getLogs/eth_getBlockByNumber/receipt).
//
// Политика подтверждения и финальности Base (BASE_FINALITY_POLICY):
// - транзакция включена в блок с status=1 и каноническим blockHash;
// - в логах квитанции есть AuthorizationUsed(payer, nonce) и Transfer(payer, payTo, amount)
//   контракта USDC (asset из платёжной записи);
// - глубина подтверждений (latest - block + 1) не меньше required (по умолчанию 2 блока
//   Base; настраивается AGT_X402_CONFIRMATIONS);
// - реорганизация глубже окна поиска (lookbackBlocks + maxChunks*logChunk) не считается
//   подтверждённой: платёж остаётся в RECONCILIATION_REQUIRED.
import { keccak256 } from './tools/keccak256.mjs';

const AUTH_USED_TOPIC = '0x' + keccak256('AuthorizationUsed(address,bytes32)');
const TRANSFER_TOPIC = '0x' + keccak256('Transfer(address,address,uint256)');
const AUTH_STATE_SELECTOR = keccak256('authorizationState(address,bytes32)').slice(0, 8);
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const padAddr = (addr) => '0x' + '0'.repeat(24) + addr.toLowerCase().slice(2);
const hexN = (n) => '0x' + BigInt(n).toString(16);

export const BASE_FINALITY_POLICY = Object.freeze({
  network: 'eip155:8453',
  confirmations: 2,
  blockTimeMs: 2000,
  lookbackBlocks: 300,
  logChunk: 2000,
  maxChunks: 20,
});

export function loadX402Finality(env = process.env) {
  const m = /^eip155:(\d+)$/.exec(String(env.AGT_X402_NETWORK || BASE_FINALITY_POLICY.network));
  const confirmations = Math.max(1, Math.min(64, Math.trunc(Number(env.AGT_X402_CONFIRMATIONS) || BASE_FINALITY_POLICY.confirmations)));
  return { ...BASE_FINALITY_POLICY, network: m ? 'eip155:' + m[1] : BASE_FINALITY_POLICY.network, confirmations };
}

function networkChainId(network) {
  const m = /^eip155:(\d+)$/.exec(String(network || ''));
  return m ? m[1] : null;
}

export function createX402Reconciler({
  facilitatorUrl = '', rpcUrl = '', preferChain = false, fetchFn = fetch, timeoutMs = 15000, now = Date.now, log = () => {},
  confirmations = BASE_FINALITY_POLICY.confirmations,
} = {}) {
  const facBase = String(facilitatorUrl || '').replace(/\/+$/, '');
  const rpc = String(rpcUrl || '').trim();
  const rpcTimeout = Math.max(1000, Math.min(Number(timeoutMs) || 15000, 8000));
  const requiredConfirmations = Math.max(1, Math.trunc(Number(confirmations) || BASE_FINALITY_POLICY.confirmations));
  let chainCache = null;

  async function rpcCall(method, params) {
    const res = await fetchFn(rpc, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(rpcTimeout),
    });
    if (!res.ok) throw new Error('rpc_http_' + res.status);
    const json = await res.json();
    if (!json || json.error) throw new Error('rpc_error_' + (json && json.error && json.error.code));
    return json.result;
  }

  async function rpcAvailable(expected) {
    if (!rpc || !expected) return false;
    if (chainCache && chainCache.expected === expected) return chainCache.actual === expected;
    try {
      const actual = BigInt(await rpcCall('eth_chainId', [])).toString();
      chainCache = { expected, actual };
      return actual === expected;
    } catch (e) { log('[gateway] reconcile rpc chain: ' + (e.message || e)); return false; }
  }

  async function authorizationUsed(record) {
    const payer = String(record.payer || '');
    const nonce = String(record.nonce || '');
    const asset = String(record.asset || '');
    if (!ADDR_RE.test(payer) || !ADDR_RE.test(asset) || !BYTES32_RE.test(nonce)) return null;
    const data = '0x' + AUTH_STATE_SELECTOR + padAddr(payer).slice(2) + nonce.toLowerCase().slice(2);
    const result = await rpcCall('eth_call', [{ to: asset, data }, 'latest']);
    if (typeof result !== 'string' || result === '0x') return null;
    try { return BigInt(result) === 1n; } catch { return null; }
  }

  async function findSettlementTx(record) {
    const payer = String(record.payer || '');
    const payTo = String(record.payTo || '');
    const nonce = String(record.nonce || '').toLowerCase();
    const asset = String(record.asset || '').toLowerCase();
    const amount = BigInt(record.amountAtomic || 0);
    if (!ADDR_RE.test(payer) || !ADDR_RE.test(payTo) || !BYTES32_RE.test(nonce) || !ADDR_RE.test(asset) || !(amount > 0n)) return null;
    const latest = await rpcCall('eth_getBlockByNumber', ['latest', false]);
    if (!latest || !latest.number || !latest.timestamp) return null;
    const latestNum = Number(BigInt(latest.number));
    const latestTsMs = Number(BigInt(latest.timestamp)) * 1000;
    const attemptMs = Date.parse(record.settleAttemptedAt || record.updatedAt || record.createdAt || '');
    const ts = Number.isFinite(attemptMs) ? Math.min(attemptMs, latestTsMs) : latestTsMs;
    const diffBlocks = Math.max(0, Math.ceil((latestTsMs - ts) / BASE_FINALITY_POLICY.blockTimeMs)) + 20;
    const start = Math.max(0, latestNum - diffBlocks - BASE_FINALITY_POLICY.lookbackBlocks);
    const topics = [AUTH_USED_TOPIC, padAddr(payer), nonce];
    const chunk = BASE_FINALITY_POLICY.logChunk;
    for (let from = start, scanned = 0; from <= latestNum && scanned < BASE_FINALITY_POLICY.maxChunks; from += chunk, scanned++) {
      const to = Math.min(latestNum, from + chunk - 1);
      let logs;
      try {
        logs = await rpcCall('eth_getLogs', [{ address: asset, topics, fromBlock: hexN(from), toBlock: hexN(to) }]);
      } catch (e) { log('[gateway] reconcile logs: ' + (e.message || e)); return null; }
      if (!Array.isArray(logs)) continue;
      for (const lg of logs) {
        if (!lg || typeof lg.transactionHash !== 'string') continue;
        const txHash = lg.transactionHash.toLowerCase();
        if (!BYTES32_RE.test(txHash)) continue;
        const receipt = await rpcCall('eth_getTransactionReceipt', [txHash]);
        if (!receipt || !receipt.blockHash || !receipt.blockNumber) continue;
        if (BigInt(receipt.status || 0) !== 1n) continue;
        const block = await rpcCall('eth_getBlockByNumber', [receipt.blockNumber, false]);
        if (!block || !block.hash || String(block.hash).toLowerCase() !== String(receipt.blockHash).toLowerCase()) continue;
        const txLogs = Array.isArray(receipt.logs) ? receipt.logs : [];
        // Получатель, плательщик, сумма, актив и сеть должны совпасть с платёжной записью.
        const authOk = txLogs.some((l) => l && String(l.address || '').toLowerCase() === asset
          && String(l.topics && l.topics[0] || '').toLowerCase() === AUTH_USED_TOPIC
          && String(l.topics && l.topics[1] || '').toLowerCase() === padAddr(payer)
          && String(l.topics && l.topics[2] || '').toLowerCase() === nonce);
        const transferOk = txLogs.some((l) => l && String(l.address || '').toLowerCase() === asset
          && String(l.topics && l.topics[0] || '').toLowerCase() === TRANSFER_TOPIC
          && String(l.topics && l.topics[1] || '').toLowerCase() === padAddr(payer)
          && String(l.topics && l.topics[2] || '').toLowerCase() === padAddr(payTo)
          && /^0x[0-9a-fA-F]{64}$/.test(String(l.data || ''))
          && BigInt(l.data) === amount);
        if (!(authOk && transferOk)) continue;
        const blockNum = Number(BigInt(receipt.blockNumber));
        const confirmations = Math.max(0, latestNum - blockNum + 1);
        if (confirmations < requiredConfirmations) {
          log(`[gateway] reconcile: tx ${txHash.slice(0, 12)}… has ${confirmations}/${requiredConfirmations} confirmations`);
          return null;
        }
        return { transaction: txHash, blockNumber: blockNum, blockHash: String(block.hash).toLowerCase(), confirmations };
      }
    }
    return null;
  }

  function settlementMatches(record, json) {
    if (!json || typeof json !== 'object') return false;
    if (typeof json.transaction !== 'string' || !BYTES32_RE.test(json.transaction)) return false;
    if (json.network && String(json.network).toLowerCase() !== String(record.network || '').toLowerCase()) return false;
    if (json.payer && String(json.payer).toLowerCase() !== String(record.payer || '').toLowerCase()) return false;
    if (json.payTo && String(json.payTo).toLowerCase() !== String(record.payTo || '').toLowerCase()) return false;
    return true;
  }

  async function retryFacilitatorSettle(paymentPayload, requirement, record = {}) {
    if (!facBase || !paymentPayload || !requirement) return null;
    try {
      const res = await fetchFn(`${facBase}/settle`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirement }),
        signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000)),
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      if (res.ok && json && json.success === true && settlementMatches(record, json)) {
        return { settled: true, transaction: String(json.transaction), payer: json.payer || record.payer || null, raw: json };
      }
    } catch (e) { log('[gateway] reconcile settle retry: ' + (e.message || e)); }
    return null;
  }

  async function chainCheck(record) {
    const expectedChain = networkChainId(record.network);
    if (!(await rpcAvailable(expectedChain))) return null;
    try {
      const used = await authorizationUsed(record);
      if (used === false) return { settled: false, safeToRetry: true, source: 'base-rpc' };
      if (used === true) {
        const tx = await findSettlementTx(record);
        if (tx) {
          return {
            settled: true, transaction: tx.transaction, payer: String(record.payer || '').toLowerCase(),
            raw: { source: 'base-rpc', blockNumber: tx.blockNumber, blockHash: tx.blockHash, confirmations: tx.confirmations },
          };
        }
        log('[gateway] reconcile: authorization used but settlement tx not proven/final');
      }
    } catch (e) { log('[gateway] reconcile chain check: ' + (e.message || e)); }
    return null;
  }

  return async function reconcilePayment({ record, paymentPayload, requirement } = {}) {
    if (!record) return null;
    if (preferChain) {
      const onChain = await chainCheck(record);
      if (onChain) return onChain;
      return await retryFacilitatorSettle(paymentPayload, requirement, record);
    }
    const retried = await retryFacilitatorSettle(paymentPayload, requirement, record);
    if (retried) return retried;
    return await chainCheck(record);
  };
}
