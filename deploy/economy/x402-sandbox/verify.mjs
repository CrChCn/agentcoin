// Проверка тестового x402-платежа для локальной песочницы.
// Проверяет форму, совпадение условий и подпись EIP-712 / EIP-3009.
// Блокчейн, USDC и реальные деньги не используются.
import { keccak256 } from './keccak256.mjs';

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX32_RE = /^0x[0-9a-fA-F]{64}$/;
const SIG_RE = /^0x[0-9a-fA-F]{130}$/;

const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const G = {
  x: 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n,
  y: 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n,
};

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
function pointMul(k, p = G) {
  let r = null, b = p;
  k = mod(k, N);
  while (k > 0n) { if (k & 1n) r = pointAdd(r, b); b = pointAdd(b, b); k >>= 1n; }
  return r;
}
function powMod(base, exp, m) {
  let r = 1n;
  base = mod(base, m);
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % m;
    base = (base * base) % m;
    exp >>= 1n;
  }
  return r;
}
const bits2int = (buf) => {
  const x = BigInt('0x' + (buf.length ? buf.toString('hex') : '0'));
  const bl = buf.length * 8;
  return bl > 256 ? x >> BigInt(bl - 256) : x;
};
const hexBuf = (h) => Buffer.from(String(h).replace(/^0x/, ''), 'hex');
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
function recoverAddress(digest, sig) {
  const r = BigInt('0x' + sig.slice(2, 66));
  const s = BigInt('0x' + sig.slice(66, 130));
  const v = parseInt(sig.slice(130, 132), 16);
  if (r < 1n || r >= N || s < 1n || s >= N) return null;
  let recid = v >= 27 ? v - 27 : v;
  if (recid !== 0 && recid !== 1) return null;
  const x = r;
  const y2 = mod(x * x * x + 7n, P);
  let y = powMod(y2, (P + 1n) / 4n, P);
  if (mod(y * y, P) !== y2) return null;
  if (Number(y & 1n) !== recid) y = P - y;
  const R = { x, y };
  const z = bits2int(digest);
  const rInv = modInv(r, N);
  const u1 = mod(-z * rInv, N);
  const u2 = mod(s * rInv, N);
  const Q = pointAdd(pointMul(u1), pointMul(u2, R));
  if (!Q) return null;
  const pubHex = Q.x.toString(16).padStart(64, '0') + Q.y.toString(16).padStart(64, '0');
  return '0x' + keccak256(Buffer.from(pubHex, 'hex')).slice(-40);
}

export function validatePaymentRequest(body, nowSec = Math.floor(Date.now() / 1000)) {
  const fail = (invalidReason) => ({ ok: false, invalidReason });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('invalid_body');
  if (body.x402Version !== 2) return fail('invalid_x402_version');
  const payment = body.paymentPayload;
  const req = body.paymentRequirements;
  if (!payment || typeof payment !== 'object' || payment.x402Version !== 2) return fail('invalid_payment_payload');
  if (!req || typeof req !== 'object') return fail('missing_requirements');
  const acc = payment.accepted;
  if (!acc || typeof acc !== 'object') return fail('missing_accepted');
  if (acc.scheme !== 'exact' || req.scheme !== 'exact') return fail('invalid_scheme');
  if (!/^eip155:\d+$/.test(String(req.network || '')) || acc.network !== req.network) return fail('invalid_network');
  if (!ADDR_RE.test(String(req.asset || '')) || String(acc.asset || '').toLowerCase() !== String(req.asset).toLowerCase()) return fail('asset_mismatch');
  if (!ADDR_RE.test(String(req.payTo || '')) || String(acc.payTo || '').toLowerCase() !== String(req.payTo).toLowerCase()) return fail('pay_to_mismatch');
  if (!/^[0-9]+$/.test(String(req.amount || '')) || BigInt(req.amount) <= 0n || String(acc.amount) !== String(req.amount)) return fail('amount_mismatch');

  const payload = payment.payload;
  const auth = payload && payload.authorization;
  if (!payload || !auth || typeof auth !== 'object') return fail('missing_authorization');
  if (!ADDR_RE.test(String(auth.from || ''))) return fail('invalid_from');
  if (String(auth.to || '').toLowerCase() !== String(req.payTo).toLowerCase()) return fail('authorization_to_mismatch');
  if (String(auth.value) !== String(req.amount)) return fail('authorization_value_mismatch');
  if (!/^[0-9]+$/.test(String(auth.validAfter || '')) || !/^[0-9]+$/.test(String(auth.validBefore || ''))) return fail('invalid_validity');
  if (Number(auth.validBefore) <= nowSec) return fail('authorization_expired');
  if (Number(auth.validAfter) > nowSec + 30) return fail('authorization_not_yet_valid');
  if (!HEX32_RE.test(String(auth.nonce || ''))) return fail('invalid_nonce');
  if (!SIG_RE.test(String(payload.signature || ''))) return fail('invalid_signature');

  const chainId = Number(String(req.network).split(':')[1]);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return fail('invalid_network');
  const name = String((acc.extra && acc.extra.name) || 'USD Coin');
  const version = String((acc.extra && acc.extra.version) || '2');
  let digest;
  try {
    digest = eip712Digest({
      name, version, chainId, verifyingContract: req.asset,
      from: auth.from, to: auth.to, value: auth.value,
      validAfter: auth.validAfter, validBefore: auth.validBefore, nonce: auth.nonce,
    });
  } catch {
    return fail('digest_failed');
  }
  const signer = recoverAddress(digest, payload.signature);
  if (!signer || signer.toLowerCase() !== String(auth.from).toLowerCase()) return fail('signature_mismatch');
  return { ok: true, payer: auth.from, requirement: req, authorization: auth };
}
