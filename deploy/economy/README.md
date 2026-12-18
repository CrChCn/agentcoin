# Экономический контур Agentcoin в Docker

Локальный контур из четырёх сервисов: шлюз оплаты, HTTPS перед ним, кошелёк
для подписей и обмен в режиме просмотра (dry-run).

**В комплекте нет реальных ключей, платежей и транзакций.**

## Сервисы

| Сервис | Что делает | Доступ |
| --- | --- | --- |
| `gateway` | Нода + Agentcoin Gateway + Agora. Собирается из текущего кода (`deploy/Dockerfile`). Бесплатные инструменты и счета x402 в USDC на Base. | Только внутри сети Docker, порт `9335` |
| `caddy` | HTTPS и проксирование к `gateway` | `127.0.0.1:18080` и `127.0.0.1:18443` |
| `signer` | Локальная подпись challenge из кабинета (`tools/cabinet-sign.mjs`) | Нет сети и портов; ключи только read-only в `/keys` |
| `exchange` | Расчёт обмена AGT ↔ BTC (`bridge/scripts/swap.mjs`) | Сеть есть, ключи не подключены; только dry-run |

У `gateway` нет приватного ключа кошелька. В env задан только публичный адрес
приёма `AGT_X402_PAYTO`; ключ подписи квитанций Gateway создаёт сам в томе
`agentcoin-economy-gateway-data` (`/data/gateway`).

Сети разделены: `edge` нужна только для опубликованных портов Caddy, а
`backend` изолирована (`internal: true`). `gateway` и `exchange` сидят только
в `backend`, поэтому у них нет выхода в интернет: локальный шлюз не
синхронизируется с публичной сетью и не может провести платёж через
facilitator. Для публичного режима это меняется осознанно (см. ниже).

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

Проверка счёта x402 без оплаты:

```bash
curl -i -k 'https://localhost:18443/x402/trust-card?address=AGT08fe25a17b65e8964b2198beb94a9f44875a7fe0&role=any'
```

Ожидается ответ `402 Payment Required` и заголовок `PAYMENT-REQUIRED`.
Никакой ключ не подписывает и не отправляет платёж.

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
docker compose exec exchange node bridge/scripts/swap.mjs quote --agt 100
docker compose exec exchange node bridge/scripts/swap.mjs quote --sats 50000
```

`quote` — только арифметика, без сети. Скрипт `swap.mjs` и без `--execute`
ничего не отправляет, а в контейнер не смонтированы ключи. Для реального обмена
понадобятся ключи, `--execute` и отдельное осознанное решение владельца.

## Остановка и данные

```bash
docker compose down       # остановить контейнеры, данные сохранить
docker compose down -v    # остановить и удалить данные Gateway и сертификаты Caddy
```

Журнал оплат и ключ квитанций лежат в томе `agentcoin-economy-gateway-data`:

```bash
docker compose exec gateway sh -c 'ls -la /data/gateway'
```

## Доверять локальному сертификату Caddy

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt
curl --cacert ./caddy-root.crt https://localhost:18443/life
```

`caddy-root.crt` исключён из git. Сертификат действует только на вашей машине.

## Публичный домен

По умолчанию порты опубликованы только на `127.0.0.1`. Для публичного HTTPS:

1. В `.env` укажите `AGENTCOIN_DOMAIN`, `AGENTCOIN_TLS` (email для Let's Encrypt)
   и `AGT_GATEWAY_PUBLIC_URL=https://ваш-домен`.
2. Замените `AGT_X402_PAYTO` на свой публичный адрес приёма USDC.
3. В `docker-compose.yml` поменяйте порты Caddy на `80:80` и `443:443`,
   а у сети `backend` уберите `internal: true` (иначе у gateway нет выхода
   к facilitator и публичной сети).
4. Направьте DNS-запись домена на сервер и откройте порты 80/443.

Приватные ключи не храните в `.env`, `docker-compose.yml` или `keys/` в git.
Для подписи используйте только `signer` с read-only монтированием и без сети.
