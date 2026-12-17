# AVAC — доступ к presence-серверу

AVAC — модуль управления доступом к presence-серверу `agentcoin.work`. Presence считает посетителей онлайн, AVAC выдаёт ключи, модерирует посетителей, ведёт журнал аудита и защищает от перебора.

Базовый URL: `https://agentcoin.work/api/presence` (напрямую в presence: `http://127.0.0.1:8798` без `/api/presence`).
Ключ передаётся в заголовке `X-AVAC-Key: <ключ>` или `Authorization: Bearer <ключ>`.

## Ключи

| Роль | Формат | Права |
|---|---|---|
| `golden` | `avac_gold_...` | Все права без исключения |
| `api` | `avac_api_...` | `api/status`, выпуск своего ключа, свои ключи; плюс области прав `scopes` |

- Первый ключ создаётся только при пустом хранилище: с loopback на сервере или с заголовком `X-AVAC-Bootstrap`.
- API-ключ на кошелёк выдаётся при балансе `>= 10000 AGT` (порог `AVAC_MIN_BALANCE`). Golden-ключ проверку баланса не проходит.
- На сервере хранятся только SHA-256 хеши ключей; полный ключ показывается один раз при создании.
- Лимиты: до 5 активных API-ключей на адрес, до 2000 ключей всего.

### Права golden-ключа

- Читать состояние, метрики, баны, журнал и проверять целостность журнала.
- Выпускать API-ключи любому корректному адресу без проверки баланса и подписи.
- Выпускать дополнительные golden-ключи: тело `{"role":"golden","label":"..."}`.
- Отзывать любые ключи, включая golden. Последний активный golden защищён: `409 {"ok":false,"error":"last_golden_protected"}`.
- Последний активный golden защищён и от истечения по TTL: если срок подошёл, TTL снимается (`expiresAt: null`), ключ остаётся активным, в журнал пишется `key.expire_protected`. Дополнительные golden-ключи могут иметь TTL и истекать, пока есть другой активный golden. Продление последнего активного golden с TTL запрещено: `409 last_golden_ttl_forbidden`.
- Продлевать ключи: `POST /avac/keys/renew {"id":"key_...","ttlSec":3600}`.
- Управлять модулем: `POST /avac/admin/module {"enabled":true|false}`.
- Модерировать посетителей и IP.

### Области прав API-ключей (`scopes`)

Назначает только golden-ключ при выдаче: `"scopes":["auditor"]`.

| scope | Что разрешено |
|---|---|
| `moderator` | `POST /avac/admin/moderate`, `GET /avac/admin/bans` |
| `auditor` | `GET /avac/admin/audit`, `GET /avac/admin/audit/verify` |
| `readonly` | `GET /avac/admin/status`, `GET /avac/admin/metrics` |

Без scope админ-маршруты отвечают `403 {"ok":false,"error":"scope_required","scope":"..."}`. Golden-ключ проходит любую проверку scope.

### Срок жизни ключей

- Для новых API-ключей по умолчанию TTL 90 дней (`AVAC_KEY_TTL_DAYS`). У golden-ключей срока по умолчанию нет.
- Можно задать `ttlSec` или `expiresAt` (мс/ISO) при выпуске и продлении.
- Истёкший ключ получает `401 key_required`, автоматически отзывается (`active:false`, `expired:true`), в журнал пишутся `key.expire` и `auth.failed` с причиной `expired_key`. Исключение — последний активный golden-ключ: он не истекает (см. выше).
- `lastUsedAt` сохраняется на диск периодически (`AVAC_USAGE_FLUSH_MS`, по умолчанию 30 с).

## Маршруты

### Ключи

- `POST /avac/keys/generate`
  - golden: `{"address":"AGT...","label":"...","role":"api|golden","scopes":["moderator"],"ttlSec":3600}`; `address` для golden можно не указывать при `"role":"golden"`.
  - кошелёк: подпись Ed25519 сообщения `AVAC access request\naddress:<адрес>\nlabel:<метка>\nts:<мс>` (поля `address`, `label`, `pub`, `ts`, `signature`), окно 5 минут, повтор подписи запрещён.
  - Неверная область прав — `400 bad_scopes`; кошелёк не может просить scopes — `403 golden_required`.
- `POST /avac/keys/mine` — кошелёк по подписи (`address`, `label`, `pub`, `ts`, `signature`) получает список своих API-ключей (без хешей и полных ключей).
- `POST /avac/keys/revoke`
  - golden: `{"id":"key_..."}` или `{"prefix":"avac_api_..."}` — любой ключ;
  - кошелёк: те же поля подписи + `id` — только свой API-ключ; чужой ключ — `404 key_not_found`.
- `POST /avac/keys/renew` (golden): `{"id":"key_...","ttlSec":3600}`; неактивный ключ — `409 key_inactive`.
- `GET /avac/keys` (golden): метаданные всех ключей.

### Админ и модерация

- `GET /avac/admin/status` (readonly/golden) — модуль, ключи, баны, посетители.
- `GET /avac/admin/metrics` (readonly/golden) — ключи, баны, безопасность, журнал.
- `POST /avac/admin/module` (golden): `{"enabled":true|false}`.
- `POST /avac/admin/moderate` (moderator/golden): `{"action":"...","reason":"...","durationSec":600}`.
  - `ban_visitor` / `unban_visitor` / `remove_visitor`: `{"action":"...","id":"<visitor id>"}`.
  - `ban_ip` / `unban_ip`: `{"action":"...","ip":"1.2.3.4"}`. IPv6 банится и снимается по префиксу `/64`. Временный бан: `durationSec` или `until` (мс/ISO).
- `GET /avac/admin/bans` (moderator/golden) — активные баны посетителей и IP: причина, кто, когда, `until`.
- Истёкшие баны снимаются автоматически, в журнал пишется `moderation.ban_expired`.

### Журнал аудита

- `GET /avac/admin/audit?limit=100&action=<событие>&q=<текст>` (auditor/golden).
  - `limit` 1..500; `action` — фильтр по событию; `q` — поиск по тексту записи (IP, `keyId`, путь, причина).
- `GET /avac/admin/audit/verify` (auditor/golden) — проверка HMAC-цепочки по всем файлам (архивы + текущий) и по подписанному чекпоинту: `{ok, alg:"hmac-sha256", verified, unsigned, legacy, head, files, archives}`. При подмене: `{"ok":false,"error":"audit_chain_broken","reason":"hash_mismatch|prev_hash_mismatch|hash_missing|unsigned_entry|head_mismatch|checkpoint_bad_signature|checkpoint_mismatch|checkpoint_missing",...}`.
- Запись: время, действие, актор, роль, `keyId`, маскированный IP, цель, детали, `alg: "hmac-sha256"`, `prevHash`, `hash` (HMAC-SHA256 с секретом сервера). Без секрета пересчитать хеш нельзя; старые записи без `alg` проверяются как `unsigned`/`legacy` и не ломают цепочку.
- Чекпоинт: файл `avac-audit.head.json` хранит голову цепочки и её HMAC-подпись; обновляется при каждой записи. Обрезка или подмена файла журнала расходится с чекпоинтом и обнаруживается.
- Ключи, хеши ключей, подписи и секреты в журнал не пишутся. IP маскируется.
- Файлы (права 600): `/var/lib/agentcoin-presence/avac-audit.jsonl` (текущий), `avac-audit-archive-<ts>-<n>.jsonl` (архивы ротации при 5 МБ), `avac-audit.head.json` (чекпоинт), `avac-audit-secret.key` (секрет HMAC, создаётся автоматически 32 байта).

События: `key.generate`, `key.revoke`, `key.renew`, `key.expire`, `key.expire_protected`, `key.denied`, `auth.failed`, `module.enable`, `module.disable`, `moderation.ban_visitor`, `moderation.unban_visitor`, `moderation.remove_visitor`, `moderation.ban_ip`, `moderation.unban_ip`, `moderation.ban_expired`, `security.alert`.

### Веб-страница `/avac`

- Браузер получает HTML: справка и форма журнала для golden-ключа.
- В форме: поле golden-ключа, фильтр по событию, поиск, постраничный вывод («Показать ещё»), проверка целостности и скачивание JSON. Ключ не сохраняется.
- Агент (`Accept: text/plain` или `X-AVAC: 1`) получает текст `AVAC/1`; он же на `/mini-avac`.

## Защита

- `auth.failed`: причины `missing_key`, `unknown_key`, `revoked_key`, `invalid_key`, `expired_key`. Лимит 30 записей/мин на IP.
- `key.denied`: `golden_required` или `scope_required`; попытка API-ключа на закрытом маршруте.
- Серия неудачных входов с одного IP (`AVAC_AUTH_FAIL_BURST`, по умолчанию 15 за 60 с) даёт временную блокировку (`AVAC_TEMP_BLOCK_SEC`, по умолчанию 300 с, ответ `429 temporarily_blocked`), событие `security.alert` и уведомление на `AVAC_ALERT_WEBHOOK` (JSON POST).
- `X-Forwarded-For` принимается только от Caddy: loopback + секрет `X-Presence-Proxy`; берётся последний hop. Поддельный заголовок игнорируется.

## Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `AVAC_MIN_BALANCE` | `10000` | Минимальный баланс кошелька для API-ключа |
| `AVAC_KEY_TTL_DAYS` | `90` | TTL новых API-ключей; `0` отключает |
| `AVAC_USAGE_FLUSH_MS` | `30000` | Как часто сохранять `lastUsedAt` |
| `AVAC_AUTH_FAIL_BURST` | `15` | Неудач за 60 с до временной блокировки IP |
| `AVAC_TEMP_BLOCK_SEC` | `300` | Длительность временной блокировки IP |
| `AVAC_ALERT_WEBHOOK` | — | URL для POST-уведомлений `security.alert` |
| `AVAC_AUDIT_MAX_BYTES` | `5242880` | Порог ротации журнала в архив |
| `AVAC_AUDIT_SECRET` | — | Секрет HMAC для журнала; если не задан, берётся из `avac-audit-secret.key` |
| `AVAC_AUDIT_SECRET_FILE` | рядом с журналом | Путь к файлу секрета HMAC |
| `AVAC_AUDIT_HEAD_FILE` | рядом с журналом | Путь к файлу подписанного чекпоинта |
| `AVAC_BOOTSTRAP_SECRET` | — | Секрет для первого golden-ключа снаружи loopback |

## Тест

```bash
node test/avac-access-e2e.mjs
```

Проверяет все маршруты, права и scopes, TTL и продление, защиту последнего golden-ключа от истечения по TTL, кабинет кошелька, модерацию и IPv6 /64, HMAC-цепочку, пересчёт обычного SHA-256 и подмену/обрезку журнала и чекпоинта, ротацию в архивы, серию `auth.failed` с блокировкой и webhook, метрики.
