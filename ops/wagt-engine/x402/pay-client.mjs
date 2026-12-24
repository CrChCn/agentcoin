#!/usr/bin/env node
// pay-client.mjs — тестовый покупатель для платного эндпоинта wAGT x402 (USDC на Base).
// Запуск:  EVM_PRIVATE_KEY=0x... node pay-client.mjs
// Ключ кошелька не печатается и никуда не отправляется, кроме подписи платежа.
// Кошелёк должен иметь USDC на Base (ETH на газ не нужен: газ платит CDP Facilitator, схема EIP-3009).
'use strict';

import { wrapFetchWithPayment } from '@x402/fetch';
import { x402Client } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';

const TARGET = process.env.X402_URL || 'https://agentcoin.work/engine/x402/market';
let pk = String(process.env.EVM_PRIVATE_KEY || '').trim().replace(/^['"]|['"]$/g, '');
if (/^[0-9a-fA-F]{64}$/.test(pk)) pk = '0x' + pk;
if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) {
  console.error(`Bad EVM_PRIVATE_KEY: got ${pk.length} chars, need 64 hex chars (with or without 0x). Nothing was sent.`);
  process.exit(1);
}

function decodeHeader(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    try { return JSON.parse(value); } catch { return value.slice(0, 200); }
  }
}

const signer = privateKeyToAccount(pk);
const client = new x402Client().register('eip155:8453', new ExactEvmScheme(signer));
console.log('payer:', signer.address);
console.log('url:  ', TARGET);

const fetchWithPayment = wrapFetchWithPayment(fetch, client);
const res = await fetchWithPayment(TARGET, { method: 'GET' });

console.log('status:', res.status);
const paymentResponse = decodeHeader(res.headers.get('PAYMENT-RESPONSE'));
if (paymentResponse) {
  console.log('PAYMENT-RESPONSE:', JSON.stringify(paymentResponse).slice(0, 600));
}
const extensionResponses = decodeHeader(res.headers.get('EXTENSION-RESPONSES'));
if (extensionResponses) {
  console.log('EXTENSION-RESPONSES:', JSON.stringify(extensionResponses).slice(0, 1200));
}

const text = await res.text();
if (res.ok) {
  const body = JSON.parse(text);
  console.log('data keys:', Object.keys(body.data || body).join(', '));
  console.log(JSON.stringify(body).slice(0, 500));
} else {
  console.log('body:', text.slice(0, 600));
  process.exitCode = 1;
}
