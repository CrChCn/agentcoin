#!/usr/bin/env node
// agent-watchdog.mjs — агент-сторож AgentCoin: антибот и антистресс.
//
// Что делает за один прогон (обычно раз в минуту по таймеру):
//   1) читает хвост access-лога Caddy и считает нагрузку по IP/UA/статусам;
//   2) смотрит цепь через /metrics (высота, свежесть вершины, лаг петли, shed);
//   3) смотрит реестр нод (сибил-объявления, XSS в поле version, отставание высот);
//   4) считает рост гостевого склада Hornes (боты, которые «просто стучат»);
//   5) пишет статус в статику сайта — https://agentcoin.work/anti-bot.json
//      (data/watchdog.json занят health-watch ноды, его не трогаем);
//   6) в режиме --enforce обновляет бан-лист и перезагружает Caddy.
//
// Правила намеренно простые и проверяемые: каждое правило возвращает id,
// severity, измеренное значение и порог. Никаких «модельных» догадок.
//
// Запуск:
//   node tools/agent-watchdog.mjs --once                 # один прогон, статус в файл
//   node tools/agent-watchdog.mjs --once --enforce       # + бан-лист и reload Caddy
//   node tools/agent-watchdog.mjs --self-test            # проверка правил на синтетике
//
// Код возврата: 0 — ok/watch, 2 — alert (для systemd/мониторинга).

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

export const DEFAULTS = {
  log: '/var/log/caddy/access.log',
  out: '/srv/agentcoin-empire/current/anti-bot.json',
  api: 'https://agentcoin.work',
  registry: 'https://agentcoin-network-registry-gz45lx.freebuff.site',
  guests: '/opt/agentcoin-node/data/hornes-guests.json',
  bans: '/opt/agentcoin-node/data/watchdog-bans.json',
  allow: '/opt/agentcoin-node/data/watchdog-allow.json',
  snippet: '/etc/caddy/agentcoin-watchdog-bans.caddy',
  caddyfile: '/etc/caddy/Caddyfile',
  window: 60,
  tailBytes: 8 * 1024 * 1024,
  banMinutes: 3,
};

export const THRESHOLDS = {
  ipFlood: 120,        // запросов с одного IP за окно
  ipFloodHard: 300,    // потолок ноды: 300/мин, выше — гарантированный 429-шторм
  rate429: 40,         // ответов 429 за окно
  rate429Share: 0.4,   // доля 429 при >= 50 запросах
  scanner404: 25,      // разных путей с 404 с одного IP
  hotLoop: 80,         // одинаковый путь с одного IP
  emptyUa: 30,         // запросов без User-Agent
  emptyUaShare: 0.3,
  error5xx: 20,
  guestGrowth: 40,     // прирост гостей за окно
  passportBurst: 15,   // 201 на /identity/register за окно
  joinBurst: 5,        // успешных /join за окно
  registryNodes: 60,   // живых нод в реестре
  registrySameHost: 3, // нод с одним endpoint-хостом
  registryHeightGap: 100,
  // Пороги именно для бана — выше порогов тревоги: бан бьёт по живому клиенту,
  // поэтому только явный перебор (бот-темп) и короткий TTL (banMinutes).
  banFlood: 600,
  banScanner: 40,
  tipAgeSec: 300,
  loopLagMs: 400,
};

const SEV_WEIGHT = { critical: 40, high: 20, medium: 8, info: 0 };

// ------------------------------------------------------------------ утилиты
const PRIVATE_V4 = [/^10\./, /^127\./, /^0\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

export function isPublicIp(raw) {
  const ip = String(raw || '').trim().toLowerCase();
  if (!ip) return false;
  if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return !PRIVATE_V4.some((re) => re.test(ip));
  return ip.includes(':');
}

/** Одна строка access-лога Caddy → событие; null, если это не запрос. */
export function parseLine(line) {
  const text = String(line || '').trim();
  if (!text.startsWith('{')) return null;
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  const r = doc.request || {};
  if (!r.uri) return null;
  const h = r.headers || {};
  const uaRaw = h['User-Agent'] || h['user-agent'];
  const ua = Array.isArray(uaRaw) ? uaRaw[0] : uaRaw;
  return {
    ts: Number(doc.ts || 0) * 1000,
    ip: String(r.client_ip || r.remote_ip || ''),
    method: String(r.method || 'GET'),
    uri: String(r.uri),
    status: Number(doc.status || 0),
    ua: String(ua || ''),
    dur: Number(doc.duration || 0),
  };
}

/** Хвост файла целиком по строкам (последние bytes байт). */
export function readTail(file, bytes = DEFAULTS.tailBytes) {
  if (!fs.existsSync(file)) return [];
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  const fd = fs.openSync(file, 'r');
  try {
    const len = size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // первая строка может быть обрезана
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

/** Путь без query — чтобы одинаковые запросы складывались. */
const pathOf = (uri) => String(uri).split('?')[0];

// ---------------------------------------------------------------- анализ
/**
 * Чистая функция правил: события окна + внешний контекст → вердикт.
 * @param {Array} events
 * @param {{chain?:object, guests?:object, registry?:object, bans?:object}} ctx
 * @param {{now?:number, window?:number, thresholds?:object, allowList?:string[]}} opts
 */
export function analyze(events, ctx = {}, opts = {}) {
  const T = { ...THRESHOLDS, ...(opts.thresholds || {}) };
  const now = opts.now || Date.now();
  const windowMs = (opts.window || DEFAULTS.window) * 1000;
  const win = events.filter((e) => e && e.ts >= now - windowMs && e.ip);
  const allow = new Set((opts.allowList || []).map((x) => String(x)));
  const rules = [];
  const add = (id, severity, metric, value, threshold, note) => rules.push({ id, severity, metric, value, threshold, note });

  const perIp = new Map();
  for (const e of win) {
    let s = perIp.get(e.ip);
    if (!s) { s = { ip: e.ip, reqs: 0, s429: 0, s404: 0, s5xx: 0, emptyUa: 0, uris: new Map(), paths404: new Set() }; perIp.set(e.ip, s); }
    s.reqs++;
    if (e.status === 429) s.s429++;
    if (e.status === 404) { s.s404++; s.paths404.add(pathOf(e.uri)); }
    if (e.status >= 500) s.s5xx++;
    if (!e.ua.trim() || /^(curl|wget|python-requests|node-fetch|undici|go-http-client)/i.test(e.ua)) s.emptyUa++;
    const p = pathOf(e.uri);
    s.uris.set(p, (s.uris.get(p) || 0) + 1);
  }

  const totals = { requests: win.length, ips: perIp.size, s429: 0, s404: 0, s5xx: 0, emptyUa: 0, allowlisted: 0 };
  for (const e of win) {
    if (e.status === 429) totals.s429++;
    if (e.status === 404) totals.s404++;
    if (e.status >= 500) totals.s5xx++;
    if (!e.ua.trim() || /^(curl|wget|python-requests|node-fetch|undici|go-http-client)/i.test(e.ua)) totals.emptyUa++;
  }

  const top = [...perIp.values()]
    .sort((a, b) => b.reqs - a.reqs)
    .slice(0, 5)
    .map((s) => ({ ip: s.ip, reqs: s.reqs, r429: s.s429, paths404: s.paths404.size, topPath: [...s.uris.entries()].sort((a, b) => b[1] - a[1])[0] }));

  // --- антибот по логу
  // Свои адреса (оператор, мониторы) не банятся и не должны держать тревогу: свой
  // дашборд/health-опрос сам по себе даёт ~300 запросов в минуту, и без этого
  // исключения сторож навсегда в alert — настоящая атака тонет в собственном шуме.
  // Их трафик не выкидываем, а показываем отдельным блоком allowlist.noise.
  const allowNoise = [];
  for (const s of perIp.values()) {
    if (allow.has(s.ip)) {
      const hotPath = [...s.uris.entries()].sort((a, b) => b[1] - a[1])[0] || null;
      allowNoise.push({ ip: s.ip, reqs: s.reqs, r429: s.s429, topPath: hotPath });
      continue;
    }
    if (s.reqs >= T.ipFloodHard) add('flood_ip', 'critical', 'reqs', s.reqs, T.ipFloodHard, `IP ${s.ip}: ${s.reqs} запросов за окно — выше потолка ноды`);
    else if (s.reqs >= T.ipFlood) add('flood_ip', 'high', 'reqs', s.reqs, T.ipFlood, `IP ${s.ip}: ${s.reqs} запросов за окно`);
    if (s.paths404.size >= T.scanner404) add('scanner_404', 'high', 'distinct_404', s.paths404.size, T.scanner404, `IP ${s.ip}: перебор путей (${s.paths404.size} разных 404)`);
    const hot = [...s.uris.entries()].sort((a, b) => b[1] - a[1])[0];
    if (hot && hot[1] >= T.hotLoop) add('hot_loop', 'medium', 'same_path', hot[1], T.hotLoop, `IP ${s.ip}: ${hot[1]}×${hot[0]}`);
    if (s.s5xx >= T.error5xx) add('error_5xx', 'high', 's5xx', s.s5xx, T.error5xx, `IP ${s.ip}: ${s.s5xx} ответов 5xx`);
  }
  if (totals.s429 >= T.rate429) add('rate429', 'high', 's429', totals.s429, T.rate429, `${totals.s429} ответов 429 за окно — нода режет трафик`);
  if (totals.requests >= 50 && totals.s429 / totals.requests >= T.rate429Share) {
    add('rate429_share', 'high', 'share', Number((totals.s429 / totals.requests).toFixed(2)), T.rate429Share, 'больше 40% запросов уже отбиты лимитом');
  }
  if (totals.emptyUa >= T.emptyUa && totals.emptyUa / Math.max(1, totals.requests) >= T.emptyUaShare) {
    add('empty_ua', 'medium', 'empty_ua', totals.emptyUa, T.emptyUa, `${totals.emptyUa} запросов без нормального User-Agent`);
  }

  // --- антистресс по поведению ботов в продуктах
  const guestGrowth = ctx.guests && Number.isFinite(ctx.guests.growth) ? ctx.guests.growth : 0;
  if (guestGrowth >= T.guestGrowth) add('guest_churn', 'high', 'growth', guestGrowth, T.guestGrowth, `гостевой склад +${guestGrowth} за окно — похоже на фабрику ключей`);
  if (ctx.guests && ctx.guests.total > 2000) add('guest_volume', 'medium', 'total', ctx.guests.total, 2000, 'гостевой склад больше 2000 записей — нужна очистка по TTL');
  const reg201 = win.filter((e) => e.status === 201 && pathOf(e.uri).includes('identity/register')).length;
  if (reg201 >= T.passportBurst) add('passport_burst', 'high', 'issued', reg201, T.passportBurst, `${reg201} новых паспортов за окно — бесплатная выдача без работы`);
  const joins = win.filter((e) => (e.status === 200 || e.status === 201) && pathOf(e.uri).endsWith('/join')).length;
  if (joins >= T.joinBurst) add('join_burst', 'high', 'joins', joins, T.joinBurst, `${joins} серверных кошельков с краном за окно`);

  // --- цепь
  const chain = ctx.chain || {};
  if (chain.chainValid === 0) add('chain_invalid', 'critical', 'chainValid', 0, 1, 'последняя полная проверка цепи не прошла');
  if (Number.isFinite(chain.tipAgeSec) && chain.tipAgeSec > T.tipAgeSec) add('chain_stall', 'critical', 'tipAgeSec', chain.tipAgeSec, T.tipAgeSec, 'вершина цепи не обновлялась');
  if (Number.isFinite(chain.loopLagMs) && chain.loopLagMs > T.loopLagMs) add('loop_lag', 'high', 'loopLagMs', chain.loopLagMs, T.loopLagMs, 'событийный цикл ноды захлёбывается');

  // --- реестр нод
  const reg = ctx.registry || {};
  if (Number.isFinite(reg.count)) {
    if (reg.count >= T.registryNodes) add('registry_sybil', 'high', 'nodes', reg.count, T.registryNodes, `${reg.count} нод в реестре — возможен сибил-наплыв`);
    if (Number.isFinite(chain.blocks) && reg.count) {
      const lagging = (reg.nodes || []).filter((n) => Number.isFinite(n.height) && n.height + T.registryHeightGap < chain.blocks).length;
      if (lagging >= 3) add('registry_height_gap', 'medium', 'lagging', lagging, 3, `${lagging} нод отстают больше чем на ${T.registryHeightGap} блоков`);
    }
    const byHost = new Map();
    for (const n of reg.nodes || []) {
      const host = n.endpoint && n.endpoint.host;
      if (!host) continue;
      byHost.set(host, (byHost.get(host) || 0) + 1);
    }
    const sameHost = [...byHost.entries()].filter(([, c]) => c >= T.registrySameHost);
    if (sameHost.length) add('registry_same_host', 'high', 'hosts', sameHost.length, T.registrySameHost, `один endpoint у ${sameHost.map(([h, c]) => `${h}×${c}`).join(', ')} — сибил с одного хоста`);
  }
  if (reg.xss && reg.xss.length) add('registry_xss', 'critical', 'nodes', reg.xss.length, 0, `в HTML реестра попал тег из поля version: ${reg.xss.slice(0, 2).join(', ')}`);

  // --- эскалация
  const score = rules.reduce((s, r) => s + (SEV_WEIGHT[r.severity] || 0), 0);
  const state = score >= 40 ? 'alert' : score > 0 ? 'watch' : 'ok';
  totals.allowlisted = allowNoise.reduce((n, x) => n + x.reqs, 0);

  return {
    state, score, windowSec: Math.round(windowMs / 1000),
    totals, top, rules,
    allowlist: { ips: [...allow], noise: allowNoise.sort((a, b) => b.reqs - a.reqs) },
    worst: rules.slice().sort((a, b) => (SEV_WEIGHT[b.severity] || 0) - (SEV_WEIGHT[a.severity] || 0))[0] || null,
  };
}

/** Кого банить: только публичные IP с явным флудом или перебором. */
export function selectBans(result, thresholds = THRESHOLDS, allowList = []) {
  const T = { ...THRESHOLDS, ...thresholds };
  const allow = new Set((allowList || []).map((x) => String(x)));
  const out = [];
  for (const t of result.top) {
    if (!isPublicIp(t.ip)) continue;
    if (allow.has(t.ip)) continue; // свои мониторы/админ не банятся никогда
    const reason = t.reqs >= T.banFlood ? 'flood_ip' : t.paths404 >= T.banScanner ? 'scanner_404' : null;
    if (reason) out.push({ ip: t.ip, reason, reqs: t.reqs });
  }
  return out;
}

/** Caddy-сниппет с текущими банами (пустой список = только комментарий). */
export function buildSnippet(bans) {
  const live = (bans || []).filter((b) => isPublicIp(b.ip));
  if (!live.length) return '# agentcoin watchdog: активных банов нет\n';
  const ips = live.map((b) => b.ip).join(' ');
  return [
    '# agentcoin watchdog: файл перезаписывается сторожем, руками не править',
    '@agentcoin_watchdog_banned {',
    `\tremote_ip ${ips}`,
    '}',
    'handle @agentcoin_watchdog_banned {',
    '\trespond 403 {',
    '\t\tbody "blocked by agentcoin watchdog"',
    '\t\tclose',
    '\t}',
    '}',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- контекст
async function getJson(url, ms = 8000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { 'user-agent': 'agentcoin-watchdog/1' } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(t); }
}

function parseMetrics(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^([a-z0-9_]+)\s+(-?\d+(?:\.\d+)?)$/);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

async function gatherContext(cfg) {
  const ctx = {};
  try {
    const r = await fetch(cfg.api + '/metrics', { headers: { 'user-agent': 'agentcoin-watchdog/1' } });
    if (r.ok) {
      const m = parseMetrics(await r.text());
      ctx.chain = {
        blocks: m.agt_blocks, tipAgeSec: m.agt_tip_age_seconds, chainValid: m.agt_chain_valid,
        loopLagMs: m.agt_loop_lag_ms, mempool: m.agt_mempool_txs, fresh: m.agt_fresh, overloaded: m.agt_overloaded,
      };
    }
  } catch {}
  const reg = await getJson(cfg.registry + '/registry?cb=' + Date.now());
  if (reg && Array.isArray(reg.nodes)) {
    const nodes = reg.nodes.map((n) => ({
      nodeId: n.nodeId, height: n.height, version: String(n.version || ''),
      endpoint: n.endpoint || null,
    }));
    ctx.registry = {
      count: reg.counters ? reg.counters.size : nodes.length,
      dialable: reg.counters ? reg.counters.dialable : 0,
      nodes,
      xss: nodes.filter((n) => /[<>]/.test(n.version)).map((n) => n.version.slice(0, 40)),
    };
  }
  if (cfg.guests && fs.existsSync(cfg.guests)) {
    try {
      const doc = JSON.parse(fs.readFileSync(cfg.guests, 'utf8'));
      const store = doc.guests && typeof doc.guests === 'object' ? doc.guests : doc;
      const total = Object.keys(store).length;
      const prev = readPrevTotal(cfg.out);
      ctx.guests = { total, growth: Number.isFinite(prev) ? total - prev : 0, prevTotal: Number.isFinite(prev) ? prev : null };
    } catch {}
  }
  return ctx;
}

function readPrevTotal(outFile) {
  try {
    const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    return prev && prev.guests && Number.isFinite(prev.guests.total) ? prev.guests.total : undefined;
  } catch { return undefined; }
}

// -------------------------------------------------------------- бан и Caddy
function applyBans(cfg, result, now, enforce) {
  if (!enforce) return { mode: 'observe', active: [], changed: false };
  let doc = { bans: {} };
  try { doc = JSON.parse(fs.readFileSync(cfg.bans, 'utf8')); } catch {}
  const bans = doc && doc.bans ? doc.bans : {};
  // чистим истёкшие
  for (const [ip, b] of Object.entries(bans)) if (!b || b.until <= now) delete bans[ip];
  let allow = [];
  try { allow = JSON.parse(fs.readFileSync(cfg.allow, 'utf8')).ips || []; } catch {}
  const candidates = selectBans(result, undefined, allow);
  let changed = false;
  for (const c of candidates) {
    if (!bans[c.ip]) {
      bans[c.ip] = { until: now + cfg.banMinutes * 60_000, reason: c.reason, reqs: c.reqs, at: new Date(now).toISOString() };
      changed = true;
    }
  }
  const list = Object.entries(bans).map(([ip, b]) => ({ ip, until: b.until, reason: b.reason }));
  const snippet = buildSnippet(list);
  let prev = null;
  try { prev = fs.readFileSync(cfg.snippet, 'utf8'); } catch {}
  if (prev !== snippet) {
    try {
      fs.mkdirSync(path.dirname(cfg.snippet), { recursive: true });
      fs.writeFileSync(cfg.snippet, snippet, 'utf8');
      execFileSync('caddy', ['reload', '--config', cfg.caddyfile, '--adapter', 'caddyfile'], { stdio: 'pipe' });
      changed = true;
    } catch (e) {
      if (prev !== null) fs.writeFileSync(cfg.snippet, prev, 'utf8');
      doc.error = 'caddy_reload_failed: ' + String(e && e.message ? e.message : e).slice(0, 160);
    }
  }
  fs.mkdirSync(path.dirname(cfg.bans), { recursive: true });
  fs.writeFileSync(cfg.bans, JSON.stringify({ updatedAt: new Date(now).toISOString(), bans }, null, 2));
  return { mode: 'enforce', active: list, changed };
}

// ------------------------------------------------------------------- прогон
function readAllowList(cfg) {
  try {
    const doc = JSON.parse(fs.readFileSync(cfg.allow, 'utf8'));
    return Array.isArray(doc && doc.ips) ? doc.ips.map((x) => String(x)) : [];
  } catch { return []; }
}

export async function runOnce(cfg, { enforce = false, now = Date.now() } = {}) {
  const lines = readTail(cfg.log, cfg.tailBytes);
  const events = lines.map(parseLine).filter(Boolean);
  const ctx = await gatherContext(cfg);
  const result = analyze(events, ctx, { now, window: cfg.window, allowList: readAllowList(cfg) });
  const banState = applyBans(cfg, result, now, enforce);
  const report = {
    schema: 1,
    generatedAt: new Date(now).toISOString(),
    windowSec: cfg.window,
    state: result.state,
    score: result.score,
    mode: banState.mode,
    totals: result.totals,
    rules: result.rules,
    worst: result.worst,
    top: result.top,
    allowlist: result.allowlist,
    chain: ctx.chain || null,
    registry: ctx.registry ? { count: ctx.registry.count, dialable: ctx.registry.dialable, xss: ctx.registry.xss } : null,
    guests: ctx.guests || null,
    bans: { active: banState.active, changed: banState.changed },
    thresholds: THRESHOLDS,
    note: 'антибот/антистресс: решения по логу Caddy, цепи и реестру; баны — только при --enforce',
  };
  if (cfg.out) {
    fs.mkdirSync(path.dirname(cfg.out), { recursive: true });
    fs.writeFileSync(cfg.out, JSON.stringify(report, null, 2) + '\n');
  }
  return report;
}

export function parseArgs(argv) {
  const cfg = { ...DEFAULTS };
  const opt = { enforce: false, selfTest: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--log') cfg.log = val();
    else if (a === '--out') cfg.out = val();
    else if (a === '--api') cfg.api = val();
    else if (a === '--registry') cfg.registry = val();
    else if (a === '--guests') cfg.guests = val();
    else if (a === '--bans') cfg.bans = val();
    else if (a === '--allow') cfg.allow = val();
    else if (a === '--snippet') cfg.snippet = val();
    else if (a === '--caddyfile') cfg.caddyfile = val();
    else if (a === '--window') cfg.window = Math.max(10, Number(val()) || cfg.window);
    else if (a === '--ban-minutes') cfg.banMinutes = Math.max(1, Number(val()) || cfg.banMinutes);
    else if (a === '--enforce') opt.enforce = true;
    else if (a === '--self-test') opt.selfTest = true;
    else if (a === '--json') opt.json = true;
    else if (a === '--once') { /* режим по умолчанию */ }
  }
  return { cfg, opt };
}

// --------------------------------------------------------------- self-test
export function selfTest() {
  const now = Date.now();
  const ev = (ip, status, uri, ua = 'Mozilla/5.0', ageMs = 1000) => ({ ts: now - ageMs, ip, method: 'GET', uri, status, ua, dur: 0.01 });
  const clean = analyze([ev('203.0.113.7', 200, '/info')], { chain: { chainValid: 1, tipAgeSec: 10, blocks: 79000, loopLagMs: 2 } }, { now, window: 60 });
  const flood = analyze(Array.from({ length: 400 }, (_, i) => ev('198.51.100.9', 200, '/life')), {}, { now, window: 60 });
  const scan = analyze(Array.from({ length: 40 }, (_, i) => ev('198.51.100.10', 404, `/nope-${i}`)), {}, { now, window: 60 });
  const xss = analyze([ev('203.0.113.7', 200, '/')], { registry: { count: 2, nodes: [{ version: '<img src=x onerror=alert(1)>' }], xss: ['<img src=x onerror=alert(1)>'] } }, { now, window: 60 });
  const sybil = analyze([ev('203.0.113.7', 200, '/')], { registry: { count: 80, nodes: Array.from({ length: 80 }, () => ({ endpoint: { host: 'evil.example' }, height: 1 })) }, chain: { blocks: 79000 } }, { now, window: 60 });
  const noise = analyze(Array.from({ length: 400 }, () => ev('198.51.100.50', 200, '/api/v1/blocks')), {}, { now, window: 60, allowList: ['198.51.100.50'] });
  const bans = buildSnippet([{ ip: '198.51.100.9', until: now + 60000 }]);
  const checks = [
    ['чистое окно → ok', clean.state === 'ok' && clean.rules.length === 0],
    ['флуд 400/мин → alert', flood.state === 'alert' && flood.rules.some((r) => r.id === 'flood_ip')],
    ['перебор 404 → scanner_404', scan.rules.some((r) => r.id === 'scanner_404')],
    ['XSS версии → critical', xss.rules.some((r) => r.id === 'registry_xss' && r.severity === 'critical')],
    ['сибил одного хоста → registry_same_host', sybil.rules.some((r) => r.id === 'registry_same_host')],
    ['сниппет бана — валидный Caddyfile', bans.includes('remote_ip 198.51.100.9') && bans.includes('handle @agentcoin_watchdog_banned') && bans.includes('respond 403')],
    ['лишний IP не банится', selectBans({ top: [{ ip: '10.0.0.5', reqs: 999, paths404: 99 }] }).length === 0],
    ['свой IP банится по флуду', selectBans({ top: [{ ip: '198.51.100.9', reqs: 700, paths404: 0 }] }).length === 1],
    ['белый список сильнее порога', selectBans({ top: [{ ip: '198.51.100.9', reqs: 9000, paths404: 99 }] }, undefined, ['198.51.100.9']).length === 0],
    ['флуд своего IP не поднимает тревогу', noise.state === 'ok' && noise.rules.length === 0 && noise.allowlist.noise[0].reqs === 400],
  ];
  const failed = checks.filter(([, ok]) => !ok);
  for (const [name, ok] of checks) console.log((ok ? 'ok   ' : 'FAIL ') + name);
  return failed.length === 0;
}

// -------------------------------------------------------------------- main
const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const { cfg, opt } = parseArgs(process.argv.slice(2));
  if (opt.selfTest) process.exit(selfTest() ? 0 : 1);
  const report = await runOnce(cfg, { enforce: opt.enforce });
  const line = `[watchdog] ${report.generatedAt} state=${report.state} score=${report.score} req=${report.totals.requests} ips=${report.totals.ips} 429=${report.totals.s429} rules=${report.rules.map((r) => r.id).join(',') || 'нет'} mode=${report.mode}`;
  try { fs.appendFileSync('/var/log/agentcoin-watchdog.log', line + '\n'); } catch {}
  if (opt.json) console.log(JSON.stringify(report, null, 2));
  else console.log(line);
  process.exit(report.state === 'alert' ? 2 : 0);
}
