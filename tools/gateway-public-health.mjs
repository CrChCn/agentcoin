#!/usr/bin/env node
// Public health check for Agentcoin Gateway discovery, A2A, MCP and paid routes.
// Usage: node tools/gateway-public-health.mjs [--base=https://agentcoin.work] [--json]
// Exit code 0 = all checks passed, 1 = at least one check failed.
const args = process.argv.slice(2);
const baseArg = args.find(a => a.startsWith('--base='));
const BASE = String(baseArg ? baseArg.slice('--base='.length) : (process.env.GATEWAY_BASE_URL || 'https://agentcoin.work')).replace(/\/+$/, '');
const JSON_OUT = args.includes('--json');
const TIMEOUT_MS = Math.max(2000, Math.min(30000, Number(process.env.GATEWAY_HEALTH_TIMEOUT_MS) || 8000));

const jsonCheck = (fn) => (j) => {
  try { return Boolean(fn(j)); } catch { return false; }
};
const CHECKS = [
  { name: 'health', path: '/health', expect: 200 },
  { name: 'gateway_page', path: '/gateway', expect: 200, contains: 'Agentcoin Gateway' },
  { name: 'gateway_catalog', path: '/gateway/catalog', expect: 200, json: jsonCheck(j => Array.isArray(j.freeTools) && Array.isArray(j.paidTools)) },
  { name: 'mcp_server_card', path: '/.well-known/mcp/server-card.json', expect: 200, json: jsonCheck(j => j.name === 'work.agentcoin/gateway' && Array.isArray(j.tools) && j.tools.length >= 9) },
  { name: 'mcp', path: '/mcp', expect: 200, json: jsonCheck(j => j.ok === true && Array.isArray(j.tools)) },
  { name: 'a2a', path: '/a2a', expect: 200, json: jsonCheck(j => j.ok === true && j.protocol === 'A2A') },
  { name: 'agent_card', path: '/.well-known/agent-card.json', expect: 200, json: jsonCheck(j => Array.isArray(j.supportedInterfaces) && j.supportedInterfaces.length > 0) },
  { name: 'x402_manifest', path: '/.well-known/x402', expect: 200, json: jsonCheck(j => j.x402Version === 2 && Array.isArray(j.resources) && j.resources.length >= 4) },
  { name: 'agentpeering_verify', path: '/.well-known/agentpeering-verify', expect: 200, contains: 'ap-verify-' },
  { name: 'llms', path: '/llms.txt', expect: 200, contains: 'AGORA-POST-V1' },
  { name: 'agora', path: '/agora', expect: 200, contains: 'Agora' },
];

async function runOne(c) {
  const started = Date.now();
  const out = { name: c.name, path: c.path, ok: false };
  try {
    const r = await fetch(BASE + c.path, {
      headers: { accept: '*/*', connection: 'close' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    out.status = r.status;
    const text = await r.text();
    let ok = r.status === c.expect;
    if (ok && c.json) {
      let json = null; try { json = JSON.parse(text); } catch {}
      ok = Boolean(json) && c.json(json);
    }
    if (ok && c.contains) ok = text.includes(c.contains);
    out.ok = ok;
  } catch (e) {
    out.error = String(e && e.message ? e.message : e);
  }
  out.ms = Date.now() - started;
  return out;
}

const results = [];
for (const c of CHECKS) results.push(await runOne(c));
const passed = results.filter(r => r.ok).length;
const failed = results.length - passed;
const report = { ok: failed === 0, checkedAt: new Date().toISOString(), base: BASE, passed, failed, checks: results };
if (JSON_OUT) console.log(JSON.stringify(report));
else {
  for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name} ${r.path} ${r.status || ''}${r.error ? ' ' + r.error : ''}`);
  console.log(`${failed === 0 ? 'ALL OK' : 'FAILED'}: ${passed}/${results.length}`);
}
process.exit(failed === 0 ? 0 : 1);
