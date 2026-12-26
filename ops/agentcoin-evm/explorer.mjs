#!/usr/bin/env node
// API обозревателя сети Agentcoin.
// Читает блоки из локального geth (127.0.0.1:18545), держит последние
// MAX_BLOCKS блоков, MAX_TXS транзакций, выдачи крана и переводы токенов
// в памяти и сохраняет индекс в STATE_FILE, чтобы он переживал перезапуск.
// Слушает только 127.0.0.1:18548; наружу публикуется через Caddy.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const RPC_URL = process.env.AGENTCOIN_RPC_URL || 'http://127.0.0.1:18545';
const HOST = '127.0.0.1';
const PORT = Number(process.env.AGENTCOIN_EXPLORER_PORT || 18548);
const MAX_BLOCKS = Number(process.env.AGENTCOIN_EXPLORER_MAX_BLOCKS || 20000);
const MAX_TXS = Number(process.env.AGENTCOIN_EXPLORER_MAX_TXS || 10000);
const MAX_FAUCET_CLAIMS = 5000;
const MAX_TRANSFERS = Number(process.env.AGENTCOIN_EXPLORER_MAX_TRANSFERS || 10000);
const STATE_FILE = process.env.AGENTCOIN_EXPLORER_STATE || '/var/lib/agentcoin-explorer/state.json';
const SAVE_EVERY_MS = 15000;
const POLL_MS = 2500;
const CONCURRENCY = 16;
const RPC_TIMEOUT_MS = 15000;

const FAUCET_ADDRESS = (process.env.AGENTCOIN_FAUCET_ADDRESS || '0xa2947068c865f0574af7599c391eff1ddb13d340').toLowerCase();

// Токены сети Agentcoin, балансы которых показывает обозреватель.
const TOKENS = [
  { address: '0xccf6d60fffca036c449527fc76959a7167a9e64d', symbol: 'wAGT', name: 'Wrapped AGT', decimals: 18 },
  { address: '0xd4a84cd4fb9fb4acb170909c717e141c504951f4', symbol: 'AGTC', name: 'AGTC', decimals: 18 },
  { address: '0x71e8bdd9071e71adf7a093664f20095d665a2a56', symbol: 'AGTV', name: 'AGTV', decimals: 18 },
  { address: '0xcc2196df108e10e6629939ba1ee60faa80a8e561', symbol: 'AGTQ', name: 'AGTQ', decimals: 18 },
];
const TOKEN_BY_ADDR = new Map(TOKENS.map((t) => [t.address, t]));

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const CLAIMED_TOPIC = '0xd8138f8a3f377c5259ca548e70e4c2de94f129f5a11036a15b69513cba2b426a';
const ROLE_GRANTED_TOPIC = '0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d';
const ROLE_REVOKED_TOPIC = '0xf6391f5c32d9c69d2a47ea670b442974b53935d1edc7fd64eb21e047a839171b';
const WITHDRAWN_TOPIC = '0x7084f5476618d8e60b11ef0d7d3f06914655adb8793e28ff7f018d4c76d505d5';
const BURN_REGISTERED_TOPIC = '0xfd92f6dd102a810f8734ed306ae0c2dd4fbfde5f3b7ea958e533c0c7b6e82491';

let chainId = null;
let head = -1;
let indexedFrom = null;
let indexedTo = null;
let updatedAt = null;
let lastError = null;
let syncing = false;
let stateDirty = false;
let lastSavedAt = 0;
const blocks = new Map();
let txs = [];
let faucetClaims = [];
let tokenTransfers = [];

async function rpc(method, params = []) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || 'RPC error');
      return json.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function topicAddr(topic) {
  const s = String(topic || '').toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(s) ? '0x' + s.slice(-40) : null;
}

function dataWord(hex, index) {
  const d = String(hex || '0x').replace(/^0x/i, '');
  const chunk = d.slice(index * 64, (index + 1) * 64);
  return chunk.length === 64 ? BigInt('0x' + chunk) : null;
}

// Расшифровка известных событий (логов) в понятные поля.
function decodeLog(log) {
  const topics = Array.isArray(log.topics) ? log.topics.map((t) => String(t).toLowerCase()) : [];
  const t0 = topics[0] || '';
  const addr = String(log.address || '').toLowerCase();
  const token = TOKEN_BY_ADDR.get(addr);
  const data = log.data || '0x';
  if (t0 === TRANSFER_TOPIC && topics.length >= 3) {
    return {
      type: 'Transfer',
      token: token ? token.symbol : null,
      tokenAddress: addr,
      from: topicAddr(topics[1]),
      to: topicAddr(topics[2]),
      amount: (dataWord(data, 0) ?? 0n).toString(),
    };
  }
  if (t0 === APPROVAL_TOPIC && topics.length >= 3) {
    return {
      type: 'Approval',
      token: token ? token.symbol : null,
      tokenAddress: addr,
      owner: topicAddr(topics[1]),
      spender: topicAddr(topics[2]),
      amount: (dataWord(data, 0) ?? 0n).toString(),
    };
  }
  if (t0 === CLAIMED_TOPIC && topics.length >= 2) {
    return { type: 'Claimed', to: topicAddr(topics[1]), amount: (dataWord(data, 0) ?? 0n).toString() };
  }
  if ((t0 === ROLE_GRANTED_TOPIC || t0 === ROLE_REVOKED_TOPIC) && topics.length >= 3) {
    return {
      type: t0 === ROLE_GRANTED_TOPIC ? 'RoleGranted' : 'RoleRevoked',
      role: topics[1],
      account: topicAddr(topics[2]),
      sender: topicAddr(topics[3]),
    };
  }
  if (t0 === WITHDRAWN_TOPIC && topics.length >= 2) {
    return { type: 'Withdrawn', to: topicAddr(topics[1]), amount: (dataWord(data, 0) ?? 0n).toString() };
  }
  if (t0 === BURN_REGISTERED_TOPIC && topics.length >= 2) {
    let recipient = '';
    try {
      const d = String(data || '0x').replace(/^0x/i, '');
      const offset = Number(BigInt('0x' + d.slice(64, 128))) * 2;
      const len = Number(BigInt('0x' + d.slice(offset, offset + 64)));
      const strHex = d.slice(offset + 64, offset + 64 + len * 2);
      for (let i = 0; i + 2 <= strHex.length; i += 2) recipient += String.fromCharCode(parseInt(strHex.slice(i, i + 2), 16));
    } catch {
      recipient = '';
    }
    return {
      type: 'BurnRegistered',
      token: token ? token.symbol : 'wAGT',
      tokenAddress: addr,
      burner: topicAddr(topics[1]),
      amount: (dataWord(data, 0) ?? 0n).toString(),
      recipient,
    };
  }
  return null;
}

async function fetchBlock(num) {
  const raw = await rpc('eth_getBlockByNumber', ['0x' + num.toString(16), true]);
  if (!raw) throw new Error('block not found: ' + num);
  const timestamp = Number(BigInt(raw.timestamp));
  const rawTxs = Array.isArray(raw.transactions) ? raw.transactions : [];
  const txItems = rawTxs.map((t) => ({
    hash: t.hash,
    blockNumber: num,
    transactionIndex: Number(BigInt(t.transactionIndex || '0x0')),
    from: String(t.from || '').toLowerCase(),
    to: t.to ? String(t.to).toLowerCase() : null,
    value: t.value || '0x0',
    timestamp,
    status: null,
  }));
  const claims = [];
  const transfers = [];
  if (txItems.length) {
    await Promise.all(
      txItems.map(async (tx) => {
        try {
          const receipt = await rpc('eth_getTransactionReceipt', [tx.hash]);
          tx.status = receipt ? receipt.status : null;
          const logs = receipt && Array.isArray(receipt.logs) ? receipt.logs : [];
          for (const log of logs) {
            const logAddr = String(log.address || '').toLowerCase();
            const topic0 = String((log.topics && log.topics[0]) || '').toLowerCase();
            let decoded = null;
            try {
              decoded = decodeLog(log);
            } catch {
              decoded = null;
            }
            if (logAddr === FAUCET_ADDRESS && topic0 === CLAIMED_TOPIC && log.topics && log.topics[1]) {
              const to = '0x' + String(log.topics[1]).slice(-40).toLowerCase();
              const amount = BigInt(log.data && log.data !== '0x' ? log.data : '0x0').toString();
              claims.push({
                txHash: String(log.transactionHash || tx.hash).toLowerCase(),
                blockNumber: num,
                transactionIndex: tx.transactionIndex,
                logIndex: log.logIndex ? Number(BigInt(log.logIndex)) : 0,
                to,
                amount,
                timestamp,
                event: 'Claimed',
              });
            }
            if (decoded && decoded.type === 'Transfer' && decoded.token) {
              transfers.push({
                txHash: String(log.transactionHash || tx.hash).toLowerCase(),
                blockNumber: num,
                transactionIndex: tx.transactionIndex,
                logIndex: log.logIndex ? Number(BigInt(log.logIndex)) : 0,
                token: decoded.token,
                tokenAddress: decoded.tokenAddress,
                from: decoded.from,
                to: decoded.to,
                amount: decoded.amount,
                timestamp,
              });
            }
          }
        } catch {
          tx.status = null;
        }
      })
    );
  }
  return {
    block: {
      number: num,
      hash: raw.hash,
      parentHash: raw.parentHash || null,
      timestamp,
      miner: raw.miner ? String(raw.miner).toLowerCase() : null,
      gasUsed: raw.gasUsed || null,
      gasLimit: raw.gasLimit || null,
      baseFeePerGas: raw.baseFeePerGas || null,
      txCount: txItems.length,
    },
    txs: txItems,
    faucetClaims: claims,
    tokenTransfers: transfers,
  };
}

function addBlock(item) {
  blocks.set(item.block.number, item.block);
  if (item.txs.length) {
    txs.push(...item.txs);
    txs.sort((a, b) => b.blockNumber - a.blockNumber || b.transactionIndex - a.transactionIndex);
    if (txs.length > MAX_TXS) txs = txs.slice(0, MAX_TXS);
  }
  if (item.faucetClaims && item.faucetClaims.length) {
    faucetClaims.push(...item.faucetClaims);
    faucetClaims.sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
    if (faucetClaims.length > MAX_FAUCET_CLAIMS) faucetClaims = faucetClaims.slice(0, MAX_FAUCET_CLAIMS);
  }
  if (item.tokenTransfers && item.tokenTransfers.length) {
    tokenTransfers.push(...item.tokenTransfers);
    tokenTransfers.sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
    if (tokenTransfers.length > MAX_TRANSFERS) tokenTransfers = tokenTransfers.slice(0, MAX_TRANSFERS);
  }
}

function prune() {
  const min = indexedFrom ?? 0;
  for (const key of [...blocks.keys()]) {
    if (key < min) blocks.delete(key);
  }
  txs = txs.filter((t) => t.blockNumber >= min).slice(0, MAX_TXS);
  faucetClaims = faucetClaims.filter((c) => c.blockNumber >= min).slice(0, MAX_FAUCET_CLAIMS);
  tokenTransfers = tokenTransfers.filter((t) => t.blockNumber >= min).slice(0, MAX_TRANSFERS);
}

function resetIndex() {
  blocks.clear();
  txs = [];
  faucetClaims = [];
  tokenTransfers = [];
  indexedFrom = null;
  indexedTo = null;
  head = -1;
  stateDirty = false;
  try {
    fs.rmSync(STATE_FILE, { force: true });
  } catch {}
}

function saveState() {
  if (indexedTo === null) return;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const state = {
      version: 1,
      chainId,
      head,
      indexedFrom,
      indexedTo,
      savedAt: new Date().toISOString(),
      blocks: [...blocks.values()],
      txs,
      faucetClaims,
      tokenTransfers,
    };
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, STATE_FILE);
    stateDirty = false;
    lastSavedAt = Date.now();
  } catch (e) {
    console.error('explorer state save error:', e.message || e);
  }
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const s = JSON.parse(raw);
    if (!s || s.version !== 1 || s.indexedTo === null || s.indexedFrom === null) return false;
    if (s.chainId != null) chainId = s.chainId;
    blocks.clear();
    for (const b of Array.isArray(s.blocks) ? s.blocks : []) {
      if (b && typeof b.number === 'number') blocks.set(b.number, b);
    }
    txs = Array.isArray(s.txs) ? s.txs : [];
    faucetClaims = Array.isArray(s.faucetClaims) ? s.faucetClaims : [];
    tokenTransfers = Array.isArray(s.tokenTransfers) ? s.tokenTransfers : [];
    indexedFrom = s.indexedFrom;
    indexedTo = s.indexedTo;
    head = s.head ?? s.indexedTo;
    updatedAt = s.savedAt || null;
    return true;
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('explorer state load error:', e.message || e);
    return false;
  }
}

async function syncOnce() {
  if (syncing) return;
  syncing = true;
  try {
    const cid = Number(await rpc('eth_chainId'));
    if (chainId === null) chainId = cid;
    else if (chainId !== cid) {
      // Это уже другая сеть: строим индекс заново.
      chainId = cid;
      resetIndex();
    }
    const newHead = Number(await rpc('eth_blockNumber'));
    if (head >= 0 && newHead < head) {
      // Цепь пересоздали: строим индекс заново.
      resetIndex();
    }
    head = newHead;
    if (indexedTo === null) {
      const from = Math.max(0, head - MAX_BLOCKS + 1);
      const nums = [];
      for (let n = from; n <= head; n++) nums.push(n);
      const items = await mapLimit(nums, CONCURRENCY, fetchBlock);
      for (const item of items) addBlock(item);
      indexedFrom = from;
      indexedTo = head;
      prune();
      updatedAt = new Date().toISOString();
      lastError = null;
      stateDirty = true;
      console.log(`explorer indexed blocks ${indexedFrom}..${indexedTo}, txs ${txs.length}, tokenTransfers ${tokenTransfers.length}`);
    } else if (head > indexedTo) {
      const nums = [];
      for (let n = indexedTo + 1; n <= head; n++) nums.push(n);
      const items = await mapLimit(nums, CONCURRENCY, fetchBlock);
      for (const item of items) addBlock(item);
      indexedTo = head;
      if (indexedTo - indexedFrom + 1 > MAX_BLOCKS) indexedFrom = indexedTo - MAX_BLOCKS + 1;
      prune();
      updatedAt = new Date().toISOString();
      lastError = null;
      stateDirty = true;
    } else {
      updatedAt = new Date().toISOString();
      lastError = null;
    }
  } catch (e) {
    lastError = e.message || String(e);
    console.error('explorer sync error:', lastError);
  } finally {
    syncing = false;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function tokenHolderCount(addr) {
  const ZERO = '0x0000000000000000000000000000000000000000';
  const net = new Map();
  for (const t of tokenTransfers) {
    if (t.tokenAddress !== addr) continue;
    const amt = BigInt(t.amount || '0');
    if (t.from) net.set(t.from, (net.get(t.from) || 0n) - amt);
    if (t.to) net.set(t.to, (net.get(t.to) || 0n) + amt);
  }
  let count = 0;
  for (const [a, b] of net.entries()) {
    if (a !== ZERO && b > 0n) count++;
  }
  return count;
}

async function fetchPendingTxs() {
  let content;
  try {
    content = await rpc('txpool_content');
  } catch (e) {
    return { error: 'не удалось прочитать очередь транзакций: ' + (e.message || e), list: [] };
  }
  const list = [];
  const buckets = [['pending', (content && content.pending) || {}], ['queued', (content && content.queued) || {}]];
  for (const [state, bucket] of buckets) {
    for (const [from, byNonce] of Object.entries(bucket || {})) {
      for (const [nonce, tx] of Object.entries(byNonce || {})) {
        if (!tx || list.length >= 100) continue;
        const input = typeof tx.input === 'string' ? tx.input : '0x';
        list.push({
          hash: String(tx.hash || '').toLowerCase(),
          from: String(tx.from || from || '').toLowerCase(),
          to: tx.to ? String(tx.to).toLowerCase() : null,
          value: tx.value || '0x0',
          nonce: Number(BigInt(tx.nonce || nonce || '0x0')),
          gas: tx.gas || null,
          gasPrice: tx.gasPrice || null,
          inputSize: Math.max(0, (input.length - 2) / 2),
          state,
        });
      }
    }
  }
  list.sort((a, b) => (a.state === b.state ? 0 : a.state === 'pending' ? -1 : 1) || b.nonce - a.nonce);
  return { error: null, list };
}

async function fetchAddressTransfers(address, padAddr) {
  const tokenAddrs = TOKENS.map((t) => t.address);
  let logs = [];
  try {
    const [incoming, outgoing] = await Promise.all([
      rpc('eth_getLogs', [{ fromBlock: '0x0', toBlock: 'latest', address: tokenAddrs, topics: [TRANSFER_TOPIC, null, '0x' + padAddr] }]),
      rpc('eth_getLogs', [{ fromBlock: '0x0', toBlock: 'latest', address: tokenAddrs, topics: [TRANSFER_TOPIC, '0x' + padAddr] }]),
    ]);
    logs = [
      ...(Array.isArray(incoming) ? incoming : []),
      ...(Array.isArray(outgoing) ? outgoing : []),
    ];
  } catch (e) {
    console.error('eth_getLogs address error:', e.message || e);
    return { error: 'не удалось прочитать переводы токенов из сети', total: 0, list: [] };
  }
  const seen = new Set();
  const items = [];
  for (const log of logs) {
    let decoded = null;
    try {
      decoded = decodeLog(log);
    } catch {
      decoded = null;
    }
    if (!decoded || decoded.type !== 'Transfer' || !decoded.token) continue;
    const txHash = String(log.transactionHash || '').toLowerCase();
    const logIndex = log.logIndex ? Number(BigInt(log.logIndex)) : 0;
    const key = txHash + ':' + logIndex;
    if (seen.has(key)) continue;
    seen.add(key);
    const blockNumber = log.blockNumber ? Number(BigInt(log.blockNumber)) : null;
    const inIndex = blockNumber != null ? blocks.get(blockNumber) : null;
    items.push({
      txHash,
      blockNumber,
      logIndex,
      token: decoded.token,
      tokenAddress: decoded.tokenAddress,
      from: decoded.from,
      to: decoded.to,
      amount: decoded.amount,
      timestamp: inIndex ? inIndex.timestamp : null,
    });
  }
  items.sort((a, b) => (b.blockNumber ?? 0) - (a.blockNumber ?? 0) || b.logIndex - a.logIndex);
  const page = items.slice(0, 100);
  const missing = [...new Set(page.filter((t) => t.timestamp == null && t.blockNumber != null).map((t) => t.blockNumber))];
  if (missing.length) {
    const pairs = await mapLimit(missing, 8, async (n) => {
      try {
        const raw = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), false]);
        return [n, raw && raw.timestamp ? Number(BigInt(raw.timestamp)) : null];
      } catch {
        return [n, null];
      }
    });
    const map = new Map(pairs);
    for (const t of page) {
      if (t.timestamp == null && map.has(t.blockNumber)) t.timestamp = map.get(t.blockNumber);
    }
  }
  return { error: null, total: items.length, list: page };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'Content-Type',
      });
      res.end();
      return;
    }
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    const url = new URL(req.url || '/', 'http://localhost');

    if (url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, ready: indexedTo !== null, error: lastError });
    }

    if (url.pathname === '/api/explorer/status') {
      return sendJson(res, 200, {
        ok: true,
        chainId: chainId ?? 210000000,
        blockNumber: head,
        indexedFrom,
        indexedTo,
        blockCount: blocks.size,
        txCount: txs.length,
        faucetClaimCount: faucetClaims.length,
        tokenTransferCount: tokenTransfers.length,
        stateFile: STATE_FILE,
        updatedAt,
        ready: indexedTo !== null,
        error: lastError,
      });
    }

    if (url.pathname === '/api/explorer/tokens') {
      const tokens = await Promise.all(TOKENS.map(async (t) => {
        let totalSupply = null;
        try {
          const out = await rpc('eth_call', [{ to: t.address, data: '0x18160ddd' }, 'latest']);
          if (typeof out === 'string' && /^0x[0-9a-fA-F]+$/.test(out)) totalSupply = BigInt(out).toString();
        } catch {}
        return { ...t, totalSupply, holdersCount: tokenHolderCount(t.address) };
      }));
      return sendJson(res, 200, { ok: true, chainId: chainId ?? 210000000, tokens });
    }

    if (url.pathname === '/api/explorer/token' || url.pathname.startsWith('/api/explorer/token/')) {
      const pathAddr = url.pathname.startsWith('/api/explorer/token/')
        ? url.pathname.slice('/api/explorer/token/'.length)
        : '';
      const rawAddr = url.searchParams.get('address') || pathAddr;
      const addr = decodeURIComponent(String(rawAddr || '')).trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr)) return sendJson(res, 400, { ok: false, error: 'Нужен 0x-адрес токена из 40 hex-символов' });
      const token = TOKEN_BY_ADDR.get(addr);
      if (!token) return sendJson(res, 404, { ok: false, error: 'токен не найден в списке токенов сети Agentcoin' });
      const padAddr = addr.slice(2);
      let totalSupply = null;
      try {
        const out = await rpc('eth_call', [{ to: addr, data: '0x18160ddd' }, 'latest']);
        if (typeof out === 'string' && /^0x[0-9a-fA-F]+$/.test(out)) totalSupply = BigInt(out).toString();
      } catch {}
      const allTransfers = tokenTransfers.filter((t) => t.tokenAddress === addr);
      const net = new Map();
      for (const t of allTransfers) {
        const amt = BigInt(t.amount || '0');
        if (t.from) net.set(t.from, (net.get(t.from) || 0n) - amt);
        if (t.to) net.set(t.to, (net.get(t.to) || 0n) + amt);
      }
      const ZERO = '0x0000000000000000000000000000000000000000';
      const candidates = [...net.entries()].filter(([a, b]) => a !== ZERO && b > 0n).map(([a]) => a);
      const balances = await mapLimit(candidates, 8, async (a) => {
        try {
          const out = await rpc('eth_call', [{ to: addr, data: '0x70a08231' + a.slice(2).padStart(64, '0') }, 'latest']);
          const ok = typeof out === 'string' && /^0x[0-9a-fA-F]+$/.test(out);
          return { address: a, balanceWei: ok ? BigInt(out).toString() : null };
        } catch {
          return { address: a, balanceWei: null };
        }
      });
      const holders = balances
        .filter((h) => h.balanceWei !== null && BigInt(h.balanceWei) > 0n)
        .sort((a, b) => (BigInt(b.balanceWei) > BigInt(a.balanceWei) ? 1 : BigInt(b.balanceWei) < BigInt(a.balanceWei) ? -1 : 0));
      return sendJson(res, 200, {
        ok: true,
        token: {
          ...token,
          totalSupply,
          holdersCount: holders.length,
          transferCount: allTransfers.length,
          holders: holders.slice(0, 100),
          recentTransfers: allTransfers.slice(0, 100),
        },
        indexedFrom,
        indexedTo,
      });
    }

    if (url.pathname === '/api/explorer/pending') {
      const info = await fetchPendingTxs();
      return sendJson(res, 200, { ok: true, head, pending: info.list, error: info.error });
    }

    if (url.pathname === '/api/explorer/validators') {
      let signers = [];
      let signersError = null;
      try {
        const r = await rpc('clique_getSigners', ['latest']);
        if (Array.isArray(r)) signers = r.map((a) => String(a).toLowerCase());
      } catch (e) {
        signersError = e.message || String(e);
      }
      const windowBlocks = 200;
      const to = indexedTo ?? head;
      const from = to != null ? Math.max(indexedFrom ?? 0, to - windowBlocks + 1) : 0;
      // В Clique поле coinbase (miner) у блока нулевое: подписанта в заголовке нет.
      // Если сигнер один, все блоки окна принадлежат ему; при нескольких сигнерах
      // без поля miner блоки остаются нераспределёнными.
      const ZERO = '0x0000000000000000000000000000000000000000';
      const soleSigner = signers.length === 1 ? signers[0] : null;
      const stats = new Map();
      let unknownBlocks = 0;
      for (let n = from; n <= to; n++) {
        const b = blocks.get(n);
        if (!b) continue;
        const author = b.miner && b.miner !== ZERO ? b.miner : soleSigner;
        if (!author) {
          unknownBlocks++;
          continue;
        }
        let s = stats.get(author);
        if (!s) {
          s = { address: author, blocks: 0, lastBlock: null, lastTimestamp: null, fromMiner: !!(b.miner && b.miner !== ZERO) };
          stats.set(author, s);
        }
        s.blocks++;
        if (s.lastBlock === null || b.number > s.lastBlock) {
          s.lastBlock = b.number;
          s.lastTimestamp = b.timestamp;
        }
        if (!signers.includes(author) && b.miner && b.miner !== ZERO) signers.push(author);
      }
      return sendJson(res, 200, {
        ok: true,
        chainId: chainId ?? 210000000,
        head,
        signers,
        signersError,
        validators: [...stats.values()].sort((a, b) => b.blocks - a.blocks),
        unknownBlocks,
        blockAuthorFromMiner: [...stats.values()].some((s) => s.fromMiner),
        windowFrom: from,
        windowTo: to,
        windowBlocks: Math.max(0, to - from + 1),
        indexedFrom,
        indexedTo,
      });
    }

    if (url.pathname === '/api/explorer/blocks') {
      if (indexedTo === null || indexedFrom === null) return sendJson(res, 503, { ok: false, error: 'индекс ещё строится' });
      const limit = clampInt(url.searchParams.get('limit'), 1, 100, 20);
      const beforeRaw = url.searchParams.get('before');
      let upper = indexedTo;
      if (beforeRaw !== null && /^\d+$/.test(beforeRaw)) upper = Math.min(indexedTo, Number.parseInt(beforeRaw, 10) - 1);
      const list = [];
      for (let n = upper; n >= indexedFrom && list.length < limit; n--) {
        const b = blocks.get(n);
        if (b) list.push(b);
      }
      const oldest = list.length ? list[list.length - 1].number : null;
      return sendJson(res, 200, {
        ok: true,
        blocks: list,
        hasMore: oldest !== null && oldest > indexedFrom,
        indexedFrom,
        indexedTo,
      });
    }

    if (url.pathname === '/api/explorer/transactions') {
      if (indexedTo === null) return sendJson(res, 503, { ok: false, error: 'индекс ещё строится' });
      const limit = clampInt(url.searchParams.get('limit'), 1, 100, 50);
      const beforeRaw = url.searchParams.get('beforeBlock');
      const beforeBlock = beforeRaw !== null && /^\d+$/.test(beforeRaw) ? Number.parseInt(beforeRaw, 10) : Infinity;
      const filtered = txs.filter((t) => t.blockNumber < beforeBlock);
      const page = filtered.slice(0, limit);
      return sendJson(res, 200, {
        ok: true,
        transactions: page,
        hasMore: filtered.length > page.length,
        indexedFrom,
        indexedTo,
      });
    }

    if (url.pathname === '/api/explorer/address' || url.pathname.startsWith('/api/explorer/address/')) {
      if (indexedTo === null) return sendJson(res, 503, { ok: false, error: 'индекс ещё строится' });
      const pathAddr = url.pathname.startsWith('/api/explorer/address/')
        ? url.pathname.slice('/api/explorer/address/'.length)
        : '';
      const raw = url.searchParams.get('address') || pathAddr;
      const address = decodeURIComponent(String(raw || '')).trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(address)) return sendJson(res, 400, { ok: false, error: 'Нужен 0x-адрес из 40 hex-символов' });
      const padAddr = address.slice(2).padStart(64, '0');
      const [balanceHex, nonceHex, code, tokenBalances, transferInfo] = await Promise.all([
        rpc('eth_getBalance', [address, 'latest']),
        rpc('eth_getTransactionCount', [address, 'latest']),
        rpc('eth_getCode', [address, 'latest']),
        Promise.all(TOKENS.map(async (t) => {
          try {
            const out = await rpc('eth_call', [{ to: t.address, data: '0x70a08231' + padAddr }, 'latest']);
            const ok = typeof out === 'string' && /^0x[0-9a-fA-F]+$/.test(out);
            return { ...t, balanceWei: ok ? BigInt(out).toString() : null };
          } catch {
            return { ...t, balanceWei: null };
          }
        })),
        fetchAddressTransfers(address, padAddr),
      ]);
      const all = txs.filter((t) => t.from === address || t.to === address);
      const indexTransfers = tokenTransfers.filter((t) => t.from === address || t.to === address);
      const claims = faucetClaims.filter((c) => c.to === address);
      const codeSize = typeof code === 'string' && code.length > 2 ? (code.length - 2) / 2 : 0;
      return sendJson(res, 200, {
        ok: true,
        address,
        balanceWei: BigInt(balanceHex).toString(),
        nonce: Number(BigInt(nonceHex)),
        isContract: codeSize > 0,
        contractCodeSize: codeSize,
        txCount: all.length,
        transactions: all.slice(0, 50),
        faucetClaimCount: claims.length,
        faucetClaims: claims.slice(0, 50),
        tokenBalances,
        tokenTransferCount: transferInfo.error ? indexTransfers.length : transferInfo.total,
        tokenTransfers: transferInfo.error ? indexTransfers.slice(0, 100) : transferInfo.list,
        tokenTransfersError: transferInfo.error,
        indexedFrom,
        indexedTo,
      });
    }

    if (url.pathname === '/api/explorer/block' || url.pathname.startsWith('/api/explorer/block/')) {
      const pathNum = url.pathname.startsWith('/api/explorer/block/')
        ? url.pathname.slice('/api/explorer/block/'.length)
        : '';
      const rawNum = url.searchParams.get('number') || pathNum;
      const numStr = decodeURIComponent(String(rawNum || '')).trim().replace(/^#/, '');
      if (!/^\d+$/.test(numStr) || !Number.isSafeInteger(Number(numStr))) {
        return sendJson(res, 400, { ok: false, error: 'Нужен номер блока — целое число от 0' });
      }
      const num = Number(numStr);
      if (head >= 0 && num > head) {
        return sendJson(res, 404, { ok: false, error: 'Блок ещё не создан: высота сети #' + head });
      }
      let item;
      try {
        item = await fetchBlock(num);
      } catch {
        return sendJson(res, 404, { ok: false, error: 'блок не найден' });
      }
      return sendJson(res, 200, {
        ok: true,
        block: item.block,
        transactions: item.txs,
        faucetClaims: item.faucetClaims,
        tokenTransfers: item.tokenTransfers,
        confirmations: head >= num ? head - num + 1 : 0,
        indexed: indexedFrom !== null && indexedTo !== null && num >= indexedFrom && num <= indexedTo,
        indexedFrom,
        indexedTo,
      });
    }

    if (url.pathname === '/api/explorer/tx' || url.pathname.startsWith('/api/explorer/tx/')) {
      const pathHash = url.pathname.startsWith('/api/explorer/tx/')
        ? url.pathname.slice('/api/explorer/tx/'.length)
        : '';
      const rawHash = url.searchParams.get('hash') || pathHash;
      const hash = decodeURIComponent(String(rawHash || '')).trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(hash)) return sendJson(res, 400, { ok: false, error: 'Нужен 0x-хэш из 64 hex-символов' });
      const raw = await rpc('eth_getTransactionByHash', [hash]);
      if (!raw) return sendJson(res, 404, { ok: false, error: 'транзакция не найдена' });
      const receipt = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
      const blockNumber = raw.blockNumber ? Number(BigInt(raw.blockNumber)) : null;
      const block = raw.blockNumber
        ? await rpc('eth_getBlockByNumber', [raw.blockNumber, false]).catch(() => null)
        : null;
      const timestamp = block && block.timestamp ? Number(BigInt(block.timestamp)) : null;
      const logs = (receipt && Array.isArray(receipt.logs) ? receipt.logs : []).map((log) => {
        let decoded = null;
        try {
          decoded = decodeLog(log);
        } catch {
          decoded = null;
        }
        return {
          address: String(log.address || '').toLowerCase(),
          logIndex: log.logIndex ? Number(BigInt(log.logIndex)) : 0,
          topics: Array.isArray(log.topics) ? log.topics.map((t) => String(t).toLowerCase()) : [],
          data: log.data || '0x',
          decoded,
        };
      });
      const input = typeof raw.input === 'string' ? raw.input : '0x';
      return sendJson(res, 200, {
        ok: true,
        tx: {
          hash: String(raw.hash || hash).toLowerCase(),
          blockNumber,
          blockHash: raw.blockHash ? String(raw.blockHash).toLowerCase() : null,
          transactionIndex: raw.transactionIndex ? Number(BigInt(raw.transactionIndex)) : null,
          from: String(raw.from || '').toLowerCase(),
          to: raw.to ? String(raw.to).toLowerCase() : null,
          value: raw.value || '0x0',
          timestamp,
          pending: !raw.blockNumber,
          status: receipt ? receipt.status : null,
          nonce: raw.nonce ? Number(BigInt(raw.nonce)) : null,
          gas: raw.gas || null,
          gasUsed: (receipt && receipt.gasUsed) || null,
          gasPrice: raw.gasPrice || null,
          effectiveGasPrice: (receipt && receipt.effectiveGasPrice) || null,
          contractAddress: (receipt && receipt.contractAddress) ? String(receipt.contractAddress).toLowerCase() : null,
          input,
          inputSize: Math.max(0, (input.length - 2) / 2),
          logsCount: logs.length,
          logs,
        },
        confirmations: blockNumber !== null && head >= blockNumber ? head - blockNumber + 1 : 0,
        indexed: txs.some((t) => t.hash === hash),
      });
    }

    return sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: e.message || 'internal error' });
  }
});

const loaded = loadState();
console.log(`agentcoin explorer API listening on ${HOST}:${PORT}, rpc ${RPC_URL}, state ${STATE_FILE}` + (loaded ? ` (loaded blocks ${indexedFrom}..${indexedTo}, txs ${txs.length})` : ' (index will be built from chain)'));
server.listen(PORT, HOST, () => {
  syncOnce();
  setInterval(() => {
    syncOnce().catch((e) => console.error('explorer poll error:', e.message || e));
  }, POLL_MS);
  setInterval(() => {
    if (stateDirty && Date.now() - lastSavedAt >= SAVE_EVERY_MS) saveState();
  }, 5000);
});

function shutdown() {
  saveState();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
