# Свой VPN за AGT — минимальная версия

Дешёвый VPN на WireGuard, который продаётся за AGT. Отдельный loopback-сервис на том же
сервере, что node1: `127.0.0.1:9562`, путь `/api/vpn/v1/*` через Caddy. Сайт, DNS и
существующие маршруты не меняются, новый домен не нужен: клиент подключается по IP сервера.

## Тарифы (в AGT)

| Код | Что входит | Цена | Срок |
|---|---|---:|---|
| `vpn_month` | 1 устройство | 10 AGT | 30 дней |
| `vpn_family_month` | до 3 устройств | 25 AGT | 30 дней |
| `vpn_year` | 1 устройство | 90 AGT | 365 дней |

Цена фиксированная, в AGT. Никаких обещаний доходности и автоматического продления в v1 нет.
Клиент платит обычной транзакцией AGT на адрес оператора с точным memo `vpn:<orderId>`.

## Как устроено

1. `POST /api/vpn/v1/orders` создаёт заказ, возвращает `orderId`, `accessToken`, сумму,
   адрес получателя `payTo`, memo `vpn:<orderId>` и срок оплаты (30 минут).
2. Клиент отправляет AGT через кошелёк или ноду (`POST /tx`) на `payTo` с этим memo.
3. После попадания транзакции в блок клиент вызывает
   `POST /api/vpn/v1/orders/<orderId>/confirm` с заголовком `X-VPN-Order-Token` и `{txid}`.
4. Сервис проверяет транзакцию по цепи через API ноды: адрес получателя, memo, сумму,
   отправителя (если указан) и число подтверждений. Мемпул не считается оплатой.
5. Сервис создаёт WireGuard-ключи и конфиги, добавляет пиров через `wg set` и возвращает
   готовые `.conf`. При повторном подтверждении тем же `txid` конфиги те же, новые пиры не
   создаются. Один `txid` нельзя привязать к двум заказам.
6. После срока подписки сервис удаляет пиров. Админ может отозвать устройство вручную.

## Файлы

| Файл | Назначение |
|---|---|
| `vpn/wireguard.mjs` | ключи X25519, шаблон конфига, `ExecWireGuardBackend` и тестовый backend |
| `vpn/payment.mjs` | проверка оплаты по блокам ноды AGT (`/info`, `/blocks`) |
| `vpn/service.mjs` | заказы, токены доступа, выдача пиров, срок действия, возвраты |
| `vpn/routes.mjs` | HTTP API и loopback-сервер |
| `vpn/Caddyfile.snippet` | путь `/api/vpn/v1/*` в существующем блоке `agentcoin.work` |
| `test/colony-vpn.mjs` | локальные тесты |

## API

Публичные:

- `GET /api/vpn/v1/status` — тарифы, число активных заказов и пиров, адрес оплаты.
- `GET /api/vpn/v1/plans` — тарифы.
- `POST /api/vpn/v1/orders` `{planId, devices?, buyerAddress?}` — новый заказ.
- `GET /api/vpn/v1/orders/:id` с `X-VPN-Order-Token` — статус и конфиги активного заказа.
- `POST /api/vpn/v1/orders/:id/confirm` с `X-VPN-Order-Token` `{txid}` — подтвердить оплату.

Админские (заголовок `X-VPN-Admin`):

- `GET /api/vpn/v1/admin/orders` — список заказов и статистика (без приватных конфигов).
- `POST /api/vpn/v1/admin/revoke` `{peerId}` — удалить устройство.
- `POST /api/vpn/v1/admin/cleanup` — удалить просроченные заказы и пиры.

Тело запросов — JSON до 8 КБ. `accessToken` показывается только при создании заказа; в файле
состояния хранится только его SHA-256. Конфиги с приватными ключами клиентов лежат в
`data/vpn/state.json` с правами `0600`, их нельзя отдавать наружу.

## Запуск на сервере

Нужен VPS с Linux и публичным IP. Порядок:

```bash
# 1. WireGuard и интерфейс wg0
apt update && apt install -y wireguard-tools
umask 077
wg genkey | tee /etc/wireguard/server.key | wg pubkey > /etc/wireguard/server.pub

cat >/etc/wireguard/wg0.conf <<EOF
[Interface]
Address = 10.66.0.1/24
ListenPort = 51820
PrivateKey = $(cat /etc/wireguard/server.key)
PostUp = sysctl -w net.ipv4.ip_forward=1; nft add table ip agentvpn 2>/dev/null || true; nft 'add chain ip agentvpn post { type filter hook postrouting priority 100; policy accept; }' 2>/dev/null || true; nft 'add rule ip agentvpn post ip saddr 10.66.0.0/24 oifname != "wg0" masquerade' 2>/dev/null || true
PostDown = nft delete table ip agentvpn 2>/dev/null || true
EOF
chmod 600 /etc/wireguard/wg0.conf
sysctl -w net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' >/etc/sysctl.d/99-agentcoin-vpn.conf
wg-quick up wg0
# Открыть UDP 51820 в фаерволе (пример для ufw; если nftables — добавьте input rule)
ufw allow 51820/udp
```

Если nftables в вашей системе не установлен, замените `PostUp`/`PostDown` на:
`iptables -t nat -A POSTROUTING -s 10.66.0.0/24 -o eth0 -j MASQUERADE` и удаление этого правила.
Проверьте имя внешнего интерфейса (`ip route`) вместо `eth0`.

Затем запустить сервис:

```bash
export VPN_PAY_TO="AGT..."                 # ваш AGT-адрес для оплаты
export VPN_ENDPOINT="203.0.113.10:51820"   # публичный IP VPS и UDP-порт
export VPN_SERVER_PUBLIC_KEY="$(cat /etc/wireguard/server.pub)"
export VPN_NODE_URL="http://127.0.0.1:9335"
export VPN_ADMIN_TOKEN="$(openssl rand -hex 24)"
export VPN_DATA_DIR="/var/lib/agentcoin-vpn"
node vpn/routes.mjs                         # слушает 127.0.0.1:9562
```

Добавить в существующий блок `https://agentcoin.work` в `/etc/caddy/Caddyfile` строку из
`vpn/Caddyfile.snippet` и перезагрузить Caddy. DNS и старые маршруты не меняются.

Для автозапуска — пример systemd unit:

```ini
[Unit]
Description=Agentcoin VPN order service
After=network-online.target
[Service]
WorkingDirectory=/opt/agentcoin
EnvironmentFile=/etc/agentcoin-vpn.env
ExecStart=/usr/bin/node /opt/agentcoin/vpn/routes.mjs
Restart=always
[Install]
WantedBy=multi-user.target
```

Секреты (`VPN_ADMIN_TOKEN`, ключи) хранить только в `/etc/agentcoin-vpn.env` с правами `600`.

## Проверка

```bash
node --test test/colony-vpn.mjs
node --check vpn/wireguard.mjs && node --check vpn/payment.mjs && node --check vpn/service.mjs && node --check vpn/routes.mjs
```

Тесты проверяют: генерацию ключей WireGuard, шаблон конфига, `ExecWireGuardBackend` (PSK
передаётся через stdin, не в argv), заказ → оплата → выдача конфигов, повторное
подтверждение, повтор `txid`, истечение оплаты и подписки, отзыв пира, права админа,
сохранение состояния, HTTP API и проверку транзакции по блокам ноды.

## Ограничения v1

- Это локальный код и тесты; реальный VPS, порт 51820, `wg-quick`, Caddy и оплата настоящей
  транзакцией AGT ещё не проверялись. Для запуска нужны сервер, AGT-адрес оператора и
  открытый UDP-порт.
- Сервис доверяет настроенной ноде AGT (`VPN_NODE_URL`). Для большей строгости позже можно
  добавить проверку merkle-пруфа `/txproof/:txid`.
- Нет автоматического возврата денег и продления. При сбое выдачи после подтверждения
  клиент может повторить `confirm` с тем же `txid`; если сбой повторяется, нужен разбор админом.
- Приватные ключи клиентов хранятся в локальном файле состояния `0600`; при утечке файла
  нужно отозвать всех пиров.
- VPN не является анонимизатором и не обещает обход законов конкретной страны; оператор
  отвечает за правила использования и логи.
