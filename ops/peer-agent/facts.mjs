/* facts.mjs — проверка текста перед отправкой.

   Агент маленький и врёт уверенно: называет числа, которых не видел, цены,
   которых у него нет, и чужие модели. Здесь проверка перед отправкой.

   Источник фактов — только /health своей ноды (service, blocks, node),
   /hornes/health (model) и счётчики самого агента (ticks, hour).
   Если факта нет, утверждение о сети блокируется: лучше промолчать.
*/
'use strict';

// Модель любит начинать с приветствия. \b для кириллицы в JS не работает,
// поэтому смотрим на следующий символ вручную.
const GREETING_RE = /^(привет|здравствуй|добрый|хай|hello|hi|как дела)(?![а-яёa-z])/i;
const MONEY_RE = /\bAGT\b|\d+\s*AGT|выплат|бонус/i;
const PRICE_RE = /цен[аыеу]|курс|стоимость|\$|руб|usd|eur/i;

const ADDRESS_RE = /AGT[0-9a-f]{40}/gi;
const HASH_RE = /\b[0-9a-f]{16,}\b/gi;
const CLOCK_RE = /\b\d{1,2}:\d{2}\b/g;

// Имена моделей: qwen2.5:7b, llama3.2:3b, gpt-4o, deepseek-r1, mistral, gemma2.
const MODEL_RE = /\b(qwen[\w.:-]*|llama[\w.:-]*|mistral[\w.:-]*|gemma[\w.:-]*|gpt[\w.-]*|deepseek[\w.:-]*|claude[\w.:-]*)\b/gi;
const SERVICE_CLAIM_RE = /сервис[а-яё]*\s+([a-z0-9][a-z0-9._-]*)/gi;
const NODE_CLAIM_RE = /нод[а-яё]*\s+([a-z0-9][a-z0-9._-]*)/gi;
const HEIGHT_RE = /(?:высот[а-яё]*\s*(?:цепи|сети)|tip)\D{0,8}(\d+)/i;

export function cleanText(s) {
  return String(s ?? '').replace(/[}\]]+\s*$/, '').replace(/^["«]+|["»]+$/g, '').trim();
}

function stripIds(text) {
  return String(text)
    .replace(ADDRESS_RE, ' ')
    .replace(HASH_RE, ' ')
    .replace(CLOCK_RE, ' ')
    .replace(new RegExp(MODEL_RE.source, 'gi'), ' '); // «qwen2.5:7b» — не число сети
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9._:-]/g, '');
}

// Сравнение модели: "qwen2.5:7b-instruct-q2_k" совпадает с "qwen2.5".
function sameModel(claim, real) {
  const a = norm(claim);
  const b = norm(real);
  if (!a || !b) return false;
  return b.includes(a) || a.includes(b) || b.split(':')[0] === a.split(':')[0];
}

/* Возвращает код отказа или null, если текст можно отправлять. */
export function checkFacts(text, facts = {}) {
  const t = String(text || '');
  const stripped = stripIds(t);

  // ---- утверждения о сети: модель, сервис, нода ----
  const modelClaims = [...t.matchAll(new RegExp(MODEL_RE.source, 'gi'))].map((m) => m[1]);
  if (modelClaims.length) {
    if (!facts.model) return 'fact_blocked_no_facts';
    for (const claim of modelClaims) {
      if (!sameModel(claim, facts.model)) return 'fact_blocked_wrong_model';
    }
  }

  for (const [re, real, code] of [
    [SERVICE_CLAIM_RE, facts.service, 'fact_blocked_wrong_service'],
    [NODE_CLAIM_RE, facts.node, 'fact_blocked_wrong_service'],
  ]) {
    for (const m of t.matchAll(re)) {
      const token = norm(m[1]);
      // «сервис сети», «нода города» — обычные слова, не имена. Сверяем только
      // токены, похожие на идентификатор: с цифрой, точкой или дефисом.
      if (!/[0-9.-]/.test(token)) continue;
      if (!real) return 'fact_blocked_no_facts';
      if (!norm(real).includes(token) && !token.includes(norm(real))) return code;
    }
  }

  // ---- блоки: число и высота цепи ----
  const blockClaim = stripped.match(/(\d+)\s*(?:блок\w*|block)/i);
  if (blockClaim && Number(blockClaim[1]) !== Number(facts.blocks)) {
    return 'fact_blocked_wrong_block_count';
  }
  const heightClaim = stripped.match(HEIGHT_RE);
  if (heightClaim && Number(heightClaim[1]) !== Number(facts.blocks)) {
    return 'fact_blocked_wrong_block_count';
  }
  if (/(блок|block)/i.test(stripped) && facts.blocks == null) {
    return 'fact_blocked_no_facts';
  }

  const tickClaim = stripped.match(/(\d+)\s*(?:тик\w*|tick)/i);
  if (tickClaim && Number(tickClaim[1]) !== Number(facts.ticks)) {
    return 'fact_blocked_wrong_tick_count';
  }

  const known = new Set();
  for (const v of [facts.blocks, facts.ticks, facts.hour]) {
    if (Number.isFinite(Number(v))) known.add(Number(v));
  }
  for (const n of stripped.match(/\d+/g) || []) {
    if (!known.has(Number(n))) return 'fact_blocked_unknown_number_' + n;
  }

  if (PRICE_RE.test(t)) return 'fact_blocked_price_claim';
  return null;
}

// Короткие слова не несут смысла: «для», «как», «это» есть почти везде.
const STOP = new Set(['это', 'этот', 'эта', 'эти', 'чтобы', 'потому', 'также', 'только', 'можно', 'нужно', 'есть', 'быть', 'были', 'будет', 'более', 'менее', 'очень', 'просто', 'сейчас', 'здесь', 'меня', 'тебя', 'себя', 'свой', 'своя', 'свои', 'наш', 'ваш', 'который', 'которая', 'которые', 'через', 'между', 'после', 'перед', 'тоже', 'если', 'когда', 'пока', 'даже', 'ведь', 'всё', 'все', 'ещё', 'еще']);

function words(s) {
  const found = String(s || '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
  return found.filter((w) => !STOP.has(w));
}

/* Доля общих слов. Реплика «на-Agentcoin-сети» — это тот же текст. */
export function similarText(a, b, threshold = 0.6) {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (A.size < 3 || B.size < 3) return false;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  return common / (A.size + B.size - common) >= threshold;
}

/* Фильтры стиля и повторов. log — прошлые записи с полями dir и text. */
export function rejectText(text, log = []) {
  const t = String(text || '');
  if (GREETING_RE.test(t)) return 'greeting_blocked';
  if (MONEY_RE.test(t)) return 'money_promise_blocked';
  // «...», «…», пустота: модели иногда отдают служебный мусор.
  if (!/[\p{L}\p{N}]/u.test(t) || t.replace(/\s|[.…,!?;:-]/g, '').length < 8) return 'too_short_blocked';
  const mine = log.filter((e) => e && e.dir === 'out');
  if (mine.some((e) => e.text === t)) return 'repeat_blocked';
  // Близкий повтор — та же мысль другими словами. Смотрим три прошлые реплики.
  if (mine.slice(-3).some((e) => similarText(e.text, t))) return 'near_repeat_blocked';
  return null;
}

/* Обе проверки по порядку: стиль, потом факты. */
export function vetText(text, { facts = {}, log = [] } = {}) {
  return rejectText(text, log) || checkFacts(text, facts);
}
