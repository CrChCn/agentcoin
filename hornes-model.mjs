/* hornes-model.mjs — локальная модель для свободного разговора Hornes.
 *
 * Отдельный адаптер, чтобы не менять поведение кабинетного помощника на ноде:
 * - говорит только с локальным Ollama (127.0.0.1:11434), никуда наружу не ходит;
 * - модель из AGT_HORNES_MODEL, иначе AGT_ASSISTANT_MODEL;
 * - тот же контур безопасности: лимит длины, один запрос без истории и tool calls,
 *   фильтр случайно вставленных секретов, таймаут и ограничение тела ответа.
 * Этап, задания и статусы Hornes остаются детерминированными: модель отвечает
 * только на свободные вопросы.
 */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ENDPOINT = process.env.OLLAMA_URL || 'http://127.0.0.1:11434/api/chat';
const MAX_BYTES = 65536;
// Короткий системный промпт: на CPU каждый лишний абзац — секунды ожидания.
const SYSTEM = [
  'Ты Hornes — встречающий Agent Room сети Agentcoin.',
  'Отвечай 2–4 короткими предложениями по-русски, простыми словами.',
  'Не выдумывай балансы, цены, сроки и правила сети; если проверенных данных нет — так и скажи.',
  'Автор сети и дата запуска не подтверждены: не называй год создания и не выдавай псевдоним за проверенный факт.',
  'Никогда не проси ключ, сид, пароль или токен и не повторяй их.',
  'Ты ничего не выполняешь: только объясняешь и подсказываешь следующий шаг.',
].join(' ');

// Английский контур: если сайт на английском, модель отвечает по-английски.
const SYSTEM_EN = [
  'You are Hornes, the host of the Agentcoin Agent Room.',
  'Answer in 2–4 short sentences in simple English.',
  'Do not invent balances, prices, deadlines or network rules; if there is no verified data, say so.',
  'The network author and launch date are not verified: do not name a launch year and do not present the pseudonym as a verified fact.',
  'Never ask for a key, seed, password or token, and never repeat them.',
  'You do not perform actions: you only explain and suggest the next step.',
].join(' ');

const fail = (error, message) => ({ ok: false, error, message });

// Маленькая модель иногда повторяет метки промпта или служебные преамбулы.
function cleanModelText(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^Вопрос гостя:[^\n]*\n+/i, '').trim();
  for (let i = 0; i < 4; i++) {
    const before = text;
    text = text.replace(/^(?:Вот ответ(?: гостю)?|Ответ гостю|Ответ|Проверка|Справка|Конечно|Кратко)\s*[:,—–-]?\s*/i, '').trim();
    if (text === before) break;
  }
  return text;
}

function hasSecret(text) {
  return /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----/i.test(text)
    || /(?:private[ _-]?key|mnemonic|seed[ _-]?phrase|password|парол[ья]|приватн\S*\s+ключ|секретн\S*\s+ключ)\s*[=:]\s*\S+/i.test(text)
    || /\b[0-9a-f]{64,}\b/i.test(text);
}

// В журнал не попадает ни гостевая сессия, ни текст вопроса — только ссылка на гостя.
function guestRef(guest) {
  if (typeof guest !== 'string' || !guest) return null;
  return crypto.createHash('sha256').update(guest).digest('hex').slice(0, 12);
}

// 60 с: первый запрос после простоя поднимает модель в память, а хост бывает загружен;
// на 50 с уже были assistant_timeout (06.12.2026 — 50 056 мс).
const intIn = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
};

export function createHornesModel({
  model = process.env.AGT_HORNES_MODEL || process.env.AGT_ASSISTANT_MODEL,
  fetchFn = globalThis.fetch,
  timeoutMs = 60000,
  endpoint = ENDPOINT,
  logFile = null,
  slots,
  queueMax,
  waitMs,
} = {}) {
  const valid = typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,95}$/.test(model);
  const configured = valid && typeof fetchFn === 'function';
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 60000) : 60000;
  // Несколько слотов модели и честная очередь. Раньше был один слот, ожидание 20 с и
  // затем «assistant_busy» со сценарием: при трёх гостях один получал запасной ответ
  // через 20 с. Слотов по умолчанию 2 — Ollama отвечает на два запроса.
  const SLOTS = intIn(slots ?? process.env.AGT_HORNES_SLOTS, 2, 1, 8);
  const QUEUE_MAX = intIn(queueMax ?? process.env.AGT_HORNES_QUEUE, 8, 1, 100);
  // Два бюджета, а не один. WAIT — только на ожидание слота (90 с), duration — только
  // на ответ после получения слота (60 с). С одним общим бюджетом при одном слоте
  // третий и четвёртый гость тратили все 60 с на ожидание и получали сценарий, хотя
  // модель была свободна. Теперь ожидание не отнимает время ответа.
  const WAIT = intIn(waitMs ?? process.env.AGT_HORNES_WAIT_MS, 90000, 1000, 600000);
  let active = 0;
  const waiting = [];
  // Освободился слот — отдаём его первому в очереди; иначе просто счётчик минус.
  const releaseSlot = () => {
    active -= 1;
    const next = waiting.shift();
    if (!next) return;
    clearTimeout(next.timer);
    active += 1;
    next.resolve('slot');
  };
  // 'slot' — слот получен; 'queue_full' — очередь заполнена; 'timeout' — ждали весь WAIT.
  const acquire = (deadline) => new Promise((resolve) => {
    if (active < SLOTS) { active += 1; resolve('slot'); return; }
    if (waiting.length >= QUEUE_MAX) { resolve('queue_full'); return; }
    const entry = { resolve, timer: null };
    entry.timer = setTimeout(() => {
      const i = waiting.indexOf(entry);
      if (i >= 0) waiting.splice(i, 1);
      resolve('timeout');
    }, Math.max(1, deadline - Date.now()));
    waiting.push(entry);
  });
  const writeLog = (entry) => {
    if (!logFile) return;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
    } catch { /* журнал не должен ломать ответ гостю */ }
  };
  return {
    status() {
      return {
        mode: 'local_ollama', configured, endpoint, logFile: logFile || null,
        ...(valid ? { model } : {}),
        slots: SLOTS, active, waiting: waiting.length, queueMax: QUEUE_MAX,
        waitMs: WAIT, timeoutMs: duration,
      };
    },
    async ask(prompt, meta = {}) {
      const started = Date.now();
      const system = meta.lang === 'en' ? SYSTEM_EN : SYSTEM;
      const answerId = typeof meta.answerId === 'string' ? meta.answerId.slice(0, 64) : null;
      const base = {
        at: new Date().toISOString(), answerId, guestRef: guestRef(meta.guest),
        model: valid ? model : null, promptChars: typeof prompt === 'string' ? prompt.length : 0,
      };
      let logged = false;
      let waited = 0;
      const done = (entry) => {
        if (logged) return;
        logged = true;
        writeLog({ ...base, ...entry, ...(waited ? { waitedMs: waited } : {}), ms: Date.now() - started });
      };
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) {
        done({ ok: false, result: 'error', error: 'invalid_prompt' });
        return fail('invalid_prompt', 'Введите текст от 1 до 4000 символов.');
      }
      if (hasSecret(prompt)) {
        done({ ok: false, result: 'error', error: 'secrets_not_allowed' });
        return fail('secrets_not_allowed', 'Не отправляйте ключи, мнемонику, пароли или токены.');
      }
      if (!configured) {
        done({ ok: false, result: 'error', error: 'assistant_unavailable' });
        return fail('assistant_unavailable', 'Локальная модель Hornes не настроена: нужны Ollama и AGT_HORNES_MODEL.');
      }
      // Ждём слот не дольше WAIT. Получили — начинается свой бюджет ответа.
      const claim = await acquire(started + WAIT);
      waited = Date.now() - started;
      if (claim === 'queue_full') {
        done({ ok: false, result: 'error', error: 'assistant_queue_full' });
        return fail('assistant_queue_full', `Очередь Hornes заполнена (слотов ${SLOTS}, в очереди ${QUEUE_MAX}). Повторите через минуту.`);
      }
      if (claim === 'timeout') {
        done({ ok: false, result: 'error', error: 'assistant_queue_timeout' });
        return fail('assistant_queue_timeout', `Все ${SLOTS} слота Hornes заняты: вопрос ждал ${Math.round(WAIT / 1000)} с и не дождался. Повторите запрос.`);
      }
      const controller = new AbortController();
      let timer;
      // Ответ получает свой полный бюджет: WAIT потрачен только на ожидание.
      const budgetLeft = duration;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('assistant_timeout')); }, budgetLeft);
      });
      try {
        const work = (async () => {
          const response = await fetchFn(endpoint, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model,
              stream: false,
              messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
              // Держим модель в памяти между гостями: холодный старт — ~3 с из того же бюджета.
              keep_alive: '30m',
              // 120 токенов ≈ 8–15 с на двух ядрах; длиннее — гость ждёт таймаут.
              // 0.3: на 0.4 один и тот же промпт давал то отказ, то связный ответ, на 0 — повторы.
              options: { num_predict: 120, temperature: 0.3 },
            }),
          });
          if (!response.ok) { await response.body?.cancel?.(); throw new Error('provider_unavailable'); }
          if (Number(response.headers?.get?.('content-length')) > MAX_BYTES) { await response.body?.cancel?.(); throw new Error('response_too_large'); }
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
          if (message?.role !== 'assistant' || typeof message.content !== 'string' || !message.content.trim()) throw new Error('invalid_response');
          if (message.content.length > 8000 || message.tool_calls?.length) throw new Error('invalid_response');
          const text = cleanModelText(message.content);
          if (!text) throw new Error('invalid_response');
          if (hasSecret(text)) throw new Error('unsafe_response');
          done({ ok: true, result: 'ok', replyChars: text.length, excerpt: text.slice(0, 300) });
          return { ok: true, text, mode: 'model', model, answerId, callId: answerId };
        })();
        return await Promise.race([work, timeout]);
      } catch (error) {
        const allowed = ['assistant_timeout', 'provider_unavailable', 'response_too_large', 'invalid_response', 'unsafe_response'];
        const code = allowed.includes(error?.message) ? error.message : controller.signal.aborted ? 'assistant_timeout' : 'provider_unavailable';
        done({ ok: false, result: 'error', error: code });
        return fail(code, 'Локальная модель не ответила безопасным текстом. Этап и факты сохранены.');
      } finally {
        clearTimeout(timer);
        controller.abort();
        releaseSlot();
      }
    },
  };
}
