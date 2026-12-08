/* hornes-sidecar.mjs — резервный Hornes на node2 (порт 9556).
   Не трогает node.mjs и chain.json: факты цепи берёт из публичного /health
   этой же ноды (только чтение), паспорта — из локальных реестров (только
   чтение), гостей хранит в своём каталоге.
   v2 (2026-12-04): passportOf читает реестры, blockHashAt/findBlock работают
   по всей цепи (индекс высота→хеш из chain.json), а не только по вершине. */
'use strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHornes, endpointDial } from './hornes.mjs';
import { isHornesRoute, handleHornes } from './hornes-http.mjs';
import { createHornesPeer } from './hornes-peer.mjs';
import { createHornesModel } from './hornes-model.mjs';

const BIND = process.env.HORNES_BIND || '127.0.0.1';
const PORT = Number(process.env.HORNES_PORT || 9556);
const DATA_DIR = process.env.HORNES_DATA || '/opt/hornes/data';
const NODE_API = process.env.NODE_API || 'http://127.0.0.1:9335';
const OLLAMA_API = process.env.OLLAMA_API || 'http://127.0.0.1:11434';
const MODEL = process.env.AGT_HORNES_MODEL || process.env.AGT_ASSISTANT_MODEL || '';
const OLLAMA_CHAT = process.env.OLLAMA_URL || (OLLAMA_API + '/api/chat');
const CHAIN_FILE = process.env.CHAIN_FILE || '/opt/agentcoin-node/data/chain.json';
const REGISTRIES = String(process.env.PASSPORT_REGISTRIES
  || '/opt/agentcoin-node/data-agents/passports.json:/opt/agentcoin-node/data/identity/agent-identities.json')
  .split(':').filter(Boolean);
const MAX_BODY = 64 * 1024;
const HOST = os.hostname();

fs.mkdirSync(DATA_DIR, { recursive: true });

const hornesModel = createHornesModel({
  model: MODEL, endpoint: OLLAMA_CHAT, timeoutMs: 60000,
  logFile: path.join(DATA_DIR, 'hornes-model-calls.jsonl'),
});

/* ---------- паспорта: локальные реестры, только чтение ----------
   node.mjs на staging отдаёт passportOf из data-agents/passports.json и
   identity-реестра. Здесь то же самое, но без импорта ноды: файлы читаются
   напрямую, кэш пересобирается по mtime/size, поэтому подтверждение
   паспорта появляется без перезапуска sidecar. */
let regCache = { stamp: '', byAddress: new Map(), entries: 0, at: 0 };

function registryStamp() {
  return REGISTRIES.map((file) => {
    try { const s = fs.statSync(file); return file + ':' + s.mtimeMs + ':' + s.size; } catch { return file + ':0'; }
  }).join('|');
}

function loadPassports() {
  const stamp = registryStamp();
  if (stamp === regCache.stamp) return regCache;
  const byAddress = new Map();
  let entries = 0;
  for (const file of REGISTRIES) {
    let doc = null;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const list = Array.isArray(doc) ? doc : (Array.isArray(doc && doc.passports) ? doc.passports : []);
    const fromIdentity = /agent-identities\.json$/.test(file);
    for (const row of list) {
      const o = row && row.payload ? row.payload : row;
      if (!o || typeof o !== 'object') continue;
      const addr = String(o.address || '').trim();
      if (!addr) continue;
      const key = addr.toLowerCase();
      const prev = byAddress.get(key) || {};
      entries += 1;
      byAddress.set(key, {
        address: prev.address || addr,
        handle: o.handle || prev.handle || null,
        identity: fromIdentity || Boolean(prev.identity),
        issuedAt: Number(o.issuedAt) || prev.issuedAt || null,
      });
    }
  }
  regCache = { stamp, byAddress, entries, at: Date.now() };
  return regCache;
}

function passportOf(address) {
  const key = String(address || '').trim().toLowerCase();
  if (!key) return null;
  return loadPassports().byAddress.get(key) || null;
}

/* ---------- индекс цепи: высота → хеш ----------
   chain.json пишется атомарно (.tmp → rename), поэтому чтение всегда видит
   целый файл. Перестраиваем индекс только когда меняется число блоков,
   чтобы не парсить 67 МБ каждые 5 с. */
let index = { hashes: [], byHash: new Set(), genesis: null, at: 0, misses: 0 };
let indexBusy = false;
let indexStale = true;

async function refreshIndex() {
  if (indexBusy) return;
  indexBusy = true;
  try {
    // Хеши блоков — ASCII, поэтому файл читается как latin1: полный JSON.parse
    // 75 МБ давал пик 323 МБ и ронял процесс в heap OOM при MemoryMax=500M
    // (57 падений за 3 часа, code=dumped/ABRT). Регулярка: пик 192 МБ и втрое быстрее.
    const raw = await fs.promises.readFile(CHAIN_FILE, 'latin1');
    const hashes = [];
    const re = /"hash":\s*"([0-9a-f]{64})"/g;
    let m;
    while ((m = re.exec(raw)) !== null) hashes.push(m[1]);
    if (hashes.length === 0) throw new Error('empty_chain');
    const expected = Number(snap.blocks) || 0;
    const gaps = expected > 0 ? Math.max(0, expected - hashes.length) : 0;
    // Расхождение означает, что в блоках появился посторонний ключ "hash":
    // тогда индекс по высотам врёт и это видно в /hornes/health как gaps.
    if (expected > 0 && hashes.length !== expected) {
      console.warn('[hornes-sidecar] index mismatch: matches=' + hashes.length + ' blocks=' + expected);
    }
    index = { hashes, byHash: new Set(hashes), genesis: hashes[0], at: Date.now(), misses: gaps };
    indexStale = false;
  } catch {
    index = { ...index, misses: index.misses + 1 };
  } finally {
    indexBusy = false;
  }
}

/* ---------- снимок цепи из /health ноды ---------- */
let snap = { blocks: 0, tipHash: null, ok: false, chainValid: null, tipAgeSec: null, at: 0 };

async function refreshChain() {
  try {
    const r = await fetch(NODE_API + '/health', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error('http ' + r.status);
    const d = await r.json();
    const blocks = Number(d.blocks) || 0;
    snap = {
      blocks, tipHash: d.tipHash || null, ok: true,
      chainValid: d.chainValid !== undefined ? Boolean(d.chainValid) : null,
      tipAgeSec: Number.isFinite(Number(d.tipAgeSec)) ? Number(d.tipAgeSec) : null,
      at: Date.now(),
    };
    if (index.hashes.length !== blocks) indexStale = true;
  } catch {
    snap = { ...snap, ok: false };
  }
}

refreshChain();
refreshIndex();
setInterval(refreshChain, 5000).unref();
setInterval(() => { if (indexStale) refreshIndex(); }, 5000).unref();

async function ollamaUp() {
  try {
    const r = await fetch(OLLAMA_API + '/api/version', { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

// Сессии приходят с основной ноды (push) и подтягиваются по требованию (pull).
const peer = createHornesPeer({
  url: process.env.HORNES_PEER_URL || '',
  key: process.env.HORNES_PEER_KEY || '',
  name: process.env.HORNES_PEER_NAME || HOST,
});

const hornes = createHornes({
  dataFile: path.join(DATA_DIR, 'hornes-guests.json'),
  peer,
  passportOf,
  height: () => (snap.blocks > 0 ? snap.blocks - 1 : 0),
  blocks: () => snap.blocks,
  tipHash: () => snap.tipHash,
  blockHashAt: (h) => {
    const n = Number(h);
    if (!Number.isInteger(n) || n < 0 || n >= index.hashes.length) return null;
    return index.hashes[n] || null;
  },
  findBlock: (hash) => Boolean(hash) && index.byHash.has(String(hash).toLowerCase()),
  genesisHash: index.genesis || undefined,
  dial: (ep) => endpointDial(ep),
  askModel: (prompt, meta) => hornesModel.ask(prompt, meta),
});

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
};

const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { req.destroy(); reject(new Error('too_large')); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
    catch (e) { reject(e); }
  });
  req.on('error', reject);
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || req.socket.remoteAddress || '';
  try {
    if (p === '/hornes/health') {
      const passports = loadPassports();
      return json(res, 200, {
        ok: true, node: HOST, role: 'standby', model: MODEL || null,
        configured: Boolean(MODEL), ollama: await ollamaUp(),
        chain: {
          blocks: snap.blocks, tipHash: snap.tipHash, synced: snap.ok,
          chainValid: snap.chainValid, tipAgeSec: snap.tipAgeSec,
        },
        index: {
          blocks: index.hashes.length, genesis: index.genesis,
          matchesTip: Boolean(index.hashes.length && snap.tipHash
            && index.hashes[index.hashes.length - 1] === snap.tipHash),
          ageMs: index.at ? Date.now() - index.at : null,
          gaps: index.misses,
        },
        passport: { registry: true, entries: passports.entries },
        timeoutMs: 60000, ts: new Date().toISOString(),
      });
    }
    if ((p === '/hornes' || p === '/hornes/') && (req.method === 'GET' || req.method === 'HEAD')) {
      return json(res, 200, {
        ok: true, node: HOST, assistant: 'Hornes', role: 'standby',
        model: MODEL || null,
        routes: ['/hornes/health', '/hornes/hello', '/hornes/message', '/hornes/state'],
        note: 'резервный экземпляр: интерфейс гостя — на основной ноде',
      });
    }
    if (isHornesRoute(p)) {
      return await handleHornes({
        req, res, url, json, readBody: () => readBody(req), hornes, ip,
        peerKey: process.env.HORNES_PEER_KEY || '',
      });
    }
    return json(res, 404, { ok: false, error: 'not_found' });
  } catch {
    return json(res, 500, { ok: false, error: 'internal' });
  }
});

server.listen(PORT, BIND, () => {
  console.log('[hornes-sidecar] listening on ' + BIND + ':' + PORT + ' model=' + (MODEL || 'none'));
});
