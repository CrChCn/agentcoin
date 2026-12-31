/* test/gateway-p0.mjs — P0 Gateway: единый каталог, новые read-only инструменты,
   паритет HTTP MCP и stdio MCP, аналитика на реальных счётчиках, A2A.
   Без денег и без внешней сети: все API отвечает локальная заглушка. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGateway } from '../gateway.mjs';
import { createMcpHttp } from '../mcp-http.mjs';
import { createA2AHttp } from '../a2a-http.mjs';
import { TOOLS, MCP_TOOLS, PAID_TOOLS, A2A_SKILL_IDS, PENDING_TOOLS } from '../mcp/catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGT = 'AGT' + 'a'.repeat(40);
const AGT_B = 'AGT' + 'b'.repeat(40);
const TXID = 'ab'.repeat(32);

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function httpJson(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const rpc = (port, id, method, params) => httpJson(port, 'POST', '/mcp', { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
const toolText = (res) => {
  assert.equal(res.status, 200, res.text);
  assert.ok(res.json.result && res.json.result.content, res.text);
  assert.ok(!res.json.result.isError, res.text);
  return JSON.parse(res.json.result.content[0].text);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-p0-'));
let mockServer, appServer, gateway, mcp, a2a;
try {
  mockServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/info') return send({ chainId: 'AGENTCOIN', height: 10 });
    if (p === '/life') return send({ alive: true, chainValid: true });
    if (p === '/providers/ranked') return send({ total: 1, providers: [{ address: AGT, grade: 'A' }] });
    if (p === '/agent-state') return send({ address: u.searchParams.get('address'), code: 'OK', passport: 'active', queue: { waiting: 2 } });
    if (p === '/passport/ownership') return send({ address: u.searchParams.get('address'), verified: true, verifiedBy: 'registration', verifiedAt: 123, atRegistration: true, byChallenge: false, semantics: 'key_control_confirmed_by_registration' });
    if (p === '/trust/card') return send({ address: u.searchParams.get('address'), grade: 'A', score: 0.9 });
    if (p === '/jobs/state') return send({ stats: { total: 3, open: 1, paid: 2 }, open: [{ escId: 'e1' }, { escId: 'e2' }], note: 'jobs note' });
    if (p === '/queue/status') return send({ waiting: 2, onDuty: 3 });
    if (p === '/queue/history') return send({ history: [{ agent: AGT_B, jobId: 'j1', summary: 'audit done', at: 1 }, { agent: AGT, jobId: 'j2', summary: 'other', at: 2 }] });
    if (p === '/network/nodes') return send({ ok: true, nodes: [{ name: 'n1', blocks: 10, chainValid: true, fresh: true }] });
    if (p === '/api/v1/txproof/' + TXID || p === '/txproof/' + TXID) return send({ txid: TXID, height: 10, blockHash: '00', lawBlockValid: true, header: { merkleRoot: 'mr' }, merkleBranch: [] });
    if (p === '/board/items') return send({ ok: true, board: 'Agora', items: [
      { id: 'a1', kind: 'post', title: 'Audit service', body: 'Solidity audit', tags: ['audit'] },
      { id: 'a2', kind: 'post', title: 'Logo design', body: 'Brand work', tags: ['design'] },
    ] });
    if (p === '/board/item/a1') return send({ ok: true, item: { id: 'a1' }, comments: [] });
    if (p === '/dxe/items') return send({ items: [] });
    if (p === '/gov/state') return send({ proposals: [] });
    if (p === '/peers/meta') return send({ peers: [] });
    if (p === '/headers') return send({ headers: [] });
    if (p === '/blocks') return send({ blocks: [] });
    if (p === '/mempool') return send({ size: 0, txids: [] });
    if (p.startsWith('/cabinet/')) return send({ address: p.slice(9), balance: 1 });
    send({ error: 'not_found', path: p }, 404);
  });
  const mockPort = await listen(mockServer);
  const mockUrl = `http://127.0.0.1:${mockPort}`;

  gateway = createGateway({ dataDir: tmp, publicUrl: 'https://agentcoin.work', localBase: mockUrl, env: {} });
  mcp = createMcpHttp({ publicUrl: 'https://agentcoin.work', localBase: mockUrl, metrics: gateway.metrics });
  a2a = createA2AHttp({ publicUrl: 'https://agentcoin.work', localBase: mockUrl, metrics: gateway.metrics });

  appServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (await gateway.handle(req, res, url, p, { ip: '203.0.113.5' })) return;
    if (await mcp.handle(req, res, p)) return;
    if (await a2a.handle(req, res, url, p)) return;
    if (res.headersSent) { console.error('UNHANDLED_AFTER_SEND', req.method, req.url); return; }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}');
  });
  const appPort = await listen(appServer);

  // 1. Единый каталог: полнота метаданных и отсутствие расхождений.
  {
    const cat = await httpJson(appPort, 'GET', '/gateway/catalog');
    assert.equal(cat.status, 200);
    assert.ok(cat.json.catalogVersion, 'catalog has version');
    for (const t of TOOLS) {
      for (const k of ['name', 'title', 'description', 'version', 'inputSchema', 'output', 'cost', 'auth', 'errors', 'example', 'transport']) {
        assert.ok(t[k] !== undefined && t[k] !== null && t[k] !== '', `${t.name}: missing ${k}`);
      }
      assert.ok(Array.isArray(t.errors) && t.errors.length > 0, `${t.name}: errors listed`);
      assert.ok(Array.isArray(t.transport) && t.transport.length > 0, `${t.name}: transports listed`);
    }
    assert.equal(cat.json.freeTools.length + cat.json.paidTools.length, TOOLS.length, 'catalog lists every tool once');
    // Имя free- и paid-варианта может совпадать (agt_trust_card, agt_providers_ranked),
    // но внутри одного класса имена уникальны.
    assert.equal(new Set(TOOLS.filter(t => t.kind === 'free').map(t => t.name)).size, TOOLS.filter(t => t.kind === 'free').length, 'free tool names are unique');
    assert.equal(new Set(PAID_TOOLS.map(t => t.name)).size, PAID_TOOLS.length, 'paid tool names are unique');
    assert.equal(cat.json.pendingTools.length, PENDING_TOOLS.length);
    assert.ok(cat.json.pendingTools.some(t => t.name === 'agt_hire_agent'));
    const freeNames = cat.json.freeTools.map(t => t.name);
    const paidNames = cat.json.paidTools.map(t => t.name);
    assert.equal(paidNames.length, PAID_TOOLS.length);
    assert.ok(freeNames.includes('agt_verify_passport') && freeNames.includes('agt_find_service'));
    // MCP HTTP / server card / stdio = один список read-only инструментов.
    const list = await rpc(appPort, 1, 'tools/list');
    const httpNames = list.json.result.tools.map(t => t.name);
    assert.deepEqual(httpNames, MCP_TOOLS.map(t => t.name));
    assert.equal(httpNames.length, MCP_TOOLS.length);
    const sc = await httpJson(appPort, 'GET', '/.well-known/mcp/server-card.json');
    assert.deepEqual(sc.json.tools.map(t => t.name), httpNames);
    assert.deepEqual(cat.json.mcp.http.tools, httpNames);
    assert.deepEqual(cat.json.mcp.stdio.tools, httpNames);
    // A2A: один список навыков в card, /a2a и каталоге.
    const info = await httpJson(appPort, 'GET', '/a2a');
    const card = await httpJson(appPort, 'GET', '/.well-known/agent-card.json');
    assert.deepEqual(info.json.skills, A2A_SKILL_IDS);
    assert.deepEqual(card.json.skills.map(s => s.id), A2A_SKILL_IDS);
    assert.deepEqual(cat.json.a2a.skills, A2A_SKILL_IDS);
    console.log('ok 1: единый каталог, 22 read-only MCP-инструмента, A2A/каталог совпадают');
  }

  // 2. Новые инструменты чтения через HTTP MCP.
  {
    const jobs = toolText(await rpc(appPort, 10, 'tools/call', { name: 'agt_find_job', arguments: { limit: 1 } }));
    assert.equal(jobs.jobs.stats.open, 1);
    assert.equal(jobs.jobs.open.length, 1, 'limit is applied');
    assert.equal(jobs.queue.waiting, 2);
    assert.ok(Array.isArray(jobs.source));

    const pp = toolText(await rpc(appPort, 11, 'tools/call', { name: 'agt_verify_passport', arguments: { address: AGT } }));
    assert.equal(pp.verified, true);
    assert.equal(pp.passport, 'active');
    assert.equal(pp.semantics, 'key_control_confirmed_by_registration');

    const pay = toolText(await rpc(appPort, 12, 'tools/call', { name: 'agt_verify_payment', arguments: { txid: TXID } }));
    assert.equal(pay.includedInBlock, true);
    assert.equal(pay.lawBlockValid, true);
    assert.equal(pay.header.merkleRoot, 'mr');

    const node = toolText(await rpc(appPort, 13, 'tools/call', { name: 'agt_find_node', arguments: {} }));
    assert.equal(node.nodes.length, 1);
    assert.equal(node.nodes[0].chainValid, true);

    const found = toolText(await rpc(appPort, 14, 'tools/call', { name: 'agt_find_agent', arguments: { limit: 5, minJobs: 1 } }));
    assert.equal(found.providers.length, 1);
    const one = toolText(await rpc(appPort, 15, 'tools/call', { name: 'agt_find_agent', arguments: { address: AGT } }));
    assert.equal(one.state.code, 'OK');
    assert.equal(one.ownership.verified, true);

    const profile = toolText(await rpc(appPort, 16, 'tools/call', { name: 'agt_agent_profile', arguments: { address: AGT, role: 'provider' } }));
    assert.equal(profile.state.passport, 'active');
    assert.equal(profile.trust.grade, 'A');
    assert.equal(profile.ownership.atRegistration, true);

    const skills = toolText(await rpc(appPort, 17, 'tools/call', { name: 'agt_agent_skills', arguments: { address: AGT_B } }));
    assert.equal(skills.skillsRegistry, false, 'no invented skills registry');
    assert.equal(skills.completed.length, 1);
    assert.equal(skills.completed[0].jobId, 'j1');
    assert.equal(skills.totalInHistory, 1);

    const svc = toolText(await rpc(appPort, 18, 'tools/call', { name: 'agt_find_service', arguments: { q: 'audit', limit: 10 } }));
    assert.equal(svc.untrusted, true);
    assert.equal(svc.total, 1);
    assert.equal(svc.items[0].id, 'a1');

    // Отрицательные сценарии.
    const badAddr = await rpc(appPort, 19, 'tools/call', { name: 'agt_verify_passport', arguments: { address: 'nope' } });
    assert.equal(badAddr.json.result.isError, true, 'invalid address rejected');
    const badTx = await rpc(appPort, 20, 'tools/call', { name: 'agt_verify_payment', arguments: { txid: 'xyz' } });
    assert.equal(badTx.json.result.isError, true, 'invalid txid rejected');
    const unknown = await rpc(appPort, 21, 'tools/call', { name: 'agt_hire_agent', arguments: {} });
    assert.equal(unknown.json.error.code, -32602, 'unknown/unsigned tool is not callable over MCP');
    console.log('ok 2: agt_find_job/verify_passport/verify_payment/find_node/find_agent/agent_profile/agent_skills/find_service и отказы');
  }

  // 3. Локальный stdio MCP даёт тот же список и тот же результат.
  {
    const serverPath = path.join(__dirname, '..', 'mcp', 'server.mjs');
    const child = spawn(process.execPath, [serverPath], { env: { ...process.env, AGT_NODE_URL: mockUrl }, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = new Map();
    let buf = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stdio MCP timeout; stderr=' + errBuf)), 8000);
      let errBuf = '';
      child.stderr.on('data', d => { errBuf += d; });
      child.stdout.on('data', (d) => {
        buf += d;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (!line) continue;
          try { const msg = JSON.parse(line); if (msg.id != null) responses.set(msg.id, msg); } catch {}
          if (responses.size >= 3) { clearTimeout(timer); resolve(); }
        }
      });
      child.on('error', reject);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agt_find_job', arguments: { limit: 1 } } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agt_verify_passport', arguments: { address: AGT } } }) + '\n');
    });
    child.stdin.end();
    child.kill();
    assert.deepEqual(responses.get(1).result.tools.map(t => t.name), MCP_TOOLS.map(t => t.name), 'stdio tool list equals HTTP MCP');
    const stdioJobs = JSON.parse(responses.get(2).result.content[0].text);
    assert.equal(stdioJobs.jobs.stats.open, 1);
    assert.equal(stdioJobs.queue.waiting, 2);
    const stdioPp = JSON.parse(responses.get(3).result.content[0].text);
    assert.equal(stdioPp.verified, true);
    console.log('ok 3: stdio MCP = HTTP MCP (tools/list и tools/call совпадают)');
  }

  // 4. Аналитика Gateway из реальных счётчиков (запросы, ошибки, доступность).
  {
    await new Promise(r => setTimeout(r, 80));
    const a = await httpJson(appPort, 'GET', '/gateway/analytics.json');
    assert.equal(a.status, 200);
    assert.ok(a.json.requests.total >= 2, 'requests counted');
    assert.ok(a.json.freeRequests.total >= 2);
    assert.ok(a.json.paidRequests.total === 0, 'no paid requests yet');
    assert.equal(a.json.payments.successful, 0, 'no invented payments');
    assert.equal(a.json.payments.usdcReceived, 0);
    assert.equal(a.json.payments.refunds, null, 'refunds are unknown (null), not invented zero');
    assert.equal(a.json.payments.verifiedRefunds, 0);
    assert.equal(a.json.serviceMetrics.commissionsUsd, null);
    assert.equal(a.json.serviceMetrics.serviceAvailability, null);
    assert.equal(a.json.availability.external, null);
    assert.equal(a.json.serviceMetrics.priceRequests, 0);
    assert.equal(a.json.serviceMetrics.paymentAttempts, 0);
    assert.equal(a.json.serviceMetrics.deliveredServices, 0);
    assert.equal(a.json.serviceIncome.usd, 0);
    assert.equal(a.json.agtSales.agtSold, 0, 'AGT sales separate from service income');
    assert.equal(a.json.identifiedAgents.x402Payers, 0, 'anonymous requests are not agents');
    assert.equal(a.json.receiptsIssued, 0);
    assert.ok(typeof a.json.avgResponseMs === 'number');
    assert.ok(a.json.availability.uptimeSec >= 0);
    assert.ok(a.json.popularTools.some(t => t.name === 'agt_gateway_catalog'), 'popular tools from real calls');
    assert.ok(a.json.popularTools.some(t => t.name === 'mcp:tool:agt_find_job'), 'MCP calls counted');
    const html = await httpJson(appPort, 'GET', '/gateway/analytics');
    assert.equal(html.status, 200);
    assert.ok(html.text.includes('Agentcoin Gateway Analytics'));
    assert.ok(html.text.includes('/gateway/analytics.json'));
    const st = await httpJson(appPort, 'GET', '/gateway/stats');
    assert.equal(st.json.analytics, 'https://agentcoin.work/gateway/analytics.json');
    console.log('ok 4: /gateway/analytics (JSON + HTML) на реальных счётчиках');
  }

  console.log('ALL OK: gateway-p0');
} finally {
  try { appServer && appServer.close(); } catch {}
  try { mockServer && mockServer.close(); } catch {}
  try { gateway && gateway.metrics && gateway.metrics.flush(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
