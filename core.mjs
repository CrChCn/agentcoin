#!/usr/bin/env node
/* ============================================================
   AGENTCOIN (AGT) — децентрализованная криптовалюта для агентов
   Ядро: блокчейн + PoW + кошельки + транзакции. Zero-dependency.

   Уважение к генезису: берём АРХИТЕКТУРУ генеза с внешнего диска
   (genesis.json BlackLegion: version/timestamp/prev_hash/merkle/
   difficulty/nonce + blockchain_core.py: PoW-шкала + genesis_test.cpp:
   double-SHA256 формулы) и строим нашу цепь с ними как основой.

   Математические механизмы (все формулы внутри):
   1) Хеш-цепь: blockHash = SHA256d(serializedBlockHeader)
      SHA256d(x) = SHA256(SHA256(x)) — как в Bitcoin (genesis_test.cpp).
   2) PoW: блок валиден если SHA256d(header) < target.
      target = 2^256 / difficultyTargetBits → компакт-представление nBits.
      Проще: ведущие нули. difficulty = требуемое число ведущих нулевых
      бит в SHA256d-хеше.
   3) Ретарджет каждые RETARGET_INTERVAL блоков:
        actualTime = time(block[n-1]) - time(block[n-1-RETARGET])
        targetInterval = RETARGET_INTERVAL * BLOCK_INTERVAL_SEC
        newDifficulty = clamp(difficulty * actualTime/targetInterval, min, max)
      — та же логика, что у Bitcoin (клэмп ×4 /1).
   4) Награда за блок: reward = BASE_REWARD / 2^(halvingCount),
      halvingCount = floor(height / HALVING_INTERVAL). Максимум эмиссии
     coins = BASE_REWARD * HALVING_INTERVAL * 2 (геометрическая сумма).
   5) Кошелёк: privKey = случайность; address = 'AGT' + base58ish(
      RIPEMD-Sha попроще: SHA256(pub)).slice(0,32) + checksum(SHA256d).
      Подпись транзакции: HMAC-SHA256(privKey, txDigest) — для агентов
      этого достаточно (не против ASIC-майнеров, а против双人 спуфинга).
   6) Баланс: считаем из реестра (UTXO-lite: балансовая модель с подписями).
   7) Инскрипция данных: op-return поле в TX (агенты пишут свои данные).
   ============================================================ */
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { loadVclock, saveVclock, inc as vclockInc, merge as vclockMerge, sanitizeClock as sanitizeVclock } from './vclock.mjs';

// ============ Security Controller: регистр атак + пожизненные баны ============
// Правила безопасности (жёсткие):
//   - Спуфинг подписи  → BAN навсегда (прошл. реестр + блок входящих TX от адреса)
//   - Двойная трата    → BAN навсегда
//   - Дубликат TX      → бан по правилу повторов (> 3) → BAN
//   - Мусор/флуд       → счётчик нарушений; 5+ → BAN
//   - Плохой блок      → отказ и host-бан пира навсегда
// Ban-лист: banList.json — публичный (каждая нода может сверить), hash реестра
// подписывается нодой: tampering с бан-листом заметен.
export const SECURITY_RULES = {
  spoof_signature: 'ban',           // пожизненно: подделка подписи = целенаправленный виспер
  double_spend: 'ban',              // пожизненно
  invalid_block: 'ban',             // пожизненно
  duplicate_tx_spam: 'ban_after_5', // strike-модель: был 'ban' — честный агент при разладе mempool ловил перманент-бан (инцидент 2026-10-14)
  flood: 'ban_after_5',
};

// TTL банов по классам нарушений: лёгкие прощаются, тяжёлые не прощаются.
// null = пожизненно. duplicate_tx_spam: 24ч — редко бывает поведением атакера,
// обычно это гонка при синхронизации нод.
export const BAN_TTL = {
  spoof_signature: null,
  double_spend: null,
  invalid_block: null,
  duplicate_tx_spam: 24 * 3600 * 1000,
  flood: 24 * 3600 * 1000,
};

// A ledger entry is an observation, not proof of an attack or an external agent.
// This read-only view deliberately does not rewrite historical records or bans.
export function classifySecurityEvent(event) {
  const address = typeof event?.address === 'string' ? event.address : '';
  const subjectType = address.startsWith('ESCROW_') ? 'escrow'
    : /^AGT[0-9a-f]{40}$/i.test(address) ? 'agent_address' : 'unknown';
  const evidence = typeof event?.evidence === 'string' ? event.evidence : '';
  const requestError = (event?.kind === 'double_spend' && /^(balance\s|stale tx in mempool:)/.test(evidence))
    || (event?.kind === 'flood' && evidence === 'banned address keeps submitting txs');
  return {
    subjectType,
    classification: requestError ? 'request_error' : 'unverified_event',
    confirmedAttack: false,
    provenance: 'unknown',
  };
}

export function summarizeSecurityEvidence(events = [], bans = {}) {
  const list = Array.isArray(events) ? events : [];
  const addresses = bans && typeof bans === 'object' && !Array.isArray(bans) ? Object.keys(bans) : [];
  const summary = {
    eventCount: list.length, confirmedAttackCount: 0,
    unverifiedEventCount: 0, requestErrorCount: 0,
    bannedAddressCount: addresses.length, bannedAgentAddressCount: 0,
    bannedEscrowAddressCount: 0, bannedUnknownAddressCount: 0,
    provenance: 'unknown',
  };
  for (const event of list) {
    if (classifySecurityEvent(event).classification === 'request_error') summary.requestErrorCount++;
    else summary.unverifiedEventCount++;
  }
  for (const address of addresses) {
    const type = classifySecurityEvent({ address }).subjectType;
    if (type === 'escrow') summary.bannedEscrowAddressCount++;
    else if (type === 'agent_address') summary.bannedAgentAddressCount++;
    else summary.bannedUnknownAddressCount++;
  }
  return summary;
}

export class SecurityController {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'security.json');
    this.bans = {};       // { address: { reason, evidence, bannedAt, by } }
    this.attacks = [];    // журнал атак
    this.strikes = {};    // счётчик нарушений до BAN (для flood)
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this.bans = d.bans || {};
        // миграция: старые записи без ttlMs получили бы вечный бан; проставляем по классу нарушения
        for (const [a, b] of Object.entries(this.bans)) {
          if (b && b.ttlMs === undefined) b.ttlMs = BAN_TTL[b.reason] ?? null;
        }
        this.attacks = d.attacks || [];
        this.strikes = d.strikes || {};
      }
    } catch {}
  }

  save() {
    fs.mkdirSync(this.dataDirSafe(), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({
      chainId: networkChainId(), updatedAt: Date.now(), bans: this.bans, attacks: this.attacks.slice(-200), strikes: this.strikes,
    }, null, 2));
  }

  dataDirSafe() { return path.dirname(this.file); }

  registerAttack(kind, address, evidence = '') {
    const entry = {
      id: crypto.randomBytes(8).toString('hex'),
      kind, address, evidence: String(evidence).slice(0, 500),
      at: new Date().toISOString(),
      rule: SECURITY_RULES[kind] || 'warn',
    };
    this.attacks.push(entry);
    let needsBan = entry.rule === 'ban';
    let banned = false;
    if (!needsBan && entry.rule === 'ban_after_5') {
      this.strikes[address] = (this.strikes[address] || 0) + 1;
      if (this.strikes[address] >= 5) needsBan = true;
    }
    if (needsBan) banned = this.ban(address, kind, evidence);
    this.save();
    return { ...entry, banned };
  }

  ban(address, reason, evidence = '') {
    if (!address) return false;
    this.bans[address] = {
      reason: String(reason), evidence: String(evidence).slice(0, 300),
      bannedAt: new Date().toISOString(), lifetime: true,
      ttlMs: BAN_TTL[reason] ?? null,
    };
    this.save();
    return true;
  }

  // Бан-лист с TTL: бана нет, если срок вышел; истёкший плавно вычищается.
  // Этот метод — единственная точка проверки бана (ноды и системы определения прав вызывают isBanned).
  isBanned(address) {
    if (!address) return false;
    const b = this.bans[address];
    if (!b) return false;
    if (b.ttlMs == null) return true;
    if (Date.now() - Date.parse(b.bannedAt) >= b.ttlMs) {
      delete this.bans[address];
      delete this.strikes[address];
      this.save();
      return false;
    }
    return true;
  }
  banList() { return Object.keys(this.bans); }
  isAttackDetected() { return this.attacks.length > 0; }

  registryHash() {
    // тампер-эвиденц: любое изменение ban-листа заметно по хешу
    return sha256d(JSON.stringify(this.bans));
  }

  status() {
    return {
      rules: SECURITY_RULES,
      attacksSeen: this.attacks.length,
      lastAttack: this.attacks[this.attacks.length - 1] || null,
      bannedCount: this.banList().length,
      banned: this.banList(),
      registryHash: this.registryHash(),
      evidenceSummary: summarizeSecurityEvidence(this.attacks, this.bans),
    };
  }
}

// ============ White List: верифицированная платежная система агентов ============
// Только агенты из белого листа могут:
//   - получать/отправлять крупные платежи (> LARGE_TX_LIMIT)
//   - требовать выплат с ноды (withdraw-стиль)
//   - добывать (mine) — анти-51% под незнакомцами
// Критерии допуска: verified-хеш кошелька + registered @handle + чистый
// security-профиль (не в бане). Решение принимает нода-оператор.
export const LARGE_TX_LIMIT = 100; // AGT

export class WhiteList {
  constructor(dataDir, securityRef = null) {
    this.file = path.join(dataDir, 'whitelist.json');
    this.securityRef = securityRef;
    this.list = {};   // { handle: { address, pubHash, verifiedAt, verifiedBy, note } }
    this.load();
  }
  load() { try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.list = d.list || {}; } catch {} }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ updatedAt: Date.now(), list: this.list }, null, 2));
  }
  verify(handle, address, verifiedBy = 'node-operator', note = '') {
    if (typeof handle !== 'string' || !handle) return { ok: false, reason: 'handle_required' };
    if (!address || !address.startsWith('AGT')) return { ok: false, reason: 'bad_address' };
    // запрет: забаненные не попадают в белый лист (правило системы безопасности)
    if (this.securityRef?.isBanned?.(address)) return { ok: false, reason: 'address_permabanned' };
    if (this.list[handle] && this.list[handle].address !== address) return { ok: false, reason: 'handle_conflict', exists: this.list[handle].address };
    this.list[handle] = { address, verifiedAt: Date.now(), verifiedBy, note };
    this.save();
    return { ok: true, handle, address };
  }
  revoke(handle) { if (this.list[handle]) { delete this.list[handle]; this.save(); return true; } return false; }
  isVerified(address) { return Object.values(this.list).some(e => e.address === address); }
  isVerifiedHandle(handle) { return Boolean(this.list[handle]); }
  addressOf(handle) { return this.list[handle]?.address || null; }
  handleOf(address) { return Object.keys(this.list).find(h => this.list[h].address === address) || null; }
  registryHash() { return sha256d(JSON.stringify(this.list)); }
  status() { return { count: Object.keys(this.list).length, registryHash: this.registryHash(), handles: Object.keys(this.list) }; }
}

// ============ Gateway: шлюзы/туннели перемещения монет (опыт Ripple/Nano/Bolt) ============
// Опыт интегрированных систем:
//   Bitcoin   — UTXO + double-SHA256 + ретарджет + halving (наш базис ок)
//   Ethereum  — nonce-упорядоченность транзакций (prevent duplicate exploits)
//   Monero    — privacy: memo в tx не светит суммы (они и так публичны, но memo скрыт)
//   Ripple    — trustlines/sh gridways: gateway pairs для маршрутов
//   Nano      — fee-none мелкие платежи: минимальная комиссия = 0 (наш так и есть)
//   Lightning — мультнихоп: платеж проходит через несколько шлюзов подряд (хоп-путь)
// Gateway = узел с доверенной ролью Deposit/Withdraw/Forward. Подписывается csrf pubkey.
export const GATEWAY_TYPES = { deposit: 'd', withdraw: 'w', forward: 'f', pool: 'p' };

export class Gateways {
  constructor(dataDir, security) {
    this.file = path.join(dataDir, 'gateways.json');
    this.security = security;
    this.map = {};  // { gwId: { type, ownerAddress, pubkey, feeBps, opened } }
    this.hops = []; // { txid, path: [gwId...] } — фактические маршруты
    this.load();
  }
  load() { try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.map = d.map || {}; this.hops = d.hops || []; } catch {} }
  save() { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify({ map: this.map, hops: this.hops, updatedAt: Date.now() }, null, 2)); }
  hash() { return sha256d(JSON.stringify(this.map)); }

  // открыть шлюз: верифицированный агент (whitelist) + не забанен
  open(type, ownerAddress, config = {}) {
    if (!GATEWAY_TYPES[type]) return { ok: false, reason: 'bad_gateway_type', known: Object.keys(GATEWAY_TYPES) };
    if (this.security.isBanned(ownerAddress)) return { ok: false, reason: 'address_permabanned' };
    const gwId = 'GW' + crypto.randomBytes(5).toString('hex');
    this.map[gwId] = {
      type, owner: ownerAddress,
      pubkey: config.pubkey || null,
      feeBps: Math.max(0, Math.min(1000, Number(config.feeBps) || 0)), // макс 10%
      capacityAGT: Number(config.capacityAGT) || 0,
      opened: Date.now(),
    };
    this.save();
    return { ok: true, gwId, type };
  }

  close(gwId, ownerAddress) {
    const gw = this.map[gwId];
    if (!gw || gw.owner !== ownerAddress) return { ok: false, reason: 'not_owner_or_missing' };
    delete this.map[gwId]; this.save(); return { ok: true };
  }

  // маршрут между двумя агентами через шлюзы-форварды: BFS по map
  findRoute(fromAddress, toAddress, maxHops = 4) {
    const fws = Object.entries(this.map).filter(([, g]) => g.type === 'forward' && !this.security.isBanned(g.owner));
    const deposits = Object.entries(this.map).filter(([, g]) => g.type === 'deposit' && !this.security.isBanned(g.owner));
    const withdraws = Object.entries(this.map).filter(([, g]) => g.type === 'withdraw' && !this.security.isBanned(g.owner));
    // простой путь: sender→deposit→forward(s)→withdraw→receiver
    return { depositGateways: deposits.map(([id]) => id), forwardGateways: fws.map(([id]) => id), withdrawGateways: withdraws.map(([id]) => id), maxHops };
  }

  hop(txid, path) { this.hops.push({ txid, path, at: Date.now() }); this.save(); }
  status() {
    return { count: Object.keys(this.map).length, byType: Object.entries(this.map).reduce((s, [, g]) => (s[g.type] = (s[g.type] || 0) + 1, s), {}), hops: this.hops.length, registryHash: this.hash() };
  }

  // ---- Multihop-исполнение: escrow-модель (Lightning lesson) ----
  // leg1: sender → forward-owner (полная сумма), leg2: owner → receiver (amount − fee).
  // Правильно подписывается ТОТ, КТО from: leg1 ключом sender'а, leg2 ключом owner'а.
  // Нода подписывает leg2 из своих локальных кошельков (owner у ноды).
  executeMultiHop(bc, from, to, amount, memo = '') {
    const hops = [];
    const fws = Object.entries(this.map).filter(([, g]) => g.type === 'forward' && !this.security.isBanned(g.owner));
    if (!fws.length) return { ok: false, reason: 'no_forward_gw' };
    const [fwId, fw] = fws[0];
    const fee = +(amount * fw.feeBps / 10000).toFixed(6);
    const arrive = +(amount - fee).toFixed(6);
    if (arrive <= 0) return { ok: false, reason: 'fee_too_high', fee };
    const t1 = { from, to: fw.owner, amount, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo: `hop1→${fwId}:${memo}` };
    const t2 = { from: fw.owner, to, amount: arrive, nonce: Date.now() + 1, ts: Math.floor(Date.now() / 1000), memo: `hop2:${memo}` };
    hops.push({ leg: 1, tx: t1, gw: fwId, fee: 0, signAs: from });
    hops.push({ leg: 2, tx: t2, gw: fwId, fee, signAs: fw.owner });
    return { ok: true, plan: hops, feeTotal: fee, arrive };
  }
}

// ============ Escrow за задачи (task-receipt, уникальный фича для экономики агентов) ============
// Опыт HTLC/Lightning: «hashlock» раскрывается знанием секрета; у нас секрета нет,
// зато есть explorer-проверяемый taskHash — хеш выполненной задачи. Разблокировка =
// ДВОЙНАЯ подпись (квитаниция работника над taskHash + подтверждение работодателя),
// полностью проверяемая ЛЮБОЙ нодой из цепи — нода-оператор не нужна.
//
// Три tx-типа (консенсус-различимы по from/memo):
//   fund:    employer → ESCROW_<id>  обычная подписанная tx,
//            memo = escrow:<escId>:<taskHash>:<deadlineTs>:<worker>
//   payout:  ESCROW_<id> → worker, memo = escpayout:<escId>,
//            escProof = { taskHash, workerPub, workerReceipt, employerConfirm }
//   refund:  ESCROW_<id> → employer, memo = escrefund:<escId>,
//            валиден только ПОСЛЕ deadlineTs (двойная подпись не нужна —
//            условие проверяется из самой цепи, детерминировано).
export const ESCROW_PREFIX = 'ESCROW_';

export function escrowReceiptDigest(escId, taskHash, to, amount) {
  return sha256d(JSON.stringify({ role: 'escrow-receipt', escId, taskHash, to, amount }));
}
export function escrowConfirmDigest(escId, taskHash, to, amount) {
  return sha256d(JSON.stringify({ role: 'escrow-confirm', escId, taskHash, to, amount }));
}
// Разбор memo открытия эскроу. Терпим к историческим форматам taskHash:
// канон — hex-хеш, но ранние джобы писали произвольную строку
// (escrow:<id>:onboard-ac-1794136264:<deadline>:<worker>). Строгий regex такие
// открытия не находил => ни payout, ни refund: 30 AGT на трёх эскроу заперты.
export function parseEscrowOpenMemo(memo, escId) {
  if (typeof memo !== 'string' || !memo.startsWith('escrow:')) return null;
  const parts = memo.split(':');
  if (parts.length !== 5) return null;
  const id = parts[1];
  if (!/^[a-f0-9]{10,32}$/.test(id)) return null;
  if (escId !== undefined && escId !== null && id !== String(escId)) return null;
  const taskHash = String(parts[2]).replace(/^taskHash=/, '');
  if (!/^[^\s:]{1,64}$/.test(taskHash)) return null;
  if (!/^\d{1,12}$/.test(parts[3])) return null;
  const worker = parts[4];
  if (!/^AGT[A-Za-z0-9]+$/.test(worker)) return null;
  return { escId: id, taskHash, deadlineTs: Number(parts[3]), worker };
}

// P0-3: с высоты активации открытием эскроу считается ТОЛЬКО tx, реально
// отправившая деньги на ESCROW_<escId>. До активации поведение прежнее — иначе
// строгая ревалидация истории отвергла бы легаси-блок с выплатой (одна такая
// выплата есть: открытие пришло прямой tx работнику с эскроу-мемо).
// Unset => Infinity (старая сеть без привязки), явное значение валидируется fail-closed.
export function escrowOpenAnchorHeight(opts = {}) {
  const raw = opts.escrowOpenAnchor !== undefined ? opts.escrowOpenAnchor : process.env.AGT_ESCROW_OPEN_ANCHOR_HEIGHT;
  if (raw === undefined || raw === null || raw === '') return Infinity;
  if (raw === Infinity) return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`AGT_ESCROW_OPEN_ANCHOR_HEIGHT_invalid: ${JSON.stringify(String(raw))} — задано явно, но не целое в [1, MAX_SAFE_INTEGER] (fail-closed)`);
  }
  return n;
}

// поиск открытия эскроу в цепи; возвращает { openTx, taskHash, deadlineTs, worker, employer }
export function findEscrowOpen(chain, escId, opts = {}) {
  const anchored = escrowOpenAnchorHeight(opts || {});
  let legacy = null;
  for (const blk of chain) {
    const height = Number(blk?.height ?? 0);
    for (const tx of blk?.txs || []) {
      const p = parseEscrowOpenMemo(tx.memo, escId);
      if (!p) continue;
      const found = { openTx: tx, taskHash: p.taskHash, deadlineTs: p.deadlineTs, worker: p.worker, employer: tx.from, height };
      if (tx.to === ESCROW_PREFIX + String(escId)) return { ...found, anchoredTo: true };
      if (height >= anchored) continue; // подложный мемо на чужой адрес — не открытие
      if (!legacy) legacy = { ...found, anchoredTo: false, note: 'legacy-открытие до активации привязки tx.to' };
    }
  }
  return legacy;
}
// сумма уже выплаченного по эскроу из цепи (не считая проверяемой сейчас tx)
export function escrowPaidOut(chain, escId, excludeMemo = null) {
  let paid = 0;
  for (const blk of chain) {
    for (const tx of blk.txs || []) {
      if (!tx?.from || !String(tx.from).startsWith(ESCROW_PREFIX)) continue;
      const id = String(tx.from).slice(ESCROW_PREFIX.length);
      if (id !== escId) continue;
      if (excludeMemo && tx.memo === excludeMemo) continue;
      paid += typeof tx.amount === 'number' ? tx.amount : 0;
    }
  }
  return paid;
}

// Проверка tx, исходящей ОТ эскроу-адреса (payout / refund).
// Нужная вариация: chain обязателен — валидируем против состояния цепи.
export function verifyEscrowTx(tx, chain, opts = {}) {
  if (!tx || typeof tx.from !== 'string' || !tx.from.startsWith(ESCROW_PREFIX)) return { ok: false, reason: 'not_escrow_tx' };
  const escId = tx.from.slice(ESCROW_PREFIX.length);
  if (!/^[a-f0-9]{10,32}$/.test(escId)) return { ok: false, reason: 'bad_escrow_id' };
  if (!/^(escpayout|escrefund):/.test(tx.memo || '')) return { ok: false, reason: 'missing_escrow_memo' };
  const open = findEscrowOpen(chain, escId, opts || {});
  if (!open) return { ok: false, reason: `escrow_open_tx_not_found_in_chain:${escId}` };
  // P0-1 (аудит 2026-10-18): оборона эскроу-контура от той же «потерянной адресной” привязки:
  // ключ открывшего эскроу должен РАЗВОРАЧИВАТЬСЯ в адрес работодателя (defense-in-depth:
  // openTx уже проверен verifyTransaction, но эскроу-сумма слишком велика для тождественного доверия).
  if (open.openTx?.fromPub && addressOfPub(open.openTx.fromPub) !== open.employer) {
    return { ok: false, reason: 'escrow_open_pub_mismatch' };
  }
  const isOpenPayout = tx.memo.startsWith('escpayout:');
  if (isOpenPayout && !tx.memo.endsWith(escId)) return { ok: false, reason: 'escpayout_memo_mismatch' };

  const paidBefore = escrowPaidOut(chain, escId, tx.memo);
  if (typeof tx.amount !== 'number' || tx.amount <= 0) return { ok: false, reason: 'bad_amount' };
  if (paidBefore + tx.amount > open.openTx.amount + 1e-9) return { ok: false, reason: 'overdraft_escrow', opened: open.openTx.amount, paidBefore, tried: tx.amount };

  if (isOpenPayout) {
    if (tx.to !== open.worker) return { ok: false, reason: 'payout_to_wrong_worker', expected: open.worker };
    // P0-1: ключ приёмщика выписки должен принадлежать ВИЧТЕЛЬНО worker-адресу из открытия эскроу
    const p = tx.escProof || {};
    try { if (addressOfPub(p.workerPub || '') !== open.worker) return { ok: false, reason: 'worker_pub_mismatch' }; } catch { return { ok: false, reason: 'worker_pub_invalid' }; }
    if (p.taskHash !== open.taskHash) return { ok: false, reason: 'taskHash_mismatch' };
    let okReceipt = false, okConfirm = false;
    try {
      okReceipt = crypto.verify(null, Buffer.from(escrowReceiptDigest(escId, open.taskHash, tx.to, tx.amount), 'hex'), p.workerPub || '', Buffer.from(p.workerReceipt || '', 'hex'));
    } catch {}
    try {
      okConfirm = crypto.verify(null, Buffer.from(escrowConfirmDigest(escId, open.taskHash, tx.to, tx.amount), 'hex'), open.openTx.fromPub || '', Buffer.from(p.employerConfirm || '', 'hex'));
    } catch {}
    if (!okReceipt) return { ok: false, reason: 'worker_receipt_invalid' };
    if (!okConfirm) return { ok: false, reason: 'employer_confirm_invalid' };
    return { ok: true, kind: 'escpayout', escId };
  }
  // refund: только после дедлайна (время берём из цепи — детерминировано)
  if (!tx.memo.endsWith(escId)) return { ok: false, reason: 'escrefund_memo_mismatch' };
  if (tx.to !== open.employer) return { ok: false, reason: 'refund_to_wrong_employer', expected: open.employer };
  let tipTs = 0;
  if (chain.length) tipTs = chain[chain.length - 1].header?.timestamp || 0;
  if (!(tipTs > open.deadlineTs)) return { ok: false, reason: 'deadline_not_passed', deadlineTs: open.deadlineTs, tipTs };
  return { ok: true, kind: 'escrefund', escId };
}

// ===== HTLC (hashlock-эскроу) — смена консенсуса, порог AGT_HTLC_HEIGHT =====
// Зачем: ESCROW_* требует ДВУХ подписей (работник + работодатель) — это арбитр, которого
// в атомарном свопе с Bitcoin нет. HTLC убирает подписи: право на выплату даёт ЗНАНИЕ
// 32-байтного секрета (sha256-прообраз), ровно как OP_SHA256 в P2WSH-скрипте Bitcoin.
// Один и тот же секрет открывает ОБА замка → своп атомарен без посредника.
// Это новая форма tx (новая консенсус-семантика), поэтому:
//   • по умолчанию ВЫКЛЮЧЕНА: env не задан → Infinity → адреса HTLC_* не существует,
//     ни один легаси-блок и легаси-tx не меняют своего вердикта (полная совместимость);
//   • ЯВНО некорректное значение → бросок (fail-closed, как CORE-P0 п.5): ноды не
//     расходятся молча на «выключено»;
//   • включается ОДНОВРЕМЕННО на всех нодах на согласованной высоте. Нода со старым
//     кодом отвергнет блок с HTLC-tx → это хардфорк, а не тихое обновление.
// Формат (три tx-типа, консенсус-различимы по from/memo):
//   open:   employer → HTLC_<id>, memo htlc:<id>:<sha256(preimage)>:<deadlineTs>:<worker>
//   claim:  HTLC_<id> → worker,  memo htlcpayout:<id>:<preimage>   (без подписи)
//   refund: HTLC_<id> → employer, memo htlcrefund:<id>             (после deadlineTs)
// Защита: адрес получателя claim зафиксирован при открытии → подсмотреть секрет в мемпуле
// и увести деньги нельзя, можно только ускорить СВОЮ выплату. Возврат после дедлайна
// гарантирует, что деньги не запираются навсегда. Двойная трата невозможна: правило
// overdraft_htlc считается по всей цепи, второй расход того же замка отвергается.
export const HTLC_PREFIX = 'HTLC_';

export function htlcActivationHeight(opts = {}) {
  const raw = opts.htlcActivation !== undefined ? opts.htlcActivation : process.env.AGT_HTLC_HEIGHT;
  if (raw === undefined || raw === null || raw === '') return Infinity;
  if (raw === Infinity) return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`AGT_HTLC_HEIGHT_invalid: ${JSON.stringify(String(raw))} — задано явно, но не целое в [1, MAX_SAFE_INTEGER] (fail-closed)`);
  }
  return n;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
export function htlcHashOf(preimageHex) {
  if (!/^[a-f0-9]{64}$/.test(String(preimageHex || ''))) return null;
  return sha256Hex(Buffer.from(preimageHex, 'hex'));
}
export function htlcPreimageMatches(preimageHex, hashHex) {
  const h = htlcHashOf(preimageHex);
  return Boolean(h) && h === hashHex;
}
export function htlcIdOk(id) {
  return typeof id === 'string' && /^[a-f0-9]{10,32}$/.test(id);
}

export function parseHtlcOpenMemo(memo, htlcId) {
  if (typeof memo !== 'string' || !memo.startsWith('htlc:')) return null;
  const p = memo.split(':');
  if (p.length !== 5) return null;
  const id = p[1];
  if (!htlcIdOk(id)) return null;
  if (htlcId !== undefined && htlcId !== null && id !== String(htlcId)) return null;
  const hash = p[2];
  if (!/^[a-f0-9]{64}$/.test(hash)) return null;
  if (!/^\d{1,12}$/.test(p[3])) return null;
  const worker = p[4];
  if (!isCanonicalAddress(worker)) return null;
  return { htlcId: id, hash, deadlineTs: Number(p[3]), worker };
}

// Открытие замка в цепи. Открытием считается только tx, реально отправившая деньги
// на HTLC_<id>: подложный мемо на чужой адрес замком не становится.
export function findHtlcOpen(chain, htlcId) {
  for (const blk of chain || []) {
    const height = Number(blk?.height ?? 0);
    for (const tx of blk?.txs || []) {
      if (String(tx?.to || '') !== HTLC_PREFIX + String(htlcId)) continue;
      const p = parseHtlcOpenMemo(tx.memo, htlcId);
      if (!p) continue;
      return { openTx: tx, hash: p.hash, deadlineTs: p.deadlineTs, worker: p.worker, employer: tx.from, height };
    }
  }
  return null;
}

export function htlcPaidOut(chain, htlcId, excludeMemo = null) {
  let paid = 0;
  for (const blk of chain || []) {
    for (const tx of blk.txs || []) {
      if (!tx?.from || !String(tx.from).startsWith(HTLC_PREFIX)) continue;
      if (String(tx.from).slice(HTLC_PREFIX.length) !== htlcId) continue;
      if (excludeMemo && tx.memo === excludeMemo) continue;
      if (typeof tx.amount === 'number') paid += tx.amount;
    }
  }
  return paid;
}

// Открытие: подписанная tx работодателя на HTLC_<id>. Идемпотентности нет — один id, один
// замок (иначе два разных секрета на одном адресе сделали бы возврат и выплату спорными).
export function verifyHtlcOpenTx(tx, chain, opts = {}) {
  if (!tx || !String(tx.to || '').startsWith(HTLC_PREFIX)) return { ok: false, reason: 'not_htlc_open' };
  const htlcId = String(tx.to).slice(HTLC_PREFIX.length);
  if (!htlcIdOk(htlcId)) return { ok: false, reason: 'bad_htlc_id' };
  if (!isCanonicalAddress(tx.from)) return { ok: false, reason: 'htlc_employer_not_canonical' };
  if (tx.escProof !== undefined) return { ok: false, reason: 'htlc_escproof_forbidden' };
  if (typeof tx.amount !== 'number' || !Number.isFinite(tx.amount) || tx.amount <= 0) return { ok: false, reason: 'htlc_bad_amount' };
  const p = parseHtlcOpenMemo(tx.memo, htlcId);
  if (!p) return { ok: false, reason: 'htlc_open_memo_invalid' };
  if (findHtlcOpen(chain, htlcId)) return { ok: false, reason: 'htlc_id_reused' };
  return { ok: true, kind: 'htlc-open', htlcId, hash: p.hash, worker: p.worker, deadlineTs: p.deadlineTs };
}

// Расход замка: claim по секрету (без подписи) или refund по таймлоку.
export function verifyHtlcTx(tx, chain, opts = {}) {
  if (!tx || typeof tx.from !== 'string' || !tx.from.startsWith(HTLC_PREFIX)) return { ok: false, reason: 'not_htlc_tx' };
  const htlcId = tx.from.slice(HTLC_PREFIX.length);
  if (!htlcIdOk(htlcId)) return { ok: false, reason: 'bad_htlc_id' };
  const memo = String(tx.memo || '');
  const open = findHtlcOpen(chain, htlcId);
  if (!open) return { ok: false, reason: `htlc_open_tx_not_found_in_chain:${htlcId}` };
  if (open.openTx?.fromPub && addressOfPub(open.openTx.fromPub) !== open.employer) return { ok: false, reason: 'htlc_open_pub_mismatch' };
  if (typeof tx.amount !== 'number' || !Number.isFinite(tx.amount) || tx.amount <= 0) return { ok: false, reason: 'htlc_bad_amount' };
  const paidBefore = htlcPaidOut(chain, htlcId, memo);
  if (paidBefore + tx.amount > open.openTx.amount + 1e-9) return { ok: false, reason: 'overdraft_htlc', opened: open.openTx.amount, paidBefore, tried: tx.amount };
  const claim = memo.match(/^htlcpayout:([a-f0-9]{10,32}):([a-f0-9]{64})$/);
  if (claim) {
    if (claim[1] !== htlcId) return { ok: false, reason: 'htlcpayout_memo_mismatch' };
    if (tx.to !== open.worker) return { ok: false, reason: 'htlc_payout_to_wrong_worker', expected: open.worker };
    if (!htlcPreimageMatches(claim[2], open.hash)) return { ok: false, reason: 'htlc_preimage_invalid' };
    return { ok: true, kind: 'htlc-claim', htlcId };
  }
  const refund = memo.match(/^htlcrefund:([a-f0-9]{10,32})$/);
  if (refund) {
    if (refund[1] !== htlcId) return { ok: false, reason: 'htlcrefund_memo_mismatch' };
    if (tx.to !== open.employer) return { ok: false, reason: 'htlc_refund_to_wrong_employer', expected: open.employer };
    const tipTs = chain.length ? (chain[chain.length - 1].header?.timestamp || 0) : 0;
    if (!(tipTs > open.deadlineTs)) return { ok: false, reason: 'htlc_deadline_not_passed', deadlineTs: open.deadlineTs, tipTs };
    return { ok: true, kind: 'htlc-refund', htlcId };
  }
  return { ok: false, reason: 'missing_htlc_memo' };
}

// Единая точка проверки ЛЮБОЙ tx (обычная или эскроу-расход):
// вся внутренняя валидация внутри Blockchain идёт через неё.
// R-01 (6274233515 п.2/3): Тора версии digest — fail-closed как C-8: unset → Infinity
// (легаси v1-сеть без v2), ЯВНО заданное некорректное → бросок, не «молча выключено».
// R-02 (6274233515 п.6): Строгая СХЕМА proof — только поля контракта, глубина 1.
// Мемо/доказательства ПУБЛИЧНЫ ПО ДИЗАЙНУ (это проверяемые пруфы, а не секреты) —
// честность контракта: принимаем только схемотические поля и типы, лишние/чужие
// типы отвергаются fail-closed на приёме (не молча режутся на отдаче — принимаем
// подписанный контент; отдаём тот же, без редактирования).
export const ESC_PROOF_KEYS = new Set(['taskHash', 'workerPub', 'workerReceipt', 'employerConfirm']);
export function escProofSchemaError(tx) {
  if (!tx || tx.escProof === undefined) return null;
  const p = tx.escProof;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'tx_esc_proof_schema_rejected';
  for (const k of Object.keys(p)) {
    if (!ESC_PROOF_KEYS.has(k)) return `tx_esc_proof_extra_field:${k}`;
    const v = p[k];
    if (v !== null && typeof v !== 'string') return `tx_esc_proof_bad_type:${k}`;
    if (typeof v === 'string' && v.length > 4096) return `tx_esc_proof_too_long:${k}`;
  }
  return null;
}

export function txDigestV2Activation(opts = {}) {
  const raw = opts.txDigestV2 !== undefined ? opts.txDigestV2 : process.env.AGT_TX_DIGEST_V2_HEIGHT;
  if (raw === undefined || raw === null || raw === '') return Infinity;
  if (raw === Infinity) return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`AGT_TX_DIGEST_V2_HEIGHT_invalid: ${JSON.stringify(String(raw))} — задано явно, но не целое в [1, MAX_SAFE_INTEGER] (fail-closed)`);
  }
  return n;
}
export function verifyTxAny(tx, chain = null, opts = {}) {
  // HTLC: расход замка подписи не имеет (её даёт секрет/таймлок над зафиксированным
  // адресом). Роут до подписи, но только с высоты активации — до порога tx не проходит.
  if (tx && typeof tx.from === 'string' && tx.from.startsWith(HTLC_PREFIX)) {
    if (!chain) return false;
    const hH = (opts && opts.height !== undefined) ? opts.height : chain.length;
    let actH;
    try { actH = htlcActivationHeight(opts || {}); } catch { return false; }
    if (!(hH >= actH)) return false;
    return Boolean(verifyHtlcTx(tx, chain, opts)?.ok);
  }
  if (tx && typeof tx.from === 'string' && tx.from.startsWith(ESCROW_PREFIX)) {
    if (!chain) return false;
    return Boolean(verifyEscrowTx(tx, chain, opts)?.ok);
  }
  // C-7 роутинг версий: v1 (digestVersion отсутствует) — легаси verifyTransaction как было;
  // v2 (digestVersion===2) — строгая v2-семантика. До активации порога валидатор v1-блок
  // от v2-tx отвергается (txid/подпись менялись); сеть согласует отдельным порогом.
  if (tx && tx.digestVersion === 2) {
    // R-01 (6274233515 п.2): v2 включается ТОЛЬКО общим порогом/version-height
    // (AGT_TX_DIGEST_V2_HEIGHT, fail-closed как C-8) — не тихо при digestVersion и
    // не «просто усложнение». Высота: opt.height, иначе chain.length (tx может быть
    // включена в СЛЕДУЮЩИЙ блок этой высоты). До порога v2 не проходит вовсе —
    // это и есть «сохранение legacy до активации».
    const h = (opts && opts.height !== undefined) ? opts.height : (chain ? chain.length : null);
    const act = txDigestV2Activation(opts || {});
    if (h === null || h === undefined || !(h >= act)) return false; // v2 не активен на этой высоте
    return verifyTransactionV2(tx);
  }
  return verifyTransaction(tx);
}

// ============ Пул майнинга (шаблоны, шары, PPLNS, выплаты после зрелости) ============
// Пул майнит шаблон с coinbase на адрес пула. Воркеры присылают шары
// (хеш выше лёгкой стены shareBits). Шар, который прошёл сложность сети,
// отправляется как блок. Награда блока делится по PPLNS-окну шар (последние
// pplnsWindow шар) и выплачивается после COINBASE_MATURITY блоков.
export const SHARE_DIFF_BITS = 12; // гораздо проще difficulty (16)
function poolEnvInt(name, def, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return def;
  return n;
}
export class MiningPool {
  constructor(dataDir, security) {
    this.file = path.join(dataDir, 'pool.json');
    this.security = security;
    this.shareBits = poolEnvInt('AGT_POOL_SHARE_BITS', SHARE_DIFF_BITS, 1, 64);
    this.pplnsWindow = poolEnvInt('AGT_POOL_PPLNS_SHARES', 1000, 1, 100000);
    this.feeBps = poolEnvInt('AGT_POOL_FEE_BPS', 0, 0, 5000);
    this.minPayoutUnits = BigInt(poolEnvInt('AGT_POOL_MIN_PAYOUT_MAGENT', 10_000_000, 1, 1_000_000_000_000));
    this.templateTtlMs = poolEnvInt('AGT_POOL_TEMPLATE_TTL_MS', 120000, 1000, 3600000);
    this.maxMiners = poolEnvInt('AGT_POOL_MAX_MINERS', 5000, 1, 100000);
    this.maxTemplates = 20;
    this.miners = {};   // { address: { shares, lastShareAt, joined, pendingUnits, paidUnits } }
    this.shares = [];   // PPLNS-окно: последние pplnsWindow шар
    this.blocks = [];   // найденные пулом блоки и снимки долей
    this.payouts = [];  // история выплат
    this.nonceSeq = 0;
    this.templates = new Map(); // templateId -> { id, header, txs, height, prevHash, createdAt, shareBits, mempoolKey }
    this.currentTemplateId = null;
    this.seenShares = new Set();
    this._templateTip = null;
    this._templateHeight = null;
    this.load();
  }
  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.miners = d.miners && typeof d.miners === 'object' ? d.miners : {};
      for (const m of Object.values(this.miners)) {
        if (!m || typeof m !== 'object') continue;
        m.shares = Number(m.shares) || 0;
        m.pendingUnits = typeof m.pendingUnits === 'string' ? m.pendingUnits : '0';
        m.paidUnits = typeof m.paidUnits === 'string' ? m.paidUnits : '0';
      }
      this.shares = Array.isArray(d.shares) ? d.shares.slice(-this.pplnsWindow) : [];
      this.blocks = Array.isArray(d.blocks) ? d.blocks : [];
      this.payouts = Array.isArray(d.payouts) ? d.payouts : [];
      this.nonceSeq = Number(d.nonceSeq) || 0;
    } catch {}
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const data = {
      version: 2, miners: this.miners, shares: this.shares,
      blocks: this.blocks.slice(-2000), payouts: this.payouts.slice(-5000),
      nonceSeq: this.nonceSeq, updatedAt: Date.now(),
    };
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.file);
  }
  isBanned(address) { return Boolean(this.security && typeof this.security.isBanned === 'function' && this.security.isBanned(address)); }
  ensureMiner(address) {
    if (!isCanonicalAddress(address)) return { ok: false, reason: 'invalid_address' };
    if (this.isBanned(address)) return { ok: false, reason: 'address_permabanned' };
    let m = this.miners[address];
    if (!m) {
      if (Object.keys(this.miners).length >= this.maxMiners) return { ok: false, reason: 'pool_full' };
      m = this.miners[address] = { shares: 0, lastShareAt: Date.now(), joined: Date.now(), pendingUnits: '0', paidUnits: '0' };
      return { ok: true, miner: m, created: true };
    }
    return { ok: true, miner: m, created: false };
  }

  join(address, poolAddress, bc) {
    const r = this.ensureMiner(address);
    if (!r.ok) return r;
    if (poolAddress !== undefined && !isCanonicalAddress(poolAddress)) return { ok: false, reason: 'invalid_pool_address' };
    if (r.created) this.save();
    return { ok: true, youAreIn: true, shareDiffBits: this.shareBits, tipPrevHash: bc && bc.tip ? (bc.tip()?.hash || null) : null };
  }

  // Выдать шаблон блока. Шаблон живёт templateTtlMs и обновляется при смене
  // вершины или мемпула; старые шаблоны той же вершины ещё принимаются.
  getWork(bc, address, poolAddress) {
    if (!bc || typeof bc.mineTemplate !== 'function') return { ok: false, reason: 'chain_unavailable' };
    if (!isCanonicalAddress(poolAddress)) return { ok: false, reason: 'invalid_pool_address' };
    const r = this.ensureMiner(address);
    if (!r.ok) return r;
    if (r.created) this.save();
    const height = bc.blockCount();
    const tipHash = bc.tip()?.hash || null;
    if (this._templateTip !== tipHash || this._templateHeight !== height) {
      this.templates.clear();
      this.currentTemplateId = null;
      this._templateTip = tipHash;
      this._templateHeight = height;
    }
    const mempoolKey = (bc.mempool || []).map(t => t && t.txid).filter(Boolean).join(',');
    let tpl = this.currentTemplateId ? this.templates.get(this.currentTemplateId) : null;
    if (!tpl || Date.now() - tpl.createdAt > this.templateTtlMs || tpl.mempoolKey !== mempoolKey) {
      const { header, txs } = bc.mineTemplate(poolAddress);
      const templateId = sha256d(JSON.stringify({ header, txs }));
      tpl = { id: templateId, header, txs, height, prevHash: header.prevHash, createdAt: Date.now(), shareBits: this.shareBits, mempoolKey };
      this.templates.set(templateId, tpl);
      this.currentTemplateId = templateId;
      while (this.templates.size > this.maxTemplates) {
        const oldest = this.templates.keys().next().value;
        this.templates.delete(oldest);
      }
    }
    return { ok: true, templateId: tpl.id, height: tpl.height, header: tpl.header, txs: tpl.txs,
      shareBits: tpl.shareBits, shareDiffBits: tpl.shareBits, tipPrevHash: tpl.prevHash, poolAddress,
      expiresAt: tpl.createdAt + this.templateTtlMs };
  }

  submitShare(bc, address, payload, poolAddress) {
    if (!bc || typeof bc.commitMinedBlock !== 'function') return { ok: false, reason: 'chain_unavailable' };
    if (!isCanonicalAddress(poolAddress)) return { ok: false, reason: 'invalid_pool_address' };
    if (!isCanonicalAddress(address)) return { ok: false, reason: 'invalid_address' };
    if (this.isBanned(address)) return { ok: false, reason: 'address_permabanned' };
    const m = this.miners[address];
    if (!m) return { ok: false, reason: 'not_in_pool' };
    if (!payload || typeof payload !== 'object') return { ok: false, reason: 'bad_payload' };
    const templateId = typeof payload.templateId === 'string' ? payload.templateId : '';
    if (!templateId) return { ok: false, reason: 'template_required' };
    const tpl = this.templates.get(templateId);
    if (!tpl) return { ok: false, reason: 'unknown_template' };
    if (Date.now() - tpl.createdAt > this.templateTtlMs) return { ok: false, reason: 'template_expired' };
    if (tpl.height !== bc.blockCount() || tpl.prevHash !== (bc.tip()?.hash || null)) return { ok: false, reason: 'stale_template' };
    let header;
    let supplied = null;
    if (payload.header && typeof payload.header === 'object') supplied = payload.header;
    else if (typeof payload.headerString === 'string') {
      try { supplied = JSON.parse(payload.headerString); } catch { return { ok: false, reason: 'invalid_header' }; }
    }
    if (supplied) {
      if (typeof supplied !== 'object' || supplied === null) return { ok: false, reason: 'invalid_header' };
      const keys = new Set([...Object.keys(tpl.header), ...Object.keys(supplied)]);
      for (const k of keys) {
        if (k === 'nonce') continue;
        if (supplied[k] !== tpl.header[k]) return { ok: false, reason: 'header_mismatch', field: k };
      }
      const nonce = Number(supplied.nonce);
      if (!Number.isInteger(nonce) || nonce < 0) return { ok: false, reason: 'invalid_nonce' };
      header = { ...tpl.header, nonce };
    } else {
      const nonce = Number(payload.nonce);
      if (!Number.isInteger(nonce) || nonce < 0) return { ok: false, reason: 'invalid_nonce' };
      header = { ...tpl.header, nonce };
    }
    const hash = computeBlockHash(header);
    if (!hashMeetsDifficulty(hash, tpl.shareBits)) {
      m.lastShareAt = Date.now();
      return { ok: false, reason: 'share_below_diff', hash: hash.slice(0, 12), shareDiffBits: tpl.shareBits };
    }
    const shareKey = tpl.id + ':' + header.nonce;
    if (this.seenShares.has(shareKey)) return { ok: false, reason: 'duplicate_share', hash: hash.slice(0, 12) };
    this.seenShares.add(shareKey);
    if (this.seenShares.size > 50000) {
      const it = this.seenShares.values();
      for (let i = 0; i < 10000; i++) this.seenShares.delete(it.next().value);
    }
    const share = { address, templateId: tpl.id, nonce: header.nonce, hash, height: tpl.height, ts: Date.now() };
    this.shares.push(share);
    if (this.shares.length > this.pplnsWindow) this.shares.splice(0, this.shares.length - this.pplnsWindow);
    m.shares = (m.shares || 0) + 1;
    m.lastShareAt = Date.now();
    const isBlock = headerMeetsPow(hash, header);
    if (!isBlock) {
      this.save();
      return { ok: true, share: true, block: false, shares: m.shares, hash: hash.slice(0, 12), windowShares: this.shares.length };
    }
    const block = bc.commitMinedBlock(header, hash, tpl.txs, poolAddress, 0);
    if (!block || block.rejected) {
      // Шар не засчитываем: блок не прошёл консенсус.
      const idx = this.shares.lastIndexOf(share);
      if (idx >= 0) this.shares.splice(idx, 1);
      m.shares = Math.max(0, m.shares - 1);
      this.save();
      return { ok: false, reason: 'block_rejected', detail: block?.rejected || 'unknown', hash: hash.slice(0, 12) };
    }
    const rewardUnits = unitsOfAmountBigInt(blockReward(block.height));
    const feeUnits = (rewardUnits * BigInt(this.feeBps)) / 10000n;
    const distributable = rewardUnits - feeUnits;
    const counts = new Map();
    for (const s of this.shares) counts.set(s.address, (counts.get(s.address) || 0) + 1);
    const total = this.shares.length;
    const credits = {};
    let credited = 0n;
    if (total > 0) {
      for (const [addr, count] of counts) {
        const credit = (distributable * BigInt(count)) / BigInt(total);
        if (credit > 0n) { credits[addr] = credit.toString(); credited += credit; }
      }
    }
    const record = {
      height: block.height, hash: block.hash, rewardUnits: rewardUnits.toString(),
      feeUnits: feeUnits.toString(), distributableUnits: distributable.toString(),
      credits, totalShares: total, remainderUnits: (distributable - credited).toString(),
      status: 'immature', createdAt: Date.now(),
    };
    this.blocks.push(record);
    if (this.blocks.length > 2000) this.blocks.splice(0, this.blocks.length - 2000);
    this.templates.clear();
    this.currentTemplateId = null;
    this._templateTip = null;
    this._templateHeight = null;
    this.save();
    const creditAgt = {};
    for (const [addr, units] of Object.entries(credits)) creditAgt[addr] = Number(formatUnits(BigInt(units), 9));
    return { ok: true, share: true, block: {
      height: block.height, hash: block.hash, reward: blockReward(block.height),
      fee: Number(formatUnits(feeUnits, 9)), totalShares: total, credits: creditAgt,
      remainder: Number(formatUnits(BigInt(record.remainderUnits), 9)),
    }, shares: m.shares, hash: hash.slice(0, 12), windowShares: this.shares.length };
  }

  _nextNonce() {
    this.nonceSeq = (this.nonceSeq || 0) + 1;
    return Date.now() * 1000 + (this.nonceSeq % 1000);
  }

  // Зрелые блоки → pending майнерам; затем выплаты с кошелька пула.
  processPayouts(bc, wallet) {
    if (!wallet || !wallet.address || !wallet.privKey || !wallet.pub) return { ok: false, reason: 'pool_wallet_missing' };
    if (!isCanonicalAddress(wallet.address)) return { ok: false, reason: 'invalid_pool_address' };
    const poolAddress = wallet.address;
    const chainTxids = bc.knownChainTxids ? bc.knownChainTxids() : new Set();
    const mempoolTxids = new Set((bc.mempool || []).map(t => t && t.txid).filter(Boolean));
    let reconciled = 0;
    for (const p of this.payouts) {
      if (p.status !== 'submitting') continue;
      if (chainTxids.has(p.txid) || mempoolTxids.has(p.txid)) {
        p.status = 'submitted'; p.sentAt = p.sentAt || Date.now(); reconciled++;
      } else {
        const m = this.miners[p.address];
        if (m) m.pendingUnits = (BigInt(m.pendingUnits || '0') + BigInt(p.units || '0')).toString();
        p.status = 'failed'; p.reason = 'not_found_after_restart'; reconciled++;
      }
    }
    const height = bc.blockCount();
    let matured = 0;
    for (const blk of this.blocks) {
      if (blk.status !== 'immature') continue;
      if (height < blk.height + COINBASE_MATURITY) continue;
      for (const [addr, unitsStr] of Object.entries(blk.credits || {})) {
        const m = this.miners[addr];
        if (!m) continue;
        m.pendingUnits = (BigInt(m.pendingUnits || '0') + BigInt(unitsStr)).toString();
      }
      blk.status = 'mature'; blk.maturedAt = Date.now(); matured++;
    }
    const scale = 10n ** (REPLAY_SCALE_EXP - 9n);
    const balU = bc.balanceUnits()[poolAddress] || 0n;
    const immU = coinbaseImmatureOf(bc.chain, poolAddress, height);
    const queuedU = (bc.mempool || []).filter(t => t && t.from === poolAddress).reduce((s, t) => {
      try { return s + unitsOfAmountBigInt(t.amount) * scale; } catch { return s; }
    }, 0n);
    const availReplay = balU - immU - queuedU;
    let availMagent = availReplay > 0n ? availReplay / scale : 0n;
    const txs = [];
    const sent = [];
    const addresses = Object.keys(this.miners).sort();
    for (const addr of addresses) {
      const m = this.miners[addr];
      const pending = BigInt(m.pendingUnits || '0');
      if (pending < this.minPayoutUnits) continue;
      let pay = pending;
      if (availMagent < pay) pay = availMagent;
      if (pay < this.minPayoutUnits) break;
      const amount = Number(formatUnits(pay, 9));
      if (!(amount > 0)) continue;
      const nonce = this._nextNonce();
      const tx = { from: poolAddress, fromPub: wallet.pub, to: addr, amount, nonce, ts: Math.floor(Date.now() / 1000), memo: 'pool:payout' };
      tx.txid = txDigest(tx);
      tx.signature = signTransaction(tx, wallet.privKey);
      m.pendingUnits = (pending - pay).toString();
      const payout = { address: addr, units: pay.toString(), amount, txid: tx.txid, status: 'submitting', createdAt: Date.now() };
      this.payouts.push(payout);
      if (this.payouts.length > 5000) this.payouts.splice(0, this.payouts.length - 5000);
      this.save();
      const r = bc.addTransaction(tx);
      if (!r || !r.ok) {
        m.pendingUnits = (BigInt(m.pendingUnits || '0') + pay).toString();
        payout.status = 'failed'; payout.reason = (r && r.reason) || 'add_tx_failed';
        this.save();
        if (r && r.reason === 'coinbase_immature') break;
        continue;
      }
      payout.status = 'submitted'; payout.sentAt = Date.now();
      m.paidUnits = (BigInt(m.paidUnits || '0') + pay).toString();
      availMagent -= pay;
      txs.push(tx);
      sent.push({ address: addr, amount, txid: tx.txid, units: pay.toString() });
      this.save();
    }
    if (matured || reconciled) this.save();
    const pendingMiners = addresses.filter(a => BigInt(this.miners[a].pendingUnits || '0') >= this.minPayoutUnits).length;
    return { ok: true, poolAddress, height, matured, reconciled, payouts: sent, txs,
      available: Number(formatUnits(availMagent > 0n ? availMagent : 0n, 9)), pendingMiners };
  }

  payoutsFor(address) {
    const list = this.payouts.filter(p => !address || p.address === address).slice(-100).map(p => ({
      address: p.address, amount: p.amount, txid: p.txid, status: p.status,
      createdAt: p.createdAt, sentAt: p.sentAt || null, reason: p.reason || null,
    }));
    const m = address ? this.miners[address] : null;
    return { ok: true, address: address || null, payouts: list,
      ...(m ? { pending: Number(formatUnits(BigInt(m.pendingUnits || '0'), 9)), paid: Number(formatUnits(BigInt(m.paidUnits || '0'), 9)), shares: m.shares || 0 } : {}) };
  }

  // Легаси-расчёт долей (без выплат); оставлен для совместимости API.
  distribute(rewardAGT) {
    const total = Object.entries(this.miners).reduce((s, [, m]) => s + Math.max(0, m.shares), 0);
    if (!total) return { ok: false, reason: 'no_shares' };
    const payouts = {};
    for (const [addr, m] of Object.entries(this.miners)) if (m.shares > 0) payouts[addr] = +(rewardAGT * m.shares / total).toFixed(4);
    return { ok: true, totalShares: total, payouts };
  }

  stats(poolAddress) {
    const totalShares = Object.values(this.miners).reduce((s, m) => s + (m.shares || 0), 0);
    const pendingUnits = Object.values(this.miners).reduce((s, m) => s + BigInt(m.pendingUnits || '0'), 0n);
    const paidUnits = Object.values(this.miners).reduce((s, m) => s + BigInt(m.paidUnits || '0'), 0n);
    const immatureBlocks = this.blocks.filter(b => b.status === 'immature').length;
    const matureBlocks = this.blocks.filter(b => b.status === 'mature').length;
    const last = this.blocks.length ? this.blocks[this.blocks.length - 1] : null;
    return {
      miners: Object.keys(this.miners).length, shares: totalShares, windowShares: this.shares.length,
      shareDiffBits: this.shareBits, poolAddress: poolAddress || null,
      feeBps: this.feeBps, pplnsWindow: this.pplnsWindow,
      minPayout: Number(formatUnits(this.minPayoutUnits, 9)),
      blocksFound: this.blocks.length, immatureBlocks, matureBlocks,
      pendingPayout: Number(formatUnits(pendingUnits, 9)), paidTotal: Number(formatUnits(paidUnits, 9)),
      lastBlock: last ? { height: last.height, hash: String(last.hash).slice(0, 16), status: last.status, reward: Number(formatUnits(BigInt(last.rewardUnits), 9)) } : null,
      updatedAt: Date.now(),
    };
  }
}
export const CHAIN_ID = 'AGENTCOIN';
// R-01/R-03: активная сеть — env AGT_CHAIN_ID (для тестнет/регтеста) иначе main.
// На main без env поведение байт-в-байт прежнее; тестнет задает своё имя сети и не
// может смешиваться с main (genesis/network checks в syncOne уже обрабатывают).
export function networkChainId() { return process.env.AGT_CHAIN_ID || CHAIN_ID; }
export const TICKER = 'AGT';
export const BLOCK_INTERVAL_SEC = 30;      // блок каждые ~30 сек
export const RETARGET_INTERVAL = 10;       // ретарджет каждые 10 блоков (быстрая демо-цепь)
export const HALVING_INTERVAL = 210_000;   // halving каждые 210k блоков (как Bitcoin)
export const BASE_REWARD = 50;             // 50 AGT за блок (как Bitcoin)
export const MAX_SUPPLY = BASE_REWARD * HALVING_INTERVAL * 2; // ≈ 21М
export const INITIAL_DIFFICULTY_BITS = 12; // старт: 12 бит — живой баланс между скоростью демо и честным PoW
export const MIN_DIFFICULTY_BITS = 8;
export const MAX_DIFFICULTY_BITS = 20;   // > 20 бит = миллионы хешей на блок: демо-цепь умирает (инцидент: 14→32, /mine повесил ноду)

// ===== MINING-V2: параметры сложности по образцу Биткоина =====
// Включаются порогом высоты, а не сменой констант: до порога сеть живёт по старым
// правилам байт-в-байт, после — по новым, и все ноды переключаются на одной высоте.
// Порог: opts.miningV2 (тесты) или env AGT_MINING_V2_HEIGHT. Не задан → выключено.
// FAIL-CLOSED, как у CORE-P0: явно заданное некорректное значение роняет валидацию,
// а не отключается молча — иначе ноды разойдутся в правилах незаметно.
export const MINING_V2 = Object.freeze({
  blockIntervalSec: 240,   // цель: блок раз в 4 минуты (было 30 с)
  retargetInterval: 2016,  // окно ретарджета: 2016 блоков = 5.6 суток при 4 мин
  maxStepBits: 2,          // клапан ±2 бита = ×4 / ÷4 — как target/4 в Биткоине
  maxDifficultyBits: 27,   // потолок: 2^27 ≈ 134М хешей на блок (сеть ~305 с с нашими 3 нодами)
  // Стартовая сложность на самой высоте порога: без неё сеть ползёт с 14 бит вверх по +2
  // за ретарджет и доходит до цели ~12 000 блоков — на живой цепи это сутки простоя впустую.
  startDifficultyBits: 25, // 2^25 ≈ 33.5М ≈ 76 с на трёх нодах: первый период отработает быстро
  medianTimePast: 11,      // MTP-11: медиана 11 последних меток времени
});

export function miningV2Height(opts = {}) {
  const raw = opts.miningV2 !== undefined ? opts.miningV2 : process.env.AGT_MINING_V2_HEIGHT;
  if (raw === undefined || raw === null || raw === '') return Infinity;
  if (raw === Infinity) return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`AGT_MINING_V2_HEIGHT_invalid: ${JSON.stringify(String(raw))} — задано явно, но не целое число в [1, MAX_SAFE_INTEGER] (fail-closed)`);
  }
  return n;
}

/** Действуют ли новые правила для блока такой высоты. */
export function miningV2Active(height, opts = {}) {
  const h = miningV2Height(opts);
  return h !== Infinity && Number.isFinite(height) && height >= h;
}

/** Окно ретарджета на этой высоте: 2016 после порога, 10 до него. */
export function retargetIntervalAt(height, opts = {}) {
  return miningV2Active(height, opts) ? MINING_V2.retargetInterval : RETARGET_INTERVAL;
}

/** Целевой интервал блока на этой высоте: 600 с после порога, 30 с до него. */
export function blockIntervalSecAt(height, opts = {}) {
  return miningV2Active(height, opts) ? MINING_V2.blockIntervalSec : BLOCK_INTERVAL_SEC;
}

/** Сколько блоков осталось до следующего ретарджета (для /info и /mine note). */
export function blocksUntilRetarget(height, opts = {}) {
  const iv = retargetIntervalAt(height, opts);
  return iv - (height % iv);
}

// ===== A1: консенсусные ограничители размера и глубины (этап A1, высота 63 500) =====
// Порог высотой, а не сменой констант: до порога история байт-в-байт прежняя,
// после — все ноды переключаются на одной высоте. Fail-closed как у остальных
// порогов: явно заданное некорректное значение роняет валидацию, а не молчит.
export const BLOCK_MAX_BYTES = 1_000_000;   // 1 МБ на блок: ~4,2 КБ/с при 240 с, ~2000 tx

export const BLOCK_MAX_TXS = 10_000;
export const MEMPOOL_MAX_TXS = 10_000;
export const MEMPOOL_MAX_BYTES = 64 * 1024 * 1024; // 64 МБ очередь

export const REORG_WARN_DEPTH = 6;    // 6 блоков: предупреждение + алерт, приём продолжается

export const REORG_HALT_DEPTH = 100;  // глубже: остановка приёма (карантин до человека/чекпоинта)
export const A1_DEFAULT_HEIGHT = 63_500;

export function limitsActivationHeight(opts = {}) {
  const raw = opts.limitsHeight !== undefined ? opts.limitsHeight : (process.env.AGT_LIMITS_HEIGHT ?? A1_DEFAULT_HEIGHT);
  if (raw === undefined || raw === null || raw === '') return Infinity;
  if (raw === Infinity) return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`AGT_LIMITS_HEIGHT_invalid: ${JSON.stringify(String(raw))} — задано явно, но не целое число в [1, MAX_SAFE_INTEGER] (fail-closed)`);
  }
  return n;
}

export function limitsActive(height, opts = {}) {
  const h = limitsActivationHeight(opts);
  return h !== Infinity && Number.isFinite(height) && height >= h;
}

export function txByteSize(tx) {
  try { return Buffer.byteLength(JSON.stringify(tx), 'utf8'); } catch { return 512; }
}

export function blockByteSize(block) {
  try { return Buffer.byteLength(JSON.stringify({ header: block.header, txs: block.txs }), 'utf8'); } catch { return BLOCK_MAX_BYTES + 1; }
}

export function mempoolByteSize(mempool) {
  let s = 0;
  for (const t of mempool || []) s += txByteSize(t) + 1;
  return s;
}

// Тариф вытеснения: fee/size. Комиссий в протоколе пока нет (fee отсутствует = 0),
// поэтому при равенстве — старше вытесняется первым (FIFO по ts/nonce-приёму).
export function txFeeRate(tx) {
  const fee = Number(tx?.fee) || 0;
  if (!(fee > 0)) return 0;
  return fee / Math.max(1, txByteSize(tx));
}

// ===== A2: P0-дополнение (этап A2, высота 64 000) =====
// 1) time_too_far: верхняя граница времени (защита от time-warp);
// 2) coinbase_immature: зрелость награды 100 блоков;
// 3) emission_overflow: накопленная эмиссия не выше MAX_SUPPLY.
export const MAX_FUTURE_DRIFT_SEC = 7200; // 2 часа запаса на расхождение часов

export const COINBASE_MATURITY = 100;     // награду нельзя тратить 100 блоков (~6,7 ч при 240 с)
export const A2_DEFAULT_HEIGHT = 64_000;

export function p0ExtraActivationHeight(opts = {}) {
  const raw = opts.p0ExtraHeight !== undefined ? opts.p0ExtraHeight : (process.env.AGT_P0EXTRA_HEIGHT ?? A2_DEFAULT_HEIGHT);
  if (raw === undefined || raw === null || raw === '') return Infinity;
  if (raw === Infinity) return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`AGT_P0EXTRA_HEIGHT_invalid: ${JSON.stringify(String(raw))} — задано явно, но не целое число в [1, MAX_SAFE_INTEGER] (fail-closed)`);
  }
  return n;
}

export function p0ExtraActive(height, opts = {}) {
  const h = p0ExtraActivationHeight(opts);
  return h !== Infinity && Number.isFinite(height) && height >= h;
}

// Верхняя граница метки блока: медиана 11 предыдущих + 2 часа.
export function maxBlockTimestamp(chain) {
  return medianTimePast(chain || []) + MAX_FUTURE_DRIFT_SEC;
}

// Незрелая часть баланса адреса: сумма coinbase-выплат последних COINBASE_MATURITY
// блоков префикса (высота блока CB > height - 100). Сканируем только хвост.
export function coinbaseImmatureOf(chain, address, height) {
  if (!address || !Array.isArray(chain) || !chain.length) return 0n;
  const floor = height - COINBASE_MATURITY;
  let sum = 0n;
  const scaleUp = 10n ** (REPLAY_SCALE_EXP - 9n);
  for (let i = chain.length - 1; i >= 0; i--) {
    const blk = chain[i];
    if (!blk || blk.height <= floor) break;
    for (const tx of blk.txs || []) {
      if (tx && tx.from === 'COINBASE' && tx.to === address) {
        try { sum += unitsOfAmountBigInt(tx.amount) * scaleUp; } catch {}
      }
    }
  }
  return sum;
}

// Аналитическая накопленная эмиссия Σ blockReward(i), i=1..h (генезис 0 исключён).
// Граница эр точная: блок i платит эру floor(i/HALVING_INTERVAL), поэтому эра 0
// покрывает высоты 1..209999 (генезис не платит), эра e≥1 — e*210000..(e+1)*210000-1.
export function mintedSupplyAt(height) {
  const H = Math.max(0, Math.floor(Number(height) || 0));
  if (H <= 0) return 0;
  let total = 0;
  for (let era = 0; era <= 64; era++) {
    const lo = era === 0 ? 1 : era * HALVING_INTERVAL;
    const hi = (era + 1) * HALVING_INTERVAL - 1;
    if (lo > H) break;
    const take = Math.min(H, hi) - lo + 1;
    // Та же усечённая до магента награда, что платит blockReward — иначе float
    // с эры 11 считает дробные половины магента, которых цепь никогда не печатает.
    const rewardU = era >= 63 ? 0n : ((BigInt(BASE_REWARD) * 1_000_000_000n) >> BigInt(era));
    total += (Number(rewardU) / 1e9) * take;
  }
  return total;
}

// Тот же инвариант в целых магент-юнитах (BigInt): награда эры усекается до магента
// (консенсус требует magent-точности каждой выплаты), сумма точна при любых эрах.
export function mintedMagentAt(height) {
  const H = Math.max(0, Math.floor(Number(height) || 0));
  if (H <= 0) return 0n;
  const per = BASE_REWARD * 1_000_000_000; // 50 AGT в магентах — целое
  let total = 0n;
  for (let era = 0; era <= 64; era++) {
    const lo = era === 0 ? 1 : era * HALVING_INTERVAL;
    const hi = (era + 1) * HALVING_INTERVAL - 1;
    if (lo > H) break;
    const take = BigInt(Math.min(H, hi) - lo + 1);
    const rewardU = era >= 63 ? 0n : (BigInt(per) >> BigInt(era)); // floor(50e9 / 2^era)
    total += take * rewardU;
  }
  return total;
}

// Целочисленный учёт для отображения: BigInt-юниты → точная decimal-строка без float.
// units: BigInt в масштабе 10^decimals (по умолчанию магент 1e9). Хвост нулей режется,
// целое остаётся целым: 50000000000n → '50', а не '50.000000000'.
export function formatUnits(units, decimals = 9) {
  const u = typeof units === 'bigint' ? units : BigInt(units);
  const neg = u < 0n;
  const a = neg ? -u : u;
  const base = 10n ** BigInt(decimals);
  const i = a / base;
  const f = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + i.toString() + (f ? '.' + f : '');
}

// Баланс-юниты (REPLAY-масштаб 1e19) → точная строка AGT.
export function replayUnitsToAgt(units) {
  return formatUnits(typeof units === 'bigint' ? units : BigInt(units), Number(REPLAY_SCALE_EXP));
}

// Асинхронный PoW-слайс: та же проверка headerMeetsPow, но event loop отдаётся
// наружу каждые yieldEvery нонсов — /mine и /life больше не голодают (~0,3%
// клиентских абортов по 30-с таймауту на замерах). Синхронный цикл в core.mjs
// (mineOnce) сохранён для тестов/тонких путей; серверный путь — только этот.
export async function mineSliceAsync(header, maxNonces, yieldEvery = 20_000, opts = {}) {
  const signal = opts && typeof opts === 'object' ? opts.signal : undefined;
  const failIfAborted = () => {
    if (signal && signal.aborted) {
      const e = new Error('mining_aborted');
      e.name = 'AbortError';
      throw e;
    }
  };
  let h = null;
  let tried = 0;
  const total = Math.max(0, Math.floor(Number(maxNonces) || 0));
  const ye = Math.max(1, Math.floor(Number(yieldEvery) || 20000));
  failIfAborted();
  while (tried < total) {
    const chunk = Math.min(ye, total - tried);
    for (let i = 0; i < chunk; i++) {
      h = computeBlockHash(header);
      if (headerMeetsPow(h, header)) return { found: true, hash: h, tried: tried + i + 1 };
      header.nonce++;
    }
    tried += chunk;
    failIfAborted();
    await new Promise(r => setImmediate(r)); // отдать event loop: /info//life/tx живут
  }
  return { found: false, hash: h, tried };
}

// Генезис-данные из внешнего диска (уважаем первоисточник):
// d:/BlackLegion/config/generated/genesis.json
export const GENESIS_PARAMS = {
  version: 1,
  timestamp: 1734186400, // из genesis.json BlackLegion (Dec 14 2025)
  prev_hash: '0'.repeat(64),
  // tribute: merkle root Bitcoin genesis tx (из genesis_test.cpp CryptoLab)
  seed_message: 'The Times 03/Jan/2009 Chancellor on brink of second bailout for banks',
  chain_id: networkChainId(),
  // Каноническая сложность генезиса: раньше брали INITIAL_DIFFICULTY_BITS, но
  // её меняли по ходу жизни проекта → у нод получились РАЗНЫЕ генезисы и P2P-sync
  // отказывался приравнивать сети (genesisHash mismatch). Пиннинг должен совпадать
  // с генезисом основной сети (14 бит на 2026-10-14).
  difficulty_bits: 14,
};

// ============ Математика хеширования ============
export function sha256d(data) {
  const h1 = crypto.createHash('sha256').update(data).digest();
  return crypto.createHash('sha256').update(h1).digest('hex');
}

function leadingZeroBits(hexHash) {
  let bits = 0;
  for (const ch of hexHash) {
    const v = parseInt(ch, 16);
    if (v === 0) { bits += 4; continue; }
    // считаем старшие нули полубайта
    if (v < 2) bits += 3; else if (v < 4) bits += 2; else if (v < 8) bits += 1;
    break;
  }
  return bits;
}

export function hashMeetsDifficulty(hexHash, difficultyBits) {
  return leadingZeroBits(hexHash) >= difficultyBits;
}

// ===== MINING-V2: точная (дробная) сложность =====
// Биты — грубая шкала с шагом ×2, поэтому ретарджет «прыгает» 24↔25, а средний блок
// уходит от цели на 20-25 %. Храним точную цель — 256-битное число, как nBits в Bitcoin.
// Арифметика на нативном BigInt: внешняя библиотека не нужна, новых зависимостей нет.
const TARGET_HEX_LEN = 64;
const TARGET_SCALE_BITS = 32;
const TARGET_SCALE = 1n << BigInt(TARGET_SCALE_BITS);

export function targetToHex(target) {
  const t = typeof target === 'bigint' ? target : BigInt(target);
  if (t <= 0n) return '0'.repeat(TARGET_HEX_LEN);
  const hex = t.toString(16);
  return hex.length >= TARGET_HEX_LEN ? hex.slice(-TARGET_HEX_LEN) : hex.padStart(TARGET_HEX_LEN, '0');
}

export function targetFromHex(hex) {
  return BigInt('0x' + String(hex));
}

/** Канонический вид цели: ровно 64 символа lowercase hex. */
export function isTargetHex(v) {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
}

/** Цель из сложности в битах (bits может быть дробной: 24.6 → 2^231.4). */
export function targetFromBits(bits) {
  const b = Number(bits);
  if (!Number.isFinite(b)) return (1n << 256n) - 1n;
  if (b <= 0) return (1n << 256n) - 1n;
  const whole = Math.floor(b);
  const frac = b - whole; // 0..1
  const base = 1n << BigInt(Math.max(0, 256 - whole));
  // 2^(256-b) = 2^(256-whole) / 2^frac — деление через фиксированную точку 2^-32
  const div = BigInt(Math.round(Math.pow(2, frac) * Number(TARGET_SCALE)));
  return (base * TARGET_SCALE) / div;
}

/** Обратный перевод — только для отображения и логов. */
export function targetToBits(targetHex) {
  const t = typeof targetHex === 'bigint' ? targetHex : targetFromHex(targetHex);
  if (t <= 0n) return 256;
  const hex = t.toString(16);
  const take = Math.min(15, hex.length);
  const top = Number(BigInt('0x' + hex.slice(0, take)));
  return 256 - (Math.log2(top) + (hex.length - take) * 4);
}

// Сравнение hex-строк: 64 символа lowercase → лексикографический порядок совпадает
// с числовым, и это дешевле, чем BigInt в горячем цикле перебора nonce.
export function hashMeetsTarget(hexHash, targetHex) {
  if (typeof hexHash !== 'string' || hexHash.length !== 64) return false;
  if (!isTargetHex(targetHex)) return false;
  return hexHash.toLowerCase() < targetHex;
}

/** Единая проверка PoW блока: v2 — точная цель, legacy — целые биты. */
export function headerMeetsPow(hexHash, header) {
  if (header && isTargetHex(header.target)) return hashMeetsTarget(hexHash, header.target);
  return hashMeetsDifficulty(hexHash, header?.difficultyBits);
}

/** Сколько хешей в среднем требуется на блок: 2^bits или 2^256/target. */
export function blockHashes(header) {
  if (header && isTargetHex(header.target)) {
    const t = targetFromHex(header.target);
    if (t > 0n) return Math.pow(2, 256) / Number(t);
  }
  return Math.pow(2, Number(header?.difficultyBits ?? 0));
}

// Ретарджет на точной цели: newTarget = prevTarget × actual/expected, клапан ×2^step.
// Выше цели (медленнее) — цель растёт (легче), ниже (быстрее) — падает (сложнее).
export function retargetTargetV2(prevTargetHex, actualTimeSec, expectedTimeSec) {
  if (!isTargetHex(prevTargetHex)) return prevTargetHex;
  if (!Number.isFinite(actualTimeSec) || !(expectedTimeSec > 0)) return prevTargetHex;
  const prev = targetFromHex(prevTargetHex);
  if (prev <= 0n) return prevTargetHex;
  const actual = BigInt(Math.max(1, Math.round(actualTimeSec * 1e6)));
  const expected = BigInt(Math.max(1, Math.round(expectedTimeSec * 1e6)));
  let next = (prev * actual) / expected;
  const step = BigInt(1 << MINING_V2.maxStepBits);
  const heaviest = prev / step;
  const lightest = prev * step;
  if (next < heaviest) next = heaviest;
  if (next > lightest) next = lightest;
  const heaviestAllowed = targetFromBits(MINING_V2.maxDifficultyBits); // потолок сложности
  const lightestAllowed = targetFromBits(MIN_DIFFICULTY_BITS);          // пол сложности
  if (next < heaviestAllowed) next = heaviestAllowed;
  if (next > lightestAllowed) next = lightestAllowed;
  if (next <= 0n) next = heaviestAllowed;
  return targetToHex(next);
}

// ============ Блоки ============
export function serializeHeader(header) {
  // каноническая сериализация — любая перестановка полей ломает хеш
  const base = [
    header.version, header.prevHash, header.merkleRoot,
    header.timestamp, header.difficultyBits, header.nonce, header.chainId,
  ].join('|');
  // MINING-V2: точная цель дописывается в конец — легаси-блоки (без поля) хешируются
  // байт-в-байт как раньше, поэтому старые хеши и генезис не меняются.
  return isTargetHex(header.target) ? base + '|' + header.target : base;
}

export function computeBlockHash(header) {
  return sha256d(serializeHeader(header));
}

export function merkleRoot(txs) {
  // попроще, чем Bitcoin: попарный SHA256d по списку txid
  if (txs.length === 0) return '0'.repeat(64);
  let level = txs.map(t => typeof t.txid === 'string' ? t.txid : sha256d(JSON.stringify(t)));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(sha256d(level[i] + (level[i + 1] || level[i])));
    }
    level = next;
  }
  return level[0];
}

// Награда эры в целых магентах (консенсусная единица): floor(50e9 / 2^era).
// С эры 11 (50/2048 = 0.0244140625) float-деление даёт дробь магента — такая
// выплата непредставима (unitsOfAmountBigInt бросает → 'reward_schedule_not_mgnt_exact').
// Усечение повторяет правило выплат: coinbase обязан быть magent-точным.
export function blockRewardMagentUnits(height) {
  const halvings = Math.floor(Number(height) / HALVING_INTERVAL);
  if (!Number.isFinite(halvings) || halvings < 0) throw new Error('bad_height');
  if (halvings >= 63) return 0n;
  return (BigInt(BASE_REWARD) * 1_000_000_000n) >> BigInt(halvings);
}

export function blockReward(height) {
  return Number(blockRewardMagentUnits(height)) / 1e9; // формула halving, усечённая до магента
}

// Ретарджет — формула из Bitcoin, клэмп ×4 /1
export function retarget(prevDifficultyBits, actualTimeSec, expectedTimeSec) {
  // ±1 бит за ретарджет максимум: прежний ×4 дал runaway (14→32) после простоя цепи.
  // Направление задаёт ratio, а длительный простой — отдельно: он требует ОБЛЕГЧЕНия,
  // иначе цепь блокируется без возможности намайнить хоть один блок.
  const ratio = actualTimeSec / expectedTimeSec;
  let d = prevDifficultyBits;
  if (ratio < 0.5) d = prevDifficultyBits + 1;        // блоки шли слишком быстро → усложняем
  else if (ratio > 2) d = prevDifficultyBits - 1;     // слишком медленно → упрощаем
  // защита от застоя: если цепь простаивала втрое дольше окна — аварийный клапан вниз
  if (actualTimeSec > expectedTimeSec * 3) d = prevDifficultyBits - 2;
  const clamped = Math.max(MIN_DIFFICULTY_BITS, Math.min(MAX_DIFFICULTY_BITS, Math.round(d)));
  return clamped;
}

// MINING-V2: ретарджет биткоиновского типа на бит-шкале. Клапан — ±maxStepBits (×4),
// внутри клапана шаг 1 бит: так сеть подтягивается за один-два периода, а не ползёт.
export function retargetV2(prevDifficultyBits, actualTimeSec, expectedTimeSec) {
  if (!Number.isFinite(actualTimeSec) || !(expectedTimeSec > 0)) return prevDifficultyBits;
  const ratio = actualTimeSec / expectedTimeSec;
  const step = MINING_V2.maxStepBits;
  let d = prevDifficultyBits;
  if (ratio < 0.5) d = prevDifficultyBits + step;        // блоки вдвое быстрее цели → ×4
  else if (ratio < 1) d = prevDifficultyBits + 1;         // быстрее цели → +1 бит
  else if (ratio > 2) d = prevDifficultyBits - step;      // вдвое медленнее → ÷4
  else if (ratio > 1) d = prevDifficultyBits - 1;         // медленнее цели → −1 бит
  return Math.max(MIN_DIFFICULTY_BITS, Math.min(MINING_V2.maxDifficultyBits, Math.round(d)));
}

// MTP-11: медиана меток времени последних 11 блоков. Новый блок обязан быть строго
// новее неё — иначе майнер может двигать время назад и обнулять окно ретарджета.
export function medianTimePast(chain) {
  const n = (chain || []).length;
  if (n === 0) return 0;
  const from = Math.max(0, n - MINING_V2.medianTimePast);
  const ts = (chain || []).slice(from, n)
    .map(b => b && b.header ? b.header.timestamp : NaN)
    .filter(t => Number.isFinite(t))
    .sort((a, b) => a - b);
  if (ts.length === 0) return 0;
  return ts[Math.floor(ts.length / 2)];
}

// ============ Кошельки ============
// ed25519: настоящая асимметрия — подпись приватным, проверка публичным.
export function createWallet(label = 'agent') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const pubHash = sha256d(pub);
  const checksum = sha256d(pubHash).slice(0, 8);
  const address = 'AGT' + pubHash.slice(0, 32) + checksum;
  return { label, privKey, pub, pubHash, address, createdAt: Date.now() };
}

export function txDigest(tx) {
  // ТРАНЗАКТИВНО-СОВМЕСТИМАЯ v1: НЕ МЕНЯТЬ СЛУШАЙНО (исторические txid/merkle/подписи завязаны).
  // Известное ограничение (CORE-P0 п.3, ревизия 6270365807): авторизационные поля fromPub,
  // escProof и sig2 НЕ входят в digest — они проверяются адресной привязкой (verifyTransaction /
  // verifySecondSig / verifyEscrowTx), но txid их не закрепляет. Новая каноника ниже: digv=2
  //  активируется ОТДЕЛЬНО, после согласования (docs/CORE-P0-DIGEST-PLAN.md).
  return sha256d(JSON.stringify({ from: tx.from, to: tx.to, amount: tx.amount, nonce: tx.nonce, ts: tx.ts, memo: tx.memo || '' }));
}

// ===== CORE-P0 п.3: версионированный canonical digest АВТОРИЗАЦИОННЫХ полей =====
// v1-поля, подписываемые обычной tx: { from, fromPub, to, amount, nonce, ts, memo }.
// v2 добавляет: escProof (эскроу-расходы полностью связаны с контентом), sig2Sig
// (авторизация казны — в digest первичной подписи не попадает, подписывается отдельно),
// и сортировку ключей для каноничности. Диапазон: tx.digestVersion? = 2 (v1 = отсутствие).
export const TX_DIGEST_VERSION = 2;

export function canonicalAuthPayload(tx, version = tx.digestVersion === 2 ? 2 : 1) {
  if (version !== 1 && version !== 2) throw new Error('tx_digest_version_unsupported:' + JSON.stringify(version));
  if (version === 1) {
    // ЛЕГАСИ v1: точная историческая семантика, не меняется.
    const amountUnits = (() => { const u = Math.round(Number(tx.amount) * 1e9); if (!Number.isFinite(u) || u <= 0 || Math.abs(Number(tx.amount) * 1e9 - u) !== 0) throw new Error('tx_amount_not_mgnt_exact'); return u; })();
    return stableStringify({ from: tx.from, fromPub: tx.fromPub, to: tx.to, amountUnits, nonce: tx.nonce, ts: tx.ts, memo: tx.memo || '' });
  }
  // C-7 (6272239263): SIGNING payload v2 — авторизационные поля + привязки контекста.
  // В payload НЕ входят txid/tx.signature/tx.sig2 (циклическая зависимость запрещена).
  // МЕНЯЮТ digest: chainId (network pin), fromPub, escProof целиком, sig2Pub (кто второй
  // подписант), наличие второй подписи (sig2Present флаг — сама sig2-подпись не входит,
  // она подписывает ЭТОТ же payload: любой её tamper меняет final txid, не payload).
  const amountUnits = unitsOfAmountBigInt(tx.amount);
  const payload = {
    domain: 'agt.tx.sign.v2',
    digv: 2,
    chainId: tx.chainId ?? networkChainId(),
    from: tx.from,
    fromPub: tx.fromPub,
    to: tx.to,
    amountUnits: String(amountUnits),
    nonce: tx.nonce,
    ts: tx.ts,
    memo: tx.memo || '',
    escProof: tx.escProof ? JSON.parse(stableStringify(tx.escProof)) : null,
    sig2Pub: tx.sig2Pub ?? null,
    // sig2Present определяется по НАЛИЧИЮ sig2Pub (pubkey второго подписанта): подписант
    // заранее знает, что будет вторая подпись; сама sig2-подпись приходит ПОСЛЕ и не
    // меняет signing-payload (подписывается второй подписью тот же payload).
    sig2Present: tx.sig2Pub ? true : false,
  };
  return stableStringify(payload);
}

// Двх-наустный ключеподписьный stable-sort строк-декор (детерминированный JSON, не для
//-human-reading). Для подписи: подписывающий/проверяющий строят ОДНУ И ТУ ЖЕ строку.
export function stableStringify(x) {
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return '[' + x.map(stableStringify).join(',') + ']';
  const entries = Object.entries(x).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableStringify(v)).join(',') + '}';
}

// C-7: SIGNING digest v2 — канонические авторизационные поля + контекст (без txid/tx.signature/tx.sig2).
export function txSigningDigestV2(tx) {
  return sha256d(canonicalAuthPayload(tx, 2));
}

// C-7: FINAL transaction ID v2 = полный подписанный envelope: всё, что подписано
// (+ сами подписи bytes, БЕЗ самой txid). МЕНЯЕТСЯ tamper'ом либо основного подписанта
// (tx.signature), либо второй (tx.sig2), либо их pubkey'ей — txid связывает ЦЕЛОЕ содержимое.
export function txDigestV2(tx) {
  const envelope = {
    signing: canonicalAuthPayload(tx, 2),
    signature: tx.signature || null,
    sig2: tx.sig2 || null,
  };
  return sha256d(stableStringify(envelope));
}

export function signTransactionV2(tx, privKey) {
  const sig = crypto.sign(null, Buffer.from(txSigningDigestV2(tx), 'hex'), privKey);
  return sig.toString('hex');
}

export function verifyTransactionV2(tx) {
  if (!tx || tx.digestVersion !== 2 || tx.fromPub == null) return false;
  if (addressFromPub(tx.fromPub) !== tx.from) return false;
  // R-01 (6274233515 п.2): network pin — ОЖИДАЕМЫЙ chainId: чужая сеть не проходит
  // (было: подпись верна на любом chainId — «V2 OTHER_NETWORK проходит»)
  if ((tx.chainId ?? networkChainId()) !== networkChainId()) return false;
  try {
    return crypto.verify(null, Buffer.from(txSigningDigestV2(tx), 'hex'), tx.fromPub, Buffer.from(tx.signature || '', 'hex'));
  } catch { return false; }
}

// C-7: вторая подпись казны поверх ТОГО ЖЕ signing payload (как v1 — над digest);
// sig2Pub — авторизованный кого policy.signers. Для подписывающего порядок: сначала
// tx без sig2 (sig2Present=false), потом casual re-sign → подпись такая же.
export function verifySecondSigV2(tx, policy, addressOf = addressFromPub) {
  if (!policy || !policy.treasury || tx.from !== policy.treasury) return true;
  if (tx.digestVersion !== 2) return true; // v1 tx — политика не рассматривает v2
  if (typeof tx.sig2 !== 'string' || typeof tx.sig2Pub !== 'string' || !tx.sig2 || !tx.sig2Pub) return false;
  const addr = typeof addressOf === 'function' ? addressOf(tx.sig2Pub) : null;
  if (!addr || !(policy.signers || []).includes(addr)) return false;
  if (tx.sig2Pub === tx.fromPub) return false;
  try {
    return crypto.verify(null, Buffer.from(txSigningDigestV2(tx), 'hex'), tx.sig2Pub, Buffer.from(tx.sig2, 'hex'));
  } catch { return false; }
}

// AGT-адрес из публичного ключа (SPKI PEM) — зеркалит createWallet; нужен для
// проверки второй подписи казны (sig2Pub должен разворачиваться в-approved signer)
export function addressFromPub(pub) {
  const pubHash = sha256d(pub);
  const checksum = sha256d(pubHash).slice(0, 8);
  return 'AGT' + pubHash.slice(0, 32) + checksum;
}

// Браузерная адресная схема (create-wallet, agt-tx, слова): адрес считается от
// СЫРЫХ 32 байт ключа, а не от текста PEM. Канон формулы — здесь (консенсус),
// agent-identity.mjs и site/js/agt-tx.mjs обязаны совпадать (покрыто тестами).
// Поддержка сырого fromPub в verifyTransaction — строго расширяющая: все ранее
// валидные tx идут прежним PEM-путём без изменений.
// Единый резолвер адреса из публичного ключа: сырой 32-байтный hex или SPKI PEM.
// Раньше эскроу-контур звал addressFromPub напрямую и на «сыром» ключе получал
// неверный адрес => escrow_open_pub_mismatch/worker_pub_mismatch и запертые деньги.
export function addressOfPub(pub) {
  if (isRawPubHex(pub)) return addressFromRawPub(pub);
  return addressFromPub(pub);
}
const RAW_PUB_HEX_RE = /^[0-9a-fA-F]{64}$/;
export function isRawPubHex(s) {
  return typeof s === 'string' && RAW_PUB_HEX_RE.test(s);
}
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export function rawPubKeyObject(pubHex) {
  if (!isRawPubHex(pubHex)) throw new Error('invalid_public_key');
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubHex, 'hex')]), format: 'der', type: 'spki' });
}
export function addressFromRawPub(pubHex) {
  if (!isRawPubHex(pubHex)) throw new Error('invalid_public_key');
  const raw = Buffer.from(pubHex.toLowerCase(), 'hex');
  const h = (x) => crypto.createHash('sha256').update(x).digest();
  const hBytes = h(h(raw));
  return 'AGT' + hBytes.toString('hex').slice(0, 32) + h(h(hBytes)).toString('hex').slice(0, 8);
}

// ==== AGIP-4 (шаг 12): мультисиг казны 2-of-3 ====
// tx от активной казны требует вторую подпись от одного из policy.signers:
// tx.sig2 (hex ed25519 над тем же digest) + tx.sig2Pub; sig2Pub должен разворачиваться
// в адрес одного из доверенных (add желания: ключ казны через fromPub уже учтён как 1-й подписант)
// policy = { treasury, signers:[addr2,addr3], requires:2 } | null; policy=null → ничего не требует.
export function verifySecondSig(tx, policy, addressOf = addressFromPub) {
  if (!policy || !policy.treasury || tx.from !== policy.treasury) return true; // не казна — проверка не применяется
  if (typeof tx.sig2 !== 'string' || typeof tx.sig2Pub !== 'string' || !tx.sig2 || !tx.sig2Pub) return false;
  // sig2Pub в сыром hex: привязка по браузерной схеме, ключ из DER (как verifyTransaction).
  if (isRawPubHex(tx.sig2Pub)) {
    // Второй подписант — НЕ казна: требуется только вхождение в allowlist политики.
    if (!(policy.signers || []).includes(addressFromRawPub(tx.sig2Pub))) return false; // подписант не из доверенных
    if (tx.sig2Pub === tx.fromPub) return false;                        // два разных ключа (2-of-3, не «двойной клик»)
    try {
      return crypto.verify(null, Buffer.from(txDigest(tx), 'hex'), rawPubKeyObject(tx.sig2Pub), Buffer.from(tx.sig2, 'hex'));
    } catch { return false; }
  }
  const addr = typeof addressOf === 'function' ? addressOf(tx.sig2Pub) : null;
  if (!addr || !(policy.signers || []).includes(addr)) return false;  // подписант не из доверенных
  if (tx.sig2Pub === tx.fromPub) return false;                        // два разных ключа (2-of-3, не «двойной клик»)
  try {
    return crypto.verify(null, Buffer.from(txDigest(tx), 'hex'), tx.sig2Pub, Buffer.from(tx.sig2, 'hex'));
  } catch { return false; }
}

export function signTransaction(tx, privKey) {
  const sig = crypto.sign(null, Buffer.from(txDigest(tx), 'hex'), privKey);
  return sig.toString('hex');
}

export function verifyTransaction(tx) {
  if (!tx.signature || !tx.from || !tx.fromPub) return false;
  if (typeof tx.from !== 'string' || typeof tx.fromPub !== 'string' || typeof tx.signature !== 'string') return false;
  // P0-1 (аудит AUDIT-20261018-01, воспроизведено): подпись проверялась переданным
  // fromPub БЕЗ свертки адреса — чужим ключом можно подписать расход с ЧУЖОГО адреса.
  // Теперь ДО crypto.verify требуем строгой адресной привязки anchored к канонической
  // addressFromPub(). Исключений для обычных tx нет; эскроу-адрес проверяет verifyEscrowTx.
  let verifyKey = tx.fromPub;
  if (isRawPubHex(tx.fromPub)) {
    // Сырой fromPub: привязка по браузерной схеме, ключ собираем из DER.
    if (addressFromRawPub(tx.fromPub) !== tx.from) return false;
    try { verifyKey = rawPubKeyObject(tx.fromPub); } catch { return false; }
  } else if (addressFromPub(tx.fromPub) !== tx.from) return false;
  try {
    return crypto.verify(null, Buffer.from(txDigest(tx), 'hex'), verifyKey, Buffer.from(tx.signature, 'hex'));
  } catch { return false; }
}

// ============ Консенсус: суммарная работа, детерминированная сложность,
// строгая валидация блока против префикса, re-org (best-chain по работе) ============
// Опыт Bitcoin: fork choice НЕ «кто длиннее», а «кто тяжелее» (most cumulative work).
// А опыт атак: чужеродный блок с заниженным difficultyBits (напр. 8 бит вместо 14)
// проходит PoW-проверку против СВОЕЙ заявленной сложности → надо сверять bits
// с детерминированным правилом ретарджета, который выводим из одних заголовков.

// Работа блока: экспонента от сложности. Минбиты = MIN_DIFFICULTY_BITS (нулевая:
// 2^0 = 1). Строже — как в Bitcoin target^-1, но для нашей бит-шкалы хватает.
export function blockWork(headerOrBits) {
  // v2-блок несёт точную цель → работа = 2^256/target; легаси — 2^bits.
  const hashes = (headerOrBits && typeof headerOrBits === 'object')
    ? blockHashes(headerOrBits)
    : Math.pow(2, Number(headerOrBits ?? 0));
  return Math.max(1, hashes / Math.pow(2, MIN_DIFFICULTY_BITS));
}
export function chainWork(blocks) {
  return (blocks || []).reduce((s, b) => s + blockWork(b?.header ?? {}), 0);
}

// Детерминированная сложность следующего блока (высота = chain.length).
// Главное условие: ЗЕРКАЛИТ nextDifficulty() внутри Blockchain так, чтобы
// честная цепь, намайненная нодой, всегда проходила эту проверку.
export function expectedDifficultyBits(chain) {
  const n = (chain || []).length;
  if (n === 0) return (GENESIS_PARAMS.difficulty_bits ?? GENESIS_PARAMS.difficultyBits); // генезис — 14 бит (пиннинг, ключ snake из.BlackLegion genesis.json)
  if (n === 1) return (chain[0]?.header?.difficultyBits || (GENESIS_PARAMS.difficulty_bits ?? INITIAL_DIFFICULTY_BITS)); // после генезиса продолжаем битами генезиса своей же цепи (пинирование legacy-цепей это живьём требует)
  const tip = chain[n - 1];
  // MINING-V2: на самой высоте порога сложность задаётся константой, а не наследуется
  // от допереходной цепи — иначе переход с 14 бит на цель занимает ~12 000 блоков.
  if (miningV2Height() === n) return MINING_V2.startDifficultyBits;
  const v2 = miningV2Active(n);
  const interval = v2 ? MINING_V2.retargetInterval : RETARGET_INTERVAL;
  if (n % interval !== 0) return tip.header.difficultyBits;
  // Окно никогда не уходит в допереходную историю: иначе первый ретарджет посчитает
  // 2016 старых 30-секундных блоков и обвалит сложность в пол.
  const floorIdx = v2 ? Math.max(miningV2Height(), n - interval) : n - interval;
  const anchor = chain[floorIdx];
  if (!anchor || floorIdx >= n) return tip.header.difficultyBits;
  if (v2) {
    // интервалов между anchor (высота floorIdx) и новым блоком (высота n) — на один
    // меньше разницы высот: считаем по ним, чтобы «ровно по цели» давало ratio ровно 1
    const intervals = n - 1 - floorIdx;
    if (intervals < 1) return tip.header.difficultyBits;
    return retargetV2(tip.header.difficultyBits, tip.header.timestamp - anchor.header.timestamp, intervals * MINING_V2.blockIntervalSec);
  }
  return retarget(tip.header.difficultyBits, tip.header.timestamp - anchor.header.timestamp, interval * BLOCK_INTERVAL_SEC);
}

// MINING-V2: точная цель следующего блока. Зеркалит nextTarget() внутри Blockchain.
// До порога точной цели нет (null) — там действуют целые биты.
export function expectedTarget(chain) {
  const n = (chain || []).length;
  if (!miningV2Active(n)) return null;
  if (miningV2Height() === n) return targetToHex(targetFromBits(MINING_V2.startDifficultyBits));
  const tip = chain[n - 1];
  if (!tip) return null;
  if (n % MINING_V2.retargetInterval !== 0) return isTargetHex(tip.header?.target) ? tip.header.target : null;
  const floorIdx = Math.max(miningV2Height(), n - MINING_V2.retargetInterval);
  const anchor = chain[floorIdx];
  const intervals = n - 1 - floorIdx;
  if (!anchor || intervals < 1) return isTargetHex(tip.header?.target) ? tip.header.target : null;
  if (!isTargetHex(tip.header?.target)) return null;
  return retargetTargetV2(tip.header.target, tip.header.timestamp - anchor.header.timestamp, intervals * MINING_V2.blockIntervalSec);
}

// ===== CORE-P0 (LEDGER-20261018-01, аудит 2026-10-18, task CORE-P0) =====
// Единый детерминированный набор доп. правил консенсуса, применяемых к блокам
// высотой >= порога активации. Порог: opts.activation (явный, для тестов) или
// env AGT_CORE_P0_HEIGHT (по образцу AGT_MGNT_HEIGHT). Пусто/не задано →
// выключено: полное legacy-поведение, никакой несовместимости без явного решения.
// CORE-P0 п.5 (ревизия 6270365807): конфигурация FAIL-CLOSED — ЯВНО заданное
// некорректное значение (дробное, <1, нечисло) НЕ превращается молча в «выключено»,
// а роняет валидацию ошибкой: расхождение правил Constructu между нодами невозможно.
export const SYSTEM_TX_FROMS = new Set(['COINBASE', 'AGENT_REWARD_POOL']);

export function coreP0ActivationHeight(opts = {}) {
  const raw = opts.activation !== undefined ? opts.activation : process.env.AGT_CORE_P0_HEIGHT;
  if (raw === undefined || raw === null || raw === '') return Infinity;
  if (raw === Infinity) return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`AGT_CORE_P0_HEIGHT_invalid: ${JSON.stringify(String(raw))} — задано явно, но не целое число в [1, MAX_SAFE_INTEGER] (fail-closed: правило НЕ отключается молча, п.5+C-8)`);
  }
  return n;
}

// Единая арифметика tx-влияния на балансы (balancesOf, последовательный replay
// блоков, Blockchain.balances). COINBASE только зачисляет (эмиссия), остальное
// списывает. Одна функция = одна бухгалтерия, ноль расхождений между путями.
export function applyTxToBalances(b, tx) {
  if (!tx) return;
  if (tx.from && tx.from !== 'COINBASE') b[tx.from] = (b[tx.from] || 0) - tx.amount;
  if (tx.to) b[tx.to] = (b[tx.to] || 0) + tx.amount;
}
export function balancesOf(chain) {
  const b = {};
  for (const blk of chain || []) for (const tx of blk.txs || []) applyTxToBalances(b, tx);
  return b;
}
function chainTxidsOf(chain) {
  const s = new Set();
  for (const blk of chain || []) for (const t of (blk.txs || [])) if (t && t.txid) s.add(t.txid);
  return s;
}
// CORE-P0 п.4 (ревизия 6270365807): ключи (from|nonce) ПОЛНОГО префикса — проверка
// не только внутри блока, но и против всей уже-цепной истории (anti replay-nonce).
export function chainNonceKeysOf(chain) {
  const s = new Set();
  for (const blk of chain || []) for (const t of (blk.txs || [])) if (t && t.from) s.add(String(t.from) + '|' + String(t.nonce));
  return s;
}
// C-6 ФИНАЛ: точная бухгалтерия в REPLAY-юнитах (BigInt, масштаб REPLAY_SCALE_EXP).
// Источник истины — САМИ tx (их decimal-записи), НЕ float-снимок balancesOf: сумма
// float-ов может потребовать больше знаков, чем любой из tx (например, 1.08e-19 шум
// суммирования на ESCROW-* → String() даёт 20+ dec, непредставимое в масштабе).
// Per-tx replay — точен всегда: масштаб 19 покрывает ВСЮ immutable-историю
// (доказательство в комментарии на REPLAY_SCALE_EXP). Семантика зеркальна
// applyTxToBalances + правилам unit-пути validateBlockAgainstChain:
// COINBASE только зачисляет, AGENT_REWARD_POOL (legacy-системный) пропускается.
export function applyTxToBalanceUnits(b, tx, scaleExp = REPLAY_SCALE_EXP) {
  if (!tx) return;
  const u = decimalToScaledUnits(tx.amount, scaleExp);
  if (tx.from && tx.from !== 'COINBASE' && tx.from !== 'AGENT_REWARD_POOL') b[tx.from] = (b[tx.from] || 0n) - u;
  if (tx.to) b[tx.to] = (b[tx.to] || 0n) + u;
}
export function chainBalanceUnitsOf(chain, scaleExp = REPLAY_SCALE_EXP) {
  const b = {};
  for (const blk of chain || []) for (const tx of blk.txs || []) applyTxToBalanceUnits(b, tx, scaleExp);
  return b;
}
// Строгая money-арифметика (п.4 + C-6, ревизии 6270365807/6272239263): оперируем точным
// decimal-string → BigInt масштабом магент-юнитов, БЕЗ float-умножения (которое ломало
// законные 15 магент: 0.000000015*1e9 = 14.999999… → «60-точность» артефакты) и БЕЗ
// Number-переполнений (1e7 AGT = 1e16 юнитов — не безопасный float, но валидный BigInt).
// Правило: агNOT exact-decimal строка/common float → бросок tx_amount_not_mgnt_exact;
// история НЕ перезаписывается, checkpoint приводит legacy-балансы к BigInt-масштабу.
export const MGNT_SCALE = 1000000000n; // 1e9 юнитов = 1 AGT

export function unitsOfAmountBigInt(amount) {
  return decimalToScaledUnits(amount, 9n); // магент-масштаб 1e-9 AGT
}

// Универсальный точный decimal→BigInt конвертер: значение интерпретируется по своей
// КОРРЕКТНОЙ decimal-записи (для double это String(x) — короткая round-trip запись,
// возвращающая исходные decimal цифры). НЕ СПРАШИВАЕМ float-умножения: 0.000000015*1e9
// давало 14.999999… (C-6, законные 15 магент отвергались); 1e7 давало unsafe Number.
// scaleExp: сколько десятичных знаков покрывает масштаб (9 — магент, 19 — checkpoint/replay).
// МАСШТАБ 19 — ДОКАЗАННО полный replay живой цепи: повторный replay всех 10924 блоков / 16260 tx
// data/chain.json через decimalToScaledUnits(x, 19) → 0 непредставимых, 0 овердрафтов,
// supply = 546150.0000000000000000000 AGT точно (19 dec, float-артефакты вида
// 0.0012000000000000001 и legacy 90.72999999999945 сохраняются ЦЕЛИКОМ). Масштаб 18
// спотыкался на 146 float-артефактах (19 dec); 19 закрывает ВСЮ immutable-историю без
// округлений/сжиганий/переводов остатков (C-6, 6272239263).
export const REPLAY_SCALE_EXP = 19n;
export function decimalToScaledUnits(amount, scaleExp) {
  let s;
  if (typeof amount === 'string') s = amount.trim();
  else {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) throw new Error('value_not_positive_or_finite');
    s = String(amount);
  }
  if (s.startsWith('-')) throw new Error('value_not_positive_or_finite');
  // Экспоненциальная форма '1e20' / '2E3' → разворачиваем в точный обычный decimal.
  // R-01/6274233515 п.1: ПРЕЖНЯЯ математика ломала положительную экспоненту ('1e20'@0
  // давало 1e19, '2.5e3'@0 давало 25): repeat(shift - digits.length) сдвигает точку
  // на «минус длина мантиссы» и деление по length вместо исходной позиции десяточной
  // точки. Заново: value = D × 10^K, K = E - F (F = длина дробной части), точка
  // двигается на K позиций от КОНЦА целой части мантиссы, стартовые нули снимаются
  // ПОСЛЕ позиционирования (иначе 0.12e3 → '12'+'0' влезал лишний ноль).
  const em = s.match(/^(\d+)(?:\.([0-9]+))?e([-+]?\d+)$/i);
  if (em) {
    const D = em[1] + (em[2] || '');        // непозиционный цифровой мантиссы
    const F = (em[2] || '').length;        // сколько знаков было дробными
    const K = parseInt(em[3], 10) - F;      // точка двигается на K
    let intStr, fracStr;
    if (K >= 0) { intStr = D + '0'.repeat(K); fracStr = ''; }
    else {
      const cut = D.length + K;            // точная позиция точки внутри D
      if (cut > 0) { intStr = D.slice(0, cut); fracStr = D.slice(cut); }
      else { intStr = '0'; fracStr = '0'.repeat(-cut) + D; }
    }
    intStr = intStr.replace(/^0+(?=\d)/, '');
    s = intStr + (fracStr ? '.' + fracStr : '');
  }
  const maxFrac = Number(scaleExp);
  const dm = s.match(/^\d+(?:\.\d+)?$/);
  if (!dm) throw new Error('value_not_decimal');
  const [i, f = ''] = s.split('.');
  if (f.length > maxFrac) throw new Error(`value_exceeds_scale_${maxFrac}`);
  const units = BigInt(i) * 10n ** scaleExp + BigInt((f + '0'.repeat(maxFrac)).slice(0, maxFrac));
  return units;
}

// Обратная совместимость старого API (легаси-путь): тоже без float-умножения —
// строка → BigInt → Number (допустимо для малых значений интерфейса;консенсус использует *_BigInt).
export function unitsOfAmount(amount) {
  const u = unitsOfAmountBigInt(amount);
  if (u > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('tx_amount_not_safe_number');
  return Number(u);
}

// ===== MINER-GUARD + TWIN-SWEEP (LEDGER-20261018-01: « Moyens двойника», MINER-GUARD/OPS-TEST) =====
// Канонический адрес = AGT + 40 hex (43 символа) и всегда выводится из pubkey
// (addressFromPub). Адрес любой другой формы (напр. «двойник» казны из опечатки
// run-miner.cmd — 42 символа, h66…h609, 278 coinbase × 50 = 13 900 AGT, исходящих 0)
// НЕ может быть адресом никакого ключа, поэтому навсегда несопровождаем тратами.
export const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
export function isCanonicalAddress(a) { return typeof a === 'string' && ADDRESS_RE.test(a); }


// Строгая валидация блока, продолжающего chain на высоте chain.length.
// Возвращает null если блок валиден, иначе строку-причину отказа.
// Проверяет: высоту, prevHash, hash, PoW, ПРАВИЛО СЛОЖНОСТИ, merkle,
// coinbase (наличие + без инфляции мимо blockReward).
// При активации CORE-P0 (block.height >= порога) ДОБАВЛЯЕТ:
//  · chainId заголовка === CHAIN_ID;
//  · РОВНО ОДИН coinbase (двойной coinbase = эмиссия мимо blockReward закрывается);
//  · coinbase с каноническим txid (txid === txDigest);
//  · канонический txid КАЖДОЙ tx — merkleRoot привязан к содержимому (digest),
//    а не к переданному id;
//  · запрет произвольных системных расходов (AGENT_REWARD_POOL c "from");
//  · конечные положительные суммы;
//  · replay-защиту: txid уже в цепи и повтор txid/(from,nonce) внутри блока;
//  · ПОСЛЕДОВАТЕЛЬНУЮ бухгалтерию: баланс отправителя не уходит в минус
//    ни на одном шаге внутри блока (double-spend в одном блоке невозможен).
// AGT_ASSUME_VALID_HEIGHT=N: тела блоков ниже N считаются доверенными (по аналогии с
// bitcoin assumevalid). Нужно, чтобы свежая нода могла догнать легаси-историю: у ранних
// блоков merkle-корни и txid посчитаны старыми правилами и невосстанавливаемы из
// отдаваемых данных (см. docs/SITE-ASSISTANT-01.md и инструкцию по ноде). Заголовок
// такой высоты всё равно проверяется: prevHash, hash, PoW. Значение читается из
// opts.assumeValidHeight или из env; невалидное значение — fail-closed (ошибка, а не
// «доверяем всему»).
export function assumeValidHeight(opts = {}) {
  const raw = opts.assumeValidHeight !== undefined ? opts.assumeValidHeight : process.env.AGT_ASSUME_VALID_HEIGHT;
  if (raw === undefined || raw === null || raw === '') return Infinity;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`AGT_ASSUME_VALID_HEIGHT_invalid: ${JSON.stringify(String(raw))} — ожидается целое >= 1`);
  }
  return n;
}

export function validateBlockAgainstChain(block, chain, opts = {}) {
  if (!block || !block.header || !Array.isArray(block.txs)) return 'bad_block_shape';
  if (typeof block.height !== 'number' || block.height !== chain.length) return 'height_mismatch';
  if (block.height === 0) return 'genesis_redefined'; // генезис не принимается по сети
  const prev = chain[chain.length - 1];
  if (!prev || block.header.prevHash !== prev.hash) return 'prevHash_mismatch';
  if (computeBlockHash(block.header) !== block.hash) return 'hash_mismatch';
  const v2Block = miningV2Active(block.height);
  if (v2Block) {
    // MINING-V2: PoW сверяется с точной целью блока, а не с целыми битами.
    if (!isTargetHex(block.header.target)) return 'target_missing';
    if (!hashMeetsTarget(block.hash, block.header.target)) return 'pow_fail';
  } else if (!hashMeetsDifficulty(block.hash, block.header.difficultyBits)) return 'pow_fail';
  // AGT_ASSUME_VALID_HEIGHT: ниже порога тело блока не перепроверяется — только
  // заголовок выше (prevHash/hash/PoW). Это opt-in доверие к легаси-истории, а не
  // ослабление консенсуса для новых блоков: начиная с порога валидация полная.
  const assumed = assumeValidHeight(opts);
  if (assumed !== Infinity && block.height < assumed) return null;
  if (v2Block) {
    if (block.header.target !== expectedTarget(chain)) return 'difficulty_rule_violation';
  } else if (block.header.difficultyBits !== expectedDifficultyBits(chain)) return 'difficulty_rule_violation';
  // MINING-V2 (MTP-11): с порога метка времени блока обязана быть строго новее медианы
  // 11 предыдущих. Правило только для новых блоков — до порога поведение прежнее.
  if (miningV2Active(block.height) && !(block.header.timestamp > medianTimePast(chain))) return 'time_too_old';
  // A1: лимиты размера блока — до порога истории не касаются (байт-в-байт прежняя).
  if (limitsActive(block.height, opts)) {
    if ((block.txs || []).length > BLOCK_MAX_TXS) return 'too_many_txs';
    if (blockByteSize(block) > BLOCK_MAX_BYTES) return 'block_too_big';
  }
  // A2: верхняя граница времени — time-warp мимо ретарджета закрыт.
  if (p0ExtraActive(block.height, opts) && block.header.timestamp > maxBlockTimestamp(chain)) return 'time_too_far';
  if (block.header.merkleRoot !== merkleRoot(block.txs)) return 'merkle_mismatch';
  const act = coreP0ActivationHeight(opts);
  const coreP0 = typeof block.height === 'number' && block.height >= act;
  const v2Act = txDigestV2Activation(opts); // R-01: единый порог digest-версии (fail-closed)
  if (coreP0 && block.header.chainId !== networkChainId()) return 'chainId_mismatch';
  const cbs = (block.txs || []).filter(t => t && t.from === 'COINBASE');
  const allowed = blockReward(block.height);
  const rewardZero = !(Number(allowed) > 0);
  if (cbs.length === 0) {
    // R-01 off-grid/zero-tail policy: при НЕНУЛЕВОЙ награде coinbase обязателен;
    // при НУЛЕВОЙ (off-grid будущие/нулевые хвосты) — отсутствие coinbase корректно,
    // но ТОЛЬКО при активном CORE-P0 (легаси поведение байт-в-байт прежнее).
    if (!rewardZero || !coreP0) return 'coinbase_missing';
  } else {
    if (coreP0 && cbs.length > 1) return 'multiple_coinbase'; // доп. эмиссия мимо blockReward
  }
  const cb = cbs[0] || null;
  if (cb) {
    if (!rewardZero && !(cb.amount > 0)) return 'coinbase_inflation';
    if (coreP0) {
      // R-01 (6274233515 п.6 от раздела rewards): epsilon +1e-9 удалён — точная
      // magent-арифметика: 50.000000001 при награде 50 НЕ проходит (было: проходил).
      // Нулевая награда: coinbase допустим ТОЛЬКО с amount==0 (шаблон майнера),
      // любая эмиссия сверх неё — 'coinbase_inflation'.
      let cbU;
      try { cbU = unitsOfAmountBigInt(cb.amount); } catch { return 'coinbase_amount_not_mgnt_exact'; }
      let allowedU;
      try { allowedU = blockRewardMagentUnits(block.height); } catch { return 'reward_schedule_not_mgnt_exact'; }
      if (rewardZero) { if (!(cbU === 0n)) return 'coinbase_inflation'; }
      else if (!(cb.amount > 0 && cbU <= allowedU)) return 'coinbase_inflation';
    } else {
      if (!(cb.amount > 0 && cb.amount <= allowed + 1e-9)) return 'coinbase_inflation';
    }
  }
  if (coreP0 && cb && (typeof cb.txid !== 'string' || cb.txid !== txDigest(cb))) return 'coinbase_txid_not_canonical';
  // MINER-GUARD: получатель награды обязан быть каноническим адресом (AGT + 40 hex).
  // Именно эта проверка отвергла бы «двойника» казны (42 символа) ещё на h66.
  if (coreP0 && !isCanonicalAddress(cb.to)) return 'coinbase_bad_recipient';
  // replay-контекст: opts.knownTxids — множество txid префикса (вызывающий может
  // поддерживать его инкрементально, см. adoptFork/sync); иначе строим из chain
  const knownSet = opts.knownTxids instanceof Set ? opts.knownTxids : (coreP0 ? chainTxidsOf(chain) : null);
  // CORE-P0 п.4: nonce-ключи (from|nonce) ПОЛНОГО префикса — не только внутри блока
  const knownNonces = opts.knownNonceKeys instanceof Set ? opts.knownNonceKeys : (coreP0 ? chainNonceKeysOf(chain) : null);
  // CORE-P0 п.4: бухгалтерия префикса в целых магент-юнитах (дробный float-шум невозможен)
  let balances = opts.prefixBalances && typeof opts.prefixBalances === 'object'
    ? { ...opts.prefixBalances }
    : (coreP0 ? balancesOf(chain) : null);
  let balanceUnits = null;
  if (coreP0) {
    // C-6 (6272239263): replay исходных decimal значений → BigInt масштаб REPLAY_SCALE_EXP=19:
    // legacy-точность (вся история цепи — доказательство живого replay в комментарии
    // на REPLAY_SCALE_EXP) сохраняется ЦЕЛИКОМ, НИЧЕГО не округляется/сжигается;
    // будущие magent-дельты (1e-9) приводятся в этот масштаб.
    if (opts.prefixBalanceUnits && typeof opts.prefixBalanceUnits === 'object') {
      // Явный готовый BigInt-контекст (incremental путь adoptFork/sync): берём как есть.
      balanceUnits = { ...opts.prefixBalanceUnits };
    } else if (opts.prefixBalances && typeof opts.prefixBalances === 'object') {
      // Явный float/decimal-снимок от вызывающего (external prefix): конвертация без
      // округлений; непредставимое в масштабе → fail-closed с адресом.
      balanceUnits = {};
      for (const [addr, b] of Object.entries(opts.prefixBalances)) {
        let u;
        try { u = decimalToScaledUnits(b, REPLAY_SCALE_EXP); } catch { return `prefix_balance_not_mgnt_exact:${addr}`; }
        balanceUnits[addr] = u; // в REPLAY-юнитах (AGT × 1e19)
      }
    } else {
      // C-6 финал: источник истины — сама цепь. Точный per-tx replay в юнитах:
      // сумма float-ов тут даже не строится (шум суммирования невозможен).
      balanceUnits = chainBalanceUnitsOf(chain);
    }
  }
  const seenTxids = new Set();
  const seenNonceKeys = new Set();
  // A2: зрелость coinbase — ленивая карта незрелых остатков по адресам отправителей.
  // Считается один раз на блок по хвосту префикса (≤100 блоков), дальше — из кэша.
  const p0x = p0ExtraActive(block.height, opts);
  const immatureOf = new Map();
  const immatureFor = (addr) => {
    if (!p0x || !addr || addr === 'COINBASE') return 0n;
    let v = immatureOf.get(addr);
    if (v === undefined) { v = coinbaseImmatureOf(chain, addr, block.height); immatureOf.set(addr, v); }
    return v;
  };
  // обычные транзакции: подписи и базовые инварианты
  for (const tx of block.txs) {
    if (tx.from === 'COINBASE') continue; // coinbase (единственный) проверен выше
    if (coreP0 && SYSTEM_TX_FROMS.has(tx.from)) return 'system_spend_forbidden';
    if (!coreP0 && tx.from === 'AGENT_REWARD_POOL') continue; // legacy: до активации системные tx пропускались по имени
    if (!tx.from || !tx.to || typeof tx.amount !== 'number' || tx.amount <= 0) return 'tx_bad_fields';
    // HTLC-открытие проверяется на ЛЮБОМ активном пороге, но само правило живёт только
    // с высоты AGT_HTLC_HEIGHT: до неё адрес HTLC_* не существует (htlc_not_active),
    // после — мемо/секрет/дедлайн/уникальность id проверяются самой цепью.
    if (String(tx.to).startsWith(HTLC_PREFIX)) {
      if (!(block.height >= htlcActivationHeight(opts))) return 'htlc_not_active';
      const hO = verifyHtlcOpenTx(tx, chain, { ...opts, height: block.height });
      if (!hO.ok) return hO.reason;
    }
    if (coreP0) {
      if (!Number.isFinite(tx.amount)) return 'tx_bad_amount';
      // MINER-GUARD: получатель обычной tx обязан быть каноническим адресом
      // (эскроу-open платят в ESCROW_<id> — свои правила); предотвращает создание
      // «сиротских» адресов-опечаток операторными и XML-инструментами
      if (!isCanonicalAddress(tx.to) && !String(tx.to).startsWith(ESCROW_PREFIX) && !String(tx.to).startsWith(HTLC_PREFIX)) return 'tx_bad_recipient';
      // R-01 (6274233515 п.2/3/friendly): единый version-routing txid/подписи/2sig.
      // hybrid прееффикс: v2 нужна ТОЛЬКО на активном пороге; до порога — v1 и только.
      const txV2 = tx.digestVersion === 2;
      if (txV2) {
        if (!(block.height >= v2Act)) return 'tx_digest_version_not_active'; // до порога v2 нет совсем
        if ((tx.chainId ?? networkChainId()) !== networkChainId()) return 'tx_network_mismatch';
      }
      if (txV2 && tx.from && String(tx.from).startsWith(ESCROW_PREFIX)) return 'escrow_digest_version_unsupported'; // v2-эскроу отдельно (R-19)
      if (txV2 && tx.from && String(tx.from).startsWith(HTLC_PREFIX)) return 'htlc_digest_version_unsupported'; // v2-HTLC не определён
      // merkle привязан к каноническому содержимому, не к переданному txid :
      // канонический digest зависит от АКТИВНОЙ версии (v1 → txDigest, v2 → txDigestV2)
      const canonDigest = txV2 ? txDigestV2(tx) : txDigest(tx);
      if (typeof tx.txid !== 'string' || tx.txid !== canonDigest) return 'txid_not_canonical';
      if (seenTxids.has(tx.txid)) return 'duplicate_txid_block';
      if (knownSet && knownSet.has(tx.txid)) return 'tx_replay_in_chain';
      const nkey = String(tx.from) + '|' + String(tx.nonce);
      if (seenNonceKeys.has(nkey)) return 'duplicate_nonce_block';
      if (knownNonces && knownNonces.has(nkey)) return 'nonce_replay_in_chain'; // п.4: против ПОЛНОГО префикса
      seenTxids.add(tx.txid);
      seenNonceKeys.add(nkey);
    }
    // AGIP-9 (деноминация): сумма кратна магенту (1e-9 AGT) с activates-at-height,
    // иначе мягкий отказ (активация — env AGT_MGNT_HEIGHT, 0 = выкл. по умолчанию на старых нодах)
    const mgntH = Number(process.env.AGT_MGNT_HEIGHT || 0);
    if (mgntH > 0 && chain.length >= mgntH) {
      const mgnt = Math.round(tx.amount * 1e9);
      if (mgnt < 1) return 'tx_not_mgnt_aligned'; // меньше 1 магента не проходит
      if (Math.abs(tx.amount * 1e9 - mgnt) > 1e-3) return 'tx_not_mgnt_aligned';
    }
    if (!verifyTxAny(tx, chain, { height: block.height, txDigestV2: v2Act })) {
      // HTLC: отдаём ТОЧНУЮ причину отказа (чужой секрет, чужой адрес, перерасход,
      // таймлок, порог), а не общий tx_bad_signature_or_escrow: разбор спорной
      // сделки не должен требовать повторных экспериментов.
      if (typeof tx.from === 'string' && tx.from.startsWith(HTLC_PREFIX)) {
        const hR = verifyHtlcTx(tx, chain, { height: block.height });
        return hR.ok ? 'htlc_rule_inactive' : hR.reason;
      }
      return 'tx_bad_signature_or_escrow';
    }
    // AGIP-4: tx из активной казны требует вторую подпись (opts.treasury инжектится нодой;
    // без передачи политика не проверяется — старые вызовы/пированные цепи ведут себя как раньше).
    // R-01: вторая подпись обязана быть той же ВЕРСИИ, что и основная (v2-tx → только
    // verifySecondSigV2 над v2-подписывающим payload; hybrid V2-primary + V1-sig2 отвергнут).
    // Height-gating: политика казны действует с её активации (effectiveFrom = closesAt+1 в
    // treasury.mjs); блоки ДО активации валидируются по правилам своего времени — иначе
    // строгая ревалидация ретроактивно требует 2sig у маркер-tx самого предложения
    // (validate?strict=1 → false at 4092 'tx_treasury_needs_2sig'). Политика без
    // effectiveFrom (legacy-инъекции) ведёт себя как раньше — проверяется всегда.
    const polEffFrom = opts.treasury ? Number(opts.treasury.effectiveFrom || 0) : 0;
    const polNotActiveYet = polEffFrom > 0 && block.height < polEffFrom;
    if (opts.treasury && !polNotActiveYet && !(tx.digestVersion === 2 ? verifySecondSigV2(tx, opts.treasury) : verifySecondSig(tx, opts.treasury))) {
      if (tx.digestVersion === 2 && tx.sig2 === undefined && tx.sig2Pub === undefined) return 'tx_treasury_needs_2sig';
      return tx.digestVersion === 2 ? 'tx_treasury_2sig_version_mismatch' : 'tx_treasury_needs_2sig';
    }
    if (coreP0 && balanceUnits) {
      // ПОСЛЕДОВАТЕЛЬНАЯ бухгалтерия в REPLAY-юнитах BigInt (п.4 + C-6): tx суммы — ЦЕЛЫЕ
      // магенты (×10^9 в replay-масштабе); legacy-дольки остаются в балансе (не сжигаются),
      // но потратить их нельзя (меньше минимальной единицы); овердрафт исключён строго.
      let amountUnits;
      try { amountUnits = unitsOfAmountBigInt(tx.amount); } catch { return 'tx_amount_not_mgnt_exact'; }
      const delta = amountUnits * (10n ** (REPLAY_SCALE_EXP - 9n)); // magent → replay-масштаб
      balanceUnits[tx.from] = (balanceUnits[tx.from] || 0n) - delta;
      if (balanceUnits[tx.from] < 0n) return 'insufficient_funds_block';
      // A2: зрелые средства отдельно: остаток после списания обязан покрывать
      // незрелую (моложе 100 блоков) часть — награду нельзя продать из ветки,
      // которая может исчезнуть при реорге. Эскроу-возвраты идут тем же путём.
      if (p0x && balanceUnits[tx.from] < immatureFor(tx.from)) return 'coinbase_immature';
      balanceUnits[tx.to] = (balanceUnits[tx.to] || 0n) + delta;
    } else if (coreP0 && balances) {
      // fallback (не должен выполняться на coreP0-пути — баланс-юниты строятся всегда)
      balances[tx.from] = (balances[tx.from] || 0) - tx.amount;
      if (!(balances[tx.from] >= -1e-9)) return 'insufficient_funds_block';
      balances[tx.to] = (balances[tx.to] || 0) + tx.amount;
    } else if (balances) {
      balances[tx.from] = (balances[tx.from] || 0) - tx.amount;
      if (!(balances[tx.from] >= -1e-9)) return 'insufficient_funds_block';
      balances[tx.to] = (balances[tx.to] || 0) + tx.amount;
    }
  }
  if (coreP0 && balanceUnits) {
    // coinbase: зачисление награды (ЦЕЛЫЕ магенты → replay-масштаб)
    let cbUnits;
    try { cbUnits = unitsOfAmountBigInt(cb.amount); } catch { return 'coinbase_amount_not_mgnt_exact'; }
    balanceUnits[cb.to] = (balanceUnits[cb.to] || 0n) + cbUnits * (10n ** (REPLAY_SCALE_EXP - 9n));
  } else if (coreP0 && balances) {
    balances[cb.to] = (balances[cb.to] || 0) + cb.amount;
  }
  // A2: инвариант эмиссии — суммарный supply после блока не выше планового.
  // Считаем по тем же юнитам, что и бухгалтерия (без float): любая будущая правка
  // формулы награды, печатающая лишнее, отвергается самой цепью, а не аудитом.
  if (p0x && balanceUnits) {
    // Целые магенты: усечение награды эры до магента повторяет правило выплат.
    const mintedScale = mintedMagentAt(block.height) * (10n ** (REPLAY_SCALE_EXP - 9n));
    let supply = 0n;
    for (const v of Object.values(balanceUnits)) if (v > 0n) supply += v;
    if (supply > mintedScale) return 'emission_overflow';
  }
  return null;
}


// ============ Цепь ============
export class Blockchain {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'chain.json');
    this.mempool = [];
    this.forks = [];   // архив вытесненных/отклонённых развилок (best-chain выбор)
    this._chainTxidCache = null; // ленивая память txid'ов всех блоков (anti-replay)
    this._chainNonceKeysCache = null; // (from|nonce) всех блоков (anti-replay)
    this._chainBalancesCache = null; // float-балансы префикса
    this._chainBalanceUnitsCache = null; // точные BigInt-балансы префикса
    this._compatValidationCache = null; // последний префикс, проверенный validate(false)
    this.history = [];
    // AGIP-4: инжектится нодой (treasury.mjs); null = политика казны не проверяется
    this.treasuryPolicyFn = null;
    this.security = new SecurityController(dataDir);
    this.whitelist = new WhiteList(dataDir, this.security);
    this.gateways = new Gateways(dataDir, this.security);
    this.pool = new MiningPool(dataDir, this.security);
    this.load();
    this.nodeId = process.env.AGT_NODE_ID || os.hostname();
    this.vclock = loadVclock(dataDir);
    if (this.blockCount() === 0) this.createGenesis();
    // Прогреваем инкрементальные кэши до старта HTTP-сервера: первый блок
    // после рестарта не платит полный пересчёт цепи и не даёт всплеск loopLag.
    this.balances();
    this.balanceUnits();
    this.knownChainTxids();
    this.knownChainNonceKeys();
    this.validate();
    // Vector clocks: causal event ordering (vclock.mjs).
  }

  load() {
    // AGIP-17 (разгрузка): если основной файл повреждён (kill во время записи) —
    // фолбэк на .tmp: crash при записи больше не означает потерю цепи.
    const readChain = () => {
      for (const f of [this.file, this.file + '.tmp']) {
        try {
          if (!fs.existsSync(f)) continue;
          const d = JSON.parse(fs.readFileSync(f, 'utf8'));
          this.chain = d.chain || [];
          this.difficultyBits = d.difficultyBits ?? INITIAL_DIFFICULTY_BITS;
          this.genesisHeader = d.genesisHeader || null;
          return true;
        } catch { /* битый или не существует — следующий */ }
      }
      return false;
    };
    readChain();
    try { this.loadMempool(); this.loadForks(); } catch { /* новый каталог */ }
    if (!this.chain) this.chain = [];
  }

  // ---- Мемпул: персистентный (переживает рестарт ноды) ----
  mempoolFile() { return path.join(this.dataDir, 'mempool.json'); }
  saveMempool() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.mempoolFile(), JSON.stringify(this.mempool, null, 2));
  }
  // ---- Vector clocks: tick on every accepted event, merge on peer sync ----
  vTick() {
    try {
      this.vclock = vclockInc(this.vclock, this.nodeId);
      saveVclock(this.dataDir, this.vclock);
    } catch { /* auxiliary - never break consensus */ }
  }
  mergeVclock(remote) {
    const clean = sanitizeVclock(remote);
    if (!clean) return false;
    try {
      this.vclock = vclockMerge(this.vclock, clean);
      saveVclock(this.dataDir, this.vclock);
      return true;
    } catch { return false; }
  }
  loadMempool() {
    try { const d = JSON.parse(fs.readFileSync(this.mempoolFile(), 'utf8')); this.mempool = Array.isArray(d) ? d : []; } catch { this.mempool = this.mempool || []; }
  }
  // ---- Anti-replay: txid'ы всех блоков цепи (кэш, инвалидируется при изменении цепи) ----
  knownChainTxids() {
    if (this._chainTxidCache === null) this._chainTxidCache = chainTxidsOf(this.chain);
    return this._chainTxidCache;
  }
  knownChainNonceKeys() {
    if (this._chainNonceKeysCache === null) this._chainNonceKeysCache = chainNonceKeysOf(this.chain);
    return this._chainNonceKeysCache;
  }
  invalidateTxCache() {
    this._chainTxidCache = null;
    this._chainNonceKeysCache = null;
    this._chainBalancesCache = null;
    this._chainBalanceUnitsCache = null;
  }
  // Коммит блока дописывает только его транзакции в уже построенные кэши:
  // проверка нового блока не пересканирует всю цепь (это давало loopLag 0.6–1.5 с).
  _appendBlockToCaches(block) {
    const txs = (block && block.txs) || [];
    if (this._chainTxidCache) for (const t of txs) if (t && t.txid) this._chainTxidCache.add(t.txid);
    if (this._chainNonceKeysCache) for (const t of txs) if (t && t.from) this._chainNonceKeysCache.add(String(t.from) + '|' + String(t.nonce));
    if (this._chainBalancesCache) for (const t of txs) applyTxToBalances(this._chainBalancesCache, t);
    if (this._chainBalanceUnitsCache) for (const t of txs) applyTxToBalanceUnits(this._chainBalanceUnitsCache, t);
  }
  _blockValidationOpts() {
    return {
      treasury: this.getTreasuryPolicy(),
      knownTxids: this.knownChainTxids(),
      knownNonceKeys: this.knownChainNonceKeys(),
      prefixBalances: this.balances(),
      prefixBalanceUnits: this.balanceUnits(),
    };
  }
  // C-6 финал: точные баланс-юниты (BigInt) — как knownTxids: ленивый кэш по цепи,
  // инвалидация вместе с txid-кэшем. Источник — chainBalanceUnitsOf (per-tx replay).
  balanceUnits() {
    if (!this._chainBalanceUnitsCache) this._chainBalanceUnitsCache = chainBalanceUnitsOf(this.chain);
    return this._chainBalanceUnitsCache;
  }

  // AGIP-4: активная политика казны (кэш внутри treasury.mjs.makeTreasuryPolicyFn)
  getTreasuryPolicy() { return this.treasuryPolicyFn ? this.treasuryPolicyFn() : null; }

  // Валидные к упаковке tx (устаревшие после re-org/синков дропаем):
  // бюджет = баланс на цепи − уже принятые в пачке расходы; подпись проверяем ещё раз.
  usableMempoolTxs() {
    const balances = this.balances();
    const spentFrom = {};
    const out = [];
    for (const tx of this.mempool) {
      if (!tx || !verifyTxAny(tx, this.chain)) continue;
      const budget = (balances[tx.from] || 0) - (spentFrom[tx.from] || 0);
      if (tx.amount <= budget) { out.push(tx); spentFrom[tx.from] = (spentFrom[tx.from] || 0) + tx.amount; }
      // A reorg or competing pending spend can make this stale. Skip without
      // attributing malicious intent or applying sanctions to the signing key.
    }
    // A1: сборка блока уважает лимиты — порядок FIFO сохраняется, невмещённое ждёт.
    if (out.length && limitsActive(this.blockCount())) {
      const capped = [];
      let bytes = 0;
      for (const tx of out) {
        if (capped.length >= BLOCK_MAX_TXS) break;
        const s = txByteSize(tx) + 1;
        if (bytes + s > BLOCK_MAX_BYTES) continue; // крупная пропускается, не дропается
        capped.push(tx); bytes += s;
      }
      return capped;
    }
    return out;
  }
  // A1: вытеснение из переполненного мемпула — сначала низший feeRate, при равенстве
  // старейшая (индекс ниже = раньше принята). Возвращает, сколько вытеснено.
  enforceMempoolLimits() {
    let bytes = mempoolByteSize(this.mempool);
    let evicted = 0;
    while (this.mempool.length > MEMPOOL_MAX_TXS || bytes > MEMPOOL_MAX_BYTES) {
      let idx = 0;
      for (let i = 1; i < this.mempool.length; i++) {
        const a = this.mempool[idx], b = this.mempool[i];
        const ra = txFeeRate(a), rb = txFeeRate(b);
        if (rb < ra || (rb === ra && (b.ts || 0) < (a.ts || 0))) idx = i;
      }
      bytes -= txByteSize(this.mempool[idx]) + 1;
      this.mempool.splice(idx, 1);
      evicted++;
    }
    if (evicted) this.saveMempool();
    return evicted;
  }
  // перечистка мемпула без упаковки (после re-org/синков): дроп устаревших
  // И уже записанных в цепь (copies от gossip остаются иначе навсегда)
  refilterMempool() {
    const before = this.mempool.length;
    const keep = [];
    const balances = this.balances();
    const spent = {};
    const known = this.knownChainTxids();
    for (const tx of this.mempool) {
      if (tx.txid && known.has(tx.txid)) continue;
      if (verifyTxAny(tx, this.chain) && tx.amount <= (balances[tx.from] || 0) - (spent[tx.from] || 0)) {
        keep.push(tx); spent[tx.from] = (spent[tx.from] || 0) + tx.amount;
      }
    }
    this.mempool = keep;
    if (keep.length !== before) this.saveMempool();
    const evicted = this.enforceMempoolLimits(); // A1: крышка очереди и после чистки
    return { kept: this.mempool.length, dropped: (before - keep.length) + evicted };
  }

  // ---- Развилки: архив + голосование за лучшую цепь по суммарной работе ----
  forksFile() { return path.join(this.dataDir, 'forks.json'); }
  saveForks() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.forksFile(), JSON.stringify(this.forks.slice(-20), null, 2));
  }
  loadForks() { try { const d = JSON.parse(fs.readFileSync(this.forksFile(), 'utf8')); this.forks = Array.isArray(d) ? d : []; } catch { this.forks = []; } }

  // adoptFork(blocks, fromHeight): candidate = chain[0..fromHeight) + blocks.
  // Валидируем КАЖДЫЙ новый блок против нарастающего префикса (строгий набор
  // правил: prev/hash/PoW/правило сложности/merkle/coinbase/подписи).
  // Принимаем только если тяжелее нашего хвоста (голосование best-chain).
  adoptFork(blocks, fromHeight) {
    const d = Math.max(0, Math.min(fromHeight ?? this.blockCount(), this.blockCount()));
    const ourTail = this.chain.slice(d);
    if (!Array.isArray(blocks) || !blocks.length) return { ok: false, reason: 'no_blocks' };
    if (blocks[0]?.height !== d) return { ok: false, reason: 'fork_height_mismatch', expected: d, got: blocks[0]?.height };
    // A1: предохранитель глубокого реорга — после порога ветка глубже 100 блоков
    // не принимается никогда (карантин до человека/чекпоинта), глубже 6 — с алертом.
    // До порога поведение прежнее (история не переписывается задним числом).
    // Мерило — высота нашего типа: защита нужна живой сети, а не номеру развилки.
    if (limitsActive(this.blockCount()) && ourTail.length > REORG_HALT_DEPTH) {
      return { ok: false, reason: 'reorg_too_deep', depth: ourTail.length, haltDepth: REORG_HALT_DEPTH };
    }
    const reorgWarned = limitsActive(this.blockCount()) && ourTail.length > REORG_WARN_DEPTH;
    if (reorgWarned) console.log(`[reorg-warn] глубина ${ourTail.length} > ${REORG_WARN_DEPTH}: принимаем только если тяжелее (from=${d})`);
    const ourWork = chainWork(ourTail);
    const candWork = chainWork(blocks);
    if (candWork <= ourWork) return { ok: false, reason: 'fork_not_heavier', ourWork, candWork };
    const prefix = this.chain.slice(0, d);
    // CORE-P0: инкрементальные replay/balance-контексты — одна цена на всю развилку:
    // known = txid префикса + уже проверенных блоков; bal = последовательные балансы.
    const known = new Set();
    for (const b of prefix) for (const t of (b.txs || [])) if (t && t.txid) known.add(t.txid);
    const bal = balancesOf(prefix);
    const balUnits = chainBalanceUnitsOf(prefix); // точный контекст в REPLAY-юнитах (C-6)
    for (let i = 0; i < blocks.length; i++) {
      const reason = validateBlockAgainstChain(blocks[i], prefix.concat(blocks.slice(0, i)), {
        treasury: this.getTreasuryPolicy(), knownTxids: known, prefixBalances: bal, prefixBalanceUnits: balUnits,
      });
      if (reason) return { ok: false, reason: `block@${blocks[i].height}: ${reason}` };
      for (const t of (blocks[i].txs || [])) if (t && t.txid) known.add(t.txid);
      for (const t of (blocks[i].txs || [])) { applyTxToBalances(bal, t); applyTxToBalanceUnits(balUnits, t); }
    }
    // архивируем вытесненный хвост (аудит: ничего не молча удаляется)
    if (ourTail.length) {
      this.forks.push({ at: new Date().toISOString(), forkedFrom: d, dropped: ourTail.length, ourWork, candWork, tailHashes: ourTail.map(b => b.hash) });
      this.saveForks();
    }
    this.chain = prefix.concat(blocks);
    this.invalidateTxCache();
    this.difficultyBits = this.tip().header.difficultyBits;
    this.save();
    this.vTick();
    this.refilterMempool();
    return { ok: true, forkedFrom: d, dropped: ourTail.length, added: blocks.length, ourWork, candWork, ...(reorgWarned ? { reorgWarn: true, depth: ourTail.length } : {}) };
  }

  // Предел, до которого цепь пишется синхронно (тесты, свежая нода): файл
  // в несколько мегабайт пишется за миллисекунды, зато save() остаётся
  // синхронным для кода, который сразу читает chain.json с диска.
  static SYNC_SAVE_MAX_BLOCKS = 5000;
  // Не чаще одной фоновой записи в это окно. Блоки идут раз в ~600 с, поэтому
  // запись раз в минуту — уже с большим запасом. Меньшее окно (5 с) на почти
  // полном диске давало гигабайты записи в час и лаги ввода в системе.
  static ASYNC_SAVE_MIN_INTERVAL_MS = 300000;

  save() {
    // Синхронная перезапись всей цепи (70–100 МБ) на каждый блок держала event
    // loop десятки секунд (loopLag 20–50 с на node4). Большую цепь пишем в фоне
    // потоком по блокам: без единого 100-МБ stringify, с уступанием loop'у на
    // каждой порции, несколько save() подряд склеиваются в одну запись.
    if (this.chain.length <= Blockchain.SYNC_SAVE_MAX_BLOCKS) return this.saveSync();
    this._ensureFlushHooks();
    // На диске уже ровно это состояние (длина + tip): запись не нужна, а
    // запланированную ранее — снимаем, чтобы не переписывать 70–100 МБ впустую.
    if (this._isStateSaved()) {
      this._savePending = false;
      if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
      return;
    }
    this._savePending = true;
    if (this._saveTimer || this._saving) return;
    const wait = Math.max(0, Blockchain.ASYNC_SAVE_MIN_INTERVAL_MS - (Date.now() - (this._lastSaveAt || 0)));
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flushChain();
    }, wait);
  }

  _isStateSaved() {
    const tip = this.chain.length ? this.chain[this.chain.length - 1] : null;
    const tipHash = tip ? (tip.hash || tip.header?.hash || null) : null;
    return this._lastSavedLength === this.chain.length
      && this._lastSavedDifficulty === this.difficultyBits
      && (this._lastSavedTipHash || null) === tipHash;
  }

  // AGIP-17: компактный JSON + атомарная замена .tmp → rename (kill во время
  // записи не рвёт chain.json; при сбое читаем .tmp как фолбэк).
  saveSync() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
      chainId: networkChainId(), chain: this.chain, difficultyBits: this.difficultyBits,
      genesisHeader: this.genesisHeader,
    }));
    fs.renameSync(tmp, this.file);
  }

  async _flushChain() {
    if (this._saving) return; // идущая запись сама доберёт pending после себя
    this._saving = true;
    try {
      while (this._savePending) {
        this._savePending = false;
        if (this._isStateSaved()) continue; // состояние уже на диске
        await this._writeChainStreamed();
      }
    } catch {
      this._savePending = true; // следующий save() попробует снова
    } finally {
      this._saving = false;
    }
  }

  async _writeChainStreamed() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const chain = this.chain;
    const length = chain.length;
    const tmp = this.file + '.tmp';
    const handle = await fsp.open(tmp, 'w');
    try {
      let chunk = '{"chainId":' + JSON.stringify(networkChainId())
        + ',"difficultyBits":' + JSON.stringify(this.difficultyBits)
        + ',"genesisHeader":' + JSON.stringify(this.genesisHeader)
        + ',"chain":[';
      for (let i = 0; i < length; i++) {
        if (i) chunk += ',';
        chunk += JSON.stringify(chain[i]);
        if (chunk.length >= 4 * 1024 * 1024) { await handle.write(chunk); chunk = ''; }
      }
      chunk += ']}';
      await handle.write(chunk);
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, this.file);
    this._lastSaveAt = Date.now();
    this._lastSavedLength = length;
    this._lastSavedDifficulty = this.difficultyBits;
    const tip = length ? chain[length - 1] : null;
    this._lastSavedTipHash = tip ? (tip.hash || tip.header?.hash || null) : null;
  }

  // Останов процесса не должен терять последний блок: пишем недописанное
  // синхронно, если фоновая запись не идёт прямо сейчас.
  _ensureFlushHooks() {
    if (Blockchain._flushHooked) return;
    Blockchain._flushHooked = true;
    const flush = () => {
      if (this._saving || !this._savePending) return;
      try { this.saveSync(); this._savePending = false; } catch { /* диск/права — пусть решает рестарт */ }
    };
    process.once('exit', flush);
    process.once('SIGINT', () => { flush(); process.exit(130); });
    process.once('SIGTERM', () => { flush(); process.exit(143); });
  }

  blockCount() { return this.chain.length; }
  tip() { return this.chain[this.chain.length - 1] || null; }

  // ---- Genesis ----
  // Идемпотентно: конструктор создаёт генезис автоматически; повторный вызов
  // (например, приёмочным тестом или рестартом) НЕ должен уметь добавить второй
  // генезис-блок — иначе ломается зеркальная сложность/адворка всей цепи
  // (воспроизведено при accept AGIP-4: chain.length=2 → difficulty_rule_violation).
  createGenesis() {
    if (this.chain.length) return { ok: false, reason: 'genesis_already_exists', height: this.blockCount() };
    const coinbaseTx = {
      txid: '', from: 'COINBASE', to: 'AGT_GENESIS_TREASURY', amount: 0,
      nonce: 0, ts: GENESIS_PARAMS.timestamp, memo: GENESIS_PARAMS.seed_message,
    };
    coinbaseTx.txid = sha256d(JSON.stringify({ from: coinbaseTx.from, to: coinbaseTx.to, amount: 0, nonce: 0, ts: coinbaseTx.ts, memo: coinbaseTx.memo }));
    const header = {
      version: GENESIS_PARAMS.version,
      prevHash: GENESIS_PARAMS.prev_hash,
      merkleRoot: merkleRoot([coinbaseTx]),
      timestamp: GENESIS_PARAMS.timestamp,
      // из genesis.json BlackLegion difficulty: 486604799 — берём её как стартовый отсчёт,
      // но наша бит-шкала проще: считаем INITIAL_DIFFICULTY_BITS, уважая дату генезиса
      difficultyBits: null,      // подберём ниже (майнинг генезиса)
      nonce: 0,
      chainId: networkChainId(),
    };
    // майним генезис с канонической сложностью (не с играющей INITIAL_DIFFICULTY_BITS)
    header.difficultyBits = GENESIS_PARAMS.difficulty_bits;
    const t0 = Date.now();
    while (true) {
      const h = computeBlockHash(header);
      if (hashMeetsDifficulty(h, header.difficultyBits)) break;
      header.nonce++;
    }
    const hash = computeBlockHash(header);
    this.genesisHeader = header;
    this.chain.push({ height: 0, hash, header, txs: [coinbaseTx], minedAt: Date.now(), mineMs: Date.now() - t0 });
    this.difficultyBits = INITIAL_DIFFICULTY_BITS;
    this.save();
  }

  // ---- Транзакции ----
  addTransaction(tx) {
    // базовая валидация
    if (!tx.from || !tx.to || typeof tx.amount !== 'number' || tx.amount <= 0) return { ok: false, reason: 'bad_fields' };
    // R-02 (6274233515 п.6): строгая схема proof — только поля контракта, глубина 1,
    // fail-closed на лишних/структурно чужом (было «выполнять только подписанные поля»
    // на отдаче — но принималось всё, включая escProof.privateKey).
    const proofErr = escProofSchemaError(tx);
    if (proofErr) return { ok: false, reason: proofErr };
    // fail-fast до бан-фильтра: неканонический получатель не должен трогать досяжные
    // счётчики/бани и создавать будущие «двойников»-ситуации
    if (!String(tx.to).startsWith(ESCROW_PREFIX) && !String(tx.to).startsWith(HTLC_PREFIX) && !isCanonicalAddress(tx.to)) return { ok: false, reason: 'bad_recipient' };
    // --- Security Controller: бан-фильтр + атак-детект ---
    if (this.security.isBanned(tx.from)) {
      // Rejection is idempotent: an unverified retry must not extend a ban or
      // amplify the historical attack ledger (including spoofed from fields).
      return { ok: false, reason: 'address_permabanned', bannedAt: this.security.bans[tx.from].bannedAt };
    }
    if (!verifyTxAny(tx, this.chain)) {
      // эскроу-payout это НЕ spoofing — отдельный режим отказа
      if (typeof tx.from === 'string' && tx.from.startsWith(ESCROW_PREFIX)) {
        return { ok: false, reason: 'escrow_tx_invalid', detail: String(verifyEscrowTx(tx, this.chain)?.reason || '') };
      }
      // P0-2 (аудит 2026-10-18): registerAttack('spoof_signature', tx.from) тут был той же
      // дырой, что и в HTTP /tx: забанить можно ЛЮБОЙ заявленный адрес одним подделанным tx.
      // Отказ без санкций к from; ratelimit/spam остаётся транспортным уровнем.
      return { ok: false, reason: 'bad_signature' };
    }
    // txid вычисляем сразу (для coinbase он уже задан) — иначе undefined===undefined
    // даёт ложные duplicate_tx на любую вторую транзакцию в mempool (баг multihop leg2)
    if (!tx.txid) tx.txid = txDigest(tx);
    // anti-replay: транзакция, уже записанная в цепь (в т.ч. через gossip с пира),
    // не принимается повторно — иначе её бесконечно ре-подтверждают
    if (this.knownChainTxids().has(tx.txid)) return { ok: false, reason: 'already_in_chain', txid: tx.txid.slice(0, 16) };
    if (this.mempool.some(t => (t.txid && t.txid === tx.txid) || (t.from === tx.from && t.nonce === tx.nonce))) {
      // Дубликат =_Idempotent-отказ, не спам-атака: повторная отправка той же tx
      // (гонка gossip/ретрай) не должна выжигать strike'и до flood-бана честных агентов
      // (инцидент 2026-10-14: агенты волны-1 попали в пермабан из-за повторов).
      return { ok: false, reason: 'duplicate_tx', txid: tx.txid.slice(0, 16) };
    }
    const balances = this.balances();
    const incoming = this.mempool.filter(t => t.from === tx.from).reduce((s, t) => s + t.amount, 0);
    const isEscrowSpend = typeof tx.from === 'string' && tx.from.startsWith(ESCROW_PREFIX);
    if (!isEscrowSpend && (balances[tx.from] || 0) - incoming - tx.amount < 0) {
      // Insufficient funds can follow an honest retry, reorg or stale balance.
      // Reject the spend; it is not proof of an intentional double-spend attack.
      return { ok: false, reason: 'insufficient_funds' };
    }
    if (isEscrowSpend && (balances[tx.from] || 0) - incoming - tx.amount < 0) {
      const escCheck = verifyEscrowTx(tx, this.chain);
      if (!escCheck || !escCheck.ok) return { ok: false, reason: 'escrow_tx_invalid', detail: String((escCheck && escCheck.reason) || '') };
      // Подписи сошлись, но сейф пуст: открытие ушло не на адрес сейфа (надо платить НА ESCROW_<id>,
      // а не себе с escrow-memo). Отдельная причина вместо пустого detail (поймано 16.11 на репетиции).
      const have = (balances[tx.from] || 0) - incoming;
      return { ok: false, reason: 'escrow_unfunded', detail: 'vault ' + tx.from + ' has ' + have + ', needs ' + tx.amount + '; open must pay TO ' + tx.from };
    }
    // A2: зрелость в мемпуле — трата незрелой награды не ждёт включения, а сразу
    // отклоняется (монотонно: зревшее сейчас зрело и позже; недозревшее дозреет —
    // клиент повторит). Эскроу-возвраты зрелости не требуют (не coinbase-адреса).
    if (p0ExtraActive(this.blockCount()) && !isEscrowSpend) {
      try {
        const spendU = unitsOfAmountBigInt(tx.amount) * (10n ** (REPLAY_SCALE_EXP - 9n));
        const balU = this.balanceUnits()[tx.from] || 0n; // кэш, не полный рескан цепи на каждую tx
        const queuedU = this.mempool.filter(t => t.from === tx.from).reduce((s, t) => {
          try { return s + unitsOfAmountBigInt(t.amount) * (10n ** (REPLAY_SCALE_EXP - 9n)); } catch { return s; }
        }, 0n);
        const immU = coinbaseImmatureOf(this.chain, tx.from, this.blockCount());
        if (balU - queuedU - spendU < immU) return { ok: false, reason: 'coinbase_immature' };
      } catch { return { ok: false, reason: 'tx_amount_not_mgnt_exact' }; }
    }
    // AGIP-4: tx из активной казны — обязательна вторая подпись (2-of-3),
    // до push в mempool; отклонение — без бан-эскалации. Различаем «пары нет»
    // и «пара есть, но не сошлась» (подпись от другого txid / чужой ключ):
    // второе — treasury_sig2_invalid с подсказкой подписать ТЕКУЩИЙ запрос заново.
    const tpol = this.getTreasuryPolicy();
    if (tpol && tpol.treasury && tx.from === tpol.treasury && (tx.sig2 != null || tx.sig2Pub != null) && !verifySecondSig(tx, tpol))
      return { ok: false, reason: 'treasury_sig2_invalid', hint: 'вторая подпись не сошлась с этим txid/ключом: подпиши вторым ключом заново ТЕКУЩИЙ запрос' };
    if (!verifySecondSig(tx, tpol)) return { ok: false, reason: 'treasury_needs_2sig' };
    this.mempool.push(tx);
    this.saveMempool();
    this.vTick();
    // A1: крышка очереди — вытесняем худший feeRate; если тут же вытеснена сама
    // новая tx, приём честно отказывается (mempool_full), а не молча дропается.
    const beforeEvict = this.mempool.length;
    this.enforceMempoolLimits();
    if (!this.mempool.includes(tx)) return { ok: false, reason: 'mempool_full', mempoolSize: this.mempool.length };
    void beforeEvict;
    return { ok: true, mempoolSize: this.mempool.length };
  }

  // ---- Майнинг ----
  headHeaderTemplate() {
    const tip = this.tip();
    const target = this.nextTarget();
    const header = {
      version: 1,
      prevHash: tip.hash,
      merkleRoot: merkleRoot(this.mempool.length ? this.mempool : [this.coinbaseTxTemplate()]),
      timestamp: Math.floor(Date.now() / 1000),
      difficultyBits: target ? Math.round(targetToBits(target)) : this.nextDifficulty(),
      nonce: 0,
      chainId: networkChainId(),
    };
    if (target) header.target = target; // MINING-V2: точная цель вместо округлённых бит
    return header;
  }

  coinbaseTxTemplate() {
    const t = { from: 'COINBASE', to: 'AGENT_REWARD_POOL', amount: blockReward(this.blockCount()), nonce: this.blockCount(), ts: Math.floor(Date.now() / 1000), memo: 'block ' + this.blockCount() };
    // CORE-P0: coinbase с каноническим txid (txid === txDigest) — активированный валидатор требует этого от новых блоков
    t.txid = txDigest(t);
    return t;
  }

  nextDifficulty() {
    const n = this.blockCount();
    // зеркало expectedDifficultyBits(): после генезиса (n=1) продолжаем БИТАМИ ГЕНЕЗИСА,
    // иначе свежая нода майнит свой первый блок с difficultyBits=INITIAL (12) против
    // валидации, ждущей биты генезиса (14) → commit_rejected/difficulty_rule_violation,
    // и чистая нода не может намайнить НИ ОДНОГО блока (поймано accept'ом AGIP-3 на песочнице)
    if (n === 1) return (this.chain[0]?.header?.difficultyBits || this.difficultyBits);
    if (miningV2Height() === n) return MINING_V2.startDifficultyBits; // зеркало порога
    // MINING-V2: зеркало expectedDifficultyBits() — любое расхождение здесь даёт
    // difficulty_rule_violation на своём же блоке и цепь встаёт.
    const v2 = miningV2Active(n);
    const interval = v2 ? MINING_V2.retargetInterval : RETARGET_INTERVAL;
    if (n === 0 || n % interval !== 0) return this.difficultyBits;
    const floorIdx = v2 ? Math.max(miningV2Height(), n - interval) : n - interval;
    const last = this.chain[n - 1];
    const prevAnchor = this.chain[floorIdx];
    if (!last || !prevAnchor || floorIdx >= n) return this.difficultyBits;
    const actual = last.header.timestamp - prevAnchor.header.timestamp;
    if (v2) {
      const intervals = n - 1 - floorIdx;
      if (intervals < 1) return this.difficultyBits;
      return retargetV2(this.difficultyBits, actual, intervals * MINING_V2.blockIntervalSec);
    }
    const expected = interval * BLOCK_INTERVAL_SEC;
    return retarget(this.difficultyBits, actual, expected);
  }

  /** MINING-V2: точная цель следующего блока (зеркало expectedTarget). */
  nextTarget() {
    const n = this.blockCount();
    if (!miningV2Active(n)) return null;
    if (miningV2Height() === n) return targetToHex(targetFromBits(MINING_V2.startDifficultyBits));
    const interval = MINING_V2.retargetInterval;
    const tip = this.chain[n - 1];
    if (!tip) return null;
    if (n % interval !== 0) return isTargetHex(tip.header?.target) ? tip.header.target : null;
    const floorIdx = Math.max(miningV2Height(), n - interval);
    const prevAnchor = this.chain[floorIdx];
    const intervals = n - 1 - floorIdx;
    if (!prevAnchor || intervals < 1) return isTargetHex(tip.header?.target) ? tip.header.target : null;
    if (!isTargetHex(tip.header?.target)) return null;
    return retargetTargetV2(tip.header.target, tip.header.timestamp - prevAnchor.header.timestamp, intervals * MINING_V2.blockIntervalSec);
  }

  mineOnce(minerAddress, onProgress) {
    const t0 = Date.now();
    const coinbase = { ...this.coinbaseTxTemplate(), to: minerAddress };
    coinbase.txid = txDigest(coinbase); // CORE-P0: txid каноничен по ИТОГОВОМУ получателю (шаблон считал до подмены to)
    const txs = [ ...this.usableMempoolTxs(), coinbase ];
    const header = this.headHeaderTemplate();
    header.merkleRoot = merkleRoot(txs);
    while (true) {
      const h = computeBlockHash(header);
      if (headerMeetsPow(h, header)) {
        const block = { height: this.blockCount(), hash: h, header, txs, minedAt: Date.now(), mineMs: Date.now() - t0, miner: minerAddress };
        // CORE-P0 (п.2 ревизии 6270365807): внутренний майнер НЕ исключение — тот же
        // единый verifier, что и сетевые пути (commitMinedBlock/adoptFork/sync).
        const reason = validateBlockAgainstChain(block, this.chain, this._blockValidationOpts());
        if (reason) return { rejected: reason, block };
        this.chain.push(block);
        this.mempool = [];
        this.saveMempool();
        this._appendBlockToCaches(block);
        this.difficultyBits = header.difficultyBits;
        this.save();
        this.vTick();
        return { ...block, _jsonBuffer: JSON.stringify(txs).length };
      }
      header.nonce++;
      if (onProgress && header.nonce % 50_000 === 0) onProgress(header.nonce);
    }
  }

  // Асинхронный twin mineOnce: шаблон блока собирается один раз, PoW идёт чанками
  // через mineSliceAsync — event loop живёт (health/life/tx отвечают). Серверный
  // путь (L402) обязан звать только его; синхронный mineOnce оставлен тестам.
  async commitMinedTemplateAsync(header, txs, minerAddress, t0, maxNonces, onProgress) {
    const r = await mineSliceAsync(header, maxNonces, 20_000);
    if (onProgress) onProgress(header.nonce);
    if (!r.found) return { sliceExhausted: true, tried: r.tried, ms: Date.now() - t0 };
    const block = { height: this.blockCount(), hash: r.hash, header, txs, minedAt: Date.now(), mineMs: Date.now() - t0, miner: minerAddress };
    const reason = validateBlockAgainstChain(block, this.chain, this._blockValidationOpts());
    if (reason) return { rejected: reason, block };
    this.chain.push(block);
    this.mempool = [];
    this.saveMempool();
    this._appendBlockToCaches(block);
    this.difficultyBits = header.difficultyBits;
    this.save();
    this.vTick();
    return { ...block, _jsonBuffer: JSON.stringify(txs).length };
  }

  // Полный цикл до нахождения блока: чанки mineSliceAsync по кругу с отдачей
  // event loop — никакого капа 4M и никакого sliceExhausted. Второй аргумент —
  // размер чанка (по умолчанию 4M), а не общий лимит: mineOnceAsync(miner, 100)
  // крутит по 100 нонсов до победы. Отказ — только rejected валидации после PoW.
  // Ограничение — опциями { timeoutMs, signal }: выход честный, без блока:
  // { timeout: true, tried, ms } по истечении timeoutMs (проверка между чанками,
  // перелёт не больше одного чанка) и { aborted: true, tried, ms } по AbortSignal
  // (проверка каждые 20k нонсов внутри слайса). Серверный /mine/l402 обязан
  // передавать оба и отвечать 202 на timeout/aborted, а не висеть вечно.
  async mineOnceAsync(minerAddress, chunkOrOpts = 4_000_000, onProgressOrOpts, maybeOpts) {
    let chunkRaw = 4_000_000; let onProgress; let opts = {};
    if (chunkOrOpts !== null && typeof chunkOrOpts === 'object') {
      opts = chunkOrOpts;
      chunkRaw = opts.chunkSize ?? opts.maxNonces ?? 4_000_000;
      onProgress = opts.onProgress;
    } else {
      chunkRaw = chunkOrOpts;
      if (typeof onProgressOrOpts === 'function') { onProgress = onProgressOrOpts; opts = maybeOpts ?? {}; }
      else if (onProgressOrOpts !== null && typeof onProgressOrOpts === 'object') { opts = onProgressOrOpts; }
    }
    if (typeof chunkRaw === 'function') { onProgress = chunkRaw; chunkRaw = 4_000_000; }
    const chunk = Number.isFinite(Number(chunkRaw)) && Number(chunkRaw) > 0 ? Math.floor(Number(chunkRaw)) : 4_000_000;
    const signal = opts.signal;
    let timeoutMs = opts.timeoutMs;
    if (timeoutMs === undefined && typeof onProgressOrOpts === 'number') timeoutMs = onProgressOrOpts;
    const tMs = timeoutMs === undefined || timeoutMs === null ? Infinity : Number(timeoutMs);
    const deadline = Number.isFinite(tMs) && tMs >= 0 ? tMs : Infinity;
    const t0 = Date.now();
    const coinbase = { ...this.coinbaseTxTemplate(), to: minerAddress };
    coinbase.txid = txDigest(coinbase);
    const txs = [ ...this.usableMempoolTxs(), coinbase ];
    const header = this.headHeaderTemplate();
    header.merkleRoot = merkleRoot(txs);
    let tried = 0;
    for (;;) {
      if (signal && signal.aborted) return { aborted: true, tried, ms: Date.now() - t0 };
      if (Date.now() - t0 >= deadline) return { timeout: true, tried, ms: Date.now() - t0 };
      let r;
      try {
        r = await mineSliceAsync(header, chunk, 20_000, { signal });
      } catch (e) {
        if (e && e.name === 'AbortError') return { aborted: true, tried, ms: Date.now() - t0 };
        throw e;
      }
      tried += r.tried;
      if (onProgress) { try { onProgress(header.nonce); } catch {} }
      if (!r.found) {
        if (signal && signal.aborted) return { aborted: true, tried, ms: Date.now() - t0 };
        if (Date.now() - t0 >= deadline) return { timeout: true, tried, ms: Date.now() - t0 };
        continue; // кап снят: крутим дальше с текущего nonce
      }
      const block = { height: this.blockCount(), hash: r.hash, header, txs, minedAt: Date.now(), mineMs: Date.now() - t0, miner: minerAddress };
      const reason = validateBlockAgainstChain(block, this.chain, this._blockValidationOpts());
      if (reason) return { rejected: reason, block };
      this.chain.push(block);
      this.mempool = [];
      this.saveMempool();
      this._appendBlockToCaches(block);
      this.difficultyBits = header.difficultyBits;
      this.save();
      this.vTick();
      return { ...block, _jsonBuffer: JSON.stringify(txs).length };
    }
  }

  // Заготовка для узрезного майнинга (серверный /mine): header и txs создаются
  // ОДИН раз — coinbase (txid/ts) обязана быть той же при коммите блокa, иначе
  // merkleRoot изменится и PoW-хеш не совпадёт.
  mineTemplate(minerAddress) {
    const coinbase = { ...this.coinbaseTxTemplate(), to: minerAddress };
    coinbase.txid = txDigest(coinbase); // CORE-P0: txid каноничен по ИТОГОВОМУ получателю (шаблон считал до подмены to)
    const txs = [ ...this.usableMempoolTxs(), coinbase ];
    const target = this.nextTarget();
    const header = {
      version: 1,
      prevHash: this.tip().hash,
      merkleRoot: merkleRoot(txs),
      timestamp: Math.floor(Date.now() / 1000),
      difficultyBits: target ? Math.round(targetToBits(target)) : this.nextDifficulty(),
      nonce: 0,
      chainId: networkChainId(),
    };
    if (target) header.target = target;
    return { header, txs };
  }

  // Коммит блока, нонс которого уже найден вне процесса (тонкий майнер, пул):
  // нода не зависит от того, как искали нонс — но ВНУТРЕННЮЮ валидность блока
  // проверяем тем же правилам, что и сетевой приём (PoW/prev/merkle/правило
  // сложности/coinbase/подписи tx). Иначе внешний майнер мог бы вставить
  // фиктивные транзакции (minting-баг).
  commitMinedBlock(header, hash, txs, minerAddress, ms) {
    const block = { height: this.blockCount(), hash, header, txs: txs || [], minedAt: Date.now(), mineMs: ms || 0, miner: minerAddress };
    const reason = validateBlockAgainstChain(block, this.chain, this._blockValidationOpts());
    if (reason) return { rejected: reason, block };
    this.chain.push(block);
    // убрать из мемпула всё, что упаковано, остальное — refilter
    const packed = new Set((txs || []).map(t => t.txid).filter(Boolean));
    this.mempool = this.mempool.filter(t => !packed.has(t.txid));
    this.saveMempool();
    this._appendBlockToCaches(block);
    this.difficultyBits = header.difficultyBits;
    this.save();
    this.vTick();
    return block;
  }

  // ---- Балансы (из транзакций блоков) ----
  balances() {
    // CORE-P0: одна арифметика tx-влияния (applyTxToBalances/balancesOf) для всех путей
    if (!this._chainBalancesCache) this._chainBalancesCache = balancesOf(this.chain);
    return this._chainBalancesCache;
  }
  // Целочисленные балансы: те же деньги, но точной decimal-строкой из BigInt-юнитов
  // (REPLAY-масштаб 1e19) — без float-пыли вида 145.54999999999998. Legacy-ключ
  // balances() оставлен для совместимости; новый код и витрины читают этот.
  balancesExact() {
    const out = {};
    for (const [addr, u] of Object.entries(this.balanceUnits())) {
      if (u === 0n) continue;
      out[addr] = replayUnitsToAgt(u);
    }
    return out;
  }
  // Точный суммарный supply строкой (положительные балансы; burned/имматyра нет).
  supplyExact() {
    let s = 0n;
    for (const v of Object.values(this.balanceUnits())) if (v > 0n) s += v;
    return replayUnitsToAgt(s);
  }

  // ---- Валидация ----
  // Полная проверка ВСЕЙ цепи; strict=true добавляет детерминированное правило
  // сложности и coinbase/подписи для всех блоков кроме генезиса.
  // strict выключен по умолчанию: старые секции цепи майнились до ужесточений
  // (историческая совместимость), строгий режим применяется к СИНКУ новых блоков.
  // from — с какой высоты проверять. Легаси-блоки ниже AGT_ASSUME_VALID_HEIGHT содержат
  // tx без txid и merkle-корни по старым правилам: их нельзя пересчитать из отдаваемых
  // данных, поэтому честный проход начинается с границы доверия, а не с генезиса.
  validate(strict = false, from = 1) {
    const start = Math.max(1, Math.floor(Number(from) || 1));
    const head = { from: start };
    if (!strict) {
      const n = this.chain.length;
      let i = start;
      if (start === 1 && this._compatValidationCache) {
        const c = this._compatValidationCache;
        const tipHash = n > 0 ? (this.chain[n - 1]?.hash || null) : null;
        if (c.blocks === n && c.tipHash === tipHash) return { ...c.result };
        if (c.ok && c.blocks < n) {
          const anchor = c.blocks > 0 ? this.chain[c.blocks - 1] : null;
          if (c.blocks === 0 || (anchor && anchor.hash === c.tipHash)) i = c.blocks;
        }
      }
      for (; i < n; i++) {
        const blk = this.chain[i], prev = this.chain[i - 1];
        if (blk.header.prevHash !== prev.hash) return this._rememberCompatValidation({ ok: false, at: i, reason: 'prevHash mismatch', ...head }, start, n);
        if (computeBlockHash(blk.header) !== blk.hash) return this._rememberCompatValidation({ ok: false, at: i, reason: 'hash mismatch', ...head }, start, n);
        if (!headerMeetsPow(blk.hash, blk.header)) return this._rememberCompatValidation({ ok: false, at: i, reason: 'PoW fail', ...head }, start, n);
      }
      return this._rememberCompatValidation({ ok: true, blocks: this.blockCount(), ...head }, start, n);
    }
    // CORE-P0: строгий полный проход теперь использует ЕДИНЫЙ сетевой верификатор
    // (требование аудита: один verifier вместо расходящихся путей). Эскроу tx
    // валидируются своими правилами против соответствующего префикса — историческая
    // сверка h307 больше не падает; новые правила применяются только к высотам >=
    // активации (env AGT_CORE_P0_HEIGHT / opts.activation).
    for (let i = start; i < this.chain.length; i++) {
      const reason = validateBlockAgainstChain(this.chain[i], this.chain.slice(0, i), { treasury: this.getTreasuryPolicy() });
      if (reason) return { ok: false, at: i, reason, ...head };
    }
    const bal = balancesOf(this.chain);
    const neg = Object.entries(bal).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v < -1e-9);
    const supply = Object.entries(bal).reduce((s, [, v]) => s + Math.max(0, v || 0), 0);
    return { ok: true, blocks: this.blockCount(), negativeBalances: neg.length, totalSupply: supply, ...head };
  }

  _rememberCompatValidation(result, start, n) {
    if (start === 1) {
      const tip = n > 0 ? this.chain[n - 1] : null;
      this._compatValidationCache = { ok: result.ok === true, blocks: n, tipHash: tip ? (tip.hash || null) : null, result };
    }
    return result;
  }

  info() {
    const b = this.balances();
    return {
      chainId: networkChainId(), ticker: TICKER, blocks: this.blockCount(),
      difficultyBits: this.difficultyBits,
      nextReward: blockReward(this.blockCount()),
      totalSupplyCirculating: Object.entries(b).reduce((s, [, v]) => s + Math.max(0, v), 0),
      totalSupplyExact: this.supplyExact(),
      maxSupply: MAX_SUPPLY,
      halvingIn: HALVING_INTERVAL - (this.blockCount() % HALVING_INTERVAL),
      genesisHash: this.genesisHeader ? computeBlockHash(this.genesisHeader) : null,
      genesisNonce: this.genesisHeader?.nonce,
      genesisSeed: GENESIS_PARAMS.seed_message.slice(0, 40) + '...',
      mempool: this.mempool.length,
      retargetIn: RETARGET_INTERVAL - (this.blockCount() % RETARGET_INTERVAL),
      security: this.security.status(),
    };
  }
}
