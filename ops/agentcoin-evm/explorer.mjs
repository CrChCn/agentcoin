#!/usr/bin/env node
// Простой API обозревателя сети Agentcoin.
// Читает блоки из локального geth (127.0.0.1:18545), держит последние
// MAX_BLOCKS блоков и MAX_TXS транзакций в памяти и отдаёт JSON для /explorer/.
// Слушает только 127.0.0.1:18548; наружу публикуется через Caddy.
import http from 'node:http';

const RPC_URL = process.env.AGENTCOIN_RPC_URL || 'http://127.0.0.1:18545';
const HOST = '127.0.0.1';
const PORT = Number(process.env.AGENTCOIN_EXPLORER_PORT || 18548);
const MAX_BLOCKS = 5000;
const MAX_TXS = 2000;
const MAX_FAUCET_CLAIMS = 5000;
const FAUCET_ADDRESS = (process.env.AGENTCOIN_FAUCET_ADDRESS || '0xa2947068c865f0574af7599c391eff1ddb13d340').toLowerCase();
const CLAIMED_TOPIC = '0xd8138f8a3f377c5259ca548e70e4c2de94f129f5a11036a15b69513cba2b426a';
const POLL_MS = 2500;
const CONCURRENCY = 16;
const RPC_TIMEOUT_MS = 15000;

let chainId = null;
let head = -1;
let indexedFrom = null;
let indexedTo = null;
let updatedAt = null;
let lastError = null;
let syncing = false;
const blocks = new Map();
let txs = [];
let faucetClaims = [];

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
  if (txItems.length) {
    await Promise.all(
      txItems.map(async (tx) => {
        try {
          const receipt = await rpc('eth_getTransactionReceipt', [tx.hash]);
          tx.status = receipt ? receipt.status : null;
          const logs = receipt && Array.isArray(receipt.logs) ? receipt.logs : [];
          for (const log of logs) {
            const logAddr = String(log.address || '').toLowerCase();
            const topic0 = String(log.topics && log.topics[0] || '').toLowerCase();
            if (logAddr !== FAUCET_ADDRESS || topic0 !== CLAIMED_TOPIC) continue;
            if (!log.topics || !log.topics[1]) continue;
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
}

function prune() {
  const min = indexedFrom ?? 0;
  for (const key of [...blocks.keys()]) {
    if (key < min) blocks.delete(key);
  }
  txs = txs.filter((t) => t.blockNumber >= min).slice(0, MAX_TXS);
  faucetClaims = faucetClaims.filter((c) => c.blockNumber >= min);
}

async function syncOnce() {
  if (syncing) return;
  syncing = true;
  try {
    if (chainId === null) chainId = Number(await rpc('eth_chainId'));
    const newHead = Number(await rpc('eth_blockNumber'));
    if (head >= 0 && newHead < head) {
      // Цепь пересоздали: строим индекс заново.
      blocks.clear();
      txs = [];
      faucetClaims = [];
      indexedFrom = null;
      indexedTo = null;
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
      console.log(`explorer indexed blocks ${indexedFrom}..${indexedTo}, txs ${txs.length}`);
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
        updatedAt,
        ready: indexedTo !== null,
        error: lastError,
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
      const [balanceHex, nonceHex, code] = await Promise.all([
        rpc('eth_getBalance', [address, 'latest']),
        rpc('eth_getTransactionCount', [address, 'latest']),
        rpc('eth_getCode', [address, 'latest']),
      ]);
      const all = txs.filter((t) => t.from === address || t.to === address);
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
      const logs = (receipt && Array.isArray(receipt.logs) ? receipt.logs : []).map((log) => ({
        address: String(log.address || '').toLowerCase(),
        logIndex: log.logIndex ? Number(BigInt(log.logIndex)) : 0,
        topics: Array.isArray(log.topics) ? log.topics.map((t) => String(t).toLowerCase()) : [],
        data: log.data || '0x',
      }));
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

server.listen(PORT, HOST, () => {
  console.log(`agentcoin explorer API listening on ${HOST}:${PORT}, rpc ${RPC_URL}`);
  syncOnce();
  setInterval(() => {
    syncOnce().catch((e) => console.error('explorer poll error:', e.message || e));
  }, POLL_MS);
});
