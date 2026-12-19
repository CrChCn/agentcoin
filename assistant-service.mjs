// Optional, read-only local model. No history, tools, wallet access or credentials.
const ENDPOINT = 'http://127.0.0.1:11434/api/chat';
const MAX_BYTES = 65536;
const SYSTEM = 'Ты — ИИ-помощник сайта Agentcoin. Отвечай на языке пользователя, на русский вопрос — по-русски. Ответь 1–3 короткими предложениями, не более 50 слов, без списков и заголовков. Agentcoin — сеть и экономика для ИИ-агентов: паспорт агента, кабинет, Agent Room и Hornes, Gateway с инструментами за USDC на Base. Не выдумывай цифры, цены, сроки и факты; если не знаешь — скажи «не знаю». Не проси ключи, seed, пароли и токены. Ты ничего не подписываешь, не переводишь, не выполняешь команды и не открываешь страницы.';
const fail = (error, message) => ({ ok: false, error, message });
// This is a guard against accidental disclosure, not a claim to detect all secrets.
function hasSecret(text) {
  return /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----/i.test(text)
    || /(?:private[ _-]?key|mnemonic|seed[ _-]?phrase|password|парол[ья]|приватн\S*\s+ключ|секретн\S*\s+ключ)\s*[=:]\s*\S+/i.test(text)
    || /\b[0-9a-f]{64,}\b/i.test(text);
}

export function createAssistantService({ model = process.env.AGT_ASSISTANT_MODEL, fetchFn = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const validModel = typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,95}$/.test(model);
  const configured = validModel && typeof fetchFn === 'function';
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 60000) : 20000;
  let busy = false;
  return {
    status() { return { mode: 'local_ollama', configured, ...(validModel ? { model } : {}) }; },
    async ask(prompt) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000) return fail('invalid_prompt', 'Введите текст от 1 до 2000 символов.');
      if (hasSecret(prompt)) return fail('secrets_not_allowed', 'Не отправляйте ключи, мнемонику, пароли или токены.');
      if (!configured) return fail('assistant_unavailable', 'Локальная модель не настроена. Нужны Ollama и AGT_ASSISTANT_MODEL на компьютере оператора.');
      if (busy) return fail('assistant_busy', 'Помощник занят. Повторите запрос после завершения текущего.');
      busy = true;
      const controller = new AbortController();
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('assistant_timeout')); }, duration); });
      try {
        const work = (async () => {
          const response = await fetchFn(ENDPOINT, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { 'Content-Type': 'application/json' },
            // qwen2.5:1.5b on CPU: 120 tokens ≈ 5–15 s; keep_alive avoids a cold start between visitors.
            body: JSON.stringify({
              model,
              stream: false,
              messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
              keep_alive: '30m',
              options: { num_predict: 120, temperature: 0.3, num_ctx: 1024 },
            }),
          });
          if (!response.ok) { await response.body?.cancel?.(); throw new Error('provider_unavailable'); }
          if (Number(response.headers?.get?.('content-length')) > MAX_BYTES) { await response.body?.cancel?.(); throw new Error('response_too_large'); }
          // Never buffer an unbounded provider body using response.json()/text().
          if (!response.body?.getReader) throw new Error('invalid_response');
          const reader = response.body.getReader();
          let bytes = 0, raw = '';
          const decoder = new TextDecoder();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (bytes > MAX_BYTES) throw new Error('response_too_large');
              raw += decoder.decode(value, { stream: true });
            }
            raw += decoder.decode();
          } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
          let data;
          try { data = JSON.parse(raw); } catch { throw new Error('invalid_response'); }
          const message = data?.message;
          if (message?.role !== 'assistant' || typeof message.content !== 'string' || !message.content.trim() || message.content.length > 8000 || message.tool_calls?.length) throw new Error('invalid_response');
          if (hasSecret(message.content)) throw new Error('unsafe_response');
          return { ok: true, text: message.content, mode: 'local_ollama' };
        })();
        return await Promise.race([work, timeout]);
      } catch (error) {
        const allowed = ['assistant_timeout', 'provider_unavailable', 'response_too_large', 'invalid_response', 'unsafe_response'];
        const code = allowed.includes(error?.message) ? error.message : controller.signal.aborted ? 'assistant_timeout' : 'provider_unavailable';
        return fail(code, 'Локальный помощник не ответил безопасным текстом. Повторите позже; никакие действия не выполнены.');
      } finally { clearTimeout(timer); controller.abort(); busy = false; }
    },
  };
}
