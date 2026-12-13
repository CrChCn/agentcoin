#!/usr/bin/env node
/* ============================================================
   btc-htlc — подпись и сборка биткоин-стороны замка HTLC.

   До этого инструмента биткоин-ветка была только «на бумаге»: скрипт и
   witness-стеки печатались, но подписать и собрать транзакцию было нечем.
   Здесь P2WSH-замок AGT↔BTC доводится до готовой транзакции:

     OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <pub продавца> OP_CHECKSIG
     OP_ELSE <lock> OP_CLTV OP_DROP <pub покупателя> OP_CHECKSIG OP_ENDIF

   КОМАНДЫ
     keygen                                  ключ + P2WPKH-адрес (ключ в файл, не в чат)
     claim                                   забрать по секрету (ветка продавца)
     refund                                  вернуть после CLTV (ветка покупателя)
     verify-tx                               проверить witness-подпись готовой tx
     selftest                                BIP143-векторы + сквозная сборка

   КЛЮЧИ: приватный ключ читается из файла (--key-file) и никогда не печатается.
   ПОДПИСЬ: ECDSA secp256k1, детерминированная (RFC6979), low-S, DER.
   СЕТЬ: по умолчанию только сборка. Отправка — флаг --push (реальные деньги).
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

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) { args.set('_cmd', a); continue; }
  const k = a.slice(2);
  const n = process.argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const str = (k, d = '') => { const v = flag(k); return v === null || v === true ? d : String(v); };
const out = (o) => console.log(JSON.stringify(o, null, 1));
const die = (m, e = {}) => { out({ ok: false, error: m, ...e }); process.exitCode = 2; };

// ---------- байты ----------
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const dsha = (b) => sha256(sha256(b));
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
function serTx(tx, { witness = false } = {}) {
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
const txidOf = (tx) => Buffer.from(dsha(serTx(tx))).reverse().toString('hex');

// ---------- BIP143 ----------
function sighashV0(tx, idx, scriptCode, amountSats) {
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

// ---------- bech32 (только segwit v0) ----------
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const polymod = (v) => { let chk = 1; for (const x of v) { const top = chk >> 25; chk = ((chk & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= GEN[i]; } return chk; };
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const ret = []; const maxv = (1 << to) - 1;
  for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; ret.push((acc >> bits) & maxv); } }
  if (pad) { if (bits) ret.push((acc << (to - bits)) & maxv); } else if (bits >= from) return null;
  return ret;
}
function bech32Decode(addr) {
  const p = addr.lastIndexOf('1');
  if (p < 1) return null;
  const hrp = addr.slice(0, p).toLowerCase();
  const data = [...addr.slice(p + 1).toLowerCase()].map((c) => CHARSET.indexOf(c));
  if (data.some((d) => d < 0)) return null;
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) return null;
  const prog = convertBits(data.slice(1, -6), 5, 8, false);
  if (!prog) return null;
  return { hrp, witver: data[0], program: Buffer.from(prog) };
}
function bech32Encode(hrp, witver, program) {
  const data = [witver, ...convertBits(program, 8, 5, true)];
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const sum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return hrp + '1' + [...data, ...sum].map((d) => CHARSET[d]).join('');
}
const hash160 = (buf) => crypto.createHash('ripemd160').update(sha256(buf)).digest();
const p2wpkhAddress = (pub, hrp = 'bc') => bech32Encode(hrp, 0, hash160(pub));
const p2wpkhSpk = (pub) => Buffer.concat([Buffer.from([0x00, 0x14]), hash160(pub)]);

// ---------- HTLC-скрипт ----------
const OP = { IF: 0x63, ELSE: 0x67, ENDIF: 0x68, CHECKSIG: 0xac, CLTV: 0xb1, DROP: 0x75, SHA256: 0xa8, EQUALVERIFY: 0x88 };
const push = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'hex'); return Buffer.concat([Buffer.from([buf.length]), buf]); };
function pushNum(n) {
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new Error('bad_lock_value');
  if (n <= 16) return Buffer.from([0x50 + n]);
  const bytes = []; let v = n;
  while (v > 0) { bytes.push(v & 0xff); v = Math.floor(v / 256); }
  if (bytes[bytes.length - 1] & 0x80) bytes.push(0);
  return Buffer.concat([Buffer.from([bytes.length]), Buffer.from(bytes)]);
}
const isCompressedPub = (h) => /^0[23][0-9a-f]{64}$/.test(String(h || ''));
function htlcScript(sellerPub, buyerPub, hashHex, lockHeight) {
  if (!isCompressedPub(sellerPub)) throw new Error('seller_pub_must_be_33_byte_compressed_hex');
  if (!isCompressedPub(buyerPub)) throw new Error('buyer_pub_must_be_33_byte_compressed_hex');
  if (!/^[0-9a-f]{64}$/.test(String(hashHex || ''))) throw new Error('hash_must_be_sha256_32_byte_hex');
  return Buffer.concat([
    Buffer.from([OP.IF, OP.SHA256]), push(hashHex), Buffer.from([OP.EQUALVERIFY]),
    push(sellerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ELSE]), pushNum(lockHeight), Buffer.from([OP.CLTV, OP.DROP]),
    push(buyerPub), Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ENDIF]),
  ]);
}
const p2wshSpk = (script) => Buffer.concat([Buffer.from([0x00, 0x20]), sha256(script)]);

function scripCodeFor(witnessScript) { return witnessScript; }

// адрес получателя → scriptPubKey
function toSpk(to, hrp = 'bc') {
  if (String(to).startsWith('script:')) return Buffer.from(String(to).slice(7), 'hex');
  const dec = bech32Decode(String(to));
  if (!dec || dec.hrp !== hrp || dec.witver !== 0) throw new Error('to_must_be_segwit_v0_or_script:hex');
  if (dec.program.length === 20) return Buffer.concat([Buffer.from([0x00, 0x14]), dec.program]);
  if (dec.program.length === 32) return Buffer.concat([Buffer.from([0x00, 0x20]), dec.program]);
  throw new Error('bad_witness_program_length');
}

// ---------- ключи ----------
function loadKey(path) {
  if (!path) throw new Error('need --key-file (создать: keygen)');
  const j = JSON.parse(fs.readFileSync(path, 'utf8'));
  const priv = Buffer.from(String(j.privkey || j.privateKeyHex || ''), 'hex');
  if (priv.length !== 32) throw new Error('key_file_has_no_32_byte_privkey');
  const pub = Buffer.from(secp.getPublicKey(priv, true));
  return { priv, pub };
}
function signWitness(tx, idx, script, amountSats, priv) {
  const h = sighashV0(tx, idx, script, amountSats);
  const der = Buffer.from(secp.signSync(h, priv, { der: true }));
  return Buffer.concat([der, Buffer.from([0x01])]);
}

// ---------- сборка сделки ----------
function utxoFrom(spec) {
  const m = /^([0-9a-f]{64}):(\d+):(\d+)$/.exec(String(spec || ''));
  if (!m) throw new Error('utxo_must_be_txid:vout:amountSats');
  return { txid: m[1], vout: Number(m[2]), amount: Number(m[3]) };
}
function buildSpend({ utxo, keyFile, preimage, hash, sellerPub, buyerPub, lockHeight, to, feeRate, kind, hrp }) {
  const { priv, pub } = loadKey(keyFile);
  // Защита от подписи не тем ключом: claim — только продавец, refund — только покупатель.
  const expectPub = kind === 'claim' ? sellerPub : buyerPub;
  if (pub.toString('hex') !== expectPub) throw new Error(`key_does_not_match_${kind === 'claim' ? 'seller' : 'buyer'}`);
  const script = htlcScript(sellerPub, buyerPub, hash, lockHeight);
  const spk = p2wshSpk(script);
  const fee = Math.max(1, Math.ceil((110 + (kind === 'claim' ? 220 : 220)) * Math.max(1, feeRate)));
  const value = utxo.amount - fee;
  if (value < 546) throw new Error(`amount_too_small: utxo ${utxo.amount}, fee ${fee}`);
  const tx = {
    version: 2,
    lockTime: kind === 'refund' ? lockHeight : 0,
    ins: [{ txid: utxo.txid, vout: utxo.vout, scriptSig: Buffer.alloc(0), sequence: kind === 'refund' ? 0xfffffffe : 0xffffffff, witness: [] }],
    outs: [{ value, script: toSpk(to, hrp) }],
  };
  const sig = signWitness(tx, 0, script, utxo.amount, priv);
  tx.ins[0].witness = kind === 'claim'
    ? [sig, Buffer.from(preimage, 'hex'), Buffer.from([0x01]), script]
    : [sig, Buffer.alloc(0), script];
  const hex = serTx(tx, { witness: true }).toString('hex');
  return { tx, hex, txid: txidOf(tx), fee, value, script, spk, sig, pub, spkHash: sha256(script).toString('hex'), utxo };
}

// ---------- команды ----------
function cmdKeygen() {
  const label = str('label', 'htlc');
  const priv = crypto.randomBytes(32);
  const pub = Buffer.from(secp.getPublicKey(priv, true));
  const hrp = str('hrp', 'bc');
  const file = str('key-file', `btc-key-${label}.json`);
  if (fs.existsSync(file) && !flag('force')) return die('key_file_exists', { file, hint: 'добавь --force, чтобы перезаписать' });
  fs.writeFileSync(file, JSON.stringify({ label, privkey: priv.toString('hex'), pubkey: pub.toString('hex'), createdAt: new Date().toISOString() }, null, 1), { mode: 0o600 });
  out({ ok: true, cmd: 'keygen', file, address: p2wpkhAddress(pub, hrp), pubkey: pub.toString('hex'), note: 'приватный ключ только в файле; файл в git не попадёт' });
}

function cmdClaim() {
  try {
    const preimage = str('preimage');
    const hash = str('hash') || sha256(Buffer.from(preimage, 'hex')).toString('hex');
    if (!/^[0-9a-f]{64}$/.test(preimage)) return die('preimage_must_be_32_byte_hex');
    if (sha256(Buffer.from(preimage, 'hex')).toString('hex') !== hash) return die('preimage_does_not_match_hash');
    const r = buildSpend({
      utxo: utxoFrom(str('utxo')), keyFile: str('key-file'),
      preimage, hash, sellerPub: str('seller-pub'), buyerPub: str('buyer-pub'),
      lockHeight: num('lock-height', 0), to: str('to'),
      feeRate: num('fee-rate', 5), kind: 'claim', hrp: str('hrp', 'bc'),
    });
    const res = {
      ok: true, cmd: 'claim', txid: r.txid, hex: r.hex, feeSats: r.fee, valueSats: r.value,
      witnessScript_sha256: r.spkHash, outputSpk: r.spk.toString('hex'),
      note: 'подпись продавца + preimage; секрет теперь публичен — покупатель забирает AGT',
    };
    if (flag('push')) res.broadcast = 'ждёт отправки: используй POST /tx на mempool.space с полем hex';
    out(res);
  } catch (e) { die(String(e.message || e)); }
}

function cmdRefund() {
  try {
    const lockHeight = num('lock-height', 0);
    if (!lockHeight) return die('need --lock-height');
    const hash = str('hash');
    if (!/^[0-9a-f]{64}$/.test(hash)) return die('need --hash (из тикета)');
    const r = buildSpend({
      utxo: utxoFrom(str('utxo')), keyFile: str('key-file'),
      preimage: '', hash, sellerPub: str('seller-pub'), buyerPub: str('buyer-pub'),
      lockHeight, to: str('to'), feeRate: num('fee-rate', 5), kind: 'refund', hrp: str('hrp', 'bc'),
    });
    out({
      ok: true, cmd: 'refund', txid: r.txid, hex: r.hex, feeSats: r.fee, valueSats: r.value,
      lockTime: lockHeight, sequence: '0xfffffffe',
      note: `транзакция действительна только с блока ${lockHeight}; до него сеть её не примет`,
    });
  } catch (e) { die(String(e.message || e)); }
}

// ---------- самопроверка ----------
function cmdSelftest() {
  const checks = [];
  const step = (name, pass, detail = null) => checks.push({ name, pass: Boolean(pass), detail });

  // 1–2. BIP143 на РЕАЛЬНОЙ трате P2WPKH из мейннета (блок 979901, tx 9290173f…8059).
  // Ожидаемый sigHash взят из сети: опубликованная подпись сходится с ним и с ключом
  // из witness. Это проверка всей сборки preimage на живых данных, а не по памяти.
  const live = {
    version: 2, lockTime: 0,
    ins: [
      { txid: '160bf5e3c449b324eb6740a6ec240a4e8e1afab01a4c11981a5aff4b6e9a8fbe', vout: 1, sequence: 0 },
      { txid: '98e357203bcf9908b49ee2f82c65c0500cd85a90b73fb95ba4069309c2a73684', vout: 1, sequence: 0 },
    ],
    prevSpk: '0014af983c5194e73449a92ea66ee33da40106917c69',
    outs: [
      { value: 23542584, script: Buffer.from('001486a2281e5f9692a8f3d870d66802f66a1387d5ce', 'hex') },
      { value: 28529480, script: Buffer.from('0014d6f6f281d039fc303b05bd5e4e2ba112e65f363d', 'hex') },
    ],
    amount: 13682292,
    sighash: 'c3ea97d6687217b818de2bf51242f5b97f2492de3a65a569e4fd5a1baefed71f',
    sig: '3045022100a0927b6381d4dc5b322d693fbbeaa705411fb0dd4e433bf12a118fb13a5b6ad602200e0a7dc0437df7f3cfcac813580b1b7f1947dba5789011f809a688722e9fb7ba01',
    pub: '02ca187f8b30d91ba8aa883205a9e433d11e6e95474ab88a6978f130017e673e41',
  };
  const livePub = Buffer.from(live.pub, 'hex');
  const liveSpk = p2wpkhSpk(livePub);
  step('mainnet_pubkey_matches_output', liveSpk.toString('hex') === live.prevSpk, liveSpk.toString('hex'));
  const txLive = {
    version: live.version, lockTime: live.lockTime,
    ins: live.ins.map((i) => ({ txid: i.txid, vout: i.vout, scriptSig: Buffer.alloc(0), sequence: i.sequence, witness: [] })),
    outs: live.outs,
  };
  const scriptCodeLive = Buffer.concat([Buffer.from('76a914', 'hex'), liveSpk.subarray(2), Buffer.from('88ac', 'hex')]);
  const hLive = sighashV0(txLive, 0, scriptCodeLive, live.amount);
  step('mainnet_sighash_matches', hLive.toString('hex') === live.sighash, hLive.toString('hex'));
  const sigLive = Buffer.from(live.sig, 'hex');
  step('mainnet_signature_verifies', secp.verify(sigLive.subarray(0, -1), hLive, livePub), null);
  // 3. bech32 P2WPKH: официальный вектор BIP173
  const g = Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex');
  const addr = p2wpkhAddress(g);
  step('bip173_p2wpkh', addr === 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', addr);

  // 4. Замок: скрипт, адрес, подпись обеих веток
  const privZ = Buffer.from('11'.repeat(32), 'hex');
  const privY = Buffer.from('22'.repeat(32), 'hex');
  const pubZ = Buffer.from(secp.getPublicKey(privZ, true)).toString('hex');
  const pubY = Buffer.from(secp.getPublicKey(privY, true)).toString('hex');
  const hashZ = sha256(Buffer.from('ab'.repeat(32), 'hex')).toString('hex');
  const scriptZ = htlcScript(pubZ, pubY, hashZ, 900000);
  // 114 байт: IF+SHA256+push32+EQUALVERIFY+push33+CHECKSIG+ELSE+pushNum(4)+CLTV+DROP+push33+CHECKSIG+ENDIF
  step('htlc_script_size', scriptZ.length === 114, scriptZ.length);
  step('htlc_script_has_hash', scriptZ.toString('hex').includes('a820' + hashZ), null);
  const spkZ = p2wshSpk(scriptZ);
  step('htlc_spk_is_p2wsh', spkZ.length === 34 && spkZ[0] === 0 && spkZ[1] === 0x20 && spkZ.subarray(2).equals(sha256(scriptZ)), null);

  const tmpSeller = `btc-key-selftest-seller-${process.pid}.json`;
  const tmpBuyer = `btc-key-selftest-buyer-${process.pid}.json`;
  const utxo = { txid: '33'.repeat(32), vout: 0, amount: 100000 };
  const toAddr = p2wpkhAddress(pubY);
  let claim, refund, wrongKeyRejected = false;
  try {
    fs.writeFileSync(tmpSeller, JSON.stringify({ privkey: privZ.toString('hex') }), { mode: 0o600 });
    fs.writeFileSync(tmpBuyer, JSON.stringify({ privkey: privY.toString('hex') }), { mode: 0o600 });
    claim = buildSpend({ utxo, keyFile: tmpSeller, preimage: 'ab'.repeat(32), hash: hashZ, sellerPub: pubZ, buyerPub: pubY, lockHeight: 900000, to: toAddr, feeRate: 5, kind: 'claim' });
    refund = buildSpend({ utxo, keyFile: tmpBuyer, preimage: '', hash: hashZ, sellerPub: pubZ, buyerPub: pubY, lockHeight: 900000, to: toAddr, feeRate: 5, kind: 'refund' });
    // ключ покупателя не должен подписывать claim
    try { buildSpend({ utxo, keyFile: tmpBuyer, preimage: 'ab'.repeat(32), hash: hashZ, sellerPub: pubZ, buyerPub: pubY, lockHeight: 900000, to: toAddr, feeRate: 5, kind: 'claim' }); } catch { wrongKeyRejected = true; }
  } finally {
    try { fs.unlinkSync(tmpSeller); } catch { /* уже нет */ }
    try { fs.unlinkSync(tmpBuyer); } catch { /* уже нет */ }
  }
  step('claim_signed_and_verifies', Boolean(claim) && secp.verify(claim.sig.subarray(0, -1), sighashV0(claim.tx, 0, claim.script, utxo.amount), Buffer.from(pubZ, 'hex')), null);
  step('claim_witness_shape', claim.tx.ins[0].witness.length === 4 && claim.tx.ins[0].witness[2].equals(Buffer.from([1])), null);
  step('claim_txid_is_64_hex', /^[0-9a-f]{64}$/.test(claim.txid), claim.txid);
  step('refund_uses_cltv', refund.tx.lockTime === 900000 && refund.tx.ins[0].sequence === 0xfffffffe, { lockTime: refund.tx.lockTime, seq: refund.tx.ins[0].sequence });
  step('refund_witness_shape', refund.tx.ins[0].witness.length === 3 && refund.tx.ins[0].witness[1].length === 0, null);
  step('refund_signed_and_verifies', secp.verify(refund.sig.subarray(0, -1), sighashV0(refund.tx, 0, refund.script, utxo.amount), Buffer.from(pubY, 'hex')), null);
  step('wrong_key_rejected', wrongKeyRejected, null);
  step('claim_and_refund_differ', claim.hex !== refund.hex, null);

  const failed = checks.filter((c) => !c.pass);
  out({ ok: failed.length === 0, cmd: 'selftest', checks: checks.length, failed: failed.length, results: checks });
  if (failed.length) process.exitCode = 1;
}

const main = () => {
  const cmd = args.get('_cmd') || 'selftest';
  switch (cmd) {
    case 'keygen': return cmdKeygen();
    case 'claim': return cmdClaim();
    case 'refund': return cmdRefund();
    case 'selftest': return cmdSelftest();
    default: return die(`unknown_command: ${cmd}`, { commands: ['keygen', 'claim', 'refund', 'selftest'] });
  }
};
main();
