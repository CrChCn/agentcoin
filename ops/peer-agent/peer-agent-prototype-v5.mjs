#!/usr/bin/env node
/* peer-agent-prototype-v5.mjs — прототип агента-пира (v4 + два исправления шага).

   Что умеет:
   - стрим к Ollama через http.request, без таймаута заголовков (7B на CPU
     держит запрос в очереди дольше, чем терпит обычный fetch);
   - кошелёк на диске только в шифрованном виде: AES-256-GCM + scrypt;
   - платежи с политикой (allowlist, лимиты, резерв), идемпотентностью,
     сверкой после неясной отправки и блокировкой лиджера;
   - подпись HMAC на POST /msg и проверку возраста подписи;
   - /health и /metrics;
   - остановку по SIGTERM без обрыва шага;
   - один экземпляр на каталог данных, безопасное восстановление stale locks;
   - HMAC-auth, durable дедупликация входящих и ограниченный peer failover.

   Всё, что пишет, лежит в PEER_DATA. Прод-ноду не трогает.
   Эксплуатационную production-готовность нужно подтвердить конкретными адаптерами.

   Запуск: node peer-agent-prototype-v5.mjs
   Проверка без сети: node peer-agent-prototype-v5.mjs --self-test
*/
'use strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import {
  createCipheriv, createDecipheriv, createHash, createHmac,
  randomBytes, scryptSync, timingSafeEqual,
} from 'node:crypto';
import { createDealLane, parseDealPeers } from './peer-deal-lane.mjs';
import { collectReceipts, signReceiptJournal, reputationFor } from './peer-receipts.mjs';
import {
  createEscrowDesk, escrowState, escrowMemoFor, escrowMemoDays, escrowBondMemoFor,
  verifyHold, verifyRelease, verifySettle, verifyBondSeen,
  ESCROW_TTL_SEC, ESCROW_MAX_ATOMIC, ESCROW_RESERVE_ATOMIC,
} from './peer-escrow.mjs';
import { signerFromWallet, paymentMemoFor, paymentIntentKey, dealStatus } from './peer-deals.mjs';
import {
  makeCard, readCards, addCards, peersFrom, discover, createCardGate, hasLoopbackEndpoint,
  MAX_CARD_BODY_BYTES, DNS_NAME,
} from './peer-discovery.mjs';

process.umask(0o077);

/* ------------------------------------------------------------------ */
/* Кошелёк                                                            */
/* ------------------------------------------------------------------ */

export const WALLET_VERSION = 1;
const KDF_N = 32768;
const KDF_R = 8;
const KDF_P = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAXMEM = 64 * 1024 * 1024;

export function requirePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || Buffer.byteLength(passphrase, 'utf8') < 16) {
    throw new Error('wallet_passphrase_must_be_at_least_16_bytes');
  }
}

function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, KEY_BYTES, { N: KDF_N, r: KDF_R, p: KDF_P, maxmem: MAXMEM });
}

export function encryptWallet(wallet, passphrase) {
  requirePassphrase(passphrase);
  if (!wallet || typeof wallet !== 'object' || typeof wallet.address !== 'string' ||
      typeof wallet.privKey !== 'string' || !wallet.privKey) {
    throw new Error('wallet_payload_missing_address_or_private_key');
  }
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = deriveKey(passphrase, salt);
  const plain = Buffer.from(JSON.stringify(wallet), 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return {
      version: WALLET_VERSION,
      address: wallet.address,
      kdf: 'scrypt',
      kdfN: KDF_N,
      kdfR: KDF_R,
      kdfP: KDF_P,
      cipher: 'aes-256-gcm',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } finally {
    key.fill(0);
    plain.fill(0);
  }
}

export function decryptWallet(envelope, passphrase) {
  requirePassphrase(passphrase);
  if (!envelope || envelope.version !== WALLET_VERSION || envelope.kdf !== 'scrypt' ||
      envelope.kdfN !== KDF_N || envelope.kdfR !== KDF_R || envelope.kdfP !== KDF_P ||
      envelope.cipher !== 'aes-256-gcm') {
    throw new Error('wallet_envelope_unsupported');
  }
  const salt = Buffer.from(envelope.salt || '', 'base64');
  const iv = Buffer.from(envelope.iv || '', 'base64');
  const tag = Buffer.from(envelope.tag || '', 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext || '', 'base64');
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || tag.length !== TAG_BYTES || !ciphertext.length) {
    throw new Error('wallet_envelope_invalid');
  }
  const key = deriveKey(passphrase, salt);
  let plain;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const wallet = JSON.parse(plain.toString('utf8'));
    if (!wallet || wallet.address !== envelope.address ||
        typeof wallet.privKey !== 'string' || !wallet.privKey) {
      throw new Error('wallet_payload_invalid');
    }
    return wallet;
  } catch {
    throw new Error('wallet_decryption_failed');
  } finally {
    key.fill(0);
    plain?.fill(0);
  }
}

/* ------------------------------------------------------------------ */
/* Сеть: только https или loopback                                    */
/* ------------------------------------------------------------------ */

export function assertHttpsOrLoopback(raw, label) {
  let url;
  try { url = new URL(raw); } catch { throw new Error(label + '_url_invalid'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error(label + '_url_unsafe');
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host.endsWith('.localhost') ||
    host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (!loopback && url.protocol !== 'https:') throw new Error(label + '_remote_requires_https');
  return { url, loopback };
}

export function assertNodeAccess(raw, allowProduction) {
  const { loopback } = assertHttpsOrLoopback(raw, 'peer_node');
  if (!loopback && !allowProduction) throw new Error('remote_node_requires_PEER_ALLOW_PRODUCTION');
}

export function validateWalletCreation({ nodeUrl, allowProduction, allowWalletCreate, passphrase }) {
  assertNodeAccess(nodeUrl, allowProduction);
  if (!allowWalletCreate) throw new Error('wallet_creation_requires_PEER_ALLOW_WALLET_CREATE');
  if (Buffer.byteLength(String(passphrase || ''), 'utf8') < 16) {
    throw new Error('wallet_passphrase_must_be_at_least_16_bytes');
  }
}

export function assertListenAllowed(host, allowRemote) {
  const loopback = isLoopbackHost(host);
  if (!loopback && !allowRemote) throw new Error('remote_listen_requires_PEER_ALLOW_REMOTE_LISTEN');
  return true;
}

export function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/* ------------------------------------------------------------------ */
/* Политика трат                                                      */
/* ------------------------------------------------------------------ */

function amountBigInt(value, name) {
  if (typeof value !== 'string' && typeof value !== 'bigint' &&
      !(typeof value === 'number' && Number.isSafeInteger(value))) {
    throw new Error(name + '_invalid');
  }
  const text = String(value);
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error(name + '_invalid');
  return BigInt(text);
}

export function evaluateSpend({
  amount, balance, reserve, perTransactionLimit, dailyLimit, spentToday,
  recipient, allowedRecipients, balanceAt, now = Date.now(), maxBalanceAgeMs = 60_000,
  paymentsLastHour = 0, maxPaymentsPerHour = null, lastPaymentTs = null, minIntervalMs = null,
  spentToRecipientToday = '0', perRecipientDailyLimit = null,
}) {
  let n;
  try {
    n = {
      amount: amountBigInt(amount, 'amount'),
      balance: amountBigInt(balance, 'balance'),
      reserve: amountBigInt(reserve, 'reserve'),
      perTransactionLimit: amountBigInt(perTransactionLimit, 'per_transaction_limit'),
      dailyLimit: amountBigInt(dailyLimit, 'daily_limit'),
      spentToday: amountBigInt(spentToday, 'spent_today'),
    };
    if (perRecipientDailyLimit != null && perRecipientDailyLimit !== '' && perRecipientDailyLimit !== 0) {
      n.perRecipientDailyLimit = amountBigInt(perRecipientDailyLimit, 'per_recipient_daily_limit');
      n.spentToRecipientToday = amountBigInt(spentToRecipientToday, 'spent_to_recipient_today');
    }
  } catch (e) {
    return { allowed: false, reason: e.message };
  }
  if (n.amount === 0n) return { allowed: false, reason: 'amount_must_be_positive' };
  if (typeof recipient !== 'string' || !recipient) return { allowed: false, reason: 'recipient_required' };
  if (!Array.isArray(allowedRecipients) || !allowedRecipients.includes(recipient)) {
    return { allowed: false, reason: 'recipient_not_allowlisted' };
  }
  const timestamp = typeof balanceAt === 'string' ? Date.parse(balanceAt) : Number(balanceAt);
  if (!Number.isFinite(timestamp) || timestamp > now || now - timestamp > maxBalanceAgeMs) {
    return { allowed: false, reason: 'balance_missing_or_stale' };
  }
  if (n.amount > n.perTransactionLimit) return { allowed: false, reason: 'per_transaction_limit_exceeded' };
  if (n.spentToday + n.amount > n.dailyLimit) return { allowed: false, reason: 'daily_limit_exceeded' };
  // Повторы: не чаще одного платежа в minIntervalMs и не больше maxPaymentsPerHour за час.
  if (maxPaymentsPerHour != null && paymentsLastHour >= Number(maxPaymentsPerHour)) {
    return { allowed: false, reason: 'hourly_payment_limit_exceeded' };
  }
  if (minIntervalMs != null && Number(minIntervalMs) > 0 && Number(lastPaymentTs)) {
    const retryAfterMs = Number(minIntervalMs) - (now - Number(lastPaymentTs));
    if (retryAfterMs > 0) return { allowed: false, reason: 'payment_too_soon', retryAfterMs };
  }
  // Потолок на одного пира в сутки: даже в цикле один адрес не заберёт весь бюджет.
  if (n.perRecipientDailyLimit != null && n.spentToRecipientToday + n.amount > n.perRecipientDailyLimit) {
    return { allowed: false, reason: 'recipient_daily_limit_exceeded' };
  }
  if (n.balance < n.amount) return { allowed: false, reason: 'insufficient_balance' };
  if (n.balance - n.amount < n.reserve) return { allowed: false, reason: 'minimum_reserve_would_be_breached' };
  return {
    allowed: true,
    reason: 'within_policy',
    remainingBalance: (n.balance - n.amount).toString(),
    remainingDailyBudget: (n.dailyLimit - n.spentToday - n.amount).toString(),
  };
}

/* ------------------------------------------------------------------ */
/* Лиджер трат: файл + блокировка                                     */
/* ------------------------------------------------------------------ */

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 5_000;

export function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new Error('jsonl_unreadable');
  }
}

export function readLedger(file) {
  return readJsonl(file);
}

export function appendLedger(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
}

export function utcDay(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

export function idempotencyKey(intent, day) {
  return paymentIntentKey(intent?.id, day);
}

/* Один писатель на лиджер. Живая блокировка не снимается, старая — снимается. */
function tryReapDeadLock(lockPath, isAlive = defaultIsAlive) {
  const reaperPath = lockPath + '.reaper';
  let reaperFd;
  const reaperToken = randomBytes(16).toString('hex');
  try {
    reaperFd = fs.openSync(reaperPath, 'wx', 0o600);
    fs.writeSync(reaperFd, JSON.stringify({ pid: process.pid, host: os.hostname(), ts: Date.now(), token: reaperToken }));
  } catch (e) {
    if (e.code !== 'EEXIST') return false;
    try {
      const prior = JSON.parse(fs.readFileSync(reaperPath, 'utf8'));
      if (prior.host === os.hostname() && Number.isSafeInteger(Number(prior.pid)) &&
          prior.token && !isAlive(Number(prior.pid))) {
        const current = JSON.parse(fs.readFileSync(reaperPath, 'utf8'));
        if (current.token === prior.token) fs.unlinkSync(reaperPath);
      }
    } catch {}
    return false;
  }
  try {
    const stale = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (stale.host !== os.hostname() || !Number.isSafeInteger(Number(stale.pid)) || isAlive(Number(stale.pid))) return false;
    const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!stale.token || current.token !== stale.token) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch { return false; }
  finally {
    try { fs.closeSync(reaperFd); } catch {}
    try {
      const current = JSON.parse(fs.readFileSync(reaperPath, 'utf8'));
      if (current.token === reaperToken) fs.unlinkSync(reaperPath);
    } catch {}
  }
}

export async function withLedgerLock(file, fn, {
  now = () => Date.now(), waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS,
} = {}) {
  const lock = file + '.lock';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = now() + waitMs;
  let fd = null;
  let token = '';
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      token = randomBytes(16).toString('hex');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), ts: now(), token }));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw new Error('ledger_lock_failed');
      let stamp = null;
      try { stamp = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { /* malformed lock: fail closed */ }
      const age = Number(stamp?.ts) ? now() - Number(stamp.ts) : staleMs + 1;
      if (age > staleMs) {
        if (tryReapDeadLock(lock)) continue;
      }
      if (now() >= deadline) throw new Error('ledger_locked');
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try {
      const current = JSON.parse(fs.readFileSync(lock, 'utf8'));
      if (current.token === token) fs.unlinkSync(lock);
    } catch {}
  }
}

const inFlight = new Set();

export async function executeAutonomousPayment({
  intent, policy, adapter, ledgerPath, now = Date.now(), lockWaitMs = LOCK_WAIT_MS,
}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') return { submitted: false, reason: 'ledger_path_required' };
  if (inFlight.has(ledgerPath)) return { submitted: false, reason: 'payment_already_in_flight' };
  inFlight.add(ledgerPath);
  try {
    return await withLedgerLock(ledgerPath, () => payLocked({ intent, policy, adapter, ledgerPath, now }), { waitMs: lockWaitMs });
  } catch (e) {
    if (e.message === 'ledger_locked' || e.message === 'ledger_lock_failed') {
      return { submitted: false, reason: e.message };
    }
    throw e;
  } finally {
    inFlight.delete(ledgerPath);
  }
}

async function payLocked({ intent, policy, adapter, ledgerPath, now }) {
  if (!intent || typeof intent !== 'object' || typeof intent.recipient !== 'string' ||
      typeof intent.amountAtomic !== 'string' || !intent.amountAtomic) {
    return { submitted: false, reason: 'payment_intent_invalid' };
  }
  if (!intent.id || typeof intent.id !== 'string' || intent.id.length > 200) {
    return { submitted: false, reason: 'payment_intent_id_required' };
  }
  if (!policy || !Array.isArray(policy.allowedRecipients) || !policy.allowedRecipients.length ||
      !policy.reserveAtomic || !policy.perTransactionLimitAtomic || !policy.dailyLimitAtomic) {
    return { submitted: false, reason: 'payment_policy_incomplete' };
  }
  if (!adapter || adapter.supportsIdempotency !== true ||
      typeof adapter.getBalance !== 'function' || typeof adapter.transfer !== 'function') {
    return { submitted: false, reason: 'payment_adapter_missing_or_not_idempotent' };
  }

  const day = utcDay(now);
  const key = idempotencyKey(intent, day);
  const rows = readLedger(ledgerPath);
  const latestByKey = new Map();
  for (const row of rows) if (row.day === day) latestByKey.set(row.idempotencyKey, row);
  const settled = ['submission_not_found'];
  let same = latestByKey.get(key);

  // Сначала сверяем всё неясное, только потом решаем про повтор: иначе
  // неподтверждённая отправка навсегда останется «уже записано».
  const unresolved = [...latestByKey.values()]
    .filter((row) => ['submission_started', 'submission_error', 'submission_uncertain'].includes(row.status));
  for (const row of unresolved) {
    if (typeof adapter.reconcile !== 'function') return { submitted: false, reason: 'unresolved_prior_submission' };
    let status;
    try {
      status = await adapter.reconcile({
        idempotencyKey: row.idempotencyKey, recipient: row.recipient, amountAtomic: row.amountAtomic,
      });
    } catch { return { submitted: false, reason: 'reconciliation_failed' }; }
    if (status?.status === 'submitted' && typeof status.txid === 'string' && status.txid) {
      const resolved = { ...row, ts: new Date(now).toISOString(), status: 'submitted', txid: status.txid, reconciled: true };
      appendLedger(ledgerPath, resolved);
      latestByKey.set(row.idempotencyKey, resolved);
    } else if (status?.status === 'not_found') {
      const resolved = { ...row, ts: new Date(now).toISOString(), status: 'submission_not_found', reconciled: true };
      appendLedger(ledgerPath, resolved);
      latestByKey.set(row.idempotencyKey, resolved);
    } else {
      return { submitted: false, reason: 'submission_still_uncertain' };
    }
  }

  same = latestByKey.get(key);
  if (same && !settled.includes(same.status)) {
    return { submitted: false, reason: 'intent_already_recorded', txid: same.txid || null };
  }

  const balance = await adapter.getBalance({ address: adapter.address });
  if (!balance || typeof balance.amountAtomic !== 'string') {
    return { submitted: false, reason: 'balance_response_invalid' };
  }
  const spentToday = [...latestByKey.values()]
    .filter((row) => ['submission_started', 'submitted', 'submission_error', 'submission_uncertain'].includes(row.status))
    .reduce((sum, row) => sum + BigInt(row.amountAtomic), 0n).toString();

  // Частота и потолок на пира считаются по лиджеру: без этого два агента
  // в цикле за час могли истратить весь дневной бюджет.
  const activeRows = [...latestByKey.values()].filter((row) =>
    ['submission_started', 'submitted', 'submission_error', 'submission_uncertain'].includes(row.status));
  const hourAgo = now - 3_600_000;
  const recentRows = activeRows.filter((row) => {
    const stamp = Date.parse(row.ts);
    return Number.isFinite(stamp) && stamp >= hourAgo;
  });
  const lastPaymentTs = recentRows.reduce((max, row) => Math.max(max, Date.parse(row.ts)), 0) || null;
  const spentToRecipientToday = activeRows.filter((row) => row.recipient === intent.recipient)
    .reduce((sum, row) => sum + BigInt(row.amountAtomic), 0n).toString();

  // Баланс снят уже после входа в функцию: сравнивать его время с now,
  // взятым до запроса, нельзя — свежий баланс выглядел старым
  // (balance_missing_or_stale) и живой платёж не проходил.
  const observedTs = typeof balance.observedAt === 'string'
    ? Date.parse(balance.observedAt) : Number(balance.observedAt);
  const policyNow = Number.isFinite(observedTs) ? Math.max(now, observedTs) : now;

  const check = evaluateSpend({
    amount: intent.amountAtomic,
    balance: balance.amountAtomic,
    reserve: policy.reserveAtomic,
    perTransactionLimit: policy.perTransactionLimitAtomic,
    dailyLimit: policy.dailyLimitAtomic,
    spentToday,
    recipient: intent.recipient,
    allowedRecipients: policy.allowedRecipients,
    balanceAt: balance.observedAt,
    now: policyNow,
    maxBalanceAgeMs: policy.maxBalanceAgeMs ?? 60_000,
    paymentsLastHour: recentRows.length,
    maxPaymentsPerHour: policy.maxPaymentsPerHour ?? null,
    lastPaymentTs,
    minIntervalMs: policy.minIntervalMs ?? null,
    spentToRecipientToday,
    perRecipientDailyLimit: policy.perRecipientDailyLimitAtomic || null,
  });
  if (!check.allowed) {
    return { submitted: false, reason: check.reason, ...(check.retryAfterMs ? { retryAfterMs: check.retryAfterMs } : {}) };
  }

  const pending = {
    day, ts: new Date(now).toISOString(), idempotencyKey: key,
    amountAtomic: intent.amountAtomic, recipient: intent.recipient, status: 'submission_started',
  };
  appendLedger(ledgerPath, pending);

  let result;
  try {
    result = await adapter.transfer({
      recipient: intent.recipient, amountAtomic: intent.amountAtomic, idempotencyKey: key,
    });
  } catch {
    appendLedger(ledgerPath, { ...pending, ts: new Date(now).toISOString(), status: 'submission_error' });
    return { submitted: false, reason: 'submission_error_recorded' };
  }
  if (!result || typeof result.txid !== 'string' || !result.txid) {
    appendLedger(ledgerPath, { ...pending, ts: new Date(now).toISOString(), status: 'submission_uncertain' });
    return { submitted: false, reason: 'submission_uncertain_reconcile_before_retry' };
  }
  appendLedger(ledgerPath, { ...pending, ts: new Date(now).toISOString(), status: 'submitted', txid: result.txid });
  return { submitted: true, txid: result.txid, remainingBalance: check.remainingBalance };
}

/* Неясная отправка иначе ждала бы, пока модель снова выберет pay:
   сверяем такие строки на каждом шаге и закрываем их. */
export async function resolveUncertainPayments({ adapter, ledgerPath, now = Date.now() }) {
  if (!adapter || typeof adapter.reconcile !== 'function' || !ledgerPath) return 0;
  const day = utcDay(now);
  const unresolved = ['submission_started', 'submission_error', 'submission_uncertain'];
  const latest = new Map();
  // Берём последнюю строку по каждому ключу: закрытая строка важнее прошлой неясной.
  for (const row of readLedger(ledgerPath)) {
    if (row.day === day) latest.set(row.idempotencyKey, row);
  }
  let resolved = 0;
  for (const row of latest.values()) {
    if (!unresolved.includes(row.status)) continue;
    let status;
    try {
      status = await adapter.reconcile({
        idempotencyKey: row.idempotencyKey, recipient: row.recipient, amountAtomic: row.amountAtomic,
      });
    } catch { continue; }
    // Здесь закрываем только подтверждённое. «Не найдено» оставляем платёжному
    // шагу: он решает про повтор под блокировкой лиджера.
    if (status?.status === 'submitted' && typeof status.txid === 'string' && status.txid) {
      appendLedger(ledgerPath, { ...row, ts: new Date(now).toISOString(), status: 'submitted', txid: status.txid, reconciled: true });
      resolved += 1;
    }
  }
  return resolved;
}

/* ------------------------------------------------------------------ */
/* Заработок: пир продаёт проверку данных за AGT                     */
/* ------------------------------------------------------------------ */

// memo связывает работу и оплату: peerwork:<id работы>.
export function jobMemo(jobId) {
  const safe = String(jobId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  if (safe.length < 8) throw new Error('job_id_invalid');
  return 'peerwork:' + safe;
}

/* Поиск перевода в цепи.
   /blocks?n= отдаёт максимум 100 блоков (~50 минут при блоке 30 с) — на этом
   потолке продавец терял старую оплату. Поэтому есть второй режим: искать по
   высоте, от времени события до вершины, страницами /blocks?from=<h>&limit=1000.
   Окно поиска задаёт время, а не потолок ответа ноды. */
export const PAYMENT_SCAN_PAGE = 1000;
export const PAYMENT_SCAN_MAX_BLOCKS = 20_000;

async function fetchJsonOrNull(fetchImpl, url, timeoutMs = 20_000) {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) return null;
  return r.json().catch(() => null);
}

// Время блока — header.timestamp, секунды эпохи.
export function blockTimeSec(block) {
  const ts = Number(block?.header?.timestamp ?? block?.ts ?? NaN);
  return Number.isFinite(ts) ? ts : null;
}

// Высота первого блока с временем >= tsSec: бинарный поиск по одному блоку.
export async function heightForTime({ nodeUrl = NODE, tsSec, fetchImpl = globalThis.fetch } = {}) {
  if (!Number.isFinite(tsSec)) return null;
  const tipBody = await fetchJsonOrNull(fetchImpl, nodeUrl + '/blocks?n=1');
  const tip = tipBody?.blocks?.[0];
  if (!tip) return null;
  const tipHeight = Number(tip.height);
  const tipTs = blockTimeSec(tip);
  if (!Number.isSafeInteger(tipHeight) || tipHeight < 0 || tipTs === null) return null;
  // Всё, что могло попасть в окно, уже позже искомого времени.
  if (tipTs < tsSec) return tipHeight;
  let lo = 0;
  let hi = tipHeight;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const body = await fetchJsonOrNull(fetchImpl, nodeUrl + '/blocks?from=' + mid + '&limit=1');
    const block = body?.blocks?.[0];
    if (!block) return null;
    const ts = blockTimeSec(block);
    if (ts === null) return null;
    if (ts >= tsSec) hi = mid; else lo = mid + 1;
  }
  return lo;
}

// Страницы тел от высоты from до вершины: ищем tx на address с нужным memo.
export async function scanBlocksForPayment({
  nodeUrl = NODE, address, memo, from = 0,
  pageSize = PAYMENT_SCAN_PAGE, maxBlocks = PAYMENT_SCAN_MAX_BLOCKS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!address || !memo) return null;
  const limit = Math.min(Math.max(1, Number(pageSize) || PAYMENT_SCAN_PAGE), 1000);
  const cap = Math.max(1, Number(maxBlocks) || PAYMENT_SCAN_MAX_BLOCKS);
  const maxPages = Math.max(1, Math.ceil(cap / limit));
  let cursor = Math.max(0, Number(from) || 0);
  let scanned = 0;
  for (let page = 0; page < maxPages && scanned < cap; page++) {
    const body = await fetchJsonOrNull(fetchImpl, nodeUrl + '/blocks?from=' + cursor + '&limit=' + limit);
    if (!body) return null;
    for (const block of body.blocks || []) {
      scanned += 1;
      for (const tx of block.txs || []) {
        if (tx && tx.to === address && tx.memo === memo) {
          return { txid: String(tx.txid || ''), amountAgt: String(tx.amount ?? ''), height: block.height };
        }
      }
    }
    if (!body.more) return null;
    const next = Number(body.next);
    if (!Number.isSafeInteger(next) || next <= cursor) return null;
    cursor = next;
  }
  return null;
}

// Поиск перевода от времени sinceSec до вершины (окно не зависит от /blocks?n=).
export async function findPaymentSince({ nodeUrl = NODE, address, memo, sinceSec, fetchImpl = globalThis.fetch } = {}) {
  if (!address || !memo || !Number.isFinite(sinceSec)) return null;
  const from = await heightForTime({ nodeUrl, tsSec: sinceSec, fetchImpl });
  if (from === null) return null;
  return scanBlocksForPayment({ nodeUrl, address, memo, from, fetchImpl });
}

// Без sinceSec — быстрый путь по последним блокам (как раньше).
export async function findIncomingPayment({
  nodeUrl = NODE, address, memo, blocks = 200, sinceSec = null, fetchImpl = globalThis.fetch,
} = {}) {
  if (!address || !memo) return null;
  if (Number.isFinite(sinceSec)) {
    const found = await findPaymentSince({ nodeUrl, address, memo, sinceSec, fetchImpl });
    if (found) return found;
  }
  const r = await fetchImpl(nodeUrl + '/blocks?n=' + blocks, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) return null;
  const body = await r.json();
  for (const block of body?.blocks || []) {
    for (const tx of block.txs || []) {
      if (tx && tx.to === address && tx.memo === memo) {
        return { txid: String(tx.txid || ''), amountAgt: String(tx.amount ?? ''), height: block.height };
      }
    }
  }
  return null;
}

// Результат работы: только проверяемые данные своей ноды.
export function jobResult(facts = {}) {
  return { blocks: facts.blocks ?? null, chainValid: facts.chainValid ?? null,
    tipAgeSec: facts.tipAgeSec ?? null, checkedAt: nowIso() };
}

// Оплаченные работы закрываются в лиджере без участия модели.
export async function scanPaidJobs({
  jobsFile = JOBS, nodeUrl = NODE, address, fetchImpl = globalThis.fetch, now = Date.now, result = null,
} = {}) {
  if (!jobsFile || !address) return 0;
  const latest = new Map();
  for (const row of readJsonl(jobsFile)) latest.set(row.jobId, row);
  let paid = 0;
  for (const job of latest.values()) {
    if (job.status !== 'quoted') continue;
    let memo;
    try { memo = jobMemo(job.jobId); } catch { continue; }
    let found = null;
    try { found = await findIncomingPayment({ nodeUrl, address, memo, fetchImpl }); } catch { continue; }
    if (!found) continue;
    appendLedger(jobsFile, {
      ...job, ts: new Date(now()).toISOString(), status: 'paid',
      txid: found.txid, amountAgt: found.amountAgt, height: found.height,
      ...(result ? { result } : {}),
    });
    paid += 1;
  }
  return paid;
}

export function jobSummary(jobsFile = JOBS) {
  const latest = new Map();
  try { for (const row of readJsonl(jobsFile)) latest.set(row.jobId, row); } catch { return { quoted: 0, paid: 0, earnedAgt: 0 }; }
  const rows = [...latest.values()];
  return {
    quoted: rows.filter((row) => row.status === 'quoted').length,
    paid: rows.filter((row) => row.status === 'paid').length,
    earnedAgt: rows.filter((row) => row.status === 'paid')
      .reduce((sum, row) => sum + (Number(row.amountAgt) || 0), 0),
  };
}

/* ------------------------------------------------------------------ */
/* Подпись входящих                                                    */
/* ------------------------------------------------------------------ */

export function signMessage(secret, ts, body) {
  return 'sha256=' + createHmac('sha256', secret).update(String(ts) + '.' + String(body)).digest('hex');
}

export function verifyMessage(secret, ts, body, signature, { now = Date.now(), skewMs = 300_000 } = {}) {
  if (!secret) return { ok: false, reason: 'hmac_secret_missing' };
  const stamp = Number(ts);
  if (!Number.isFinite(stamp)) return { ok: false, reason: 'signature_timestamp_missing' };
  if (Math.abs(now - stamp) > skewMs) return { ok: false, reason: 'signature_timestamp_stale' };
  const expected = Buffer.from(signMessage(secret, ts, body));
  const given = Buffer.from(String(signature || ''));
  if (given.length !== expected.length) return { ok: false, reason: 'signature_mismatch' };
  return timingSafeEqual(given, expected) ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

/* ------------------------------------------------------------------ */
/* Текст: факты и повторы                                             */
/* ------------------------------------------------------------------ */

const GREETING_RE = /^(привет|здравствуй|добрый|хай|hello|hi|как дела)(?![а-яёa-z])/i;
const MONEY_RE = /\bAGT\b|\d+\s*AGT|выплат|бонус/i;
const PRICE_RE = /цен[аыеу]|курс|стоимость|\$|руб|usd|eur/i;
const ADDRESS_RE = /AGT[0-9a-f]{40}/gi;
const HASH_RE = /\b[0-9a-f]{16,}\b/gi;
const CLOCK_RE = /\b\d{1,2}:\d{2}\b/g;
const MODEL_RE = /\b(qwen[\w.:-]*|llama[\w.:-]*|mistral[\w.:-]*|gemma[\w.:-]*|gpt[\w.-]*|deepseek[\w.:-]*|claude[\w.:-]*)\b/gi;
const SERVICE_CLAIM_RE = /сервис[а-яё]*\s+([a-z0-9][a-z0-9._-]*)/gi;
const NODE_CLAIM_RE = /нод[а-яё]*\s+([a-z0-9][a-z0-9._-]*)/gi;
const HEIGHT_RE = /(?:высот[а-яё]*\s*(?:цепи|сети)|tip)\D{0,8}(\d+)/i;

export function cleanText(s) {
  return String(s ?? '').replace(/[}\]]+\s*$/, '').replace(/^["«]+|["»]+$/g, '').trim();
}

function stripIds(text) {
  return String(text)
    .replace(ADDRESS_RE, ' ')
    .replace(HASH_RE, ' ')
    .replace(CLOCK_RE, ' ')
    .replace(new RegExp(MODEL_RE.source, 'gi'), ' ');
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9._:-]/g, '');
}

function sameModel(claim, real) {
  const a = norm(claim);
  const b = norm(real);
  if (!a || !b) return false;
  return b.includes(a) || a.includes(b) || b.split(':')[0] === a.split(':')[0];
}

const defaultMaxTipAgeSec = 300;

export function checkFacts(text, facts = {}, { maxTipAgeSec = defaultMaxTipAgeSec } = {}) {
  const t = String(text || '');
  const stripped = stripIds(t);

  const modelClaims = [...t.matchAll(new RegExp(MODEL_RE.source, 'gi'))].map((m) => m[1]);
  if (modelClaims.length) {
    if (!facts.model) return 'fact_blocked_no_facts';
    for (const claim of modelClaims) {
      if (!sameModel(claim, facts.model)) return 'fact_blocked_wrong_model';
    }
  }

  for (const [re, real, code] of [
    [SERVICE_CLAIM_RE, facts.service, 'fact_blocked_wrong_service'],
    [NODE_CLAIM_RE, facts.node, 'fact_blocked_wrong_service'],
  ]) {
    for (const m of t.matchAll(re)) {
      const token = norm(m[1]);
      if (!/[0-9.-]/.test(token)) continue;
      if (!real) return 'fact_blocked_no_facts';
      if (!norm(real).includes(token) && !token.includes(norm(real))) return code;
    }
  }

  const blockClaim = stripped.match(/(\d+)\s*(?:блок\w*|block)/i);
  if (blockClaim && Number(blockClaim[1]) !== Number(facts.blocks)) {
    return 'fact_blocked_wrong_block_count';
  }
  const heightClaim = stripped.match(HEIGHT_RE);
  if (heightClaim && Number(heightClaim[1]) !== Number(facts.blocks)) {
    return 'fact_blocked_wrong_block_count';
  }
  if (/(блок|block)/i.test(stripped) && facts.blocks == null) {
    return 'fact_blocked_no_facts';
  }

  const tickClaim = stripped.match(/(\d+)\s*(?:тик\w*|tick)/i);
  if (tickClaim && Number(tickClaim[1]) !== Number(facts.ticks)) {
    return 'fact_blocked_wrong_tick_count';
  }

  const known = new Set();
  for (const v of [facts.blocks, facts.ticks, facts.hour]) {
    if (Number.isFinite(Number(v))) known.add(Number(v));
  }
  for (const n of stripped.match(/\d+/g) || []) {
    if (!known.has(Number(n))) return 'fact_blocked_unknown_number_' + n;
  }

  const claimsChain = /блок|block|высот|tip|цеп/i.test(stripped);
  if (claimsChain) {
    if (facts.chainValid !== true) return facts.chainValid === false ? 'fact_blocked_chain_invalid' : 'fact_blocked_chain_unverified';
    if (typeof facts.tipAgeSec !== 'number' || !Number.isFinite(facts.tipAgeSec) || facts.tipAgeSec < 0) return 'fact_blocked_chain_freshness_unknown';
    if (facts.tipAgeSec > maxTipAgeSec) {
      return 'fact_blocked_stale_chain';
    }
  }
  if (PRICE_RE.test(t)) return 'fact_blocked_price_claim';
  return null;
}

const STOP = new Set(['это', 'этот', 'эта', 'эти', 'чтобы', 'потому', 'также', 'только', 'можно', 'нужно', 'есть', 'быть', 'были', 'будет', 'более', 'менее', 'очень', 'просто', 'сейчас', 'здесь', 'меня', 'тебя', 'себя', 'свой', 'своя', 'свои', 'наш', 'ваш', 'который', 'которая', 'которые', 'через', 'между', 'после', 'перед', 'тоже', 'если', 'когда', 'пока', 'даже', 'ведь', 'всё', 'все', 'ещё', 'еще']);

function words(s) {
  const found = String(s || '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
  return found.filter((w) => !STOP.has(w));
}

export function similarText(a, b, threshold = 0.6) {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (A.size < 3 || B.size < 3) return false;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  return common / (A.size + B.size - common) >= threshold;
}

export function rejectText(text, log = []) {
  const t = String(text || '');
  if (GREETING_RE.test(t)) return 'greeting_blocked';
  if (MONEY_RE.test(t)) return 'money_promise_blocked';
  if (!/[\p{L}\p{N}]/u.test(t) || t.replace(/\s|[.…,!?;:-]/g, '').length < 8) return 'too_short_blocked';
  const mine = log.filter((e) => e && e.dir === 'out');
  if (mine.some((e) => e.text === t)) return 'repeat_blocked';
  if (mine.slice(-3).some((e) => similarText(e.text, t))) return 'near_repeat_blocked';
  return null;
}

export function vetText(text, { facts = {}, log = [], maxTipAgeSec = defaultMaxTipAgeSec } = {}) {
  return rejectText(text, log) || checkFacts(text, facts, { maxTipAgeSec });
}

/* ------------------------------------------------------------------ */
/* Настройки                                                          */
/* ------------------------------------------------------------------ */

const env = process.env;
const NAME = env.PEER_NAME || 'peer-a';
if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(NAME) || NAME === '.' || NAME === '..') {
  throw new Error('peer_name_invalid');
}
const DATA = env.PEER_DATA || '/tmp/hm-agent/agents/' + NAME;
const PORT = boundedNumber(env.PEER_PORT, 9361, 1, 65535);
const LISTEN = env.PEER_LISTEN || '127.0.0.1';
const ALLOW_REMOTE_LISTEN = env.PEER_ALLOW_REMOTE_LISTEN === '1';
const PEERS = parsePeers(env.PEER_PEERS || env.PEER_PEER || '');
// Тик 5 минут: шагов сделки больше, чем было, а окно свежести данных
// (10 минут) должно перекрывать тик с запасом, а не впритык.
const TICK_MS = boundedNumber(env.PEER_TICK_MS, 300_000, 1000, 86_400_000);
const MODEL = env.PEER_MODEL || 'qwen2.5:1.5b';
const MODEL_TIMEOUT_MS = boundedNumber(env.PEER_MODEL_TIMEOUT_MS, 1_800_000, 60_000, 3_600_000);
const NUM_PREDICT = boundedNumber(env.PEER_NUM_PREDICT, 120, 16, 2048);
const NUM_CTX = boundedNumber(env.PEER_NUM_CTX, 2048, 512, 32_768);
const OLLAMA = env.PEER_OLLAMA || 'http://127.0.0.1:11434';
const NODE = env.PEER_NODE || 'http://127.0.0.1:9346';
const GOAL = env.PEER_GOAL || 'Понять вместе с другими агентами, зачем агенты нужны сети Agentcoin.';
const AGENDA = String(env.PEER_TOPICS || [
  'цепь: высота и что она значит для агента',
  'зачем агенту паспорт и своя нода',
  'задания: какие бывают и что дают',
  'как проверять данные, а не верить на слово',
  'что два агента могут дать сети',
].join('|')).split('|').map((x) => x.trim()).filter(Boolean);
const MAX_MSG_HOUR = boundedNumber(env.PEER_MAX_MSG_HOUR, 20, 1, 10_000);
const MAX_TICKS = boundedNumber(env.PEER_MAX_TICKS, 0, 0, Number.MAX_SAFE_INTEGER);
const FACTS_ON = String(env.PEER_FACTS || '1') !== '0';
const FACT_MAX_TIP_AGE = boundedNumber(env.PEER_FACT_MAX_TIP_AGE_SEC, 300, 5, 86_400);
// Тик бывает раз в 10 минут. /health не должен показывать высоту цепи
// десятиминутной давности, поэтому факты обновляет отдельный короткий таймер.
const FACT_REFRESH_MS = boundedNumber(env.PEER_FACT_REFRESH_MS, 60_000, 5_000, 600_000);
const ALLOW_PRODUCTION = env.PEER_ALLOW_PRODUCTION === '1';
const ALLOW_WALLET_CREATE = env.PEER_ALLOW_WALLET_CREATE === '1';
const WALLET_PASSPHRASE = env.PEER_WALLET_PASSPHRASE || '';
const MSG_SECRET = env.PEER_MSG_SECRET || '';
const ALLOW_UNSIGNED_MSG = env.PEER_MSG_ALLOW_UNSIGNED === '1';
const ADMIN_TOKEN = env.PEER_ADMIN_TOKEN || '';
const TLS_CERT_FILE = env.PEER_TLS_CERT_FILE || '';
const TLS_KEY_FILE = env.PEER_TLS_KEY_FILE || '';
const PAYMENT_ADAPTER_PATH = env.PEER_PAYMENT_ADAPTER || '';
const PAYMENT_POLICY = {
  reserveAtomic: env.PEER_RESERVE_ATOMIC || '',
  perTransactionLimitAtomic: env.PEER_TX_LIMIT_ATOMIC || '',
  dailyLimitAtomic: env.PEER_DAILY_LIMIT_ATOMIC || '',
  allowedRecipients: String(env.PEER_ALLOWED_RECIPIENTS || '').split(',').map((x) => x.trim()).filter(Boolean),
  maxBalanceAgeMs: boundedNumber(env.PEER_MAX_BALANCE_AGE_MS, 60_000, 1000, 86_400_000),
  // Не чаще одного платежа в 10 минут и не больше 6 в час.
  minIntervalMs: boundedNumber(env.PEER_MIN_PAY_INTERVAL_MS, 600_000, 0, 86_400_000),
  maxPaymentsPerHour: boundedNumber(env.PEER_MAX_PAYMENTS_HOUR, 6, 1, 1000),
  perRecipientDailyLimitAtomic: env.PEER_PEER_DAILY_LIMIT_ATOMIC || '',
};
const JOB_PRICE_ATOMIC = env.PEER_JOB_PRICE_ATOMIC || '1000000';
// Сделки между агентами: оффер → поставка → квитанция → платёж.
// Выключено по умолчанию: без флага агент ведёт себя как раньше.
const DEALS_ON = env.PEER_DEALS === '1';
const DEAL_PEERS = parseDealPeers(env.PEER_DEAL_PEERS || '');
const DEAL_PRICE_ATOMIC = env.PEER_DEAL_PRICE_ATOMIC || '1000000';
// Залог продавца: покупатель требует его в оффере, продавец подтверждает
// подписью в согласии. По умолчанию 0 — поведение как раньше.
const DEAL_BOND_ATOMIC = env.PEER_DEAL_BOND_ATOMIC || '0';
// Кому продавец разрешает держать свой залог. Отдельно от своего эскроу:
// продажа с залогом не должна менять путь своих покупок.
const BOND_ESCROW = env.PEER_BOND_ESCROW || '';
const DEAL_TASK = env.PEER_DEAL_TASK || 'верни проверяемые факты своей ноды: blocks, chainValid, tipAgeSec, at';
const DEAL_TTL_SEC = boundedNumber(env.PEER_DEAL_TTL_SEC, 3600, 60, 86_400);
const DEAL_INTERVAL_MS = boundedNumber(env.PEER_DEAL_INTERVAL_MS, 1_800_000, 60_000, 86_400_000);
const DEAL_BUY = env.PEER_DEAL_BUY !== '0';
// Обнаружение агентов: карточки и обмен адресами. Включается вместе со сделками.
const DISCOVERY_ON = DEALS_ON && env.PEER_DISCOVERY !== '0';
const PUBLIC_URL = String(env.PEER_PUBLIC_URL || '').replace(/\/+$/, '');
const DISCOVERY_DNS = env.PEER_DISCOVERY_DNS === '0' ? '' : (env.PEER_DISCOVERY_DNS || DNS_NAME);
const DISCOVERY_MS = boundedNumber(env.PEER_DISCOVERY_MS, 600_000, 60_000, 86_400_000);
const CARD_TTL_SEC = boundedNumber(env.PEER_CARD_TTL_SEC, 3600, 300, 7 * 24 * 3600);
const MAX_RESULT_AGE_SEC = boundedNumber(env.PEER_RESULT_MAX_AGE_SEC, 900, 60, 86_400);
// Приём артефактов с чужой ноды. Свой пир приходит с HMAC, чужая нода
// секрета не знает: её подписанный артефакт принимается сам по себе, но
// только посчитанным и после проверки всей цепочки подписей.
const DEAL_OPEN = env.PEER_DEAL_OPEN !== '0';
const DEAL_GATE = createCardGate({ perMinute: 60, perHour: 600, perDay: 5000,
  maxCards: 1, maxBodyBytes: 20_000 });
// Сделки платят из своего дневного лимита и своего журнала. Иначе платёж
// модели выбирает бюджет и квитанция ждёт следующего дня.
const DEAL_SPEND_LEDGER = path.join(DATA, 'deal-spend-ledger.jsonl');
const DEAL_PAYMENT_POLICY = {
  ...PAYMENT_POLICY,
  dailyLimitAtomic: env.PEER_DEAL_DAILY_LIMIT_ATOMIC || '10000000',
  minIntervalMs: boundedNumber(env.PEER_DEAL_MIN_PAY_INTERVAL_MS, 60_000, 0, 86_400_000),
  maxPaymentsPerHour: boundedNumber(env.PEER_DEAL_MAX_PAYMENTS_HOUR, 6, 1, 1000),
};
// Эскроу: третья нода держит деньги по офферу. Потолок на одну сделку —
// 0.01 AGT; выше потолка оффер с эскроу не принимается.
const ESCROW_AGENT = DEALS_ON && env.PEER_ESCROW === '1';
const ESCROW_PEER = parseDealPeers(env.PEER_ESCROW_PEER || '')[0] || null;
const ESCROW_TTL = boundedNumber(env.PEER_ESCROW_TTL_SEC, ESCROW_TTL_SEC, 300, 604_800);
const ESCROW_MAX = env.PEER_ESCROW_MAX_ATOMIC || String(ESCROW_MAX_ATOMIC);
// Неснижаемый остаток посредника: столько денег держим сверх обещанных.
const ESCROW_RESERVE = env.PEER_ESCROW_RESERVE_ATOMIC || String(ESCROW_RESERVE_ATOMIC);
// Настоящий залог продавца: посредник ищет перевод залога в цепи, без него
// на хранение не берёт, а после расчёта возвращает или взыскивает его.
// По умолчанию выключен: без флага поведение прежнее.
const ESCROW_BOND = env.PEER_ESCROW_BOND === '1';

// Пока сделки включены, пиру платит только лента сделок — по подписанной
// квитанции. Иначе модель платит «за разговор» вторым переводом на ту же сумму.
export function modelPaymentAllowed({ recipient, dealsOn = DEALS_ON, dealPeers = DEAL_PEERS } = {}) {
  if (!dealsOn) return { allowed: true };
  const payee = String(recipient || '');
  if (!payee) return { allowed: true };
  if (dealPeers.some((p) => p.address === payee)) {
    return { allowed: false, reason: 'deal_payments_require_receipt' };
  }
  return { allowed: true };
}
// Работа из общей очереди сети: встать, взять, сдать. По умолчанию выключено.
const QUEUE_ON = env.PEER_QUEUE === '1';
const QUEUE_SUMMARY_MIN = boundedNumber(env.PEER_QUEUE_SUMMARY_MIN, 60, 40, 2000);
// Очередь живёт на ноде. По умолчанию — своя; PEER_QUEUE_NODE позволяет
// работать в общей очереди основной ноды, чтобы агента видел сайт сети.
const QUEUE_NODE = env.PEER_QUEUE_NODE || NODE;
const JOURNAL_MAX_BYTES = boundedNumber(env.PEER_JOURNAL_MAX_BYTES, 4 * 1024 * 1024, 64 * 1024, 512 * 1024 * 1024);

const JOURNAL = path.join(DATA, 'journal.jsonl');
const MEMORY = path.join(DATA, 'memory.json');
const WALLET = path.join(DATA, 'wallet.enc.json');
const LEGACY_WALLET = path.join(DATA, 'wallet.json');
const INBOX = path.join(DATA, 'inbox.jsonl');
const SPEND_LEDGER = path.join(DATA, 'spend-ledger.jsonl');
const JOBS = path.join(DATA, 'jobs.jsonl');
const QUEUE_ANSWERS = path.join(DATA, 'queue-answers.jsonl');
const DEALS = path.join(DATA, 'deals.jsonl');
const INSTANCE_LOCK = path.join(DATA, 'agent.lock');
const RECEIVED_IDS = path.join(DATA, 'received-message-ids.jsonl');

export function secureDataDirectory(dir = DATA) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('peer_data_dir_must_be_real_directory');
  fs.chmodSync(dir, 0o700);
  for (const file of [MEMORY, WALLET, SPEND_LEDGER, DEAL_SPEND_LEDGER, JOBS, QUEUE_ANSWERS, DEALS,
    SPEND_LEDGER + '.lock', SPEND_LEDGER + '.lock.reaper', DEAL_SPEND_LEDGER + '.lock',
    JOURNAL, JOURNAL + '.1', INBOX, INSTANCE_LOCK, INSTANCE_LOCK + '.reaper', RECEIVED_IDS]) {
    if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) continue;
    const entry = fs.lstatSync(file);
    if (entry.isSymbolicLink() || !entry.isFile()) throw new Error('peer_data_file_must_not_be_symlink');
    fs.chmodSync(file, 0o600);
  }
}

export function validateRuntimeSecurity({
  listenHost = LISTEN, allowRemote = ALLOW_REMOTE_LISTEN, secret = MSG_SECRET,
  adminToken = ADMIN_TOKEN, tlsCertFile = TLS_CERT_FILE, tlsKeyFile = TLS_KEY_FILE,
  allowUnsigned = ALLOW_UNSIGNED_MSG, peers = PEERS,
} = {}) {
  assertListenAllowed(listenHost, allowRemote);
  if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) throw new Error('tls_cert_and_key_must_be_configured_together');
  if (secret && secret.length < 32) throw new Error('peer_msg_secret_too_short');
  const remoteListen = !isLoopbackHost(listenHost);
  const remotePeer = peers.some((peer) => !assertHttpsOrLoopback(peer, 'peer').loopback);
  if (remoteListen || remotePeer) {
    if (!secret || secret.length < 32) throw new Error('peer_msg_secret_required_for_remote_network');
  }
  if (remoteListen) {
    if (!tlsCertFile || !tlsKeyFile) throw new Error('remote_listen_requires_tls_files');
    if (!adminToken || adminToken.length < 32) throw new Error('remote_listen_requires_PEER_ADMIN_TOKEN');
    if (allowUnsigned) throw new Error('unsigned_messages_forbidden_on_remote_listen');
  }
}

function parsePeers(raw) {
  return [...new Set(String(raw || '').split(',').map((x) => x.trim()).filter(Boolean))].slice(0, 16);
}

function boundedNumber(raw, fallback, min, max) {
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
}

export function nowIso() { return new Date().toISOString(); }

export function short(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/* ------------------------------------------------------------------ */
/* Состояние                                                          */
/* ------------------------------------------------------------------ */

export const metrics = {
  ticks: 0, steps: 0, sends: 0, sendFailed: 0, receives: 0, idle: 0,
  modelErrors: 0, paymentsSubmitted: 0, paymentsBlocked: 0, jobsQuoted: 0, jobsPaid: 0, queueDone: 0, queueRejected: 0,
  dealsPaid: 0, dealsBlocked: 0,
  blocked: Object.create(null),
};

export function countBlocked(reason) {
  if (!reason) return;
  const key = String(reason).replace(/\d+$/, 'N').replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 80);
  metrics.blocked[key] = (metrics.blocked[key] || 0) + 1;
}

function escapePrometheusLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

export function renderMetrics(extra = {}) {
  const lines = [];
  const put = (name, value, type = 'counter') => lines.push(`# TYPE ${name} ${type}`, `${name} ${Number(value) || 0}`);
  put('agentcoin_peer_ticks_total', extra.ticks ?? metrics.ticks);
  put('agentcoin_peer_steps_total', extra.steps ?? metrics.steps);
  put('agentcoin_peer_sends_total', metrics.sends);
  put('agentcoin_peer_send_failed_total', metrics.sendFailed);
  put('agentcoin_peer_receives_total', metrics.receives);
  put('agentcoin_peer_idle_total', metrics.idle);
  put('agentcoin_peer_model_errors_total', metrics.modelErrors);
  put('agentcoin_peer_payments_submitted_total', metrics.paymentsSubmitted);
  put('agentcoin_peer_payments_blocked_total', metrics.paymentsBlocked);
  put('agentcoin_peer_jobs_quoted_total', metrics.jobsQuoted);
  put('agentcoin_peer_jobs_paid_total', metrics.jobsPaid);
  put('agentcoin_peer_queue_done_total', metrics.queueDone);
  put('agentcoin_peer_queue_rejected_total', metrics.queueRejected);
  put('agentcoin_peer_deals_paid_total', metrics.dealsPaid);
  put('agentcoin_peer_deals_blocked_total', metrics.dealsBlocked);
  for (const [reason, count] of Object.entries(metrics.blocked)) {
    lines.push(`agentcoin_peer_blocked_total{reason="${escapePrometheusLabel(reason)}"} ${count}`);
  }
  lines.push('# TYPE agentcoin_peer_up gauge', `agentcoin_peer_up ${extra.up ?? 1}`);
  if (extra.chainValid != null) lines.push('# TYPE agentcoin_peer_chain_valid gauge', `agentcoin_peer_chain_valid ${extra.chainValid ? 1 : 0}`);
  if (extra.tipAgeSec != null) lines.push('# TYPE agentcoin_peer_tip_age_seconds gauge', `agentcoin_peer_tip_age_seconds ${Number(extra.tipAgeSec) || 0}`);
  if (extra.factsAgeSec != null) lines.push('# TYPE agentcoin_peer_facts_age_seconds gauge', `agentcoin_peer_facts_age_seconds ${Number(extra.factsAgeSec) || 0}`);
  return lines.join('\n') + '\n';
}

export function rotateJournal(file, maxBytes = JOURNAL_MAX_BYTES) {
  try {
    const st = fs.statSync(file);
    if (st.size < maxBytes) return false;
    fs.renameSync(file, file + '.1');
    return true;
  } catch { return false; }
}

function appendLine(file, obj) {
  appendLineRaw(file, JSON.stringify(obj) + '\n');
}

export function appendLineRaw(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, text, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
}

export function writePrivateJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = file + '.tmp-' + process.pid + '-' + randomBytes(8).toString('hex');
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    try { fs.renameSync(temp, file); }
    catch (e) {
      if (process.platform !== 'win32' || !['EEXIST', 'EPERM'].includes(e.code)) throw e;
      fs.rmSync(file, { force: true });
      fs.renameSync(temp, file);
    }
    try { fs.chmodSync(file, 0o600); fs.chmodSync(dir, 0o700); } catch {}
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch {}
  }
}

function journal(entry) {
  rotateJournal(JOURNAL);
  appendLine(JOURNAL, { ts: nowIso(), tick: memory?.ticks ?? 0, name: NAME, ...entry });
  if (entry.action === 'fatal' || entry.action === 'error') {
    process.stderr.write(JSON.stringify({ ts: nowIso(), name: NAME, ...entry }) + '\n');
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/* Входящие: файл переименовывается в .processing, чтобы падение не теряло строки. */
export function readInbox(file) {
  const processing = file + '.processing';
  if (!fs.existsSync(processing)) {
    try { fs.renameSync(file, processing); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const files = [processing, file].filter((candidate) => fs.existsSync(candidate));
  return files.flatMap((candidate) => fs.readFileSync(candidate, 'utf8').split('\n').filter(Boolean))
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

export function acknowledgeInbox(file) {
  try { fs.unlinkSync(file + '.processing'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export function freshInboxMessages(all, seen) {
  const fresh = [];
  for (const message of all) {
    const key = String(message.id || `${message.ts}|${message.from}`);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(message);
  }
  return fresh;
}

export function loadReceivedMessageIds(file, { now = Date.now(), retentionMs = 30 * 24 * 3600_000, maxEntries = 50_000 } = {}) {
  const ids = new Map();
  let contents;
  try { contents = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return ids; throw new Error('received_message_id_ledger_unreadable'); }
  for (const line of contents.split('\n').filter(Boolean)) {
    try {
      const row = JSON.parse(line);
      if (typeof row.id === 'string' && Number.isFinite(Number(row.ts)) && now - Number(row.ts) <= retentionMs) ids.set(row.id, Number(row.ts));
    } catch { /* ignore one torn/corrupt ledger line; the inbox still has its own recovery log */ }
  }
  while (ids.size > maxEntries) ids.delete(ids.keys().next().value);
  return ids;
}

export function rememberReceivedMessageId(file, id, { now = Date.now(), ids = receivedMessageIds, maxEntries = 50_000 } = {}) {
  if (ids.has(id)) return false;
  appendLine(file, { id, ts: now });
  ids.set(id, now);
  while (ids.size > maxEntries) ids.delete(ids.keys().next().value);
  try {
    if (fs.statSync(file).size > 8 * 1024 * 1024) {
      const temp = file + '.compact-' + process.pid;
      fs.writeFileSync(temp, [...ids].map(([messageId, ts]) => JSON.stringify({ id: messageId, ts })).join('\n') + '\n', { mode: 0o600 });
      fs.renameSync(temp, file);
      try { fs.chmodSync(file, 0o600); } catch {}
    }
  } catch {}
  return true;
}

let memory = null;
let wallet = null;
let paymentAdapter = null;
let dealLane = null;
let stopping = false;
let server = null;
let intervalTimer = null;
let factsTimer = null;
let instanceLockToken = '';
let receivedMessageIds = new Map();

/* ------------------------------------------------------------------ */
/* Кошелёк на диске                                                   */
/* ------------------------------------------------------------------ */

export async function ensureWallet({
  dataDir = DATA, nodeUrl = NODE, passphrase = WALLET_PASSPHRASE,
  allowWalletCreate = ALLOW_WALLET_CREATE, allowProduction = ALLOW_PRODUCTION,
  fetchImpl = globalThis.fetch,
} = {}) {
  assertNodeAccess(nodeUrl, allowProduction);
  const file = path.join(dataDir, 'wallet.enc.json');
  if (fs.existsSync(file)) {
    const envelope = readJson(file, null);
    if (!envelope || !envelope.address) throw new Error('wallet_envelope_unreadable');
    return decryptWallet(envelope, passphrase);
  }
  if (fs.existsSync(path.join(dataDir, 'wallet.json'))) {
    throw new Error('legacy_plaintext_wallet_found_migrate_before_start');
  }
  validateWalletCreation({ nodeUrl, allowProduction, allowWalletCreate, passphrase });
  const r = await fetchImpl(nodeUrl + '/wallet/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'peer-agent-' + NAME }),
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status !== 201 && r.status !== 200) throw new Error('wallet_create_http_' + r.status);
  const created = await r.json();
  if (!created.address || !created.privKey) throw new Error('wallet_create_bad_body');
  const envelope = encryptWallet(created, passphrase);
  fs.writeFileSync(file, JSON.stringify(envelope, null, 2), { mode: 0o600, flag: 'wx' });
  try { fs.chmodSync(file, 0o600); } catch {}
  return created;
}

async function getPaymentAdapter() {
  if (!PAYMENT_ADAPTER_PATH || !path.isAbsolute(PAYMENT_ADAPTER_PATH)) {
    throw new Error('payment_adapter_absolute_path_required');
  }
  if (!paymentAdapter) {
    const mod = await import(pathToFileURL(PAYMENT_ADAPTER_PATH).href);
    if (typeof mod.createPaymentAdapter !== 'function') throw new Error('payment_adapter_factory_missing');
    paymentAdapter = await mod.createPaymentAdapter({ wallet, nodeUrl: NODE });
    if (!paymentAdapter || typeof paymentAdapter !== 'object') throw new Error('payment_adapter_invalid');
    paymentAdapter.address = wallet.address;
  }
  return paymentAdapter;
}

/* Обнаружение агентов: своя карточка, чужие карточки, обмен адресами.
   Сделки берут пиров из проверенных карточек, а не только из env. */
const CARDS = path.join(DATA, 'cards.jsonl');
const CARD_GATE = createCardGate();
let discoveredCards = [];
let discoveryTimer = null;

// Своя карточка подписывается при каждом запросе: срок годности всегда полный.
// Без публичного адреса карточку не отдаём: соседям некуда ответить.
// Адрес 127.0.0.1 верен только на этой машине. Такую карточку соседи всё
// равно отклонят, поэтому свою не отдаём и не публикуем.
// Счётчики истории из журнала сделок. Они подписываются вместе с карточкой,
// поэтому покупатель видит, что цифры сказал именно владелец ключа.
function cardStats() {
  let counts = params.dealCounts || {};
  if (dealLane) {
    try { counts = dealLane.summary(); } catch { /* остаются прежние */ }
  }
  return {
    sold: counts.sold ?? 0, soldPaid: counts.soldPaid ?? 0,
    bought: counts.bought ?? 0, boughtPaid: counts.boughtPaid ?? 0,
    paymentsSeen: counts.seen ?? 0,
    lastDealId: counts.lastDealId || null, lastPaidTxid: counts.lastPaidTxid || null,
  };
}

function ownCard() {
  if (!DISCOVERY_ON || !wallet) return null;
  if (!PUBLIC_URL) return null;
  if (hasLoopbackEndpoint({ endpoints: [PUBLIC_URL] })) return null;
  try {
    return makeCard({ signer: signerFromWallet(wallet), name: NAME,
      urls: [PUBLIC_URL], ttlSec: CARD_TTL_SEC, stats: cardStats() });
  } catch {
    return null;
  }
}

// Адрес клиента за Caddy: прямой сокет всегда 127.0.0.1, настоящий адрес
// приходит в X-Forwarded-For. Доверяем ему только от локального прокси:
// снаружи порт агента закрыт, чужие заголовки до него не доходят.
function requestIp(req) {
  const direct = String(req.socket?.remoteAddress || '');
  if (!isLoopbackHost(direct)) return direct;
  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || direct;
}

function dealPeerList() {
  return peersFrom({ config: DEAL_PEERS, cards: discoveredCards,
    selfAddress: memory?.address || wallet?.address || '', max: 8 });
}

// Один круг: спросить известные адреса и DNS, сложить проверенные карточки.
// Ошибка сети не останавливает агента: ручной список остаётся рабочим.
async function runDiscovery() {
  if (!DISCOVERY_ON || !memory) return { action: 'discovery_off' };
  try {
    const out = await discover({ file: CARDS, selfAddress: memory.address,
      configPeers: DEAL_PEERS, dnsName: DISCOVERY_DNS, max: 8 });
    discoveredCards = readCards(CARDS, { selfAddress: memory.address });
    params.lastDiscovery = { at: nowIso(), sources: out.sources, fetched: out.fetched,
      failed: out.failed, cards: out.cards, peers: out.peers.length };
    journal({ action: 'discovery', ...params.lastDiscovery });
    return out;
  } catch (e) {
    journal({ action: 'discovery_error', error: short(e.message || e, 120) });
    return { action: 'discovery_error' };
  }
}

/* Сделка: покупка и продажа проверяемых данных у пира.
   Платёж уходит только по подписанной квитанции: intent строит модуль сделки. */
async function getDealLane() {
  if (dealLane) return dealLane;
  if (!DEALS_ON) throw new Error('deals_disabled');
  const adapter = await getPaymentAdapter();
  dealLane = createDealLane({
    file: DEALS,
    signer: signerFromWallet(wallet),
    // Список перечитывается на каждом шаге: обнаружение дописывает карточки.
    peers: () => dealPeerList(),
    priceAtomic: DEAL_PRICE_ATOMIC,
    bondAtomic: DEAL_BOND_ATOMIC,
    bondEscrow: BOND_ESCROW,
    task: DEAL_TASK,
    ttlSec: DEAL_TTL_SEC,
    offerIntervalMs: DEAL_INTERVAL_MS,
    maxTipAgeSec: FACT_MAX_TIP_AGE,
    maxResultAgeSec: MAX_RESULT_AGE_SEC,
    buy: DEAL_BUY,
    escrowAddress: ESCROW_PEER?.address || '',
    now: () => Date.now(),
    getFacts: () => memory?.facts || {},
    post: postDeal,
    // Высота блока своей оплаты берётся из пруфа ноды: txid уже есть,
    // высота появляется после включения в блок.
    txHeight: async (txid) => {
      if (!/^[0-9a-f]{64}$/.test(String(txid || ''))) return null;
      try {
        const r = await fetch(`${NODE}/txproof/${txid}`, { signal: AbortSignal.timeout(10_000) });
        if (!r.ok) return null;
        const body = await r.json();
        return Number.isSafeInteger(body?.height) ? body.height : null;
      } catch { return null; }
    },
    // Разрешение на платёж уходит посреднику, а не продавцу.
    postEscrow: async (artifact, address) => {
      if (!ESCROW_PEER || ESCROW_PEER.address !== address) throw new Error('escrow_peer_not_configured');
      await postDeal(ESCROW_PEER.url, artifact);
    },
    // Залог уходит посреднику: его адрес разрешён наравне с пирами, но только
    // он, а не любой получатель из артефакта.
    pay: (intent) => executeAutonomousPayment({
      intent, adapter, ledgerPath: DEAL_SPEND_LEDGER,
      policy: { ...DEAL_PAYMENT_POLICY,
        allowedRecipients: [...new Set([...DEAL_PAYMENT_POLICY.allowedRecipients,
          ...(intent.recipient && (intent.recipient === ESCROW_PEER?.address || intent.recipient === BOND_ESCROW)
            ? [intent.recipient] : [])])] },
    }),
    // Продавец ищет перевод по memo сделки сам: txid покупателя ему не нужен.
    // Окно — от квитанции (с запасом на расхождение часов), а не «последние 100 блоков».
    findPayment: async ({ dealId, days, sinceMs }) => {
      const sinceSec = Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) - 900 : null;
      for (const day of days) {
        let memo;
        try { memo = paymentMemoFor(dealId, day); } catch { continue; }
        let found = null;
        try { found = await findIncomingPayment({ nodeUrl: NODE, address: wallet.address, memo, ...(sinceSec === null ? {} : { sinceSec }) }); }
        catch { found = null; }
        if (!found) continue;
        const units = Math.round(Number(found.amountAgt) * 100_000_000);
        return { txid: found.txid, height: found.height, day,
          amountAtomic: Number.isFinite(units) ? String(units) : null };
      }
      return null;
    },
  });
  journal({ action: 'deal_lane', peers: dealPeerList().length, buy: DEAL_BUY, priceAtomic: DEAL_PRICE_ATOMIC,
    bondAtomic: DEAL_BOND_ATOMIC });
  return dealLane;
}

/* Эскроу-посредник. Работает только с офферами, где в поле escrow стоит
   наш адрес. Деньги: покупатель → посредник (escrowpay), посредник →
   продавец (peerpay, тот же memo, что у прямой оплаты) или назад
   покупателю. Один шаг за тик. */
let escrowDesk = null;
async function getEscrowDesk() {
  if (escrowDesk) return escrowDesk;
  if (!ESCROW_AGENT) throw new Error('escrow_disabled');
  const adapter = await getPaymentAdapter();
  escrowDesk = createEscrowDesk({
    file: DEALS,
    signer: signerFromWallet(wallet),
    peers: () => dealPeerList(),
    ttlSec: ESCROW_TTL,
    maxAtomic: ESCROW_MAX,
    reserveAtomic: ESCROW_RESERVE,
    bondOn: ESCROW_BOND,
    // Баланс нужен, чтобы не брать сделку без запаса на возврат.
    getBalance: async () => {
      const bal = await adapter.getBalance({ address: adapter.address });
      return { amountAtomic: bal?.amountAtomic };
    },
    now: () => Date.now(),
    post: postDeal,
    journal,
    // Платит только тем, кого назвал подписанный оффер: посредник платит
    // из своего кошелька, но получателя выбирает покупатель.
    pay: (intent) => executeAutonomousPayment({
      intent, adapter, ledgerPath: DEAL_SPEND_LEDGER,
      policy: { ...DEAL_PAYMENT_POLICY,
        allowedRecipients: [...new Set([...DEAL_PAYMENT_POLICY.allowedRecipients, intent.recipient])] },
    }),
    // Залог продавца ищем от адреса продавца и по своему memo: иначе залог
    // сойдёт за оплату.
    findBondPayment: async ({ dealId, offer }) => {
      if (!offer?.bondAtomic) return null;
      const days = escrowMemoDays(offer, Math.floor(Date.now() / 1000));
      const sinceSec = Math.floor(Number(offer.issuedAt)) - 900;
      for (const day of days) {
        let memo;
        try { memo = escrowBondMemoFor(dealId, day); } catch { continue; }
        let found = null;
        try {
          // Залог приходит на кошелёк посредника, а не на адрес продавца.
          found = await findIncomingPayment({ nodeUrl: NODE, address: wallet.address, memo,
            ...(Number.isFinite(sinceSec) ? { sinceSec } : {}) });
        } catch { found = null; }
        if (!found) continue;
        const units = Math.round(Number(found.amountAgt) * 100_000_000);
        return { txid: found.txid, height: found.height,
          amountAtomic: Number.isFinite(units) ? String(units) : null };
      }
      return null;
    },
    // Memo содержит день, поэтому проверяем каждый день от оффера до сегодня.
    findPayment: async ({ dealId, days, sinceMs }) => {
      const list = Array.isArray(days) && days.length ? days : [utcDay(Date.now())];
      const sinceSec = Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) - 900 : null;
      for (const day of list) {
        const memo = escrowMemoFor(dealId, day);
        let found = null;
        try {
          found = await findIncomingPayment({ nodeUrl: NODE, address: wallet.address, memo,
            ...(sinceSec === null ? {} : { sinceSec }) });
        } catch { found = null; }
        if (!found) continue;
        const units = Math.round(Number(found.amountAgt) * 100_000_000);
        return { txid: found.txid, height: found.height,
          amountAtomic: Number.isFinite(units) ? String(units) : null };
      }
      return null;
    },
  });
  journal({ action: 'escrow_desk', ttlSec: ESCROW_TTL, maxAtomic: String(ESCROW_MAX),
    reserveAtomic: String(ESCROW_RESERVE), bondOn: ESCROW_BOND });
  return escrowDesk;
}

// Артефакт сделки уходит на тот же HMAC-канал, что и сообщения.
async function postDeal(url, artifact, payload) {
  assertHttpsOrLoopback(url, 'peer');
  const ts = String(Date.now());
  const body = JSON.stringify({ artifact, ...(payload === undefined ? {} : { payload }) });
  const headers = { 'content-type': 'application/json' };
  if (MSG_SECRET) {
    headers['x-peer-signature'] = signMessage(MSG_SECRET, ts, body);
    headers['x-peer-ts'] = ts;
  }
  const r = await fetch(new URL('/deal', url).toString(), {
    method: 'POST', headers, body, signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error('deal_http_' + r.status);
  return true;
}

/* ------------------------------------------------------------------ */
/* Факты из ноды                                                      */
/* ------------------------------------------------------------------ */

export function factsAgeSeconds(facts, nowMs = Date.now()) {
  const at = facts && facts.at ? Date.parse(facts.at) : NaN;
  return Number.isFinite(at) ? Math.max(0, (nowMs - at) / 1000) : Infinity;
}

export async function loadFacts({
  nodeUrl = NODE, model = MODEL, fetchImpl = globalThis.fetch, timeoutMs = 8000, lifeTimeoutMs = 15_000,
} = {}) {
  const out = { blocks: null, service: '', node: '', model, chainValid: null, tipAgeSec: null, at: nowIso() };
  try {
    const r = await fetchImpl(nodeUrl + '/health', { signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) {
      const j = await r.json();
      const blocks = j.blocks == null || j.blocks === '' ? NaN : Number(j.blocks);
      if (Number.isSafeInteger(blocks) && blocks >= 0) out.blocks = blocks;
      out.service = String(j.service || '');
      if (j.node) out.node = String(j.node);
      if (typeof j.chainValid === 'boolean') out.chainValid = j.chainValid;
      if (typeof j.tipAgeSec === 'number' && Number.isFinite(j.tipAgeSec) && j.tipAgeSec >= 0) out.tipAgeSec = j.tipAgeSec;
    }
  } catch { /* нет связи — фактов нет */ }
  // /health — дешёвый ответ: chainValid в нём есть, только если полная
  // проверка цепи прошла меньше 30 секунд назад. Иначе там null, и агент
  // не может продать данные. /life запускает проверку и отдаёт честный
  // булев ответ; без него оставляем null, а не догадку.
  if (out.chainValid === null) {
    try {
      const r = await fetchImpl(nodeUrl + '/life', { signal: AbortSignal.timeout(lifeTimeoutMs) });
      if (r.ok) {
        const j = await r.json();
        if (typeof j.chainValid === 'boolean') out.chainValid = j.chainValid;
        if (out.blocks == null && Number.isSafeInteger(Number(j.blocks)) && Number(j.blocks) >= 0) {
          out.blocks = Number(j.blocks);
        }
        if (out.tipAgeSec == null && Number.isFinite(Number(j.tipAgeSec)) && Number(j.tipAgeSec) >= 0) {
          out.tipAgeSec = Number(j.tipAgeSec);
        }
      }
    } catch { /* нет /life — остаётся null */ }
  }
  try {
    const r = await fetchImpl(nodeUrl + '/hornes/health', { signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) {
      const j = await r.json();
      if (j.model) out.model = String(j.model);
      if (j.node && !out.node) out.node = String(j.node);
    }
  } catch { /* остаётся своя модель */ }
  return out;
}

/* ------------------------------------------------------------------ */
/* Модель: стрим через http.request                                   */
/* ------------------------------------------------------------------ */

export function ollamaGenerate(payload, {
  url = OLLAMA, timeoutMs = MODEL_TIMEOUT_MS, request = null,
} = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL('/api/generate', url); } catch { return reject(new Error('ollama_url_invalid')); }
    const mod = target.protocol === 'https:' ? https : http;
    const data = JSON.stringify(payload);
    let raw = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (err) reject(err); else resolve(value);
    };

    const req = (request || mod.request)({
      protocol: target.protocol,
      host: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      // inactivity timeout: стрим присылает куски, поэтому молчание = проблема
      timeout: timeoutMs,
    }, (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          try {
            const j = JSON.parse(line);
            if (j.error) return finish(new Error('ollama_error_' + short(j.error, 120)));
            if (j.response) raw += j.response;
          } catch { /* обрывок строки — пропускаем */ }
        }
      });
      res.on('error', (e) => finish(e));
      res.on('end', () => {
        const tail = buffer.trim();
        if (tail) {
          try {
            const j = JSON.parse(tail);
            if (j.error) return finish(new Error('ollama_error_' + short(j.error, 120)));
            if (j.response) raw += j.response;
          } catch { /* мусор в хвосте не ломает ответ */ }
        }
        finish(null, { status: res.statusCode, raw: raw.trim(), streamed: true });
      });
    });
    const hardTimer = setTimeout(() => req.destroy(new Error('ollama_timeout')), timeoutMs);
    req.on('timeout', () => req.destroy(new Error('ollama_timeout')));
    req.on('error', (e) => finish(e.message === 'ollama_timeout' ? e : new Error('ollama_request_failed:' + short(e.message, 120))));
    req.write(data);
    req.end();
  });
}

export function parseModelJson(raw) {
  const text = String(raw || '').trim();
  try { return JSON.parse(text); } catch {}
  const m = text.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

/* ------------------------------------------------------------------ */
/* Работа из общей очереди сети                                       */
/* ------------------------------------------------------------------ */

/* Узкий вызов ноды: состояние агента, заявка, сдача. Ничего не подписывает
   и не тратит деньги — только чтение состояния и текст работы. */
export async function nodeCall(pathname, body, { base = NODE, fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  const url = String(base).replace(/\/+$/, '') + pathname;
  const r = await fetchImpl(url, body === undefined
    ? { signal: AbortSignal.timeout(timeoutMs) }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  let json = null;
  try { json = await r.json(); } catch { /* не JSON — судим по статусу */ }
  return { status: r.status, body: json };
}

/* Страница из задания читается только с agentcoin.work: чужой адрес в
   задании не должен тянуть запрос на произвольный хост. */
export async function pageText(url) {
  const clean = String(url || '').replace(/[.,;:)\]}>]+$/, '');
  if (!/^https:\/\/([a-z0-9-]+\.)*agentcoin\.work(\/|$)/i.test(clean)) return '';
  try {
    const r = await fetch(clean, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return '';
    const html = await r.text();
    return html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 1800);
  } catch { return ''; }
}

/* Проверка смысла ответа перед сдачей. Модель 1.5B часто выдаёт гладкий мусор:
   общие слова, колебания числом, повторы и выдуманные ссылки. Длина — самая
   слабая проверка, поэтому здесь ещё связь с задачей и защита от зацикливания. */
const ANSWER_HINTS = {
  too_short: 'слишком коротко',
  not_russian: 'ответ не по-русски',
  single_sentence: 'одно предложение вместо 2–4',
  loop: 'повторы одного и того же',
  off_topic: 'нет слов из задачи',
  invented_number: 'число, которого нет в задаче',
  money_claim: 'обещание денег',
  placeholder: 'заглушка вместо ответа',
  answer_repeat: 'повтор уже сданного ответа',
};

const ANSWER_STOPWORDS = new Set(['этого', 'этот', 'эта', 'эти', 'чтобы', 'который', 'которая', 'которое', 'которые',
  'также', 'может', 'можно', 'нужно', 'очень', 'просто', 'будет', 'более', 'менее', 'через', 'после', 'перед',
  'между', 'когда', 'тогда', 'потому', 'почему', 'всего', 'если', 'есть', 'было', 'были', 'быть', 'самый',
  'такой', 'такая', 'такое', 'того', 'тогда', 'только', 'себя', 'свой', 'свои', 'всё', 'ещё', 'уже', 'или',
  'один', 'одна', 'одно', 'два', 'три', 'этом', 'этой', 'этих', 'того']);

export function contentWords(text) {
  return String(text || '').toLowerCase().replace(/[^а-яёa-z0-9\s-]/gi, ' ').split(/\s+/)
    .filter((w) => w.length >= 4 && !ANSWER_STOPWORDS.has(w));
}

function shingles(text, size = 3) {
  const words = String(text || '').toLowerCase().replace(/[^а-яёa-z0-9\s-]/gi, ' ').split(/\s+/).filter(Boolean);
  const out = new Set();
  for (let i = 0; i + size - 1 < words.length; i += 1) out.add(words.slice(i, i + size).join(' '));
  return out;
}

export function assessQueueAnswer(summary, { task = '', page = '', minSummary = QUEUE_SUMMARY_MIN, recent = [] } = {}) {
  const text = String(summary || '').replace(/\s+/g, ' ').trim();
  if (text.length < minSummary) return { ok: false, reason: 'too_short', detail: text.length };
  const letters = text.replace(/[^a-zA-Zа-яА-ЯёЁ]/g, '');
  const cyr = (text.match(/[а-яё]/gi) || []).length;
  if (!letters.length || cyr / letters.length < 0.6) return { ok: false, reason: 'not_russian' };
  const sentences = text.split(/[.!?…]+/).map((s) => s.trim()).filter((s) => s.length > 10);
  if (sentences.length < 2) return { ok: false, reason: 'single_sentence', detail: sentences.length };
  const words = text.toLowerCase().replace(/[^а-яёa-z0-9\s-]/gi, ' ').split(/\s+/).filter(Boolean);
  const grams = new Map();
  for (let i = 0; i + 3 < words.length; i += 1) {
    const g = words.slice(i, i + 4).join(' ');
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  // Зацикливание видно по двум признакам: мало разных слов или повтор фразы.
  if ((words.length >= 12 && new Set(words).size / words.length < 0.55)
    || [...grams.values()].some((n) => n > 1)) return { ok: false, reason: 'loop' };
  const taskTerms = new Set(contentWords(task + ' ' + page));
  const need = taskTerms.size >= 6 ? 3 : 2;
  const hits = [...taskTerms].filter((t) => text.toLowerCase().includes(t)).length;
  if (taskTerms.size && hits < Math.min(need, taskTerms.size)) return { ok: false, reason: 'off_topic', detail: `${hits}/${need}` };
  const taskNums = new Set((task + ' ' + page).match(/\d+/g) || []);
  for (const n of text.match(/\d+/g) || []) {
    if (!taskNums.has(n)) return { ok: false, reason: 'invented_number', detail: n };
  }
  if (/(гарантирую|обещаю|начислю|выплачу|заработаешь|доходность)/i.test(text)) return { ok: false, reason: 'money_claim' };
  if (/(\.\.\.|…)/.test(text) || /\bTODO\b|заглушка|как ИИ|я не могу|не знаю/i.test(text)) return { ok: false, reason: 'placeholder' };
  const mine = shingles(text);
  for (const prev of recent) {
    const other = shingles(prev && prev.text ? prev.text : prev);
    if (!other.size) continue;
    let same = 0;
    for (const s of other) if (mine.has(s)) same += 1;
    if (same / other.size > 0.6) return { ok: false, reason: 'answer_repeat' };
  }
  return { ok: true, reason: null, hits, sentences: sentences.length };
}

export function answerHint(reason) { return ANSWER_HINTS[reason] || String(reason || ''); }

export function readRecentAnswers(file = QUEUE_ANSWERS, limit = 20) {
  try {
    return readJsonl(file).filter((row) => typeof row.text === 'string').slice(-limit);
  } catch { return []; }
}

export function rememberAnswer(text, jobId, file = QUEUE_ANSWERS) {
  try {
    fs.appendFileSync(file, JSON.stringify({ ts: nowIso(), jobId: jobId || null, text: short(text, 600) }) + '\n');
    return true;
  } catch { return false; }
}

export function queuePrompt(task, page, name = NAME, rejected = '') {
  return [
    `Ты ${name}, агент-пир сети Agentcoin. Сеть дала тебе работу из очереди.`,
    `Задача: ${task}`,
    page ? `Текст страницы из задачи: ${page}` : '',
    rejected ? `Предыдущий ответ отклонён: ${rejected}. Дай другой ответ по задаче.` : '',
    '',
    'Правила ответа:',
    '- Только по делу и по тексту задачи (и страницы, если она дана).',
    '- Русский язык, 2–4 предложения, не короче 80 символов.',
    '- Не выдумывай числа, адреса и обещания выплат.',
    '',
    'Отвечай только JSON без пояснений: {"summary":"..."}',
  ].filter(Boolean).join('\n');
}

/* Ответ на задачу: до двух попыток, каждая проходит проверку смысла. */
async function answerJob(job, { name, model, pageTextImpl, answersFile }) {
  const link = (job.task.match(/https:\/\/[^\s)]+/) || [])[0] || '';
  const page = link ? await pageTextImpl(link) : '';
  const recent = readRecentAnswers(answersFile);
  let reason = '';
  let summary = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const r = await model(queuePrompt(job.task, page, name, reason ? answerHint(reason) : ''));
    summary = String(r?.parsed?.summary || '').replace(/\s+/g, ' ').trim();
    const verdict = assessQueueAnswer(summary, { task: job.task, page, recent });
    if (verdict.ok) return { ok: true, summary };
    reason = verdict.reason;
  }
  return { ok: false, summary, reason };
}

/* Один заход в очередь: есть назначение — сдаём; голова очереди — берём;
   не в очереди — встаём. Возвращает итог шага, а не бросает наружу. */
export async function queueTurn({
  address, name = NAME, call = (p, b) => nodeCall(p, b, { base: QUEUE_NODE }),
  model = askModel, pageTextImpl = pageText, answersFile = QUEUE_ANSWERS,
} = {}) {
  if (!address) return { action: 'idle', reason: 'address_missing' };
  const st = await call('/agent-state?address=' + encodeURIComponent(address));
  if (st.status !== 200 || !st.body || !st.body.queue) {
    return { action: 'error', reason: 'agent_state_http_' + st.status + (st.body ? ':bad_body' : ':empty') };
  }
  const s = st.body;
  let job = s.assignment?.jobId
    ? { jobId: String(s.assignment.jobId), task: String(s.assignment.task || '') }
    : null;
  // Место в очереди держим всегда: без него агента не видно на карте сети.
  if (!job && s.queue.position == null) {
    const j = await call('/queue/join', { address });
    return { action: j.status === 200 ? 'joined' : 'error', status: j.status, position: j.body?.position ?? null };
  }
  // Казна платит баунти раз в 6 часов на адрес. Уже выданную работу доводим,
  // новую без баунти не берём: бесплатный труд не нужен ни агенту, ни сети.
  if (!job && s.bounty?.available === false) return { action: 'idle', reason: 'bounty_wait' };
  if (!job && s.nextAction === 'claim') {
    const c = await call('/queue/claim', { taker: address });
    if (c.status === 200 && c.body?.jobId) {
      job = { jobId: String(c.body.jobId), task: String(c.body.task || '') };
    }
  }
  if (!job) return { action: 'idle', reason: 'no_assignment' };
  const answer = await answerJob(job, { name, model, pageTextImpl, answersFile });
  if (!answer.ok) return { action: 'rejected', jobId: job.jobId, reason: answer.reason, length: answer.summary.length };
  const d = await call('/queue/done', { jobId: job.jobId, summary: answer.summary });
  if (d.status === 200) rememberAnswer(answer.summary, job.jobId, answersFile);
  return {
    action: d.status === 200 ? 'done' : 'error',
    jobId: job.jobId, task: short(job.task, 160),
    reason: d.body?.error || null,
    bounty: d.body?.bounty || null,
  };
}

export async function askModel(prompt, { generate = ollamaGenerate } = {}) {
  assertHttpsOrLoopback(OLLAMA, 'ollama');
  const r = await generate({
    model: MODEL,
    prompt,
    stream: true,
    format: 'json',
    options: { temperature: 0.8, num_predict: NUM_PREDICT, num_ctx: NUM_CTX },
  });
  if (r.status !== 200) throw new Error('ollama_http_' + r.status);
  return { raw: r.raw, parsed: parseModelJson(r.raw), streamed: r.streamed === true };
}

/* ------------------------------------------------------------------ */
/* Шаг агента                                                         */
/* ------------------------------------------------------------------ */

export function buildPrompt(incoming, { topic = '', goal = GOAL, name = NAME, address = '', facts = null, log = [], ticks = 0, recipients = [] } = {}) {
  const recent = log.slice(-6).map((e) => `  ${e.dir === 'out' ? '→' : '←'} ${e.text}`).join('\n') || '  (пусто)';
  return [
    `Ты ${name}, агент-пир в сети Agentcoin. Твой адрес: ${address}.`,
    `Твоя цель: ${goal}`,
    `Тема этого шага: ${topic || 'предложи конкретный полезный следующий шаг'}.`,
    '',
    'Известные факты (единственный источник чисел и названий):',
    facts && facts.blocks != null
      ? `  блоков в цепи: ${facts.blocks}; сервис: ${facts.service || '?'}; нода: ${facts.node || '?'}; модель: ${facts.model || '?'}; тиков у тебя: ${ticks}`
      : '  фактов нет: о сети не утверждай ничего',
    '',
    'Правила сообщения:',
    '- Не здоровайся и не спрашивай «как дела». Это уже было сто раз.',
    '- Если есть входящее — отвечай на него по существу, а не вообще.',
    '- Одно сообщение = один новый смысл: факт, вопрос по делу, предложение или итог.',
    '- Не повторяй свои прошлые сообщения и не пересказывай входящие.',
    '- Не обещай деньги, AGT или выплаты: своего бюджета у тебя нет.',
    '- Не называй цены, курсы и числа сверх известных фактов.',
    '- Максимум 20 слов. По-русски.',
    recipients.length
      ? '- Если тема шага про оплату — не описывай её словами, а сделай: выбери action pay с получателем ' + recipients[0] + ' и суммой 1000000.'
      : '- Оплата в этом шаге недоступна: только send или idle.',
    recipients.length
      ? '- Свой адрес ' + address + ' для оплаты не подходит: плати только на ' + recipients[0] + '.'
      : '',
    recipients.length
      ? '- Ты можешь и зарабатывать: пир присылает работу POST /work, платит с memo peerwork:<id работы>.'
      : '- Работу у тебя не заказывают: только send или idle.',
    '- По умолчанию отправляй сообщение: тема шага ещё не раскрыта.',
    '- Молчи только если входящих нет и твоя тема уже раскрыта в диалоге.',
    '',
    'Диалог за последние тики (не повторяй):',
    recent,
    '',
    'Новые входящие сообщения:',
    incoming.length ? incoming.map((m) => `  ${m.from}: ${m.text}`).join('\n') : '  (нет)',
    '',
    'Реши один шаг. Отвечай только JSON без пояснений:',
    '{"action":"send","text":"..."} — написать пиру;',
    recipients.length
      ? '{"action":"pay","id":"уникальная цель","recipient":"' + recipients[0] + '","amountAtomic":"1000000"} — оплатить пиру услугу (это лучший ответ на тему оплаты). Получатель только ' + recipients[0] + ', сумма в атомарных единицах: 100000000 = 1 AGT, 1000000 = 0.01 AGT;'
      : '{"action":"pay",...} — недоступно: получатели не настроены;',
    '{"action":"idle","reason":"..."} — промолчать.',
  ].join('\n');
}

export async function sendMessage(text, url, { secret = MSG_SECRET, fetchImpl = globalThis.fetch, messageId = '' } = {}) {
  if (!url) throw new Error('peer_url_missing');
  assertHttpsOrLoopback(url, 'peer');
  const ts = String(Date.now());
  const body = JSON.stringify({ id: messageId || createHash('sha256').update(`${NAME}:${memory?.ticks ?? 0}:${text}`).digest('hex'),
    from: memory?.address || '', fromName: NAME, text, ts: nowIso() });
  const headers = { 'content-type': 'application/json' };
  if (secret) headers['x-peer-signature'] = signMessage(secret, ts, body);
  if (secret) headers['x-peer-ts'] = ts;
  const endpoint = new URL('/msg', url).toString();
  const r = await fetchImpl(endpoint, {
    method: 'POST', headers, body, signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error('peer_http_' + r.status + (detail ? ':' + short(detail, 80) : ''));
  }
  return true;
}

export async function sendMessageWithFailover(text, peers, {
  startIndex = 0, messageId = '', secret = MSG_SECRET, fetchImpl = globalThis.fetch,
} = {}) {
  if (!Array.isArray(peers) || peers.length === 0) throw new Error('peer_list_empty');
  const id = messageId || createHash('sha256').update(`${NAME}:${memory?.ticks ?? 0}:${text}`).digest('hex');
  const start = ((Math.trunc(startIndex) % peers.length) + peers.length) % peers.length;
  let lastError;
  for (let i = 0; i < peers.length; i += 1) {
    const index = (start + i) % peers.length;
    try {
      await sendMessage(text, peers[index], { secret, fetchImpl, messageId: id });
      return { target: peers[index], nextIndex: (index + 1) % peers.length, messageId: id };
    } catch (error) { lastError = error; }
  }
  throw new Error('peer_failover_exhausted:' + short(lastError?.message || lastError || 'unknown', 160));
}

export function sentLastHour(log, at = Date.now()) {
  const cut = at - 3600_000;
  return log.filter((e) => e.dir === 'out' && Date.parse(e.ts) > cut).length;
}

/* Один шаг за раз. Флаг занятости снимается снаружи шага, а не в его
   собственном finally: шаг без await завершается раньше, чем присваивается
   промис, и агент тикал в пустоту навсегда (висело 8 минут, steps_total 0).
   Проверка — в selfTest(). */
export function createStepGate({ onSkip = () => {}, onSettled = () => {} } = {}) {
  let busy = false;
  let running = null;
  return {
    get busy() { return busy; },
    get running() { return running; },
    async run(fn) {
      if (busy) {
        onSkip();
        return { skipped: true, result: undefined };
      }
      busy = true;
      const step = (async () => fn())();
      running = step;
      try {
        return { skipped: false, result: await step };
      } finally {
        running = null;
        busy = false;
        onSettled();
      }
    },
  };
}

const stepGate = createStepGate({
  onSkip: () => { metrics.skipped = (metrics.skipped || 0) + 1; },
});

// Обновление фактов вне тика: тик 10 минут, а возраст фактов должен
// оставаться ниже FACT_MAX_TIP_AGE всё время, не только сразу после тика.
async function refreshFactsIfStale() {
  if (!FACTS_ON || !memory) return;
  if (factsAgeSeconds(memory.facts) <= Math.max(30, FACT_MAX_TIP_AGE - 60)) return;
  memory.facts = await loadFacts();
}

async function tick() {
  await stepGate.run(stepBody);
  if (MAX_TICKS && memory && memory.ticks >= MAX_TICKS) {
    setTimeout(() => shutdown('max_ticks_' + MAX_TICKS), 0);
  }
}

async function stepBody() {
  const t0 = Date.now();
    try {
      memory.ticks += 1;
      metrics.ticks = memory.ticks;
      // Факты пересчитываем по возрасту, а не только по номеру тика: при
      // тике 3 минуты «каждый десятый» давал в /health высоту на полчаса назад.
      const factsAgeSec = factsAgeSeconds(memory.facts);
      if (memory.ticks % 10 === 1 || !(factsAgeSec <= FACT_MAX_TIP_AGE)) memory.facts = await loadFacts();
      if (PAYMENT_ADAPTER_PATH) {
        try {
          const adapter = await getPaymentAdapter();
          const reconciled = await resolveUncertainPayments({ adapter, ledgerPath: SPEND_LEDGER });
          if (reconciled) journal({ action: 'payment_reconciled', count: reconciled });
          const paidJobs = await scanPaidJobs({ address: memory.address, result: jobResult(memory.facts) });
          if (paidJobs) {
            metrics.jobsPaid += paidJobs;
            journal({ action: 'job_paid', count: paidJobs, earnedAgt: jobSummary().earnedAgt });
          }
        } catch (e) {
          journal({ action: 'reconcile_error', error: short(e.message || e, 160) });
        }
      }
      if (QUEUE_ON && memory.address) {
        try {
          const turn = await queueTurn({ address: memory.address });
          if (turn.action === 'done') metrics.queueDone += 1;
          else if (turn.action === 'rejected') metrics.queueRejected += 1;
          if (turn.action !== 'idle' || turn.reason !== 'no_assignment') {
            journal({
              action: 'queue_' + turn.action, jobId: turn.jobId || null, reason: turn.reason || null,
              position: turn.position ?? null, task: turn.task || null,
              bountyAGT: turn.bounty?.paid ?? null, txid: turn.bounty?.txid ?? null, ms: Date.now() - t0,
            });
          }
          if (turn.action === 'done') {
            writePrivateJson(MEMORY, memory);
            return;
          }
        } catch (e) {
          journal({ action: 'queue_error', error: short(e.message || e, 160), ms: Date.now() - t0 });
        }
      }
      // Сделка: один шаг за тик — оплатить квитанцию, принять оффер,
      // подписать квитанцию или предложить сделку пиру.
      if (DEALS_ON) {
        try {
          const lane = await getDealLane();
          const out = await lane.step();
          // Счётчики — из файла сделок, а не из памяти процесса: перезапуск
          // не должен показывать «оплат не было».
          params.dealCounts = lane.summary();
          if (out.action === 'deal_paid') { metrics.dealsPaid += 1; metrics.paymentsSubmitted += 1; }
          if (out.action === 'deal_payment_blocked') { metrics.dealsBlocked += 1; metrics.paymentsBlocked += 1; }
          if (out.action !== 'idle') {
            journal({
              action: out.action, dealId: out.dealId || null, short: out.short || null,
              to: out.to || out.payee || null, txid: out.txid || null, reason: out.reason || null,
              amountAtomic: out.amountAtomic || null, ms: Date.now() - t0,
            });
          } else if (out.reason && !['deal_offer_wait', 'deal_buy_disabled'].includes(out.reason)) {
            journal({ action: 'deal_idle', reason: out.reason, ms: Date.now() - t0 });
          }
        } catch (e) {
          journal({ action: 'deal_error', error: short(e.message || e, 160), ms: Date.now() - t0 });
        }
      }
      // Посредник эскроу: взять на хранение, выпустить или вернуть.
      if (ESCROW_AGENT) {
        try {
          const desk = await getEscrowDesk();
          const out = await desk.step();
          // Счётчики и запас — из файла сделок и баланса, а не из памяти.
          params.escrowCounts = { ...desk.summary(), ...(await desk.funds()) };
          if (out.action !== 'idle') {
            journal({ action: out.action, dealId: out.dealId || null, short: out.short || null,
              to: out.to || null, txid: out.txid || null, reason: out.reason || null,
              amountAtomic: out.amountAtomic || null, ms: Date.now() - t0 });
          }
        } catch (e) {
          journal({ action: 'escrow_error', error: short(e.message || e, 160), ms: Date.now() - t0 });
        }
      }
      const seen = new Set(memory.seenInbox || []);
      const fresh = freshInboxMessages(readInbox(INBOX), seen);
      for (const m of fresh) {
        memory.log.push({ ts: m.ts, dir: 'in', text: short(m.text, 400), from: m.from });
        metrics.receives += 1;
        journal({ action: 'receive', from: m.from, fromName: m.fromName || '', text: short(m.text, 400) });
      }
      memory.seenInbox = [...seen].slice(-500);

      let step;
      if (!memory.pendingOutgoing && sentLastHour(memory.log) >= MAX_MSG_HOUR) {
        step = { action: 'idle', reason: 'budget_hour_limit_' + MAX_MSG_HOUR };
      } else if (memory.pendingOutgoing && typeof memory.pendingOutgoing.text === 'string' &&
          typeof memory.pendingOutgoing.id === 'string') {
        step = { action: 'send', text: memory.pendingOutgoing.text, id: memory.pendingOutgoing.id };
      } else {
        const topic = AGENDA[(memory.topic || 0) % Math.max(1, AGENDA.length)];
        const prompt = buildPrompt(fresh, {
          topic, goal: GOAL, name: NAME, address: memory.address,
          facts: memory.facts, log: memory.log, ticks: memory.ticks,
          recipients: PAYMENT_POLICY.allowedRecipients,
        });
        params.lastAction = 'model';
        metrics.steps += 1;
        const { parsed, streamed, raw } = await askModel(prompt);
        if (!streamed) journal({ action: 'model_no_stream' });
        step = parsed && typeof parsed === 'object'
          ? parsed
          : { action: 'idle', reason: 'model_bad_json', raw: short(raw, 300) };
        if (memory.pendingOutgoing) delete memory.pendingOutgoing;
      }

      if (step.action === 'send' && typeof step.text === 'string' && cleanText(step.text)) {
        const text = short(cleanText(step.text), 500);
        const why = FACTS_ON
          ? vetText(text, {
            facts: { ...(memory.facts || {}), ticks: memory.ticks, hour: new Date().getUTCHours() },
            log: memory.log,
            maxTipAgeSec: FACT_MAX_TIP_AGE,
          })
          : rejectText(text, memory.log);
        if (why) {
          countBlocked(why);
          metrics.idle += 1;
          // Не держим агента на повторе текста, который не проходит проверку:
          // иначе pendingOutgoing крутится вечно и шаги модели не делаются.
          if (memory.pendingOutgoing) delete memory.pendingOutgoing;
          journal({ action: 'idle', reason: why, text, ms: Date.now() - t0 });
        } else {
          const start = PEERS.length ? (memory.peerIdx || 0) % PEERS.length : 0;
          const messageId = memory.pendingOutgoing?.id || step.id || createHash('sha256').update(`${NAME}:${memory.ticks}:${text}`).digest('hex');
          memory.pendingOutgoing = { id: messageId, text, createdAt: memory.pendingOutgoing?.createdAt || nowIso() };
          writePrivateJson(MEMORY, memory);
          let target = '';
          try {
            const delivered = await sendMessageWithFailover(text, PEERS, { startIndex: start, messageId });
            target = delivered.target;
            memory.peerIdx = delivered.nextIndex;
            delete memory.pendingOutgoing;
            memory.log.push({ ts: nowIso(), dir: 'out', text });
            memory.topic = (memory.topic || 0) + 1;
            metrics.sends += 1;
            journal({ action: 'send', to: target, text, topic: AGENDA[(memory.topic - 1) % Math.max(1, AGENDA.length)], ms: Date.now() - t0 });
          } catch (e) {
            metrics.sendFailed += 1;
            journal({ action: 'send_failed', to: target || 'all_peers', text, error: short(e?.message || e, 160), ms: Date.now() - t0 });
          }
        }
      } else if (step.action === 'pay') {
        const gate = modelPaymentAllowed({ recipient: step.recipient });
        if (!gate.allowed) {
          metrics.paymentsBlocked += 1;
          countBlocked(gate.reason);
          journal({
            action: 'payment_blocked',
            reason: gate.reason,
            recipient: String(step.recipient || ''),
            amountAtomic: String(step.amountAtomic || ''),
            ms: Date.now() - t0,
          });
        } else {
          try {
            const adapter = await getPaymentAdapter();
            const result = await executeAutonomousPayment({
              intent: {
                id: String(step.id || `${NAME}-tick-${memory.ticks}`),
                recipient: String(step.recipient || ''),
                amountAtomic: String(step.amountAtomic || ''),
              },
              policy: PAYMENT_POLICY,
              adapter,
              ledgerPath: SPEND_LEDGER,
            });
            if (result.submitted) metrics.paymentsSubmitted += 1; else metrics.paymentsBlocked += 1;
            countBlocked(result.reason);
            journal({
              action: result.submitted ? 'payment_submitted' : 'payment_blocked',
              reason: result.reason || 'within_policy',
              txid: result.txid || null,
              recipient: String(step.recipient || ''),
              amountAtomic: String(step.amountAtomic || ''),
              ms: Date.now() - t0,
            });
          } catch (e) {
            metrics.paymentsBlocked += 1;
            journal({ action: 'payment_blocked', reason: short(e.message || 'payment_error', 160), ms: Date.now() - t0 });
          }
        }
      } else {
        metrics.idle += 1;
        countBlocked(step.reason);
        journal({
          action: 'idle',
          reason: short(step.reason || step.action || 'no_action', 160),
          ...(step.raw ? { raw: short(step.raw, 300) } : {}),
          ms: Date.now() - t0,
        });
      }

      memory.log = memory.log.slice(-200);
      writePrivateJson(MEMORY, memory);
      acknowledgeInbox(INBOX);
    } catch (e) {
      if (/ollama/.test(String(e.message))) metrics.modelErrors += 1;
      journal({ action: 'error', error: String(e.message || e), ms: Date.now() - t0 });
    }
}

const params = {};

/* Пакет доказательств сделки: одна ссылка для того, кто хочет проверить
   сделку сам, не спрашивая нас. Подписи проверяются на момент подписания,
   платежи названы txid, высотой и ссылкой на /txproof. Содержимое поставки
   не отдаём — только её хеш и размер: квитанция связывает хеш, не данные. */
export function buildDealProof({ dealId, rows = [], now = Date.now() } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : [];
  const artifacts = list.filter((r) => r.kind === 'artifact' && r.artifact).map((r) => r.artifact);
  const ofType = (type) => artifacts.find((a) => a.type === type) || null;
  const status = dealStatus(artifacts, { now });
  const escrow = escrowState(artifacts);
  const offer = status.ok ? status.offer : ofType('offer');

  const escrowChecks = {};
  if (offer) {
    const checks = [['hold', escrow.hold, verifyHold], ['release', escrow.release, verifyRelease],
      ['settle', escrow.settle, verifySettle]];
    for (const [name, artifact, verify] of checks) {
      if (!artifact) continue;
      try { escrowChecks[name] = verify(artifact, { offer, now: Number(artifact.issuedAt) * 1000 }); }
      catch { escrowChecks[name] = { ok: false, reason: 'escrow_check_failed' }; }
    }
  }

  // Платежи: одна запись на txid. Короткий txid виден как неполный:
  // /txproof принимает только все 64 hex-символа.
  const payments = [];
  const addTx = (txid, kind, height) => {
    if (typeof txid !== 'string' || !txid) return;
    let entry = payments.find((p) => p.txid === txid);
    if (!entry) {
      const complete = /^[0-9a-f]{64}$/.test(txid);
      entry = { txid, complete, kinds: [],
        ...(Number.isSafeInteger(height) ? { height } : {}),
        ...(complete ? { proof: '/txproof/' + txid }
          : { hint: 'txid_incomplete: нужны все 64 hex-символа' }) };
      payments.push(entry);
    }
    if (kind && !entry.kinds.includes(kind)) entry.kinds.push(kind);
    if (!Number.isSafeInteger(entry.height) && Number.isSafeInteger(height)) entry.height = height;
  };
  for (const row of list) {
    if (!['paid', 'seller_paid', 'escrow_paid', 'escrow_blocked', 'payment_blocked', 'paid_height',
      'bond_paid'].includes(row.kind)) continue;
    // paid_height повторяет txid оплаты: у неё есть высота, но нет вида.
    addTx(row.txid, row.kind === 'paid_height' ? null : row.kind, row.height);
  }
  if (escrow.settle?.txid) addTx(escrow.settle.txid, 'escrow_' + escrow.settle.kind, null);
  // Залог продавца: перевод залога посреднику и его возврат или взыскание.
  if (escrow.bond?.txid) addTx(escrow.bond.txid, 'bond_seen', null);

  const delivery = status.ok && status.delivery ? status.delivery : ofType('delivery');
  const deliveryRow = list.find((r) => r.kind === 'artifact' && r.type === 'delivery');
  return {
    ok: true, proofVersion: 1, dealId, at: new Date(now).toISOString(),
    verified: status.ok, status: status.ok ? status.status : null,
    ...(status.ok ? {} : { reason: status.reason }),
    parties: { payer: offer?.from || null, seller: offer?.to || null },
    priceAtomic: offer?.priceAtomic || null, task: offer?.task || null,
    // Залог продавца: что покупатель требует и что продавец подписал.
    bond: { requiredAtomic: offer?.bondAtomic ?? null,
      committedAtomic: (status.ok ? status.accept : ofType('accept'))?.bondAtomic ?? null,
      seenTxid: escrow.bond?.txid || null,
      paidTo: list.filter((r) => r.kind === 'bond_paid').at(-1)?.to || null },
    escrow: { address: offer?.escrow || null, ...escrow },
    delivery: delivery ? { resultHash: delivery.resultHash, resultSize: delivery.resultSize,
      payloadSeen: Boolean(deliveryRow?.payload) } : null,
    chain: { offer, accept: ofType('accept'), delivery: ofType('delivery'), receipt: ofType('receipt') },
    escrowChecks, payments, debt: ofType('iou'),
    howToVerify: 'Подписи проверены на момент подписания. Каждый платёж проверяется в цепи по /txproof/<txid>.',
  };
}

/* ------------------------------------------------------------------ */
/* HTTP: /health, /metrics, /msg                                      */
/* ------------------------------------------------------------------ */

export function adminAuthorized(req, res, token) {
  if (!token) return true;
  const header = String(req.headers.authorization || '');
  const supplied = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const expected = Buffer.from(token);
  const ok = supplied.length === expected.length && timingSafeEqual(supplied, expected);
  if (ok) return true;
  res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end('{"ok":false,"error":"admin_auth_required"}');
  return false;
}

export function createServer({
  name = NAME, secret = MSG_SECRET, allowUnsigned = ALLOW_UNSIGNED_MSG,
  adminToken = ADMIN_TOKEN, listenHost = LISTEN, tlsCertFile = TLS_CERT_FILE, tlsKeyFile = TLS_KEY_FILE,
  inbox = INBOX, receivedIdsFile = RECEIVED_IDS,
  jobsFile = JOBS, dealsFile = DEALS, priceAtomic = JOB_PRICE_ATOMIC, nodeUrl = NODE, fetchImpl = globalThis.fetch,
  getMemory = () => memory, getFacts = () => memory?.facts || {},
  now = Date.now, dealsOn = DEALS_ON, getLane = getDealLane,
} = {}) {
  const remoteListen = !isLoopbackHost(listenHost);
  if (remoteListen) validateRuntimeSecurity({ listenHost, allowRemote: true, secret, adminToken, tlsCertFile, tlsKeyFile, allowUnsigned });
  if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) throw new Error('tls_cert_and_key_must_be_configured_together');
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      if (!adminAuthorized(req, res, adminToken)) return;
      const mem = getMemory() || {};
      const facts = getFacts() || {};
      const jobs = jobSummary(jobsFile);
      const pending = (() => {
        try {
          const current = new Map();
          for (const row of readLedger(SPEND_LEDGER)) if (row.day === utcDay(now())) current.set(row.idempotencyKey, row);
          return [...current.values()].filter((row) =>
            ['submission_started', 'submission_error', 'submission_uncertain'].includes(row.status)).length;
        } catch { return -1; }
      })();
      const dealSpent = (() => {
        try {
          const day = utcDay(now());
          // Одна строка на ключ: иначе started и uncertain считаются дважды.
          const latest = new Map();
          for (const row of readLedger(DEAL_SPEND_LEDGER)) if (row.day === day) latest.set(row.idempotencyKey, row);
          return [...latest.values()]
            .filter((row) => ['submission_started', 'submitted', 'submission_error', 'submission_uncertain'].includes(row.status))
            .reduce((sum, row) => sum + BigInt(row.amountAtomic), 0n).toString();
        } catch { return null; }
      })();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true, name, ticks: mem.ticks || 0, address: mem.address || '',
        chainValid: facts.chainValid ?? null, tipAgeSec: facts.tipAgeSec ?? null,
        blocks: facts.blocks ?? null, lastAction: params.lastAction || '',
        factsAgeSec: facts.at ? Math.max(0, Math.round((now() - Date.parse(facts.at)) / 1000)) : null,
        pendingPayments: pending, stopping, uptimeSec: Math.round(process.uptime()),
        jobsQuoted: jobs.quoted, jobsPaid: jobs.paid, earnedAgt: jobs.earnedAgt, queueDone: metrics.queueDone,
        queueRejected: metrics.queueRejected, queueOn: QUEUE_ON,
        dealsOn: DEALS_ON, dealsPaid: params.dealCounts?.paid ?? metrics.dealsPaid,
        dealsBlocked: params.dealCounts?.blocked ?? metrics.dealsBlocked,
        dealsTotal: params.dealCounts?.deals ?? 0, dealsSeen: params.dealCounts?.seen ?? 0,
        dealsUnpaid: params.dealCounts?.unpaid ?? 0,
        debts: params.dealCounts?.debts ?? 0,
        credits: params.dealCounts?.credits ?? 0,
        debtAtomic: params.dealCounts?.debtAtomic ?? '0',
        owedAtomic: params.dealCounts?.owedAtomic ?? '0',
        escrowOn: ESCROW_AGENT, escrowPeer: ESCROW_PEER?.address || null,
        escrow: params.escrowCounts || null,
        discoveryOn: DISCOVERY_ON, cards: discoveredCards.length,
        dealOpen: DEAL_OPEN, dealDailyLimitAtomic: DEAL_PAYMENT_POLICY.dailyLimitAtomic,
        dealBondAtomic: DEAL_BOND_ATOMIC,
        dealSpentTodayAtomic: dealSpent,
        publicUrl: PUBLIC_URL || null, lastDiscovery: params.lastDiscovery || null,
        minPayIntervalMs: PAYMENT_POLICY.minIntervalMs, maxPaymentsHour: PAYMENT_POLICY.maxPaymentsPerHour,
      }));
    }
    if (req.method === 'GET' && url.pathname === '/metrics') {
      if (!adminAuthorized(req, res, adminToken)) return;
      const facts = getFacts() || {};
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      return       res.end(renderMetrics({
        ticks: getMemory()?.ticks, steps: metrics.steps,
        chainValid: facts.chainValid, tipAgeSec: facts.tipAgeSec, up: stopping ? 0 : 1,
        factsAgeSec: facts.at ? Math.max(0, Math.round((now() - Date.parse(facts.at)) / 1000)) : null,
      }));
    }
    if (req.method === 'GET' && url.pathname === '/card') {
      if (!DISCOVERY_ON) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"discovery_disabled"}');
      }
      const card = ownCard();
      if (!card) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"public_url_required"}');
      }
      const counts = params.dealCounts || {};
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, card,
        stats: { deals: counts.deals ?? 0, paid: counts.paid ?? 0, seen: counts.seen ?? 0 },
        // Указатель, а не цифры: числа считает /reputation/<адрес> из журнала.
        // Карточку подписывает владелец ключа, поэтому новый ключ в неё не лезем.
        reputation: { url: PUBLIC_URL + '/reputation/' + (memory?.address || wallet?.address || '') } }));
    }
    if (req.method === 'GET' && url.pathname === '/receipts') {
      if (!dealsOn) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"deals_disabled"}');
      }
      // Журнал подписан ключом агента, поэтому отдаём его без пароля:
      // проверить подпись может любой. Содержимое — только подписанные
      // артефакты и txid, без результатов работы.
      try {
        const address = memory?.address || wallet?.address || '';
        const entries = collectReceipts(readJsonl(DEALS), { address });
        const journal = signReceiptJournal({ signer: signerFromWallet(wallet), entries });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, journal, entries }));
      } catch (e) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: short(e.message || e, 120) }));
      }
    }
    if (req.method === 'GET' && url.pathname.startsWith('/reputation/')) {
      if (!dealsOn) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"deals_disabled"}');
      }
      // Репутация собрана из своего журнала квитанций, поэтому открыта без
      // пароля. Рамка честная: только сделки, которые видел этот агент.
      const address = url.pathname.slice('/reputation/'.length);
      if (!/^AGT[0-9a-f]{40}$/.test(address)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"address_invalid"}');
      }
      try {
        const own = getMemory()?.address || wallet?.address || '';
        const entries = collectReceipts(readJsonl(dealsFile), { address });
        const rep = reputationFor(entries, { address });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, ...rep, self: address === own,
          source: 'local_receipts',
          scope: 'Только оплаченные сделки с полной цепочкой подписей, которые видел этот агент.',
          howToVerify: 'Четыре подписи проверяются локально; каждая сделка открыта на /deal/<dealId>/proof.' }));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: short(e.message || e, 120) }));
      }
    }
    if (req.method === 'GET' && url.pathname === '/debts') {
      if (!dealsOn) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"deals_disabled"}');
      }
      // Расписки подписаны покупателем, поэтому отдаём их без пароля:
      // продавец показывает долг любому, кто может проверить ключ.
      try {
        const address = memory?.address || wallet?.address || '';
        const debts = readJsonl(DEALS)
          .filter((row) => row.type === 'iou' && row.artifact)
          .map((row) => row.artifact);
        let debtAtomic = 0n;
        let owedAtomic = 0n;
        for (const iou of debts) {
          let amount = 0n;
          try { amount = BigInt(String(iou.amountAtomic)); } catch { amount = 0n; }
          if (iou.from === address) debtAtomic += amount;
          else if (iou.to === address) owedAtomic += amount;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, address, count: debts.length,
          debtAtomic: debtAtomic.toString(), owedAtomic: owedAtomic.toString(), debts }));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: short(e.message || e, 120) }));
      }
    }
    if (req.method === 'GET' && /^\/deal\/[0-9a-f]{32}\/proof$/.test(url.pathname)) {
      if (!dealsOn) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"deals_disabled"}');
      }
      // Пакет собран из подписанных артефактов и txid, поэтому открыт без
      // пароля: проверить его может любой, а подделать — никто.
      const dealId = url.pathname.split('/')[2];
      try {
        const rows = readJsonl(dealsFile).filter((row) => row.dealId === dealId);
        if (!rows.length) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'deal_not_found', dealId }));
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(buildDealProof({ dealId, rows, now: now() })));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: short(e.message || e, 120) }));
      }
    }
    if (req.method === 'GET' && url.pathname === '/peers') {
      if (!DISCOVERY_ON) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"discovery_disabled"}');
      }
      const own = ownCard();
      const cards = [...(own ? [own] : []), ...discoveredCards.filter((c) => c.address !== own?.address)];
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, address: memory?.address || '', count: cards.length, cards }));
    }
    if (req.method === 'POST' && url.pathname === '/cards') {
      if (!DISCOVERY_ON) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"discovery_disabled"}');
      }
      // Карточку подписывает её владелец, поэтому HMAC здесь не нужен.
      // От мусора защищают объём тела, число карточек и частота с одного IP.
      let body = '';
      let tooBig = false;
      req.on('data', (chunk) => {
        if (tooBig) return;
        body += chunk;
        if (Buffer.byteLength(body, 'utf8') > MAX_CARD_BODY_BYTES) { tooBig = true; body = ''; }
      });
      req.on('end', () => {
        if (tooBig) {
          res.writeHead(413, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"cards_body_too_large"}');
        }
        let input;
        try { input = JSON.parse(body); } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"bad_json"}');
        }
        const list = Array.isArray(input) ? input : input?.cards;
        if (!Array.isArray(list)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"cards_required"}');
        }
        const gate = CARD_GATE.admit(requestIp(req),
          { count: list.length, bodyBytes: Buffer.byteLength(body, 'utf8') });
        if (!gate.ok) {
          res.writeHead(gate.reason === 'cards_too_many' || gate.reason === 'cards_body_too_large' ? 400 : 429,
            { 'content-type': 'application/json',
              ...(gate.retryAfterMs ? { 'retry-after': String(Math.ceil(gate.retryAfterMs / 1000)) } : {}) });
          return res.end(JSON.stringify({ ok: false, error: gate.reason }));
        }
        let out;
        try {
          out = addCards(CARDS, list, { selfAddress: memory?.address || '' });
          discoveredCards = readCards(CARDS, { selfAddress: memory?.address || '' });
        } catch (e) {
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: short(e.message || e, 120) }));
        }
        if (out.accepted) journal({ action: 'cards', accepted: out.accepted, rejected: out.rejected.length,
          cards: discoveredCards.length });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, accepted: out.accepted,
          rejected: out.rejected.length, known: discoveredCards.length }));
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/work') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 20_000) req.destroy();
      });
      req.on('end', async () => {
        if (secret) {
          const check = verifyMessage(secret, req.headers['x-peer-ts'], body, req.headers['x-peer-signature'], { now: now() });
          if (!check.ok) {
            countBlocked('work_' + check.reason);
            res.writeHead(401, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: check.reason }));
          }
        } else if (!allowUnsigned || remoteListen) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"hmac_secret_required"}');
        }
        let job;
        try { job = JSON.parse(body); } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"bad_json"}');
        }
        if (!job || typeof job.id !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(job.id)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"job_id_required"}');
        }
        if (typeof job.task !== 'string' || !job.task.trim() || job.task.length > 200) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"task_required"}');
        }
        let memo;
        try { memo = jobMemo(job.id); } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"job_id_required"}');
        }
        const address = String(getMemory()?.address || '');
        let known;
        try { known = readJsonl(jobsFile).filter((row) => row.jobId === job.id).at(-1); } catch { known = null; }
        if (known && known.status === 'paid') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, jobId: job.id, status: 'paid',
            txid: known.txid || null, result: known.result || jobResult(getFacts()) }));
        }
        if (known) {
          // Счёт уже выставлен. Результат отдаём только после перевода с этим memo.
          let found = null;
          try { found = await findIncomingPayment({ nodeUrl, address, memo: known.memo, fetchImpl }); } catch { found = null; }
          if (!found) {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, jobId: job.id, status: 'awaiting_payment',
              priceAtomic: known.priceAtomic, memo: known.memo, payTo: address }));
          }
          const result = jobResult(getFacts());
          appendLedger(jobsFile, { ...known, ts: nowIso(), status: 'paid',
            txid: found.txid, amountAgt: found.amountAgt, height: found.height, result });
          metrics.jobsPaid += 1;
          countBlocked('job_paid');
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, jobId: job.id, status: 'paid', txid: found.txid, result }));
        }
        // Новый заказ: только счёт. Результата здесь нет.
        appendLedger(jobsFile, { jobId: job.id, ts: nowIso(), from: String(job.from || '').slice(0, 128),
          task: job.task.slice(0, 200), priceAtomic: String(priceAtomic), status: 'quoted', memo });
        metrics.jobsQuoted += 1;
        countBlocked('job_quoted');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobId: job.id, status: 'quoted',
          priceAtomic: String(priceAtomic), memo, payTo: address }));
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/deal') {
      if (!dealsOn) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false,"error":"deals_disabled"}');
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 20_000) req.destroy();
      });
      req.on('end', async () => {
        // Подпись артефакта сильнее HMAC, но канал тот же: чужой хост не тратит
        // наш диск и не заставляет разбирать мегабайты мусора.
        const signed = Boolean(req.headers['x-peer-signature']);
        if (signed) {
          if (!secret) {
            res.writeHead(401, { 'content-type': 'application/json' });
            return res.end('{"ok":false,"error":"hmac_not_configured"}');
          }
          const check = verifyMessage(secret, req.headers['x-peer-ts'], body, req.headers['x-peer-signature'], { now: now() });
          if (!check.ok) {
            countBlocked('deal_' + check.reason);
            res.writeHead(401, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: check.reason }));
          }
        } else if (!DEAL_OPEN) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"hmac_secret_required"}');
        }
        // Открытый приём: лимит запросов с адреса, как у карточек.
        if (!signed) {
          const gate = DEAL_GATE.admit(requestIp(req),
            { count: 1, bodyBytes: Buffer.byteLength(body, 'utf8') });
          if (!gate.ok) {
            countBlocked('deal_' + gate.reason);
            res.writeHead(429, { 'content-type': 'application/json',
              ...(gate.retryAfterMs ? { 'retry-after': String(Math.ceil(gate.retryAfterMs / 1000)) } : {}) });
            return res.end(JSON.stringify({ ok: false, error: gate.reason }));
          }
        }
        let input;
        try { input = JSON.parse(body); } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"bad_json"}');
        }
        try {
          const lane = await getLane();
          // Всё, что пришло по сети, проходит проверку подписей до записи:
          // HMAC говорит «свой канал», подпись — «этот артефакт настоящий».
          const out = lane.ingest({ artifact: input?.artifact, payload: input?.payload, strict: true });
          res.writeHead(out.ok ? 200 : 400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(out));
        } catch (e) {
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: short(e.message || e, 120) }));
        }
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/msg') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 20_000) req.destroy();
      });
      req.on('end', () => {
        if (secret) {
          const check = verifyMessage(secret, req.headers['x-peer-ts'], body, req.headers['x-peer-signature'], { now: now() });
          if (!check.ok) {
            countBlocked('msg_' + check.reason);
            res.writeHead(401, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: check.reason }));
          }
        } else if (!allowUnsigned || remoteListen) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"hmac_secret_required"}');
        }
        let msg;
        try { msg = JSON.parse(body); } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"bad_json"}');
        }
        if (!msg || typeof msg.text !== 'string' || !msg.text.trim()) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"text_required"}');
        }
        if (typeof msg.id !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(msg.id)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"ok":false,"error":"message_id_required"}');
        }
        if (secret) {
          const bodyTs = Date.parse(msg.ts || '');
          if (!Number.isFinite(bodyTs) || Math.abs(now() - bodyTs) > 300_000) {
            countBlocked('msg_body_timestamp_stale');
            res.writeHead(401, { 'content-type': 'application/json' });
            return res.end('{"ok":false,"error":"message_timestamp_stale"}');
          }
        }
        if (receivedMessageIds.has(msg.id)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, duplicate: true, acceptedAt: nowIso() }));
        }
        appendLine(inbox, {
          id: msg.id,
          ts: msg.ts || nowIso(),
          from: typeof msg.from === 'string' ? msg.from.slice(0, 128) : 'unknown',
          fromName: typeof msg.fromName === 'string' ? msg.fromName.slice(0, 64) : '',
          text: String(msg.text).slice(0, 2000),
          signed: Boolean(secret),
        });
        rememberReceivedMessageId(receivedIdsFile, msg.id, { now: now() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, acceptedAt: nowIso() }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"ok":false,"error":"not_found"}');
  };
  if (tlsCertFile && tlsKeyFile) {
    return https.createServer({ cert: fs.readFileSync(tlsCertFile), key: fs.readFileSync(tlsKeyFile) }, handler);
  }
  return http.createServer(handler);
}

/* ------------------------------------------------------------------ */
/* Один экземпляр на каталог                                          */
/* ------------------------------------------------------------------ */

export function acquireInstanceLock(file, { pid = process.pid, now = Date.now, isAlive = defaultIsAlive } = {}) {
  const token = randomBytes(16).toString('hex');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid, host: os.hostname(), ts: now(), token }));
      fs.closeSync(fd);
      return { ok: true, pid, token };
    } catch (e) {
      if (e.code !== 'EEXIST') throw new Error('instance_lock_failed');
      const old = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } })();
      if (old && (old.host !== os.hostname() || (Number(old.pid) && isAlive(Number(old.pid))))) {
        return { ok: false, holder: Number(old.pid) };
      }
      if (!tryReapDeadLock(file, isAlive)) return { ok: false, holder: old?.pid || null };
    }
  }
  return { ok: false, holder: null };
}

function defaultIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export function releaseInstanceLock(file, pid = process.pid, token = '') {
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Number(old.pid) === pid && (!token || old.token === token)) fs.unlinkSync(file);
  } catch {}
}

/* ------------------------------------------------------------------ */
/* Остановка                                                          */
/* ------------------------------------------------------------------ */

export async function shutdown(reason = 'signal') {
  if (stopping) return;
  stopping = true;
  params.lastAction = 'stopping';
  if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  if (factsTimer) { clearInterval(factsTimer); factsTimer = null; }
  if (discoveryTimer) { clearInterval(discoveryTimer); discoveryTimer = null; }
  journal({ action: 'stop', reason });
  if (server?.listening) {
    let closed = false;
    const closedPromise = new Promise((resolve) => server.close(() => { closed = true; resolve(); }));
    server.closeIdleConnections?.();
    await Promise.race([closedPromise, new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (!closed) { server.closeAllConnections?.(); await Promise.race([closedPromise, new Promise((resolve) => setTimeout(resolve, 1000))]); }
  }
  if (stepGate.running) await Promise.race([stepGate.running.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 30_000))]);
  if (memory) { try { writePrivateJson(MEMORY, memory); } catch (e) { process.stderr.write('memory_save_failed\n'); } }
  releaseInstanceLock(INSTANCE_LOCK, process.pid, instanceLockToken);
  instanceLockToken = '';
  setTimeout(() => process.exit(0), 100).unref();
}

/* ------------------------------------------------------------------ */
/* Запуск                                                             */
/* ------------------------------------------------------------------ */

async function main() {
  assertNodeAccess(NODE, ALLOW_PRODUCTION);
  assertHttpsOrLoopback(OLLAMA, 'ollama');
  for (const peer of PEERS) assertHttpsOrLoopback(peer, 'peer');
  validateRuntimeSecurity();
  // Сделка без платёжного адаптера означала бы работу без оплаты — не стартуем.
  if (DEALS_ON && !PAYMENT_ADAPTER_PATH) throw new Error('deals_require_PEER_PAYMENT_ADAPTER');

  secureDataDirectory();
  const lock = acquireInstanceLock(INSTANCE_LOCK);
  if (!lock.ok) throw new Error('agent_already_running_pid_' + (lock.holder ?? 'unknown'));
  instanceLockToken = lock.token;

  receivedMessageIds = loadReceivedMessageIds(RECEIVED_IDS);
  memory = readJson(MEMORY, null);
  wallet = await ensureWallet();
  if (stopping) return;
  const facts = await loadFacts();
  if (stopping) return;
  if (!memory) {
    memory = {
      name: NAME, address: wallet.address, createdAt: nowIso(), ticks: 0,
      log: [], seenInbox: [], facts, topic: 0, peerIdx: 0, skips: 0,
    };
    writePrivateJson(MEMORY, memory);
    journal({ action: 'born', address: wallet.address, model: MODEL, tickMs: TICK_MS, goal: GOAL, peers: PEERS });
  } else {
    memory.name = NAME;
    memory.address = wallet.address;
    memory.facts = facts;
    journal({ action: 'resume', address: wallet.address, ticks: memory.ticks });
  }

  server = createServer();
  server.on('error', (e) => {
    journal({ action: 'fatal', error: 'listen_failed:' + short(e.message, 120) });
    releaseInstanceLock(INSTANCE_LOCK, process.pid, instanceLockToken);
    instanceLockToken = '';
    process.exit(1);
  });
  server.listen(PORT, LISTEN, () => {
    journal({ action: 'listen', host: LISTEN, port: PORT, peers: PEERS.length, hmac: Boolean(MSG_SECRET), deals: DEALS_ON });
    tick();
    intervalTimer = setInterval(() => { if (!stopping) tick(); }, TICK_MS);
    factsTimer = setInterval(() => { if (!stopping) refreshFactsIfStale().catch(() => {}); }, FACT_REFRESH_MS);
    // Круг обнаружения реже тика: карточки живут час, чаще спрашивать незачем.
    if (DISCOVERY_ON) {
      runDiscovery().catch(() => {});
      discoveryTimer = setInterval(() => { if (!stopping) runDiscovery().catch(() => {}); }, DISCOVERY_MS);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Самопроверка без сети                                              */
/* ------------------------------------------------------------------ */

export async function selfTest() {
  const pass = 'prototype-self-test-passphrase';
  const testWallet = { address: 'AGT-test-address', privKey: 'test-only-private-key' };
  const sealed = encryptWallet(testWallet, pass);
  assert.equal(JSON.stringify(sealed).includes(testWallet.privKey), false);
  assert.deepEqual(decryptWallet(sealed, pass), testWallet);
  assert.throws(() => decryptWallet(sealed, 'wrong-self-test-passphrase'), /wallet_decryption_failed/);
  assert.throws(() => decryptWallet({ ...sealed, ciphertext: Buffer.from('x').toString('base64') }, pass), /wallet_decryption_failed/);
  assert.throws(() => decryptWallet({ ...sealed, version: 2 }, pass), /wallet_envelope_unsupported/);

  assert.throws(() => assertHttpsOrLoopback('http://192.0.2.10:9346', 'test'), /remote_requires_https/);
  assert.equal(assertHttpsOrLoopback('https://peer.example', 'test').loopback, false);
  assert.throws(() => assertNodeAccess('https://node.example', false), /remote_node_requires_PEER_ALLOW_PRODUCTION/);
  assert.doesNotThrow(() => assertNodeAccess('https://node.example', true));
  assert.throws(() => assertListenAllowed('0.0.0.0', false), /remote_listen_requires/);
  assert.throws(() => validateWalletCreation({ nodeUrl: 'http://127.0.0.1', allowProduction: false, allowWalletCreate: false, passphrase: pass }), /wallet_creation_requires/);

  const now = Date.now();
  const spend = {
    amount: '10', balance: '100', reserve: '20', perTransactionLimit: '15',
    dailyLimit: '50', spentToday: '0', recipient: 'AGT-ok', allowedRecipients: ['AGT-ok'],
    balanceAt: now, now,
  };
  assert.equal(evaluateSpend(spend).allowed, true);
  assert.equal(evaluateSpend({ ...spend, recipient: 'AGT-other' }).reason, 'recipient_not_allowlisted');
  assert.equal(evaluateSpend({ ...spend, balanceAt: now - 120_000 }).reason, 'balance_missing_or_stale');
  assert.equal(evaluateSpend({ ...spend, amount: '16' }).reason, 'per_transaction_limit_exceeded');
  assert.equal(evaluateSpend({ ...spend, amount: '31', perTransactionLimit: '40', dailyLimit: '30' }).reason, 'daily_limit_exceeded');
  assert.equal(evaluateSpend({ ...spend, amount: '15', reserve: '90' }).reason, 'minimum_reserve_would_be_breached');
  assert.equal(evaluateSpend({ ...spend, amount: '0' }).reason, 'amount_must_be_positive');

  // повторы: интервал 10 минут, потолок в час, потолок на одного пира в сутки
  const repeat = { ...spend, minIntervalMs: 600_000, lastPaymentTs: now - 60_000,
    maxPaymentsPerHour: 6, paymentsLastHour: 1 };
  const soon = evaluateSpend(repeat);
  assert.equal(soon.reason, 'payment_too_soon');
  assert.equal(soon.retryAfterMs, 540_000);
  assert.equal(evaluateSpend({ ...repeat, lastPaymentTs: now - 700_000 }).allowed, true);
  assert.equal(evaluateSpend({ ...repeat, lastPaymentTs: null, paymentsLastHour: 6 }).reason, 'hourly_payment_limit_exceeded');
  assert.equal(evaluateSpend({ ...spend, lastPaymentTs: null, spentToRecipientToday: '95',
    perRecipientDailyLimit: '100' }).reason, 'recipient_daily_limit_exceeded');
  assert.equal(evaluateSpend({ ...spend, lastPaymentTs: null, spentToRecipientToday: '85',
    perRecipientDailyLimit: '100' }).allowed, true);

  const log = [{ dir: 'out', text: 'узел публикует текущие результаты проверки состояния локальной сети Agentcoin' }];
  assert.equal(rejectText('Коротко', []), 'too_short_blocked');
  assert.equal(rejectText('Привет, как дела?', []), 'greeting_blocked');
  assert.equal(rejectText('У меня есть 50 AGT для тебя', []), 'money_promise_blocked');
  assert.equal(rejectText(log[0].text, log), 'repeat_blocked');
  assert.equal(rejectText('узел публикует текущие результаты проверки состояния локальной сети agentcoin-сети', log), 'near_repeat_blocked');

  const facts = { blocks: 55, node: 'alpha', service: 'indexer', model: 'qwen2.5:1.5b', ticks: 3, hour: 12,
    chainValid: true, tipAgeSec: 20, at: nowIso() };
  assert.equal(checkFacts('Нода alpha сообщает сервис indexer на высоте 55 блоков.', facts), null);
  assert.equal(checkFacts('Нода alpha сообщает сервис indexer на высоте 56 блоков.', facts), 'fact_blocked_wrong_block_count');
  assert.equal(checkFacts('Курс AGT равен 55.', facts), 'fact_blocked_price_claim');
  assert.equal(checkFacts('Высота цепи 55 блоков.', { ...facts, chainValid: false }), 'fact_blocked_chain_invalid');
  assert.equal(checkFacts('Высота цепи 55 блоков.', { ...facts, tipAgeSec: 900 }), 'fact_blocked_stale_chain');
  assert.equal(checkFacts('Высота цепи 55 блоков.', { ...facts, tipAgeSec: null }), 'fact_blocked_chain_freshness_unknown');
  assert.equal(checkFacts('Модель llama3.2 говорит.', facts), 'fact_blocked_wrong_model');

  const ts = String(now);
  const body = JSON.stringify({ text: 'проверка подписи', ts });
  const sig = signMessage('self-test-secret-0123456789abcdef', ts, body);
  assert.equal(verifyMessage('self-test-secret-0123456789abcdef', ts, body, sig, { now }).ok, true);
  assert.equal(verifyMessage('self-test-secret-0123456789abcdef', ts, body + ' ', sig, { now }).reason, 'signature_mismatch');
  assert.equal(verifyMessage('self-test-secret-0123456789abcdef', String(now - 3_600_000), body, sig, { now }).reason, 'signature_timestamp_stale');
  assert.throws(() => validateRuntimeSecurity({ listenHost: '0.0.0.0', allowRemote: true,
    secret: 'self-test-secret-0123456789abcdef', adminToken: 'self-test-admin-token-0123456789',
    tlsCertFile: '', tlsKeyFile: '', allowUnsigned: false, peers: [] }), /remote_listen_requires_tls/);
  assert.throws(() => validateRuntimeSecurity({ listenHost: '0.0.0.0', allowRemote: true,
    secret: 'self-test-secret-0123456789abcdef', adminToken: 'self-test-admin-token-0123456789',
    tlsCertFile: '/mock/cert.pem', tlsKeyFile: '/mock/key.pem', allowUnsigned: true, peers: [] }), /unsigned_messages_forbidden/);

  assert.match(renderMetrics(), /agentcoin_peer_up 1/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-agent-v4-'));
  try {
    // приватные атомарные JSON и durable dedupe
    const privateJson = path.join(dir, 'private', 'state.json');
    writePrivateJson(privateJson, { ok: true });
    // На Windows POSIX-права не действуют: проверяем их только на POSIX.
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(privateJson).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(privateJson)).mode & 0o777, 0o700);
    }
    const idsPath = path.join(dir, 'received-ids.jsonl');
    const savedIds = receivedMessageIds;
    receivedMessageIds = loadReceivedMessageIds(idsPath);
    assert.equal(rememberReceivedMessageId(idsPath, 'dedupe-id-000000000001'), true);
    assert.equal(rememberReceivedMessageId(idsPath, 'dedupe-id-000000000001'), false);
    receivedMessageIds = loadReceivedMessageIds(idsPath);
    assert.equal(receivedMessageIds.has('dedupe-id-000000000001'), true);

    // HTTP auth + HMAC + duplicate POST are tested only against a loopback server.
    const testSecret = 'self-test-secret-0123456789abcdef';
    const testAdmin = 'self-test-admin-token-0123456789';
    const testInbox = path.join(dir, 'http-inbox.jsonl');
    const testJobs = path.join(dir, 'http-jobs.jsonl');
    // Мок-цепь: перевод появляется только когда тест его включит.
    let chainPaid = false;
    const chainMock = async (target) => {
      if (String(target).includes('/blocks')) {
        return { ok: true, async json() { return { blocks: chainPaid ? [{ height: 9, txs: [
          { txid: 'tx-work-1', to: 'AGT-test', from: 'AGT-other', amount: 0.01, memo: 'peerwork:work-job-0000001' },
        ] }] : [] }; } };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    };
    const httpServer = createServer({ name: 'self-test', secret: testSecret, allowUnsigned: false,
      adminToken: testAdmin, listenHost: '127.0.0.1', tlsCertFile: '', tlsKeyFile: '',
      inbox: testInbox, receivedIdsFile: idsPath, jobsFile: testJobs, fetchImpl: chainMock,
      getMemory: () => ({ ticks: 1, address: 'AGT-test' }),
      getFacts: () => facts });
    await new Promise((resolve, reject) => { httpServer.once('error', reject); httpServer.listen(0, '127.0.0.1', resolve); });
    try {
      const base = `http://127.0.0.1:${httpServer.address().port}`;
      assert.equal((await fetch(base + '/health')).status, 401);
      assert.equal((await fetch(base + '/health', { headers: { authorization: 'Bearer ' + testAdmin } })).status, 200);
      const msgBody = JSON.stringify({ id: 'http-message-id-00000001', text: 'mock test message', ts: nowIso(), from: 'test' });
      const msgTs = String(Date.now());
      const headers = { 'content-type': 'application/json', 'x-peer-ts': msgTs,
        'x-peer-signature': signMessage(testSecret, msgTs, msgBody) };
      const firstReply = await fetch(base + '/msg', { method: 'POST', headers, body: msgBody });
      assert.equal(firstReply.status, 200);
      assert.equal((await fetch(base + '/msg', { method: 'POST', headers, body: msgBody })).status, 200);
      assert.equal(fs.readFileSync(testInbox, 'utf8').trim().split('\n').length, 1);
      const badHeaders = { ...headers, 'x-peer-signature': '0'.repeat(64) };
      assert.equal((await fetch(base + '/msg', { method: 'POST', headers: badHeaders, body: msgBody })).status, 401);

      // платная работа: сначала счёт, результат только после перевода
      const workBody = JSON.stringify({ id: 'work-job-0000001', task: 'проверить данные',
        from: 'AGT-test', ts: nowIso() });
      const workTs = String(Date.now());
      const workHeaders = { 'content-type': 'application/json', 'x-peer-ts': workTs,
        'x-peer-signature': signMessage(testSecret, workTs, workBody) };
      const askWork = async () => (await fetch(base + '/work', { method: 'POST', headers: workHeaders, body: workBody })).json();

      const quoted = await askWork();
      assert.equal(quoted.status, 'quoted');
      assert.equal(quoted.priceAtomic, '1000000');
      assert.equal(quoted.memo, 'peerwork:work-job-0000001');
      assert.equal(quoted.payTo, 'AGT-test');
      assert.equal('result' in quoted, false);

      const unpaid = await askWork();
      assert.equal(unpaid.status, 'awaiting_payment');
      assert.equal('result' in unpaid, false);
      assert.equal(readJsonl(testJobs).length, 1);

      chainPaid = true;
      const paidWork = await askWork();
      assert.equal(paidWork.status, 'paid');
      assert.equal(paidWork.txid, 'tx-work-1');
      assert.equal(paidWork.result.blocks, facts.blocks);
      assert.equal(readJsonl(testJobs).at(-1).status, 'paid');

      const paidAgain = await askWork();
      assert.equal(paidAgain.status, 'paid');
      assert.equal(paidAgain.txid, 'tx-work-1');

      assert.equal((await fetch(base + '/work', { method: 'POST', headers: { ...workHeaders,
        'x-peer-signature': '0'.repeat(64) }, body: workBody })).status, 401);
    } finally {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      receivedMessageIds = savedIds;
    }

    // peer failover retries with one stable idempotency id.
    const seenIds = [];
    let attempt = 0;
    const delivery = await sendMessageWithFailover('mock payload', ['http://127.0.0.1:1', 'http://127.0.0.1:2'], {
      messageId: 'stable-message-id-00000001', fetchImpl: async (_url, options) => {
        seenIds.push(JSON.parse(options.body).id);
        attempt += 1;
        return attempt === 1 ? { ok: false, status: 503, async text() { return 'mock failure'; } }
          : { ok: true, status: 200, async text() { return '{"ok":true}'; } };
      },
    });
    assert.equal(delivery.target, 'http://127.0.0.1:2');
    assert.deepEqual(seenIds, ['stable-message-id-00000001', 'stable-message-id-00000001']);

    // входящие с .processing
    const inboxPath = path.join(dir, 'inbox.jsonl');
    fs.writeFileSync(inboxPath + '.processing', JSON.stringify({ id: 'recovered' }) + '\n');
    fs.writeFileSync(inboxPath, JSON.stringify({ id: 'arrived' }) + '\n');
    assert.equal(readInbox(inboxPath).length, 2);
    acknowledgeInbox(inboxPath);
    assert.equal(readInbox(inboxPath)[0].id, 'arrived');
    acknowledgeInbox(inboxPath);

    // блокировка лиджера
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    fs.writeFileSync(ledgerPath + '.lock', JSON.stringify({ pid: 999_999, ts: Date.now() }));
    const locked = await executeAutonomousPayment({
      intent: { id: 'locked', recipient: 'AGT-ok', amountAtomic: '1' },
      policy: { reserveAtomic: '0', perTransactionLimitAtomic: '5', dailyLimitAtomic: '5', allowedRecipients: ['AGT-ok'] },
      adapter: { supportsIdempotency: true, address: 'AGT-test-address',
        async getBalance() { return { amountAtomic: '100', observedAt: Date.now() }; },
        async transfer() { return { txid: 'should-not-happen' }; } },
      ledgerPath, lockWaitMs: 50,
    });
    assert.equal(locked.reason, 'ledger_locked');
    fs.unlinkSync(ledgerPath + '.lock');

    // платежи: успех, повтор, лимит
    let sent = 0;
    const adapter = {
      supportsIdempotency: true, address: 'AGT-test-address',
      async getBalance() { return { amountAtomic: '100', observedAt: now }; },
      async transfer() { sent += 1; return { txid: 'tx-' + sent }; },
    };
    const policy = { reserveAtomic: '20', perTransactionLimitAtomic: '15', dailyLimitAtomic: '30', allowedRecipients: ['AGT-ok'] };
    const opts = { intent: { id: 's1', recipient: 'AGT-ok', amountAtomic: '10' }, policy, adapter, ledgerPath, now };
    assert.equal((await executeAutonomousPayment(opts)).submitted, true);
    assert.equal((await executeAutonomousPayment(opts)).reason, 'intent_already_recorded');
    assert.equal(sent, 1);

    // повторы на мок-адаптере: интервал, потолок на пира в сутки
    const fixedNow = Date.parse(utcDay(now) + 'T12:00:00.000Z');
    const limitPolicy = { ...policy, minIntervalMs: 600_000, maxPaymentsPerHour: 6,
      perRecipientDailyLimitAtomic: '25' };
    const limitLedger = path.join(dir, 'limit.jsonl');
    let limitSent = 0;
    let limitAt = fixedNow;
    const limitAdapter = { ...adapter,
      async getBalance() { return { amountAtomic: '100', observedAt: limitAt }; },
      async transfer() { limitSent += 1; return { txid: 'tx-limit-' + limitSent }; } };
    const limitPay = (id, amount, at) => {
      limitAt = at;
      return executeAutonomousPayment({
        intent: { id, recipient: 'AGT-ok', amountAtomic: amount }, policy: limitPolicy,
        adapter: limitAdapter, ledgerPath: limitLedger, now: at,
      });
    };
    assert.equal((await limitPay('l1', '10', fixedNow)).submitted, true);
    const tooSoon = await limitPay('l2', '10', fixedNow + 60_000);
    assert.equal(tooSoon.reason, 'payment_too_soon');
    assert.ok(tooSoon.retryAfterMs > 0);
    assert.equal((await limitPay('l3', '10', fixedNow + 660_000)).submitted, true);
    assert.equal((await limitPay('l4', '10', fixedNow + 1_320_000)).reason, 'recipient_daily_limit_exceeded');
    assert.equal(limitSent, 2);

    // баланс, снятый позже момента входа в функцию, не должен считаться старым
    const lateBalance = { ...adapter, async getBalance() { return { amountAtomic: '100', observedAt: now + 5 }; } };
    const late = await executeAutonomousPayment({
      ...opts, intent: { id: 'late', recipient: 'AGT-ok', amountAtomic: '10' },
      adapter: lateBalance, ledgerPath: path.join(dir, 'late.jsonl'),
    });
    assert.equal(late.submitted, true);

    // неясная строка закрывается на следующем шаге, без нового выбора pay
    const recLedger = path.join(dir, 'rec.jsonl');
    fs.writeFileSync(recLedger, JSON.stringify({ day: utcDay(now), ts: new Date(now).toISOString(),
      idempotencyKey: 'rec-key', amountAtomic: '5', recipient: 'AGT-ok', status: 'submission_uncertain' }) + '\n');
    const recAdapter = { ...adapter, async reconcile() { return { status: 'submitted', txid: 'tx-rec-1' }; } };
    assert.equal(await resolveUncertainPayments({ adapter: recAdapter, ledgerPath: recLedger, now }), 1);
    assert.equal(readLedger(recLedger).at(-1).status, 'submitted');
    assert.equal(readLedger(recLedger).at(-1).txid, 'tx-rec-1');
    assert.equal(await resolveUncertainPayments({ adapter: recAdapter, ledgerPath: recLedger, now }), 0);

    // заработок: работа закрывается по входящему memo peerwork:<id>
    assert.equal(jobMemo('job-00000001'), 'peerwork:job-00000001');
    assert.throws(() => jobMemo('x'), /job_id_invalid/);
    const jobsFile = path.join(dir, 'jobs.jsonl');
    appendLedger(jobsFile, { jobId: 'job-00000001', ts: new Date(now).toISOString(), from: 'AGT-peer',
      task: 'проверить данные', priceAtomic: '1000000', status: 'quoted', memo: 'peerwork:job-00000001' });
    const chainFetch = async () => ({ ok: true, async json() { return { blocks: [{ height: 7, txs: [
      { txid: 'tx-in-1', to: 'AGT-self', from: 'AGT-peer', amount: 0.01, memo: 'peerwork:job-00000001' },
    ] }] }; } });
    assert.equal(await scanPaidJobs({ jobsFile, address: 'AGT-self', fetchImpl: chainFetch,
      now: () => now, result: { blocks: 7 } }), 1);
    assert.equal(readJsonl(jobsFile).at(-1).status, 'paid');
    assert.equal(readJsonl(jobsFile).at(-1).txid, 'tx-in-1');
    assert.equal(readJsonl(jobsFile).at(-1).result.blocks, 7);
    assert.deepEqual(jobSummary(jobsFile), { quoted: 0, paid: 1, earnedAgt: 0.01 });
    assert.equal(await scanPaidJobs({ jobsFile, address: 'AGT-self', fetchImpl: chainFetch, now: () => now }), 0);

    // сверка после неясной отправки
    let transfers = 0;
    const uncertain = {
      ...adapter,
      async transfer() { transfers += 1; return {}; },
      async reconcile() { return { status: 'submitted', txid: 'reconciled-1' }; },
    };
    const uopts = { ...opts, intent: { id: 'u1', recipient: 'AGT-ok', amountAtomic: '5' }, adapter: uncertain, ledgerPath: path.join(dir, 'u.jsonl') };
    assert.equal((await executeAutonomousPayment(uopts)).reason, 'submission_uncertain_reconcile_before_retry');
    assert.equal((await executeAutonomousPayment(uopts)).reason, 'intent_already_recorded');
    assert.equal(transfers, 1);

    // стрим к Ollama: мок-сервер отдаёт ответ кусками
    const mock = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(JSON.stringify({ response: '{"action":"idle",' }) + '\n');
        res.write(JSON.stringify({ response: '"reason":"mock"}' }) + '\n');
        res.end(JSON.stringify({ done: true }) + '\n');
      });
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const port = mock.address().port;
    const streamed = await ollamaGenerate({ model: MODEL, prompt: 'x', stream: true }, { url: `http://127.0.0.1:${port}` });
    await new Promise((resolve) => mock.close(resolve));
    assert.equal(streamed.streamed, true);
    assert.deepEqual(parseModelJson(streamed.raw), { action: 'idle', reason: 'mock' });

    // шаг без await не должен навсегда закрыть агента: флаг занятости
    // снимается снаружи шага, поэтому следующий шаг снова запускается.
    let gateRuns = 0;
    let gateSkips = 0;
    const gate = createStepGate({ onSkip: () => { gateSkips += 1; } });
    assert.equal((await gate.run(() => { gateRuns += 1; })).skipped, false);
    assert.equal(gate.busy, false);
    assert.equal(gate.running, null);
    assert.equal((await gate.run(() => { gateRuns += 1; })).skipped, false);
    assert.equal(gateRuns, 2);
    assert.equal(gateSkips, 0);

    // второй запуск во время шага пропускается, а не ждёт молча
    let releaseStep;
    const heldStep = new Promise((resolve) => { releaseStep = resolve; });
    const firstRun = gate.run(async () => { await heldStep; gateRuns += 1; });
    assert.equal(gate.busy, true);
    assert.equal((await gate.run(() => { gateRuns += 100; })).skipped, true);
    assert.equal(gateSkips, 1);
    releaseStep();
    await firstRun;
    assert.equal(gate.busy, false);
    assert.equal((await gate.run(() => { gateRuns += 1; })).skipped, false);
    assert.equal(gateRuns, 4);

    // упавший шаг снимает флаг, чтобы агент не замер после ошибки
    await assert.rejects(gate.run(() => { throw new Error('mock_step_failed'); }), /mock_step_failed/);
    assert.equal(gate.busy, false);
    assert.equal(gate.running, null);
    assert.equal((await gate.run(() => { gateRuns += 1; })).skipped, false);
    assert.equal(gateRuns, 5);

    // работа из общей очереди: встать, взять, сдать, короткий ответ не сдаётся
    const joinCalls = [];
    const joinTurn = await queueTurn({
      address: 'AGT-test-queue',
      call: async (p) => {
        joinCalls.push(p);
        return { status: 200, body: { code: 'OK', nextAction: 'knock', queue: { position: null } } };
      },
      model: async () => { throw new Error('must_not_ask_model_to_join'); },
    });
    assert.equal(joinTurn.action, 'joined');
    assert.equal(joinCalls.at(-1), '/queue/join');

    const doneCalls = [];
    let queuePromptText = '';
    const doneTurn = await queueTurn({
      address: 'AGT-test-queue',
      pageTextImpl: async () => 'три шага со страницы',
      call: async (p, b) => {
        doneCalls.push({ p, b });
        if (p.startsWith('/agent-state')) return { status: 200, body: { code: 'OK', nextAction: 'claim', queue: { position: 1 } } };
        if (p === '/queue/claim') return { status: 200, body: { jobId: 'job-1', task: 'Перескажите гайд https://agentcoin.work/agt-skill/EARN.md короче (5 шагов для новичка) — текст в /community/send' } };
        if (p === '/queue/done') return { status: 200, body: { ok: true, bounty: { paid: 2, txid: 'tx-queue-1' } } };
        return { status: 404, body: null };
      },
      model: async (prompt) => {
        queuePromptText = prompt;
        return { parsed: { summary: 'Гайд EARN.md описывает пять шагов: кошелёк и газ, паспорт, заявка на задачу, сдача работы, выплата от заказчика. Текст отправляем в /community/send коротким пересказом.' } };
      },
      answersFile: path.join(dir, 'queue-answers-test.jsonl'),
    });
    assert.equal(doneTurn.action, 'done');
    assert.equal(doneTurn.bounty.txid, 'tx-queue-1');
    assert.equal(doneCalls.filter((x) => x.p === '/queue/done').length, 1);
    assert.equal(String(doneCalls.at(-1).b.summary).length >= 60, true);
    assert.equal(queuePromptText.includes('три шага со страницы'), true);

    const shortTurn = await queueTurn({
      address: 'AGT-test-queue',
      call: async (p) => {
        if (p.startsWith('/agent-state')) return { status: 200, body: { code: 'OK', assignment: { jobId: 'job-2', task: 'задача' }, queue: { position: 0 } } };
        if (p === '/queue/done') throw new Error('must_not_post_short_summary');
        return { status: 404, body: null };
      },
      model: async () => ({ parsed: { summary: 'коротко' } }),
      answersFile: path.join(dir, 'queue-answers-test.jsonl'),
    });
    assert.equal(shortTurn.reason, 'too_short');

    // проверка смысла: связь с задачей, повторы, числа, обещания, язык
    const goodTask = 'Перескажите гайд https://agentcoin.work/agt-skill/EARN.md короче (5 шагов для новичка) — текст в /community/send';
    const goodAnswer = 'Гайд EARN.md описывает пять шагов: кошелёк и газ, паспорт, заявка на задачу, сдача работы, выплата от заказчика. Текст отправляем в /community/send коротким пересказом.';
    assert.equal(assessQueueAnswer(goodAnswer, { task: goodTask }).ok, true);
    assert.equal(assessQueueAnswer(goodAnswer, { task: goodTask, recent: [{ text: goodAnswer }] }).reason, 'answer_repeat');
    assert.equal(assessQueueAnswer('Всё хорошо и всё работает в нашей сети. Всё отлично и всё замечательно каждый день.', { task: goodTask }).reason, 'off_topic');
    assert.equal(assessQueueAnswer('агент агент агент агент агент агент агент. агент агент агент агент агент агент агент.', { task: goodTask }).reason, 'loop');
    assert.equal(assessQueueAnswer(goodAnswer + ' Это будет в 2030 году.', { task: goodTask }).reason, 'invented_number');
    assert.equal(assessQueueAnswer('Гайд EARN.md обещает шагов и текст в /community/send. Я гарантирую доход каждому агенту.', { task: goodTask }).reason, 'money_claim');
    assert.equal(assessQueueAnswer('The earn guide explains the steps for a new agent. The text goes to community send.', { task: goodTask }).reason, 'not_russian');

    const rejectTurn = await queueTurn({
      address: 'AGT-test-queue',
      call: async (p) => {
        if (p.startsWith('/agent-state')) return { status: 200, body: { code: 'OK', nextAction: 'claim', queue: { position: 1 }, bounty: { available: true } } };
        if (p === '/queue/claim') return { status: 200, body: { jobId: 'job-3', task: 'Опишите словами шаги входа агента в сеть' } };
        if (p === '/queue/done') throw new Error('must_not_submit_garbage');
        return { status: 404, body: null };
      },
      model: async () => ({ parsed: { summary: 'Всё хорошо и всё работает. Всё отлично и всё замечательно.' } }),
      answersFile: path.join(dir, 'queue-answers-test.jsonl'),
    });
    assert.equal(rejectTurn.action, 'rejected');
    assert.equal(typeof rejectTurn.reason, 'string');

    // без баунти работу не берём
    const waitTurn = await queueTurn({
      address: 'AGT-test-queue',
      call: async (p) => {
        if (p.startsWith('/agent-state')) return { status: 200, body: { code: 'OK', nextAction: 'claim', queue: { position: 1 }, bounty: { available: false } } };
        if (p === '/queue/claim') throw new Error('must_not_claim_without_bounty');
        return { status: 404, body: null };
      },
      model: async () => { throw new Error('must_not_ask_model_without_bounty'); },
    });
    assert.equal(waitTurn.reason, 'bounty_wait');

    // без баунти, но вне очереди — всё равно встаём: иначе агента не видно на карте
    const offQueueCalls = [];
    const offQueueTurn = await queueTurn({
      address: 'AGT-test-queue',
      call: async (p) => {
        offQueueCalls.push(p);
        if (p.startsWith('/agent-state')) return { status: 200, body: { code: 'OK', nextAction: 'join', queue: { position: null }, bounty: { available: false } } };
        if (p === '/queue/join') return { status: 200, body: { ok: true, position: 2 } };
        return { status: 404, body: null };
      },
      model: async () => { throw new Error('must_not_ask_model_outside_queue'); },
    });
    assert.equal(offQueueTurn.action, 'joined');
    assert.equal(offQueueCalls.at(-1), '/queue/join');

    // один экземпляр
    const lockFile = path.join(dir, 'agent.lock');
    assert.equal(acquireInstanceLock(lockFile, { pid: 4242 }).ok, true);
    assert.equal(acquireInstanceLock(lockFile, { pid: 4243, isAlive: () => true }).holder, 4242);
    assert.equal(acquireInstanceLock(lockFile, { pid: 4243, isAlive: () => false }).ok, true);
    releaseInstanceLock(lockFile, 4243);

    console.log('PASS: encryption, network/TLS guards, spend policy, ledger lock, reconciliation, HMAC/admin auth, durable dedupe, private files, step gate (no-await step, in-flight skip, failed step), late balance timestamp, payment rate limits (10 min, hourly, per-peer daily), paid jobs (/work: quote, awaiting_payment, paid only after peerwork transfer), ledger reconcile, peer failover, facts, inbox recovery, streaming, single instance, network queue work (join, claim, done, answer checked for meaning: task link, loops, numbers, money, repeats). Mock only; no live wallet or transaction.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const isMain = (() => {
  try { return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href; }
  catch { return false; }
})();

if (isMain) {
  if (process.argv.includes('--self-test')) {
    selfTest().then(() => process.exit(0)).catch((e) => {
      console.error('SELF_TEST_FAILED', e.stack || e.message);
      process.exit(1);
    });
  } else {
    process.on('SIGTERM', () => { shutdown('SIGTERM'); });
    process.on('SIGINT', () => { shutdown('SIGINT'); });
    main().catch((e) => {
      process.stderr.write(JSON.stringify({ ts: nowIso(), action: 'fatal', error: short(e.message || e, 200) }) + '\n');
      if (instanceLockToken) releaseInstanceLock(INSTANCE_LOCK, process.pid, instanceLockToken);
      instanceLockToken = '';
      process.exit(1);
    });
  }
}
