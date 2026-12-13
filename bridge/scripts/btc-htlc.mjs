#!/usr/bin/env node
/* ============================================================
   btc-htlc — подпись и сборка биткоин-стороны замка HTLC.

   Байты, BIP143, bech32, скрипты и комиссия живут в одном модуле
   bridge/btc.mjs. Здесь только команды.

   Замок P2WSH AGT↔BTC:

     OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <pub продавца> OP_CHECKSIG
     OP_ELSE <lock> OP_CLTV OP_DROP <pub покупателя> OP_CHECKSIG OP_ENDIF

   КОМАНДЫ
     keygen        ключ + P2WPKH-адрес (ключ в файл, не в чат)
     claim         забрать по секрету (ветка продавца)
     refund        вернуть после CLTV (ветка покупателя)
     verify-tx     проверить claim на ГОТОВОЙ сделке: witness, подпись, комиссия
     selftest      BIP143-вектор, живая трата P2WSH из мейннета, сквозная сборка

   КЛЮЧИ: приватный ключ читается из файла (--key-file) и не печатается.
   ПОДПИСЬ: ECDSA secp256k1, детерминированная (RFC6979), low-S, DER.
   КОМИССИЯ: ceil(vsize × ставка), где vsize считается по фактическому witness.
   СЕТЬ: только сборка. Отправка — вручную, POST /tx на mempool.space.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import {
  sha256, parseTx, txidOf, weightOf, vsizeOf, sighashV0, feeOf,
  bech32Decode, hash160, p2wpkhAddress, p2wpkhSpk, htlcScript, p2wshSpk, buildSpend,
  utxoFrom, pubkeyOf, newPrivateKey, verifySig, verifyClaimInput,
} from '../btc.mjs';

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

// Живая трата P2WSH по ветке claim: блок 979914, tx 7f601511…8e63e7.
// Вход 108 809 sats, выход 108 669, комиссия 140 sats, weight 556, vsize 139.
export const LIVE_CLAIM = {
  txid: '7f601511414a9048adb9fe0e74088f8d58e795657f13f8959d89cbf6768e63e7',
  height: 979914,
  prevoutValue: 108809,
  esploraWeight: 556,
  feeSats: 140,
  hex: '02000000000101039096347eb4a8cb25ef725a328949a6ff58c820ada91a673baefc33416bc9d70000000000fdffffff017da8010000000000160014e703354fd4ab5ffab12867907a8d0755b0b8ea9704473044022048ccc43d53b65f47e6c3d4bd7ff17dcd43d541c4f3bd3963c984571763f487ad022068aedc21c130e2440e472a82ad891aba23e5299f3bd206a61d7123386d4fd2df01202b67b7ad7958f53f92ecb7aa3a3c15417ab99b9cafa2715c4947c31d8a6b8cec0101756382012088a82004db7fe4f6e97767eff125c38b0f8cf4944a5574888734d71abd6979d6d4908d8821034ca347b0eacdfadc9be09fbf4b0064ffcd4f4b48e4cead840db533320c50a3ce6703daf30eb17521028057a7ab99e1ff5dc9185942f14b8f4a018e65d305fb5970e86dcf8f56062dd968ac00000000',
};

// ---------- ключи ----------
function cmdKeygen() {
  const label = str('label', 'htlc');
  const priv = newPrivateKey();
  const pub = pubkeyOf(priv);
  const hrp = str('hrp', 'bc');
  const file = str('key-file', `btc-key-${label}.json`);
  if (fs.existsSync(file) && !flag('force')) return die('key_file_exists', { file, hint: 'добавь --force, чтобы перезаписать' });
  fs.writeFileSync(file, JSON.stringify({ label, privkey: priv.toString('hex'), pubkey: pub.toString('hex'), createdAt: new Date().toISOString() }, null, 1), { mode: 0o600 });
  out({ ok: true, cmd: 'keygen', file, address: p2wpkhAddress(pub, hrp), pubkey: pub.toString('hex'), note: 'приватный ключ только в файле; файл в git не попадёт' });
}

// ---------- траты ----------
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
    out({
      ok: true, cmd: 'claim', txid: r.txid, hex: r.hex,
      feeSats: r.fee, valueSats: r.value, vsize: r.vsize, feeRate: +r.feeRate.toFixed(2),
      feeBasis: 'фактический witness: ceil(vsize × ставка)',
      witnessScript_sha256: r.spkHash, outputSpk: r.spk.toString('hex'),
      note: 'подпись продавца + preimage; секрет теперь публичен — покупатель забирает AGT',
    });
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
      ok: true, cmd: 'refund', txid: r.txid, hex: r.hex,
      feeSats: r.fee, valueSats: r.value, vsize: r.vsize, feeRate: +r.feeRate.toFixed(2),
      lockTime: lockHeight, sequence: '0xfffffffe',
      note: `транзакция действительна только с блока ${lockHeight}; до него сеть её не примет`,
    });
  } catch (e) { die(String(e.message || e)); }
}

// ---------- проверка готовой сделки ----------
async function cmdVerifyTx() {
  const api = str('btc-api', 'https://mempool.space/api');
  const want = str('txid');
  let hex = str('hex');
  let prevValues = [];
  let reported = null;
  try {
    if (!hex) {
      if (!/^[0-9a-f]{64}$/.test(want)) return die('need --txid (64 hex) или --hex <raw>');
      const [jr, hr] = await Promise.all([fetch(`${api}/tx/${want}`), fetch(`${api}/tx/${want}/hex`)]);
      if (!jr.ok || !hr.ok) return die('btc_tx_not_found', { status: jr.status, txid: want });
      const j = await jr.json();
      hex = (await hr.text()).trim();
      prevValues = (j.vin || []).map((v) => Number(v.prevout?.value ?? NaN));
      reported = { weight: j.weight ?? null, fee: j.fee ?? null, blockHeight: j.status?.block_height ?? null };
    } else {
      const one = num('prev-amount', 0);
      prevValues = one ? [one] : [];
    }
    const tx = parseTx(hex);
    const txid = txidOf(tx);
    const claims = [];
    for (let i = 0; i < tx.ins.length; i++) {
      if ((tx.ins[i].witness || []).length !== 4) continue;
      const amount = Number(prevValues[i]);
      claims.push({
        input: i, prevoutValue: Number.isFinite(amount) ? amount : null,
        ...verifyClaimInput(tx, i, Number.isFinite(amount) ? amount : 0),
      });
    }
    const feeKnown = prevValues.length === tx.ins.length && prevValues.every((v) => Number.isFinite(v));
    const fee = feeKnown ? feeOf(tx, prevValues) : null;
    const weight = weightOf(tx);
    const vsize = vsizeOf(tx);
    out({
      ok: claims.length > 0 && claims.every((c) => c.ok) && (!reported?.weight || reported.weight === weight),
      cmd: 'verify-tx', txid, txidMatchesRequest: want ? txid === want : null,
      inputs: tx.ins.length, outputs: tx.outs.length,
      weight, vsize, witnessBytes: tx.ins.reduce((a, i) => a + (i.witness || []).reduce((b, x) => b + x.length, 0), 0),
      esplora: reported, fee: fee && {
        inSats: fee.inSats, outSats: fee.outSats, feeSats: fee.feeSats,
        vsize: fee.vsize, feeRate: +fee.feeRate.toFixed(2),
        basis: 'фактический witness: вход − выход, ставка на vsize',
      },
      claims,
      verdict: claims.length === 0 ? 'no_claim_input' : claims.every((c) => c.ok) ? 'claim_verified' : 'claim_rejected',
    });
  } catch (e) { die(String(e.message || e)); }
}

// ---------- самопроверка ----------
function cmdSelftest() {
  const checks = [];
  const step = (name, pass, detail = null) => checks.push({ name, pass: Boolean(pass), detail });

  // 1–3. BIP143 на РЕАЛЬНОЙ трате P2WPKH из мейннета (блок 979901, tx 9290173f…8059).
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
  const scriptCodeLive = Buffer.concat([Buffer.from('76a914', 'hex'), Buffer.from(live.prevSpk.slice(4), 'hex'), Buffer.from('88ac', 'hex')]);
  const hLive = sighashV0(txLive, 0, scriptCodeLive, live.amount);
  step('mainnet_sighash_matches', hLive.toString('hex') === live.sighash, hLive.toString('hex'));
  step('mainnet_signature_verifies', verifySig(Buffer.from(live.sig, 'hex'), hLive, livePub), null);

  // 4. bech32 P2WPKH: официальный вектор BIP173 и обратный разбор.
  const g = Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex');
  const addr = p2wpkhAddress(g);
  step('bip173_p2wpkh', addr === 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', addr);
  step('bech32_decode_roundtrip', Boolean(bech32Decode(addr)?.program.equals(hash160(g))), bech32Decode(addr)?.program.toString('hex'));

  // 5. Живая трата P2WSH по ветке claim: witness 71+32+1+117, скрипт с OP_SHA256.
  const liveTx = parseTx(LIVE_CLAIM.hex);
  step('live_claim_txid_matches', txidOf(liveTx) === LIVE_CLAIM.txid, txidOf(liveTx));
  step('live_claim_weight_matches_esplora', weightOf(liveTx) === LIVE_CLAIM.esploraWeight, { ours: weightOf(liveTx), esplora: LIVE_CLAIM.esploraWeight, vsize: vsizeOf(liveTx) });
  const liveClaim = verifyClaimInput(liveTx, 0, LIVE_CLAIM.prevoutValue);
  step('live_claim_signature_and_preimage', liveClaim.ok, { hash: liveClaim.hash, signer: liveClaim.signer, reasons: liveClaim.reason });
  const liveFee = feeOf(liveTx, [LIVE_CLAIM.prevoutValue]);
  step('live_claim_fee_from_witness', liveFee.feeSats === LIVE_CLAIM.feeSats, liveFee);
  step('live_claim_fee_rate_real', Math.abs(liveFee.feeRate - LIVE_CLAIM.feeSats / vsizeOf(liveTx)) < 1e-9, +liveFee.feeRate.toFixed(2));

  // 6. Замок: скрипт, адрес, подпись обеих веток.
  const privZ = Buffer.from('11'.repeat(32), 'hex');
  const privY = Buffer.from('22'.repeat(32), 'hex');
  const pubZ = pubkeyOf(privZ).toString('hex');
  const pubY = pubkeyOf(privY).toString('hex');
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
  const toAddr = p2wpkhAddress(pubkeyOf(privY));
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
  step('claim_signed_and_verifies', Boolean(claim) && verifySig(claim.sig, sighashV0(claim.tx, 0, claim.script, utxo.amount), Buffer.from(pubZ, 'hex')), null);
  step('claim_witness_shape', claim.tx.ins[0].witness.length === 4 && claim.tx.ins[0].witness[2].equals(Buffer.from([1])), null);
  step('claim_txid_is_64_hex', /^[0-9a-f]{64}$/.test(claim.txid), claim.txid);
  // Главное: комиссия считается по фактическому witness, а не по оценке 110+220 vB.
  step('claim_fee_matches_vsize', claim.fee === Math.ceil(claim.vsize * 5), { fee: claim.fee, vsize: claim.vsize, rate: +(claim.fee / claim.vsize).toFixed(2) });
  step('claim_vsize_matches_live_spend', Math.abs(claim.vsize - vsizeOf(liveTx)) <= 3, { ours: claim.vsize, live: vsizeOf(liveTx) });
  step('refund_uses_cltv', refund.tx.lockTime === 900000 && refund.tx.ins[0].sequence === 0xfffffffe, { lockTime: refund.tx.lockTime, seq: refund.tx.ins[0].sequence });
  step('refund_witness_shape', refund.tx.ins[0].witness.length === 3 && refund.tx.ins[0].witness[1].length === 0, null);
  step('refund_signed_and_verifies', verifySig(refund.sig, sighashV0(refund.tx, 0, refund.script, utxo.amount), Buffer.from(pubY, 'hex')), null);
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
    case 'verify-tx': return cmdVerifyTx();
    case 'selftest': return cmdSelftest();
    default: return die(`unknown_command: ${cmd}`, { commands: ['keygen', 'claim', 'refund', 'verify-tx', 'selftest'] });
  }
};
Promise.resolve().then(main).catch((e) => die('crash', { detail: String(e && e.message || e) }));
