// Локальный замер производительности Gateway без реальных средств и сети.
// Запуск: node tools/gateway-benchmark.mjs [N]
// Измеряет задержки, CPU, RSS и размер файлов на изолированной заглушке.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createGateway } from '../gateway.mjs';

const N = Math.max(10, Math.trunc(Number(process.argv[2]) || 200));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const listen = (s) => new Promise((res, rej) => { s.once('error', rej); s.listen(0, '127.0.0.1', () => res(s.address().port)); });
const close = (s) => new Promise(r => { try { s.closeAllConnections?.(); s.close(() => r()); } catch { r(); } });
const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] || 0;
const stat = (arr) => {
  const s = arr.slice().sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return { avgMs: +(sum / Math.max(1, s.length)).toFixed(2), p50Ms: +pct(s, 0.5).toFixed(2), p95Ms: +pct(s, 0.95).toFixed(2), p99Ms: +pct(s, 0.99).toFixed(2), maxMs: +s[s.length - 1].toFixed(2) };
};
const dirSize = (d) => {
  let total = 0;
  try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size; } } catch {}
  return total;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-bench-'));
const A = 'AGT' + 'a'.repeat(40);
const PAYER = '0x' + '22'.repeat(20);
const PAYTO = '0x' + '12'.repeat(20);
let mock, fac, app;
try {
  mock = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (u.pathname === '/trust/card') return res.end(JSON.stringify({ address: u.searchParams.get('address'), grade: 'B', score: 0.4 }));
    if (u.pathname === '/cabinet/x') return res.end(JSON.stringify({ balance: 0 }));
    res.end(JSON.stringify({ ok: true }));
  });
  const mockPort = await listen(mock);
  fac = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    const auth = body && body.paymentPayload && body.paymentPayload.payload && body.paymentPayload.payload.authorization;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/verify') return res.end(JSON.stringify({ isValid: true, payer: auth && auth.from }));
    if (req.url === '/settle') return res.end(JSON.stringify({ success: true, payer: auth && auth.from, network: 'eip155:8453', transaction: '0x' + crypto.randomBytes(32).toString('hex') }));
    res.end('{}');
  });
  const facPort = await listen(fac);
  const env = { AGT_X402_ENABLED: '1', AGT_X402_PAYTO: PAYTO, AGT_X402_NETWORK: 'eip155:8453', AGT_X402_FACILITATOR_URL: `http://127.0.0.1:${facPort}` };
  const gw = createGateway({ dataDir: tmp, publicUrl: 'https://agentcoin.work', localBase: `http://127.0.0.1:${mockPort}`, env, log: () => {} });
  app = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (await gw.handle(req, res, url, url.pathname, { ip: '203.0.113.9' })) return;
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(app);
  const request = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: { connection: 'close', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), ms: Number(process.hrtime.bigint() - started) / 1e6 }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
  const cpuStart = process.cpuUsage();
  const rssStart = process.memoryUsage().rss;
  await sleep(20);
  const trustPath = `/x402/trust-card?address=${A}&role=provider`;

  // Warm-up
  for (let i = 0; i < 50; i++) await request('GET', '/gateway/catalog');

  // 1. Бесплатные запросы.
  const freeMs = [];
  const t0 = Date.now();
  for (let i = 0; i < N * 2; i++) { const r = await request('GET', '/gateway/catalog'); freeMs.push(r.ms); if (r.status !== 200) throw new Error('free status ' + r.status); }
  const freeWallMs = Date.now() - t0;

  // 2. Запросы цены (402, без оплаты).
  const quoteMs = [];
  for (let i = 0; i < N; i++) { const r = await request('GET', trustPath); quoteMs.push(r.ms); if (r.status !== 402) throw new Error('quote status ' + r.status); }

  // 3. Оплаченные вызовы (уникальные nonce): verify + settle + журнал + квитанция.
  const paidMs = [];
  for (let i = 0; i < N; i++) {
    const unpaid = await request('GET', trustPath);
    const requirement = JSON.parse(Buffer.from(unpaid.headers['payment-required'], 'base64').toString('utf8')).accepts[0];
    const t = Math.floor(Date.now() / 1000);
    const payload = { x402Version: 2, accepted: requirement, payload: { signature: '0x' + '11'.repeat(65), authorization: { from: PAYER, to: requirement.payTo, value: requirement.amount, validAfter: String(t - 5), validBefore: String(t + 120), nonce: '0x' + crypto.randomBytes(32).toString('hex') } } };
    const header = Buffer.from(JSON.stringify(payload)).toString('base64');
    const r = await request('GET', trustPath, undefined, { 'PAYMENT-SIGNATURE': header });
    if (r.status !== 200) throw new Error(`paid status ${r.status}: ${r.text.slice(0, 160)}`);
    paidMs.push(r.ms);
  }

  // 4. Повторная доставка (последний оплаченный запрос).
  const lastUnpaid = await request('GET', trustPath);
  const lastReq = JSON.parse(Buffer.from(lastUnpaid.headers['payment-required'], 'base64').toString('utf8')).accepts[0];
  const t = Math.floor(Date.now() / 1000);
  const lastPayload = { x402Version: 2, accepted: lastReq, payload: { signature: '0x' + '11'.repeat(65), authorization: { from: PAYER, to: lastReq.payTo, value: lastReq.amount, validAfter: String(t - 5), validBefore: String(t + 120), nonce: '0x' + crypto.randomBytes(32).toString('hex') } } };
  const lastHeader = Buffer.from(JSON.stringify(lastPayload)).toString('base64');
  const first = await request('GET', trustPath, undefined, { 'PAYMENT-SIGNATURE': lastHeader });
  if (first.status !== 200) throw new Error('first replay setup failed ' + first.status + first.text.slice(0, 120));
  const replayMs = [];
  for (let i = 0; i < N; i++) { const r = await request('GET', trustPath, undefined, { 'PAYMENT-SIGNATURE': lastHeader }); replayMs.push(r.ms); if (r.status !== 200) throw new Error('replay status ' + r.status); }

  // 5. Аналитика.
  const analyticsMs = [];
  for (let i = 0; i < N; i++) { const r = await request('GET', '/gateway/analytics.json'); analyticsMs.push(r.ms); if (r.status !== 200) throw new Error('analytics status ' + r.status); }

  gw.metrics.flush();
  await sleep(10);
  const cpu = process.cpuUsage(cpuStart);
  const rssEnd = process.memoryUsage().rss;
  const dataBytes = dirSize(tmp);
  const journalPath = path.join(tmp, 'gateway', 'payment-journal.jsonl');
  const journalBytes = fs.existsSync(journalPath) ? fs.statSync(journalPath).size : 0;
  const metricsBytes = fs.existsSync(path.join(tmp, 'gateway', 'metrics.json')) ? fs.statSync(path.join(tmp, 'gateway', 'metrics.json')).size : 0;
  const paidCount = N + 1;
  console.log(JSON.stringify({
    ok: true,
    node: process.version,
    sample: { freeRequests: N * 2, quotes: N, paidCalls: paidCount, replays: N, analytics: N },
    cpuSec: +(cpu.user / 1e6 + cpu.system / 1e6).toFixed(3),
    rssMb: { before: +(rssStart / 1048576).toFixed(1), after: +(rssEnd / 1048576).toFixed(1), delta: +((rssEnd - rssStart) / 1048576).toFixed(1) },
    diskMb: { dataDir: +(dataBytes / 1048576).toFixed(3), paymentJournal: +(journalBytes / 1048576).toFixed(3), metrics: +(metricsBytes / 1048576).toFixed(3), bytesPerPaidOperation: Math.round(journalBytes / paidCount) },
    latency: {
      freeCatalog: stat(freeMs), quote402: stat(quoteMs), paidTrustCard: stat(paidMs), replay: stat(replayMs), analytics: stat(analyticsMs),
    },
    throughput: { freePerSec: Math.round((N * 2) / (freeWallMs / 1000)) },
    note: 'Local loopback stubs only; no real USDC, no external network. Journal writes are durable sync appends on paid state transitions only; metrics flush is debounced (5 s).',
  }, null, 2));
} finally {
  try { if (app) await close(app); } catch {}
  try { if (mock) await close(mock); } catch {}
  try { if (fac) await close(fac); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

