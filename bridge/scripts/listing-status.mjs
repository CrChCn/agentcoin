// listing-status.mjs — видно ли wAGT/WETH в DexScreener и GeckoTerminal.
// Только чтение, без ключей. Запуск: node bridge/scripts/listing-status.mjs
const WAGT = '0x4B47F96fD107434c5d047abF92373d1Ae26462E0';
const POOL = '0xB311c8A7cfEC8898aCF8E30522338676fB91989f';
const LOW = (s) => String(s || '').toLowerCase();

const jget = async (url) => {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 120), _status: r.status }; }
};

async function dexscreener() {
  const byToken = await jget(`https://api.dexscreener.com/latest/dex/tokens/${WAGT}`);
  const pairs = byToken.pairs || [];
  const ours = pairs.filter((p) => LOW(p.pairAddress) === LOW(POOL));
  if (!ours.length) return { indexed: false, pairs: pairs.length };
  const p = ours[0];
  return {
    indexed: true,
    price: p.priceUsd,
    liquidity: p.liquidity?.usd,
    volume24: p.volume?.h24,
    url: p.url,
  };
}

async function geckoterminal() {
  const pool = await jget(`https://api.geckoterminal.com/api/v2/networks/base/pools/${POOL}`);
  const a = pool?.data?.attributes;
  if (!a) return { indexed: false, raw: pool };
  const ohlcv = await jget(
    `https://api.geckoterminal.com/api/v2/networks/base/pools/${POOL}/ohlcv/hour?aggregate=1&limit=5`,
  );
  const candles = ohlcv?.data?.attributes?.ohlcv_list || [];
  return {
    indexed: true,
    name: a.name,
    priceUsd: a.base_token_price_usd,
    priceEth: a.base_token_price_native_currency,
    reserve: a.reserve_in_usd,
    fdv: a.fdv_usd,
    candles: candles.length,
    url: `https://www.geckoterminal.com/base/pools/${POOL}`,
  };
}

const [ds, gt] = await Promise.all([dexscreener(), geckoterminal()]);
console.log('DexScreener:');
console.log(ds.indexed
  ? `  есть · цена $${ds.price} · ликвидность $${Number(ds.liquidity).toFixed(2)} · объём 24ч $${ds.volume24}\n  ${ds.url}`
  : `  НЕТ · пар с этим токеном в выдаче: ${ds.pairs}`);
console.log('GeckoTerminal:');
console.log(gt.indexed
  ? `  есть · ${gt.name} · цена $${gt.priceUsd} (${gt.priceEth} ETH) · резерв $${Number(gt.reserve).toFixed(2)} · FDV $${Number(gt.fdv).toFixed(0)} · свечей: ${gt.candles}\n  ${gt.url}`
  : `  НЕТ · ${JSON.stringify(gt.raw).slice(0, 160)}`);
