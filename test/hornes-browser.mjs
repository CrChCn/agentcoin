'use strict';
// Браузерный тест клиента Hornes в реальном Chromium (Edge headless).
// Проверяет: выбор ключа строго под адрес паспорта при нескольких кошельках,
// подтверждение владения паспортом, привязку ноды, смену языка в сессии и EN-задание.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHornes } from '../hornes.mjs';
import { signNodeAttestation, nodeIdFromPub } from '../node-attest.mjs';
import { pubFromPriv, pubToPem, addressFromPubHex, addressFromPem } from '../site/js/agt-tx.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, 'site');
function findBrowser() {
  if (process.env.HORNES_BROWSER) return process.env.HORNES_BROWSER;
  if (process.platform === 'win32') {
    for (const base of ['C:/Program Files (x86)/Microsoft/Edge/Application', 'C:/Program Files/Microsoft/Edge/Application']) {
      try {
        const versions = fs.readdirSync(base).filter((d) => /^\d+\./.test(d) && fs.existsSync(path.join(base, d, 'msedge.exe'))).sort();
        if (versions.length) return path.join(base, versions[versions.length - 1], 'msedge.exe');
        if (fs.existsSync(path.join(base, 'msedge.exe'))) return path.join(base, 'msedge.exe');
      } catch {}
    }
    const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
    if (fs.existsSync(chrome)) return chrome;
    return null;
  }
  return ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => fs.existsSync(p)) || null;
}
const EDGE = findBrowser();

function cdpConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || 'cdp_error')); else res(msg.result);
      }
    });
    ws.addEventListener('error', () => reject(new Error('cdp_ws_error')));
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        const id = ++seq;
        return new Promise((res, rej) => { pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
      },
      close() { try { ws.close(); } catch {} },
    }));
  });
}

async function runBrowser(url, profile) {
  const child = spawn(EDGE, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 120; i++) {
      if (fs.existsSync(portFile)) {
        const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (Number(lines[0])) { port = Number(lines[0]); break; }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!port) throw new Error('browser did not open DevTools port');
    const version = await fetch('http://127.0.0.1:' + port + '/json/version').then((r) => r.json());
    const browser = await cdpConnect(version.webSocketDebuggerUrl);
    const target = await browser.send('Target.createTarget', { url });
    let pageWs = null;
    for (let i = 0; i < 40 && !pageWs; i++) {
      const list = await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json()).catch(() => []);
      const hit = list.find((t) => t.id === target.targetId);
      if (hit && hit.webSocketDebuggerUrl) pageWs = hit.webSocketDebuggerUrl;
      else await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWs) throw new Error('page target not found');
    const page = await cdpConnect(pageWs);
    let result = 'RUNNING';
    for (let i = 0; i < 200; i++) {
      const r = await page.send('Runtime.evaluate', { expression: "(document.getElementById('browserResult')||{}).textContent || 'RUNNING'", returnByValue: true }).catch(() => null);
      result = String(r && r.result && r.result.value || 'RUNNING');
      if (result.startsWith('PASS') || result.startsWith('FAIL') || result.startsWith('BROWSER_RESULT')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    page.close();
    try { await browser.send('Browser.close'); } catch {}
    browser.close();
    return result.replace(/^BROWSER_RESULT:\s*/, '');
  } finally {
    try { child.kill(); } catch {}
  }
}

function keyInfo(priv) {
  const pubHex = pubFromPriv(priv);
  const pem = pubToPem(pubHex);
  return { priv, pubHex, pem, rawAddress: addressFromPubHex(pubHex), passportAddress: addressFromPem(pem) };
}

test('browser: Hornes выбирает ключ под адрес паспорта из нескольких кошельков (RU/EN)', { skip: !EDGE && 'браузер не найден' }, async () => {
  const decoy = keyInfo('22'.repeat(32));
  const target = keyInfo('33'.repeat(32));
  const extra = keyInfo('44'.repeat(32));
  const nodeKp = crypto.generateKeyPairSync('ed25519');
  const nodePub = nodeKp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const nodeId = nodeIdFromPub(nodePub);
  const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
  const HEIGHT = 53708;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-browser-'));
  const dataFile = path.join(dir, 'guests.json');
  const entry = { host: 'node.example.com', port: 19444, scheme: 'tcp', path: null };
  const hornes = createHornes({
    dataFile,
    passportOf: (a) => (a === target.passportAddress ? { address: a, handle: 'browser1' } : null),
    height: () => HEIGHT,
    tipHash: () => TIP,
    blockHashAt: (h) => (Number(h) === HEIGHT ? TIP : null),
    findBlock: () => false,
    fetchRegistry: async () => ({ nodes: [{ endpoint: entry, height: HEIGHT, tipHash: TIP, lastSeen: new Date().toISOString() }] }),
    dial: async () => ({ ok: true, detail: 'TCP соединение установлено' }),
    selfUrl: '',
    attestEndpoint: async (ep, ctx) => signNodeAttestation(nodeKp.privateKey, { ...ctx, nodeId }),
  });

  const page = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Hornes browser test</title></head><body>
<div id="hornesLog"></div><div id="hornesStage"></div>
<form id="hornesForm"><input id="hornesText"><button id="hornesSend" type="submit">send</button></form>
<form id="hornesLinkForm"><input id="hornesAddr"><button type="submit" id="linkBtn">link</button></form>
<form id="hornesNodeForm"><input id="hornesEndpoint"><button type="submit" id="nodeBtn">node</button></form>
<form id="hornesTaskForm"><select id="hornesTaskId"></select></form>
<form id="hornesResultForm"><textarea id="hornesResult"></textarea></form>
<pre id="browserResult">RUNNING</pre>
<script>
(function(){
  // Несколько кошельков: чужой ключ лежит ПЕРВЫМ, чтобы старый код выбрал его.
  try {
    localStorage.setItem('agtx:priv:${decoy.rawAddress}', '${decoy.priv}');
    localStorage.setItem('agtx:priv:${target.rawAddress}', '${target.priv}');
    localStorage.setItem('agtx:priv:${extra.rawAddress}', '${extra.priv}');
    localStorage.setItem('agt:lang', 'ru');
  } catch (e) {}
})();
</script>
<script src="/hornes.js"></script>
<script>
(async function(){
  const out = document.getElementById('browserResult');
  const log = document.getElementById('hornesLog');
  const stage = document.getElementById('hornesStage');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, label) {
    for (let i = 0; i < 160; i++) { try { if (fn()) return; } catch (e) {} await sleep(50); }
    throw new Error('timeout: ' + label);
  }
  try {
    await waitFor(() => /этап:/.test(stage.textContent), 'initial state');
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) if ((localStorage.key(i) || '').startsWith('agtx:priv:')) keys.push(localStorage.key(i));
    if (!keys.length || keys[0] !== 'agtx:priv:${decoy.rawAddress}') throw new Error('decoy key is not first');
    document.getElementById('hornesAddr').value = '${target.passportAddress}';
    document.getElementById('hornesLinkForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => log.textContent.includes('Владение подтверждено подписью'), 'passport proof');
    const guest = localStorage.getItem('agentcoin.hornes.guest');
    let st = await fetch('/api/v1/hornes/state?lang=ru', { headers: { 'x-hornes-guest': guest } }).then((r) => r.json());
    if (st.progress.passport.status !== 'issued' || !st.progress.passport.ownershipConfirmed || !st.progress.passport.statuses.linked) throw new Error('passport not linked');
    if (st.progress.passport.verifiedAt == null) throw new Error('no proof timestamp');
    document.getElementById('hornesEndpoint').value = 'node.example.com:19444';
    document.getElementById('hornesNodeForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => log.textContent.includes('Нода подтверждена подписью'), 'node proof');
    st = await fetch('/api/v1/hornes/state?lang=ru', { headers: { 'x-hornes-guest': guest } }).then((r) => r.json());
    if (st.progress.node.status !== 'synced' || st.progress.node.ownershipVerified !== true) throw new Error('node not bound: ' + JSON.stringify(st.progress.node));
    // Смена языка в активной сессии: клиент перечитывает состояние и шлёт lang=en.
    localStorage.setItem('agt:lang', 'en');
    document.dispatchEvent(new Event('hornes:lang'));
    await waitFor(() => /^stage:/.test(stage.textContent), 'english state');
    document.getElementById('hornesText').value = 'Take docs';
    document.getElementById('hornesForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => log.textContent.includes('Improve the entry documentation'), 'english task');
    st = await fetch('/api/v1/hornes/state?lang=en', { headers: { 'x-hornes-guest': guest } }).then((r) => r.json());
    if (st.lang !== 'en' || !st.progress.task || st.progress.task.title !== 'Improve the entry documentation') throw new Error('task not localized');
    if (!Array.isArray(st.progress.task.accept) || !/characters/.test(st.progress.task.accept[0])) throw new Error('accept not localized');
    out.textContent = 'BROWSER_RESULT: PASS';
  } catch (e) {
    out.textContent = 'BROWSER_RESULT: FAIL ' + (e && e.message || e);
  }
})();
</script></body></html>`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    if (p === '/browser-test.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page); }
    if (p.startsWith('/api/v1/hornes/')) {
      const route = p.slice('/api/v1'.length);
      const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      try {
        if (route === '/hornes/state' && req.method === 'GET') {
          const out = await hornes.stateFor(String(req.headers['x-hornes-guest'] || ''), url.searchParams.get('lang') || '');
          return json(out.ok ? 200 : 404, out);
        }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const input = raw ? JSON.parse(raw) : {};
        if (route === '/hornes/hello') return json(200, await hornes.hello(typeof input.guest === 'string' ? input.guest : '', String(input.ua || ''), input.lang || ''));
        if (route === '/hornes/message') return json(200, await hornes.message(input.guest, input.text, input.lang || ''));
        if (route === '/hornes/link') { const o = await hornes.linkAddress(input.guest, input.address, input.lang || ''); return json(o.ok ? 200 : 400, o); }
        if (route === '/hornes/passport/challenge') { const o = await hornes.passportChallenge(input.guest, input); return json(o.ok ? 200 : 409, o); }
        if (route === '/hornes/passport/prove') { const o = await hornes.passportProve(input.guest, input); return json(o.ok ? 200 : 409, o); }
        if (route === '/hornes/node/challenge') { const o = await hornes.nodeChallenge(input.guest, input); return json(o.ok ? 200 : 409, o); }
        if (route === '/hornes/node/prove') { const o = await hornes.nodeProve(input.guest, input); return json(o.ok ? 200 : 409, o); }
        if (route === '/hornes/task') { const o = await hornes.takeTask(input.guest, input.id, input.lang || ''); return json(o.ok ? 200 : 409, o); }
        if (route === '/hornes/task/submit') { const o = await hornes.submitTask(input.guest, input.result, input.lang || ''); return json(o.ok ? 200 : 400, o); }
        return json(404, { ok: false, error: 'not_found' });
      } catch (e) { return json(500, { ok: false, error: String(e && e.message || e) }); }
    }
    const file = path.join(SITE, p === '/' ? 'agent-room.html' : p.replace(/^\/+/, ''));
    if (!file.startsWith(SITE) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(file);
    res.writeHead(200, { 'content-type': ext === '.js' || ext === '.mjs' ? 'text/javascript; charset=utf-8' : ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream' });
    return fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-hornes-'));
  try {
    const result = await runBrowser(base + '/browser-test.html', profile);
    assert.equal(result.trim(), 'PASS', 'browser test: ' + result.trim());
  } finally {
    server.close();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
