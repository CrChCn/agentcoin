#!/usr/bin/env node
// Тестовый проверяющий платёж x402 для локальной песочницы.
// Проверяет подпись EIP-712 / EIP-3009 и условия счёта, но НЕ обращается
// к блокчейну и НЕ списывает USDC. Возвращает фиктивный хеш транзакции.
import http from 'node:http';
import crypto from 'node:crypto';
import { validatePaymentRequest } from './verify.mjs';

const HOST = '127.0.0.1';
const PORT = Number(process.env.X402_MOCK_PORT || 4010);
const MAX_BODY = 128 * 1024;
const stats = { verify: 0, settle: 0, rejected: 0 };

function sendJson(res, code, obj) {
  const text = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('body_too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, mode: 'x402-sandbox', blockchain: false, funds: false });
    }
    if (req.method === 'GET' && url.pathname === '/stats') {
      return sendJson(res, 200, { ok: true, mode: 'x402-sandbox', ...stats });
    }
    if (req.method !== 'POST' || (url.pathname !== '/verify' && url.pathname !== '/settle')) {
      return sendJson(res, 404, { error: 'not_found' });
    }
    let body;
    try { body = await readJson(req); }
    catch (e) {
      stats.rejected++;
      return sendJson(res, 400, { error: String(e.message || 'invalid_body') });
    }
    const checked = validatePaymentRequest(body);
    const reqNetwork = (body && body.paymentRequirements && body.paymentRequirements.network) || 'eip155:8453';
    if (!checked.ok) {
      stats.rejected++;
      if (url.pathname === '/verify') return sendJson(res, 400, { isValid: false, invalidReason: checked.invalidReason });
      return sendJson(res, 400, { success: false, errorReason: checked.invalidReason, transaction: '', network: reqNetwork });
    }
    if (url.pathname === '/verify') {
      stats.verify++;
      console.log(`[x402-sandbox] verify ok payer=${checked.payer}`);
      return sendJson(res, 200, { isValid: true, payer: checked.payer });
    }
    stats.settle++;
    const auth = checked.authorization;
    const transaction = '0x' + crypto.createHash('sha256')
      .update(`${auth.from}|${auth.to}|${auth.value}|${auth.nonce}`)
      .digest('hex');
    console.log(`[x402-sandbox] settle ok payer=${checked.payer} tx=${transaction}`);
    return sendJson(res, 200, { success: true, transaction, network: checked.requirement.network, payer: checked.payer });
  } catch (e) {
    return sendJson(res, 500, { error: 'sandbox_internal_error', detail: String(e && e.message || e).slice(0, 120) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[x402-sandbox] mock facilitator on http://${HOST}:${PORT} (no blockchain, no funds)`);
});
