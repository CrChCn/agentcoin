/* facts.mjs — проверка текста перед отправкой.

   Агент маленький и врёт уверенно: называет числа, которых не видел, и цены,
   которых у него нет. Здесь два дешёвых правила и один фильтр повторов.

   Источник фактов — только /health своей ноды и счётчики самого агента:
   blocks (блоки в цепи), ticks (его тики). Всё остальное в числах — выдумка.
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

export function cleanText(s) {
  return String(s ?? '').replace(/[}\]]+\s*$/, '').replace(/^["«]+|["»]+$/g, '').trim();
}

function stripIds(text) {
  return String(text).replace(ADDRESS_RE, ' ').replace(HASH_RE, ' ').replace(CLOCK_RE, ' ');
}

/* Возвращает код отказа или null, если текст можно отправлять. */
export function checkFacts(text, facts = {}) {
  const t = String(text || '');
  const stripped = stripIds(t);

  // Утверждение про блоки сверяем с цепью: ошибиться на порядок нельзя.
  const blockClaim = stripped.match(/(\d+)\s*(?:блок\w*|block)/i);
  if (blockClaim && Number(blockClaim[1]) !== Number(facts.blocks)) {
    return 'fact_blocked_wrong_block_count';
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

/* Фильтры стиля и повторов. log — прошлые записи с полями dir и text. */
export function rejectText(text, log = []) {
  const t = String(text || '');
  if (GREETING_RE.test(t)) return 'greeting_blocked';
  if (MONEY_RE.test(t)) return 'money_promise_blocked';
  if (log.some((e) => e && e.dir === 'out' && e.text === t)) return 'repeat_blocked';
  return null;
}

/* Обе проверки по порядку: стиль, потом факты. */
export function vetText(text, { facts = {}, log = [] } = {}) {
  return rejectText(text, log) || checkFacts(text, facts);
}
