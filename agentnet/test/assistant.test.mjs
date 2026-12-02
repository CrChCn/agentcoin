'use strict';
// Помощник кабинета: вопрос принимается только с сессией кабинета этой ноды.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAssistantService, resolveAssistantModel } from '../src/assistant-service.mjs';

import { cleanupAll, makeNetworkId, startTestNode, tempDir } from './helpers.mjs';

after(cleanupAll);

// Модель в окружении не должна влиять на проверки «не настроено».
const savedModel = process.env.AGT_ASSISTANT_MODEL;
delete process.env.AGT_ASSISTANT_MODEL;
after(() => { if (savedModel !== undefined) process.env.AGT_ASSISTANT_MODEL = savedModel; });

function post(node, body, headers = {}) {
  return fetch(`http://127.0.0.1:${node.apiPort}/assistant/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('assistant: без сессии кабинета вопрос отклоняется', async () => {
  const node = await startTestNode({ networkId: makeNetworkId('asst') });
  try {
    const noToken = await post(node, { address: node.id, prompt: 'привет' });
    assert.equal(noToken.status, 401);
    assert.equal((await noToken.json()).error, 'session_invalid_or_foreign');

    const wrongToken = await post(node, { address: node.id, token: 'f'.repeat(48), prompt: 'привет' });
    assert.equal(wrongToken.status, 401);

    const foreignAddress = await post(node, { address: 'agt1' + 'a'.repeat(32), token: node.cabinet.token, prompt: 'привет' });
    assert.equal(foreignAddress.status, 401);
  } finally { await node.stop('test'); }
});

test('assistant: строгий список полей и чужой Origin', async () => {
  const node = await startTestNode({ networkId: makeNetworkId('asst') });
  try {
    const extra = await post(node, { address: node.id, token: node.cabinet.token, prompt: 'привет', privateKey: 'must-not-pass' });
    assert.equal(extra.status, 400);
    assert.equal((await extra.json()).error, 'assistant_input_invalid');

    const crossSite = await post(node, { address: node.id, token: node.cabinet.token, prompt: 'привет' }, { origin: 'https://evil.example' });
    assert.equal(crossSite.status, 403);
  } finally { await node.stop('test'); }
});

test('assistant: страница GUI получает сессию, /info показывает возможность', async () => {
  const node = await startTestNode({ networkId: makeNetworkId('asst') });
  try {
    const gui = await (await fetch(`http://127.0.0.1:${node.apiPort}/gui`)).text();
    assert.ok(gui.includes(`const SESSION = '${node.cabinet.token}'`), 'токен кабинета в странице');
    const info = await (await fetch(`http://127.0.0.1:${node.apiPort}/info`)).json();
    assert.equal(info.assistant.route, 'POST /assistant/message');
    assert.equal(info.assistant.mode, 'local_ollama');
  } finally { await node.stop('test'); }
});

test('assistant: адаптер не выдумывает ответ без модели', async () => {
  const service = createAssistantService({ model: undefined, fetchFn: async () => { throw Error('must not call'); } });
  assert.equal(service.status().configured, false);
  const answer = await service.ask('как проверить выплату?');
  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'assistant_unavailable');
});

test('assistant: модель берётся из data/assistant.json, если переменной нет', () => {
  const dir = tempDir('assistant');
  const path = `${dir}/assistant.json`;
  fs.writeFileSync(path, JSON.stringify({ model: 'qwen2.5:1.5b' }));
  try {
    assert.equal(resolveAssistantModel({ dataDir: dir }), 'qwen2.5:1.5b');
  } finally {
    fs.rmSync(path, { force: true });
  }
});

test('assistant: секреты и слишком длинный вопрос не уходят в модель', async () => {
  let called = 0;
  const service = createAssistantService({ model: 'qwen2.5:1.5b', fetchFn: async () => { called++; throw Error('no'); } });
  assert.equal((await service.ask('password: hunter2')).error, 'secrets_not_allowed');
  assert.equal((await service.ask('x'.repeat(2001))).error, 'invalid_prompt');
  assert.equal(called, 0);
});
