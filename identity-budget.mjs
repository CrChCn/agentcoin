// identity-budget.mjs — суточный бюджет выпуска паспортов по IP.
//
// Зачем: /identity/register не требует ни оплаты, ни работы — только подпись.
// Тысяча ботов = тысяча паспортов, и реестр/экспорт/синк растут бесплатно.
// Лимит держим на паросчётчике: IPv4 — адрес, IPv6 — /64 (как в ip-budget), плюс
// общий потолок на ноду, чтобы один ботнет не съел выдачу целиком.
//
// Счётчики живут в памяти процесса: рестарт ноды их обнуляет. Это осознанно —
// задача не «юридический» учёт, а отсечка массовой фабрики паспортов.
const DAY_MS = 24 * 3600 * 1000;
const MAX_KEYS = 20_000;

export function createIdentityBudget({ perIp = 30, global = 600, dayMs = DAY_MS, now = () => Date.now() } = {}) {
  const per = new Map(); // bucket -> { count, until }
  let globalState = { count: 0, until: 0 };

  function roll(nowMs) {
    if (nowMs >= globalState.until) globalState = { count: 0, until: nowMs + dayMs };
    for (const [k, v] of per) if (nowMs >= v.until) per.delete(k);
    while (per.size > MAX_KEYS) per.delete(per.keys().next().value);
  }

  return {
    /** Разрешён ли ещё один паспорт для этого bucket; считает только успешные вызовы allow(). */
    allow(bucket) {
      const nowMs = now();
      roll(nowMs);
      if (globalState.count >= global) return { ok: false, reason: 'global_daily_cap', retryAfterSec: Math.ceil((globalState.until - nowMs) / 1000) };
      const key = String(bucket || 'unknown');
      let x = per.get(key);
      if (!x || nowMs >= x.until) { x = { count: 0, until: nowMs + dayMs }; per.set(key, x); }
      if (x.count >= perIp) return { ok: false, reason: 'ip_daily_cap', retryAfterSec: Math.ceil((x.until - nowMs) / 1000) };
      x.count++;
      globalState.count++;
      return { ok: true, used: x.count, left: perIp - x.count };
    },
    stats() {
      const nowMs = now();
      roll(nowMs);
      return { ips: per.size, global: globalState.count, perIp, globalCap: global };
    },
  };
}
