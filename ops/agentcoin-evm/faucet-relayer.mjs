#!/usr/bin/env node
// Релей для крана AgentcoinFaucet: выдаёт 0.01 AGT на новый адрес через
// claimFor(address). Газ платит разблокированный сигнер локальной geth-ноды,
// поэтому получателю не нужен начальный AGT. Приватные ключи не читаются.
//
// Слушает 127.0.0.1:18549; наружу публикуется Caddy по /api/faucet/*.
// Переменные: PORT, HOST, RPC_URL, FAUCET_ADDRESS, RELAYER_ADDRESS,
// RATE_WINDOW_MS, RATE_MAX, WAIT_RECEIPT_MS.
import http from 'node:http';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 18549);
const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:18545';
const FAUCET = (process.env.FAUCET_ADDRESS || '').toLowerCase();
const RELAYER = (process.env.RELAYER_ADDRESS || '0xa8cc909efa2e4a43cd01c43ec8342cb7c9c6904e').toLowerCase();
const RATE_WINDOW_MS = Number(process.env.RATE_WINDOW_MS || 3600_000);
const RATE_MAX = Number(process.env.RATE_MAX || 5);
const WAIT_RECEIPT_MS = Number(process.env.WAIT_RECEIPT_MS || 25000);
const GAS_LIMIT = process.env.GAS_LIMIT || '0x249f0';

const SELECTORS = {
  claimed: '0xc884ef83',
  claimFor: '0xddeae033',
  paused: '0x5c975abb',
  claimAmount: '0x830953ab',
  totalClaims: '0x41c61383',
};

if (!/^0x[0-9a-f]{40}$/.test(FAUCET)) {
  console.error('faucet-relayer: FAUCET_ADDRESS не задан или неверен');
  process.exit(1);
}

let rpcId = 1;
async function rpc(method, params = [], timeoutMs = 12000) {
  const r = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`rpc http ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}

const padAddr = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const hexToBigInt = (h) => BigInt(h && h !== '0x' ? h : '0');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readFaucet() {
  const [amount, paused, total, balance] = await Promise.all([
    rpc('eth_call', [{ to: FAUCET, data: SELECTORS.claimAmount }, 'latest']),
    rpc('eth_call', [{ to: FAUCET, data: SELECTORS.paused }, 'latest']),
    rpc('eth_call', [{ to: FAUCET, data: SELECTORS.totalClaims }, 'latest']),
    rpc('eth_getBalance', [FAUCET, 'latest']),
  ]);
  return {
    claimAmountWei: hexToBigInt(amount).toString(),
    paused: hexToBigInt(paused) !== 0n,
    totalClaims: Number(hexToBigInt(total)),
    balanceWei: hexToBigInt(balance).toString(),
  };
}

async function isClaimed(address) {
  const res = await rpc('eth_call', [{ to: FAUCET, data: SELECTORS.claimed + padAddr(address) }, 'latest']);
  return hexToBigInt(res) !== 0n;
}

// Ограничение частоты по IP: RATE_MAX заявок за RATE_WINDOW_MS.
const hitsByIp = new Map();
function rateLimit(ip) {
  const now = Date.now();
  const list = (hitsByIp.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) {
    const retryMs = Math.max(1000, RATE_WINDOW_MS - (now - list[0]));
    hitsByIp.set(ip, list);
    return Math.ceil(retryMs / 1000);
  }
  list.push(now);
  hitsByIp.set(ip, list);
  if (hitsByIp.size > 5000) {
    for (const [k, v] of hitsByIp) {
      if (!v.some((t) => now - t < RATE_WINDOW_MS)) hitsByIp.delete(k);
    }
  }
  return 0;
}

const inFlight = new Set();
let claimChain = Promise.resolve();
function serialClaim(fn) {
  const p = claimChain.then(fn, fn);
  claimChain = p.catch(() => {});
  return p;
}

function json(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'Content-Type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    ...headers,
  });
  res.end(data);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff;
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (real) return real;
  return req.socket.remoteAddress || 'unknown';
}

async function handleClaim(req, res) {
  const ip = clientIp(req);
  const retry = rateLimit(ip);
  if (retry) {
    return json(res, 429, { ok: false, error: 'rate_limited', retryAfterSec: retry }, { 'retry-after': String(retry) });
  }
  let body;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw || '{}');
  } catch (e) {
    return json(res, e.status || 400, { ok: false, error: e.status === 413 ? 'body_too_large' : 'bad_json' });
  }
  const address = String(body.address || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return json(res, 400, { ok: false, error: 'bad_address' });
  }
  const addr = address.toLowerCase();
  if (inFlight.has(addr)) return json(res, 409, { ok: false, error: 'in_flight' });
  inFlight.add(addr);
  try {
    const result = await serialClaim(async () => {
      const info = await readFaucet();
      if (info.paused) return { status: 503, body: { ok: false, error: 'faucet_paused' } };
      if (await isClaimed(addr)) return { status: 409, body: { ok: false, error: 'already_claimed' } };
      if (BigInt(info.balanceWei) < BigInt(info.claimAmountWei)) {
        return { status: 503, body: { ok: false, error: 'faucet_empty' } };
      }
      const txHash = await rpc('eth_sendTransaction', [{
        from: RELAYER,
        to: FAUCET,
        data: SELECTORS.claimFor + padAddr(addr),
        gas: GAS_LIMIT,
      }]);
      const deadline = Date.now() + WAIT_RECEIPT_MS;
      let receipt = null;
      while (Date.now() < deadline) {
        receipt = await rpc('eth_getTransactionReceipt', [txHash]);
        if (receipt) break;
        await sleep(1000);
      }
      if (!receipt) {
        return { status: 202, body: { ok: true, pending: true, txHash, address: addr } };
      }
      if (receipt.status !== '0x1') {
        return { status: 502, body: { ok: false, error: 'tx_failed', txHash } };
      }
      return {
        status: 200,
        body: {
          ok: true,
          txHash,
          address: addr,
          amountWei: info.claimAmountWei,
          blockNumber: parseInt(receipt.blockNumber, 16),
        },
      };
    });
    console.log(`[faucet-relayer] ${result.status} ${addr} ip=${ip}${result.body.txHash ? ' tx=' + result.body.txHash : ''}${result.body.error ? ' err=' + result.body.error : ''}`);
    return json(res, result.status, result.body);
  } catch (e) {
    console.error(`[faucet-relayer] error ${addr}: ${e.message}`);
    return json(res, 502, { ok: false, error: 'relayer_error' });
  } finally {
    inFlight.delete(addr);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') return json(res, 204, {});
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { ok: true, faucet: FAUCET, relayer: RELAYER });
    }
    if (req.method === 'GET' && (url.pathname === '/api/faucet/info' || url.pathname === '/api/faucet/status')) {
      const info = await readFaucet();
      const chainId = await rpc('eth_chainId', []);
      return json(res, 200, { ok: true, faucet: FAUCET, relayer: RELAYER, chainId: Number(BigInt(chainId)), ...info });
    }
    if (req.method === 'GET' && url.pathname === '/api/faucet/claimed') {
      const address = String(url.searchParams.get('address') || '').trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return json(res, 400, { ok: false, error: 'bad_address' });
      return json(res, 200, { ok: true, address: address.toLowerCase(), claimed: await isClaimed(address) });
    }
    if (req.method === 'POST' && url.pathname === '/api/faucet/claim') return await handleClaim(req, res);
    return json(res, 404, { ok: false, error: 'not_found' });
  } catch (e) {
    console.error('[faucet-relayer] request error:', e.message);
    return json(res, 502, { ok: false, error: 'backend_error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[faucet-relayer] listening http://${HOST}:${PORT} rpc=${RPC_URL} faucet=${FAUCET} relayer=${RELAYER}`);
});
