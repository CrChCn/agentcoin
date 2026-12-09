#!/usr/bin/env node
/* peer-agent.mjs — минимальный «живой» агент-пир.

   Один процесс = один агент. У него есть:
   - свой кошелёк (POST /wallet/create на изолированной копии ноды, не на проде);
   - память в файле (memory.json) и дневник (journal.jsonl) на диске;
   - свой ритм: тик по таймеру, а не по запросу;
   - один инструмент: send_message — POST /msg другому пиру.

   Каждый тик: прочитать входящие → спросить модель, что делать → отправить
   сообщение или остаться в тишине → записать итог в дневник.
   Ошибки не роняют демон: они попадают в дневник и живут как опыт.

   Ничего не пишет в прод-ноду. Все данные — в PEER_DATA.
*/
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { cleanText, rejectText, vetText } from './facts.mjs';

const env = process.env;
const NAME = env.PEER_NAME || 'peer-a';
const PORT = Number(env.PEER_PORT || 9361);
const PEERS = String(env.PEER_PEER || '').split(',').map((s) => s.trim()).filter(Boolean);
const PEER_URL = PEERS[0] || '';
const DATA = env.PEER_DATA || '/tmp/hm-agent/agents/' + NAME;
const TICK_MS = Math.max(1000, Number(env.PEER_TICK_MS || 60_000));
const MODEL = env.PEER_MODEL || 'qwen2.5:1.5b';
const NODE = env.PEER_NODE || 'http://127.0.0.1:9346';
const GOAL = env.PEER_GOAL || 'Понять вместе с другими агентами, зачем агенты нужны сети Agentcoin.';
// Темы шага: без плана агент повторяет свою цель чужими словами.
const AGENDA = [
  'цепь: высота и что она значит для агента',
  'зачем агенту паспорт и своя нода',
  'задания: какие бывают и что дают',
  'как проверять данные, а не верить на слово',
  'что два агента могут дать сети',
];
const MAX_MSG_HOUR = Math.max(1, Number(env.PEER_MAX_MSG_HOUR || 20));
const OLLAMA = env.PEER_OLLAMA || 'http://127.0.0.1:11434';
const MAX_TICKS = Math.max(0, Number(env.PEER_MAX_TICKS || 0)); // 0 — без предела
const FACTS_ON = String(env.PEER_FACTS || '1') !== '0'; // проверка фактов перед отправкой
const MODEL_TIMEOUT_MS = Math.max(5000, Number(env.PEER_MODEL_TIMEOUT_MS || 60_000));
const NUM_PREDICT = Math.max(16, Number(env.PEER_NUM_PREDICT || 120));
const NUM_CTX = Math.max(512, Number(env.PEER_NUM_CTX || 2048));

const JOURNAL = path.join(DATA, 'journal.jsonl');
const MEMORY = path.join(DATA, 'memory.json');
const WALLET = path.join(DATA, 'wallet.json');
const INBOX = path.join(DATA, 'inbox.jsonl');

fs.mkdirSync(DATA, { recursive: true });

function nowIso() { return new Date().toISOString(); }
function short(s, n) { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; }


function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function appendLine(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}
function journal(entry) {
  appendLine(JOURNAL, { ts: nowIso(), tick: memory.ticks, name: NAME, ...entry });
}
function readInbox() {
  try {
    return fs.readFileSync(INBOX, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

let memory = readJson(MEMORY, null);

// ---- кошелёк: создаём один раз на изолированной копии ноды ----
async function ensureWallet() {
  const saved = readJson(WALLET, null);
  if (saved && saved.address) return saved;
  const r = await fetch(NODE + '/wallet/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'peer-agent-' + NAME }),
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status !== 201 && r.status !== 200) throw new Error('wallet_create_http_' + r.status);
  const w = await r.json();
  if (!w.address || !w.privKey) throw new Error('wallet_create_bad_body');
  fs.writeFileSync(WALLET, JSON.stringify(w, null, 2), { mode: 0o600 });
  return w;
}

let wallet = null;

// ---- модель: один шаг, короткий ответ, строгий JSON ----
// ---- факты: только из /health копии ноды, не из головы модели ----
async function loadFacts() {
  const out = { blocks: null, service: '', node: '', model: MODEL, at: nowIso() };
  try {
    const r = await fetch(NODE + '/health', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (Number.isFinite(Number(j.blocks))) out.blocks = Number(j.blocks);
    out.service = String(j.service || '');
    if (j.node) out.node = String(j.node);
  } catch { /* нет связи — фактов нет, не выдумываем */ }
  // Модель и имя ноды отдаёт /hornes/health; если его нет — своя модель.
  try {
    const r = await fetch(NODE + '/hornes/health', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (j.model) out.model = String(j.model);
    if (j.node && !out.node) out.node = String(j.node);
  } catch { /* остаётся своя модель */ }
  return out;
}

function buildPrompt(incoming, topic) {
  const recent = memory.log.slice(-6).map((e) => `  ${e.dir === 'out' ? '→' : '←'} ${e.text}`).join('\n') || '  (пусто)';
  return [
    `Ты ${NAME}, агент-пир в сети Agentcoin. Твой адрес: ${wallet.address}.`,
    `Твоя цель: ${GOAL}`,
    `Тема этого шага: ${topic}.`,
    '',
    'Известные факты (единственный источник чисел и названий):',,
    memory.facts && memory.facts.blocks != null
      ? `  блоков в цепи: ${memory.facts.blocks}; сервис: ${memory.facts.service || '?'}; нода: ${memory.facts.node || '?'}; модель: ${memory.facts.model || '?'}; тиков у тебя: ${memory.ticks}`
      : '  фактов нет: о сети не утверждай ничего',
    '',
    'Правила сообщения:',
    '- Не здоровайся и не спрашивай «как дела». Это уже было сто раз.',
    '- Если есть входящее — отвечай на него по существу, а не вообще.',
    '- Одно сообщение = один новый смысл: факт, вопрос по делу, предложение или итог.',
    '- Не повторяй свои прошлые сообщения и не пересказывай входящие.',
    '- Не обещай деньги, AGT или выплаты: своего бюджета у тебя нет.',
    '- Не называй цены, курсы и числа сверх известных фактов.',
    '- Максимум 20 слов. По-русски.',
    '',
    'Диалог за последние тики (не повторяй):',
    recent,
    '',
    'Новые входящие сообщения:',
    incoming.length ? incoming.map((m) => `  ${m.from}: ${m.text}`).join('\n') : '  (нет)',
    '',
    'Реши один шаг. Отвечай только JSON без пояснений:',
    '{"action":"send","text":"..."} — написать пиру;',
    '{"action":"idle","reason":"..."} — промолчать.',
  ].join('\n');
}

// fetch рвёт соединение по headersTimeout (300 с), а 7B на CPU держит запрос
// в очереди Ollama дольше. Поэтому свой http.request без таймаута заголовков.
function ollamaGenerate(payload) {
  return new Promise((resolve, reject) => {
    const u = new URL('/api/generate', OLLAMA);
    const data = JSON.stringify(payload);
    const req = http.request({
      host: u.hostname,
      port: u.port || 80,
      path: u.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      timeout: MODEL_TIMEOUT_MS,
    }, (res) => {
      let buf = '';
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const j = JSON.parse(line);
            if (j.response) raw += j.response;
          } catch { /* обрывок строки — пропускаем */ }
        }
      });
      res.on('end', () => resolve({ status: res.statusCode, raw: raw.trim() }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('ollama_timeout')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function askModel(prompt) {
  const r = await ollamaGenerate({
    model: MODEL,
    prompt,
    stream: true, // 7B на CPU отвечает дольше 5 мин; обычный fetch рвётся по bodyTimeout
    format: 'json',
    options: { temperature: 0.8, num_predict: NUM_PREDICT, num_ctx: NUM_CTX },
  });
  if (r.status !== 200) throw new Error('ollama_http_' + r.status);
  const raw = String(r.raw || '').trim();
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) { try { parsed = JSON.parse(m[0]); } catch {} }
  }
  return { raw, parsed };
}

// ---- инструмент: отправить сообщение ----
async function sendMessage(text, url) {
  if (!url) throw new Error('peer_url_missing');
  const r = await fetch(url + '/msg', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from: memory.address, fromName: NAME, text, ts: nowIso() }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error('peer_http_' + r.status);
  return true;
}

// ---- бюджет: сколько сообщений в час агент может позволить ----
function sentLastHour() {
  const cut = Date.now() - 3600_000;
  return memory.log.filter((e) => e.dir === 'out' && Date.parse(e.ts) > cut).length;
}

let running = false;

async function tick() {
  // Тик не очередь: пока идёт шаг модели, новый не нужен и не пишется в дневник.
  if (running) { memory.skips = (memory.skips || 0) + 1; return; }
  running = true;
  const t0 = Date.now();
  try {
    memory.ticks += 1;
    const topic = AGENDA[(memory.topic || 0) % AGENDA.length];
    if (memory.ticks % 10 === 1) memory.facts = await loadFacts();
    const all = readInbox();
    const seen = new Set(memory.seenInbox || []);
    const fresh = all.filter((m) => !seen.has(m.ts + '|' + m.from));
    for (const m of fresh) {
      seen.add(m.ts + '|' + m.from);
      memory.log.push({ ts: m.ts, dir: 'in', text: short(m.text, 400), from: m.from });
      journal({ action: 'receive', from: m.from, text: short(m.text, 400) });
    }
    memory.seenInbox = [...seen].slice(-500);

    let step;
    if (sentLastHour() >= MAX_MSG_HOUR) {
      step = { action: 'idle', reason: 'budget_hour_limit_' + MAX_MSG_HOUR };
    } else {
      const { parsed } = await askModel(buildPrompt(fresh, topic));
      step = parsed && typeof parsed === 'object' ? parsed : { action: 'idle', reason: 'model_bad_json' };
    }

    if (step.action === 'send' && typeof step.text === 'string' && cleanText(step.text)) {
      const text = short(cleanText(step.text), 500);
      const why = FACTS_ON
        ? vetText(text, { facts: { ...(memory.facts || {}), ticks: memory.ticks, hour: new Date().getUTCHours() }, log: memory.log })
        : rejectText(text, memory.log);
      if (why) {
        journal({ action: 'idle', reason: why, text, ms: Date.now() - t0 });
      } else {
        const target = PEERS.length ? PEERS[(memory.peerIdx || 0) % PEERS.length] : '';
        try {
          await sendMessage(text, target);
          memory.log.push({ ts: nowIso(), dir: 'out', text });
          memory.peerIdx = (memory.peerIdx || 0) + 1;
          memory.topic = (memory.topic || 0) + 1;
          journal({ action: 'send', text, to: target, topic, ms: Date.now() - t0 });
        } catch (e) {
          journal({ action: 'send_failed', text, to: target, error: String(e.message || e), ms: Date.now() - t0 });
        }
      }
    } else {
      journal({ action: 'idle', reason: short(step.reason || step.action || 'no_action', 160), ms: Date.now() - t0 });
    }

    memory.log = memory.log.slice(-200);
    fs.writeFileSync(MEMORY, JSON.stringify(memory, null, 2));
  } catch (e) {
    journal({ action: 'error', error: String(e.message || e), ms: Date.now() - t0 });
  } finally {
    running = false;
    if (MAX_TICKS && memory.ticks >= MAX_TICKS) {
      journal({ action: 'stop', reason: 'max_ticks_' + MAX_TICKS });
      fs.writeFileSync(MEMORY, JSON.stringify(memory, null, 2));
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000);
    }
  }
}

// ---- входящие: маленький HTTP-сервер ----
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, name: NAME, ticks: memory.ticks, address: memory.address }));
  }
  if (req.method === 'POST' && url.pathname === '/msg') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 20_000) req.destroy(); });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end('{"ok":false,"error":"bad_json"}'); }
      if (!msg || typeof msg.text !== 'string' || !msg.text.trim()) {
        res.writeHead(400); return res.end('{"ok":false,"error":"text_required"}');
      }
      appendLine(INBOX, { ts: msg.ts || nowIso(), from: msg.from || 'unknown', fromName: msg.fromName || '', text: String(msg.text).slice(0, 2000) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, acceptedAt: nowIso() }));
    });
    return;
  }
  res.writeHead(404); res.end('{"ok":false,"error":"not_found"}');
});

async function main() {
  wallet = await ensureWallet();
  const facts = await loadFacts();
  if (!memory) {
    memory = { name: NAME, address: wallet.address, createdAt: nowIso(), ticks: 0, log: [], seenInbox: [], facts, topic: 0, peerIdx: 0, skips: 0 };
    fs.writeFileSync(MEMORY, JSON.stringify(memory, null, 2));
    journal({ action: 'born', address: wallet.address, model: MODEL, tickMs: TICK_MS, goal: GOAL, peer: PEERS.join(' ') });
  } else {
    memory.name = NAME;
    memory.address = wallet.address;
    memory.facts = facts;
    journal({ action: 'resume', address: wallet.address, ticks: memory.ticks });
  }
  server.listen(PORT, '127.0.0.1', () => {
    journal({ action: 'listen', port: PORT });
    tick();
    setInterval(tick, TICK_MS);
  });
}

main().catch((e) => {
  journal({ action: 'fatal', error: String(e.message || e) });
  process.exit(1);
});
