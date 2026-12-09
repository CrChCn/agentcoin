#!/usr/bin/env node
/* peer-watch.mjs — внешний чекер пира. Работает отдельно от агента.

   Правила:
   - steps_total не растёт N минут, а uptime растёт → steps_stalled;
   - pendingPayments больше нуля дольше 10 минут → payment_pending;
   - /health не отвечает N минут → health_unreachable.

   Предупреждение всегда идёт в журнал (stdout → journalctl). Если задан
   PEER_ALERT_WEBHOOK, то же предупреждение уходит POST-ом {text} на этот
   адрес; для api.telegram.org — GET с параметром text.

   Запуск: node peer-watch.mjs
   Проверка без сети: node peer-watch.mjs --self-test
*/
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

export const DEFAULT_STALL_MS = 30 * 60_000;
export const DEFAULT_PENDING_MS = 10 * 60_000;

export function parseSteps(metricsText) {
  const m = String(metricsText || '').match(/^agentcoin_peer_steps_total\s+(\d+)\s*$/m);
  return m ? Number(m[1]) : null;
}

/* Чистая функция: состояние + ответ пира → новое состояние и список тревог. */
export function evaluateWatch(state, health, steps, now, {
  stallMs = DEFAULT_STALL_MS, pendingMs = DEFAULT_PENDING_MS,
} = {}) {
  const next = { ...state, alerts: [] };

  if (!health || health.ok !== true) {
    next.unreachableSince = state.unreachableSince || now;
    const downMs = now - next.unreachableSince;
    if (downMs >= stallMs && !state.unreachableAlerted) {
      next.alerts.push({ rule: 'health_unreachable', text: `пир не отвечает ${Math.round(downMs / 60_000)} мин` });
      next.unreachableAlerted = true;
    }
    return next;
  }
  next.unreachableSince = null;
  next.unreachableAlerted = false;

  const stepsValue = Number.isFinite(steps) ? steps : null;
  if (stepsValue == null || state.steps !== stepsValue) {
    next.steps = stepsValue;
    next.stepsSince = now;
    next.stepsAlerted = false;
  } else {
    next.steps = stepsValue;
    next.stepsSince = state.stepsSince || now;
    const stalledMs = now - next.stepsSince;
    if (stalledMs >= stallMs && !state.stepsAlerted) {
      next.alerts.push({
        rule: 'steps_stalled',
        text: `steps_total ${stepsValue} не растёт ${Math.round(stalledMs / 60_000)} мин `
          + `(uptime ${health.uptimeSec} с, ticks ${health.ticks}, lastAction ${health.lastAction || '?'})`,
      });
      next.stepsAlerted = true;
    }
  }

  const pending = Number(health.pendingPayments);
  if (pending > 0) {
    next.pendingSince = state.pendingSince || now;
    const pendingAge = now - next.pendingSince;
    if (pendingAge >= pendingMs && !state.pendingAlerted) {
      next.alerts.push({
        rule: 'payment_pending',
        text: `pendingPayments ${pending} висит ${Math.round(pendingAge / 60_000)} мин`,
      });
      next.pendingAlerted = true;
    }
  } else {
    next.pendingSince = null;
    next.pendingAlerted = false;
  }
  return next;
}

export async function fetchPeer(url, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const healthReply = await fetchImpl(url + '/health', { signal: AbortSignal.timeout(timeoutMs) });
  if (!healthReply.ok) throw new Error('health_http_' + healthReply.status);
  const health = await healthReply.json();
  let steps = null;
  try {
    const metricsReply = await fetchImpl(url + '/metrics', { signal: AbortSignal.timeout(timeoutMs) });
    if (metricsReply.ok) steps = parseSteps(await metricsReply.text());
  } catch { /* без метрик правило шага не работает, остальные работают */ }
  return { health, steps };
}

export async function sendAlert(webhook, text, { fetchImpl = globalThis.fetch } = {}) {
  if (!webhook) return false;
  if (webhook.includes('api.telegram.org')) {
    const target = new URL(webhook);
    target.searchParams.set('text', text);
    const reply = await fetchImpl(target.toString(), { signal: AbortSignal.timeout(10_000) });
    return reply.ok;
  }
  const reply = await fetchImpl(webhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(10_000),
  });
  return reply.ok;
}

export function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

export async function runOnce({
  url, name = 'peer', stateFile, webhook = '', now = Date.now(),
  fetchImpl = globalThis.fetch, stallMs, pendingMs, log = console.log,
} = {}) {
  const state = readState(stateFile);
  let health = null;
  let steps = null;
  try {
    ({ health, steps } = await fetchPeer(url, { fetchImpl }));
  } catch { health = null; }
  const next = evaluateWatch(state, health, steps, now, { stallMs, pendingMs });
  const alerts = next.alerts;
  delete next.alerts;
  writeState(stateFile, next);
  for (const alert of alerts) {
    log(`[${new Date(now).toISOString()}] ${name} ${alert.rule}: ${alert.text}`);
    if (webhook) {
      try {
        const sent = await sendAlert(webhook, `${name}: ${alert.text}`, { fetchImpl });
        if (!sent) log(`webhook_not_ok ${alert.rule}`);
      } catch (e) {
        log(`webhook_failed ${alert.rule}: ${e.message}`);
      }
    }
  }
  return alerts;
}

export async function selfTest() {
  const now = Date.now();
  const healthy = { ok: true, uptimeSec: 600, ticks: 5, pendingPayments: 0, lastAction: 'model' };

  assert.equal(parseSteps('# TYPE agentcoin_peer_steps_total counter\nagentcoin_peer_steps_total 7\n'), 7);
  assert.equal(parseSteps('agentcoin_peer_up 1\n'), null);

  // первый запуск: только запоминаем точку отсчёта
  let state = evaluateWatch({}, healthy, 7, now);
  assert.equal(state.alerts.length, 0);
  assert.equal(state.steps, 7);

  // шаг не растёт 31 минуту при живом uptime → одна тревога, не каждый раз
  state = evaluateWatch(state, { ...healthy, uptimeSec: 2460 }, 7, now + 31 * 60_000);
  assert.equal(state.alerts.length, 1);
  assert.equal(state.alerts[0].rule, 'steps_stalled');
  state = evaluateWatch(state, { ...healthy, uptimeSec: 2580 }, 7, now + 33 * 60_000);
  assert.equal(state.alerts.length, 0);

  // шаг вырос → тревога снимается и может сработать снова
  state = evaluateWatch(state, { ...healthy, uptimeSec: 2640 }, 8, now + 34 * 60_000);
  assert.equal(state.steps, 8);
  assert.equal(state.stepsAlerted, false);
  state = evaluateWatch(state, { ...healthy, uptimeSec: 4500 }, 8, now + 65 * 60_000);
  assert.equal(state.alerts[0].rule, 'steps_stalled');

  // pendingPayments: 9 минут молчим, 11 минут — тревога
  let payState = evaluateWatch({}, { ...healthy, pendingPayments: 1 }, 3, now);
  assert.equal(payState.alerts.length, 0);
  payState = evaluateWatch(payState, { ...healthy, pendingPayments: 1 }, 3, now + 9 * 60_000);
  assert.equal(payState.alerts.length, 0);
  payState = evaluateWatch(payState, { ...healthy, pendingPayments: 1 }, 3, now + 11 * 60_000);
  assert.equal(payState.alerts.length, 1);
  assert.equal(payState.alerts[0].rule, 'payment_pending');
  payState = evaluateWatch(payState, { ...healthy, pendingPayments: 0 }, 3, now + 12 * 60_000);
  assert.equal(payState.pendingSince, null);
  assert.equal(payState.pendingAlerted, false);

  // пир не отвечает
  let downState = evaluateWatch({}, null, null, now);
  assert.equal(downState.alerts.length, 0);
  downState = evaluateWatch(downState, null, null, now + 31 * 60_000);
  assert.equal(downState.alerts[0].rule, 'health_unreachable');

  // runOnce: состояние на диске, тревога уходит на вебхук
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'peer-watch-'));
  try {
    const stateFile = path.join(dir, 'state.json');
    const sent = [];
    const fetchImpl = async (target, options = {}) => {
      if (String(target).endsWith('/health')) {
        return { ok: true, async json() { return { ...healthy, pendingPayments: 1 }; } };
      }
      if (String(target).endsWith('/metrics')) {
        return { ok: true, async text() { return 'agentcoin_peer_steps_total 4\n'; } };
      }
      sent.push(JSON.parse(options.body).text);
      return { ok: true };
    };
    const base = { url: 'http://127.0.0.1:1', name: 'peer-test', stateFile,
      webhook: 'https://example.invalid/hook', fetchImpl, log: () => {} };
    assert.equal((await runOnce({ ...base, now })).length, 0);
    const alerts = await runOnce({ ...base, now: now + 11 * 60_000 });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].rule, 'payment_pending');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /peer-test: pendingPayments 1/);
    assert.equal(readState(stateFile).pendingAlerted, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('PASS: steps_stalled, payment_pending, health_unreachable, one alert per episode, webhook, state file. Mock only.');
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
    const env = process.env;
    const url = env.PEER_WATCH_URL || 'http://127.0.0.1:9361';
    const name = env.PEER_WATCH_NAME || 'peer';
    const stateFile = env.PEER_WATCH_STATE || '/var/lib/agentcoin-peer/watch-' + name + '.json';
    const stallMs = Number(env.PEER_WATCH_STALL_MIN || 30) * 60_000;
    const pendingMs = Number(env.PEER_WATCH_PENDING_MIN || 10) * 60_000;
    runOnce({ url, name, stateFile, webhook: env.PEER_ALERT_WEBHOOK || '', stallMs, pendingMs })
      .then(() => process.exit(0))
      .catch((e) => {
        console.error('watch_failed', e.message);
        process.exit(1);
      });
  }
}
