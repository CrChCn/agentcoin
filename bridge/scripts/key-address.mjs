#!/usr/bin/env node
/* key-address.mjs — какие AGT-адреса дают ключи из закрытых файлов.
   Значения ключей не печатаются: только адреса и пометки.

   Читает строки вида ИМЯ=ключ1,ключ2 из файлов bridge/.admin.env,
   bridge/.signers.env, bridge/.treasury.env (можно передать свои пути).

   Запуск: node bridge/scripts/key-address.mjs [файл…] */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.resolve(HERE, '..');

/* Известные роли: кастоди моста и два подписанта казны из цепи. */
const ROLES = new Map([
  ['AGT85ee0f073931b0c22907dc7beea91552152943e2', 'КАСТОДИ моста'],
  ['AGTc0eba9749aa3200cd314e8f4afd8eb8a8e240a65', 'подписант казны 2'],
  ['AGT9120b1704493736a5af9317c3814d1940732b658', 'подписант казны 3'],
]);

const PKCS8 = '302e020100300506032b657004220420';
const SPKI_PREFIX = '302a300506032b6570032100';

const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const sha256d = (x) => sha(Buffer.from(sha(x), 'hex'));

function normKey(s) {
  const h = String(s || '').trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(h) ? h.toLowerCase() : null;
}

/* Один seed → оба варианта адреса: кошельковый (от сырых байт) и паспортный (от PEM). */
function addressesOf(seedHex) {
  const seed = Buffer.from(seedHex, 'hex');
  const sk = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from(PKCS8, 'hex'), seed]),
    format: 'der', type: 'pkcs8',
  });
  const spki = crypto.createPublicKey(sk).export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const rawHash = sha256d(rawPub);
  const wallet = 'AGT' + rawHash.slice(0, 32) + sha256d(rawHash).slice(0, 8);
  const pem = '-----BEGIN PUBLIC KEY-----\n' +
    spki.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END PUBLIC KEY-----\n';
  const pemHash = sha256d(pem);
  const passport = 'AGT' + pemHash.slice(0, 32) + sha256d(pemHash).slice(0, 8);
  return { wallet, passport };
}

const files = process.argv.slice(2).map((f) => path.resolve(f));
if (!files.length) {
  for (const name of ['.admin.env', '.signers.env', '.treasury.env']) {
    const p = path.join(BRIDGE_DIR, name);
    if (fs.existsSync(p)) files.push(p);
  }
}
if (!files.length) {
  console.log('файлов с ключами нет: положи ключи в bridge/.treasury.env (строка BRIDGE_EXTRA_KEYS=…)');
  process.exit(0);
}

let total = 0, known = 0;
for (const file of files) {
  console.log('файл: ' + path.relative(process.cwd(), file));
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const value = line.includes('=') ? line.slice(line.indexOf('=') + 1) : line;
    for (const part of value.split(',')) {
      const seed = normKey(part);
      if (!seed) continue;
      total += 1;
      const { wallet, passport } = addressesOf(seed);
      const role = ROLES.get(wallet) || ROLES.get(passport);
      if (role) known += 1;
      console.log('  ' + (role ? '★ ' + role + ': ' : 'без роли: ') + (role && ROLES.get(wallet) ? wallet : passport) +
        (wallet !== passport ? '  (второй вид: ' + (ROLES.get(wallet) ? passport : wallet) + ')' : ''));
    }
  }
}
console.log(`\nвсего ключей: ${total}, с известной ролью: ${known}`);
if (!ROLES.has('AGTc0eba9749aa3200cd314e8f4afd8eb8a8e240a65')) console.log('подсказка: нужен ключ от AGTc0eba97…240a65 или AGT9120b17…2b658');
