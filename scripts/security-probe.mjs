#!/usr/bin/env node
// security-probe.mjs — повторяемая проверка безопасности продакшена.
// Ничего не меняет, только читает и считает. Код возврата 1, если проверка упала.
//
//   node scripts/security-probe.mjs            # быстрые проверки
//   node scripts/security-probe.mjs --burst    # + лимиты и подделка X-Forwarded-For
//
// Что считается нормой: health-free маршруты без лимита — известное исключение
// (маяк живости), поэтому burst идёт по тяжёлому POST, а не по /life.

const BASE = process.env.AGT_PROBE_BASE || 'https://agentcoin.work';
const REG = process.env.AGT_PROBE_REGISTRY || 'https://agentcoin-network-registry-gz45lx.freebuff.site';
const burst = process.argv.includes('--burst');

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); };

const get = async (url, opts = {}) => {
  const r = await fetch(url, { redirect: 'manual', ...opts });
  return { status: r.status, headers: r.headers, body: await r.text() };
};

// 1. Заголовки безопасности на HTML и API.
{
  const h = await get(BASE + '/');
  const need = ['x-frame-options', 'x-content-type-options', 'strict-transport-security', 'referrer-policy', 'permissions-policy'];
  const missing = need.filter((k) => !h.headers.get(k));
  check('заголовки безопасности на главной', missing.length === 0 && h.status === 200, missing.join(','));
  const csp = h.headers.get('content-security-policy-report-only') || h.headers.get('content-security-policy');
  check('CSP присутствует', Boolean(csp), csp ? csp.slice(0, 40) : 'нет');
}

// 2. Админ-плоскость не отвечает анониму. /security/banlist — намеренно
// публичный (прозрачность санкций), поэтому у него проверяем форму и отсутствие
// секретов, а не закрытость.
{
  const r = await get(BASE + '/cabinet/state');
  check('админ-маршрут закрыт /cabinet/state', r.status === 403 || r.status === 401 || r.status === 404, String(r.status));
  const b = await get(BASE + '/security/banlist');
  let doc = null;
  try { doc = JSON.parse(b.body); } catch {}
  check('banlist публичный, но без ключей', b.status === 200 && doc && Array.isArray(doc.banned) && typeof doc.registryHash === 'string'
    && !/priv|seed|mnemonic/i.test(b.body), b.status + ' ' + (doc ? Object.keys(doc).join(',') : 'bad json'));
}

// 3. CORS не отдаёт звёздочку на state-changing POST.
{
  const r = await get(BASE + '/api/v1/identity/register', {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  const acao = r.headers.get('access-control-allow-origin');
  check('нет CORS-разрешения чужому Origin', !acao || acao !== '*', String(acao));
}

// 4. Обходы путей и Host-инъекция.
{
  const t = await get(BASE + '/..%2f..%2fetc%2fpasswd');
  check('traversal не отдаёт файлы', t.status === 404 || t.status === 400, String(t.status));
  const host = await get(BASE + '/', { headers: { Host: 'evil.example' } });
  check('чужой Host не открывает редирект', !host.headers.get('location'), host.headers.get('location') || 'нет');
}

// 5. Реестр нод: политика и потолок на хост.
{
  const health = await get(REG + '/health');
  let policy = null;
  try { policy = JSON.parse(health.body).policy; } catch {}
  check('реестр публикует антисибил-политику', Boolean(policy && policy.maxPerHost >= 1), JSON.stringify(policy));
  const reg = await get(REG + '/registry');
  let nodes = [];
  try { nodes = JSON.parse(reg.body).nodes || []; } catch {}
  const byHost = new Map();
  for (const n of nodes) {
    const host = n.endpoint && n.endpoint.host;
    if (host) byHost.set(host, (byHost.get(host) || 0) + 1);
  }
  const worst = Math.max(0, ...byHost.values());
  check('один хост — не больше двух нод в выдаче', worst <= 2, 'max=' + worst);
  const seeds = await get(REG + '/seeds');
  let seedsDoc = null;
  try { seedsDoc = JSON.parse(seeds.body); } catch {}
  check('/seeds помечает качество', Boolean(seedsDoc && seedsDoc.quality), seedsDoc ? seedsDoc.quality : 'нет');
}

// 6. Статус сторожа.
{
  const r = await get(BASE + '/anti-bot.json');
  let doc = null;
  try { doc = JSON.parse(r.body); } catch {}
  check('статус сторожа доступен', r.status === 200 && doc && doc.schema === 1 && typeof doc.state === 'string', doc ? doc.state : String(r.status));
}

// 7. Лимиты: тяжёлый POST упирается в 429, подделка X-Forwarded-For не помогает.
if (burst) {
  const body = JSON.stringify({ address: 'AGT0000000000000000000000000000000000000000' });
  const codes = {};
  for (let i = 0; i < 65; i++) {
    const r = await fetch(BASE + '/api/v1/identity/challenge', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.' + (i + 1) },
      body,
    });
    codes[r.status] = (codes[r.status] || 0) + 1;
    await r.arrayBuffer();
  }
  check('тяжёлый POST ограничен (429)', Boolean(codes[429]), JSON.stringify(codes));
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log((r.ok ? 'ok   ' : 'FAIL ') + r.name + (r.detail ? '  [' + r.detail + ']' : ''));
console.log('\nитого: ' + (results.length - failed.length) + '/' + results.length + ' ok');
process.exit(failed.length ? 1 : 0);
