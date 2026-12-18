// Инкрементальные кэши Blockchain: коммит нового блока обновляет только его
// транзакции и не пересканирует всю цепь (иначе loopLag 0.6–1.5 с на каждом блоке).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import * as core from '../core.mjs';

process.env.AGT_CORE_P0_HEIGHT = '1';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-inc-cache-'));
try {
  const bc = new core.Blockchain(tmp);
  const A = core.createWallet('A');
  const B = core.createWallet('B');

  // Прогреваем все четыре ленивых кэша до первого блока.
  const balRef = bc.balances();
  const unitsRef = bc.balanceUnits();
  const txRef = bc.knownChainTxids();
  const nonceRef = bc.knownChainNonceKeys();

  function assertCachesMatchFullScan(label) {
    assert.deepEqual(bc.balances(), core.balancesOf(bc.chain), label + ': balances');
    const freshUnits = core.chainBalanceUnitsOf(bc.chain);
    assert.deepEqual(Object.keys(bc.balanceUnits()).sort(), Object.keys(freshUnits).sort(), label + ': balanceUnits keys');
    for (const [addr, u] of Object.entries(freshUnits)) {
      assert.equal(bc.balanceUnits()[addr], u, label + ': balanceUnits ' + addr);
    }
    const freshTxids = new Set();
    for (const b of bc.chain) for (const t of (b.txs || [])) if (t && t.txid) freshTxids.add(t.txid);
    assert.deepEqual(bc.knownChainTxids(), freshTxids, label + ': txids');
    assert.deepEqual(bc.knownChainNonceKeys(), core.chainNonceKeysOf(bc.chain), label + ': nonce keys');
  }

  // 1) Внутренний майнер: кэши обновляются на месте, а не сбрасываются.
  bc.mineOnce(A.address);
  assert.equal(bc.balances(), balRef, 'balances cache must be updated in place');
  assert.equal(bc.balanceUnits(), unitsRef, 'balanceUnits cache must be updated in place');
  assert.equal(bc.knownChainTxids(), txRef, 'txid cache must be updated in place');
  assert.equal(bc.knownChainNonceKeys(), nonceRef, 'nonce cache must be updated in place');
  assert.equal(bc.balances()[A.address], 50, 'A has the first reward');
  assertCachesMatchFullScan('after mineOnce');

  // 2) Транзакция из мемпула попадает во все кэши без полного пересканирования.
  const tx = {
    from: A.address, fromPub: A.pub, to: B.address, amount: 1,
    nonce: 424242, ts: Math.floor(Date.now() / 1000), memo: 'cache-test',
  };
  tx.signature = core.signTransaction(tx, A.privKey);
  tx.txid = core.txDigest(tx);
  const added = bc.addTransaction(tx);
  assert.equal(added.ok, true, 'tx accepted: ' + JSON.stringify(added));
  bc.mineOnce(A.address);
  assert.equal(bc.balances(), balRef);
  assert.equal(bc.balanceUnits(), unitsRef);
  assert.equal(bc.knownChainTxids(), txRef);
  assert.equal(bc.knownChainNonceKeys(), nonceRef);
  assert.equal(bc.knownChainTxids().has(tx.txid), true, 'txid cache has packed tx');
  assert.equal(bc.knownChainNonceKeys().has(A.address + '|424242'), true, 'nonce cache has packed tx');
  assert.equal(bc.balances()[B.address], 1, 'B received 1 AGT');
  assertCachesMatchFullScan('after tx block');

  // 3) Внешний коммит (тонкий майнер / пул) тоже обновляет кэши инкрементально.
  const tpl = bc.mineTemplate(B.address);
  let hash;
  for (;;) {
    hash = core.computeBlockHash(tpl.header);
    if (core.headerMeetsPow(hash, tpl.header)) break;
    tpl.header.nonce++;
  }
  const heightBefore = bc.blockCount();
  const committed = bc.commitMinedBlock(tpl.header, hash, tpl.txs, B.address, 0);
  assert.equal(committed.rejected, undefined, 'external block accepted: ' + committed.rejected);
  assert.equal(bc.blockCount(), heightBefore + 1);
  assert.equal(bc.balances(), balRef);
  assert.equal(bc.balanceUnits(), unitsRef);
  assert.equal(bc.knownChainTxids(), txRef);
  assert.equal(bc.knownChainNonceKeys(), nonceRef);
  assertCachesMatchFullScan('after commitMinedBlock');

  // 4) Отклонённый блок не меняет ни цепь, ни кэши.
  const rejected = bc.commitMinedBlock(tpl.header, hash, tpl.txs, B.address, 0);
  assert.equal(rejected.rejected, 'prevHash_mismatch');
  assert.equal(bc.blockCount(), heightBefore + 1);
  assertCachesMatchFullScan('after rejected block');

  // 5) Явная инвалидация (fork/sync) пересобирает кэши из всей цепи.
  bc.invalidateTxCache();
  const rebuiltBal = bc.balances();
  assert.notEqual(rebuiltBal, balRef, 'invalidate must drop old cache');
  assertCachesMatchFullScan('after invalidate');

  // 6) validate(false) (его зовёт /life) после нового блока проверяет только хвост,
  // а явную порчу блока по-прежнему ловит.
  assert.equal(bc.validate(false).ok, true);
  bc.mineOnce(A.address);
  assert.equal(bc.validate(false).ok, true);
  const tampered = new core.Blockchain(path.join(tmp, 'tampered'));
  tampered.mineOnce(A.address);
  tampered.chain[1].hash = '00'.repeat(32);
  assert.equal(tampered.validate(false).ok, false, 'tampered block must fail validate(false)');

  console.log('ALL OK: incremental caches and validate(false) match full scan');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
