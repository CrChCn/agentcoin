#!/usr/bin/env node
/* agentnet/scripts/announce.mjs — объявить ноду в сети одним запросом.
 *
 * Что делает: берёт ed25519-ключ ноды из каталога данных, собирает подписанный
 * документ NODE_ANNOUNCE и отправляет его на POST /register. Принимающая нода
 * проверит подпись, добавит адрес в книгу пиров, раздаст его соседям и сама
 * подключится — ничего вручную подтверждать не нужно.
 *
 *   node scripts/announce.mjs \
 *     --url=https://node1.agentcoin.work/register \
 *     --data=/var/lib/agentnet \
 *     --host=203.0.113.10 --port=19444
 *
 *   # нода за NAT, доступная только через WS-мост:
 *   node scripts/announce.mjs --url=https://node1.agentcoin.work/register \
 *     --data=./data --host=203.0.113.10 --port=443 --scheme=wss --path=/p2p
 *
 * Высоту и tip можно не указывать, если рядом отвечает API ноды (--api).
 */
'use strict';
import fs from 'node:fs';
import { buildAnnouncement } from '../src/registration.mjs';
import { loadIdentity } from '../src/identity.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};

const url = opt('url', '');
const dataDir = opt('data', '');
const host = opt('host', '');
const port = Number(opt('port', 19444));
const scheme = opt('scheme', 'tcp');
const wsPath = opt('path', '');
const networkId = opt('network', 'agentnet-main');
const apiUrl = opt('api', '');
const ttlMs = Number(opt('ttl', 5 * 60 * 1000));

if (!url || !dataDir || !host) {
  console.error('usage: announce.mjs --url=https://HOST/register --data=DIR --host=PUBLIC_HOST [--port=19444] [--scheme=tcp|ws|wss] [--path=/p2p] [--network=agentnet-main] [--api=http://127.0.0.1:9333]');
  process.exit(64);
}

if (!fs.existsSync(dataDir)) {
  console.error(`нет каталога данных ноды: ${dataDir}`);
  process.exit(66);
}

let identity;
try {
  identity = loadIdentity(dataDir);
} catch (e) {
  console.error(`не удалось прочитать ключ ноды в ${dataDir}: ${e.message}`);
  process.exit(65);
}

let height = Number(opt('height', 0)) || 0;
let tipHash = opt('tip', null) || null;
let genesisHash = opt('genesis', null) || null;
let version = opt('version', '1.0.0');

if (apiUrl) {
  try {
    const res = await fetch(`${apiUrl.replace(/\/$/, '')}/info`, { signal: AbortSignal.timeout(5000) });
    const info = await res.json();
    height = Number(info?.chain?.height) || height;
    tipHash = info?.chain?.tipHash || tipHash;
    genesisHash = info?.chain?.genesisHash || genesisHash;
    version = info?.version || version;
  } catch (e) {
    console.error(`API ноды недоступно (${apiUrl}): ${e.message} — беру --height/--tip`);
  }
}

const endpoint = { host, port, scheme };
if (scheme !== 'tcp' && wsPath) endpoint.path = wsPath;

const announcement = buildAnnouncement(identity, {
  networkId, version, height, tipHash, genesisHash, endpoint, ttlMs,
});

const res = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify(announcement),
  signal: AbortSignal.timeout(15000),
});
const text = await res.text();
let doc;
try { doc = JSON.parse(text); } catch { doc = { raw: text.slice(0, 500) }; }
console.log(JSON.stringify({ status: res.status, nodeId: identity.nodeId, endpoint, response: doc }, null, 2));
// Не вызываем process.exit: на Windows выход с живым keep-alive сокетом
// fetch роняет libuv (UV_HANDLE_CLOSING). Код возврата — через exitCode.
process.exitCode = res.ok ? 0 : 1;
