# Agentcoin Gateway P0 — единый каталог, инструменты, аналитика и x402

Дата: 31.12.2026. Ветка: `fix/agt-311226-gateway-p0`. Прод не менялся.

## Что сделано

### 1. Единый машиночитаемый каталог

Файл `mcp/catalog.mjs` — единственный источник для:

- `GET /gateway/catalog`
- `POST /mcp` и `GET /mcp` (HTTP MCP)
- `mcp/server.mjs` (локальный stdio MCP)
- `/.well-known/mcp/server-card.json`
- `/.well-known/agent-card.json` и `GET /a2a` (навыки A2A)
- `/.well-known/x402` и `openapi.json` (платные маршруты)

У каждого инструмента есть: имя, описание, версия, входная схема, формат ответа
с примером, стоимость, требования авторизации, список ошибок, пример вызова и
поддерживаемые способы подключения (`http`, `mcp-http`, `mcp-stdio`).
В каталоге есть раздел `pendingTools` для инструментов, которые нельзя честно
включить без новой подписанной схемы (см. ниже).

Проверка тестом: список инструментов HTTP MCP, stdio MCP, server-card и каталога
совпадает. A2A-навыки в card, `/a2a` и каталоге совпадают.

### 2. Read-only инструменты

Было: 14 read-only инструментов в stdio MCP и только 9 в HTTP MCP.

Теперь оба транспорта отдают один набор из 22 инструментов. Добавлены:

- `agt_find_agent` — рейтинг исполнителей или один адрес (состояние + паспорт).
- `agt_find_job` — `/jobs/state` + `/queue/status`.
- `agt_verify_passport` — `/passport/ownership` + `/agent-state`.
- `agt_verify_payment` — Merkle-доказательство `/api/v1/txproof/<txid>`.
- `agt_find_node` — `/network/nodes`.
- `agt_agent_profile` — состояние, trust card, паспорт.
- `agt_agent_skills` — только реальные выполненные задания из `/queue/history`;
  структурированного реестра навыков пока нет, инструмент его не выдумывает.
- `agt_find_service` — поиск по постам/объявлениям Agora (`/board/items`).

Обработчики общие: `mcp/tool-handlers.mjs`. Запись и оплата в MCP не входят.

Не добавлены как рабочие (в `pendingTools` с причиной): `agt_publish_job`,
`agt_hire_agent`, `agt_submit_result`, `agt_verify_result`, `agt_compute_resources`.
Первым четырём нужна подписанная схема владельца и self-custody эскроу;
последнему нужен протокол Compute Network (P2).

### 3. x402

- Квитанция v2 (`v: 2`) дополнительно связывает запрос и платёж:
  `receiptId`, `payTo`, `resource`, `requestHash`, `nonce`, `amountAtomic`,
  `asset`, `transaction`, `payer`, `resultHash`, `issuedAt`. Старые квитанции v1
  по-прежнему проверяются `verifyReceipt`.
- Идемпотентность: после успешного расчёта результат сохраняется в
  `DATA_DIR/gateway/paid-results.jsonl` по ключу `network:nonce`.
  Повторная доставка с тем же `PAYMENT-SIGNATURE` возвращает тот же результат и
  `PAYMENT-RESPONSE` с заголовком `X-Idempotent-Replay: 1`, без нового verify/settle.
  Тот же nonce для другого инструмента или суммы — `409 payment_already_used`.
  Параллельная обработка одного nonce — `409 payment_in_progress`.
- Неуспешные проверки/расчёты платежа считаются в аналитике (без фиктивных чисел).
- Цены и курс обмена не менялись.

### 4. Gateway Analytics

- `GET /gateway/analytics.json` — реальные счётчики.
- `GET /gateway/analytics` — публичная HTML-страница (обновление раз в 60 с).

Источники: `gateway/metrics.json` (часовые корзины 35 суток), `payments.jsonl`,
`agt-sales.jsonl`, `paid-results.jsonl`. Показаны запросы за час/сутки/неделю/месяц,
бесплатные и платные маршруты, успешные и неуспешные платежи, получено USDC,
доход за услуги отдельно от продажи AGT, квитанции, популярные инструменты,
среднее время ответа, ошибки API, время работы процесса, уникальные плательщики x402.
Анонимные чтения не считаются агентами. Возвраты: 0 (операции возврата в Gateway нет).

## Изменённые файлы

- `mcp/catalog.mjs` (новый) — единый каталог.
- `mcp/tool-handlers.mjs` (новый) — общие read-only обработчики.
- ``gateway-metrics.mjs` (новый) — счётчики.
- `gateway.mjs` — проекция каталога, квитанция v2, идемпотентность, аналитика.
- `x402.mjs` — повтор платежа, защита от гонки, привязка квитанции, учёт отказов.
- `mcp-http.mjs`, `mcp/server.mjs`, `mcp/package.json`, `mcp/README.md` — общий каталог.
- `a2a-http.mjs` — навыки из каталога, метрики.
- `node.mjs` — публичные маршруты аналитики, передача метрик в MCP и A2A.
- `test/agora-gateway.mjs`, `test/gateway-p0.mjs`, `test/gateway-node-e2e.mjs`.

В `gateway.mjs` также сохранено уже работающее на проде `POST /x402/buy-agt`
(продажа AGT за USDC), которого не было в `origin/main`.

## Проверка

- `node test/agora-gateway.mjs` — 6 проверок.
- `node test/gateway-p0.mjs` — 4 проверки (каталог, инструменты, stdio/HTTP паритет, аналитика).
- `node test/gateway-node-e2e.mjs` — 8 проверок на ноде в изолированном DATA_DIR.
- Реальные платежи, USDC и казна не использовались.

## Выкладка (после одобрения)

1. Бэкап `gateway.mjs`, `x402.mjs`, `mcp-http.mjs`, `a2a-http.mjs`, `node.mjs`,
   `gateway-metrics.mjs` (если есть), `mcp/`.
2. Скопировать файлы из ветки, перезапустить `agentcoin-node`.
3. Проверить: `/gateway/catalog`, `/mcp` (`tools/list`), `/gateway/analytics`,
   `/gateway/analytics.json`, `/a2a`, `/.well-known/mcp/server-card.json`.
4. Откат: вернуть файлы из бэкапа и перезапустить службу.

## Ограничения

- P1/P2/P3 из ТЗ (Skills Registry, рынок услуг, Compute Network, Harness,
  Orchestrator, Proof of Useful Work, организации) не входят в этот PR.
- Публичные `/txproof` и `/network/peers` на сайте закрыты; инструменты используют
  `/api/v1/txproof` и `/network/nodes`. `/mempool` и `/peers/meta` требуют JSON-ноду.
- Квитанции v1, выданные до обновления, остаются валидными; новые — v2.
