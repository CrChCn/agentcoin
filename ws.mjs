#!/usr/bin/env node
/* ============================================================
   ws.mjs — минимальный WebSocket-сервер (RFC 6455) без зависимостей.
   Нужно для P2P-полнасти (fullmesh, inv-рассылка) между нодами AGT.
   Поддерживается: рукопожатие (Sec-WebSocket-Accept), текстовые фреймы,
   ping/pong, close, маскированные клиентские фреймы (обязательны по RFC),
   126/127-bit длины. Фрагментация не поддерживается (не нужна для JSON).
   ============================================================ */
'use strict';
import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export function acceptKey(secWebSocketKey) {
  return crypto.createHash('sha1').update(secWebSocketKey + WS_GUID).digest('base64');
}

// --- кодирование исходящего фрейма (сервер не маскирует) ---
const OP_TEXT = 0x1, OP_PING = 0x9, OP_PONG = 0xA, OP_CLOSE = 0x8;
export function encodeFrame(opcode, payload) {
  const pl = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = pl.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, pl]);
}

// --- парсер входного потока: маскированные клиентские фреймы ---
export function decodeFrames(buf) {
  // возвращает { frames: [...], rest: Buffer } — незавершённый хвост остаётся
  const frames = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off], b1 = buf[off + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = off + 2;
    if (len === 126) {
      if (buf.length < pos + 2) break;
      len = buf.readUInt16BE(pos); pos += 2;
    } else if (len === 127) {
      if (buf.length < pos + 8) break;
      len = Number(buf.readBigUInt64BE(pos)); pos += 8;
    }
    let mask = null;
    if (masked) {
      if (buf.length < pos + 4) break;
      mask = buf.subarray(pos, pos + 4); pos += 4;
    }
    if (buf.length < pos + len) break; // фрейм не пришёл целиком — ждать
    let payload = buf.subarray(pos, pos + len);
    if (masked) {
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    frames.push({ fin, opcode, payload });
    off = pos + len;
  }
  return { frames, rest: off > 0 ? buf.subarray(off) : buf };
}

// --- PeerSocket: обёртка net.Socket + handshake ---
// События: onMessage(str), onClose().
export class PeerSocket {
  constructor(socket, initialBuf, isClient = false) {
    this.socket = socket;
    this.isClient = Boolean(isClient);
    this.closed = false;
    this.lastSeen = Date.now(); // ts последнего принятого фрейма
    this.onMessage = null;
    this.onClose = null;
    this._buf = initialBuf || Buffer.alloc(0);
    socket.on('data', (chunk) => this._feed(chunk));
    socket.on('close', () => this._close());
    socket.on('error', () => this._close());
    socket.on('end', () => this._close());
    this._pingTimer = setInterval(() => this.send('{"type":"ping"}'), 20_000);
  }
  // сервер — без маски; клиент — маскированные фреймы (RFC 6455 обязанность)
  _writeFrame(opcode, payload) {
    const pl = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    const len = pl.length;
    const maskBit = this.isClient ? 0x80 : 0;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, maskBit | len]);
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = maskBit | 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = maskBit | 127; header.writeBigUInt64BE(BigInt(len), 2); }
    if (this.isClient) {
      const mask = crypto.randomBytes(4);
      const masked = Buffer.from(pl);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
      return Buffer.concat([header, mask, masked]);
    }
    return Buffer.concat([header, pl]);
  }
  _feed(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    const { frames, rest } = decodeFrames(this._buf);
    this._buf = rest;
    if (frames.length) this.lastSeen = Date.now();
    for (const f of frames) {
      if (process.env.AGT_WS_DEBUG) console.log(`[ws frame] op=${f.opcode} len=${f.payload.length}`);
      if (f.opcode === OP_PING) { try { this.socket.write(this._writeFrame(OP_PONG, f.payload)); } catch {} continue; }
      if (f.opcode === OP_PONG) continue;
      if (f.opcode === OP_CLOSE) { this.close(); return; }
      if (f.opcode === OP_TEXT) {
        const txt = f.payload.toString('utf8');
        if (this.onMessage) { try { this.onMessage(txt); } catch {} }
      }
    }
  }
  send(text) {
    if (this.closed) return;
    try { this.socket.write(this._writeFrame(OP_TEXT, text)); } catch {}
  }
  // приветствие сервера (после конструктора)
  welcome(selfUrl) { this.sendJson({ type: 'welcome', self: selfUrl, ts: Date.now() }); }
  sendJson(obj) { this.send(JSON.stringify(obj)); }
  close() {
    if (this.closed) return;
    this.closed = true;
    this._close();
  }
  _close() {
    this.closed = true;
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    try { this.socket.end(); } catch {}
    if (this.onClose) { const cb = this.onClose; this.onClose = null; cb(); }
  }
}

// --- Клиент: исходящее WS-подключение к пиру (полнасти BOTH стороны) ---
// url = http://host:port/ws?their=<selfUrl>. Возвращает Promise<PeerSocket>.
export function connectClient(urlStr, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const key = crypto.randomBytes(16).toString('base64');
    // AGIP-27: https-пир (например, через TLS-фаннел) — используем https-клиент,
    // иначе внешние пиру толко plain-http и не могут подключиться извне.
    // ⚠ стандартные порты: URL нормализует :443 и :80 к пустому u.port —
    // «|| 80» депал бы https подключения на порт 80 (ревью 2026-10-17, п.4).
    const isHttps = u.protocol === 'https:';
    const wsPort = u.port ? Number(u.port) : (isHttps ? 443 : 80);
    const req = (isHttps ? https : http).request({
      host: u.hostname, port: wsPort, path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
      },
    });
    const to = setTimeout(() => { req.destroy(new Error('ws connect timeout')); }, timeoutMs);
    req.on('upgrade', (res, socket, head) => {
      const expect = acceptKey(key);
      if (res.headers['sec-websocket-accept'] !== expect) { socket.destroy(); return reject(new Error('ws accept key mismatch')); }
      clearTimeout(to);
      const peer = new PeerSocket(socket, head, true);
      if (process.env.AGT_WS_DEBUG) socket.on('data', (c) => console.log(`[ws raw cli] ${c.length}B ${c.toString('hex').slice(0, 28)}...`));
      resolve(peer);
    });
    req.on('response', (res) => { req.destroy(); reject(new Error(`ws upgrade refused: HTTP ${res.statusCode}`)); });
    req.on('error', (e) => { clearTimeout(to); reject(e); });
    req.end();
  });
}

// --- Hub: реестр подключённых пиров одной ноды + inv-рассылка ---
// Типы сообщений (JSON over WS):
//   {type:'ping'} / {type:'pong'}
//   {type:'inv-block', block: {...}} — анонс нового блока (payload полный)
//   {type:'inv-tx', tx: {...}}       — анонс новой транзакции
// Приёмник решает, имеет ли эту же info: дубликат игнорируется
// (inv = inventory style: сначала короткий анонс, забор полный через HTTP при развилке).
// AGIP-23.IP: реальный адрес пира за обратным прокси. Нода слушает loopback, Caddy
// проксирует входящий WS, и socket.remoteAddress у всех пиров = 127.0.0.1:
// анти-eclipse по /24 и IP-баны по входящим соединениям переставали работать.
// X-Forwarded-For принимаем ТОЛЬКО если прямой пир — петля (значит, это наш Caddy),
// и берём последний hop (его дописывает прокси) — подделать заголовок снаружи нельзя.
export function effectivePeerIp(req) {
  const raw = String(req?.socket?.remoteAddress || '');
  const norm = (v) => String(v || '').replace(/^::ffff:/, '');
  const direct = norm(raw);
  const isLoop = direct === '127.0.0.1' || direct === '::1' || /^127\./.test(direct);
  if (!isLoop) return raw;
  const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!xff.length) return raw;
  const cand = norm(xff[xff.length - 1]);
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(cand) || (cand.includes(':') && !cand.includes(' ')) ? cand : raw;
}

// AGIP-23/dedupe: пара узлов держит ОДИН канал. Перед исходящим звонком проверяем,
// что с пиром нет живой связи ни в одну сторону: ни нашей исходящей
// (connectedPeerUrl), ни входящей от него (theirUrl = его идентичность, и она
// совпадает с URL пира, если звонил именно он). Иначе два узла, звонящие друг
// другу одновременно, держат по два сокета на пару (двойной gossip).
//
// AGIP-24.ALIAS: один узел может быть известен под несколькими именами
// (agentcoin.work = node1.agentcoin.work — тот же хост, DNS TXT seed отдаёт апех).
// Сравнение строкой такой алиас не видит → лишний дозвон по алиасу → сервер
// штатно закрывает его как «дубликат» close(1008), и канал резерва рвётся.
// Алиас = тот же порт + общий резолвленный IP + имена связаны (равны, один —
// поддомен другого, либо один из хостов — IP-литерал). Резолв кэшируется.
const ALIAS_TTL_MS = Math.max(60_000, Number(process.env.AGT_ALIAS_TTL_MS || 5 * 60_000));
const ALIAS_NEG_TTL_MS = 60_000;
const ALIAS_DNS_TIMEOUT_MS = Math.max(200, Number(process.env.AGT_ALIAS_DNS_TIMEOUT_MS || 1_500));
const _hostIps = new Map(); // host → { ips: string[], at: ms }
const isIpLiteral = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');
function peerAddr(u) {
  try {
    const x = new URL(String(u || '').trim());
    const host = String(x.hostname || '').toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    const port = x.port ? Number(x.port) : (x.protocol === 'https:' ? 443 : 80);
    return { host, port };
  } catch { return null; }
}
function cachedIps(host) {
  const e = _hostIps.get(host);
  if (!e) return null;
  const ttl = e.ips.length ? ALIAS_TTL_MS : ALIAS_NEG_TTL_MS;
  return (Date.now() - e.at > ttl) ? null : e.ips;
}
// Прогрев кэша: резолвим хосты пиров заранее (один раз на TTL), чтобы проверка
// алиаса перед дозвоном оставалась синхронной и не тормозила цикл дозвона.
export async function primePeerAliases(urls = []) {
  const hosts = new Set();
  for (const u of urls) {
    const a = peerAddr(u);
    if (!a || isIpLiteral(a.host)) continue;
    if (cachedIps(a.host) === null) hosts.add(a.host);
  }
  await Promise.all([...hosts].map(async (host) => {
    try {
      const to = setTimeout(() => {}, ALIAS_DNS_TIMEOUT_MS);
      if (to.unref) to.unref();
      const res = await Promise.race([
        dns.promises.lookup(host, { all: true, verbatim: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('dns timeout')), ALIAS_DNS_TIMEOUT_MS).unref?.()),
      ]);
      clearTimeout(to);
      const ips = [...new Set((res || []).map(r => String(r.address || '').replace(/^::ffff:/, '')))].filter(Boolean);
      _hostIps.set(host, { ips, at: Date.now() });
    } catch { _hostIps.set(host, { ips: [], at: Date.now() }); }
  }));
  return hosts.size;
}
function hostIpSet(host) {
  if (isIpLiteral(host)) return new Set([host]);
  const ips = cachedIps(host);
  return ips && ips.length ? new Set(ips) : null;
}
function hostsAliased(a, b) {
  if (a === b) return true;
  if (isIpLiteral(a) || isIpLiteral(b)) return true;
  return a.endsWith('.' + b) || b.endsWith('.' + a);
}
// true ⇔ a и b — два имени одного узла (AGIP-24.ALIAS). Без прогрева кэша —
// только строковое совпадение: неизвестный хост алиасом не считается (fail-open,
// лишний дозвон лучше потерянного пира).
export function samePeerUrl(a, b) {
  const ka = String(a || '').trim().replace(/\/+$/, '');
  const kb = String(b || '').trim().replace(/\/+$/, '');
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const pa = peerAddr(ka), pb = peerAddr(kb);
  if (!pa || !pb || pa.port !== pb.port) return false;
  if (!hostsAliased(pa.host, pb.host)) return false;
  const sa = hostIpSet(pa.host), sb = hostIpSet(pb.host);
  if (!sa || !sb) return false;
  for (const ip of sa) if (sb.has(ip)) return true;
  return false;
}
// Живая связь с пиром: { peer, via: 'same-url' | 'alias', viaUrl } либо null.
// Молчащую запись (isSilent) алиасом не считаем — иначе зомби блокировал бы дозвон.
export function findLivePeerLink(peers, peerUrl) {
  for (const p of peers || []) {
    if (p && (p.connectedPeerUrl === peerUrl || p.theirUrl === peerUrl)) return { peer: p, via: 'same-url', viaUrl: peerUrl };
  }
  for (const p of peers || []) {
    if (!p || p.closed || isSilent(p)) continue;
    for (const u of [p.connectedPeerUrl, p.theirUrl]) {
      if (!u || u === peerUrl) continue;
      if (samePeerUrl(u, peerUrl)) return { peer: p, via: 'alias', viaUrl: u };
    }
  }
  return null;
}
export function hasLivePeerLink(peers, peerUrl) { return Boolean(findLivePeerLink(peers, peerUrl)); }

// AGIP-24.WS-LIVENESS: socket.writable у полумёртвого соединения остаётся true,
// поэтому живость = «слышали любой его фрейм не позже WS_IDLE_MS назад».
// 60с = три наших ping подряд без единого ответа — пир мёртв, запись вытесняем.
const WS_IDLE_MS = Math.max(15_000, Number(process.env.AGT_WS_IDLE_MS || 60_000));
const isSilent = (p, now = Date.now()) => Boolean(p && !p.closed && (now - (p.lastSeen || 0)) > WS_IDLE_MS);

export class WsHub {
  constructor() {
    this.peers = new Set();     // PeerSocket (все живые)
    this.byTheir = new Map();   // { their → PeerSocket }: дедуп-реестр (частичная функция)
    this._anonN = 0;
    // сторож: раз в 10с вытесняем замолчавших
    this._sweep = setInterval(() => this.sweepSilent(), 10_000);
    if (this._sweep.unref) this._sweep.unref();
    /**
     * Дедуп-инвариант (проф. уровень):
     *   R: their ↦ PeerSocket — каждое鲜活 подключение уникально по источнику.
     *   Новое c(their) принимается ⇔ ∄ r ∈ R: r.their=their ∧ r жив.
     *   Иначе — reject close(1008), где 1008 = Policy Violation (RFC 6455 §7.4.1).
     *   Живость (alive) — «socket функционален»: ¬closed ∧ writable ∧ ¬destroyed.
     *   Мёртвый r вытесняется (replace), чтобы ре-подключения не зависали на
     *   портящихся записях — реестр не должен сохранять мусор.
     *   Self-connect (their == selfUrl) — запрещён по определению (петля нулевой полезности).   */
  }



  attachServer(server, selfUrl, { onBlock, onTx, onPeer, onPeers, gossipPeers, selfIds = [] } = {}) {
    // AGIP-23.SELF: self-connect сравниваем НЕ только с локальным selfUrl. Все ноды слушают
    // 127.0.0.1:9335, поэтому selfUrl у них совпадает строкой и любой входящий
    // their=http://127.0.0.1:9335 (а именно так представлялись пиры) считался «подключением
    // к себе» → сокет уничтожался → Caddy отдавал 502 → gossip не работал никогда.
    // selfIds — публичные идентичности этой ноды (PUBLIC_URL/AGT_SELF_URL).
    const selfKey = (u) => String(u || '').trim().replace(/\/$/, '');
    const selfSet = new Set([selfUrl, ...(Array.isArray(selfIds) ? selfIds : [])].map(selfKey).filter(Boolean));
    server.on('upgrade', (req, socket, head) => {
      // ETAP1/FR-P2P-03: лимит входящих WS-соединений — превышение = HTTP 503 без upgrade (connections cap)
      const maxInbound = Number(process.env.AGT_MAX_INBOUND || 25);
      if (this.peers.size >= maxInbound) {
        // TZ-1.1-FINAL/AC-6.1: кап полный, но gossip отдаём ДО отказа —
        // новая нода узнаёт адреса сети даже от заполненного узла:
        // upgrade → один {type:'peers',list≤50} → close(1008 cap_reached).
        let capUrl = null, capKey = null;
        try { capUrl = new URL(req.url, 'http://localhost'); capKey = req.headers['sec-websocket-key']; } catch {}
        if (capUrl && capUrl.pathname === '/ws' && capKey) {
          const cpeers = (typeof gossipPeers === 'function' ? gossipPeers() : []).slice(0, 50);
          try {
            socket.write(
              'HTTP/1.1 101 Switching Protocols\r\n' +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              `Sec-WebSocket-Accept: ${acceptKey(capKey)}\r\n` +
              '\r\n'
            );
            if (cpeers.length) socket.write(encodeFrame(OP_TEXT, JSON.stringify({ type: 'peers', list: cpeers })));
            const cr = Buffer.from('cap_reached');
            const cpl = Buffer.alloc(2 + cr.length);
            cpl.writeUInt16BE(1008, 0);
            cr.copy(cpl, 2);
            socket.write(encodeFrame(OP_CLOSE, cpl));
            socket.on('error', () => {});
          } catch {}
          console.log(`[ws] inbound cap ${maxInbound} — gossip ${cpeers.length} peers отдан, отказ ${req.socket?.remoteAddress || 'unknown'}`);
        } else {
          try { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); } catch {}
          console.log(`[ws] inbound cap ${maxInbound} — отклонён ${req.socket?.remoteAddress || 'unknown'}`);
        }
        setTimeout(() => { try { socket.destroy(); } catch {} }, 400);
        return;
      }
      // лауful глушение «error»: клиент мог отпасть до наших write (ECONNABORTED и пр.
      // иначе unhandled 'error' убивает ВЕСЬ сервер); destroy по умолчанию.
      socket.on('error', () => { try { socket.destroy(); } catch {} });
      socket.on('clientError', () => { try { socket.destroy(); } catch {} });
      const w = (buf) => { try { socket.write(buf); } catch {} };
      const kill = () => { try { socket.destroy(); } catch {} };
      try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws') { w('HTTP/1.1 404 Not Found\r\n\r\n'); kill(); return; }
      const key = req.headers['sec-websocket-key'];
      if (!key) { w('HTTP/1.1 400 Bad Request\r\n\r\n'); kill(); return; }
      let their = url.searchParams.get('their') || `anon-${++this._anonN}`;
      // AGIP-52.GUEST: раньше здесь был сырой destroy() ДО handshake. Старые клиенты
      // представлялись their=http://127.0.0.1:9335 (свой SELF_URL, а не публичный адрес) —
      // это совпадало с selfSet любой нашей ноды, сокет рвался, и прокси отдавал гостю
      // «502 ws upgrade refused» на ВСЕХ узлах. Теперь такой пир принимается как
      // анонимный: петля нулевой полезности просто не получает имени в реестре.
      if (selfSet.has(selfKey(their))) their = `anon-${++this._anonN}`;
      const existing = this.byTheir.get(their);
      // живость записи: ¬closed ∧ writable ∧ ¬destroyed ∧ пир не молчит > WS_IDLE_MS
      const alive = (p) => Boolean(p && !p.closed && p.socket && p.socket.writable && !p.socket.destroyed && !isSilent(p));
      const duplicate = alive(existing);
      // мёртвую запись вытесняем сразу (реестр не хранит мусор)
      if (existing && !duplicate) { try { existing.close(); } catch {} }
      // --- handshake завершаем ВСЕГДА ПЕРВЫМ (RFC 6455: close допустим только после upgrade) ---
      const accept = acceptKey(key);
      w(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        '\r\n'
      );
      // дубликат живого пира: соединение открывается единственно ради close(1008)
      if (duplicate) {
        const r = Buffer.from(`duplicate peer ${their}`);
        const pl = Buffer.alloc(2 + r.length);
        pl.writeUInt16BE(1008, 0); // Policy Violation (RFC 6455 §7.4.1)
        r.copy(pl, 2);
        try { socket.write(encodeFrame(OP_CLOSE, pl)); } catch {}
        setTimeout(() => { kill(); }, 500);
        console.log(`[ws] дубликат ${their} → close(1008), реестр не изменён`);
        return; // реестр не трогаем: старая живая запись остаётся
      }
      const peer = new PeerSocket(socket, head);
      peer.self = selfUrl;
      peer.theirUrl = their;
      peer.ip = effectivePeerIp(req);
      if (process.env.AGT_WS_DEBUG) {
        socket.on('data', (c) => console.log(`[ws raw srv] ${c.length}B ${c.toString('hex').slice(0, 28)}...`));
      }
      this.peers.add(peer);
      this.byTheir.set(their, peer);
      peer.onClose = () => {
        // аккуратная чистка: удаляем только СВОЮ запись (анонсы клонов не выкидывают живую)
        if (this.byTheir.get(their) === peer) this.byTheir.delete(their);
        this.peers.delete(peer);
      };
      peer.onMessage = (txt) => this._onIncoming(peer, txt, { onBlock, onTx, onPeers });
      if (onPeer) onPeer(peer);
      } catch (e) { try { socket.destroy(); } catch {} }
    });
  }
  broadcast(obj, exclude) {
    const txt = JSON.stringify(obj);
    for (const p of this.peers) {
      if (p === exclude) continue;
      p.send(txt);
    }
    return this.peers.size;
  }
  count() { return this.peers.size; }
  // Сторож живости: полуоткрытый сокет (пир перезапустился, FIN через прокси не дошёл)
  // навсегда остаётся writable → запись в byTheir живёт вечно и все ре-подключения
  // пира получают close(1008) «дубликат». Замолчавших вытесняем принудительно.
  sweepSilent(now = Date.now()) {
    let n = 0;
    for (const p of [...this.peers]) {
      if (!isSilent(p, now)) continue;
      n++;
      console.log(`[ws] таймаут pong ${p.theirUrl || 'anon'}: ${now - (p.lastSeen || 0)}мс без фреймов → close, запись вытеснена`);
      try { p.close(); } catch {}
      setTimeout(() => { try { p.socket.destroy(); } catch {} }, 1_000);
    }
    return n;
  }

  // AGIP-53: в реестре не должно быть «полузакрытых» записей: сокет закрыт/уничтожен
  // или пир молчит дольше WS_IDLE_MS — такой пир не пир. Раньше roster() и stats()
  // считали всё, что лежит в this.peers, до следующего sweepSilent (до 10 с + окно 60 с).
  _livePeers(now = Date.now()) {
    const out = [];
    for (const p of [...this.peers]) {
      const dead = !p || p.closed || !p.socket || p.socket.destroyed || !p.socket.writable;
      if (dead) { this.peers.delete(p); if (p && this.byTheir.get(p.theirUrl) === p) this.byTheir.delete(p.theirUrl); continue; }
      if (isSilent(p, now)) continue; // молчащего не считаем, его добьёт sweepSilent
      out.push(p);
    }
    return out;
  }
  roster() {
    const now = Date.now();
    return this._livePeers(now).map(p => ({
      theirUrl: p.theirUrl,
      // направление — только по факту: isClient = мы дозвонились (out), иначе входящий (in).
      // Раньше считали по p.self, а там лежит наш собственный URL — всегда truthy,
      // поэтому все пиры фальшиво становились «out» и счётчики не сходились с stats().
      direction: p.isClient ? 'out' : 'in',
      self: p.self || false,
      lastSeenAgeMs: now - (p.lastSeen || 0),
      // AGIP-53: полезность канала — отдельно от его живости. Пиру, который только
      // пингует, нечего дать счётчику «активных»; присылающий блоки — active.
      usefulAgeMs: p.lastUsefulAt ? now - p.lastUsefulAt : null,
    }));
  }
  stats() {
    // ETAP1/FR-P2P-05/07: peer_count/inbound/outbound + подсети /24 (eclipse-детектор)
    const live = this._livePeers();
    let outbound = 0;
    const ips44 = [];
    for (const p of live) {
      if (p.isClient) outbound++;
      const ra = p.ip || (p.socket && p.socket.remoteAddress ? p.socket.remoteAddress : null);
      if (ra) {
        const ip4 = String(ra).replace(/^::ffff:/, '');
        if (/^\d+\.\d+\.\d+\.\d+$/.test(ip4)) ips44.push(ip4.split('.').slice(0, 3).join('.'));
      }
    }
    const subnets = [...new Set(ips44)];
    const withIp = live.map(p => p.ip || p.socket?.remoteAddress).filter(Boolean).length;
    return { peer_count: live.length, inbound: live.length - outbound, outbound, withIp,
      subnets, subnetsOk: subnets.length >= 2,
      note: 'subnetsOk=false, если все пиры в одной /24 — eclipse-предупреждение (одиночный хост)' };
  }

  // приём upstream: дубликаты отсекаются на уровне наших данных
  _onIncoming(peer, txt, handlers) {
    // ETAP1/FR-P2P-06: 100 msg/s на peer, превышение = disconnect (флуд-щит)
    const rateCap = Number(process.env.AGT_WS_MSG_RATE || 100);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!peer._rateWin || peer._rateWin.sec !== nowSec) peer._rateWin = { sec: nowSec, n: 0 };
    peer._rateWin.n++;
    if (peer._rateWin.n > rateCap) {
      console.log(`[ws] rate-limit ${peer.theirUrl || 'anon'}: ${peer._rateWin.n} msg/s > ${rateCap} → disconnect`);
      try { peer.close(); } catch {}
      return;
    }
    let msg = null;
    try { msg = JSON.parse(txt); } catch { return; }
    if (process.env.AGT_WS_DEBUG) console.log(`[wsHub] in: ${String(txt).slice(0, 80)}`);
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'inv-block' || msg.type === 'inv-tx') peer.lastUsefulAt = Date.now();
    if (msg.type === 'ping') { peer.sendJson({ type: 'pong', ts: Date.now() }); return; }
    if (msg.type === 'pong') return;
    if (msg.type === 'inv-block' && handlers.onBlock) { handlers.onBlock(msg, peer); return; }
    if (msg.type === 'inv-tx' && handlers.onTx) { handlers.onTx(msg, peer); return; }
    if (msg.type === 'peers' && handlers.onPeers) { handlers.onPeers(msg.list || [], peer); return; }
  }
}
