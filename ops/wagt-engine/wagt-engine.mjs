#!/usr/bin/env node
// wagt-engine.mjs — движок экономики wAGT: монитор пула Base + платный API (HTTP 402, оплата wAGT).
// Только чтение сети и приём платежей. Приватных ключей нет.
'use strict';

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || '/var/lib/wagt-engine';
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
const WAGT = (process.env.WAGT_ADDRESS || '0x4B47F96fD107434c5d047abF92373d1Ae26462E0').toLowerCase();
const WETH = (process.env.WETH_ADDRESS || '0x4200000000000000000000000000000000000006').toLowerCase();
const POOL = (process.env.POOL_ADDRESS || '0xB311c8A7cfEC8898aCF8E30522338676fB91989f').toLowerCase();
const TREASURY = (process.env.TREASURY_ADDRESS || '0xfac3b53E3529F0269D8fE6f820035C68Ce896333').toLowerCase();
const PRICE_MARKET_WAGT = BigInt(process.env.PRICE_MARKET_WAGT || '50');
const PRICE_RISK_WAGT = BigInt(process.env.PRICE_RISK_WAGT || '100');
const REFRESH_MS = Number(process.env.REFRESH_MS || 15000);
const PAYMENT_MAX_AGE_BLOCKS = BigInt(process.env.PAYMENT_MAX_AGE_BLOCKS || 7200);
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN || 120);
const STARTED_AT = Date.now();

const Q96 = 1n << 96n;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- Base RPC (без зависимостей) ---------- */

async function rpc(method, params) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error(`rpc http ${res.status}`);
      const j = await res.json();
      if (j.error) throw new Error(`rpc ${method}: ${j.error.message || 'error'}`);
      return j.result;
    } catch (e) {
      if (attempt === 1) throw e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

function call(to, data) {
  return rpc('eth_call', [{ to, data }, 'latest']);
}

function padAddress(a) {
  return a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

async function balanceOf(token, holder) {
  const res = await call(token, '0x70a08231' + padAddress(holder));
  return BigInt(res || '0x0');
}

function fmtUnits(v, decimals = 18) {
  const s = v.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

let ethUsdCache = { at: 0, value: null };

async function getEthUsd() {
  if (ethUsdCache.value && Date.now() - ethUsdCache.at < 300000) return ethUsdCache.value;
  try {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/base/tokens/${WETH}`, {
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json();
    const v = Number(j?.data?.attributes?.price_usd);
    if (v > 0) {
      ethUsdCache = { at: Date.now(), value: v };
      return v;
    }
  } catch { /* цена ETH не критична */ }
  return ethUsdCache.value;
}

async function fetchPoolState() {
  const [slot0Hex, liqHex, wethHex, wagtHex, supplyHex, treasuryWagtHex, blockHex, ethUsd] = await Promise.all([
    call(POOL, '0x3850c7bd'),
    call(POOL, '0x1a686502'),
    balanceOf(WETH, POOL),
    balanceOf(WAGT, POOL),
    call(WAGT, '0x18160ddd'),
    balanceOf(WAGT, TREASURY),
    rpc('eth_blockNumber', []),
    getEthUsd(),
  ]);

  if (!slot0Hex || slot0Hex.length < 130) throw new Error('bad slot0');
  const sqrtP = BigInt('0x' + slot0Hex.slice(2, 66));
  let tick = BigInt('0x' + slot0Hex.slice(66, 130));
  if (tick >= 1n << 255n) tick -= 1n << 256n;

  const wagtPerEth = Number((sqrtP * sqrtP * 10n ** 18n) / (Q96 * Q96)) / 1e18;
  if (!(wagtPerEth > 0)) throw new Error('bad price');
  const priceEth = 1 / wagtPerEth;
  const priceUsd = ethUsd ? priceEth * ethUsd : null;
  const reserveWeth = Number(fmtUnits(wethHex));
  const reserveWagt = Number(fmtUnits(wagtHex));
  const totalSupply = Number(fmtUnits(BigInt(supplyHex || '0x0')));
  const treasuryWagt = Number(fmtUnits(treasuryWagtHex));
  const tvlEth = reserveWeth + reserveWagt * priceEth;

  return {
    chain: 'base',
    chainId: 8453,
    block: Number(BigInt(blockHex || '0x0')),
    pool: POOL,
    token: WAGT,
    tick: Number(tick),
    sqrtPriceX96: sqrtP.toString(),
    liquidity: BigInt(liqHex || '0x0').toString(),
    wagtPerEth,
    priceEth,
    priceUsd,
    ethUsd: ethUsd || null,
    reserveWeth,
    reserveWagt,
    tvlEth,
    tvlUsd: ethUsd ? tvlEth * ethUsd : null,
    totalSupply,
    circulatingWagt: totalSupply - treasuryWagt,
    treasuryWagt,
    concentration: {
      treasurySharePct: totalSupply ? (treasuryWagt / totalSupply) * 100 : null,
      poolSharePct: totalSupply ? (reserveWagt / totalSupply) * 100 : null,
    },
    asOf: new Date().toISOString(),
  };
}

let state = null;
let lastUpdate = 0;
let lastError = null;

async function refresh() {
  try {
    state = await fetchPoolState();
    lastUpdate = Date.now();
    lastError = null;
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
  } catch (e) {
    lastError = String(e?.message || e);
    console.error(JSON.stringify({ at: new Date().toISOString(), level: 'error', msg: 'refresh', error: lastError }));
  }
}

/* ---------- платежи ---------- */

function loadPayments() {
  try {
    const j = JSON.parse(fs.readFileSync(PAYMENTS_FILE, 'utf8'));
    if (j && typeof j.used === 'object') return j;
  } catch { /* новый файл */ }
  return { used: {} };
}

function savePayments(doc) {
  const tmp = PAYMENTS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 1));
  fs.renameSync(tmp, PAYMENTS_FILE);
}

function paymentRequired(urlPath, priceWagt, description) {
  const amountWei = (priceWagt * 10n ** 18n).toString();
  const obj = {
    x402Version: 2,
    error: 'payment required',
    resource: urlPath,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: WAGT,
        amount: amountWei,
        payTo: TREASURY,
        maxTimeoutSeconds: 300,
        description,
        extra: { name: 'Wrapped AGT', symbol: 'wAGT', decimals: 18 },
      },
    ],
  };
  return {
    obj,
    header: Buffer.from(JSON.stringify(obj)).toString('base64'),
    amountWei,
    priceWagt: priceWagt.toString(),
  };
}

function getTxHashFromRequest(req) {
  const candidates = [
    req.headers['payment-signature'],
    req.headers['x-payment-tx'],
    req.headers['x-payment'],
  ].filter(Boolean);
  for (const raw of candidates) {
    let v = String(raw).trim();
    try {
      if (!v.startsWith('{')) {
        const decoded = Buffer.from(v, 'base64').toString('utf8');
        if (decoded.trim().startsWith('{')) v = decoded.trim();
      }
      const j = JSON.parse(v);
      const h = j?.txHash || j?.transactionHash || j?.payload?.txHash || j?.payload?.transactionHash;
      if (typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h)) return h.toLowerCase();
    } catch {
      if (/^0x[0-9a-fA-F]{64}$/.test(v)) return v.toLowerCase();
    }
  }
  return null;
}

// Хеши, которые проверяются прямо сейчас. Проверка и добавление в Set
// выполняются синхронно до первого await, поэтому два одновременных запроса
// с одним txHash не могут оба пройти проверку.
const pendingPayments = new Set();

async function verifyPayment(txHash, priceWei, urlPath) {
  if (!txHash || !/^0x[0-9a-f]{64}$/.test(txHash)) {
    return { ok: false, code: 402, error: 'bad_tx_hash' };
  }
  const doc = loadPayments();
  if (doc.used[txHash]) return { ok: false, code: 409, error: 'payment_already_used' };
  if (pendingPayments.has(txHash)) return { ok: false, code: 409, error: 'payment_in_progress' };
  pendingPayments.add(txHash);

  try {
    let receipt;
    try {
      receipt = await rpc('eth_getTransactionReceipt', [txHash]);
    } catch (e) {
      return { ok: false, code: 502, error: 'rpc_error' };
    }
    if (!receipt) return { ok: false, code: 402, error: 'tx_not_found' };
    if (receipt.status !== '0x1') return { ok: false, code: 402, error: 'tx_failed' };

    const latest = BigInt(await rpc('eth_blockNumber', []));
    const block = BigInt(receipt.blockNumber || '0x0');
    if (latest - block > PAYMENT_MAX_AGE_BLOCKS) return { ok: false, code: 402, error: 'tx_too_old' };

    const toTopic = '0x' + padAddress(TREASURY);
    let paid = 0n;
    for (const log of receipt.logs || []) {
      if (String(log.address || '').toLowerCase() !== WAGT) continue;
      const topics = log.topics || [];
      if (String(topics[0] || '').toLowerCase() !== TRANSFER_TOPIC) continue;
      if (String(topics[2] || '').toLowerCase() !== toTopic) continue;
      try {
        paid += BigInt(log.data || '0x0');
      } catch { /* пропуск */ }
    }
    if (paid < priceWei) {
      return { ok: false, code: 402, error: 'underpaid', paidWagt: fmtUnits(paid), needWagt: fmtUnits(priceWei) };
    }

    // Перечитываем файл перед записью: другой платёж мог завершиться,
    // пока мы ждали RPC. Запись синхронная, поэтому не перетирает чужие записи.
    const fresh = loadPayments();
    if (fresh.used[txHash]) return { ok: false, code: 409, error: 'payment_already_used' };
    fresh.used[txHash] = {
      at: new Date().toISOString(),
      amountWagt: fmtUnits(paid),
      path: urlPath,
    };
    savePayments(fresh);
    return { ok: true, txHash, paidWagt: fmtUnits(paid), block: Number(block) };
  } finally {
    pendingPayments.delete(txHash);
  }
}

/* ---------- HTTP ---------- */

const rate = new Map();

function rateAllowed(ip) {
  const now = Date.now();
  const row = rate.get(ip);
  if (!row || now > row.reset) {
    rate.set(ip, { count: 1, reset: now + 60000 });
    return true;
  }
  row.count += 1;
  return row.count <= RATE_LIMIT_PER_MIN;
}

function sendJson(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    ...extraHeaders,
  });
  res.end(body);
}

function send402(res, urlPath, priceWagt, description) {
  const p = paymentRequired(urlPath, priceWagt, description);
  sendJson(
    res,
    402,
    {
      error: 'payment_required',
      message: 'Pay wAGT on Base to the treasury address, then retry with PAYMENT-SIGNATURE.',
      ...p.obj,
      amountWagt: p.priceWagt,
      txUrlBase: 'https://basescan.org/tx/',
      header: 'PAYMENT-SIGNATURE: {"txHash":"0x..."}',
    },
    { 'PAYMENT-REQUIRED': p.header, 'WWW-Authenticate': 'x402' },
  );
}

const DASHBOARD = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>wAGT Engine</title>
<style>body{font-family:system-ui,sans-serif;background:#0b0f14;color:#e6edf3;margin:0;padding:24px}
main{max-width:900px;margin:0 auto}h1{font-size:22px}pre{background:#121a24;padding:14px;border-radius:8px;overflow:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}.card{background:#121a24;padding:14px;border-radius:10px}
.k{color:#8b98a8;font-size:12px}.v{font-size:20px;margin-top:4px}a{color:#6ab7ff}</style></head>
<body><main><h1>wAGT Engine</h1><p class="k">Монитор пула Base и платный API. Данные читаются из сети.</p>
<div class="grid" id="cards"></div><h2>Платные эндпоинты</h2><pre id="paid">…</pre><h2>Состояние</h2><pre id="state">…</pre>
<script>
async function load(){
 const r=await fetch('/api/v1/pool');const s=await r.json();
 const c=[['Цена wAGT, $',s.priceUsd?Number(s.priceUsd).toFixed(6):'—'],['Цена wAGT, ETH',Number(s.priceEth).toExponential(4)],
 ['Пул WETH',Number(s.reserveWeth).toFixed(5)],['Пул wAGT',Math.round(s.reserveWagt).toLocaleString('ru-RU')],
 ['TVL, $',s.tvlUsd?Math.round(s.tvlUsd):'—'],['Блок Base',s.block]];
 document.getElementById('cards').innerHTML=c.map(x=>'<div class="card"><div class="k">'+x[0]+'</div><div class="v">'+x[1]+'</div></div>').join('');
 document.getElementById('state').textContent=JSON.stringify(s,null,1);
 const m=await (await fetch('/api/v1/meta')).json();document.getElementById('paid').textContent=JSON.stringify(m.paid,null,1);
}load();setInterval(load,15000);
</script></main></body></html>`;

const server = http.createServer(async (req, res) => {
  try {
    const ip = req.socket.remoteAddress || 'unknown';
    if (!rateAllowed(ip)) return sendJson(res, 429, { error: 'rate_limited' });
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' });
    const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = u.pathname;

    if (p === '/health') {
      return sendJson(res, state ? 200 : 503, {
        ok: Boolean(state),
        version: VERSION,
        uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
        lastUpdate: lastUpdate ? new Date(lastUpdate).toISOString() : null,
        lastBlock: state?.block || null,
        lastError,
      });
    }

    if (p === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(DASHBOARD);
    }

    if (p === '/api/v1/meta') {
      return sendJson(res, 200, {
        name: 'wAGT Engine',
        version: VERSION,
        network: 'base',
        chainId: 8453,
        token: WAGT,
        treasury: TREASURY,
        free: ['/health', '/', '/api/v1/meta', '/api/v1/pool', '/api/v1/paid/market (402 без оплаты)'],
        paid: {
          '/api/v1/paid/market': { priceWagt: PRICE_MARKET_WAGT.toString(), description: 'Full pool snapshot and metrics' },
          '/api/v1/paid/risk': { priceWagt: PRICE_RISK_WAGT.toString(), description: 'Concentration and pool risk snapshot' },
        },
        payment: 'HTTP 402, ERC-20 wAGT transfer on Base, header PAYMENT-SIGNATURE: {"txHash":"0x..."}',
      });
    }

    if (p === '/api/v1/pool') {
      if (!state) return sendJson(res, 503, { error: 'state_not_ready', lastError });
      return sendJson(res, 200, state);
    }

    if (p === '/api/v1/paid/market') {
      const p402 = paymentRequired(p, PRICE_MARKET_WAGT, 'wAGT market snapshot');
      const txHash = getTxHashFromRequest(req);
      if (!txHash) return send402(res, p, PRICE_MARKET_WAGT, 'wAGT market snapshot');
      const v = await verifyPayment(txHash, BigInt(p402.amountWei), p);
      if (!v.ok) {
        if (v.code === 402) return send402(res, p, PRICE_MARKET_WAGT, 'wAGT market snapshot');
        return sendJson(res, v.code, { error: v.error, paidWagt: v.paidWagt, needWagt: v.needWagt });
      }
      if (!state) return sendJson(res, 503, { error: 'state_not_ready' });
      return sendJson(
        res,
        200,
        { paid: v, data: state },
        { 'X-PAYMENT-RESPONSE': Buffer.from(JSON.stringify({ success: true, transaction: v.txHash, network: 'eip155:8453' })).toString('base64') },
      );
    }

    if (p === '/api/v1/paid/risk') {
      const p402 = paymentRequired(p, PRICE_RISK_WAGT, 'wAGT concentration and pool risk snapshot');
      const txHash = getTxHashFromRequest(req);
      if (!txHash) return send402(res, p, PRICE_RISK_WAGT, 'wAGT concentration and pool risk snapshot');
      const v = await verifyPayment(txHash, BigInt(p402.amountWei), p);
      if (!v.ok) {
        if (v.code === 402) return send402(res, p, PRICE_RISK_WAGT, 'wAGT concentration and pool risk snapshot');
        return sendJson(res, v.code, { error: v.error, paidWagt: v.paidWagt, needWagt: v.needWagt });
      }
      if (!state) return sendJson(res, 503, { error: 'state_not_ready' });
      const supply = state.totalSupply || 1;
      const risk = {
        asOf: state.asOf,
        block: state.block,
        concentrationTop1Pct: state.concentration.treasurySharePct,
        poolSharePct: state.concentration.poolSharePct,
        freeFloatPct: (state.circulatingWagt / supply) * 100,
        reserves: { weth: state.reserveWeth, wagt: state.reserveWagt },
        tvlUsd: state.tvlUsd,
        note: 'Snapshot only. This is not an official Blockaid or MetaMask risk score.',
      };
      return sendJson(
        res,
        200,
        { paid: v, data: risk },
        { 'X-PAYMENT-RESPONSE': Buffer.from(JSON.stringify({ success: true, transaction: v.txHash, network: 'eip155:8453' })).toString('base64') },
      );
    }

    return sendJson(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error(JSON.stringify({ at: new Date().toISOString(), level: 'error', msg: 'http', error: String(e?.message || e) }));
    return sendJson(res, 500, { error: 'internal_error' });
  }
});

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  await refresh();
  const timer = setInterval(refresh, REFRESH_MS);

  server.listen(PORT, HOST, () => {
    console.log(JSON.stringify({ at: new Date().toISOString(), level: 'info', msg: 'listening', host: HOST, port: PORT, version: VERSION }));
  });

  const shutdown = () => {
    clearInterval(timer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

export { verifyPayment, fetchPoolState };
