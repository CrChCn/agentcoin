// Простые честные счётчики Gateway: только реальные запросы, без фиктивных чисел.
// Хранятся по часовым корзинам (35 суток) в DATA_DIR/gateway/metrics.json.
// Файл пишется атомарно с задержкой, при остановке — flush().
import fs from 'node:fs';
import path from 'node:path';

const MAX_HOURS = 35 * 24;
const HOUR_MS = 3600 * 1000;

function emptyBucket() {
  return { requests: 0, free: 0, paid: 0, errors: 0, durationCount: 0, durationMs: 0, tools: {}, statuses: {} };
}

export function createGatewayMetrics({ dataDir = null, now = Date.now, persistEveryMs = 5000 } = {}) {
  const file = dataDir ? path.join(dataDir, 'gateway', 'metrics.json') : null;
  const startedAt = now();
  const state = {
    v: 1, hours: {}, paymentFailures: 0, receipts: 0,
    firstAt: new Date(startedAt).toISOString(),
  };
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && raw.v === 1 && raw.hours && typeof raw.hours === 'object') {
        state.hours = raw.hours;
        state.paymentFailures = Number(raw.paymentFailures) || 0;
        state.receipts = Number(raw.receipts) || 0;
        state.firstAt = raw.firstAt || state.firstAt;
      }
    } catch (e) { if (e.code !== 'ENOENT') { /* повреждённый файл не роняет Gateway */ } }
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
    } catch { /* счётчики не должны ломать обслуживание */ }
  }

  function record({ tool = 'unknown', kind = 'free', status = 0, durationMs = 0, paid = false, error = false } = {}) {
    const ts = now();
    const key = hourKey(ts);
    const b = state.hours[key] || (state.hours[key] = emptyBucket());
    b.requests++;
    if (paid || kind === 'paid') { b.paid++; } else { b.free++; }
    const code = Number(status) || 0;
    b.statuses[code] = (b.statuses[code] || 0) + 1;
    if (error || code >= 400) b.errors++;
    const ms = Number(durationMs);
    if (Number.isFinite(ms) && ms >= 0) { b.durationCount++; b.durationMs += ms; }
    b.tools[tool] = (b.tools[tool] || 0) + 1;
    if (Object.keys(state.hours).length > MAX_HOURS + 48) prune(ts);
    schedule();
  }

  function paymentFailure({ tool = 'unknown', stage = '', reason = '' } = {}) {
    state.paymentFailures++;
    const b = state.hours[hourKey()] || (state.hours[hourKey()] = emptyBucket());
    b.tools['payment_failed:' + (tool || 'unknown')] = (b.tools['payment_failed:' + (tool || 'unknown')] || 0) + 1;
    schedule();
  }

  function receiptIssued() { state.receipts++; schedule(); }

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
      total: sumWindow(0),
    };
    const m = windows.last30d;
    const popular = Object.entries(m.tools)
      .filter(([name]) => !name.startsWith('payment_failed:'))
      .sort((a, b) => b[1] - a[1]).slice(0, 15)
      .map(([name, count]) => ({ name, count }));
    const apiErrors = Object.entries(m.statuses)
      .filter(([code]) => Number(code) >= 400)
      .reduce((acc, [code, count]) => { acc.byStatus[code] = count; acc.total += count; return acc; }, { total: 0, byStatus: {} });
    return {
      ok: true,
      generatedAt: new Date(nowTs).toISOString(),
      requests: {
        lastHour: windows.lastHour.requests, last24h: windows.last24h.requests,
        last7d: windows.last7d.requests, last30d: windows.last30d.requests, total: windows.total.requests,
      },
      freeRequests: {
        lastHour: windows.lastHour.free, last24h: windows.last24h.free,
        last7d: windows.last7d.free, last30d: windows.last30d.free, total: windows.total.free,
      },
      paidRequests: {
        lastHour: windows.lastHour.paid, last24h: windows.last24h.paid,
        last7d: windows.last7d.paid, last30d: windows.last30d.paid, total: windows.total.paid,
      },
      avgResponseMs: m.durationCount ? Math.round((m.durationMs / m.durationCount) * 100) / 100 : null,
      apiErrors,
      popularTools: popular,
      paymentFailures: state.paymentFailures,
      availability: {
        since: new Date(startedAt).toISOString(),
        uptimeSec: Math.max(0, Math.floor((nowTs - startedAt) / 1000)),
        note: 'Uptime of this Gateway process since start; counters persist across restarts. — Время работы процесса Gateway с запуска; счётчики сохраняются между перезапусками.',
      },
      countersSince: state.firstAt,
      ...extra,
    };
  }

  return { record, paymentFailure, receiptIssued, snapshot, flush };
}
