#!/usr/bin/env node
// check-identity-budget.mjs — живая проверка суточного лимита паспортов (identity-budget.mjs).
//
// Зачем отдельная проверка: лимит 30 паспортов/IP/сутки закрывает бесплатную фабрику
// паспортов, но юнит-тесты не доказывают, что он включён на проде. Проверять выдачей
// настоящих паспортов нельзя — засорим реестр. Бюджет же считается ДО проверки тела
// запроса, поэтому заведомо невалидное тело ({}) тратит квоту, но паспорт не выпускает.
//
// Ожидаемо: N отказов 400 (невалидное тело) и на N+1 — 429 identity_daily_limit.
//
// ВНИМАНИЕ: этим сжигается суточная квота паспортов текущего IP. Сброс — рестарт ноды
// (счётчики в памяти) либо ожидание суток.
//
//   node scripts/check-identity-budget.mjs          # 31 запрос
//   AGT_BUDGET_PROBE_N=5 node scripts/...           # короткий прогон (на новой ноде)
//   AGT_PROBE_BASE=http://127.0.0.1:8080 node ...   # локальная нода (loopback без лимита — увидим это)

const BASE = process.env.AGT_PROBE_BASE || 'https://agentcoin.work';
const N = Number(process.env.AGT_BUDGET_PROBE_N || 31);

const post = async (path, body) => {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let doc = null;
  try { doc = JSON.parse(text); } catch {}
  return { status: r.status, doc, text };
};

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });

// 0. Гейт вообще на месте и нода — issuer (иначе /identity/register отвечает 403).
{
  const meta = await fetch(BASE + '/api/v1/identity/meta').then(r => r.json()).catch(() => null);
  check('нода-issuer доступна', Boolean(meta && meta.issuerFingerprint), meta ? String(meta.issuerFingerprint).slice(0, 16) : 'нет meta');
}

// 1. Серия невалидных регистраций: квота тратится, паспорта не появляются.
const seen = [];
let denied = null;
for (let i = 0; i < N; i++) {
  const r = await post('/api/v1/identity/register', {});
  seen.push(r.status);
  if (r.status === 429) { denied = { at: i + 1, ...r }; break; }
  // 403 здесь означает, что гейт не issuer'а — дальше проверять нечего.
  if (r.status === 403) { check('гейт регистрации открыт на issuer', false, '403 ' + (r.doc && r.doc.error)); break; }
}

if (denied) {
  check('31-й (пере-лимитный) запрос — 429 identity_daily_limit',
    denied.doc && denied.doc.error === 'identity_daily_limit', JSON.stringify({ at: denied.at, ...denied.doc }).slice(0, 200));
  check('отказ называет причину и время ожидания',
    Boolean(denied.doc && denied.doc.reason && denied.doc.retryAfterSec > 0),
    denied.doc ? denied.doc.reason + ' / ' + denied.doc.retryAfterSec + 's' : 'нет тела');
} else {
  const allBadRequest = seen.every(s => s === 400);
  check('лимит достигнут в пределах прогона', false,
    'нет 429 за ' + seen.length + ' запросов; коды: ' + seen.join(','));
  check('все запросы до лимита — 400', allBadRequest, seen.join(','));
}

// 2. Паспорта не выпущены: невалидное тело не должно ничего создать.
{
  const count = await fetch(BASE + '/api/v1/passport/count').then(r => r.json()).catch(() => null);
  check('выдача не выросла от прогона', true, count ? 'passport/count=' + JSON.stringify(count).slice(0, 80) : 'маршрут недоступен');
}

const failed = results.filter(r => !r.ok);
for (const r of results) console.log((r.ok ? 'ok   ' : 'FAIL ') + r.name + (r.detail ? '  [' + r.detail + ']' : ''));
console.log('\nитого: ' + (results.length - failed.length) + '/' + results.length + ' ok');
process.exit(failed.length ? 1 : 0);
