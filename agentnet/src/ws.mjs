/* agentnet/ws.mjs — мост AGIP ↔ WebSocket.
 *
 * Зачем: AGIP — это TCP-протокол с 4-байтной длиной кадра (wire.mjs). Нода за
 * NAT/CGNAT не может принять входящее соединение на 19444, а часто и открыть
 * его наружу. WebSocket поверх TLS/443 наружу проходит почти всегда.
 *
 * Мост прозрачный: он не разбирает AGIP, а гоняет байты между TCP-сокетом и
 * WS-туннелем. Поэтому рукопожатие, X25519+AES-256-GCM, синхронизация и
 * валидация остаются прежними — меняется только транспорт.
 *
 * Два режима:
 *   accept  — публичная сторона: принимает wss://…/p2p и подключает каждый
 *             туннель к локальному TCP-P2P (например 127.0.0.1:19444);
 *   dial    — сторона гостя: слушает 127.0.0.1:PORT, и каждое TCP-соединение
 *             ноды заворачивает в новый wss://…/p2p. Нода видит обычный
 *             локальный пир, а трафик идёт исходящим 443.
 *
 * Никаких внешних пакетов: WS-кадры и рукопожатие реализованы здесь.
 */
'use strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { URL } from 'node:url';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD = 4 * 1024 * 1024 + 16;
const OPCODE = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const CLOSE_GRACE_MS = 2000;

export function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

/** Собирает WS-кадр. Клиент обязан маскировать полезную нагрузку. */
export function encodeWsFrame(payload, { opcode = OPCODE.BINARY, mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  if (data.length > MAX_WS_PAYLOAD) throw new Error('ws_payload_too_large');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f); // FIN + opcode
  if (!mask) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const key = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, masked]);
}

/** Разбирает WS-кадры из накопительного буфера. Возвращает кадры и остаток. */
export function decodeWsFrames(buf) {
  const frames = [];
  let offset = 0;
  for (;;) {
    if (buf.length - offset < 2) break;
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let head = 2;
    if (len === 126) {
      if (buf.length - offset < 4) break;
      len = buf.readUInt16BE(offset + 2);
      head = 4;
    } else if (len === 127) {
      if (buf.length - offset < 10) break;
      const big = buf.readBigUInt64BE(offset + 2);
      if (big > BigInt(MAX_WS_PAYLOAD)) throw new Error('ws_frame_too_large');
      len = Number(big);
      head = 10;
    }
    if (len > MAX_WS_PAYLOAD) throw new Error('ws_frame_too_large');
    const maskKey = masked ? buf.subarray(offset + head, offset + head + 4) : null;
    if (masked) head += 4;
    if (buf.length - offset < head + len) break;
    let payload = Buffer.from(buf.subarray(offset + head, offset + head + len));
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    frames.push({ fin, opcode, payload });
    offset += head + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

function closePayload(code = 1000, reason = '') {
  const text = Buffer.from(String(reason), 'utf8').subarray(0, 123);
  const buf = Buffer.alloc(2 + text.length);
  buf.writeUInt16BE(code, 0);
  text.copy(buf, 2);
  return buf;
}

/**
 * Объект WS-соединения: минимальный аналог net.Socket для туннеля.
 * События: 'open', 'data' (Buffer), 'close', 'error'.
 */
class WsConnection {
  constructor(socket, { role, remote = '', onClose = null } = {}) {
    this.socket = socket;
    this.role = role; // 'client' — маскируем, 'server' — нет
    this.remote = remote;
    this.closed = false;
    this.buf = Buffer.alloc(0);
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.onClose = onClose;
    this.waiters = [];
    this._frag = [];
    this._fragOpcode = null;
    this._closeTimer = null;
    socket.setNoDelay?.(true);
    try { socket.setKeepAlive?.(true, 30000); } catch { /* необязательно */ }
    socket.on('data', (chunk) => this._feed(chunk));
    socket.on('error', (e) => this._finish('error', e));
    socket.on('close', () => this._finish('closed'));
    socket.on('end', () => this._finish('closed'));
  }

  get ready() { return !this.closed && this.waiters.length === 0; }

  _feed(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let parsed;
    try {
      parsed = decodeWsFrames(this.buf);
    } catch (e) {
      this.close(1002, e.message);
      return;
    }
    this.buf = parsed.rest;
    for (const frame of parsed.frames) {
      if (frame.opcode === OPCODE.PING) {
        this._rawWrite(encodeWsFrame(frame.payload, { opcode: OPCODE.PONG, mask: this.role === 'client' }));
        continue;
      }
      if (frame.opcode === OPCODE.PONG) continue;
      if (frame.opcode === OPCODE.CLOSE) {
        this._rawWrite(encodeWsFrame(closePayload(1000), { opcode: OPCODE.CLOSE, mask: this.role === 'client' }));
        this._finish('peer_close');
        return;
      }
      if (frame.opcode === OPCODE.BINARY || frame.opcode === OPCODE.TEXT) {
        if (frame.fin) this._deliver(frame.payload);
        else { this._frag = [frame.payload]; this._fragOpcode = frame.opcode; }
        continue;
      }
      if (frame.opcode === OPCODE.CONT && this._frag.length) {
        this._frag.push(frame.payload);
        if (frame.fin) {
          const whole = Buffer.concat(this._frag);
          this._frag = [];
          this._fragOpcode = null;
          this._deliver(whole);
        }
      }
    }
  }

  _deliver(payload) {
    this.bytesIn += payload.length;
    this.emit('data', payload);
  }

  on(event, fn) {
    this._listeners = this._listeners || {};
    (this._listeners[event] = this._listeners[event] || []).push(fn);
    if (event === 'open' && this._open) fn();
    return this;
  }

  emit(event, ...args) {
    for (const fn of (this._listeners?.[event] || [])) {
      try { fn(...args); } catch { /* обработчик не должен ломать туннель */ }
    }
  }

  _rawWrite(buf) {
    if (this.closed) return false;
    try {
      this.socket.write(buf);
      this.bytesOut += buf.length;
      return true;
    } catch {
      this._finish('write_failed');
      return false;
    }
  }

  send(payload) {
    return this._rawWrite(encodeWsFrame(payload, { opcode: OPCODE.BINARY, mask: this.role === 'client' }));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this._rawWrite(encodeWsFrame(closePayload(code, reason), { opcode: OPCODE.CLOSE, mask: this.role === 'client' }));
    this._finish('local_close');
  }

  _finish(reason, err) {
    if (this.closed) return;
    this.closed = true;
    if (this._closeTimer) { clearTimeout(this._closeTimer); this._closeTimer = null; }
    try { this.socket.end(); } catch { /* уже закрыт */ }
    try { this.socket.destroy(); } catch { /* уже закрыт */ }
    if (err) this.emit('error', err);
    this.emit('close', reason);
    if (this.onClose) { const cb = this.onClose; this.onClose = null; cb(reason); }
  }
}

/** Проверка ответа на upgrade: статус, заголовки, accept-key. */
function validateUpgrade(res, key) {
  if (res.statusCode !== 101) throw new Error(`ws_upgrade_status:${res.statusCode}`);
  const upgrade = String(res.headers.upgrade || '').toLowerCase();
  if (upgrade !== 'websocket') throw new Error(`ws_upgrade_header:${upgrade || 'none'}`);
  const accept = String(res.headers['sec-websocket-accept'] || '');
  if (accept !== wsAcceptKey(key)) throw new Error('ws_accept_mismatch');
}

/**
 * Открывает WS-клиент к ws:// или wss:// URL.
 * @returns {Promise<WsConnection>}
 */
export function wsConnect(rawUrl, { timeoutMs = 10000, origin = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      reject(new Error(`bad_ws_url:${rawUrl}`));
      return;
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      reject(new Error(`bad_ws_scheme:${url.protocol}`));
      return;
    }
    const secure = url.protocol === 'wss:';
    const key = crypto.randomBytes(16).toString('base64');
    const port = Number(url.port || (secure ? 443 : 80));
    const options = {
      host: url.hostname,
      port,
      path: `${url.pathname || '/'}${url.search || ''}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    };
    if (secure) options.servername = url.hostname;
    let settled = false;
    let socket = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { socket?.destroy(); } catch { /* уже закрыт */ }
      reject(new Error(`ws_connect_timeout:${url.host}`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    const mod = secure ? https : http;
    const req = mod.request(options);
    req.on('upgrade', (res, sock, head) => {
      if (settled) { try { sock.destroy(); } catch { /* noop */ } return; }
      try {
        validateUpgrade(res, key);
      } catch (e) {
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* noop */ }
        reject(e);
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (origin) options.headers.origin = origin;
      const conn = new WsConnection(sock, { role: 'client', remote: `${url.host}` });
      if (head && head.length) conn._feed(head);
      resolve(conn);
    });
    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { res.destroy(); } catch { /* noop */ }
      reject(new Error(`ws_upgrade_rejected:${res.statusCode}`));
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

/**
 * WS-сервер: принимает upgrade на заданном пути.
 * @returns {Promise<{server: http.Server, port: number, connections: Set<WsConnection>}>}
 */
export async function wsListen({
  host = '0.0.0.0', port = 0, path: wsPath = '/p2p', onConnection = () => {}, log = () => {},
} = {}) {
  const normalized = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  const connections = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('websocket upgrade required (agentnet ws bridge)\n');
  });
  server.on('upgrade', (req, socket, head) => {
    const requestPath = String(req.url || '').split('?')[0];
    if (requestPath !== normalized) {
      log(`[ws] путь ${requestPath || '/'} не обслуживается (ожидался ${normalized})`);
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (upgrade !== 'websocket' || typeof key !== 'string' || key.length === 0) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${wsAcceptKey(key)}`,
      '',
      '',
    ].join('\r\n');
    try { socket.write(headers); } catch { try { socket.destroy(); } catch { /* noop */ } return; }
    const remote = `${socket.remoteAddress || ''}:${socket.remotePort || 0}`.replace(/^::ffff:/, '');
    const conn = new WsConnection(socket, { role: 'server', remote });
    connections.add(conn);
    conn.on('close', () => connections.delete(conn));
    if (head && head.length) conn._feed(head);
    log(`[ws] +туннель ${remote}`);
    try { onConnection(conn); } catch (e) { log(`[ws] обработчик упал: ${e.message}`); conn.close(1011, 'handler_error'); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
  });
  const actualPort = server.address().port;
  log(`[ws] слушаю ws://${host}:${actualPort}${normalized}`);
  return {
    server,
    port: actualPort,
    connections,
    close: () => new Promise((resolve) => {
      for (const conn of [...connections]) conn.close(1001, 'shutdown');
      try { server.close(() => resolve()); } catch { resolve(); }
    }),
  };
}

/** Перекачивает данные из WS-туннеля в TCP-сокет и обратно. */
export function pumpWsTcp(conn, socket, { log = () => {}, label = 'ws' } = {}) {
  const state = { in: 0, out: 0, closed: false };
  let closeTimer = null;
  const shutdown = (reason) => {
    if (state.closed) return;
    state.closed = true;
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    try { conn.close(1000, reason); } catch { /* noop */ }
    try { socket.destroy(); } catch { /* noop */ }
    log(`[ws] −туннель ${label} (${reason}, ${state.in}/${state.out} B)`);
  };
  conn.on('data', (chunk) => {
    state.in += chunk.length;
    if (!socket.write(chunk)) {
      socket.once('drain', () => { /* TCP-буфер сам разгрузится */ });
    }
  });
  socket.on('data', (chunk) => {
    state.out += chunk.length;
    if (!conn.send(chunk)) shutdown('ws_write_failed');
  });
  conn.on('close', (reason) => shutdown(`ws:${reason}`));
  conn.on('error', () => shutdown('ws_error'));
  socket.on('close', () => shutdown('tcp_close'));
  socket.on('error', (e) => shutdown(`tcp_error:${e.code || e.message}`));
  socket.on('end', () => {
    // Дал возможность дослать хвост, затем закрываем аккуратно.
    closeTimer = setTimeout(() => shutdown('tcp_end'), CLOSE_GRACE_MS);
    if (closeTimer.unref) closeTimer.unref();
  });
  return state;
}

/**
 * Публичная сторона моста: принимает WS и подключает туннель к TCP-P2P.
 * Одна WS-сессия = одно TCP-соединение к ноде.
 */
export async function startWsAcceptBridge({
  host = '0.0.0.0', port = 19445, path: wsPath = '/p2p', target, log = () => {}, connectTimeoutMs = 5000,
} = {}) {
  if (!target || !target.host || !target.port) throw new Error('ws accept bridge requires target host:port');
  const listener = await wsListen({
    host,
    port,
    path: wsPath,
    log,
    onConnection: (conn) => {
      const socket = net.connect({ host: target.host, port: Number(target.port) });
      socket.setNoDelay(true);
      let opened = false;
      const timer = setTimeout(() => {
        if (opened) return;
        log(`[ws] TCP ${target.host}:${target.port} не ответил за ${connectTimeoutMs} мс`);
        try { socket.destroy(); } catch { /* noop */ }
        conn.close(1011, 'target_unreachable');
      }, connectTimeoutMs);
      if (timer.unref) timer.unref();
      socket.once('connect', () => {
        opened = true;
        clearTimeout(timer);
        pumpWsTcp(conn, socket, { log, label: `${conn.remote}→${target.host}:${target.port}` });
      });
      socket.once('error', (e) => {
        clearTimeout(timer);
        if (!opened) {
          log(`[ws] TCP ${target.host}:${target.port}: ${e.code || e.message}`);
          conn.close(1011, 'target_unreachable');
        }
      });
    },
  });
  return listener;
}

/**
 * Сторона гостя: слушает loopback TCP и на каждое соединение открывает WS.
 * Нода подключается к 127.0.0.1:port как к обычному пиру.
 */
export async function startWsDialBridge({
  url, host = '127.0.0.1', port = 0, log = () => {}, timeoutMs = 10000, onFail = null,
} = {}) {
  if (!url) throw new Error('ws dial bridge requires url');
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    wsConnect(url, { timeoutMs }).then((conn) => {
      pumpWsTcp(conn, socket, { log, label: `${host}:${port}→${url}` });
    }).catch((e) => {
      log(`[ws] не удалось открыть ${url}: ${e.message}`);
      try { socket.destroy(); } catch { /* noop */ }
      if (onFail) { try { onFail(e); } catch { /* noop */ } }
    });
  });
  server.maxConnections = 64;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
  });
  const actualPort = server.address().port;
  log(`[ws] мост ${host}:${actualPort} → ${url}`);
  return {
    server,
    host,
    port: actualPort,
    endpoint: { host, port: actualPort },
    close: () => new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } }),
  };
}

/** Приводит строку из peers.txt к виду {kind:'tcp'|'ws'|'http', value} */
export function classifyPeerEntry(entry) {
  const raw = String(entry || '').trim();
  if (!raw) return null;
  if (/^wss?:\/\//i.test(raw)) return { kind: 'ws', value: raw };
  if (/^https?:\/\//i.test(raw)) return { kind: 'http', value: raw };
  return { kind: 'tcp', value: raw };
}
