import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../tools/assistant-widget.js', import.meta.url), 'utf8');

function fixture(fetchImpl) {
  const elements = new Map();
  const created = [];
  function element(tag) {
    const e = {
      tagName: String(tag).toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      children: [],
      listeners: {},
      attrs: {},
      style: {},
      scrollTop: 0,
      scrollHeight: 0,
      append(child) { this.children.push(child); if (child.id) elements.set(child.id, child); },
      appendChild(child) { this.append(child); return child; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      dispatchEvent(event) { this.listeners[event.type]?.(event); },
      focus() { this.focused = true; },
    };
    created.push(e);
    return e;
  }
  const head = element('head');
  const body = element('body');
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, options });
    if (fetchImpl) return fetchImpl(url, options);
    return { ok: true, status: 200, json: async () => ({ ok: true, answer: '<b>Ответ модели</b>' }) };
  };
  const context = vm.createContext({
    document: {
      body,
      head,
      readyState: 'complete',
      createElement: element,
      getElementById: (id) => elements.get(id) || null,
    },
    fetch: fetchFn,
  });
  vm.runInContext(source, context);
  return { elements, created, body, calls };
}

test('assistant widget mounts one floating chat button and opens the panel', () => {
  const f = fixture();
  const open = f.elements.get('agtAssistantOpen');
  const box = f.elements.get('agtAssistantBox');
  assert.ok(open && box);
  assert.match(open.textContent, /ИИ-помощник/);
  assert.equal(box.hidden, true);
  assert.equal(open.attrs['aria-expanded'], 'false');
  open.listeners.click();
  assert.equal(box.hidden, false);
  assert.equal(open.attrs['aria-expanded'], 'true');
  const log = f.elements.get('agtAssistantLog');
  assert.equal(log.children.length, 1);
  assert.match(log.children[0].textContent, /ИИ-помощник сайта Agentcoin/);
  open.listeners.click();
  assert.equal(box.hidden, true);
  assert.equal(log.children.length, 1, 'welcome message is shown only once');
});

test('assistant widget sends only the prompt and renders the answer as plain text', async () => {
  const f = fixture();
  f.elements.get('agtAssistantInput').value = 'Как открыть кабинет?';
  const form = f.elements.get('agtAssistantForm');
  await form.listeners.submit({ preventDefault() {} });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/api/v1/assistant/message');
  assert.equal(f.calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[0].options.body), { prompt: 'Как открыть кабинет?' });
  const log = f.elements.get('agtAssistantLog');
  const last = log.children[log.children.length - 1];
  assert.equal(last.textContent, '<b>Ответ модели</b>');
  assert.equal(last.className, 'agt-ai-msg agt-ai-answer');
  assert.equal(f.elements.get('agtAssistantSend').disabled, false);
});

test('assistant widget shows server error text and network failure without throwing', async () => {
  const limited = fixture(async () => ({ ok: false, status: 429, json: async () => ({ ok: false, message: 'Слишком много вопросов. Подождите минуту.' }) }));
  limited.elements.get('agtAssistantInput').value = 'вопрос';
  const form = limited.elements.get('agtAssistantForm');
  await form.listeners.submit({ preventDefault() {} });
  let log = limited.elements.get('agtAssistantLog');
  assert.equal(log.children[log.children.length - 1].textContent, 'Слишком много вопросов. Подождите минуту.');
  const offline = fixture(async () => { throw new Error('offline'); });
  offline.elements.get('agtAssistantInput').value = 'вопрос';
  await offline.elements.get('agtAssistantForm').listeners.submit({ preventDefault() {} });
  log = offline.elements.get('agtAssistantLog');
  assert.match(log.children[log.children.length - 1].textContent, /Нет связи/);
});

test('assistant widget rejects empty and oversized questions before network', async () => {
  const f = fixture();
  const form = f.elements.get('agtAssistantForm');
  await form.listeners.submit({ preventDefault() {} });
  assert.equal(f.calls.length, 0);
  f.elements.get('agtAssistantInput').value = 'x'.repeat(2001);
  await form.listeners.submit({ preventDefault() {} });
  assert.equal(f.calls.length, 0);
  const log = f.elements.get('agtAssistantLog');
  assert.equal(log.children.length, 2);
});

test('assistant widget source never uses innerHTML, storage or eval', () => {
  assert.doesNotMatch(source, /innerHTML|outerHTML|localStorage|sessionStorage|document\.cookie|eval\s*\(|new Function/);
});
