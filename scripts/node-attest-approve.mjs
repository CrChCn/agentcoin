#!/usr/bin/env node
/* node-attest-approve.mjs — локальное разрешение владельца ноды на привязку.
 *
 *   node scripts/node-attest-approve.mjs list
 *   node scripts/node-attest-approve.mjs approve <код>
 *   node scripts/node-attest-approve.mjs deny <код>
 *
 * Файл согласия лежит в каталоге данных ноды:
 *   --file=PATH | --data=DIR | env AGT_DATA_DIR | ~/.agentcoin/data
 * Команда работает только с локальным файлом: по сети разрешение выдать нельзя.
 * Разрешение одноразовое, живёт 5 минут и действует только на пару адрес+endpoint.
 */
'use strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNodeOwnerConsent } from '../node-attest.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const dataDir = opt('data', process.env.AGT_DATA_DIR || path.join(os.homedir(), '.agentcoin', 'data'));
const file = opt('file', path.join(dataDir, 'node-attest-consent.json'));
const cmd = (args.find((a) => !a.startsWith('--')) || 'list').toLowerCase();
const arg = args.find((a, i) => i > args.indexOf(cmd) && !a.startsWith('--')) || '';
const consent = createNodeOwnerConsent({ file });

if (!fs.existsSync(file) && cmd !== 'list') {
  console.error('✗ файл согласия не найден: ' + file);
  process.exit(1);
}
if (cmd === 'list') {
  const out = consent.list();
  console.log('файл: ' + file);
  if (!out.pending.length) console.log('заявок на привязку нет');
  for (const p of out.pending) {
    console.log(`заявка ${p.code}: адрес ${p.address} → endpoint ${p.endpoint} (до ${new Date(p.expiresAt).toISOString()})`);
  }
  for (const a of out.approvals) {
    console.log(`разрешение ${a.code}: адрес ${a.address} → endpoint ${a.endpoint} (до ${new Date(a.expiresAt).toISOString()})`);
  }
} else if (cmd === 'approve' && arg) {
  const r = consent.approve(arg);
  if (!r.ok) { console.error('✗ ' + r.error); process.exit(1); }
  console.log(`разрешено один раз: ${r.address} → ${r.endpoint}, до ${new Date(r.expiresAt).toISOString()}`);
} else if (cmd === 'deny' && arg) {
  const r = consent.deny(arg);
  if (!r.ok) { console.error('✗ ' + r.error); process.exit(1); }
  console.log('заявка отклонена: ' + arg);
} else {
  console.log('usage: node scripts/node-attest-approve.mjs list|approve <код>|deny <код> [--data=DIR] [--file=PATH]');
  process.exit(1);
}
