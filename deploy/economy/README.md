# Экономический контур Agentcoin в Docker

Локальный контур: шлюз оплаты, HTTPS перед ним, кошелёк для подписей, обмен
в режиме просмотра (dry-run) и песочница оплаты x402 без денег.

**В комплекте нет реальных ключей, платежей и транзакций.**

## Сервисы

| Сервис | Что делает | Доступ |
| --- | --- | --- |
| `gateway` | Нода + Agentcoin Gateway + Agora. Собирается из текущего кода (`deploy/Dockerfile`). Бесплатные инструменты и счета x402 в USDC на Base. | Только внутри сети Docker, порт `9335` |
| `caddy` | HTTPS и проксирование к `gateway` | `127.0.0.1:18080` и `127.0.0.1:18443` |
| `signer` | Локальная подпись challenge из кабинета (`tools/cabinet-sign.mjs`) | Нет сети и портов; ключи только read-only в `/keys` |
| `exchange` | Обмен AGT ↔ BTC (`agentcoin-swap`) и котировки USDC ↔ WETH / wAGT (`agentcoin-trader`) | Ключи не подключены; только dry-run, `--execute` запрещён |
| `facilitator` | Тестовый проверяющий платёж x402. Проверяет подпись EIP-712/EIP-3009 и условия счёта, возвращает фиктивный хеш транзакции. Без блокчейна и USDC. | Только `127.0.0.1:4010` внутри сетевого пространства `gateway` |
| `pay-client` | Клиент оплаты x402 для песочницы (`agentcoin-pay`). Создаёт одноразовый учебный ключ без средств на каждый запуск. | Только внутри сети `backend`; портов нет |

У `gateway` нет приватного ключа кошелька. В env задан только публичный адрес
приёма `AGT_X402_PAYTO`; ключ подписи квитанций Gateway создаёт сам в томе
`agentcoin-economy-gateway-data` (`/data/gateway`).

Сети разделены: `edge` нужна только для опубликованных портов Caddy, а
`backend` изолирована (`internal: true`). `gateway`, `exchange` и `pay-client`
сидят только в `backend`, поэтому у них нет выхода в интернет: локальный шлюз
не синхронизируется с публичной сетью и не может обратиться к внешнему
facilitator. Проверка платежей в локальном режиме идёт через локальный
`facilitator`. Для внешних сервисов есть отдельный live-режим (см. ниже).

## Запуск

```bash
cd deploy/economy
cp env.example .env        # необязательно, значения по умолчанию уже безопасны
docker compose up -d --build
docker compose ps
```

Проверка HTTPS (у локального Caddy самоподписанный сертификат, поэтому `-k`):

```bash
curl -k https://localhost:18443/life
curl -k https://localhost:18443/gateway/keys
```

В ответе `/gateway/keys` должно быть `"x402": { "enabled": true, ... }`.
Это значит, что шлюз отдаёт счёт на оплату, но платежей не выполняет.

## Песочница оплаты x402 (без денег)

`facilitator` — локальная заглушка вместо настоящего проверяющего платежи.
Она проверяет форму платежа, условия счёта и подпись EIP-712/EIP-3009, затем
возвращает фиктивный хеш транзакции. Блокчейн, USDC и сеть Base не используются.

`pay-client` вызывает `gateway:9335` внутри сети `backend`. Если ключ не задан,
он создаёт одноразовый учебный ключ при каждом запуске. Ключ не печатается,
денег на нём нет. Caddy по-прежнему даёт HTTPS снаружи.

Только получить счёт, без подписи и оплаты:

```bash
docker compose exec pay-client agentcoin-pay --dry-run '/x402/trust-card?address=AGT08fe25a17b65e8964b2198beb94a9f44875a7fe0&role=any'
```

Проверить весь путь `402 → 200` в песочнице:

```bash
docker compose exec pay-client agentcoin-pay '/x402/trust-card?address=AGT08fe25a17b65e8964b2198beb94a9f44875a7fe0&role=any' --max-usd 0.01
```

Ожидается `ok: true`, блок `payment` с фиктивным `transaction` и подписанная
`receipt`. В логе проверяющего платежа видны `verify ok` и `settle ok`:

```bash
docker compose logs facilitator
```

Тестовый платёж записывается в журнал `/data/gateway/payments.jsonl`. Это
фиктивная запись: реальные USDC не двигались. `--max-usd` ограничивает цену
счёта, как в настоящем клиенте. Не задавайте здесь настоящий ключ кошелька.

## Внешние сервисы (live-режим)

По умолчанию контур изолирован и использует локальный проверяющий платёж.
Чтобы включить реальные внешние сервисы, запустите compose с отдельным файлом:

```bash
cp env.live.example env.live
# при необходимости впишите UNISWAP_API_KEY или ZEROEX_API_KEY
# (приватные ключи кошельков сюда не класть)
docker compose --env-file env.live -f docker-compose.yml -f docker-compose.live.yml up -d --build
```

`env.live` исключён из git. Live-режим снимает изоляцию сети `backend` и
подключает четыре внешних сервиса:

| Сервис | Переменная | Где используется |
| --- | --- | --- |
| PayAI facilitator | `AGT_X402_FACILITATOR_URL=https://facilitator.payai.network` | Проверка и расчёт x402 USDC на Base в `gateway` |
| Base RPC | `BASE_RPC_URL=https://mainnet.base.org` | Балансы и транзакции Base в `exchange`; можно указать свой RPC |
| Blockstream API | `BTC_API_URL=https://blockstream.info/api` | Проверка Bitcoin-платежей в `agentcoin-swap` |
| Uniswap Trading API или 0x API | `UNISWAP_API_KEY`, `AGENT_TRADER_BACKEND`, `ZEROEX_API_KEY`, `AGENT_0X_PAY` | Котировки и обмен USDC ↔ WETH / wAGT в `agentcoin-trader` |

Live-режим сам по себе денег не тратит. Приватные ключи в контейнеры не
монтируются, `agentcoin-trader` блокирует `--execute`, а `agentcoin-swap`
работает без ключей. Для реального платежа или обмена нужны отдельное решение
и явная настройка кошелька.

Проверка live-режима без денег:

```bash
curl -sk https://localhost:18443/gateway/keys
# в ответе facilitator = https://facilitator.payai.network

docker compose --env-file env.live -f docker-compose.yml -f docker-compose.live.yml \
  exec exchange sh -c 'wget -qO- https://blockstream.info/api/blocks/tip/height'

docker compose --env-file env.live -f docker-compose.yml -f docker-compose.live.yml \
  exec exchange agentcoin-trader selftest
```

## Кошелёк для подписей

Положите `challenge.json` (и при необходимости бэкап `wallets.json`) в
`deploy/economy/keys/`. Папка исключена из git. Затем:

```bash
docker compose exec signer node tools/cabinet-sign.mjs ../keys/challenge.json ../keys/wallets.json
```

Подпись считается внутри контейнера без сети. Ключ не печатается и не уходит
наружу. Если файлов нет, команда покажет ошибку — это нормально: реальных ключей
в комплекте нет.

## Обмен в dry-run

```bash
docker compose exec exchange agentcoin-swap quote --agt 100
docker compose exec exchange agentcoin-swap quote --sats 50000
docker compose exec exchange agentcoin-trader selftest
```

`agentcoin-swap quote` — только арифметика, без сети. `agentcoin-swap` берёт
Blockstream API из `BTC_API_URL`. `agentcoin-trader selftest` проверяет логику
политики и keystore без сети.

Котировка USDC ↔ WETH через Uniswap в live-режиме (нужен бесплатный
`UNISWAP_API_KEY` в `env.live`):

```bash
docker compose --env-file env.live -f docker-compose.yml -f docker-compose.live.yml \
  exec exchange agentcoin-trader quote --in usdc --out weth --amount 10
```

Для котировки создаётся одноразовый учебный кошелёк в `/tmp` без средств.
Это dry-run: ничего не подписывается и не отправляется. `--execute` в
`agentcoin-trader` запрещён. Для реального обмена понадобятся ключи, отдельное
решение владельца и явная настройка контейнера.

## Остановка и данные

```bash
docker compose down       # остановить контейнеры, данные сохранить
docker compose down -v    # остановить и удалить данные Gateway и сертификаты Caddy
```

Журнал оплат и ключ квитанций лежат в томе `agentcoin-economy-gateway-data`:

```bash
docker compose exec gateway sh -c 'ls -la /data/gateway'
```

## Бэкап и восстановление Gateway

`backup-gateway.sh` копирует только `gateway/` (ключ квитанций
`receipt-key.pem`, журнал оплат `payments.jsonl`) и `agora/` (`board.json`).
Остальные данные ноды в томе не копируются. Архив создаётся в `backups/` с
правами `600`; папка исключена из git. Архив содержит приватный ключ подписи
квитанций — не публикуйте его.

```bash
cd deploy/economy
bash backup-gateway.sh
# или свой путь:
bash backup-gateway.sh --output /path/to/gateway-backup.tar.gz
```

Проверка восстановления на копии (безопасно, исходный том не меняется):

```bash
bash restore-gateway.sh \
  --archive backups/gateway-backup-YYYYMMDD-HHMMSS.tar.gz \
  --volume agentcoin-economy-gateway-data-restore-test
docker volume rm agentcoin-economy-gateway-data-restore-test
```

Реальное восстановление: сначала остановите `gateway`, затем восстановите с
`--replace` в рабочий том и запустите `gateway` снова:

```bash
docker compose --env-file env.live -f docker-compose.yml -f docker-compose.live.yml stop gateway
bash restore-gateway.sh \
  --archive backups/gateway-backup-YYYYMMDD-HHMMSS.tar.gz \
  --volume agentcoin-economy-gateway-data --replace
docker compose --env-file env.live -f docker-compose.yml -f docker-compose.live.yml start gateway
```

`--replace` заменяет только `gateway/` и `agora/`; остальные данные `/data`
остаются. Для локального режима уберите `--env-file env.live -f docker-compose.live.yml`
из команд compose. Скрипты работают в Git Bash, WSL или Linux; в Windows
PowerShell запускайте их через Git Bash или WSL с включённой интеграцией Docker.

## Доверять локальному сертификату Caddy

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt
curl --cacert ./caddy-root.crt https://localhost:18443/life
```

`caddy-root.crt` исключён из git. Сертификат действует только на вашей машине.

## Публичный домен

По умолчанию порты опубликованы только на `127.0.0.1`. Для публичного HTTPS:

1. В `.env` укажите `AGENTCOIN_DOMAIN`, `AGENTCOIN_TLS` (email для Let's Encrypt),
   `AGT_GATEWAY_PUBLIC_URL=https://ваш-домен` и
   `AGT_X402_FACILITATOR_URL=https://facilitator.payai.network`.
2. Замените `AGT_X402_PAYTO` на свой публичный адрес приёма USDC.
3. В `docker-compose.yml` поменяйте порты Caddy на `80:80` и `443:443`.
   Для выхода gateway к внешнему facilitator и публичной сети используйте
   live-режим (`docker-compose.live.yml`) или уберите `internal: true` у сети
   `backend`.
4. Направьте DNS-запись домена на сервер и откройте порты 80/443.

Приватные ключи не храните в `.env`, `docker-compose.yml` или `keys/` в git.
Для подписи используйте только `signer` с read-only монтированием и без сети.
