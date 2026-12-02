// Локальный помощник кабинета: только объяснения, без истории, инструментов,
// доступа к кошельку и ключам. Модель — Ollama на этом же хосте.
import fs from 'node:fs';
import path from 'node:path';

const ENDPOINT = 'http://127.0.0.1:11434/api/chat';
const MAX_BYTES = 65536;
// Короткая инструкция: длинный промпт на 1.5B уводит ответ в сторону (паспорта вместо вопроса).
// Защитные требования остаются в коде: список полей, лимиты, тайм-аут, фильтр секретов.
const SYSTEM = 'You are the AgentCoin (AGT) help assistant. AgentCoin is a cryptocurrency test network: blocks, transactions, mining, agent passports and a cabinet. AGT is a network token, not a game or gambling. Answer in the user language, briefly and concretely, in 2-4 sentences. If asked how to verify a payment: open the wallet history in the cabinet, find the transaction id, open the block with that transaction by height and check the number of confirmations. Never invent external services. Never ask for keys, mnemonics or passwords. Never claim an action was performed.';
const fail = (error, message) => ({ ok: false, error, message });

// Защита от случайной отправки секрета в модель, а не гарантия обнаружения всего.
function hasSecret(text) {
  return /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----/i.test(text)
    || /(?:private[ _-]?key|mnemonic|seed[ _-]?phrase|password|парол[ья]|приватн\S*\s+ключ|секретн\S*\s+ключ)\s*[=:]\s*\S+/i.test(text)
    || /\b[0-9a-f]{64,}\b/i.test(text);
}

// Модель берётся из окружения службы, а если переменной нет — из
// <data>/assistant.json {"model":"qwen2.5:1.5b"}. Так установщик работает
// без правки окружения Windows-службы.
export function resolveAssistantModel({ dataDir } = {}) {
  const fromEnv = process.env.AGT_ASSISTANT_MODEL;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  if (!dataDir) return undefined;
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'assistant.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.model === 'string' && parsed.model.trim()) return parsed.model.trim();
  } catch { /* файла нет — модель не настроена */ }
  return undefined;
}

export function createAssistantService({ model = process.env.AGT_ASSISTANT_MODEL, fetchFn = globalThis.fetch, timeoutMs = Number(process.env.AGT_ASSISTANT_TIMEOUT_MS) || 120000 } = {}) {
  const validModel = typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,95}$/.test(model);
  const configured = validModel && typeof fetchFn === 'function';
  // Небольшая модель на CPU отвечает десятки секунд: 120 с по умолчанию, потолок 180 с.
  // Ниже 90 с на CPU-модели помощник не успевает: такие значения поднимаем до 90 с.
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.max(timeoutMs, 90000), 180000) : 120000;
  let busy = false;
  return {
    status() { return { mode: 'local_ollama', configured, ...(validModel ? { model } : {}), endpoint: ENDPOINT }; },
    async ask(prompt) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000) return fail('invalid_prompt', 'Введите текст от 1 до 2000 символов.');
      if (hasSecret(prompt)) return fail('secrets_not_allowed', 'Не отправляйте ключи, мнемонику, пароли или токены.');
      if (!configured) return fail('assistant_unavailable', 'Локальная модель не настроена. Нужны Ollama и модель (AGT_ASSISTANT_MODEL) на этом компьютере.');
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
            body: JSON.stringify({ model, stream: false, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }], options: { num_predict: 400, temperature: 0.2 } }),
          });
          if (!response.ok) { await response.body?.cancel?.(); throw new Error('provider_unavailable'); }
          if (Number(response.headers?.get?.('content-length')) > MAX_BYTES) { await response.body?.cancel?.(); throw new Error('response_too_large'); }
          // Тело провайдера не буферизуем целиком через json()/text(): читаем с лимитом.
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
          return { ok: true, text: message.content, mode: 'local_ollama', model };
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
