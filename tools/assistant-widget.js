/* Public site assistant widget: one button, text-only chat, no keys or storage. */
(function () {
  'use strict';
  if (typeof document === 'undefined' || !document.body || document.getElementById('agtAssistantRoot')) return;

  const style = document.createElement('style');
  style.textContent = [
    '#agtAssistantRoot{position:fixed;left:14px;bottom:46px;z-index:9999;font:14px/1.45 system-ui,Segoe UI,sans-serif;color:#e8eef5}',
    '#agtAssistantOpen{background:#10161f;color:#f0d78c;border:1px solid #d4af37;border-radius:22px;padding:9px 14px;font:13px system-ui;cursor:pointer;box-shadow:0 4px 18px #0007}',
    '#agtAssistantOpen:hover{background:#161d28}',
    '#agtAssistantBox{position:absolute;left:0;bottom:46px;width:min(360px,calc(100vw - 28px));max-height:min(70vh,520px);display:flex;flex-direction:column;background:#10161f;border:1px solid #d4af37;border-radius:12px;box-shadow:0 8px 30px #0008;overflow:hidden}',
    '#agtAssistantBox[hidden]{display:none}',
    '.agt-ai-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:#161d28;border-bottom:1px solid #2a3646;color:#f0d78c}',
    '.agt-ai-head button{background:transparent;color:#e8eef5;border:0;font-size:18px;line-height:1;cursor:pointer;padding:0 4px}',
    '#agtAssistantLog{flex:1;overflow:auto;padding:8px 10px;min-height:70px;max-height:300px;display:flex;flex-direction:column;gap:6px}',
    '.agt-ai-msg{margin:0;padding:6px 9px;border-radius:8px;white-space:pre-wrap;word-break:break-word}',
    '.agt-ai-user{align-self:flex-end;background:#1c2a3c;color:#cfe3f5}',
    '.agt-ai-welcome{align-self:flex-start;background:#1a2230;color:#cfe3f5}',
    '.agt-ai-pending,.agt-ai-answer{align-self:flex-start;background:#1a2230;color:#e8eef5}',
    '.agt-ai-err{align-self:flex-start;background:#331b20;color:#ffb3c1}',
    '#agtAssistantForm{display:flex;gap:6px;padding:8px;border-top:1px solid #2a3646}',
    '#agtAssistantInput{flex:1;min-height:38px;max-height:110px;resize:vertical;background:#0b1118;color:#e8eef5;border:1px solid #2a3646;border-radius:8px;padding:6px 8px;font:13px system-ui}',
    '#agtAssistantForm button{background:#d4af37;color:#111;border:0;border-radius:8px;padding:0 12px;font-weight:700;cursor:pointer}',
    '#agtAssistantForm button:disabled{opacity:.5;cursor:default}',
    '.agt-ai-hint{margin:0;padding:0 10px 8px;font-size:11px;color:#8fa3b8}',
  ].join('\n');
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'agtAssistantRoot';
  document.body.append(root);

  const openBtn = document.createElement('button');
  openBtn.id = 'agtAssistantOpen';
  openBtn.type = 'button';
  openBtn.textContent = '✦ ИИ-помощник';
  openBtn.setAttribute('aria-expanded', 'false');
  openBtn.setAttribute('aria-controls', 'agtAssistantBox');
  root.append(openBtn);

  const box = document.createElement('section');
  box.id = 'agtAssistantBox';
  box.hidden = true;
  box.setAttribute('aria-label', 'ИИ-помощник Agentcoin');
  root.append(box);

  const head = document.createElement('div');
  head.className = 'agt-ai-head';
  box.append(head);
  const title = document.createElement('strong');
  title.textContent = 'ИИ-помощник Agentcoin';
  head.append(title);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', 'Закрыть чат');
  head.append(closeBtn);

  const log = document.createElement('div');
  log.id = 'agtAssistantLog';
  log.setAttribute('role', 'log');
  log.setAttribute('aria-live', 'polite');
  box.append(log);

  const form = document.createElement('form');
  form.id = 'agtAssistantForm';
  box.append(form);
  const input = document.createElement('textarea');
  input.id = 'agtAssistantInput';
  input.rows = 2;
  input.maxLength = 2000;
  input.placeholder = 'Спросите о сайте, паспорте, кабинете…';
  input.setAttribute('aria-label', 'Вопрос ИИ-помощнику');
  form.append(input);
  const sendBtn = document.createElement('button');
  sendBtn.id = 'agtAssistantSend';
  sendBtn.type = 'submit';
  sendBtn.textContent = 'Спросить';
  form.append(sendBtn);

  const hint = document.createElement('p');
  hint.className = 'agt-ai-hint';
  hint.textContent = 'Отвечает локальная модель. Не отправляйте ключи, пароли и seed.';
  box.append(hint);

  let busy = false;
  let greeted = false;
  function addMessage(text, className) {
    const p = document.createElement('p');
    p.className = 'agt-ai-msg ' + className;
    p.textContent = text;
    log.append(p);
    log.scrollTop = log.scrollHeight;
    return p;
  }
  function openBox(show) {
    box.hidden = !show;
    openBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
    if (show) {
      if (!greeted) {
        greeted = true;
        addMessage('Привет! Я ИИ-помощник сайта Agentcoin. Спросите о паспорте, кабинете, Agent Room или Gateway.', 'agt-ai-welcome');
      }
      if (typeof input.focus === 'function') input.focus();
    }
  }

  openBtn.addEventListener('click', () => openBox(box.hidden));
  closeBtn.addEventListener('click', () => openBox(false));

  form.addEventListener('submit', async (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (busy) return;
    const text = String(input.value || '').trim();
    if (!text) {
      addMessage('Введите вопрос.', 'agt-ai-err');
      return;
    }
    if (text.length > 2000) {
      addMessage('Вопрос слишком длинный (до 2000 символов).', 'agt-ai-err');
      return;
    }
    busy = true;
    sendBtn.disabled = true;
    addMessage(text, 'agt-ai-user');
    const pending = addMessage('Думаю…', 'agt-ai-pending');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 75000) : null;
    try {
      const res = await fetch('/api/v1/assistant/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text }),
        signal: controller ? controller.signal : undefined,
      });
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      const answer = data && (typeof data.answer === 'string' ? data.answer : typeof data.text === 'string' ? data.text : '');
      if (res.ok && answer) {
        pending.className = 'agt-ai-msg agt-ai-answer';
        pending.textContent = answer.slice(0, 8000);
      } else {
        pending.className = 'agt-ai-msg agt-ai-err';
        pending.textContent = data && typeof data.message === 'string' && data.message
          ? data.message
          : res.status === 429 ? 'Слишком часто. Подождите минуту.' : 'Помощник недоступен. Попробуйте позже.';
      }
    } catch (error) {
      pending.className = 'agt-ai-msg agt-ai-err';
      pending.textContent = error && error.name === 'AbortError'
        ? 'Модель долго думает. Попробуйте ещё раз.'
        : 'Нет связи с помощником. Проверьте сеть и повторите.';
    } finally {
      if (timer) clearTimeout(timer);
      busy = false;
      sendBtn.disabled = false;
    }
  });
})();
