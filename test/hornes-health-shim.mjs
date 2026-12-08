/* Гейтвей считает апстрим живым по 200 от /hornes/health, поэтому шим обязан
   отдавать 503, когда модель не отвечает: иначе трафик не уходит на резерв. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SHIM = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'hornes-health-shim.mjs');

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function listenNoHandler() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

const portOf = (srv) => srv.address().port;

async function freePort() {
  const srv = await listenNoHandler();
  const port = portOf(srv);
  await new Promise((r) => srv.close(r));
  return port;
}

async function startShim({ nodePort, ollamaPort }) {
  const port = await freePort();
  const child = spawn(process.execPath, [SHIM], {
    env: {
      ...process.env,
      SHIM_PORT: String(port),
      SHIM_BIND: '127.0.0.1',
      NODE_API: 'http://127.0.0.1:' + nodePort,
      OLLAMA_API: 'http://127.0.0.1:' + ollamaPort,
      AGT_ASSISTANT_MODEL: 'qwen2.5:1.5b',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Ждём, пока шим начнёт слушать порт.
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/hornes/health', { signal: AbortSignal.timeout(500) });
      if (r.status) return { port, child };
    } catch { /* ещё не поднялся */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error('шим не поднялся');
}

test('shim: живая нода и живая модель — 200 с признаком ollama', async () => {
  const nodeSrv = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ blocks: 100, tipHash: 'ab', chainValid: true, tipAgeSec: 10 }));
  });
  const ollamaSrv = await listen((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"version":"0.40.21"}'); });
  const { port, child } = await startShim({ nodePort: portOf(nodeSrv), ollamaPort: portOf(ollamaSrv) });
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/hornes/health');
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.ollama, true);
    assert.equal(body.chain.blocks, 100);
  } finally {
    child.kill();
    nodeSrv.close(); ollamaSrv.close();
  }
});

test('shim: модель упала — 503 model_unavailable, чтобы гейтвей ушёл на резерв', async () => {
  const nodeSrv = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ blocks: 100, chainValid: true }));
  });
  const deadOllama = await listenNoHandler();
  const ollamaPort = portOf(deadOllama);
  await new Promise((r) => deadOllama.close(r));
  const { port, child } = await startShim({ nodePort: portOf(nodeSrv), ollamaPort });
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/hornes/health');
    const body = await r.json();
    assert.equal(r.status, 503);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'model_unavailable');
    assert.equal(body.ollama, false);
  } finally {
    child.kill();
    nodeSrv.close();
  }
});

test('shim: нода недоступна — 503 node_unreachable', async () => {
  const deadNode = await listenNoHandler();
  const nodePort = portOf(deadNode);
  await new Promise((r) => deadNode.close(r));
  const ollamaSrv = await listen((req, res) => { res.writeHead(200); res.end('{}'); });
  const { port, child } = await startShim({ nodePort, ollamaPort: portOf(ollamaSrv) });
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/hornes/health');
    const body = await r.json();
    assert.equal(r.status, 503);
    assert.equal(body.error, 'node_unreachable');
  } finally {
    child.kill();
    ollamaSrv.close();
  }
});
