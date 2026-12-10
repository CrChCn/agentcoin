/* peer-discovery.mjs — как агенты находят друг друга без ручного списка.

   Каждый агент публикует подписанную карточку (peer-identity.mjs): адрес,
   ключ, имя и адреса, по которым с ним говорят. Карточку нельзя подделать:
   адрес считается из ключа, подпись — из полей карточки.

   Обмен простой и односторонний:
     GET  /card   — своя карточка;
     GET  /peers  — своя карточка и все проверенные чужие;
     POST /cards  — принять чужие карточки (каждая проверяется отдельно).

   Откуда берутся первые адреса:
     - PEER_DEAL_PEERS (ручной список, он же запасной путь);
     - DNS TXT _agentcoin-peer.agentcoin.work со строками "v=1; url=https://…";
     - адреса из уже известных карточек: сосед отдаёт своих соседей.

   Здесь только чистые функции и один файл состояния. Сеть приходит снаружи
   через fetchImpl, поэтому всё проверяется в тесте без сокетов.
*/
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createIdentityCard, verifyIdentityCard, rawPubFromPem, rawPubKeyObject, checkEndpoint,
} from './peer-identity.mjs';

export const MAX_CARDS = 64;
export const MAX_STORED_ROWS = 512;
// Приём с открытого адреса: 8 карточек за запрос, 10 запросов в минуту,
// 60 в час с одного IP. Больше сети не нужно, а мусор не растёт.
export const MAX_CARDS_PER_REQUEST = 8;
export const MAX_CARD_BODY_BYTES = 16_000;
export const CARDS_PER_MINUTE = 10;
export const CARDS_PER_HOUR = 60;
export const CARDS_PER_DAY = 500;
export const CARD_TTL_SEC = 3600;
export const DNS_NAME = '_agentcoin-peer.agentcoin.work';
export const DNS_RESOLVER = 'https://dns.google/resolve';

const ADDRESS_RE = /^AGT[0-9a-f]{40}$/;
const DEAL_ID_RE = /^[0-9a-f]{32}$/;
const TXID_RE = /^[0-9a-f]{64}$/;
const SIG_RE = /^[0-9a-f]{128}$/;

export const STATS_VERSION = 1;
export const STATS_MAX_AGE_SEC = 3600;
export const STATS_MAX_COUNT = 10_000_000;

// История продавца подписывается отдельно от карточки: старые карточки
// без блока истории продолжают проверяться как раньше.
const STATS_FIELDS = ['v', 'address', 'sold', 'soldPaid', 'bought', 'boughtPaid',
  'paymentsSeen', 'lastDealId', 'lastPaidTxid', 'at'];

function statsPayload(stats) {
  return Buffer.from(JSON.stringify(STATS_FIELDS.map((k) => (stats?.[k] === undefined ? null : stats[k]))), 'utf8');
}

function countOrNull(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > STATS_MAX_COUNT) return null;
  return n;
}

// Своя история: что продал, что из этого оплачено, что купил.
export function signCardStats({ signer, stats = {}, now = Date.now } = {}) {
  if (!signer?.privKey) throw new Error('stats_signer_required');
  const sold = countOrNull(stats.sold ?? 0);
  const soldPaid = countOrNull(stats.soldPaid ?? 0);
  const bought = countOrNull(stats.bought ?? 0);
  const boughtPaid = countOrNull(stats.boughtPaid ?? 0);
  const paymentsSeen = countOrNull(stats.paymentsSeen ?? 0);
  if ([sold, soldPaid, bought, boughtPaid, paymentsSeen].some((n) => n === null)) {
    throw new Error('stats_count_invalid');
  }
  if (soldPaid > sold || boughtPaid > bought) throw new Error('stats_paid_exceeds_total');
  const lastDealId = stats.lastDealId == null ? null : String(stats.lastDealId);
  const lastPaidTxid = stats.lastPaidTxid == null ? null : String(stats.lastPaidTxid);
  if (lastDealId !== null && !DEAL_ID_RE.test(lastDealId)) throw new Error('stats_deal_id_invalid');
  if (lastPaidTxid !== null && !TXID_RE.test(lastPaidTxid)) throw new Error('stats_txid_invalid');
  const body = {
    v: STATS_VERSION, address: signer.address, sold, soldPaid, bought, boughtPaid, paymentsSeen,
    lastDealId, lastPaidTxid, at: new Date(now()).toISOString(),
  };
  const sig = crypto.sign(null, statsPayload(body), crypto.createPrivateKey(signer.privKey)).toString('hex');
  return { stats: body, sig };
}

// Проверка подписи истории. Она доказывает только одно: так сказал владелец
// ключа и сказал недавно. Проверять сами числа надо по цепи и журналам.
export function verifyCardStats(card, { now = Date.now, maxAgeSec = STATS_MAX_AGE_SEC, expectAddress = '' } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const stats = card?.stats;
  if (!stats || typeof stats !== 'object') return fail('stats_missing');
  if (stats.v !== STATS_VERSION) return fail('stats_version_unsupported');
  if (!SIG_RE.test(String(card?.statsSig || ''))) return fail('stats_signature_invalid');
  const sold = countOrNull(stats.sold);
  const soldPaid = countOrNull(stats.soldPaid);
  const bought = countOrNull(stats.bought);
  const boughtPaid = countOrNull(stats.boughtPaid);
  const paymentsSeen = countOrNull(stats.paymentsSeen);
  if ([sold, soldPaid, bought, boughtPaid, paymentsSeen].some((n) => n === null)) return fail('stats_count_invalid');
  if (soldPaid > sold || boughtPaid > bought) return fail('stats_paid_exceeds_total');
  if (stats.lastDealId !== null && !DEAL_ID_RE.test(String(stats.lastDealId))) return fail('stats_deal_id_invalid');
  if (stats.lastPaidTxid !== null && !TXID_RE.test(String(stats.lastPaidTxid))) return fail('stats_txid_invalid');
  const at = Date.parse(String(stats.at || ''));
  if (!Number.isFinite(at)) return fail('stats_time_invalid');
  if (at > now() + 300_000) return fail('stats_time_in_future');
  if (now() - at > maxAgeSec * 1000) return fail('stats_stale');
  if (stats.address !== card?.address) return fail('stats_address_mismatch');
  if (expectAddress && stats.address !== expectAddress) return fail('stats_wrong_address');
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, statsPayload(stats), rawPubKeyObject(card.pub), Buffer.from(card.statsSig, 'hex'));
  } catch {
    return fail('stats_signature_invalid');
  }
  if (!sigOk) return fail('stats_signature_mismatch');
  return { ok: true, stats: { sold, soldPaid, bought, boughtPaid, paymentsSeen,
    lastDealId: stats.lastDealId, lastPaidTxid: stats.lastPaidTxid, at: stats.at } };
}

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

// Адрес 127.0.0.1 верен только на одной машине. Такая карточка бесполезна
// соседям и только занимает место, поэтому её не храним.
export function hasLoopbackEndpoint(card) {
  const list = Array.isArray(card?.endpoints) ? card.endpoints : [];
  return list.some((raw) => {
    try { return isLoopbackHost(new URL(String(raw)).hostname); } catch { return true; }
  });
}

// Счётчик запросов по IP. Держим в памяти: перезапуск сбрасывает его,
// но объём запроса и проверка подписи остаются.
export function createCardGate({
  perMinute = CARDS_PER_MINUTE, perHour = CARDS_PER_HOUR, perDay = CARDS_PER_DAY,
  maxCards = MAX_CARDS_PER_REQUEST, maxBodyBytes = MAX_CARD_BODY_BYTES,
  maxIps = 1024, now = Date.now,
} = {}) {
  const seen = new Map();
  function admit(ip, { count = 1, bodyBytes = 0 } = {}) {
    if (bodyBytes > maxBodyBytes) return { ok: false, reason: 'cards_body_too_large' };
    if (count > maxCards) return { ok: false, reason: 'cards_too_many' };
    const key = String(ip || 'unknown').slice(0, 64);
    const t = now();
    let entry = seen.get(key);
    if (!entry) {
      if (seen.size >= maxIps) seen.delete(seen.keys().next().value);
      entry = { minute: t, minuteCount: 0, hour: t, hourCount: 0, day: t, dayCount: 0 };
      seen.set(key, entry);
    }
    if (t - entry.minute >= 60_000) { entry.minute = t; entry.minuteCount = 0; }
    if (t - entry.hour >= 3_600_000) { entry.hour = t; entry.hourCount = 0; }
    if (t - entry.day >= 86_400_000) { entry.day = t; entry.dayCount = 0; }
    if (entry.minuteCount >= perMinute) {
      return { ok: false, reason: 'cards_rate_limited', retryAfterMs: 60_000 - (t - entry.minute) };
    }
    if (entry.hourCount >= perHour) {
      return { ok: false, reason: 'cards_hour_limited', retryAfterMs: 3_600_000 - (t - entry.hour) };
    }
    // Суточный потолок ловит медленный мусор: 60 в час проходят, а 500 в день — нет.
    if (entry.dayCount >= perDay) {
      return { ok: false, reason: 'cards_day_limited', retryAfterMs: 86_400_000 - (t - entry.day) };
    }
    entry.minuteCount += 1;
    entry.hourCount += 1;
    entry.dayCount += 1;
    return { ok: true };
  }
  return { admit, size: () => seen.size };
}

// Своя карточка. Подпись новая каждый раз: срок годности отсчитывается от
// момента выдачи, поэтому карточка не «протухает» между объявлениями.
export function makeCard({ signer, name = '', urls = [], ttlSec = CARD_TTL_SEC, stats = null, now = Date.now } = {}) {
  if (!signer?.privKey) throw new Error('card_signer_required');
  const endpoints = (Array.isArray(urls) ? urls : [])
    .map((u) => String(u || '').replace(/\/+$/, '')).filter(Boolean);
  for (const url of endpoints) {
    const why = checkEndpoint(url);
    if (why) throw new Error(why);
  }
  const card = createIdentityCard({
    privKey: signer.privKey,
    pub: rawPubFromPem(signer.pub),
    address: signer.address,
    name,
    endpoints,
    ttlSec,
    now: now(),
  });
  if (stats) {
    const signed = signCardStats({ signer, stats, now });
    card.stats = signed.stats;
    card.statsSig = signed.sig;
  }
  return card;
}

// Чужая карточка с битой историей остаётся карточкой, но без истории:
// идентичность и история подписаны отдельно, падать целиком незачем.
function withoutBadStats(card, now) {
  if (!card?.stats && !card?.statsSig) return card;
  return verifyCardStats(card, { now }).ok ? card : { ...card, stats: null, statsSig: null };
}

function readRows(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

// Последняя карточка на адрес. Пишем только проверенные, но проверяем снова:
// файл мог быть изменён вручную.
export function readCards(file, { now = Date.now, selfAddress = '' } = {}) {
  const latest = new Map();
  for (const row of readRows(file)) {
    let card = row?.card;
    if (!card || !ADDRESS_RE.test(String(card.address || ''))) continue;
    if (selfAddress && card.address === selfAddress) continue;
    if (!verifyIdentityCard(card, { now: now() }).ok) continue;
    if (hasLoopbackEndpoint(card)) continue;
    card = withoutBadStats(card, now);
    const prev = latest.get(card.address);
    if (!prev || Number(card.issuedAt) > Number(prev.issuedAt)) latest.set(card.address, card);
  }
  return [...latest.values()].sort((a, b) => Number(b.issuedAt) - Number(a.issuedAt));
}

function writeRows(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

// Принять карточки. Проверка подписи, адреса и срока — до записи.
// Чужая карточка не может занять адрес другой: ключ обязан дать тот же адрес.
export function addCards(file, cards, { selfAddress = '', now = Date.now } = {}) {
  const incoming = Array.isArray(cards) ? cards.slice(0, MAX_CARDS) : [];
  const stored = new Map();
  for (const row of readRows(file)) {
    if (row?.card?.address) stored.set(row.card.address + ':' + row.card.issuedAt, row);
  }
  let accepted = 0;
  const rejected = [];
  for (const card of incoming) {
    if (!card || typeof card !== 'object') { rejected.push('card_missing'); continue; }
    if (selfAddress && card.address === selfAddress) continue;
    const check = verifyIdentityCard(card, { now: now() });
    if (!check.ok) { rejected.push(check.reason); continue; }
    if (hasLoopbackEndpoint(card)) { rejected.push('card_endpoint_loopback'); continue; }
    const key = card.address + ':' + card.issuedAt;
    if (stored.has(key)) continue;
    stored.set(key, { at: now(), address: card.address, card });
    accepted += 1;
  }
  if (!accepted) return { accepted, rejected };
  // Храним не больше MAX_STORED_ROWS: сначала свежие карточки, потом старые.
  const rows = [...stored.values()].sort((a, b) => Number(b.card.issuedAt) - Number(a.card.issuedAt));
  writeRows(file, rows.slice(0, MAX_STORED_ROWS));
  return { accepted, rejected };
}

// Список пиров для сделок: ручной список первым, дальше свежие карточки.
// Один адрес — один пир. Максимум 8: больше не нужно для одной ленты.
export function peersFrom({ config = [], cards = [], selfAddress = '', max = 8, now = Date.now } = {}) {
  const out = [];
  const seen = new Set();
  const push = (address, url) => {
    if (!ADDRESS_RE.test(String(address || '')) || seen.has(address)) return;
    if (selfAddress && address === selfAddress) return;
    if (checkEndpoint(url)) return;
    seen.add(address);
    out.push({ address, url: String(url).replace(/\/+$/, '') });
  };
  for (const peer of config) push(peer?.address, peer?.url);
  for (const card of cards) push(card?.address, card?.endpoints?.[0]);
  return out.slice(0, max);
}

async function getJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' } });
  if (!res?.ok) throw new Error('http_' + (res?.status ?? 'unknown'));
  return res.json();
}

// Сосед отдаёт свои карточки. Каждую проверяем сами, его слову не верим.
export async function fetchPeerCards(baseUrl, { fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000 } = {}) {
  if (checkEndpoint(baseUrl)) throw new Error('peer_url_invalid');
  const body = await getJson(String(baseUrl).replace(/\/+$/, '') + '/peers', { fetchImpl, timeoutMs });
  const list = Array.isArray(body?.cards) ? body.cards : [];
  const ok = [];
  let rejected = 0;
  for (const card of list.slice(0, MAX_CARDS)) {
    if (!verifyIdentityCard(card, { now: now() }).ok || hasLoopbackEndpoint(card)) {
      rejected += 1;
      continue;
    }
    ok.push(withoutBadStats(card, now));
  }
  return { cards: ok, rejected };
}

// DNS TXT: одна запись — один адрес. Формат "v=1; url=https://host".
// Неизвестные записи пропускаем: зона может содержать и служебные строки.
export function parseDnsTxt(answers) {
  const urls = [];
  for (const answer of Array.isArray(answers) ? answers : []) {
    const text = String(answer?.data ?? answer ?? '').replace(/^"|"$/g, '').replace(/\\"/g, '');
    for (const part of text.split(';')) {
      const [key, ...rest] = part.split('=');
      if (String(key).trim().toLowerCase() !== 'url') continue;
      const url = rest.join('=').trim().replace(/\/+$/, '');
      if (!checkEndpoint(url) && !urls.includes(url)) urls.push(url);
    }
  }
  return urls.slice(0, 8);
}

export async function dnsBootstrap(name = DNS_NAME, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const url = `${DNS_RESOLVER}?name=${encodeURIComponent(name)}&type=TXT`;
  const body = await getJson(url, { fetchImpl, timeoutMs });
  return parseDnsTxt(body?.Answer);
}

/* Один круг обнаружения: спросить известные адреса, сложить проверенные
   карточки, вернуть новый короткий список пиров. Ошибка одного адреса не
   мешает остальным: сеть не должна зависеть от одного соседа. */
export async function discover({
  file, selfAddress = '', configPeers = [], urls = [], dnsName = '', now = Date.now,
  fetchImpl = globalThis.fetch, max = 8, timeoutMs = 8000,
} = {}) {
  const sources = [];
  for (const url of [...configPeers.map((p) => p?.url), ...urls]) {
    if (!checkEndpoint(url) && !sources.includes(url)) sources.push(String(url).replace(/\/+$/, ''));
  }
  if (dnsName) {
    try {
      for (const url of await dnsBootstrap(dnsName, { fetchImpl, timeoutMs })) {
        if (!sources.includes(url)) sources.push(url);
      }
    } catch {}
  }
  const before = readCards(file, { now, selfAddress });
  // Уже известные карточки тоже источники: так круг расширяется без DNS.
  for (const card of before) {
    const url = card?.endpoints?.[0];
    if (!checkEndpoint(url) && !sources.includes(url)) sources.push(String(url).replace(/\/+$/, ''));
  }
  let fetched = 0;
  let failed = 0;
  for (const source of sources.slice(0, 16)) {
    try {
      const got = await fetchPeerCards(source, { fetchImpl, now, timeoutMs });
      const out = addCards(file, got.cards, { selfAddress, now });
      fetched += out.accepted;
      if (out.rejected.length) failed += out.rejected.length;
    } catch {
      failed += 1;
    }
  }
  const cards = readCards(file, { now, selfAddress });
  return { sources: sources.length, fetched, failed,
    cards: cards.length, peers: peersFrom({ config: configPeers, cards, selfAddress, max, now }) };
}

// Короткая строка для журнала: адрес и имя, без ключей.
export function shortCard(card) {
  const address = String(card?.address || '');
  return (address ? address.slice(0, 10) + '…' : 'unknown') +
    (card?.name ? '/' + String(card.name).slice(0, 24) : '');
}
