# wAGT Engine

Сервис для экономики wAGT на Ubuntu-сервере. Работает на node1 рядом с остальными сервисами Agentcoin, слушает только `127.0.0.1:8787`, публикуется через Caddy.

Развёрнут 15.12.2026 на node1 (Ubuntu 24.04): `https://agentcoin.work/engine/`.

## Что делает

1. **Монитор пула** — читает пул Uniswap V3 WETH/wAGT на Base через RPC: цена, тик, резервы, TVL, supply, доля резерва и пула. Обновление каждые 15 секунд.
2. **Платный API** — HTTP 402: клиент (AI-агент) платит wAGT на Base в казну, затем получает данные по заголовку `PAYMENT-SIGNATURE`.
3. **Публичная панель** — `GET /` показывает цену, резервы, TVL и состояние.

Приватные ключи не нужны. Сервис только читает сеть и проверяет входящие переводы wAGT. Ключи для отправки транзакций в него не попадают.

## Где работает

- Сервер: Ubuntu 24.04 (node1, `2.31.145.160`).
- Код: `/opt/wagt-engine/wagt-engine.mjs`.
- Данные: `/var/lib/wagt-engine/` (`state.json`, `payments.json`).
- Настройки: `/etc/wagt-engine/wagt-engine.env`.
- systemd: `wagt-engine.service`, порт `127.0.0.1:8787`.
- Наружу: `https://agentcoin.work/engine/...` через Caddy.

## Публичный адрес

- Панель: `https://agentcoin.work/engine/`
- Health: `https://agentcoin.work/engine/health`
- Пул: `https://agentcoin.work/engine/api/v1/pool`
- Платный API: `https://agentcoin.work/engine/api/v1/paid/market` (без оплаты — 402)
- Платный x402 (USDC на Base): `https://agentcoin.work/engine/x402/market` — $0.01 USDC за вызов, отдаёт снимок пула WETH/wAGT: цену wAGT в ETH и USD, резервы, TVL, выпуск wAGT, доли казны и пула, номер блока Base; без оплаты — 402

## Установка одной командой

```bash
sudo bash install-ubuntu.sh
```

Скрипт проверяет Node.js (20+), создаёт системного пользователя `wagt`, копирует файлы, создаёт конфиг и systemd-юнит, запускает сервис и печатает статус. Повторный запуск обновляет код и перезапускает сервис; существующий env-файл не перезаписывается.

## Проверка

```bash
curl -s http://127.0.0.1:8787/health
curl -s http://127.0.0.1:8787/api/v1/pool
curl -i http://127.0.0.1:8787/api/v1/paid/market
```

Первый вызов платного эндпоинта вернёт `402` и заголовок `PAYMENT-REQUIRED` (base64 JSON).

## Как оплатить

1. Клиент получает `402` с полями: `asset` (адрес wAGT), `payTo` (казна), `amount` (в wei), `network` (`eip155:8453`).
2. Клиент отправляет ERC-20 перевод wAGT на `payTo` в сети Base.
3. Повторяет запрос с заголовком:

```bash
curl -s -H 'PAYMENT-SIGNATURE: {"txHash":"0xВАШ_ХЕШ"}' \
  http://127.0.0.1:8787/api/v1/paid/market
```

Сервис проверяет чек транзакции: статус 1, событие Transfer wAGT на казну, сумму не меньше цены, свежесть блока. Один хеш транзакции можно использовать один раз.

Подробная безопасная проверка реального платежа 50 wAGT: [PAYMENT-CHECK.md](PAYMENT-CHECK.md).

Цены задаются в `wagt-engine.env`:

- `PRICE_MARKET_WAGT=50` — снимок пула и метрик.
- `PRICE_RISK_WAGT=100` — концентрация и риск-снимок (не официальная оценка Blockaid/MetaMask).

## Публикация через Caddy

Добавить содержимое `caddy-snippet.conf` внутрь существующего блока `agentcoin.work`, проверить и перезагрузить:

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
curl -s https://agentcoin.work/engine/health
```

## Управление

```bash
systemctl status wagt-engine
systemctl restart wagt-engine
journalctl -u wagt-engine -f
```

## Безопасность

- Сервис слушает только localhost; наружу — через Caddy.
- systemd-ограничения: отдельный пользователь, `ProtectSystem=strict`, `NoNewPrivileges`, запись только в `/var/lib/wagt-engine`.
- В конфиге нет ключей. Для приёма платежей нужен только публичный адрес казны.
- Использованные хеши платежей хранятся в `payments.json`; повторная оплата тем же хешем отклоняется.
- Приватный ключ для будущих действий (выставление ордеров, покупка wAGT) должен жить отдельно: в кастодиальном сервисе или в MetaMask, а не в этом процессе.

## Что подключать дальше

1. **x402-каталог**: зарегистрировать платные эндпоинты в Bazaar x402 (после публикации наружу).
2. **Данные агентов**: подключить проверку паспортов и репутации как отдельные платные эндпоинты.
3. **Аукцион/лестница**: отдельный воркер, который готовит calldata для MetaMask или подписывает через кастодиальный ключ с лимитами.
4. **Дашборд**: страница на сайте с ценами, заявками и статистикой платежей.
