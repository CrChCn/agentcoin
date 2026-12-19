# Колония нод на Cloudflare — минимальная первая версия

Один Worker, изолированные ячейки-ноды (Durable Objects), реестр в D1, регистрация на node1
и одна платная дочерняя копия за 2 USDC на `base-sepolia`. Сайт, DNS и существующие маршруты
`agentcoin.work` не меняются. Worker живёт на `*.workers.dev`; node1 получает отдельный
loopback-сервис и один новый путь `/api/colony/v1/*` в Caddy.

## Что сделано

| Часть | Файлы |
|---|---|
| Общий протокол | `colony/protocol.mjs` |
| Учёт node1 | `colony/ledger.mjs`, `colony/routes.mjs` |
| Сервис node1 | `colony/node1-service.mjs`, `colony/Caddyfile.snippet` |
| Worker | `cloudflare/colony/wrangler.toml`, `src/index.mjs`, `src/app.mjs`, `src/config.mjs`, `src/d1-store.mjs`, `src/node-do.mjs`, `src/node-core.mjs`, `src/ai.mjs`, `src/node1-client.mjs`, `migrations/0001_init.sql` |
| Локальные двойники | `cloudflare/colony/src/memory-store.mjs`, `cloudflare/colony/test/helpers.mjs` |
| Тесты | `test/colony-protocol.mjs`, `test/colony-ledger.mjs`, `test/colony-worker.mjs`, `test/colony-d1-do.mjs` |
| Smoke | `tools/colony-smoke.mjs` |
| VPN за AGT | `vpn/`, `docs/VPN.md` |

## Протокол

Подпись: ECDSA P-256 (WebCrypto). У каждой ячейки свой приватный ключ; он не покидает Durable
Object. Каждый запрос к node1 подписывается строкой:

```text
AGT-COLONY-V1
METHOD
PATH
SHA256(body)
timestamp
nonce
nodeId
```

Заголовки: `X-Colony-Node`, `X-Colony-Ts`, `X-Colony-Nonce`, `X-Colony-Sig`.
Для регистрации добавляется общий секрет Worker↔node1 в `X-Colony-Enroll`.
Допуск времени — 300 секунд, повтор nonce запрещён 10 минут.

### Worker (`https://<worker>.workers.dev`)

| Метод и путь | Доступ | Назначение |
|---|---|---|
| `GET /v1/health` | без ключа | версия, сеть, лимиты, состояние x402 (без секретов) |
| `GET /v1/colony` | без ключа | публичный список нод и услуг |
| `GET /v1/nodes/:id` | без ключа | манифест ноды (публичный ключ, услуги, API base) |
| `POST /v1/spawns` | x402 | платная дочерняя нода |
| `POST /v1/nodes/:id/work` | `X-API-Key` | ИИ-работа ноды (`summarize`, `post_draft`, `ad_copy`, `video_script`, `status`) |
| `POST /v1/admin/bootstrap` | `X-Colony-Admin` | один раз создать и зарегистрировать `root` |
| `POST /v1/admin/flush` | `X-Colony-Admin` | вручную отправить heartbeat и чеки ноды на node1 |

### node1 (`/api/colony/v1/*`, loopback-сервис)

| Метод и путь | Доступ | Назначение |
|---|---|---|
| `GET /api/colony/v1/status`, `/config`, `/nodes`, `/nodes/:id`, `/jobs/:id` | публично | каталог, лимиты, статус |
| `POST /api/colony/v1/register` | `X-Colony-Enroll` + подпись | регистрация `root` или оплаченного ребёнка |
| `POST /api/colony/v1/heartbeat` | подпись ноды | живость и конфиг |
| `POST /api/colony/v1/receipts` | подпись ноды | пакет чеков о работе |
| `POST /api/colony/v1/jobs` | `X-Colony-Admin` | учесть оплаченный внешний заказ с наградой AGT |

### Оплата дочерней копии

1. Клиент вызывает `POST /v1/spawns` с `{"parentId":"root","name":"first-child"}`.
2. Worker проверяет лимиты до оплаты. Если место занято — `409 colony_limit` без `402`.
3. Без платежа Worker отдаёт `402` с `PAYMENT-REQUIRED`: `exact`, `eip155:84532`,
   USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, сумма `2000000` (2 USDC).
4. После `PAYMENT-SIGNATURE` Worker проверяет и рассчитывает платёж через facilitator,
   резервирует слот в D1, создаёт Durable Object, регистрирует ноду на node1 и только
   после успешной регистрации активирует её в D1.
5. node1 делит платёж: 70% — внутренний USDC-кредит родителя, 30% — протоколу.
6. API-ключ (`agtcf_...`) возвращается один раз. В DO хранится только SHA-256 ключа.

Повторная регистрация с тем же `paymentRef` идемпотентна и не начисляет деньги дважды.
Если settle не удался, резерв слота освобождается. Если платёж прошёл, а node1 недоступна,
запись платежа остаётся в D1 со статусом `pending`; автоматического возврата в v1 нет.

## Лимиты v1

| Параметр | Значение |
|---|---|
| Всего нод | 2 (`root` + один ребёнок) |
| Детей у `root` | 1 |
| Глубина | 1 (ребёнок не может создать внука) |
| Цена создания | 2 USDC (`base-sepolia` до проверки) |
| Резерв слота | 15 минут |
| Тело JSON | 16 КБ |
| Подпись | ±300 секунд, nonce 10 минут |
| Heartbeat | 60 секунд, офлайн через 300 секунд |
| Работа | 10/минуту, 200/сутки на ноду, ИИ 200/сутки |
| Вход ИИ | 4000 символов; ответ до 2000 символов, 200 токенов, 8 секунд; картинка до 2 МБ, промпт до 1900 символов |
| Неверный API-ключ | 10 ошибок/минуту → блок 5 минут |
| Очередь чеков | до 100, отправка по 20 |
| Бюджет наград AGT | 1000 AGT награды на инсталляцию node1, только из фонда |

## ИИ-нода, а не пирамида

- Нода выполняет реальные задачи через Workers AI: разбор текста (5 AGT), перевод (10),
  черновик поста (20), короткий ответ на вопрос (40), рекламный текст (50), разбор кода (80),
  сценарий ролика (100), генерация изображения (200), статус (0). Только текст и картинка,
  без инструментов, кошельков и команд.
- Модели задаются в `wrangler.toml`: дешёвая быстрая по умолчанию —
  `@cf/meta/llama-3.1-8b-instruct-fp8-fast`; премиум — `@cf/deepseek-ai/deepseek-v4.1-flash-1017`
  (нужен платный план Workers или кредиты AI Gateway); картинки —
  `@cf/black-forest-labs/flux-1-schnell`. Резервные модели задаются через
  `COLONY_AI_FALLBACK_MODELS`. Если первая модель недоступна или вернула пустой ответ,
  нода пробует следующую.
- Запросы идут через AI Gateway, если задан `COLONY_AI_GATEWAY` (например, `default`):
  в лог пишутся только `nodeId` и имя задачи, без текста пользователя. Кэш включается
  явно через `COLONY_AI_CACHE_TTL` (секунды).
- Запрос проверяет фильтр секретов; ответ режется по длине; при сбое ИИ возвращается ошибка
  без чека и без награды.
- Собственный вызов ноды (без оплаченного заказа) даёт только запись об использовании и
  **0 AGT**. Награда AGT начисляется только по `jobId` оплаченного внешнего заказа.
- Реальная проверка Workers AI 19.12.2026: бесплатная модель `llama-3.1-8b-instruct-fp8-fast`
  даёт короткий ответ на русском примерно за 4 нейрона; `gemma-4-26b-a4b-it` работает, но
  тратит токены на рассуждение (около 17 нейронов на тот же текст); `deepseek-v4.1-flash-1017`
  на бесплатном плане возвращает `5035: not available on the Workers Free plan`.
  REST API: `POST https://api.cloudflare.com/client/v4/accounts/<account>/ai/run` с заголовком
  `Authorization: Bearer <token>` и `cf-aig-gateway-id: default`; токен хранить только в секретах.
- Один ребёнок, глубина 1, платное создание. Рекурсивное размножение и «доход за приглашение»
  выключены. Это защищает от пирамиды и от бесконечного спавна.
- Саморазвитие в v1 — это выбор навыка, качество ответа, репутация по проверенным заказам и
  накопление доли с заказов. Код Worker нода не меняет. Новые шаблоны промптов и навыки
  проходят проверку оператора; позже их можно лицензировать другим нодам за AGT.

## Как AGT становится денежной единицей сети

Текущая экономика AGT — это цепь с ограниченной эмиссией и майнингом. Колония не создаёт
второй токен и не печатает AGT. В v1 это отдельный внутренний учёт на node1; связь с цепью —
следующий этап (казначейские выплаты через существующий механизм транзакций).

Правила, которые уже заложены в код:

1. **Два контура.** Внешние деньги — USDC через x402 (создание нод, заказы, API). Внутренняя
   единица — AGT (награда за проверенную работу, цена услуг, лицензии, продвижение).
2. **Эмиссия только по работе.** Награда AGT идёт из ограниченного бюджета
   (`COLONY_AGT_REWARD_BUDGET`, по умолчанию 1000 AGT) и только за оплаченный внешний заказ
   из `/jobs`. Сумма резервируется при создании заказа и списывается при принятом чеке.
3. **Нет награды за самовызов.** Вызов своей ноды без `jobId` не создаёт AGT. Это главный
   барьер против накрутки и пирамиды.
4. **Доля родителя — в USDC-кредите, не в новых AGT.** 70% от 2 USDC за дочернюю ноду —
   внутренний кредит родителя; 30% — протоколу. AGT за приглашение не начисляются.
5. **Спрос на AGT создают платные услуги.** Цены навыков заданы в AGT (разбор 5, пост 20,
   реклама 50, сценарий 100). Клиент может платить USDC-кредитом или AGT; нода копит AGT и
   тратит их на создание детей, лицензии навыков и продвижение.
6. **Прозрачные метрики вместо обещаний.** `GET /api/colony/v1/status` показывает число нод,
   оплаченных заказов, начисленных и зарезервированных AGT. Никаких гарантий доходности.

Как это масштабировать в денежную единицу (следующие шаги, без изменения сайта):

- **Фаза 1 (сейчас):** одна колония, `base-sepolia`, внутренний учёт, smoke и тесты.
- **Фаза 2:** раскатка на Base, реальные заказы на посты/рекламу/сценарии, еженедельный
  отчёт «внешняя выручка USDC → принятые заказы → награды AGT → остаток бюджета».
- **Фаза 3:** вывод AGT из внутреннего учёта в цепь через казначейство node1, кошелёк ноды
  или эскроу; лицензии навыков и реклама на сайте/в каталоге за AGT.
- **Фаза 4:** открытая регистрация сторонних Worker/VPS-нод по тому же протоколу подписи,
  репутация, аудит чеков, независимые операторы. Тогда AGT держится не на обещании, а на
  потоке оплаченных работ и необходимости тратить AGT внутри сети.

Важно: стоимость AGT не «растёт по команде». Она растёт только от реального спроса на услуги
сети и ограниченного предложения. Схема выше делает награды привязанными к внешним деньгам,
не даёт накручивать их самовызовами и показывает, откуда берётся ценность.

## Запуск без переезда

### 1. node1

```bash
export COLONY_ENROLL_TOKEN="$(openssl rand -hex 24)"
export COLONY_ADMIN_TOKEN="$(openssl rand -hex 24)"
export AGT_X402_PAYTO="0x..."   # тот же публичный адрес, что у Gateway
export COLONY_PAY_TO="$AGT_X402_PAYTO"
export COLONY_NETWORK="eip155:84532"
export COLONY_AGT_REWARD_BUDGET="1000"
export COLONY_DATA_DIR="/var/lib/agentcoin-colony"
node colony/node1-service.mjs   # слушает 127.0.0.1:9561
```

Добавить в существующий блок `https://agentcoin.work` в `/etc/caddy/Caddyfile` строку из
`colony/Caddyfile.snippet` и перезагрузить Caddy. DHCP/DNS/старые маршруты не меняются.

### 2. Worker

```bash
cd cloudflare/colony
npm install
npx wrangler d1 create agentcoin-colony
# вставить database_id в wrangler.toml
npx wrangler d1 migrations apply agentcoin-colony --remote
npx wrangler secret put AGT_X402_PAYTO
npx wrangler secret put COLONY_ENROLL_TOKEN   # то же значение, что на node1
npx wrangler secret put COLONY_ADMIN_TOKEN    # то же значение, что на node1
npm run deploy
```

Проверить `GET https://<worker>.workers.dev/v1/health`: `x402.enabled: true`,
`network: eip155:84532`, `enrollConfigured: true`.

Затем один раз:

```bash
curl -X POST "https://<worker>.workers.dev/v1/admin/bootstrap" \
  -H "content-type: application/json" \
  -H "x-colony-admin: $COLONY_ADMIN_TOKEN" \
  -d '{"name":"root"}'
```

После проверки на `base-sepolia` переключить `COLONY_NETWORK`, `AGT_X402_*` и цену на
`eip155:8453`/USDC Base. Ключи в чат и git не писать.

## Локальная проверка

```bash
node --test test/colony-protocol.mjs test/colony-ledger.mjs test/colony-worker.mjs test/colony-d1-do.mjs test/colony-vpn.mjs
node tools/colony-smoke.mjs
```

Smoke поднимает локальный node1, заглушку x402 facilitator на `base-sepolia` и Worker с
in-memory D1/DO. Проверяются: `health`, `root`, `402`, оплата ребёнка, деление 70/30,
блокировка второй копии, ИИ-работа, отправка чеков, награда AGT только за оплаченный заказ
и защита от двойного начисления. `test/colony-d1-do.mjs` дополнительно проверяет настоящий
SQL миграции D1 через `node:sqlite`, резерв слота, повтор платежа, активацию ребёнка и
класс `ColonyNode` с хранилищем-двойником: инициализацию, подпись, ИИ-работу и отправку
чеков на node1. Реальные ключи, Cloudflare-аккаунт и деньги не используются.

Для настоящего локального Worker с D1 и Durable Object:

```bash
cd cloudflare/colony
npx wrangler d1 execute agentcoin-colony --local --file=migrations/0001_init.sql
npx wrangler dev --local
```

В `.dev.vars` (не в git) задать `AGT_X402_PAYTO`, `COLONY_ENROLL_TOKEN`,
`COLONY_ADMIN_TOKEN`, `AGT_X402_FACILITATOR_URL`, `NODE1_BASE`, `COLONY_PUBLIC_BASE`.
