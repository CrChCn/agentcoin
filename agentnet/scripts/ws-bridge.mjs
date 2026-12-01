#!/usr/bin/env node
/* agentnet/scripts/ws-bridge.mjs — мост AGIP ↔ WebSocket.
 *
 * Публичная сторона (рядом с нодой, у которой открыт 443):
 *   node scripts/ws-bridge.mjs --accept=19445 --path=/p2p --to=127.0.0.1:19444
 *
 * Сторона гостя за NAT (нода подключается к 127.0.0.1:19446 как к обычному пиру):
 *   node scripts/ws-bridge.mjs --connect=wss://node1.agentcoin.work/p2p --listen=127.0.0.1:19446
 *
 * Мост прозрачный: AGIP-кадры идут как есть, шифрование и валидация — на нодах.
 */
'use strict';
import { startWsAcceptBridge, startWsDialBridge } from '../src/ws.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const flag = (name) => args.includes(`--${name}`);

function say(line) {
  if (flag('--quiet')) return;
  console.log(`${new Date().toISOString()} ${line}`);
}

const acceptPort = Number(opt('accept', 0));
const connectUrl = opt('connect', '');
const listenSpec = opt('listen', '127.0.0.1:19446');
const target = opt('to', '127.0.0.1:19444');
const wsPath = opt('path', '/p2p');
const bindHost = opt('host', '0.0.0.0');

function parseHostPort(spec) {
  const raw = String(spec || '').trim();
  const idx = raw.lastIndexOf(':');
  if (idx < 1) return null;
  const host = raw.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number(raw.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

if (!acceptPort && !connectUrl) {
  console.error('usage:');
  console.error('  ws-bridge.mjs --accept=PORT [--path=/p2p] [--to=HOST:PORT] [--host=0.0.0.0]');
  console.error('  ws-bridge.mjs --connect=wss://HOST/PATH [--listen=127.0.0.1:PORT]');
  process.exit(64);
}

const closers = [];
let stopping = false;
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  say('[ws] остановка');
  for (const close of closers) {
    try { await close(); } catch { /* уже закрыт */ }
  }
  process.exit(code);
}
process.on('SIGINT', () => { shutdown(0); });
process.on('SIGTERM', () => { shutdown(0); });

if (acceptPort) {
  const tcp = parseHostPort(target);
  if (!tcp) {
    console.error(`--to=${target} ожидает HOST:PORT`);
    process.exit(64);
  }
  const bridge = await startWsAcceptBridge({
    host: bindHost,
    port: acceptPort,
    path: wsPath,
    target: tcp,
    log: say,
  });
  closers.push(bridge.close);
  say(`[ws] публичный вход: ws://${bindHost}:${bridge.port}${wsPath} → ${tcp.host}:${tcp.port}`);
}

if (connectUrl) {
  const listen = parseHostPort(listenSpec);
  if (!listen) {
    console.error(`--listen=${listenSpec} ожидает HOST:PORT`);
    process.exit(64);
  }
  const bridge = await startWsDialBridge({
    url: connectUrl,
    host: listen.host,
    port: listen.port,
    log: say,
  });
  closers.push(bridge.close);
  say(`[ws] локальный вход для ноды: ${bridge.host}:${bridge.port} → ${connectUrl}`);
  say(`[ws] добавьте в peers.txt строку ${bridge.host}:${bridge.port}`);
}
