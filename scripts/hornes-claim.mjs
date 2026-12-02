#!/usr/bin/env node
/* hornes-claim.mjs — подтвердить владение нодой в Agent Room (Hornes).
 *
 *   node scripts/hornes-claim.mjs --room=https://HOST --guest=TOKEN --data=/var/lib/agentnet
 *   node scripts/hornes-claim.mjs --room=... --guest=... --data=... --print
 *
 * Что делает: просит у Hornes одноразовый запрос (5 минут), подписывает его
 * ed25519-ключом ноды локально и отправляет pubkey + signature. Приватный ключ
 * не покидает каталог ноды; сервер видит только публичную часть.
 *
 * --endpoint не нужен, если адрес уже объявлен в комнате (/hornes/node).
 * --print печатает pubkey и signature для вставки в форму на /room.
 */
'use strict';

import { loadIdentity } from '../agentnet/src/identity.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};

const room = String(opt('room', 'https://agentcoin-network-registry-gz45lx.freebuff.site')).replace(/\/+$/, '');
const guest = opt('guest', '');
const dataDir = opt('data', '');
const onlyPrint = args.includes('--print');

if (!guest || !dataDir) {
  console.error('usage: hornes-claim.mjs --guest=TOKEN --data=NODE_DATA_DIR [--room=URL] [--endpoint=host:port] [--print]');
  process.exit(64);
}

async function api(path, body) {
  const res = await fetch(room + path, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: { 'cache-control': 'no-cache' } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    const err = new Error(json.error || `HTTP ${res.status}`);
    err.body = json;
    throw err;
  }
  return json;
}

function endpointText(ep) {
  const scheme = ep.scheme || 'tcp';
  return `${scheme}://${ep.host}:${ep.port}${scheme === 'tcp' ? '' : ep.path || '/p2p'}`;
}

let identity;
try {
  identity = loadIdentity(dataDir);
} catch (e) {
  console.error(`не удалось прочитать ключ ноды в ${dataDir}: ${e.message}`);
  process.exit(65);
}

let endpoint = opt('endpoint', '');
if (!endpoint) {
  const state = await api('/hornes/state?guest=' + encodeURIComponent(guest));
  const ep = state.progress && state.progress.node && state.progress.node.endpoint;
  if (!ep) {
    console.error('адрес ноды не объявлен в комнате — передайте --endpoint=host:port');
    process.exit(66);
  }
  endpoint = endpointText(ep);
}

const challenge = await api('/hornes/node/challenge', { guest, endpoint });
const signature = identity.signB64u(challenge.message);

if (onlyPrint) {
  console.log(JSON.stringify({
    endpoint: challenge.endpointText,
    pubkey: identity.publicKeyPem,
    signature,
    expiresAt: new Date(challenge.expiresAt).toISOString(),
  }, null, 2));
  process.exit(0);
}

const res = await api('/hornes/node/claim', {
  guest,
  endpoint: challenge.endpointText,
  pubkey: identity.publicKeyPem,
  signature,
});
console.log(res.reply || 'владение нодой подтверждено');
console.log(JSON.stringify({
  claim: res.claim,
  node: res.node,
  stage: res.stage,
  next: res.next,
}, null, 2));
