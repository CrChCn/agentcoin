// Сверка и обязательная проверка финальности x402-платежа USDC на Base (RELEASE-GATE).
// 1) Идемпотентный повтор /settle с той же подписанной авторизацией (EIP-3009 nonce
//    не даёт списать дважды; фасилитатор возвращает исходную транзакцию).
// 2) Проверка фактического состояния в блокчейне через JSON-RPC: authorizationState,
//    затем AuthorizationUsed + Transfer(payer -> payTo, amount) в канонической
//    транзакции. Только чтение (eth_call/eth_getLogs/eth_getBlockByNumber/receipt).
// 3) verifyFinality(record, txHash) — обязательная проверка перед SETTLED и выплатой AGT:
//    сеть (chainId), контракт USDC, плательщик, получатель, сумма, nonce, хеш транзакции,
//    канонический блок (blockHash совпадает с блоком цепи), успешность (status=1),
//    события AuthorizationUsed и Transfer, глубина подтверждений по политике.
//
// Политика подтверждения и финальности Base (BASE_FINALITY_POLICY, P0.3):
// Уровни финальности:
// - l2 — транзакция включена в L2-блок с status=1 и каноническим blockHash, глубина
//   подтверждений (latest - block + 1) не меньше confirmations (по умолчанию 2 блока);
// - safe — блок транзакции не выше блока `safe` цепи;
// - finalized — блок транзакции не выше блока `finalized` цепи (консервативно).
// Во всех уровнях проверяются: сеть (chainId), контракт USDC, плательщик, получатель,
// сумма, nonce, хеш транзакции, канонический blockHash, status=1, события
// AuthorizationUsed и Transfer.
// Политики по умолчанию:
// - servicePolicy = l2 (2 подтверждения) — только для дешёвых цифровых услуг
//   (trust card, рейтинг, объявление). Явно принятый риск: реорганизация Base глубиной
//   до 2 блоков может отменить такую транзакцию после выдачи услуги.
// - payoutPolicy = finalized — для необратимых выплат AGT из казны. Выплата не
//   выполняется, пока блок транзакции не станет finalized.
// Настройка: AGT_X402_SERVICE_POLICY, AGT_X402_PAYOUT_POLICY (l2|safe|finalized),
// AGT_X402_CONFIRMATIONS (1..64, глубина для уровня l2).
// Если RPC не отдаёт блок safe/finalized, политика safe/finalized не подтверждается
// (fail-closed: выплата не выполняется).
// Реорганизация глубже окна поиска (lookbackBlocks + maxChunks*logChunk) не считается
// подтверждённой: платёж остаётся в RECONCILIATION_REQUIRED.
import { keccak256 } from './tools/keccak256.mjs';

const AUTH_USED_TOPIC = '0x' + keccak256('AuthorizationUsed(address,bytes32)');
const TRANSFER_TOPIC = '0x' + keccak256('Transfer(address,address,uint256)');
const AUTH_STATE_SELECTOR = keccak256('authorizationState(address,bytes32)').slice(0, 8);
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const padAddr = (addr) => '0x' + '0'.repeat(24) + addr.toLowerCase().slice(2);
const hexN = (n) => '0x' + BigInt(n).toString(16);

export const KNOWN_USDC = Object.freeze({
  'eip155:8453': '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC на Base
});

export const FINALITY_LEVELS = Object.freeze(['l2', 'safe', 'finalized']);

export const BASE_FINALITY_POLICY = Object.freeze({
  network: 'eip155:8453',
  confirmations: 2,
  servicePolicy: 'l2',
  payoutPolicy: 'finalized',
  blockTimeMs: 2000,
  lookbackBlocks: 300,
  logChunk: 2000,
  maxChunks: 20,
});

function normalizePolicyLevel(value, fallback) {
  const s = String(value || '').trim().toLowerCase();
  return FINALITY_LEVELS.includes(s) ? s : fallback;
}

export function loadX402Finality(env = process.env) {
  const m = /^eip155:(\d+)$/.exec(String(env.AGT_X402_NETWORK || BASE_FINALITY_POLICY.network));
  const confirmations = Math.max(1, Math.min(64, Math.trunc(Number(env.AGT_X402_CONFIRMATIONS) || BASE_FINALITY_POLICY.confirmations)));
  return {
    ...BASE_FINALITY_POLICY,
    network: m ? 'eip155:' + m[1] : BASE_FINALITY_POLICY.network,
    confirmations,
    servicePolicy: normalizePolicyLevel(env.AGT_X402_SERVICE_POLICY, BASE_FINALITY_POLICY.servicePolicy),
    payoutPolicy: normalizePolicyLevel(env.AGT_X402_PAYOUT_POLICY, BASE_FINALITY_POLICY.payoutPolicy),
  };
}

function networkChainId(network) {
  const m = /^eip155:(\d+)$/.exec(String(network || ''));
  return m ? m[1] : null;
}

export function createX402Reconciler({
  facilitatorUrl = '', rpcUrl = '', preferChain = false, fetchFn = fetch, timeoutMs = 15000, now = Date.now, log = () => {},
  confirmations = BASE_FINALITY_POLICY.confirmations,
  servicePolicy = BASE_FINALITY_POLICY.servicePolicy,
  payoutPolicy = BASE_FINALITY_POLICY.payoutPolicy,
} = {}) {
  const facBase = String(facilitatorUrl || '').replace(/\/+$/, '');
  const rpc = String(rpcUrl || '').trim();
  const rpcTimeout = Math.max(1000, Math.min(Number(timeoutMs) || 15000, 8000));
  const requiredConfirmations = Math.max(1, Math.trunc(Number(confirmations) || BASE_FINALITY_POLICY.confirmations));
  const defaultServicePolicy = normalizePolicyLevel(servicePolicy, BASE_FINALITY_POLICY.servicePolicy);
  const defaultPayoutPolicy = normalizePolicyLevel(payoutPolicy, BASE_FINALITY_POLICY.payoutPolicy);
  let chainCache = null;

  // Номер блока уровня safe/finalized. Ошибка или отсутствие тега = null (fail-closed).
  async function levelBlock(tag) {
    try {
      const block = await rpcCall('eth_getBlockByNumber', [tag, false]);
      if (!block || block.number == null) return null;
      return Number(BigInt(block.number));
    } catch (e) {
      log(`[gateway] finality ${tag} block: ` + (e.message || e));
      return null;
    }
  }

  async function rpcCall(method, params) {
    if (!rpc) throw new Error('rpc_not_configured');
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

  async function authorizationUsed(record, blockTag = 'latest') {
    const payer = String(record.payer || '');
    const nonce = String(record.nonce || '');
    const asset = String(record.asset || '');
    if (!ADDR_RE.test(payer) || !ADDR_RE.test(asset) || !BYTES32_RE.test(nonce)) return null;
    const data = '0x' + AUTH_STATE_SELECTOR + padAddr(payer).slice(2) + nonce.toLowerCase().slice(2);
    const result = await rpcCall('eth_call', [{ to: asset, data }, blockTag]);
    if (typeof result !== 'string' || result === '0x') return null;
    try { return BigInt(result) === 1n; } catch { return null; }
  }

  // Поиск расчётной транзакции по AuthorizationUsed(payer, nonce) и проверка её
  // соответствия платежу. Возвращает и незрелую транзакцию (final:false), чтобы
  // вызывающий мог отличить «ещё не хватает подтверждений» от «транзакции нет».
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
        logs = await rpcCall('eth_getLogs', [{ address: record.asset, topics, fromBlock: hexN(from), toBlock: hexN(to) }]);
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
        const conf = Math.max(0, latestNum - blockNum + 1);
        return {
          transaction: txHash, blockNumber: blockNum, blockHash: String(block.hash).toLowerCase(),
          confirmations: conf, final: conf >= requiredConfirmations,
        };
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

  // Фактическое состояние платежа в цепи. Никогда не бросает:
  // { available, used: true|false|null, settled, transaction?, pending?, confirmations? }
  async function checkChain(record, opts = {}) {
    const expectedChain = networkChainId(record.network);
    if (!(await rpcAvailable(expectedChain))) return { available: false, used: null, settled: false };
    try {
      // finalized:true — проверка состояния авторизации на finalized-блоке (P0.1).
      const used = await authorizationUsed(record, opts && opts.finalized ? 'finalized' : 'latest');
      if (used === false) return { available: true, used: false, settled: false };
      if (used === true) {
        const tx = await findSettlementTx(record);
        if (tx && tx.final) {
          return {
            available: true, used: true, settled: true, transaction: tx.transaction,
            confirmations: tx.confirmations, blockNumber: tx.blockNumber, blockHash: tx.blockHash,
            raw: { source: 'base-rpc', blockNumber: tx.blockNumber, blockHash: tx.blockHash, confirmations: tx.confirmations },
          };
        }
        return {
          available: true, used: true, settled: false,
          transaction: tx ? tx.transaction : null, pending: Boolean(tx),
          confirmations: tx ? tx.confirmations : 0, required: requiredConfirmations,
        };
      }
      return { available: true, used: null, settled: false };
    } catch (e) {
      log('[gateway] reconcile chain check: ' + (e.message || e));
      return { available: false, used: null, settled: false };
    }
  }

  // Обязательная проверка финальности конкретной транзакции перед SETTLED/выплатой.
  // opts.policy: 'l2' | 'safe' | 'finalized' (по умолчанию servicePolicy).
  // permanent:true — транзакция/данные не соответствуют платежу, ждать бессмысленно.
  async function verifyFinality(record, txHash, opts = {}) {
    const bad = (reason, extra = {}) => ({ final: false, reason, ...extra });
    const policy = normalizePolicyLevel(opts && opts.policy, defaultServicePolicy);
    const tx = String(txHash || '').toLowerCase();
    const network = String(record.network || '');
    const expectedChain = networkChainId(network);
    const asset = String(record.asset || '').toLowerCase();
    const payer = String(record.payer || '');
    const payTo = String(record.payTo || '');
    const nonce = String(record.nonce || '').toLowerCase();
    const amount = String(record.amountAtomic || '');
    if (!BYTES32_RE.test(tx)) return bad('invalid_transaction_hash', { permanent: true, policy });
    if (!ADDR_RE.test(payer) || !ADDR_RE.test(payTo) || !BYTES32_RE.test(nonce) || !/^[0-9]+$/.test(amount) || BigInt(amount) <= 0n) {
      return bad('invalid_payment_record', { permanent: true, policy });
    }
    if (!expectedChain) return bad('unsupported_network', { permanent: true, policy });
    const knownAsset = KNOWN_USDC[network];
    if (!knownAsset || asset !== knownAsset) return bad('usdc_contract_mismatch', { permanent: true, policy });
    if (!rpc) return bad('rpc_unavailable', { rpcAvailable: false, policy });
    let chainId;
    try { chainId = BigInt(await rpcCall('eth_chainId', [])).toString(); }
    catch { return bad('rpc_unavailable', { rpcAvailable: false, policy }); }
    if (chainId !== expectedChain) return bad('wrong_network', { permanent: true, chainId, policy });
    let receipt, block, latest;
    try {
      receipt = await rpcCall('eth_getTransactionReceipt', [tx]);
      if (!receipt) return bad('transaction_not_found', { policy });
      if (!receipt.blockNumber || !receipt.blockHash) return bad('transaction_not_mined', { policy });
      if (String(receipt.transactionHash || '').toLowerCase() !== tx) return bad('transaction_hash_mismatch', { permanent: true, policy });
      if (BigInt(receipt.status || 0) !== 1n) return bad('transaction_failed', { permanent: true, policy });
      block = await rpcCall('eth_getBlockByNumber', [receipt.blockNumber, false]);
      if (!block || !block.hash) return bad('block_not_found', { policy });
      if (String(block.hash).toLowerCase() !== String(receipt.blockHash).toLowerCase()) {
        return bad('block_not_canonical', { permanent: true, policy });
      }
      latest = await rpcCall('eth_getBlockByNumber', ['latest', false]);
      if (!latest || !latest.number) return bad('latest_block_unavailable', { policy });
    } catch (e) {
      log('[gateway] verify finality rpc: ' + (e.message || e));
      return bad('rpc_unavailable', { rpcAvailable: false, policy });
    }
    const blockNum = Number(BigInt(receipt.blockNumber));
    const latestNum = Number(BigInt(latest.number));
    if (blockNum > latestNum) return bad('block_not_in_canonical_chain', { permanent: true, policy });
    const conf = Math.max(0, latestNum - blockNum + 1);
    const blockHash = String(block.hash).toLowerCase();
    const l2Ok = conf >= requiredConfirmations;
    const base = { policy, confirmations: conf, required: requiredConfirmations, blockNumber: blockNum, blockHash };
    // Уровень финальности (P0.3): l2 → safe → finalized.
    let level = 'none';
    let safeNum = null, finalizedNum = null;
    if (policy === 'finalized') {
      finalizedNum = await levelBlock('finalized');
      if (finalizedNum == null) return bad('finality_level_unavailable', { ...base, level: l2Ok ? 'l2' : 'none' });
      if (blockNum <= finalizedNum) { level = 'finalized'; }
      else {
        safeNum = await levelBlock('safe');
        if (safeNum != null && blockNum <= safeNum) level = 'safe';
        else if (l2Ok) level = 'l2';
        return bad('not_finalized', { ...base, level, safeBlock: safeNum, finalizedBlock: finalizedNum });
      }
    } else if (policy === 'safe') {
      safeNum = await levelBlock('safe');
      if (safeNum == null) return bad('finality_level_unavailable', { ...base, level: l2Ok ? 'l2' : 'none' });
      if (blockNum <= safeNum) { level = 'safe'; }
      else {
        if (l2Ok) level = 'l2';
        return bad('not_safe', { ...base, level, safeBlock: safeNum });
      }
    } else {
      if (!l2Ok) return bad('insufficient_confirmations', { ...base, level: 'none' });
      level = 'l2';
    }
    const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
    const authOk = logs.some((l) => l && String(l.address || '').toLowerCase() === knownAsset
      && String(l.topics && l.topics[0] || '').toLowerCase() === AUTH_USED_TOPIC
      && String(l.topics && l.topics[1] || '').toLowerCase() === padAddr(payer)
      && String(l.topics && l.topics[2] || '').toLowerCase() === nonce);
    if (!authOk) return bad('authorization_event_mismatch', { permanent: true, ...base, level });
    const transferOk = logs.some((l) => l && String(l.address || '').toLowerCase() === knownAsset
      && String(l.topics && l.topics[0] || '').toLowerCase() === TRANSFER_TOPIC
      && String(l.topics && l.topics[1] || '').toLowerCase() === padAddr(payer)
      && String(l.topics && l.topics[2] || '').toLowerCase() === padAddr(payTo)
      && /^0x[0-9a-fA-F]{64}$/.test(String(l.data || ''))
      && BigInt(l.data) === BigInt(amount));
    if (!transferOk) return bad('transfer_event_mismatch', { permanent: true, ...base, level });
    return {
      final: true, transaction: tx, policy, level, confirmations: conf, required: requiredConfirmations,
      blockNumber: blockNum, blockHash,
      ...(safeNum != null ? { safeBlock: safeNum } : {}), ...(finalizedNum != null ? { finalizedBlock: finalizedNum } : {}),
      checks: { network: true, asset: true, payer: true, payTo: true, amount: true, nonce: true, transaction: true, canonicalBlock: true, status: true, authorizationUsed: true, transfer: true, confirmations: true, policy: level },
    };
  }

  const reconcile = async function reconcilePayment({ record, paymentPayload, requirement } = {}) {
    if (!record) return null;
    if (preferChain) {
      const onChain = await checkChain(record);
      if (onChain && onChain.settled === true && onChain.transaction) {
        return { settled: true, transaction: onChain.transaction, payer: String(record.payer || '').toLowerCase(), raw: onChain.raw || null, final: true, confirmations: onChain.confirmations };
      }
      if (onChain && onChain.available && onChain.used === false) return { settled: false, safeToRetry: true, source: 'base-rpc' };
      // Авторизация уже использована, но транзакция ещё не финальна/не найдена:
      // повторный settle бессмыслен, ждём подтверждения (не считаем safeToRetry).
      if (onChain && onChain.used === true) return { settled: false, safeToRetry: false, pending: Boolean(onChain.pending), transaction: onChain.transaction || null, confirmations: onChain.confirmations || 0 };
      const retried = await retryFacilitatorSettle(paymentPayload, requirement, record);
      if (retried) return { ...retried, final: false };
      return onChain && onChain.available ? { settled: false, safeToRetry: false, source: 'base-rpc' } : null;
    }
    const retried = await retryFacilitatorSettle(paymentPayload, requirement, record);
    if (retried) return { ...retried, final: false };
    const onChain = await checkChain(record);
    if (onChain && onChain.settled === true && onChain.transaction) {
      return { settled: true, transaction: onChain.transaction, payer: String(record.payer || '').toLowerCase(), raw: onChain.raw || null, final: true, confirmations: onChain.confirmations };
    }
    if (onChain && onChain.available && onChain.used === false) return { settled: false, safeToRetry: true, source: 'base-rpc' };
    return null;
  };
  reconcile.verifyFinality = verifyFinality;
  reconcile.checkChain = checkChain;
  reconcile.retrySettle = async (record) => retryFacilitatorSettle(record && record.paymentPayload, record && record.requirement, record || {});
  reconcile.policy = {
    network: BASE_FINALITY_POLICY.network, confirmations: requiredConfirmations,
    servicePolicy: defaultServicePolicy, payoutPolicy: defaultPayoutPolicy, levels: FINALITY_LEVELS.slice(),
  };
  return reconcile;
}
