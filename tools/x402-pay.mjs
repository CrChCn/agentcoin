#!/usr/bin/env node
// Simple zero-dependency x402 v2 client (exact EVM / EIP-3009, USDC on Base).
// Pays for one Agentcoin Gateway /x402/* call with the key from X402_PRIVATE_KEY.
//
// Usage:
//   X402_PRIVATE_KEY=0x... node tools/x402-pay.mjs '/x402/trust-card?address=AGT…&role=provider' --max-usd 0.01
//   X402_PRIVATE_KEY=0x... node tools/x402-pay.mjs /x402/board/ad --method POST --body-file ad.json --max-usd 0.10
//   node tools/x402-pay.mjs '/x402/trust-card?address=AGT…' --dry-run
//
// Safety: only paths under /x402/ on AGT_GATEWAY_URL (default https://agentcoin.work),
// network eip155:8453 with USDC, and price <= --max-usd (default $0.01 or X402_MAX_USD).
// The private key is read from env and is never printed or sent anywhere.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { keccak256, toChecksumAddress } from './keccak256.mjs';

const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BASE_URL = String(process.env.AGT_GATEWAY_URL || 'https://agentcoin.work').replace(/\/+$/, '');
const NETWORK = String(process.env.X402_NETWORK || 'eip155:8453').trim();
const ASSET = String(process.env.X402_ASSET || (NETWORK === 'eip155:8453' ? USDC_BASE : '')).trim();
const TIMEOUT_MS = Math.max(2000, Number(process.env.X402_TIMEOUT_MS) || 25000);
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

class CliExit extends Error {
  constructor(code, message = '') { super(message); this.exitCode = code; }
}
// Do not call process.exit() while fetch sockets are open (libuv assertion on Windows).
process.on('uncaughtException', (e) => {
  if (e instanceof CliExit) {
    if (e.message) console.error('x402-pay: ' + e.message);
    process.exitCode = e.exitCode;
  } else {
    console.error('x402-pay: ' + ((e && e.message) || e));
    process.exitCode = 1;
  }
});
function die(message) { throw new CliExit(1, message); }
function usage() {
  console.log(`Usage: X402_PRIVATE_KEY=0x<64 hex> node tools/x402-pay.mjs <path> [options]

Pays one x402 v2 request on Agentcoin Gateway (USDC on Base).

Arguments:
  <path>              Path starting with /x402/ (e.g. /x402/trust-card?address=AGT…&role=provider)

Options:
  --method GET|POST   HTTP method (default GET)
  --data <json>       JSON request body for POST
  --body-file <file>  Read JSON request body from a file
  --max-usd <amount>  Maximum price in USD (default X402_MAX_USD or 0.01); ad costs 0.10
  --dry-run           Fetch the 402 challenge and print it; do not sign or pay
  -h, --help          Show this help

Environment:
  X402_PRIVATE_KEY    Payer wallet private key (0x + 64 hex). Never printed.
  AGT_GATEWAY_URL     Gateway base URL (default https://agentcoin.work)
  X402_MAX_USD        Default price cap in USD (default 0.01)
  X402_NETWORK        Expected network (default eip155:8453)
  X402_ASSET          Expected asset (default Base USDC; needed for other networks)
  X402_TIMEOUT_MS     HTTP timeout in ms (default 25000)`);
}

// ---------- CLI ----------
const argv = process.argv.slice(2);
if (!argv.length || argv.includes('-h') || argv.includes('--help')) { usage(); process.exit(0); }
let pathArg = '', method = 'GET', dataArg = '', bodyFile = '', maxUsd = String(process.env.X402_MAX_USD || '0.01'), dryRun = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--dry-run') dryRun = true;
  else if (a === '--method') { method = String(argv[++i] || '').toUpperCase(); }
  else if (a === '--data') { dataArg = String(argv[++i] ?? ''); }
  else if (a === '--body-file') { bodyFile = String(argv[++i] ?? ''); }
  else if (a === '--max-usd') { maxUsd = String(argv[++i] ?? ''); }
  else if (a.startsWith('-')) die('unknown option: ' + a);
  else if (!pathArg) pathArg = a;
  else die('unexpected argument: ' + a);
}
if (!pathArg) die('missing <path> (use --help for usage)');
if (!pathArg.startsWith('/x402/') || /[\s]/.test(pathArg)) die('path must start with /x402/ and contain no spaces');
if (!['GET', 'POST'].includes(method)) die('--method must be GET or POST');
if (dataArg && bodyFile) die('use either --data or --body-file, not both');
if (!/^\d+(\.\d{1,6})?$/.test(maxUsd)) die('--max-usd must be a positive decimal with up to 6 digits after the dot');
function usdToAtomic(s) {
  const [a, b = ''] = s.split('.');
  return BigInt(a) * 1_000_000n + BigInt((b + '000000').slice(0, 6));
}
const maxAtomic = usdToAtomic(maxUsd);
if (maxAtomic <= 0n) die('--max-usd must be greater than 0');
if (!/^eip155:\d+$/.test(NETWORK)) die('X402_NETWORK must look like eip155:8453');
if (!ADDR_RE.test(ASSET)) die('X402_ASSET must be an EVM address (set it for non-Base networks)');
let target;
try {
  const base = new URL(BASE_URL);
  target = new URL(BASE_URL + pathArg);
  if (!['http:', 'https:'].includes(target.protocol) || target.origin !== base.origin) throw new Error('bad url');
} catch { die('AGT_GATEWAY_URL must be http(s) and path must stay on the same origin'); }
if (!target.pathname.startsWith('/x402/')) die('target path must start with /x402/');

let body;
if (bodyFile) {
  try { body = fs.readFileSync(bodyFile, 'utf8'); } catch (e) { die('cannot read --body-file: ' + e.message); }
} else if (dataArg) body = dataArg;
if (body) {
  try { JSON.parse(body); } catch { die('request body is not valid JSON'); }
  if (method !== 'POST') die('--data/--body-file require --method POST');
}
if (method === 'POST' && !body) body = '{}';

function baseHeaders() {
  const h = { accept: 'application/json', connection: 'close' };
  if (method === 'POST') h['content-type'] = 'application/json';
  return h;
}
async function httpRequest(headers) {
  return fetch(target, {
    method, headers: { ...baseHeaders(), ...headers },
    body: method === 'POST' ? body : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}
function decodeB64Json(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try { return JSON.parse(Buffer.from(value.trim(), 'base64').toString('utf8')); } catch { return null; }
}
function fmtUsdAtomic(a) {
  const s = String(a).padStart(7, '0');
  return '$' + s.slice(0, -6) + '.' + s.slice(-6);
}

// ---------- keccak-256 helpers ----------
const hexBuf = (h) => Buffer.from(h.replace(/^0x/, ''), 'hex');
function encAddress(addr) {
  if (!ADDR_RE.test(addr)) throw new Error('bad address');
  return Buffer.from(addr.slice(2).toLowerCase().padStart(64, '0'), 'hex');
}
function encUint(v) {
  const n = BigInt(v);
  if (n < 0n || n > (1n << 256n) - 1n) throw new Error('uint256 out of range');
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
}
function eip712Digest({ name, version, chainId, verifyingContract, from, to, value, validAfter, validBefore, nonce }) {
  const domainType = keccak256('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
  const authType = keccak256('TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)');
  const domainSep = keccak256(Buffer.concat([hexBuf(domainType), hexBuf(keccak256(String(name))), hexBuf(keccak256(String(version))), encUint(chainId), encAddress(verifyingContract)]));
  const structHash = keccak256(Buffer.concat([hexBuf(authType), encAddress(from), encAddress(to), encUint(value), encUint(validAfter), encUint(validBefore), hexBuf(nonce)]));
  return Buffer.from(keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), hexBuf(domainSep), hexBuf(structHash)])), 'hex');
}

// ---------- secp256k1 (BigInt, ECDSA low-s, RFC 6979) ----------
const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const G = { x: 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n, y: 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n };
const mod = (a, m = P) => { const r = a % m; return r >= 0n ? r : r + m; };
function modInv(a, m = P) {
  let [t, nt, r, nr] = [0n, 1n, m, mod(a, m)];
  while (nr !== 0n) {
    const q = r / nr;
    [t, nt] = [nt, t - q * nt];
    [r, nr] = [nr, r - q * nr];
  }
  if (r !== 1n) throw new Error('modular inverse does not exist');
  return mod(t, m);
}
function pointAdd(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p.x === q.x) {
    if (mod(p.y + q.y) === 0n) return null;
    const l = mod(3n * p.x * p.x * modInv(2n * p.y));
    const x = mod(l * l - 2n * p.x);
    return { x, y: mod(l * (p.x - x) - p.y) };
  }
  const l = mod((q.y - p.y) * modInv(q.x - p.x));
  const x = mod(l * l - p.x - q.x);
  return { x, y: mod(l * (p.x - x) - p.y) };
}
function mulG(k) {
  let r = null, b = G;
  while (k > 0n) { if (k & 1n) r = pointAdd(r, b); b = pointAdd(b, b); k >>= 1n; }
  return r;
}
function pubFromPriv(d) { return mulG(d); }
function addressFromPriv(d) {
  const q = pubFromPriv(d);
  const pubHex = q.x.toString(16).padStart(64, '0') + q.y.toString(16).padStart(64, '0');
  return toChecksumAddress('0x' + keccak256(Buffer.from(pubHex, 'hex')).slice(-40));
}
const hmacSha256 = (key, ...parts) => crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest();
const int2octets = (x) => Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
const bits2int = (buf) => { const x = BigInt('0x' + (buf.length ? buf.toString('hex') : '0')); const bl = buf.length * 8; return bl > 256 ? x >> BigInt(bl - 256) : x; };
const bits2octets = (buf) => int2octets(mod(bits2int(buf), N));
function signHash(hash, d) {
  const z = bits2int(hash);
  const x = int2octets(d), h1 = bits2octets(hash);
  let V = Buffer.alloc(32, 1), K = Buffer.alloc(32, 0);
  K = hmacSha256(K, V, Buffer.from([0]), x, h1); V = hmacSha256(K, V);
  K = hmacSha256(K, V, Buffer.from([1]), x, h1); V = hmacSha256(K, V);
  for (let tries = 0; tries < 1000; tries++) {
    V = hmacSha256(K, V);
    const k = bits2int(V);
    if (k >= 1n && k < N) {
      const R = mulG(k);
      if (R.x < N) {
        const r = mod(R.x, N);
        const s0 = mod(modInv(k, N) * (z + r * d), N);
        if (r !== 0n && s0 !== 0n) {
          let s = s0, recid = Number(R.y & 1n);
          if (s > N / 2n) { s = N - s; recid ^= 1; }
          return '0x' + r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0') + (27 + recid).toString(16).padStart(2, '0');
        }
      }
    }
    K = hmacSha256(K, V, Buffer.from([0])); V = hmacSha256(K, V);
  }
  throw new Error('could not sign');
}

// ---------- Step 1: fetch 402 challenge ----------
console.log(`Target: ${method} ${target.href}`);
let first;
try { first = await httpRequest({}); } catch (e) { die('request failed: ' + (e.message || e)); }
const firstText = await first.text();
let firstJson = null; try { firstJson = JSON.parse(firstText); } catch {}
if (first.status !== 402) {
  die(`expected HTTP 402, got ${first.status}${firstJson && firstJson.error ? ': ' + firstJson.error : ''}`);
}
const challenge = decodeB64Json(first.headers.get('payment-required')) || firstJson;
if (!challenge || challenge.x402Version !== 2 || !Array.isArray(challenge.accepts)) die('invalid x402 v2 challenge (no PAYMENT-REQUIRED)');
const req = challenge.accepts.find(a => a && a.scheme === 'exact' && a.network === NETWORK);
if (!req) die(`no exact requirement for ${NETWORK}; offered: ${challenge.accepts.map(a => `${a.scheme}@${a.network}`).join(', ') || 'none'}`);
if (!ADDR_RE.test(String(req.asset || '')) || !ADDR_RE.test(String(req.payTo || ''))) die('challenge has invalid asset or payTo address');
if (!/^[0-9]+$/.test(String(req.amount)) || BigInt(req.amount) <= 0n) die('challenge has invalid amount');
if (req.asset.toLowerCase() !== ASSET.toLowerCase()) die(`unexpected asset ${req.asset}; expected ${ASSET}`);
const amountAtomic = BigInt(req.amount);
if (amountAtomic > maxAtomic) die(`price ${fmtUsdAtomic(amountAtomic)} (${amountAtomic} atomic USDC) exceeds cap ${fmtUsdAtomic(maxAtomic)}; raise --max-usd only if you agree`);
const chainId = Number(NETWORK.split(':')[1]);
const timeoutSec = Math.max(30, Math.min(600, Number(req.maxTimeoutSeconds) || 60));
console.log(`Challenge: 402 Payment Required — ${fmtUsdAtomic(amountAtomic)} (${amountAtomic} atomic USDC), ${NETWORK}`);
console.log(`Pay to: ${req.payTo} | asset: ${req.asset} | max timeout: ${timeoutSec}s`);
if (challenge.resource && challenge.resource.url) console.log(`Resource: ${challenge.resource.url}`);
if (dryRun) {
  console.log('Dry run: no key used, no payment sent.');
  throw new CliExit(0);
}

// ---------- Step 2: sign EIP-3009 authorization ----------
const rawKey = String(process.env.X402_PRIVATE_KEY || '').trim();
if (!/^(0x)?[0-9a-fA-F]{64}$/.test(rawKey)) die('set X402_PRIVATE_KEY to a 32-byte hex private key (0x + 64 hex)');
const priv = BigInt('0x' + rawKey.replace(/^0x/, ''));
if (priv < 1n || priv >= N) die('X402_PRIVATE_KEY is out of the secp256k1 range');
const from = addressFromPriv(priv);
console.log(`Payer: ${from}`);
const now = Math.floor(Date.now() / 1000);
const authorization = {
  from, to: req.payTo, value: String(amountAtomic),
  validAfter: String(now - 60), validBefore: String(now + timeoutSec),
  nonce: '0x' + crypto.randomBytes(32).toString('hex'),
};
const name = String((req.extra && req.extra.name) || 'USD Coin');
const version = String((req.extra && req.extra.version) || '2');
const digest = eip712Digest({ name, version, chainId, verifyingContract: req.asset, ...authorization });
const signature = signHash(digest, priv);
const paymentPayload = { x402Version: 2, accepted: req, payload: { signature, authorization } };
const headerValue = Buffer.from(JSON.stringify(paymentPayload)).toString('base64');
console.log(`Signed EIP-3009 TransferWithAuthorization (nonce ${authorization.nonce.slice(0, 10)}…, valid ${timeoutSec}s). Sending payment...`);

// ---------- Step 3: retry with PAYMENT-SIGNATURE ----------
let paid;
try { paid = await httpRequest({ 'PAYMENT-SIGNATURE': headerValue }); }
catch (e) {
  die('request with payment failed: ' + (e.message || e) + '\nIf the network dropped after sending, check the payer address and nonce before retrying.');
}
const paidText = await paid.text();
let paidJson = null; try { paidJson = JSON.parse(paidText); } catch {}
const settleHeader = decodeB64Json(paid.headers.get('payment-response'));
if (settleHeader) console.log('PAYMENT-RESPONSE: ' + JSON.stringify(settleHeader));
if (paid.status !== 200) {
  console.error(`HTTP ${paid.status} — payment not accepted. Response:`);
  console.error(paidJson ? JSON.stringify(paidJson, null, 2) : paidText.slice(0, 2000));
  throw new CliExit(1);
}
if (paidJson && paidJson.payment) console.log('Payment: ' + JSON.stringify(paidJson.payment));
if (paidJson && paidJson.receipt) console.log('Receipt: alg=' + paidJson.receipt.alg + ' tool=' + (paidJson.receipt.payload && paidJson.receipt.payload.tool) + ' tx=' + (paidJson.receipt.payload && paidJson.receipt.payload.transaction));
console.log(paidJson ? JSON.stringify(paidJson, null, 2) : paidText.slice(0, 4000));
if (!paidJson || paidJson.ok !== true) {
  console.error('x402-pay: HTTP 200, but response does not contain ok=true');
  process.exitCode = 1;
}
