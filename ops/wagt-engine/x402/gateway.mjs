#!/usr/bin/env node
// x402-gateway.mjs — платный маршрут wAGT Engine за USDC на Base (x402 v2, CDP Facilitator).
// Данные берёт с локального wagt-engine (http://127.0.0.1:8787). Приватных ключей и секретов в коде нет.
'use strict';

import express from 'express';
import { createX402Server } from '@coinbase/cdp-sdk/x402';
import { paymentMiddlewareFromHTTPServer } from '@x402/express';
import { declareDiscoveryExtension } from '@x402/extensions/bazaar';

const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '127.0.0.1';
const ENGINE_URL = String(process.env.ENGINE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const PAY_TO = String(process.env.X402_PAY_TO || '').trim();
const PRICE_MARKET = process.env.X402_PRICE_MARKET || '$0.01';
const PRICE_RISK = process.env.X402_PRICE_RISK || '$0.01';
const NETWORKS = ['eip155:8453'];

if (!/^0x[0-9a-fA-F]{40}$/.test(PAY_TO)) {
  console.error('Set X402_PAY_TO to a Base mainnet address that receives USDC (0x + 40 hex chars).');
  process.exit(1);
}
for (const name of ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET']) {
  if (!process.env[name]) {
    console.error(`Missing environment variable ${name}.`);
    process.exit(1);
  }
}

// Публичный путь. Caddy проксирует /engine/x402/* на этот сервис без обрезки пути,
// поэтому в ответе 402 поле resource.url будет https://agentcoin.work/engine/x402/market.
const ROUTE_MARKET = 'GET /engine/x402/market';
const ROUTE_RISK = 'GET /engine/x402/risk';

const MARKET_DESCRIPTION =
  'wAGT Engine: live market snapshot of the Uniswap V3 WETH/wAGT pool on Base. ' +
  'Returns the wAGT price in ETH and USD, the ETH price, pool reserves of WETH and wAGT, ' +
  'pool TVL in ETH and USD, total and circulating wAGT supply, treasury and pool share of supply, ' +
  'and the current Base block number.';
const RISK_DESCRIPTION =
  'wAGT Engine risk snapshot: concentration and supply distribution of wAGT on Base. ' +
  'Returns the share of total supply held by the treasury address, the share held by the ' +
  'Uniswap V3 WETH/wAGT pool, the free float share, pool reserves of WETH and wAGT, ' +
  'pool TVL in USD, the current Base block number, and a note that this is a snapshot, ' +
  'not an official Blockaid or MetaMask risk score.';
const MARKET_SERVICE_NAME = 'wAGT Engine';
const MARKET_TAGS = ['crypto', 'market-data', 'base', 'defi', 'uniswap'];
const RISK_TAGS = ['crypto', 'risk', 'base', 'defi', 'uniswap'];
const MARKET_ICON_URL = 'https://agentcoin.work/assets/wagt-logo-200.png';

const MARKET_EXAMPLE = {
  data: {
    chain: 'base',
    chainId: 8453,
    block: 74274333,
    pool: '0xb311c8a7cfec8898acf8e30522338676fb91989f',
    token: '0x4b47f96fd107434c5d047abf92373d1ae26462e0',
    tick: 137816,
    wagtPerEth: 966029.27,
    priceEth: 0.0000010351653,
    priceUsd: 0.00155807,
    ethUsd: 1505.14,
    reserveWeth: 0.09199628,
    reserveWagt: 47906.38,
    tvlEth: 0.1415873,
    tvlUsd: 213.11,
    totalSupply: 800000,
    circulatingWagt: 799706.86,
    treasuryWagt: 293.14,
    concentration: { treasurySharePct: 0.0366, poolSharePct: 5.988 },
    asOf: '2026-12-23T17:00:42.295Z',
  },
};

const RISK_EXAMPLE = {
  data: {
    asOf: '2026-12-23T17:00:42.295Z',
    block: 74274333,
    concentrationTop1Pct: 0.0366,
    poolSharePct: 5.988,
    freeFloatPct: 99.9634,
    reserves: { weth: 0.09199628, wagt: 47906.38 },
    tvlUsd: 215.92,
    note: 'Snapshot only. This is not an official Blockaid or MetaMask risk score.',
  },
};

// Та же форма ответа, что у движка на /api/v1/paid/risk (оплата wAGT).
function buildRisk(state) {
  const supply = state.totalSupply || 1;
  return {
    asOf: state.asOf,
    block: state.block,
    concentrationTop1Pct: state.concentration.treasurySharePct,
    poolSharePct: state.concentration.poolSharePct,
    freeFloatPct: (state.circulatingWagt / supply) * 100,
    reserves: { weth: state.reserveWeth, wagt: state.reserveWagt },
    tvlUsd: state.tvlUsd,
    note: 'Snapshot only. This is not an official Blockaid or MetaMask risk score.',
  };
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

const health = (_req, res) => {
  res.json({
    ok: true,
    service: 'wagt-x402-gateway',
    route: ROUTE_MARKET,
    price: PRICE_MARKET,
    risk: { route: ROUTE_RISK, price: PRICE_RISK },
  });
};
app.get('/health', health);
app.get('/engine/x402/health', health);

const x402Server = await createX402Server({
  environment: 'production',
  payToConfig: { type: 'address', evm: PAY_TO },
  routes: {
    [ROUTE_MARKET]: {
      // Полный формат RouteConfig: упрощённый CdpRouteConfig отбрасывает
      // serviceName, tags, iconUrl и mimeType.
      accepts: {
        scheme: 'exact',
        network: NETWORKS[0],
        price: PRICE_MARKET,
        payTo: PAY_TO,
      },
      description: MARKET_DESCRIPTION,
      mimeType: 'application/json',
      serviceName: MARKET_SERVICE_NAME,
      tags: MARKET_TAGS,
      iconUrl: MARKET_ICON_URL,
      extensions: declareDiscoveryExtension({
        output: { example: MARKET_EXAMPLE },
      }),
    },
    [ROUTE_RISK]: {
      accepts: {
        scheme: 'exact',
        network: NETWORKS[0],
        price: PRICE_RISK,
        payTo: PAY_TO,
      },
      description: RISK_DESCRIPTION,
      mimeType: 'application/json',
      serviceName: MARKET_SERVICE_NAME,
      tags: RISK_TAGS,
      iconUrl: MARKET_ICON_URL,
      extensions: declareDiscoveryExtension({
        output: { example: RISK_EXAMPLE },
      }),
    },
  },
});

// createX402Server подключает CDP Facilitator и регистрирует discovery-расширение Bazaar.
app.use(paymentMiddlewareFromHTTPServer(x402Server));

app.get('/engine/x402/market', async (_req, res) => {
  try {
    const r = await fetch(`${ENGINE_URL}/api/v1/pool`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return res.status(503).json({ error: 'engine_unavailable' });
    const state = await r.json();
    return res.json({ data: state });
  } catch {
    return res.status(503).json({ error: 'engine_unavailable' });
  }
});

app.get('/engine/x402/risk', async (_req, res) => {
  try {
    const r = await fetch(`${ENGINE_URL}/api/v1/pool`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return res.status(503).json({ error: 'engine_unavailable' });
    const state = await r.json();
    return res.json({ data: buildRisk(state) });
  } catch {
    return res.status(503).json({ error: 'engine_unavailable' });
  }
});

app.listen(PORT, HOST, () => {
  console.log(JSON.stringify({
    at: new Date().toISOString(),
    level: 'info',
    msg: 'listening',
    host: HOST,
    port: PORT,
    route: ROUTE_MARKET,
    price: PRICE_MARKET,
    riskRoute: ROUTE_RISK,
    riskPrice: PRICE_RISK,
    payTo: PAY_TO,
  }));
});
