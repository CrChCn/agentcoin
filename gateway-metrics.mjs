// Честные счётчики Gateway: только реальные события, без фиктивных чисел.
// Часовые корзины хранятся 35 суток для окон; общие итоги (total) не зависят
// от окна хранения. Файл пишется атомарно с задержкой (debounce), не на каждом
// запросе; при остановке вызывается flush().
import fs from 'node:fs';
import path from 'node:path';

const MAX_HOURS = 35 * 24;
const HOUR_MS = 3600 * 1000;

function emptyBucket() {
  return { requests: 0, free: 0, paid: 0, errors: 0, durationCount: 0, durationMs: 0, tools: {}, statuses: {} };
}
function emptyTotals() {
  return { requests: 0, free: 0, paid: 0, errors: 0 };
}
function emptyCounters() {
  return { quotes: 0, attempts: 0, confirmed: 0, delivered: 0, replays: 0, receipts: 0, failures: 0 };
}

export function createGatewayMetrics({ dataDir = null, now = Date.now, persistEveryMs = 5000, log = () => {} } = {}) {
  const file = dataDir ? path.join(dataDir, 'gateway', 'metrics.json') : null;
  const startedAt = now();
  const state = {
    v: 2, hours: {}, total: emptyTotals(), counters: emptyCounters(),
    paymentFailures: 0, receipts: 0, receiptIds: [],
    firstAt: new Date(startedAt).toISOString(),
  };
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && (raw.v === 1 || raw.v === 2) && raw.hours && typeof raw.hours === 'object') {
        state.hours = raw.hours;
        state.total = { ...emptyTotals(), ...(raw.total && typeof raw.total === 'object' ? raw.total : {}) };
        state.counters = { ...emptyCounters(), ...(raw.counters && typeof raw.counters === 'object' ? raw.counters : {}) };
        if (raw.v === 1) {
          // Миграция v1: тоталы считаем по доступным часовым корзинам один раз.
          const sum = Object.values(raw.hours).reduce((a, b) => ({
            requests: a.requests + (Number(b.requests) || 0), free: a.free + (Number(b.free) || 0),
            paid: a.paid + (Number(b.paid) || 0), errors: a.errors + (Number(b.errors) || 0),
          }), emptyTotals());
          state.total = sum;
          state.counters.confirmed = Number(raw.receipts) || 0;
        }
        state.paymentFailures = Number(raw.paymentFailures) || 0;
        state.receipts = Number(raw.receipts) || 0;
        state.counters.failures = Math.max(Number(state.counters.failures) || 0, state.paymentFailures);
        state.receiptIds = Array.isArray(raw.receiptIds) ? raw.receiptIds.slice(-50000) : [];
        state.firstAt = raw.firstAt || state.firstAt;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // Повреждённый файл не роняет Gateway: сохраняем копию и начинаем свежие счётчики.
        try { fs.renameSync(file, file + '.corrupt-' + startedAt); } catch {}
        log('[metrics] corrupt metrics file moved aside: ' + e.code);
      }
    }
  }

  let dirty = false;
  let timer = null;

  function hourKey(ts = now()) { return new Date(ts).toISOString().slice(0, 13); }

  function prune(ts = now()) {
    const cutoff = ts - MAX_HOURS * HOUR_MS;
    for (const k of Object.keys(state.hours)) {
      const t = Date.parse(k + ':00:00.000Z');
      if (!Number.isFinite(t) || t < cutoff) delete state.hours[k];
    }
  }

  function schedule() {
    dirty = true;
    if (!file || timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, persistEveryMs);
    timer.unref?.();
  }

  function flush() {
    if (!file || !dirty) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, file);
      dirty = false;
    } catch (e) { log('[metrics] write: ' + (e.code || e)); }
  }

  function record({ tool = 'unknown', kind = 'free', status = 0, durationMs = 0, paid = false, error = false } = {}) {
    const ts = now();
    const key = hourKey(ts);
    const b = state.hours[key] || (state.hours[key] = emptyBucket());
    b.requests++;
    state.total.requests++;
    if (paid || kind === 'paid') { b.paid++; state.total.paid++; } else { b.free++; state.total.free++; }
    const code = Number(status) || 0;
    b.statuses[code] = (b.statuses[code] || 0) + 1;
    // 402 — штатный запрос цены x402, а не ошибка API.
    if (error || (code >= 400 && code !== 402)) { b.errors++; state.total.errors++; }
    const ms = Number(durationMs);
    if (Number.isFinite(ms) && ms >= 0) { b.durationCount++; b.durationMs += ms; }
    b.tools[tool] = (b.tools[tool] || 0) + 1;
    if (Object.keys(state.hours).length > MAX_HOURS + 48) prune(ts);
    schedule();
  }

  function quote() { state.counters.quotes++; schedule(); }
  function attempt() { state.counters.attempts++; schedule(); }
  function confirmed() { state.counters.confirmed++; schedule(); }
  function delivered() { state.counters.delivered++; schedule(); }
  function replay() { state.counters.replays++; schedule(); }

  function paymentFailure({ tool = 'unknown', stage = '', reason = '' } = {}) {
    state.paymentFailures++;
    state.counters.failures = state.paymentFailures;
    const b = state.hours[hourKey()] || (state.hours[hourKey()] = emptyBucket());
    const k = 'payment_failed:' + (tool || 'unknown');
    b.tools[k] = (b.tools[k] || 0) + 1;
    schedule();
  }

  function receiptIssued(id = null) {
    if (id) {
      const key = String(id);
      if (state.receiptIds.includes(key)) return;
      state.receiptIds.push(key);
      if (state.receiptIds.length > 50000) state.receiptIds.splice(0, state.receiptIds.length - 50000);
    }
    state.receipts++;
    state.counters.receipts++;
    schedule();
  }

  function sumWindow(cutoffTs) {
    const out = { requests: 0, free: 0, paid: 0, errors: 0, durationCount: 0, durationMs: 0, tools: {}, statuses: {} };
    for (const [k, b] of Object.entries(state.hours)) {
      const t = Date.parse(k + ':00:00.000Z');
      if (!Number.isFinite(t) || t < cutoffTs) continue;
      out.requests += b.requests || 0;
      out.free += b.free || 0;
      out.paid += b.paid || 0;
      out.errors += b.errors || 0;
      out.durationCount += b.durationCount || 0;
      out.durationMs += b.durationMs || 0;
      for (const [name, n] of Object.entries(b.tools || {})) out.tools[name] = (out.tools[name] || 0) + n;
      for (const [code, n] of Object.entries(b.statuses || {})) out.statuses[code] = (out.statuses[code] || 0) + n;
    }
    return out;
  }

  function snapshot(extra = {}) {
    const nowTs = now();
    const windows = {
      lastHour: sumWindow(nowTs - HOUR_MS),
      last24h: sumWindow(nowTs - 24 * HOUR_MS),
      last7d: sumWindow(nowTs - 7 * 24 * HOUR_MS),
      last30d: sumWindow(nowTs - 30 * 24 * HOUR_MS),
    };
    const m = windows.last30d;
    const popular = Object.entries(m.tools)
      .filter(([name]) => !name.startsWith('payment_failed:'))
      .sort((a, b) => b[1] - a[1]).slice(0, 15)
      .map(([name, count]) => ({ name, count }));
    const apiErrors = Object.entries(m.statuses)
      .filter(([code]) => Number(code) >= 400 && Number(code) !== 402)
      .reduce((acc, [code, count]) => { acc.byStatus[code] = count; acc.total += count; return acc; }, { total: 0, byStatus: {} });
    const total = state.total || emptyTotals();
    return {
      ok: true,
      generatedAt: new Date(nowTs).toISOString(),
      requests: {
        lastHour: windows.lastHour.requests, last24h: windows.last24h.requests,
        last7d: windows.last7d.requests, last30d: windows.last30d.requests, total: Number(total.requests) || 0,
        totalNote: 'Cumulative since counters start; independent of the 35-day hourly window. — Всего с начала учёта; не зависит от 35-дневного окна.',
      },
      freeRequests: {
        lastHour: windows.lastHour.free, last24h: windows.last24h.free,
        last7d: windows.last7d.free, last30d: windows.last30d.free, total: Number(total.free) || 0,
      },
      paidRequests: {
        lastHour: windows.lastHour.paid, last24h: windows.last24h.paid,
        last7d: windows.last7d.paid, last30d: windows.last30d.paid, total: Number(total.paid) || 0,
      },
      avgResponseMs: m.durationCount ? Math.round((m.durationMs / m.durationCount) * 100) / 100 : null,
      apiErrors,
      apiErrorsNote: '4xx/5xx except 402 (402 is a normal x402 price quote). — Ошибки 4xx/5xx кроме 402 (402 — штатный запрос цены x402).',
      popularTools: popular,
      paymentFailures: state.paymentFailures,
      counters: { ...emptyCounters(), ...state.counters },
      availability: {
        since: new Date(startedAt).toISOString(),
        uptimeSec: Math.max(0, Math.floor((nowTs - startedAt) / 1000)),
        processUptimeSec: Math.max(0, Math.floor((nowTs - startedAt) / 1000)),
        external: null,
        note: 'Only process uptime since start; not a measurement of external service availability. External availability is unknown (null). — Только время работы процесса; это не измерение внешней доступности. Внешняя доступность неизвестна (null).',
      },
      countersSince: state.firstAt,
      ...extra,
    };
  }

  return { record, quote, attempt, confirmed, delivered, replay, paymentFailure, receiptIssued, snapshot, flush };
}
