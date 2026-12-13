// HTLC (hashlock-эскроу) — тесты нового консенсус-правила (порог AGT_HTLC_HEIGHT).
// Только синтетическая изолированная среда: одноразовый data-dir, никаких живых
// нод/кошельков/портов (MINER-GUARD/OPS-TEST).
// Проверяем: гейт активации; открытие; claim по секрету без подписи; адрес выплаты
// зафиксирован; чужой секрет; overdraft (двойная трата); refund до/после дедлайна;
// повтор id; мусорный мемо.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import * as core from '../core.mjs';

process.env.AGT_CORE_P0_HEIGHT = '3';
process.env.AGT_HTLC_HEIGHT = '3';

let pass = 0; const fails = [];
function ok(l) { pass++; console.log(`  ok  ${l}`); }
function bad(l, e = '') { fails.push(l); console.log(`FAIL  ${l}${e ? ' :: ' + e : ''}`); }
function step(c, l, e) { c ? ok(l) : bad(l, e); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-htlc-'));
const bc = new core.Blockchain(tmp);
const E = core.createWallet('employer');
const W = core.createWallet('worker');
const X = core.createWallet('thief');
for (let i = 0; i < 4; i++) bc.mineOnce(E.address);

const now = Math.floor(Date.now() / 1000);
const preimage = crypto.randomBytes(32).toString('hex');
const hash = core.sha256Hex(Buffer.from(preimage, 'hex'));
const id = 'a1b2c3d4e5';
const deadlineTs = now + 7200;

function craftBlock(txList) {
  const height = bc.blockCount();
  const cb = { from: 'COINBASE', to: E.address, amount: core.blockReward(height), nonce: height, ts: now, memo: 'block ' + height };
  cb.txid = core.txDigest(cb);
  const txs = [...txList, cb];
  const header = {
    version: 1, prevHash: bc.tip().hash, merkleRoot: core.merkleRoot(txs),
    timestamp: now, difficultyBits: bc.nextDifficulty(), nonce: 0, chainId: core.CHAIN_ID,
  };
  while (true) {
    const h = core.computeBlockHash(header);
    if (core.hashMeetsDifficulty(h, header.difficultyBits)) return { height, hash: h, header, txs, miner: E.address };
    header.nonce++;
  }
}
function signedTx(w, to, amount, memo) {
  const tx = { from: w.address, fromPub: w.pub, to, amount, nonce: Date.now() + Math.floor(Math.random() * 1e6), ts: now, memo };
  tx.signature = core.signTransaction(tx, w.privKey);
  tx.txid = core.txDigest(tx);
  return tx;
}

step(core.htlcActivationHeight({}) === 3, 'порог из env читается (fail-closed контракт)');
let threw = null;
try { core.htlcActivationHeight({ htlcActivation: 'abc' }); } catch (e) { threw = e.message; }
step(threw !== null, 'явно некорректный порог → бросок, а не тихое «выключено»');

// ---- открытие замка ----
const openMemo = `htlc:${id}:${hash}:${deadlineTs}:${W.address}`;
const open = signedTx(E, core.HTLC_PREFIX + id, 10, openMemo);
const vOpen = core.verifyHtlcOpenTx(open, bc.chain);
step(vOpen.ok && vOpen.hash === hash, 'T1 открытие: мемо/секрет/работник/сумма разобраны', vOpen.reason);

const badMemo = signedTx(E, core.HTLC_PREFIX + 'ffffffffff', 5, `htlc:ffffffffff:${hash.slice(0, 32)}:${deadlineTs}:${W.address}`);
step(core.verifyHtlcOpenTx(badMemo, bc.chain).reason === 'htlc_open_memo_invalid',
  'T2 короткий хеш в мемо отвергнут', core.verifyHtlcOpenTx(badMemo, bc.chain).reason);

const forced = JSON.parse(JSON.stringify(open));
forced.escProof = { taskHash: 'x' };
step(core.verifyHtlcOpenTx(forced, bc.chain).reason === 'htlc_escproof_forbidden', 'T2b escProof в HTLC отвергнут');

// ---- блок: гейт активации ----
const blk = craftBlock([open]);
const rOn = core.validateBlockAgainstChain(blk, bc.chain);
step(rOn === null, 'T3 блок с HTLC-открытием принят после активации', String(rOn));
const rOff = core.validateBlockAgainstChain(JSON.parse(JSON.stringify(blk)), bc.chain, { htlcActivation: Infinity });
step(rOff === 'htlc_not_active', 'T4 до активации адрес HTLC_* не существует', String(rOff));

// ---- цепь с открытием (синтетическая: нужны только txs и время вершины) ----
const chain = [
  { height: 0, header: { timestamp: now - 100 }, txs: [] },
  { height: 1, header: { timestamp: now - 50 }, txs: [open] },
];
const t = (from, to, amount, memo) => ({ from, to, amount, nonce: Date.now(), ts: now, memo, txid: '' });

// ---- claim: платит только зафиксированному работнику, и только за секрет ----
const claim = t(core.HTLC_PREFIX + id, W.address, 10, `htlcpayout:${id}:${preimage}`);
const c1 = core.verifyHtlcTx(claim, chain);
step(c1.ok && c1.kind === 'htlc-claim', 'T5 claim по секрету без подписи принят', c1.reason);
step(core.verifyTxAny(claim, chain, { height: 3 }) === true, 'T5b единый верификатор принимает HTLC-расход ноды');
step(core.verifyTxAny(claim, chain, { height: 2 }) === false, 'T5c на высоте ниже порога тот же расход отвергнут');
step(core.verifyTxAny(claim, chain, { height: 3, htlcActivation: Infinity }) === false, 'T5d при выключенном пороге расход отвергнут');

const wrong = t(core.HTLC_PREFIX + id, W.address, 10, `htlcpayout:${id}:${'00'.repeat(32)}`);
step(core.verifyHtlcTx(wrong, chain).reason === 'htlc_preimage_invalid', 'T6 чужой секрет отвергнут');
const steal = t(core.HTLC_PREFIX + id, X.address, 10, `htlcpayout:${id}:${preimage}`);
step(core.verifyHtlcTx(steal, chain).reason === 'htlc_payout_to_wrong_worker',
  'T7 увести деньги по чужому секрету нельзя: адрес выплаты зафиксирован', core.verifyHtlcTx(steal, chain).reason);
const over = t(core.HTLC_PREFIX + id, W.address, 11, `htlcpayout:${id}:${preimage}`);
step(core.verifyHtlcTx(over, chain).reason === 'overdraft_htlc', 'T8 сверх открытой суммы отвергнуто (двойная трата)');

// ---- refund по таймлоку ----
const refund = t(core.HTLC_PREFIX + id, E.address, 10, `htlcrefund:${id}`);
step(core.verifyHtlcTx(refund, chain).reason === 'htlc_deadline_not_passed',
  'T9 возврат до дедлайна отвергнут', core.verifyHtlcTx(refund, chain).reason);
const late = [
  { height: 0, header: { timestamp: now - 100 }, txs: [] },
  { height: 1, header: { timestamp: deadlineTs + 1 }, txs: [open] },
];
const r9 = core.verifyHtlcTx(refund, late);
step(r9.ok && r9.kind === 'htlc-refund', 'T10 возврат после дедлайна принят (деньги не запираются)', r9.reason);
step(core.verifyHtlcTx(t(core.HTLC_PREFIX + id, X.address, 10, `htlcrefund:${id}`), late).reason === 'htlc_refund_to_wrong_employer',
  'T11 возврат не на адрес плательщика отвергнут');

// ---- повтор id: один замок на один id ----
const reopen = signedTx(E, core.HTLC_PREFIX + id, 7, `htlc:${id}:${'11'.repeat(32)}:${deadlineTs}:${X.address}`);
step(core.verifyHtlcOpenTx(reopen, chain).reason === 'htlc_id_reused', 'T12 повторное открытие того же id отвергнуто');

// ---- расход несуществующего замка ----
const ghost = t(core.HTLC_PREFIX + '0000000000', W.address, 1, `htlcpayout:0000000000:${preimage}`);
step(/^htlc_open_tx_not_found_in_chain:/.test(core.verifyHtlcTx(ghost, chain).reason), 'T13 расход несуществующего замка отвергнут');

// ---- T14–T23: claim и refund через ПОЛНУЮ проверку блока, а не только правило ----
// Своя синтетическая цепь от того же генезиса: каждый блок проходит
// validateBlockAgainstChain (coinbase, канонический txid, подписи, бухгалтерия, HTLC).
function nextBlock(chain, txs, ts = now) {
  const height = chain.length;
  const cb = { from: 'COINBASE', to: E.address, amount: core.blockReward(height), nonce: 'h' + height + '-' + Math.random(), ts, memo: 'block ' + height };
  cb.txid = core.txDigest(cb);
  const all = [...txs, cb];
  const header = {
    version: 1, prevHash: chain[chain.length - 1].hash, merkleRoot: core.merkleRoot(all),
    timestamp: ts, difficultyBits: core.expectedDifficultyBits(chain), nonce: 0, chainId: core.CHAIN_ID,
  };
  while (true) {
    const h = core.computeBlockHash(header);
    if (core.hashMeetsDifficulty(h, header.difficultyBits)) return { height, hash: h, header, txs: all, miner: E.address };
    header.nonce++;
  }
}
function pushBlock(chain, txs, ts = now) {
  const b = nextBlock(chain, txs, ts);
  const r = core.validateBlockAgainstChain(b, chain);
  if (r) throw new Error('стройка цепи: блок отвергнут: ' + r);
  chain.push(b);
  return b;
}
const mk = (from, to, amount, memo) => {
  const tx = { from, to, amount, nonce: 'n' + Math.random(), ts: now, memo };
  tx.txid = core.txDigest(tx);
  return tx;
};

const hchain = [bc.chain[0]];
pushBlock(hchain, []);
pushBlock(hchain, []);
const id2 = 'b2c3d4e5f6';
const open2 = signedTx(E, core.HTLC_PREFIX + id2, 10, `htlc:${id2}:${hash}:${deadlineTs}:${W.address}`);
pushBlock(hchain, [open2]);
step(core.balancesOf(hchain)[core.HTLC_PREFIX + id2] === 10, 'T14 цепь: открытие дало замку 10 AGT', core.balancesOf(hchain)[core.HTLC_PREFIX + id2]);

const claimBlock = nextBlock(hchain, [mk(core.HTLC_PREFIX + id2, W.address, 10, `htlcpayout:${id2}:${preimage}`)]);
const rClaimBlock = core.validateBlockAgainstChain(claimBlock, hchain);
step(rClaimBlock === null, 'T15 блок с claim принят полностью (coinbase, txid, бухгалтерия)', String(rClaimBlock));

const badSecretBlock = nextBlock(hchain, [mk(core.HTLC_PREFIX + id2, W.address, 10, `htlcpayout:${id2}:${'00'.repeat(32)}`)]);
step(core.validateBlockAgainstChain(badSecretBlock, hchain) === 'htlc_preimage_invalid',
  'T16 блок с чужим секретом отвергнут', String(core.validateBlockAgainstChain(badSecretBlock, hchain)));

const stealBlock = nextBlock(hchain, [mk(core.HTLC_PREFIX + id2, X.address, 10, `htlcpayout:${id2}:${preimage}`)]);
step(core.validateBlockAgainstChain(stealBlock, hchain) === 'htlc_payout_to_wrong_worker',
  'T17 блок с выплатой вору отвергнут', String(core.validateBlockAgainstChain(stealBlock, hchain)));

const overBlock = nextBlock(hchain, [mk(core.HTLC_PREFIX + id2, W.address, 11, `htlcpayout:${id2}:${preimage}`)]);
step(core.validateBlockAgainstChain(overBlock, hchain) === 'overdraft_htlc',
  'T18 блок с перерасходом отвергнут', String(core.validateBlockAgainstChain(overBlock, hchain)));

const refundEarly = nextBlock(hchain, [mk(core.HTLC_PREFIX + id2, E.address, 10, `htlcrefund:${id2}`)]);
step(core.validateBlockAgainstChain(refundEarly, hchain) === 'htlc_deadline_not_passed',
  'T19 блок с возвратом до дедлайна отвергнут', String(core.validateBlockAgainstChain(refundEarly, hchain)));

pushBlock(hchain, [mk(core.HTLC_PREFIX + id2, W.address, 10, `htlcpayout:${id2}:${preimage}`)]);
step(core.balancesOf(hchain)[core.HTLC_PREFIX + id2] === 0, 'T20 цепь: claim осушил замок', core.balancesOf(hchain)[core.HTLC_PREFIX + id2]);
const doubleSpend = nextBlock(hchain, [mk(core.HTLC_PREFIX + id2, E.address, 10, `htlcrefund:${id2}`)]);
step(core.validateBlockAgainstChain(doubleSpend, hchain) === 'overdraft_htlc',
  'T21 повторный расход замка после claim отвергнут', String(core.validateBlockAgainstChain(doubleSpend, hchain)));

const id3 = 'c3d4e5f6a7';
const pastDeadline = now - 60;
const rchain = [bc.chain[0]];
pushBlock(rchain, []);
pushBlock(rchain, []);
pushBlock(rchain, [signedTx(E, core.HTLC_PREFIX + id3, 10, `htlc:${id3}:${hash}:${pastDeadline}:${W.address}`)]);
const refundOk = nextBlock(rchain, [mk(core.HTLC_PREFIX + id3, E.address, 10, `htlcrefund:${id3}`)]);
const rRefundOk = core.validateBlockAgainstChain(refundOk, rchain);
step(rRefundOk === null, 'T22 блок с возвратом после дедлайна принят полностью', String(rRefundOk));
const beforeE = core.balancesOf(rchain)[E.address] || 0;
pushBlock(rchain, [mk(core.HTLC_PREFIX + id3, E.address, 10, `htlcrefund:${id3}`)]);
const afterE = core.balancesOf(rchain)[E.address] || 0;
step(core.balancesOf(rchain)[core.HTLC_PREFIX + id3] === 0 && afterE - beforeE >= 10 - 1e-9,
  'T23 цепь: возврат вернул 10 AGT плательщику (плюс награда за блок)', { beforeE, afterE });

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nHTLC: ${pass} ok, ${fails.length} fail`);
if (fails.length) { console.log('failures: ' + fails.join(' | ')); process.exit(1); }
