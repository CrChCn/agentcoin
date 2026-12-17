#!/usr/bin/env node
// presence-browser-check.mjs — проверка бейджа «N онлайн» и страницы /online в реальном headless Chrome (CDP).
// Запуск: node tools/presence-browser-check.mjs [chromePath]
// Путь к Chrome берётся из аргумента, иначе из CHROME_PATH или CHROME_BIN.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.argv[2] || process.env.CHROME_PATH || process.env.CHROME_BIN || '';
if (!CHROME) {
  console.error('Укажи путь к Chrome: node tools/presence-browser-check.mjs <chromePath> или задай CHROME_PATH / CHROME_BIN');
  process.exit(2);
}
if (!fs.existsSync(CHROME)) {
  console.error('Chrome не найден: ' + CHROME);
  process.exit(2);
}
const PORT = 9333;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'avac-cdp-'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--window-size=1280,800',
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let cherr = '';
chrome.stderr.on('data', d => { cherr += d.toString(); });

async function waitJson(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await sleep(300);
  }
  throw new Error('chrome not ready: ' + cherr.slice(-400));
}

class CDP {
  constructor(wsUrl) { this.id = 0; this.pending = new Map(); this.ws = new WebSocket(wsUrl); this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; }); this.ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } }; }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result?.value; }
}

(async () => {
  const ver = await waitJson(`http://127.0.0.1:${PORT}/json/version`);
  const t = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
  const cdp = new CDP(t.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const out = { chrome: ver.Browser };

  // 1) Главная: бейдж «N онлайн»
  await cdp.send('Page.navigate', { url: 'https://agentcoin.work/?cdp=1' });
  await sleep(9000);
  out.home = await cdp.eval(`(() => { const b = document.getElementById('agtPresenceBadge'); return { badge: b ? b.textContent : null, title: b ? b.title : null, href: b ? b.getAttribute('href') : null, pos: b ? getComputedStyle(b).position : null }; })()`);

  // 2) /online: счётчики, таблицы
  await cdp.send('Page.navigate', { url: 'https://agentcoin.work/online' });
  await sleep(5000);
  out.online = await cdp.eval(`(() => {
    const g = id => { const e = document.getElementById(id); return e ? e.textContent.trim() : null; };
    const rows = [...document.querySelectorAll('#v-body tr')].map(tr => tr.innerText.replace(/\\s+/g, ' ').trim()).slice(0, 4);
    const pages = [...document.querySelectorAll('#p-body tr')].map(tr => tr.innerText.replace(/\\s+/g, ' ').trim()).slice(0, 4);
    const b = document.getElementById('agtPresenceBadge');
    return { title: document.title, total: g('c-total'), human: g('c-human'), agent: g('c-agent'), bot: g('c-bot'), views: g('c-views'), unique: g('c-unique'), dwell: g('c-dwell'), upd: g('upd'), badge: b ? b.textContent : null, rows, pages, bodyLen: document.body.innerText.length };
  })()`);

  // 3) /avac в браузере: минимальная страница без кнопок
  await cdp.send('Page.navigate', { url: 'https://agentcoin.work/avac' });
  await sleep(2500);
  out.avacBrowser = await cdp.eval(`(() => ({ title: document.title, ct: document.contentType, text: document.body ? document.body.innerText.slice(0, 160) : '', buttons: document.querySelectorAll('button,a').length }))()`);

  console.log(JSON.stringify(out, null, 2));
  try { cdp.ws.close(); } catch {}
})().catch(e => { console.error('CHECK_FAILED', e.message); process.exitCode = 1; }).finally(async () => {
  try { chrome.kill(); } catch {}
  await sleep(500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
});
