#!/usr/bin/env node
// Публичный фильтр JSON-RPC для Agentcoin EVM.
// geth держит сигнер разблокированным для Clique-майнинга, поэтому наружу
// нельзя отдавать методы, которые подписывают или отправляют транзакции
// от имени разблокированного аккаунта. Слушает только 127.0.0.1:18546,
// пересылает разрешённые вызовы в geth на 127.0.0.1:18545.
//
// Базовая защита от спама:
//   - только POST application/json, тело не больше 128 КБ, батч не больше 10 вызовов;
//   - лимит на IP: 20 запросов/с, всплеск 40; общий лимит: 200 запросов/с, всплеск 400;
//   - отправка транзакций (eth_sendRawTransaction): 2/с на IP, всплеск 10;
//   - ответ 429 Too Many Requests + Retry-After;
//   - таймауты на заголовки/запрос и ограниченная таблица IP-бакетов.
import http from 'node:http';

const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = 18546;
const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_PORT = 18545;

const LIMITS = {
  maxBodyBytes: 128 * 1024,
  maxBatch: 10,
  ipRatePerSec: 20,
  ipBurst: 40,
  globalRatePerSec: 200,
  globalBurst: 400,
  rawTxIpRatePerSec: 2,
  rawTxIpBurst: 10,
  maxBuckets: 20000,
  bucketIdleMs: 10 * 60 * 1000,
};

// Только методы чтения и отправка уже подписанной транзакции (eth_sendRawTransaction).
// eth_sendTransaction, eth_sign, eth_signTransaction, eth_accounts, personal_*, admin_*, miner_*,
// debug_*, txpool_*, clique_* сюда намеренно не входят.
const ALLOWED = new Set([
  'web3_clientVersion',
  'web3_sha3',
  'net_version',
  'net_listening',
  'net_peerCount',
  'eth_chainId',
  'eth_protocolVersion',
  'eth_syncing',
  'eth_blockNumber',
  'eth_getBalance',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getTransactionCount',
  'eth_call',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_sendRawTransaction',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getBlockTransactionCountByNumber',
  'eth_getBlockTransactionCountByHash',
  'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionByBlockHashAndIndex',
  'eth_getUncleCountByBlockNumber',
  'eth_getUncleCountByBlockHash',
  'eth_getLogs',
]);

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function newBucket(burst) {
  const t = nowMs();
  return { tokens: burst, last: t, seen: t };
}

function take(bucket, ratePerSec, burst, cost = 1) {
  const t = nowMs();
  const elapsed = Math.max(0, t - bucket.last) / 1000;
  bucket.tokens = Math.min(burst, bucket.tokens + elapsed * ratePerSec);
  bucket.last = t;
  bucket.seen = t;
  if (bucket.tokens < cost) return false;
  bucket.tokens -= cost;
  return true;
}

const globalBucket = newBucket(LIMITS.globalBurst);
const ipBuckets = new Map();
const rawTxBuckets = new Map();

function cleanupBuckets() {
  const cutoff = nowMs() - LIMITS.bucketIdleMs;
  for (const map of [ipBuckets, rawTxBuckets]) {
    for (const [key, bucket] of map) {
      if (bucket.seen < cutoff) map.delete(key);
    }
  }
}
setInterval(cleanupBuckets, 60_000).unref();

function getBucket(map, key, burst) {
  let bucket = map.get(key);
  if (bucket) return bucket;
  if (map.size >= LIMITS.maxBuckets) {
    cleanupBuckets();
    if (map.size >= LIMITS.maxBuckets) return null;
  }
  bucket = newBucket(burst);
  map.set(key, bucket);
  return bucket;
}

function clientIp(req) {
  // Caddy для /rpc перезаписывает X-Forwarded-For реальным адресом клиента.
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function rpcError(id, message, code = -32601) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

// GET/HEAD из браузера: короткая справка вместо ошибки JSON-RPC.
const INFO_HTML = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agentcoin RPC</title>
<style>body{font-family:monospace;background:#0a0e14;color:#c8d0db;max-width:760px;margin:0 auto;padding:24px;line-height:1.55}h1,h2{color:#e8b923;font-size:1.2em}a{color:#e8b923}code{background:#1a2230;padding:2px 6px;border-radius:6px;word-break:break-all}pre{background:#10161f;border:1px solid #2a2410;border-radius:10px;padding:12px;overflow-x:auto}</style>
</head><body>
<h1>Agentcoin JSON-RPC</h1>
<p>Этот адрес принимает только <b>POST</b> запросы в формате JSON-RPC 2.0. Обычный GET из браузера — не вызов RPC.</p>
<table>
<tr><td>Сеть</td><td>Agentcoin</td></tr>
<tr><td>Chain ID</td><td><code>210000000</code> (<code>0xc845880</code>)</td></tr>
<tr><td>RPC URL</td><td><code>https://agentcoin.work/rpc</code></td></tr>
<tr><td>Символ</td><td><code>AGT</code>, 18 знаков</td></tr>
</table>
<h2>Пример запроса</h2>
<pre>curl -s -X POST https://agentcoin.work/rpc \\
  -H 'content-type: application/json' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'</pre>
<p>Ответ: <code>{"jsonrpc":"2.0","id":1,"result":"0xc845880"}</code></p>
<p><a href="https://agentcoin.work/evm/">Страница сети и подключение MetaMask</a> · <a href="https://agentcoin.work/explorer/">Обозреватель</a> · <a href="https://agentcoin.work/evm/#faucet">Кран AGT</a></p>
</body></html>`;

function sendInfoPage(res, headOnly = false) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'allow': 'POST, GET, HEAD, OPTIONS',
    'content-length': Buffer.byteLength(INFO_HTML),
  });
  res.end(headOnly ? undefined : INFO_HTML);
}

function isAllowed(item) {
  return item && typeof item === 'object' && !Array.isArray(item) && typeof item.method === 'string' && ALLOWED.has(item.method);
}

const server = http.createServer((req, res) => {
  const ip = clientIp(req);
  const requestCost = 1;

  if (!take(globalBucket, LIMITS.globalRatePerSec, LIMITS.globalBurst, requestCost)) {
    return sendJson(res, 429, rpcError(null, 'Too many requests, retry later'), { 'retry-after': '1' });
  }
  const ipBucket = getBucket(ipBuckets, ip, LIMITS.ipBurst);
  if (!ipBucket || !take(ipBucket, LIMITS.ipRatePerSec, LIMITS.ipBurst, requestCost)) {
    return sendJson(res, 429, rpcError(null, 'Too many requests from this IP, retry later'), { 'retry-after': '1' });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, GET, OPTIONS',
      'access-control-allow-headers': req.headers['access-control-request-headers'] || 'Content-Type, Authorization',
      'access-control-max-age': '86400',
    });
    res.end();
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    return sendInfoPage(res, req.method === 'HEAD');
  }
  if (req.method !== 'POST') {
    return sendJson(res, 405, rpcError(null, 'Only POST is allowed'), { allow: 'POST, GET, HEAD, OPTIONS' });
  }
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType && contentType !== 'application/json') {
    return sendJson(res, 415, rpcError(null, 'Content-Type must be application/json'));
  }

  let bodyTooBig = false;
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > LIMITS.maxBodyBytes) {
      bodyTooBig = true;
      chunks.length = 0;
      return;
    }
    if (!bodyTooBig) chunks.push(chunk);
  });
  req.on('error', () => {});
  req.on('end', () => {
    if (bodyTooBig) return sendJson(res, 413, rpcError(null, 'Request body too large'));
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return sendJson(res, 400, rpcError(null, 'Invalid JSON'));
    }

    let outbound;
    let batchCost = 1;
    if (Array.isArray(body)) {
      if (!body.length) return sendJson(res, 400, rpcError(null, 'Empty batch'));
      if (body.length > LIMITS.maxBatch) return sendJson(res, 413, rpcError(null, `Batch too large (max ${LIMITS.maxBatch})`));
      if (!body.every(isAllowed)) return sendJson(res, 403, rpcError(null, 'Method not allowed on public RPC'));
      outbound = body;
      batchCost = body.length;
      if (batchCost > 1) {
        // Дополнительно списываем стоимость батча с бакета IP и общего бакета.
        const extra = batchCost - 1;
        if (!take(globalBucket, LIMITS.globalRatePerSec, LIMITS.globalBurst, extra)) {
          return sendJson(res, 429, rpcError(null, 'Too many requests, retry later'), { 'retry-after': '1' });
        }
        if (!take(ipBucket, LIMITS.ipRatePerSec, LIMITS.ipBurst, extra)) {
          return sendJson(res, 429, rpcError(null, 'Too many requests from this IP, retry later'), { 'retry-after': '1' });
        }
      }
    } else if (isAllowed(body)) {
      outbound = body;
    } else {
      const id = body && typeof body === 'object' ? body.id : null;
      return sendJson(res, 403, rpcError(id, 'Method not allowed on public RPC'));
    }

    const rawCount = Array.isArray(outbound)
      ? outbound.filter((x) => x.method === 'eth_sendRawTransaction').length
      : outbound.method === 'eth_sendRawTransaction' ? 1 : 0;
    if (rawCount > 0) {
      const rawBucket = getBucket(rawTxBuckets, ip, LIMITS.rawTxIpBurst);
      if (!rawBucket || !take(rawBucket, LIMITS.rawTxIpRatePerSec, LIMITS.rawTxIpBurst, rawCount)) {
        return sendJson(res, 429, rpcError(null, 'Too many transaction broadcasts from this IP, retry later'), { 'retry-after': '2' });
      }
    }

    const payload = JSON.stringify(outbound);
    const upstream = http.request(
      {
        host: UPSTREAM_HOST,
        port: UPSTREAM_PORT,
        path: '/',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}`,
        },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 502, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Upstream RPC error' } });
      } else {
        res.destroy();
      }
    });
    upstream.end(payload);
  });
});

server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;
server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`agentcoin rpc filter listening on ${LISTEN_HOST}:${LISTEN_PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT}`);
});
