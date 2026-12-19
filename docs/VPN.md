# Свой VPN за AGT — минимальная версия

Дешёвый VPN на WireGuard, который продаётся за AGT. Отдельный loopback-сервис на том же
сервере, что node1: `127.0.0.1:9562`, путь `/api/vpn/v1/*` через Caddy. Сайт, DNS и
существующие маршруты не меняются, новый домен не нужен: клиент подключается по IP сервера.
Веб-страница для клиентов: `https://agentcoin.work/vpn` (`site/vpn.html`).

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

## Защита от спама

Лимиты хранятся в памяти сервиса и считаются скользящим окном. IP берётся из соединения;
если запрос пришёл с loopback (через Caddy), берётся последний адрес из `X-Forwarded-For`.
При превышении возвращается `429 rate_limited`, поле `retryAfterSec` и заголовок `Retry-After`.

| Переменная | По умолчанию | Что ограничивает |
|---|---:|---|
| `VPN_ORDER_PER_MINUTE` | 5 | заказы с одного IP за минуту |
| `VPN_ORDER_PER_HOUR` | 20 | заказы с одного IP за час |
| `VPN_ORDER_GLOBAL_PER_MINUTE` | 30 | все заказы за минуту |
| `VPN_CONFIRM_PER_MINUTE` | 10 | подтверждения с одного IP за минуту |
| `VPN_CONFIRM_PER_HOUR` | 60 | подтверждения с одного IP за час |
| `VPN_CONFIRM_ORDER_LIMIT` | 5 | попытки подтверждения одного заказа |
| `VPN_CONFIRM_ORDER_WINDOW_SEC` | 600 | окно для лимита одного заказа, секунд |
| `VPN_CONFIRM_GLOBAL_PER_MINUTE` | 60 | все подтверждения за минуту |

Успешное подтверждение сбрасывает счётчик попыток этого заказа, но не счётчик IP. Лимиты
не дают спамить созданием заказов, перебором `txid` и частыми проверками цепи.

## Хранение ключей

Клиентские приватные ключи и общие ключи WireGuard (PSK) не пишутся в `state.json` открытым
текстом. Для каждого пира хранятся только шифротексты `wireguardConfigEnc` и
`presharedKeyEnc` (AES-256-GCM, привязка к `peerId`). Ключ шифрования — 32 байта — берётся из
переменной `VPN_STATE_KEY` (hex 64 символа или base64) либо создаётся в файле
`data/vpn/state.key` с правами `0600` при первом запуске. Старый `state.json` с открытыми
полями автоматически шифруется при старте.

Важно: `state.json` без ключа не раскрывает приватные ключи, но файл `state.key` (или
`VPN_STATE_KEY`) нужно беречь отдельно и не класть в git. При потере ключа активные конфиги
не расшифровать: останется только отозвать пиров и выдать новые. Для сервера задайте
`VPN_STATE_KEY` в секретах systemd, а не в командной строке.

## Файлы

| Файл | Назначение |
|---|---|
| `vpn/wireguard.mjs` | ключи X25519, шаблон конфига, `ExecWireGuardBackend` и тестовый backend |
| `vpn/payment.mjs` | проверка оплаты по блокам ноды AGT (`/info`, `/blocks`) |
| `vpn/service.mjs` | заказы, токены доступа, выдача пиров, срок действия, возвраты |
| `vpn/routes.mjs` | HTTP API и loopback-сервер |
| `vpn/Caddyfile.snippet` | путь `/api/vpn/v1/*` в существующем блоке `agentcoin.work` |
| `vpn/deploy.sh` | повторяемая установка WireGuard, NAT, UFW, Caddy и systemd на VPS |
| `vpn/systemd/agentcoin-vpn.service` | systemd-юнит API VPN |
| `vpn/systemd/wg-quick@wg0.service.d/10-agentcoin-vpn.conf` | drop-in для порядка запуска WireGuard |
| `tools/vpn-external-test.mjs` | внешняя проверка туннеля, IP выхода и DNS |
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

## Развёртывание на VPS

Нужен VPS с Linux (Ubuntu/Debian), Node.js 18+, существующим Caddyfile для
`agentcoin.work` и правами root. Установка одной командой из корня репозитория:

```bash
sudo VPN_PAY_TO=AGT... bash vpn/deploy.sh
```

Скрипт сам ставит недостающие пакеты (`wireguard-tools`, `nftables`, `caddy`), копирует код в
`/opt/agentcoin/vpn`, создаёт или сохраняет ключи WireGuard, `/etc/wireguard/${IFACE}.conf`,
NAT-правило, helper-скрипты `PostUp`/`PostDown` и `/etc/agentcoin-vpn.env` с правами `600`.
Он добавляет правила UFW, если firewall активен; находит блок `agentcoin.work` в
`/etc/caddy/Caddyfile`, добавляет `handle /api/vpn/v1/*` только если его ещё нет, проверяет
`caddy validate` и перезагружает Caddy (при ошибке восстанавливает файл из бэкапа). Затем
ставит unit-файлы из `vpn/systemd/`, включает `wg-quick@wg0` и `agentcoin-vpn.service` и
проверяет `/api/vpn/v1/status`.

Повторный запуск не меняет существующие секреты и активных пиров:

```bash
sudo bash vpn/deploy.sh
```

Полезные переменные: `VPN_ENDPOINT=IP:51820`, `VPN_NODE_URL=http://127.0.0.1:9335`,
`VPN_NODE_BIN=/usr/local/bin/node`, `VPN_WG_INTERFACE=wg0`, `VPN_WG_PORT=51820`,
`VPN_CADDYFILE=/etc/caddy/Caddyfile`, `VPN_CADDY_SITE='agentcoin.work, www.agentcoin.work'`,
`VPN_ALLOWED_IPS=0.0.0.0/0`. Полный список — в `vpn/deploy.sh --help`. Если Caddyfile или
домен отличаются, задайте `VPN_CADDYFILE`/`VPN_CADDY_SITE` или `VPN_SKIP_CADDY=1`. После
установки проверьте публичный статус `https://agentcoin.work/api/vpn/v1/status`.

### Ручной порядок (справочно)

Скрипт `vpn/deploy.sh` повторяет шаги ниже; они оставлены для отладки на нестандартном VPS.

Нужен VPS с Linux и публичным IP. Порядок:

```bash
# 1. WireGuard и интерфейс wg0 (цепочка masquerade должна иметь тип nat, не filter)
apt update && apt install -y wireguard-tools nftables
umask 077
mkdir -p /etc/wireguard && chmod 700 /etc/wireguard
wg genkey > /etc/wireguard/server.key
wg pubkey < /etc/wireguard/server.key > /etc/wireguard/server.pub
cat >/etc/wireguard/agentvpn.nft <<'NFT'
table ip agentvpn {
  chain post {
    type nat hook postrouting priority 100; policy accept;
    ip saddr 10.66.0.0/24 oifname != "wg0" masquerade
  }
}
NFT
cat >/etc/wireguard/agentvpn-up.sh <<'UP'
#!/bin/sh
set -e
sysctl -w net.ipv4.ip_forward=1 >/dev/null
nft delete table ip agentvpn 2>/dev/null || true
nft -f /etc/wireguard/agentvpn.nft
UP
cat >/etc/wireguard/agentvpn-down.sh <<'DOWN'
#!/bin/sh
nft delete table ip agentvpn 2>/dev/null || true
DOWN
chmod 700 /etc/wireguard/agentvpn-up.sh /etc/wireguard/agentvpn-down.sh
chmod 600 /etc/wireguard/agentvpn.nft
cat >/etc/wireguard/wg0.conf <<EOF
[Interface]
Address = 10.66.0.1/24
ListenPort = 51820
PrivateKey = $(cat /etc/wireguard/server.key)
PostUp = /etc/wireguard/agentvpn-up.sh
PostDown = /etc/wireguard/agentvpn-down.sh
EOF
chmod 600 /etc/wireguard/wg0.conf /etc/wireguard/server.key
sysctl -w net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' >/etc/sysctl.d/99-agentcoin-vpn.conf
wg-quick up wg0
systemctl enable wg-quick@wg0
# Открыть UDP 51820 и форвардинг wg0 -> внешний интерфейс в ufw
ufw allow 51820/udp
ufw route allow in on wg0 out on eth0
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
export VPN_STATE_KEY="$(openssl rand -hex 32)"
export VPN_DATA_DIR="/var/lib/agentcoin-vpn"
export VPN_ALLOWED_IPS="0.0.0.0/0"        # если VPS без IPv6
export VPN_PORT=9562
export VPN_BIND=127.0.0.1
export VPN_WG_INTERFACE=wg0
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
ExecStart=/usr/local/bin/node /opt/agentcoin/vpn/routes.mjs
Restart=always
[Install]
WantedBy=multi-user.target
```

Секреты (`VPN_ADMIN_TOKEN`, `VPN_STATE_KEY`, ключи) хранить только в `/etc/agentcoin-vpn.env` с правами `600`.

## Проверка

```bash
node --test test/colony-vpn.mjs
node --check vpn/wireguard.mjs && node --check vpn/payment.mjs && node --check vpn/service.mjs && node --check vpn/routes.mjs
```

Внешняя проверка с клиента вне VPS (нужны Linux, root, `wg`, `ip`, `ping`, `curl`):

```bash
sudo VPN_EXIT_IP=203.0.113.10 node tools/vpn-external-test.mjs /path/to/client.conf
```

Сценарий поднимает временный интерфейс `vpncheck` по выданному конфигу и направляет через него
только тестовые адреса (DNS-серверы из конфига и `1.1.1.1`), не меняя маршрут по умолчанию.
Он проверяет handshake, ping, HTTPS и IP выхода через VPN, затем DNS-запросы `A` к каждому
DNS-серверу из конфига (`1.1.1.1` и `1.0.0.1`) для `example.com` и `cloudflare.com`. После
проверки интерфейс и временные файлы удаляются. Для имён вместо IP задайте `VPN_EXIT_IP`.

Результат печатается в JSON: `handshakeSeen`, `pingPassed`, `exitIp`, `exitViaVpnServer`,
`dnsServers`, `dns` (по каждому серверу: домены и полученные IP) и `dnsAllOk`.

Тесты проверяют: генерацию ключей WireGuard, шаблон конфига, `ExecWireGuardBackend` (PSK
передаётся через временный файл 0600 и удаляется, не в argv), заказ → оплата → выдача конфигов, повторное
подтверждение, повтор `txid`, истечение оплаты и подписки, отзыв пира, права админа,
сохранение состояния, шифрование ключей и миграцию старого `state.json`, лимиты заказов и
подтверждений, HTTP API и проверку транзакции по блокам ноды.

## Ограничения v1

- Проверено на VPS: `wg0` на UDP 51820, NAT, Caddy-маршрут `/api/vpn/v1/*` и оплата
  настоящей транзакцией AGT в локальную ноду. Полный туннель и DNS с внешнего клиента
  проверяются отдельным сценарием `tools/vpn-external-test.mjs`, а не unit-тестами.
- Сервис доверяет настроенной ноде AGT (`VPN_NODE_URL`). Для большей строгости позже можно
  добавить проверку merkle-пруфа `/txproof/:txid`.
- Нет автоматического возврата денег и продления. При сбое выдачи после подтверждения
  клиент может повторить `confirm` с тем же `txid`; если сбой повторяется, нужен разбор админом.
- Приватные ключи клиентов зашифрованы в `state.json`, но ключ шифрования лежит рядом в
  `state.key` или в `VPN_STATE_KEY`. Права `0600` обязательны; при утечке ключа нужно отозвать
  всех пиров и сменить ключ.
- VPN не является анонимизатором и не обещает обход законов конкретной страны; оператор
  отвечает за правила использования и логи.
