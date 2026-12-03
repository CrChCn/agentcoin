import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, selectBans, buildSnippet, parseLine, isPublicIp, THRESHOLDS } from '../tools/agent-watchdog.mjs';

const now = 1_800_000_000_000;

function ev(ip, status, uri, ua = 'Mozilla/5.0', ageSec = 1, method = 'GET') {
  return { ts: now - ageSec * 1000, ip, method, uri, status, ua, dur: 0.01 };
}
const opts = { now, window: 60 };

test('parseLine понимает строку access-лога Caddy и отбрасывает мусор', () => {
  const line = JSON.stringify({
    ts: now / 1000, status: 200, request: { client_ip: '203.0.113.5', method: 'GET', uri: '/api/v1/life', headers: { 'User-Agent': ['bot/1'] } },
  });
  const e = parseLine(line);
  assert.equal(e.ip, '203.0.113.5');
  assert.equal(e.uri, '/api/v1/life');
  assert.equal(e.ua, 'bot/1');
  assert.equal(parseLine('not json'), null);
  assert.equal(parseLine(JSON.stringify({ ts: 1 })), null);
});

test('тихий час: ни одного правила, состояние ok', () => {
  const r = analyze([ev('203.0.113.7', 200, '/info')], { chain: { chainValid: 1, tipAgeSec: 5, blocks: 79000, loopLagMs: 1 } }, opts);
  assert.equal(r.state, 'ok');
  assert.equal(r.rules.length, 0);
});

test('флуд одного IP даёт critical и alert', () => {
  const events = Array.from({ length: 350 }, () => ev('198.51.100.9', 200, '/life'));
  const r = analyze(events, {}, opts);
  assert.equal(r.state, 'alert');
  const flood = r.rules.find((x) => x.id === 'flood_ip');
  assert.ok(flood);
  assert.equal(flood.severity, 'critical');
  assert.ok(flood.value >= THRESHOLDS.ipFloodHard);
});

test('перебор путей с 404 детектируется отдельно от объёма', () => {
  const events = Array.from({ length: 30 }, (_, i) => ev('198.51.100.10', 404, `/secret-${i}`));
  const r = analyze(events, {}, opts);
  assert.ok(r.rules.some((x) => x.id === 'scanner_404'));
});

test('горячий цикл по одному пути — medium, не critical', () => {
  const events = Array.from({ length: 90 }, () => ev('198.51.100.11', 200, '/queue/status'));
  const r = analyze(events, {}, opts);
  const hot = r.rules.find((x) => x.id === 'hot_loop');
  assert.equal(hot?.severity, 'medium');
  assert.equal(r.rules.filter((x) => x.severity === 'critical').length, 0);
});

test('429-шторм поднимается по абсолютному числу и по доле', () => {
  const events = Array.from({ length: 100 }, () => ev('198.51.100.12', 429, '/api/v1/identity/challenge'));
  const r = analyze(events, {}, opts);
  assert.ok(r.rules.some((x) => x.id === 'rate429'));
  assert.ok(r.rules.some((x) => x.id === 'rate429_share'));
});

test('боты без User-Agent: curl/undici тоже считаются пустыми', () => {
  const events = [
    ...Array.from({ length: 20 }, () => ev('198.51.100.13', 200, '/info', 'curl/8.4.0')),
    ...Array.from({ length: 20 }, () => ev('198.51.100.14', 200, '/info', '')),
  ];
  const r = analyze(events, {}, opts);
  assert.ok(r.rules.some((x) => x.id === 'empty_ua'));
});

test('фабрика паспортов и /join ловятся по кодам ответа', () => {
  const events = [
    ...Array.from({ length: 16 }, () => ev('198.51.100.15', 201, '/api/v1/identity/register', 'Mozilla/5.0', 1, 'POST')),
    ...Array.from({ length: 6 }, () => ev('198.51.100.16', 200, '/join', 'Mozilla/5.0', 1, 'POST')),
  ];
  const r = analyze(events, {}, opts);
  assert.ok(r.rules.some((x) => x.id === 'passport_burst'));
  assert.ok(r.rules.some((x) => x.id === 'join_burst'));
});

test('рост гостевого склада и объём — отдельные правила', () => {
  const r = analyze([ev('203.0.113.7', 200, '/info')], { guests: { total: 2500, growth: 60 } }, opts);
  assert.ok(r.rules.some((x) => x.id === 'guest_churn'));
  assert.ok(r.rules.some((x) => x.id === 'guest_volume'));
});

test('цепь: невалидная или застывшая вершина — critical', () => {
  const r = analyze([], { chain: { chainValid: 0, tipAgeSec: 900, blocks: 1, loopLagMs: 5 } }, opts);
  assert.ok(r.rules.some((x) => x.id === 'chain_invalid' && x.severity === 'critical'));
  assert.ok(r.rules.some((x) => x.id === 'chain_stall'));
});

test('реестр: XSS в version критичен, сибил одного хоста — high', () => {
  const xss = analyze([], { registry: { count: 2, nodes: [{ version: '<svg onload=alert(1)>' }], xss: ['<svg onload=alert(1)>'] } }, opts);
  assert.ok(xss.rules.some((x) => x.id === 'registry_xss' && x.severity === 'critical'));
  const sybil = analyze([], { registry: { count: 80, nodes: Array.from({ length: 80 }, () => ({ endpoint: { host: 'evil.example' }, height: 1 })) }, chain: { blocks: 79000 } }, opts);
  assert.ok(sybil.rules.some((x) => x.id === 'registry_same_host'));
  assert.ok(sybil.rules.some((x) => x.id === 'registry_sybil'));
});

test('свой IP из белого списка не поднимает тревогу, но виден в отчёте', () => {
  const events = Array.from({ length: 400 }, () => ev('198.51.100.50', 200, '/api/v1/blocks'));
  const r = analyze(events, {}, { ...opts, allowList: ['198.51.100.50'] });
  assert.equal(r.state, 'ok');
  assert.equal(r.rules.length, 0);
  assert.equal(r.allowlist.noise[0].ip, '198.51.100.50');
  assert.equal(r.allowlist.noise[0].reqs, 400);
  assert.equal(r.totals.allowlisted, 400);
  // Чужой IP в том же окне по-прежнему ловится: белый список не глушит атаку.
  const mixed = analyze([...events, ...Array.from({ length: 400 }, () => ev('198.51.100.51', 200, '/life'))], {}, { ...opts, allowList: ['198.51.100.50'] });
  assert.equal(mixed.state, 'alert');
  assert.ok(mixed.rules.some((x) => x.id === 'flood_ip' && /198\.51\.100\.51/.test(x.note)));
});

test('баны: только публичные адреса, по флуду или перебору', () => {
  assert.equal(selectBans({ top: [{ ip: '10.0.0.5', reqs: 999, paths404: 99 }] }).length, 0);
  assert.equal(selectBans({ top: [{ ip: '127.0.0.1', reqs: 999, paths404: 99 }] }).length, 0);
  // Порог тревоги (120) ниже порога бана (240): тревога без бана — норма.
  assert.equal(selectBans({ top: [{ ip: '198.51.100.9', reqs: 140, paths404: 0 }] }).length, 0);
  const ban = selectBans({ top: [{ ip: '198.51.100.9', reqs: 700, paths404: 0 }] });
  assert.equal(ban.length, 1);
  assert.equal(ban[0].reason, 'flood_ip');
  // Белый список сильнее любого порога.
  assert.equal(selectBans({ top: [{ ip: '198.51.100.9', reqs: 9000, paths404: 99 }] }, undefined, ['198.51.100.9']).length, 0);
  assert.equal(selectBans({ top: [{ ip: '198.51.100.10', reqs: 10, paths404: 40 }] })[0].reason, 'scanner_404');
  assert.equal(isPublicIp('198.51.100.9'), true);
  assert.equal(isPublicIp('192.168.1.1'), false);
  assert.equal(isPublicIp('fd00::1'), false);
});

test('сниппет Caddy: пустой список — комментарий, иначе matcher и 403', () => {
  assert.match(buildSnippet([]), /активных банов нет/);
  const s = buildSnippet([{ ip: '198.51.100.9', until: now + 60000 }, { ip: '10.1.1.1', until: now + 60000 }]);
  assert.match(s, /remote_ip 198\.51\.100\.9/);
  assert.ok(!s.includes('10.1.1.1'), 'приватный адрес не должен попасть в сниппет');
  assert.match(s, /handle @agentcoin_watchdog_banned \{/);
  assert.match(s, /respond 403/);
  assert.match(s, /close/);
});
