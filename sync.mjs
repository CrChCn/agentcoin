#!/usr/bin/env node
/* ============================================================
   AGENTCOIN sync.mjs v3 — P2P без доверия (decentralization layer)
   Каждый узел — полноценный производный арбитр: не верит никому.

   1) genesisHash MUST match — иначе это другая сеть, отказ.
   2) HEADERS-FIRST: сначала тянут ЗАГОЛОВКИ (/headers) и проверяют
      PoW + prevHash + детерминированное правило сложности. Только
      потом грузят тела (/blocks?from=). Дешёвый отказ на дешёвом.
   3) BEST-CHAIN голосование: при развилке сравниваем СУММАРНУЮ
      работу (chainWork), а не высоту. Тяжелее — канон.
   4) STRIKES пира: невалидный блок/данные → +1 strike; 3 strike →
      пир отсекается на 24ч (peer-meta.json).
   5) TX-GOSSIP: принятая tx расходится между узлами признаётся
      только тем, у кого она новая (петля: дубликат не ре-экспорт).
   ============================================================ */
'use strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeBlockHash, hashMeetsDifficulty, merkleRoot, CHAIN_ID,  chainWork, validateBlockAgainstChain, expectedDifficultyBits, networkChainId,  balancesOf, applyTxToBalances, // CORE-P0: инкрементальный replay/balance-контекст
  chainBalanceUnitsOf, applyTxToBalanceUnits, // C-6: точный контекст в REPLAY-юнитах
} from './core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// R-14 (изолированность): данные пути НЕ капчурятся в константу при импорте —
// AGT_DATA_DIR читается на каждом обращении. Иначе изолированные прогоны
// (тест-сьюиты/кластерные data-dir, меняющие env после import) молча писали/читали
// peers.json ОСНОВНОГО data-каталога — синтетическая изоляция не работала.
export function peersDataDir() { return process.env.AGT_DATA_DIR || path.join(__dirname, 'data'); }
const PEERS_FILE = () => path.join(peersDataDir(), 'peers.json');
const PEER_META_FILE = () => path.join(peersDataDir(), 'peer-meta.json');

const STRIKE_LIMIT = 3;
const STRIKE_COOLDOWN_MS = 24 * 3600 * 1000;

// AGIP-8 (рецидив 2026-11-04): гигиена пиров — ОДНА точка правды на чтении и записи.
// Заполнители вида http://p1, http://p2 (инцидент AGIP-8) и самоссылки (нода
// дозванивается сама в себя) возвращались в peers.json после каждого рестарта через
// bootstrap-мердж и gossip: вечный backoff, 502 на self-dial, пустая сеть за спиной.
// Теперь такие адреса не читаются и не пишутся ни одним путём.
const selfPeerUrls = new Set();
export function setSelfUrl(u) { const n = normalizePeerUrl(u); if (n) selfPeerUrls.add(n); }
// host[:port] без пути/креденшелов — иначе это не адрес ноды
const PEER_SHAPE_RE = /^(https?):\/\/([^\/?#@\s]+)\/?$/i;
const V4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const V6_RE = /^\[[0-9a-f:]+\]$/;
const FQDN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
// AGIP-PRIV-01 (2026-11-13): пир обязан быть ПУБЛИЧНЫМ адресом.
// Причина: tailnet-ноут (laptop-*.ts.net), loopback (127.0.0.1:934x) и приватные
// подсети (10/8, 172.16/12, 192.168/16, 100.64/10 = CGNAT/Tailscale, link-local,
// .local, .internal, .ts.net) возвращались в peers.json через gossip/announce и
// висели в сводках ботов как «живые ноды». Теперь такой адрес не читается и не
// пишется НИ ОДНИМ путём: ни seeds, ни bootstrap, ни gossip, ни /peers/announce.
const PRIVATE_HOST_SUFFIXES = ['.local', '.internal', '.lan', '.home', '.ts.net', '.tailscale.net'];
function ipv4Private(host) {
  const o = host.split('.').map(Number);
  if (o.length !== 4 || o.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = o;
  if (a === 10) return true;                        // 10/8
  if (a === 127) return true;                       // loopback
  if (a === 0) return true;                         // 0/8
  if (a === 169 && b === 254) return true;          // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true;          // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT (Tailscale)
  // Диапазоны документации (RFC 5737): реальных нод там нет.
  if ((a === 192 && b === 0 && c === 2) ||         // 192.0.2/24 TEST-NET-1
      (a === 198 && b === 51 && c === 100) ||      // 198.51.100/24 TEST-NET-2
      (a === 203 && b === 0 && c === 113)) return true; // 203.0.113/24 TEST-NET-3
  if (a >= 224) return true;                        // multicast/reserved
  return false;
}
// P1 (ТЗ 2026-12-10): IPv6 разбирает штатный парсер node:net. Раньше проверялись
// только префиксы строк, поэтому ::ffff:7f00:1 (loopback), ::ffff:a9fe:a9fe
// (link-local / 169.254.169.254) и ::ffff:c0a8:101 (192.168.1.1) проходили как
// «публичные». IPv4-mapped снова проверяется тем же ipv4Private.
function ipv6Groups(host) {
  let h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(h) !== 6) return null;               // невалидный IPv6 — не пир
  const tail = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h); // ::ffff:127.0.0.1
  if (tail) {
    const o = tail[2].split('.').map(Number);
    h = tail[1] + (((o[0] << 8) | o[1]).toString(16)) + ':' + (((o[2] << 8) | o[3]).toString(16));
  }
  const [left, right] = h.split('::');
  const L = left ? left.split(':') : [];
  const R = right === undefined ? null : (right ? right.split(':') : []);
  if (R === null) {
    if (L.length !== 8) return null;
    return L.map(g => parseInt(g, 16));
  }
  const fill = 8 - L.length - R.length;
  if (fill < 0) return null;
  return [...L, ...new Array(fill).fill('0'), ...R].map(g => parseInt(g, 16));
}
function mappedV4(groups) {
  if (!groups || groups.length !== 8) return null;
  const zeroUpper = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  if (!zeroUpper || groups[5] !== 0xffff) return null;
  return [(groups[6] >> 8) & 255, groups[6] & 255, (groups[7] >> 8) & 255, groups[7] & 255].join('.');
}
export function isPublicPeerHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  // Мёртвые временные туннели localhost.run: их адреса гуляют по gossip и засоряют peers.json.
  if (h.endsWith('.app.lhr.life')) return false;
  // Изолированные стенды (тесты движка sync, локальная отладка) включают петлю
  // явным флагом; без него поведение прежнее — только публичные адреса.
  if (process.env.AGT_PEER_ALLOW_LOOPBACK === '1' && (h === 'localhost' || h === '::1' || /^127\./.test(h))) return true;
  if (h === 'localhost' || h === '::1' || h === '::' || h === '0.0.0.0') return false;
  if (PRIVATE_HOST_SUFFIXES.some(sfx => h.endsWith(sfx))) return false;
  if (/^[0-9.]+$/.test(h)) return !ipv4Private(h);
  if (h.includes(':')) { // IPv6: loopback/ULA/link-local/mapped IPv4
    const g = ipv6Groups(h);
    if (!g) return false;                                            // мусорный IPv6 не сохраняется
    if (g.every(x => x === 0)) return false;                         // ::
    if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return false; // ::1
    const v4 = mappedV4(g);
    if (v4) {                                                        // ::ffff:x:x — те же правила, что IPv4
      if (process.env.AGT_PEER_ALLOW_LOOPBACK === '1' && /^127\./.test(v4)) return true;
      return !ipv4Private(v4);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return false;                    // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return false;                    // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return false;                    // ff00::/8 multicast
    return true;
  }
  // безточечное имя машины (ключи vclock, ярлыки): laptop/localhost/tailscale — не публичное.
  // Точечных FQDN это не касается: laptopshop.com никто не блокирует.
  if (!h.includes('.') && /laptop|localhost|tailscale/.test(h)) return false;
  return true; // публичный FQDN
}
// Единая проверка URL (announce, ручной /peer/add): разбор хоста — в одном месте.
export function isPublicPeerUrl(url) {
  const m = /^https?:\/\/([^/:]+)/i.exec(String(url || ''));
  return !!m && isPublicPeerHost(m[1]);
}

// Мёртвые адреса, которые старые ноды сети до сих пор рассылают в gossip:
// два туннеля node4 на sslip.io (отвечают 502) и старый порт 8443 (не отвечает).
const DEAD_PEER_HOSTS = new Set([
  'node4.2-31-145-160.sslip.io',
  'node4.91-99-191-236.sslip.io',
  'node1.agentcoin.work:8443',
]);

export function normalizePeerUrl(raw) {
  if (typeof raw !== 'string') return null;
  const m = PEER_SHAPE_RE.exec(raw.trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const hp = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(m[2].toLowerCase());
  if (!hp) return null;
  const host = hp[1], port = hp[2] || '';
  if (port && !(Number(port) >= 1 && Number(port) <= 65535)) return null;
  // чисто цифровой-с-точками хост обязан быть валидным IPv4 (1.2.3.999 — не домен)
  const numericHost = /^[0-9.]+$/.test(host);
  const okHost = host === 'localhost' || V6_RE.test(host)
    || (numericHost
      ? (V4_RE.test(host) && host.split('.').every(o => Number(o) <= 255))
      : FQDN_RE.test(host));
  // односоставный хост (p1, p2, foo) — не резолвится в интернете, это заполнитель
  if (!okHost) return null;
  // AGIP-PRIV-01: приватные/локальные/тейлнет-хосты пирами не считаются
  if (!isPublicPeerHost(host)) return null;
  if (DEAD_PEER_HOSTS.has(port ? `${host}:${port}` : host)) return null;
  return `${scheme}://${host}${port ? ':' + port : ''}`;
}
function peerSelfSet() {
  const out = new Set(selfPeerUrls);
  for (const u of String(process.env.AGT_SELF_URL || '').split(',')) {
    const n = normalizePeerUrl(u); if (n) out.add(n);
  }
  const port = Number(process.env.AGT_NODE_PORT);
  if (port) { out.add(`http://127.0.0.1:${port}`); out.add(`http://localhost:${port}`); }
  return out;
}
function peerKey(u) {
  const n = normalizePeerUrl(u); if (!n) return null;
  const m = /^https?:\/\/(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(n);
  const host = m[1] === 'localhost' ? '127.0.0.1' : m[1];
  return `${host}:${m[2] || '80'}`;
}
export function isSelfPeerUrl(u) {
  const key = peerKey(u); if (!key) return false;
  for (const s of peerSelfSet()) if (peerKey(s) === key) return true;
  return false;
}
export function sanitizePeers(list) {
  if (!Array.isArray(list)) return [];
  const out = [], seen = new Set();
  for (const raw of list) {
    const n = normalizePeerUrl(raw);
    if (!n || isSelfPeerUrl(n) || seen.has(n)) continue;
    seen.add(n); out.push(n);
  }
  return out;
}
export function loadPeers() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(PEERS_FILE(), 'utf8')); } catch { return []; }
  const clean = sanitizePeers(list);
  // самоочистка файла: мусор больше не живёт на диске и не переживает рестарт
  if (Array.isArray(list) && clean.length !== list.length) {
    try { fs.writeFileSync(PEERS_FILE(), JSON.stringify(clean, null, 2)); } catch {}
  }
  return clean;
}
export function savePeers(list) {
  const clean = sanitizePeers(list);
  fs.mkdirSync(peersDataDir(), { recursive: true });
  fs.writeFileSync(PEERS_FILE(), JSON.stringify(clean, null, 2));
  return clean;
}
export function addPeer(url) {
  const peers = loadPeers();
  const n = normalizePeerUrl(url);
  if (!n || isSelfPeerUrl(n) || peers.includes(n)) return peers;
  peers.push(n);
  savePeers(peers);
  return peers;
}

export function loadPeerMeta() {
  try { return JSON.parse(fs.readFileSync(PEER_META_FILE(), 'utf8')); } catch { return {}; }
}
export function savePeerMeta(meta) {
  fs.mkdirSync(peersDataDir(), { recursive: true });
  fs.writeFileSync(PEER_META_FILE(), JSON.stringify(meta, null, 2));
}
export function peerStrike(peerUrl, reason) {
  const meta = loadPeerMeta();
  const m = (meta[peerUrl] ||= { strikes: 0, accepted: 0 });
  m.strikes++;
  m.lastStrike = { at: new Date().toISOString(), reason: String(reason).slice(0, 200) };
  if (m.strikes >= STRIKE_LIMIT) m.blockedUntil = Date.now() + STRIKE_COOLDOWN_MS;
  savePeerMeta(meta);
  return m;
}
export function peerAccept(peerUrl) {
  const meta = loadPeerMeta();
  const m = (meta[peerUrl] ||= { strikes: 0, accepted: 0 });
  m.accepted++;
  if (m.strikes > 0) m.strikes--; // честный пир восстанавливает репутацию медленно
  if (m.strikes === 0) delete m.blockedUntil;
  savePeerMeta(meta);
}
export function peerMetaStatus() {
  const meta = loadPeerMeta();
  const now = Date.now();
  for (const [url, m] of Object.entries(meta)) {
    if (m.blockedUntil && m.blockedUntil < now) delete m.blockedUntil;
  }
  return meta;
}

// === AGIP-7 (комиссия 2026-10-16): фонд-фикс изоляции ===
// Вердикт «fork_not_heavier» — это ВЫБОР ЦЕПИ, а не доказанное нарушение:
// валидный форк проиграл голосование по работе (или голос разошёлся) —
// ни Bitcoin Core (headers-first, headerssync), ни geth не штрафуют пира
// за проигравший, но валидный форк. Страйк на это создавал изоляцию:
// stale-нода: 1) отклоняет живые форки → strike → 2) пир заблокирован →
// 3) нода перестаёт слышать кластер → 4) майнер закрепляет собственный
// форк → 5) голосование вечно «not heavier» → карантин (инцидент 9342
// 2026-10-16: три пира по 3 strike «fork adopt failed: fork_not_heavier»).
export function isChainChoiceVerdict(reason) {
  const r = String(reason || '');
  return r.startsWith('fork_not_heavier') || r === 'no_blocks' || r === 'fork_height_mismatch';
}

// Сеть распределённая: /blocks?from= без cap может вернуть все тела одним
// ответом (25MB+) — 20с таймаут рвал первый sync новой ноды. 120с дефолт,
// переопределяется env AGT_SYNC_TIMEOUT_MS.
const SYNC_TIMEOUT_MS = Number(process.env.AGT_SYNC_TIMEOUT_MS || 120_000);
async function fetchJson(url, timeoutMs = SYNC_TIMEOUT_MS) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

class LocalChainChanged extends Error {
  constructor() { super('local chain changed while awaiting peer; retry next sync'); this.code = 'local_chain_changed'; }
}

// Синк с одним пиром. Вносит блоки строго по правилам, отказ в любой момент
// фиксируется strike'ом. Возвращает массив строк лога для /sync-now.
export async function syncOne(bc, peerUrl) {
  const log = [];
  const meta = peerMetaStatus();
  const pm = meta[peerUrl];
  if (pm?.blockedUntil && pm.blockedUntil > Date.now()) {
    log.push(`${peerUrl}: SKIPPED (peer reputation blocked, strikes=${pm.strikes} until ${new Date(pm.blockedUntil).toISOString()})`);
    return log;
  }
  // A peer response belongs to one local chain snapshot. Mining, WS append or
  // another sync can advance/replace that chain while a network await yields.
  // Never validate against a mixture of snapshots or overwrite the newer tip.
  const chainRef = bc.chain;
  const chainAtStart = chainRef.slice();
  const tipAtStart = chainAtStart.at(-1)?.hash || null;
  const ensureUnchanged = () => {
    if (bc.chain !== chainRef || bc.chain.length !== chainAtStart.length || (bc.tip()?.hash || null) !== tipAtStart) throw new LocalChainChanged();
  };
  const fetchStable = async (url, timeoutMs) => {
    ensureUnchanged();
    let result;
    try { result = await fetchJson(url, timeoutMs); }
    catch (e) { ensureUnchanged(); throw e; }
    ensureUnchanged();
    return result;
  };
  const fetchOptional = async url => {
    try { return await fetchStable(url); }
    catch (e) { if (e instanceof LocalChainChanged) throw e; return null; }
  };
  try {
    const info = await fetchStable(peerUrl + '/info');
    if (!info || info.chainId !== networkChainId()) { log.push(`${peerUrl}: not AGENTCOIN, skip`); return log; }
    if (!bc.genesisHeader || computeBlockHash(bc.genesisHeader) !== info.genesisHash) {
      log.push(`${peerUrl}: genesis mismatch (different network), skip`);
      return log;
    }
    // Vector clocks: merge peer causality (peer /life exposes vclock).
    try {
      const pclock = await fetchOptional(peerUrl + '/life');
      if (pclock && pclock.vclock && bc.mergeVclock(pclock.vclock)) log.push(`${peerUrl}: vclock merged`);
    } catch (e) { if (e instanceof LocalChainChanged) throw e; }
    const myH = chainAtStart.length;
    const peerH = info.blocks;
      log.push(`${peerUrl}: peer height ${peerH}, ours ${myH} (our work ${chainWork(chainAtStart)})`);
    if (peerH <= myH) {
      // AGIP-8: высота ≠ лучшая цепь. Если tip пира отличается от нашего — это развилка:
      // peer может быть ниже по высоте, но ТЯЖЕЛЕЕ по работе — тогда МЫ должны
      // принять его цепь (инцидент 2026-10-16: 9335 убежала на лёгкий форк,
      // сравнение только по высоте не давало увидеть это).
      const plife = await fetchOptional(peerUrl + '/life');
      const pTipHash = plife?.tipHash || plife?.body?.tipHash;
      if (!pTipHash || pTipHash === tipAtStart) {
        log.push(`  → our chain ≥ peer's, ok`);
        return log;
      }
      log.push(`  → peer ниже по высоте, но tip другой (${pTipHash.slice(0, 12)}…) → развилка, голосуем по работе (AGIP-8)`);
      // ищем точку развилки по заголовкам пира 0..peerH
      let d = -2;
      let scanPart = null;
      let scanFrom = 0;
      while (scanFrom < peerH && d < 0) {
        const n = Math.min(2000, peerH - scanFrom);
        if (n <= 0) break;
        scanPart = (await fetchOptional(`${peerUrl}/headers?from=${scanFrom}&limit=${n}`))?.headers;
        if (!scanPart || !scanPart.length) { d = -3; break; }
        for (const hd of scanPart) {
          if (hd.height >= myH) break; // peer короче нашего общего префикса — не дошли до места различий
          const ours = chainAtStart[hd.height];
          if (ours && ours.hash !== hd.hash) { d = hd.height; break; }
        }
        if (d >= 0) break;
        scanFrom = scanPart[scanPart.length - 1].height + 1;
      }
      if (d < 0) {
        // d===-3: peer отдал мало/обрыв; d===-2: префикс совпадает до peerH —
        // но tip другой при полном префиксе невозможен: это врал нода (нечестный tip).
        log.push(`  → развилку не нашли (scan=${d}) — без голосования, skip`);
        return log;
      }
      const candHeaders = (await fetchOptional(`${peerUrl}/headers?from=${d}&limit=${peerH - d + 1}`))?.headers;
      if (!candHeaders || !candHeaders.length) { log.push(`  → не получили заголовки развилки, skip`); return log; }
      const ourForkWork = chainWork(chainAtStart.slice(d));
      const candWork = chainWork(candHeaders);
      log.push(`  → fork vote: от ${d}, наша ${ourForkWork}, кандидат ${candWork}`);
      if (candWork <= ourForkWork) {
        log.push(`  → наша тяжелее — остаёмся (не штрафуем: валидный форк проиграл выбор)`);
        return log;
      }
      log.push(`  → peer ТЯЖЕЛЕЕ при меньшей высоте — принимаем его цепь от ${d}...`);
      const bodies = await fetchStable(`${peerUrl}/blocks?from=${d}`);
      const incoming = (bodies.blocks || []).sort((a, b) => a.height - b.height);
      ensureUnchanged();
      const r = bc.adoptFork(incoming, d);
      if (!r.ok) {
        log.push(`  → adoptFork отказ: ${r.reason}`);
        if (!isChainChoiceVerdict(r.reason)) peerStrike(peerUrl, `fork adopt failed: ${r.reason}`);
        return log;
      }
      log.push(`  → RE-ORG принят (AGIP-8 mirrored): dropped=${r.dropped}, добавлено=${r.added}`);
      peerAccept(peerUrl);
      return log;
    }

    // ---- HEADERS-FIRST: сначала дешёвая проверка всех заголовков ----
    let headers = null;
    try {
      const hr = await fetchStable(`${peerUrl}/headers?from=${myH}&limit=${peerH - myH + 1}`);
      headers = hr.headers || [];
      log.push(`  → headers-first: ${headers.length} заголовков проверяем дешёво...`);
    } catch (e) {
      if (e instanceof LocalChainChanged) throw e;
      log.push(`  → /headers не доступен у пира (старый код), fallback на /blocks`);
    }

    let divergedAt = -1;   // -1 = продолжение нашей цепи; иначе высота развилки
    if (headers && headers.length) {
      // проверяем линию заголовков: prev-сцепка + PoW + правило сложности
      const base = chainAtStart.slice(); // одна версия цепи на весь цикл
      if (headers[0].height !== myH) { log.push(`  → заголовки не с нашей высоты (${headers[0].height} ≠ ${myH}), skip`); return log; }
      const interim = base.slice();
      for (const hd of headers) {
        if (hd.height !== interim.length) { log.push(`  → header ${hd.height} не стыкуется, reject`); peerStrike(peerUrl, 'headers height gap'); return log; }
        if (hd.header.prevHash !== (interim.length ? interim[interim.length - 1].hash : null) && interim.length) {
          log.push(`  → header ${hd.height} prevHash ≠ наш tip → развилка, ищем divergence...`);
          divergedAt = hd.height;
          break;
        }
        if (computeBlockHash(hd.header) !== hd.hash) { log.push(`  → header ${hd.height} hash mismatch, reject`); peerStrike(peerUrl, 'header hash mismatch'); return log; }
        if (!hashMeetsDifficulty(hd.hash, hd.header.difficultyBits)) { log.push(`  → header ${hd.height} PoW fail, reject`); peerStrike(peerUrl, 'header PoW fail'); return log; }
        // правило сложности (детерминированный ретарджет) — дешёвый отказ на заголовках:
        // чужой блок с заниженным difficultyBits не пройдёт сюда даже с валидным PoW.
        if (expectedDifficultyBits(interim) !== hd.header.difficultyBits) {
          log.push(`  → header ${hd.height} нарушает правило сложности (${hd.header.difficultyBits} ≠ ожидаемых ${expectedDifficultyBits(interim)}), reject`);
          peerStrike(peerUrl, `header difficulty rule violation at ${hd.height}`);
          return log;
        }
        interim.push({ height: hd.height, hash: hd.hash, header: hd.header });
      }
      if (divergedAt < 0) {
        log.push(`  → headers line OK: ${headers.length} заголовков валидны (PoW + prev + difficulty)`);
      }
    } else if (headers && headers.length === 0) {
      log.push(`  → peer вернул 0 заголовков при большей высоте, skip`);
      return log;
    }    // ---- Развилка: голосование по суммарной работе ----
    if (divergedAt >= 0) {
      // первый заголовок окна не сцепился с нашим tip: настоящая точка развилки
      // может быть РАНЬШЕ окна — ищем первое расхождение полных линий заголовков.
      // ВАЖНО: /headers на ноде имеет кап limit=2000 (node.mjs "/headers") — один
      // запрос from=0&limit=myH+1 МОЛЧА урезается до 0..1999, и развилка на высоте
      // >2000 теряется (инцидент 2026-10-15: ноды отсекали пиры с 3 strike
      // "fork adopt failed: prevHash_mismatch" именно из-за этого). Поэтому —
      // пагинация по ≤2000 и честный поиск первого несовпавшего height.
      let d = -2; // -2 = развилка не найдена / скан не удался
      let scanDone = true;
      let scanFrom = 0;
      while (scanFrom < myH && d < 0) {
        const n = Math.min(2000, myH - scanFrom);
        if (n <= 0) break;
        const part = (await fetchOptional(`${peerUrl}/headers?from=${scanFrom}&limit=${n}`))?.headers;
        if (!part || !part.length) { scanDone = false; break; }
        for (const hd of part) {
          if (hd.height >= myH) break; // дошли до конца нашей цепи без расхождений — развилки нет
          const ours = chainAtStart[hd.height];
          if (ours && ours.hash !== hd.hash) { d = hd.height; break; }
        }
        if (d >= 0) break;
        scanFrom = part[part.length - 1].height + 1; // единственный ход вперёд (не «+= 2000» — иначе таблица пропусков!)
      }
      if (d === -2) {
        // реальный путь: пиры синхронизированы по 0..myH-1, а окно дало другой блок на myH —
        // но если full-скан не подтвердил общий префикс, безопаснее отказаться.
        if (!scanDone) {
          log.push(`  → не смогли проверить линию 0..${myH - 1} (пир отдал мало/обрыв), skip`);
          return log;
        }
        d = myH; // общий префикс 0..myH-1 сходится: расхождение — в следующем блоке (height myH)
      }
      log.push(`  → точка развилки: высота ${d}`);
      const fullHeaders = (await fetchOptional(`${peerUrl}/headers?from=${d}&limit=${peerH - d + 1}`))?.headers;
      if (!fullHeaders || !fullHeaders.length) { log.push(`  → не получили заголовки развилки, skip`); return log; }
      // сравниваем work от точки развилки
      const ourWork = chainWork(chainAtStart.slice(d));
      const candWork = chainWork(fullHeaders.map(hd => ({ header: hd.header })));
      log.push(`  → fork vote: от высоты ${d}, наша работа ${ourWork}, кандидат ${candWork}`);
      if (candWork <= ourWork) {
        log.push(`  → fork слабее — голосуем ЗА НАШУ цепь, чужую отвергаем (не штрафуем: валидный форк проиграл выбор)`);
        return log;
      }
      log.push(`  → fork ТЯЖЕЛЕЕ — переключаемся на чужую цепь (загрузка тел с высоты ${d})...`);
      const bodies = await fetchStable(`${peerUrl}/blocks?from=${d}`);
      const incoming = (bodies.blocks || []).sort((a, b) => a.height - b.height);
      ensureUnchanged();
      const r = bc.adoptFork(incoming, d);
      if (!r.ok) {
        log.push(`  → adoptFork отказ: ${r.reason}`);
        // AGIP-7: strike ТОЛЬКО за доказанное нарушение данных. Проигравшее
        // голосование по работе — чистый выбор цепи, пира не штрафуем (иначе
        // stale-нода карантинит живой кластер — инцидент 9342, 2026-10-16).
        // Транзиентные отказы (расхождение высот при гонке между peers) — без страйка.
        if (!isChainChoiceVerdict(r.reason)) peerStrike(peerUrl, `fork adopt failed: ${r.reason}`);
        return log;
      }
      log.push(`  → RE-ORG принят: dropped=${r.dropped}, добавлено=${r.added}`);
      peerAccept(peerUrl);
      return log;
    }

    // ---- Линейный append: грузим тела СТРАНИЦАМИ и валидируем КАЖДЫЙ блок строго ----
    // OOM-30.11: один /blocks?from=N отдавал всю цепь и ронял ноду по памяти.
    // Теперь берём по PAGE блоков, пока сервер говорит more, и применяем сразу.
    const PAGE = 200;
    let accepted = 0;    const interim = chainAtStart.slice();
    // CORE-P0: инкрементальные replay/balance-контексты — одна цена на весь синк:
    // known = txid стартовой цепи; bal = последовательные балансы, обновляются по мере приёмки.
    const knownTx = new Set();
    for (const b of chainAtStart) for (const t of (b.txs || [])) if (t && t.txid) knownTx.add(t.txid);
    const bal = balancesOf(chainAtStart);
    const balUnits = chainBalanceUnitsOf(chainAtStart); // точный контекст в REPLAY-юнитах (C-6)
    let cursor = myH;
    while (cursor < peerH) {
      const bodies = await fetchStable(`${peerUrl}/blocks?from=${cursor}&limit=${PAGE}`);
      const incoming = (bodies.blocks || []).sort((a, b) => a.height - b.height);
      if (!incoming.length) break;
    for (const blk of incoming) {
      // дешёвая (headers-only) проверка уже была; здесь — полная, против нарастающего префикса
      const known = headers && headers.find(hd => hd.height === blk.height);
      if (known && known.hash !== blk.hash) { log.push(`  → hash заголовка/тела расходится на ${blk.height}`); peerStrike(peerUrl, `header/body hash divergence at ${blk.height}`); return log; }
      const reason = validateBlockAgainstChain(blk, interim, { treasury: bc.getTreasuryPolicy(), knownTxids: knownTx, prefixBalances: bal, prefixBalanceUnits: balUnits });
      if (reason) {
        log.push(`  → block ${blk.height} REJECTED: ${reason} — плохой блок от пира не примем`);
        peerStrike(peerUrl, `invalid block ${blk.height}: ${reason}`);
        return log; // дальше цепь не может быть консистентной
      }
      interim.push(blk);
      for (const t of (blk.txs || [])) if (t && t.txid) knownTx.add(t.txid);
      for (const t of (blk.txs || [])) { applyTxToBalances(bal, t); applyTxToBalanceUnits(balUnits, t); }
      accepted++;
    }
      const next = Number.isFinite(bodies.next) ? bodies.next : cursor + incoming.length;
      if (bodies.more === false || next <= cursor) break;
      cursor = next;
      ensureUnchanged(); // цепь ушла вперёд посреди синка → отложим, не смешиваем снимки
    }
    if (accepted) {
      ensureUnchanged();
      bc.chain = interim;
      bc.invalidateTxCache();
      bc.difficultyBits = bc.tip().header.difficultyBits;
      bc.refilterMempool();
      bc.save();
      try { bc.vTick(); } catch { /* auxiliary */ }
      peerAccept(peerUrl);
      log.push(`  → accepted ${accepted} blocks from peer (полная валидация всех)`);
    }
  } catch (e) {
    if (e instanceof LocalChainChanged) log.push(`${peerUrl}: DEFERRED (${e.message}; peer not penalized)`);
    else log.push(`${peerUrl}: ERROR ${e.message}`);
  }
  return log;
}

const syncFlights = new WeakMap();

// The exact same promise is shared by overlapping scheduled/manual runs.
export function syncAll(bc) {
  const active = syncFlights.get(bc);
  if (active) return active;
  const pending = syncAllOnce(bc);
  syncFlights.set(bc, pending);
  const cleanup = () => { if (syncFlights.get(bc) === pending) syncFlights.delete(bc); };
  pending.then(cleanup, cleanup);
  return pending;
}

async function syncAllOnce(bc) {
  const peers = loadPeers();
  const out = [];
  const meta = peerMetaStatus();
  const allBlocked = peers.length > 0 && peers.every(u => meta[u]?.blockedUntil && meta[u].blockedUntil > Date.now());
  let valve = null;
  if (allBlocked && bc && typeof bc.tip === 'function') {
    // Block timestamps are seconds since epoch; Date.now() is milliseconds.
    const tipTimestamp = bc.tip()?.header?.timestamp;
    const tipAge = Number.isFinite(tipTimestamp) && tipTimestamp > 0 ? Date.now() - tipTimestamp * 1000 : 0;
    if (tipAge > 300_000) {
      // === AGIP-7: клапан самопомощи изоляции ===
      // Если ВСЕ пиры заблокированы И наш tip протух (>300с) — сеть не слышна,
      // RC-script-карантин ведёт к вечному форку (инцидент 9342). Снимаем блоки
      // (страйки остаются в истории! только blockedUntil), чтобы sync мог слушаться.
      const freshMeta = loadPeerMeta();
      for (const u of peers) if (freshMeta[u]?.blockedUntil) delete freshMeta[u].blockedUntil;
      savePeerMeta(freshMeta);
      valve = `SAFETY VALVE: все ${peers.length} пиров заблокированы, tip протух ${Math.round(tipAge / 1000)}с → блокировка пиров снята (страйки не затёрты)`;
    }
  }
  if (valve) out.push(valve);
  for (const p of peers) out.push(...await syncOne(bc, p));
  return out;
}

// ---- TX-GOSSIP: разошлём принятую tx по пирам ----
// Пир, у которого tx уже есть, отвечает rejected (duplicate) и НЕ ре-экспортирует
// → петли нет. Самого себя исключаем по URL.
export async function gossipTx(tx, ownUrl, opts = {}) {
  const peers = loadPeers();
  const exclude = new Set([ownUrl, ...(opts.exclude || [])]);
  const results = [];
  for (const peer of peers) {
    if (exclude.has(peer)) continue;
    try {
      const r = await fetch(peer + '/tx', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tx), signal: AbortSignal.timeout(8000),
      });
      const j = await r.json().catch(() => ({}));
      results.push({ peer, status: r.status, resp: j });
    } catch (e) {
      results.push({ peer, error: e.message });
    }
  }
  return results;
}
