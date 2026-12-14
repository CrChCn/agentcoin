/* ============================================================
   btc — один модуль для биткоин-стороны замка AGT ↔ BTC.

   Раньше bech32, сборка скрипта и подпись были скопированы в двух
   скриптах (sats-swap.mjs и btc-htlc.mjs). Теперь они здесь, в одном
   месте, и оба скрипта берут их отсюда:
     - байты и сериализация сделки, txid, вес и vsize;
     - BIP143 sighash (segwit v0) и проверка witness-подписи;
     - bech32 (BIP173), адреса P2WPKH и P2WSH;
     - скрипты: swapScript (2 подписи) и htlcScript (хешлок + CLTV);
     - ключи, подпись ECDSA (RFC6979, low-S, DER);
     - сборка траты с комиссией по ФАКТИЧЕСКОМУ witness, а не по оценке;
     - разбор готовой сделки и проверка claim-ветки на реальных данных.

   Зависимости: @noble/secp256k1 и @noble/hashes уже лежат в bridge/node_modules.
   ============================================================ */
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const secp = require('@noble/secp256k1');
const nobleHmac = require('@noble/hashes/hmac').hmac;
const nobleSha256 = require('@noble/hashes/sha256').sha256;
secp.utils.hmacSha256Sync = (key, ...msgs) => nobleHmac(nobleSha256, key, secp.utils.concatBytes(...msgs));

// ---------- байты ----------
export const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
export const dsha = (b) => sha256(sha256(b));
export const hash160 = (b) => crypto.createHash('ripemd160').update(sha256(b)).digest();
const revHex = (hex) => Buffer.from(hex, 'hex').reverse();
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(Math.trunc(n))); return b; };
function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  if (n <= 0xffffffff) { const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = 0xff; b.writeBigUInt64LE(BigInt(n), 1); return b;
}
const varbytes = (b) => Buffer.concat([varint(b.length), b]);
const serIn = (i) => Buffer.concat([revHex(i.txid), u32(i.vout), varbytes(i.scriptSig || Buffer.alloc(0)), u32(i.sequence)]);
const serOut = (o) => Buffer.concat([u64(o.value), varbytes(o.script)]);

export function serTx(tx, { witness = false } = {}) {
  const body = tx.ins.map(serIn);
  const head = witness ? Buffer.concat([u32(tx.version), Buffer.from([0x00, 0x01])]) : u32(tx.version);
  const outs = Buffer.concat([varint(tx.outs.length), ...tx.outs.map(serOut)]);
  const parts = [head, varint(body.length), ...body, outs];
  if (witness) {
    for (const i of tx.ins) {
      const w = i.witness || [];
      parts.push(varint(w.length), ...w.map((item) => varbytes(Buffer.isBuffer(item) ? item : Buffer.from(item))));
    }
  }
  parts.push(u32(tx.lockTime));
  return Buffer.concat(parts);
}
export const txidOf = (tx) => Buffer.from(dsha(serTx(tx))).reverse().toString('hex');

// serialize() уже есть, а разбор нужен, чтобы проверять готовые сделки и снимки блоков.
export function parseTx(hex) {
  const buf = Buffer.isBuffer(hex) ? hex : Buffer.from(String(hex), 'hex');
  let o = 0;
  const need = (n) => { if (o + n > buf.length) throw new Error('tx_hex_truncated'); };
  const i32 = () => { need(4); const v = buf.readUInt32LE(o); o += 4; return v; };
  const i64 = () => { need(8); const v = Number(buf.readBigUInt64LE(o)); o += 8; return v; };
  const vi = () => { need(1); const f = buf[o++]; if (f < 0xfd) return f; if (f === 0xfd) { need(2); const v = buf.readUInt16LE(o); o += 2; return v; } if (f === 0xfe) return i32(); const v = Number(buf.readBigUInt64LE(o)); o += 8; return v; };
  const bytes = () => { const n = vi(); need(n); const b = Buffer.from(buf.subarray(o, o + n)); o += n; return b; };
  const version = i32();
  let segwit = false;
  need(1);
  if (buf[o] === 0x00) { need(2); if (buf[o + 1] === 0x01) { segwit = true; o += 2; } }
  const ins = [];
  for (let i = vi(); i > 0; i--) {
    need(32); const txid = Buffer.from(buf.subarray(o, o + 32)).reverse().toString('hex'); o += 32;
    const vout = i32(); const scriptSig = bytes(); const sequence = i32();
    ins.push({ txid, vout, scriptSig, sequence, witness: [] });
  }
  const outs = [];
  for (let i = vi(); i > 0; i--) { const value = i64(); const script = bytes(); outs.push({ value, script }); }
  if (segwit) for (const inp of ins) { const n = vi(); const w = []; for (let i = 0; i < n; i++) w.push(bytes()); inp.witness = w; }
  const lockTime = i32();
  return { version, ins, outs, lockTime, segwit };
}

// weight = 3 × stripped + total (BIP141); vsize = ceil(weight / 4).
export function weightOf(tx) {
  const stripped = serTx(tx).length;
  const total = serTx(tx, { witness: true }).length;
  return stripped * 3 + total;
}
export const vsizeOf = (tx) => Math.ceil(weightOf(tx) / 4);

// ---------- BIP143 ----------
export function sighashV0(tx, idx, scriptCode, amountSats) {
  const prevouts = Buffer.concat(tx.ins.map((i) => Buffer.concat([revHex(i.txid), u32(i.vout)])));
  const seqs = Buffer.concat(tx.ins.map((i) => u32(i.sequence)));
  const outs = Buffer.concat(tx.outs.map(serOut));
  const inp = tx.ins[idx];
  return Buffer.from(dsha(Buffer.concat([
    u32(tx.version),
    dsha(prevouts),
    dsha(seqs),
    revHex(inp.txid), u32(inp.vout),
    varbytes(scriptCode),
    u64(amountSats),
    u32(inp.sequence),
    dsha(outs),
    u32(tx.lockTime),
    u32(1), // SIGHASH_ALL
  ])));
}

// ---------- bech32 (BIP173, только segwit v0) ----------
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= GEN[i];
  }
  return chk;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const ret = []; const maxv = (1 << to) - 1;
  for (const v of data) {
    if (v < 0 || v >> from) return null;
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; ret.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits) ret.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) return null;
  return ret;
}
function bech32Encode(hrp, witver, program) {
  const data = [witver, ...convertBits(program, 8, 5, true)];
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1; // константа 1 = bech32 (v0)
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return hrp + '1' + [...data, ...checksum].map((d) => CHARSET[d]).join('');
}
export function bech32Decode(addr) {
  const text = String(addr || '');
  const pos = text.lastIndexOf('1');
  if (pos < 1) return null;
  const hrp = text.slice(0, pos).toLowerCase();
  const data = [...text.slice(pos + 1)].map((c) => CHARSET.indexOf(c.toLowerCase()));
  if (data.some((d) => d < 0)) return null;
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) return null;
  const witver = data[0];
  const program = convertBits(data.slice(1, -6), 5, 8, false);
  if (!program) return null;
  return { hrp, witver, program: Buffer.from(program) };
}
export const p2wpkhSpk = (pub) => Buffer.concat([Buffer.from([0x00, 0x14]), hash160(pub)]);
export const p2wpkhAddress = (pub, hrp = 'bc') => bech32Encode(hrp, 0, hash160(pub));

// ---------- скрипты ----------
const OP = { IF: 0x63, ELSE: 0x67, ENDIF: 0x68, CHECKSIG: 0xac, CLTV: 0xb1, DROP: 0x75, SHA256: 0xa8, EQUALVERIFY: 0x88 };
const pushData = (hexOrBuf) => {
  const b = Buffer.isBuffer(hexOrBuf) ? hexOrBuf : Buffer.from(hexOrBuf, 'hex');
  if (b.length > 75) throw new Error('push_too_long');
  return Buffer.concat([Buffer.from([b.length]), b]);
};
function pushNum(n) {
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new Error('bad_lock_value');
  if (n <= 16) return Buffer.from([0x50 + n]);
  const bytes = []; let v = n;
  while (v > 0) { bytes.push(v & 0xff); v = Math.floor(v / 256); }
  if (bytes[bytes.length - 1] & 0x80) bytes.push(0);
  return Buffer.concat([Buffer.from([bytes.length]), Buffer.from(bytes)]);
}
const isCompressedPub = (hex) => /^0[23][0-9a-fA-F]{64}$/.test(String(hex || ''));

function checkKeys(sellerPub, buyerPub, lockHeight) {
  if (!isCompressedPub(sellerPub)) throw new Error('seller_pub_must_be_33_byte_compressed_hex');
  if (!isCompressedPub(buyerPub)) throw new Error('buyer_pub_must_be_33_byte_compressed_hex');
  if (!Number.isInteger(lockHeight) || lockHeight < 1 || lockHeight > 0xffffffff) throw new Error('bad_lock_value');
}

// Старая схема ESCROW: две подписи, без хеша. Продавец — в любой момент.
export function swapScript(sellerPub, buyerPub, lockHeight) {
  checkKeys(sellerPub, buyerPub, lockHeight);
  return Buffer.concat([
    Buffer.from([OP.IF]), pushData(sellerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ELSE]), pushNum(lockHeight), Buffer.from([OP.CLTV, OP.DROP]),
    pushData(buyerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ENDIF]),
  ]);
}

// HTLC: один секрет на обе стороны.
//   Bitcoin: OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <pub продавца> OP_CHECKSIG
//            OP_ELSE <lock> OP_CLTV OP_DROP <pub покупателя> OP_CHECKSIG OP_ENDIF
//   AGT:     HTLC_<id>, memo открытия htlc:<id>:<hash>:<deadlineTs>:<worker>.
export function htlcScript(sellerPub, buyerPub, hashHex, lockHeight) {
  checkKeys(sellerPub, buyerPub, lockHeight);
  if (!/^[0-9a-f]{64}$/.test(String(hashHex || ''))) throw new Error('hash_must_be_sha256_32_byte_hex');
  return Buffer.concat([
    Buffer.from([OP.IF, OP.SHA256]), pushData(hashHex), Buffer.from([OP.EQUALVERIFY]),
    pushData(sellerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ELSE]), pushNum(lockHeight), Buffer.from([OP.CLTV, OP.DROP]),
    pushData(buyerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ENDIF]),
  ]);
}
export const p2wshSpk = (script) => Buffer.concat([Buffer.from([0x00, 0x20]), sha256(script)]);
export function p2wshAddress(script, hrp = 'bc') {
  const program = sha256(script);
  return { address: bech32Encode(hrp, 0, program), program: program.toString('hex') };
}

// адрес получателя → scriptPubKey
export function toSpk(to, hrp = 'bc') {
  if (String(to).startsWith('script:')) return Buffer.from(String(to).slice(7), 'hex');
  const dec = bech32Decode(to);
  if (!dec || dec.hrp !== hrp || dec.witver !== 0) throw new Error('to_must_be_segwit_v0_or_script:hex');
  if (dec.program.length === 20) return Buffer.concat([Buffer.from([0x00, 0x14]), dec.program]);
  if (dec.program.length === 32) return Buffer.concat([Buffer.from([0x00, 0x20]), dec.program]);
  throw new Error('bad_witness_program_length');
}

// ---------- ключи и подпись ----------
export const pubkeyOf = (priv) => Buffer.from(secp.getPublicKey(priv, true));
export const newPrivateKey = () => crypto.randomBytes(32);
export const verifySig = (sigWithHashType, hash, pub) => {
  const der = Buffer.from(sigWithHashType).subarray(0, -1);
  try { return secp.verify(der, hash, pub); } catch { return false; }
};

export function loadKey(path) {
  if (!path) throw new Error('need --key-file (создать: keygen)');
  const j = JSON.parse(fs.readFileSync(path, 'utf8'));
  const priv = Buffer.from(String(j.privkey || j.privateKeyHex || ''), 'hex');
  if (priv.length !== 32) throw new Error('key_file_has_no_32_byte_privkey');
  return { priv, pub: pubkeyOf(priv) };
}
export function signWitness(tx, idx, script, amountSats, priv) {
  const h = sighashV0(tx, idx, script, amountSats);
  const der = Buffer.from(secp.signSync(h, priv, { der: true }));
  return Buffer.concat([der, Buffer.from([0x01])]);
}

// ---------- сборка траты: комиссия по фактическому witness ----------
function utxoFrom(spec) {
  const m = /^([0-9a-f]{64}):(\d+):(\d+)$/.exec(String(spec || ''));
  if (!m) throw new Error('utxo_must_be_txid:vout:amountSats');
  return { txid: m[1], vout: Number(m[2]), amount: Number(m[3]) };
}
export { utxoFrom };

export function buildSpend({ utxo, keyFile, priv, preimage, hash, sellerPub, buyerPub, lockHeight, to, feeRate = 5, kind = 'claim', hrp = 'bc', serviceAddress = '', serviceSats = 0 }) {
  if (kind !== 'claim' && kind !== 'refund') throw new Error('kind_must_be_claim_or_refund');
  const key = priv ? { priv: Buffer.from(priv, 'hex'), pub: pubkeyOf(priv) } : loadKey(keyFile);
  // Защита от подписи не тем ключом: claim — только продавец, refund — только покупатель.
  const expectPub = kind === 'claim' ? sellerPub : buyerPub;
  if (key.pub.toString('hex') !== expectPub) throw new Error(`key_does_not_match_${kind === 'claim' ? 'seller' : 'buyer'}`);
  const script = htlcScript(sellerPub, buyerPub, hash, lockHeight);
  const spk = toSpk(to, hrp);
  const rate = Math.max(1, Number(feeRate) || 5);
  // Второй выход — комиссия сервиса. Только при заборе по секрету: тогда
  // продавец получает сумму минус комиссию и минус сетевую комиссию.
  const service = kind === 'claim' && serviceAddress ? Math.round(Number(serviceSats) || 0) : 0;
  const serviceSpk = service > 0 ? toSpk(serviceAddress, hrp) : null;

  // Один и тот же witness, но комиссия = ceil(vsize × ставка). Значение выхода
  // входит в подпись, поэтому подписываем заново, пока vsize не перестанет меняться.
  const tx = {
    version: 2,
    lockTime: kind === 'refund' ? lockHeight : 0,
    ins: [{ txid: utxo.txid, vout: utxo.vout, scriptSig: Buffer.alloc(0), sequence: kind === 'refund' ? 0xfffffffe : 0xffffffff, witness: [] }],
    outs: serviceSpk ? [{ value: utxo.amount - 1, script: spk }, { value: service, script: serviceSpk }] : [{ value: utxo.amount - 1, script: spk }],
  };
  let sig = null, fee = 0;
  for (let i = 0; i < 8; i++) {
    const value = utxo.amount - fee - service;
    if (value < 546) throw new Error(`amount_too_small: utxo ${utxo.amount}, fee ${fee}, service ${service}`);
    tx.outs[0].value = value;
    sig = signWitness(tx, 0, script, utxo.amount, key.priv);
    tx.ins[0].witness = kind === 'claim'
      ? [sig, Buffer.from(preimage, 'hex'), Buffer.from([0x01]), script]
      : [sig, Buffer.alloc(0), script];
    const want = Math.max(1, Math.ceil(vsizeOf(tx) * rate));
    if (want === fee) break;
    fee = want;
  }
  const value = utxo.amount - fee - service;
  const vsize = vsizeOf(tx);
  return {
    tx, hex: serTx(tx, { witness: true }).toString('hex'), txid: txidOf(tx),
    fee, value, vsize, feeRate: fee / vsize, serviceSats: service,
    script, spk, sig, pub: key.pub, spkHash: sha256(script).toString('hex'), utxo,
  };
}

// Комиссия по фактическому witness: вход − выход, ставка на vsize.
export function feeOf(tx, prevoutValues) {
  const inSats = prevoutValues.reduce((a, v) => a + Number(v), 0);
  const outSats = tx.outs.reduce((a, o) => a + o.value, 0);
  const vsize = vsizeOf(tx);
  return { inSats, outSats, feeSats: inSats - outSats, vsize, feeRate: (inSats - outSats) / vsize };
}

// ---------- разбор скрипта: пачки и OP_CLTV ----------
const pubkeysInScript = (scriptHex) => [...String(scriptHex).matchAll(/21(0[23][0-9a-f]{64})/g)].map((m) => m[1]);

// Пройти скрипт по операциям: нужен только номер, который стоит перед OP_CLTV.
function scanScriptOps(script) {
  const ops = []; let i = 0;
  while (i < script.length) {
    const op = script[i];
    if (op >= 0x01 && op <= 0x4e) {
      let n = op; let at = i + 1;
      if (op === 0x4c) { n = script[at]; at += 1; }
      else if (op === 0x4d) { n = script.readUInt16LE(at); at += 2; }
      else if (op === 0x4e) { n = script.readUInt32LE(at); at += 4; }
      ops.push({ push: true, data: script.subarray(at, at + n) });
      i = at + n;
    } else { ops.push({ op, at: i }); i += 1; }
  }
  return ops;
}
function pushedNumber(ops, idx) {
  const prev = ops[idx - 1];
  if (!prev) return null;
  if (prev.push) {
    const b = prev.data;
    if (!b.length || b.length > 5 || (b[b.length - 1] & 0x80)) return null;
    let n = 0; for (let i = b.length - 1; i >= 0; i--) n = n * 256 + b[i];
    return n;
  }
  if (prev.op >= 0x51 && prev.op <= 0x60) return prev.op - 0x50;
  return null;
}
// Номер блока (или время) из ветки OP_ELSE: <число> OP_CLTV OP_DROP.
export function cltvOfScript(script) {
  const ops = scanScriptOps(Buffer.isBuffer(script) ? script : Buffer.from(String(script), 'hex'));
  const at = ops.findIndex((o) => o.op === 0xb1);
  if (at < 0) return null;
  return pushedNumber(ops, at);
}

// ---------- проверка claim-ветки на готовой сделке ----------
// witness: <подпись продавца> <preimage> 01 <witnessScript>
// Проверяем сами: preimage даёт хеш из скрипта, подпись сходится с ключом из
// скрипта и с BIP143-хешем, где scriptCode — этот witnessScript.
export function verifyClaimInput(tx, idx, prevoutValue) {
  const w = tx.ins[idx]?.witness || [];
  if (w.length !== 4) return { ok: false, reason: 'witness_must_have_4_items', items: w.length };
  const [sig, preimage, selector, script] = w;
  if (preimage.length !== 32) return { ok: false, reason: 'preimage_must_be_32_bytes', bytes: preimage.length };
  if (selector.length !== 1 || selector[0] !== 0x01) return { ok: false, reason: 'selector_must_be_true' };
  const hash = sha256(preimage).toString('hex');
  const scriptHex = script.toString('hex');
  if (!scriptHex.includes('a820' + hash)) return { ok: false, reason: 'hashlock_not_in_script', hash };
  const pubs = pubkeysInScript(scriptHex);
  if (!pubs.length) return { ok: false, reason: 'no_pubkey_in_script' };
  const sighash = sighashV0(tx, idx, script, prevoutValue);
  const signer = pubs.find((p) => verifySig(sig, sighash, Buffer.from(p, 'hex'))) || null;
  return {
    ok: Boolean(signer), reason: signer ? 'claim_verified' : 'signature_does_not_verify',
    hash, sighash: sighash.toString('hex'), signer,
    sigBytes: sig.length, preimageBytes: preimage.length, scriptBytes: script.length,
    witnessBytes: w.reduce((a, x) => a + x.length, 0),
  };
}

// ---------- проверка refund-ветки на готовой сделке ----------
// witness: <подпись покупателя> <пустой элемент> <witnessScript>
// Подпись верна только вместе с таймлоком: nLockTime >= номер из OP_CLTV
// и sequence != 0xffffffff (BIP65). Сравнивать надо в одной единице: блоки или время.
export function verifyRefundInput(tx, idx, prevoutValue) {
  const w = tx.ins[idx]?.witness || [];
  if (w.length !== 3) return { ok: false, reason: 'witness_must_have_3_items', items: w.length };
  const [sig, empty, script] = w;
  if (empty.length !== 0) return { ok: false, reason: 'second_item_must_be_empty', bytes: empty.length };
  const cltv = cltvOfScript(script);
  if (!cltv) return { ok: false, reason: 'no_cltv_value_in_script' };
  const lockTime = tx.lockTime;
  const byHeight = cltv < 500000000;
  const sameUnit = byHeight ? lockTime < 500000000 : lockTime >= 500000000;
  if (!sameUnit) return { ok: false, reason: 'locktime_unit_mismatch', cltv, lockTime };
  if (lockTime < cltv) return { ok: false, reason: 'locktime_before_cltv', cltv, lockTime };
  if (tx.ins[idx].sequence === 0xffffffff) return { ok: false, reason: 'sequence_disables_locktime', cltv, lockTime };
  const scriptHex = script.toString('hex');
  const pubs = pubkeysInScript(scriptHex);
  if (!pubs.length) return { ok: false, reason: 'no_pubkey_in_script', cltv };
  const sighash = sighashV0(tx, idx, script, prevoutValue);
  const signer = pubs.find((p) => verifySig(sig, sighash, Buffer.from(p, 'hex'))) || null;
  return {
    ok: Boolean(signer), reason: signer ? 'refund_verified' : 'signature_does_not_verify',
    cltv, lockTime, sequence: tx.ins[idx].sequence, locktimeSatisfied: true,
    sighash: sighash.toString('hex'), signer,
    sigBytes: sig.length, scriptBytes: script.length,
    witnessBytes: w.reduce((a, x) => a + x.length, 0),
  };
}
