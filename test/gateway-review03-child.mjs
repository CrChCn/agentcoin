// test/gateway-review03-child.mjs — дочерние процессы для изолированных испытаний
// REVIEW-03 (независимые процессы на общем каталоге платежей). Реальные средства не
// используются: только локальные заглушки и временный DATA_DIR.
import fs from 'node:fs';
import http from 'node:http';
import { createGateway } from '../gateway.mjs';
import { createPaymentJournal } from '../gateway-payments.mjs';

const [mode, rawArgs] = process.argv.slice(2);
const args = rawArgs ? JSON.parse(rawArgs) : {};
const log = (m) => { try { process.stderr.write(String(m) + '\n'); } catch {} };
const env = {
  AGT_X402_ENABLED: '1', AGT_X402_PAYTO: args.payTo, AGT_X402_NETWORK: 'eip155:8453',
  AGT_X402_FACILITATOR_URL: args.facUrl, AGT_SALE_ADDRESS: args.sale || ('AGT' + 'c'.repeat(40)),
  ...(args.env || {}),
};
const waitFile = async (file) => { while (!fs.existsSync(file)) await new Promise(r => setTimeout(r, 10)); };

if (mode === 'gateway') {
  const gw = createGateway({
    dataDir: args.root, publicUrl: 'https://agentcoin.work', localBase: args.localBase || 'http://127.0.0.1:1',
    env, log, paymentDir: args.paymentDir || null, recoveryIntervalMs: args.recoveryIntervalMs || 100,
    ...(args.startRecoveryWorker === false ? { startRecoveryWorker: false } : {}),
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (await gw.handle(req, res, url, url.pathname, { ip: '127.0.0.1' })) return;
    if (!res.headersSent) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); }
  });
  server.listen(args.port, '127.0.0.1', () => { process.stdout.write('READY\n'); });
  // Ответ на запрос статуса координатора из теста R03-4: строка «STATUS {json}».
  process.stdin.setEncoding('utf8');
  let stdinBuf = '';
  process.stdin.on('data', (chunk) => {
    stdinBuf += chunk;
    let idx;
    while ((idx = stdinBuf.indexOf('\n')) >= 0) {
      const line = stdinBuf.slice(0, idx).trim();
      stdinBuf = stdinBuf.slice(idx + 1);
      if (line === 'status') process.stdout.write('STATUS ' + JSON.stringify(gw.coordinatorStatus()) + '\n');
    }
  });
  const stop = () => {
    try { gw.stopRecoveryWorker(); } catch {}
    try { server.closeAllConnections(); } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdin.resume();
  process.stdin.on('end', stop);
  process.stdin.on('close', stop);
  if (args.exitAfterMs) setTimeout(() => { try { gw.stopRecoveryWorker(); } catch {} process.exit(0); }, args.exitAfterMs);
} else if (mode === 'rotate') {
  await waitFile(args.goFile);
  const gw = createGateway({
    dataDir: args.root, publicUrl: 'https://agentcoin.work', localBase: 'http://127.0.0.1:1',
    env, log, paymentDir: args.paymentDir || null, startRecoveryWorker: false,
  });
  const before = gw.receiptActiveKeyId();
  const ids = [];
  for (let i = 0; i < (args.count || 1); i++) ids.push(gw.rotateReceiptKey().keyId);
  process.stdout.write(JSON.stringify({ before, ids, active: gw.receiptActiveKeyId(), keys: gw.receiptKeys().length }) + '\n');
  try { gw.stopRecoveryWorker(); } catch {}
  process.exit(0);
} else if (mode === 'journal') {
  const j = createPaymentJournal({ dir: args.dir, maxBytes: args.maxBytes, lockTtlMs: 5000 });
  await waitFile(args.goFile);
  for (let i = 0; i < args.count; i++) {
    j.save({ key: `${args.prefix}-${i}`, state: 'DELIVERED', tool: 'agt_trust_card', amountAtomic: '10000', paymentId: `${args.prefix}-pay-${i}` });
  }
  process.stdout.write('DONE\n');
  process.exit(0);
} else {
  process.exit(2);
}
