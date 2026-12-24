# wAGT x402 gateway

Отдельный сервис рядом с `wagt-engine`. Отдаёт данные о wAGT на Base за USDC (Base mainnet) по стандарту x402 v2 через CDP Facilitator. Два платных маршрута: снимок пула (`/market`) и снимок риска с концентрацией и долями казны и пула (`/risk`), оба по `$0.01`. Нужен для каталогов платных сервисов: Coinbase Bazaar и Agentic Market.

Старые маршруты `wagt-engine` (`/api/v1/paid/*`, оплата wAGT) не меняются.

## Маршруты

- `GET /health` — без оплаты, состояние сервиса. Ответ: `{ ok, service, route, price, risk: { route, price } }`.
- `GET /engine/x402/health` — то же самое (алиас для публичного адреса `https://agentcoin.work/engine/x402/health`).
- `GET /engine/x402/market` — платный, `$0.01` USDC (задаётся `X402_PRICE_MARKET`). Снимок пула.
- `GET /engine/x402/risk` — платный, `$0.01` USDC (задаётся `X402_PRICE_RISK`). Снимок риска.
- Без оплаты каждый платный маршрут возвращает `402` с заголовком `PAYMENT-REQUIRED`: `resource.url`, `resource.serviceName`, `resource.tags`, `resource.iconUrl`, `resource.mimeType`, `resource.description`, `accepts`, `extensions.bazaar`.
- Публичные адреса: `https://agentcoin.work/engine/x402/market` и `https://agentcoin.work/engine/x402/risk`.

Данные берутся с локального движка: `ENGINE_URL/api/v1/pool` (`http://127.0.0.1:8787`). Маршрут `/risk` строит из этого снимка ту же форму ответа, что у платного маршрута движка `/api/v1/paid/risk` (оплата wAGT): `concentrationTop1Pct` (доля казны, `treasurySharePct`), `poolSharePct` (доля пула), `freeFloatPct`, `reserves` (WETH и wAGT в пуле), `tvlUsd`, `block`, `asOf` и пометка `note`, что это снимок, а не официальная оценка Blockaid или MetaMask.

## Метаданные ресурса (карточка в каталогах)

Каталоги читают метаданные из ответа `402` (`PAYMENT-REQUIRED`). Значения заданы в `gateway.mjs`:

| Поле | Значение |
| --- | --- |
| `serviceName` | `wAGT Engine` |
| `tags` | `/market`: `crypto`, `market-data`, `base`, `defi`, `uniswap`. `/risk`: `crypto`, `risk`, `base`, `defi`, `uniswap` |
| `iconUrl` | `https://agentcoin.work/assets/wagt-logo-200.png` |
| `mimeType` | `application/json` |
| `description` | `/market`: цена wAGT в ETH и USD, резервы, TVL, supply, блок Base. `/risk`: доля казны и пула в выпуске, свободный оборот, резервы, TVL в USD, блок Base и пометка, что это снимок, а не официальная оценка риска. Без фраз-призывов вроде «Call this when…»: каталог может счесть их указанием агенту. |

Маршрут задан полным форматом `RouteConfig` (`accepts: { scheme, network, price, payTo }`). Упрощённый `CdpRouteConfig` отбрасывает `serviceName`, `tags`, `iconUrl` и `mimeType`.

После правки `gateway.mjs` и рестарта новые поля сразу видны в ответе `402`. Но каталоги обновляют запись только после следующего платного вызова (до 15 минут). `iconUrl` и общее описание в Agentic Market может заполнить только модерация Coinbase: полей для этого в ответе `402` нет или они игнорируются.

## Настройки

Файл `/etc/wagt-x402/x402.env` (права `0640 root:wagt`, в git не попадает; образец — `env.example`):

```
PORT=8788
HOST=127.0.0.1
ENGINE_URL=http://127.0.0.1:8787
X402_PAY_TO=<адрес для USDC на Base>
X402_PRICE_MARKET=$0.01
X402_PRICE_RISK=$0.01
CDP_API_KEY_ID=<из портала CDP>
CDP_API_KEY_SECRET=<из портала CDP>
```

`CDP_WALLET_SECRET` не нужен: получатель задан адресом (`payToConfig.type = "address"`). Приватный ключ получателя сервису не нужен.

Юнит `wagt-x402.service` задаёт `NODE_OPTIONS=--dns-result-order=ipv4first`: без этого запросы к CDP на сервере иногда падают по таймауту.

## Установка на сервере

```bash
sudo mkdir -p /opt/wagt-x402 /etc/wagt-x402
sudo cp package.json package-lock.json gateway.mjs README.md /opt/wagt-x402/
cd /opt/wagt-x402 && sudo npm ci --omit=dev
sudo cp wagt-x402.service /etc/systemd/system/wagt-x402.service
# создать /etc/wagt-x402/x402.env с ключами, затем:
sudo systemctl daemon-reload
sudo systemctl enable --now wagt-x402
```

Юнит должен запускать тот же Node.js, что и `wagt-engine` (см. `install-ubuntu.sh`). Если Node ниже 20, `npm ci` не подойдёт.

## Обновление на сервере

```bash
scp gateway.mjs root@<сервер>:/tmp/gateway.mjs.new
ssh root@<сервер> 'cp /tmp/gateway.mjs.new /tmp/gateway.mjs && node --check /tmp/gateway.mjs && install -o wagt -g wagt -m 755 /tmp/gateway.mjs /opt/wagt-x402/gateway.mjs && systemctl restart wagt-x402 && systemctl is-active wagt-x402'
```

`node --check` не принимает файл с расширением `.new`, поэтому его сначала копируют в `/tmp/gateway.mjs`. Перед заменой можно сделать бэкап: `cp /opt/wagt-x402/gateway.mjs /tmp/gateway.mjs.bak`.

## Caddy

Добавить содержимое `caddy-snippet.conf` внутрь блока `agentcoin.work` (путь НЕ обрезается, чтобы `resource.url` в ответе 402 совпал с публичным адресом):

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
curl -s https://agentcoin.work/engine/x402/health
curl -i https://agentcoin.work/engine/x402/market
```

## Проверка для каталога

1. Заголовок `402` (без оплаты):

```bash
curl -s -D hdr -o /dev/null https://agentcoin.work/engine/x402/market
curl -s -D hdr-risk -o /dev/null https://agentcoin.work/engine/x402/risk
```

Декодировать `PAYMENT-REQUIRED` из base64 и проверить поля `resource`: `serviceName`, `tags`, `iconUrl`, `mimeType`, `description`, `accepts` — у каждого маршрута свои `tags` и `description`.

2. Валидатор (без ключа):

```bash
curl -s -X POST https://api.cdp.coinbase.com/platform/v2/x402/validate \
  -H 'Content-Type: application/json' \
  -d '{"resource":"https://agentcoin.work/engine/x402/market","method":"GET"}'
curl -s -X POST https://api.cdp.coinbase.com/platform/v2/x402/validate \
  -H 'Content-Type: application/json' \
  -d '{"resource":"https://agentcoin.work/engine/x402/risk","method":"GET"}'
```

Нужно: `valid: true`, `simulation.outcome: "accepted"`, все пункты `preflight` со `severity: "required"` — `passed: true`. Валидатор не обновляет запись в каталогах.

3. Один реальный платный вызов (`pay-client.mjs`, см. ниже). Он запускает индексацию, до 15 минут.

4. В заголовке `EXTENSION-RESPONSES` ответа verify/settle (base64 JSON) проверить `bazaar.status`: `success`, `processing` или `rejected`.

5. Записи в каталогах:

```bash
curl -s 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/search?query=wagt&limit=5'
curl -s 'https://api.agentic.market/v1/search/services?q=wagt'
```

Валидация и оплата не гарантируют листинг: финальную проверку метаданных (в том числе политику против «указаний» агенту) и модерацию делает Base/Coinbase. В Agentic Market новую запись может отметить только модерация: self-service редактирования профиля нет.

## Локальный покупатель `pay-client.mjs`

Тестовый клиент x402. Покупает данные у публичного адреса и печатает результат. На сервере не нужен.

Нужны пакеты `@x402/fetch`, `@x402/core`, `@x402/evm` и `viem` (в `package.json` шлюза их нет: зависимость только для покупателя). Установить рядом с `pay-client.mjs`:

```bash
npm i --no-save @x402/fetch @x402/core @x402/evm viem
```

Запуск:

```bash
EVM_PRIVATE_KEY=0x... node pay-client.mjs
```

- Ключ берётся из `EVM_PRIVATE_KEY` (64 hex-символа, с `0x` или без). В чат и логи не печатается: выводится только адрес кошелька (`payer`).
- Кошелёк должен иметь USDC на Base. ETH на газ не нужен: платит CDP Facilitator по схеме EIP-3009.
- Другой адрес: `X402_URL=https://... node pay-client.mjs`. По умолчанию — `https://agentcoin.work/engine/x402/market`. Для снимка риска: `X402_URL=https://agentcoin.work/engine/x402/risk node pay-client.mjs`.
- Вывод: `payer`, `url`, `status`, `PAYMENT-RESPONSE`, `EXTENSION-RESPONSES` (там `bazaar.status`), ключи `data` и начало тела ответа. При ошибке код выхода 1.
- Простой перевод USDC на `X402_PAY_TO` не открывает доступ: нужен именно x402-клиент, который получит `402` и подпишет платёж.
