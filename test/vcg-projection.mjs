// P1 (ТЗ 2026-12-10): фаза аукциона — чистая функция времени; list() и state
// дают одну проекцию; GET не меняет данные. Без сети, только tmp-каталог.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VcgAuctions, auctionPhase, auctionResolveEligible, findEscrowFunding, commitHash } from '../vcg.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-vcg-projection-'));
const auc = new VcgAuctions(dir);
const created = auc.create({ title: 'phase', taskHash: 'h1', employer: 'AGTemployer', commitSec: 600, revealSec: 600 });
const id = created.auction.id;
const a = auc.get(id);
const t0 = Number(a.commitDeadlineTs);
const t1 = Number(a.revealDeadlineTs);

test('фаза: commit до дедлайна, reveal между, resolve после', () => {
  assert.equal(auctionPhase(a, t0 - 1), 'commit');
  assert.equal(auctionPhase(a, t0), 'reveal');
  assert.equal(auctionPhase(a, t1 - 1), 'reveal');
  assert.equal(auctionPhase(a, t1), 'resolve');
  assert.equal(auctionResolveEligible(a, t1 - 1), false);
  assert.equal(auctionResolveEligible(a, t1), true);
});

test('list() и public() дают одинаковую фазу и статус', () => {
  for (const now of [t0 - 1, t0 + 1, t1 + 1]) {
    const l = auc.list(now).find(x => x.id === id);
    const p = auc.public(a, false, now);
    assert.equal(l.phase, p.phase, 'phase при now=' + now);
    assert.equal(l.resolveEligible, p.resolveEligible);
    assert.equal(l.status, 'commit');       // вычисление фазы не меняет статус
    assert.equal(p.status, 'commit');
  }
});

test('чтение проекции не пишет файл', () => {
  const file = path.join(dir, 'vcg.json');
  const before = fs.readFileSync(file, 'utf8');
  auc.public(a, false, t1 + 10);
  auc.list(t1 + 10);
  assert.equal(auc.get(id).status, 'commit');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('resolve только явным вызовом; повтор его не переоткрывает', () => {
  const c2 = auc.create({ title: 'resolve', taskHash: 'h2', employer: 'AGTemployer2', commitSec: 600, revealSec: 600 });
  const a2 = auc.get(c2.auction.id);
  const now = Math.floor(Date.now() / 1000);
  a2.commitDeadlineTs = now - 120;
  a2.revealDeadlineTs = now - 60;
  const bidder = 'AGTbidder';
  a2.commits[bidder] = commitHash(5, 'nonce-1', bidder);
  a2.reveals[bidder] = { price: 5 };
  assert.equal(auctionPhase(a2, now), 'resolve');
  assert.equal(auc.get(a2.id).status, 'commit');             // до resolve статус прежний
  const r1 = auc.resolve(a2.id);
  assert.equal(r1.status, 'awarded');
  assert.equal(auctionPhase(auc.get(a2.id), now), 'awarded');
  const r2 = auc.resolve(a2.id);
  assert.ok(r2.error && r2.error.startsWith('already_'), 'повторный resolve не переоткрывает: ' + JSON.stringify(r2));
});

test('поиск оплаты эскроу читает хвост цепи и не меняет данные', () => {
  const chain = [
    { height: 1, txs: [] },
    { height: 2, txs: [{ txid: 'aa', to: 'ESCROW_x', amount: 3 }] },
    { height: 3, txs: [{ txid: 'bb', to: 'ESCROW_x', amount: 1 }] },
  ];
  assert.deepEqual(findEscrowFunding(chain, 'ESCROW_x', 2), { txid: 'aa', amount: 3, height: 2 });
  assert.equal(findEscrowFunding(chain, 'ESCROW_x', 5), null);
  assert.equal(findEscrowFunding(null, 'ESCROW_x', 1), null);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
