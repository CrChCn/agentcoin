# Сеть Agentcoin (собственный EVM) и IPFS-нода

Здесь лежат конфиги собственной EVM-сети Agentcoin, её RPC и IPFS-ноды для иконки.
Секретов в репозитории нет. Инструкция по резервным копиям ключей: [KEY-BACKUP.md](./KEY-BACKUP.md).

## Параметры сети

| Параметр | Значение |
| --- | --- |
| Сеть | Agentcoin |
| Chain ID | `210000000` (`0xc845880`) |
| Network ID | `210000000` |
| Символ | `AGT` (18 знаков после запятой) |
| RPC | `https://agentcoin.work/rpc` |
| Сайт | `https://agentcoin.work` |
| Клиент | geth `1.13.15`, Clique, блок каждые 5 секунд |
| Сигнер | `0xa8cc909efa2e4a43cd01c43ec8342cb7c9c6904e` |
| Treasury (в генезисе) | `0xfac3b53e3529f0269d8fe6f820035c68ce896333` — 5 000 000 AGT |
| Баланс сигнера (в генезисе) | 1 000 000 AGT |
| Иконка (IPFS) | `bafkreifhj7hehtwbovgxwmktlogrhpr5zaywymicxai536v5vxobnuoyoq` |

Base (`chainId 8453`) остаётся отдельной сетью. Страницы сайта читают её через
`https://agentcoin.work/rpc/base`, а `/rpc` отдаёт только сеть Agentcoin.

## Контракты в сети Agentcoin

Задеплоены 26.12.2026 (London-совместимые артефакты, geth 1.13.15):

| Контракт | Адрес | Роли и параметры |
| --- | --- | --- |
| wAGT (Wrapped AGT) | `0xCcF6d60FFfcA036c449527FC76959A7167A9e64D` | admin и GATEWAY_ROLE — казна `0xfac3…6333`; начальный выпуск 100 000 wAGT в казне |
| ARC (AgentReputationCertificate) | `0xd03d4616399b51f5784e936cf710B7D38Da5c520` | admin и ATTESTOR_ROLE — казна; оплата 1000 wAGT или 0.002 AGT; порог 60 |
| AgentcoinFaucet | `0xa2947068c865f0574AF7599c391EFF1dDb13d340` | owner — казна; relayer — сигнер; выдача 0.01 AGT один раз на адрес |
| AGTC | `0xd4A84cD4FB9fb4aCb170909C717e141c504951f4` | ERC-20, 18 знаков; admin и MINTER_ROLE — казна; выпуск 1 000 000, в казне 900 000, на `0x449f…1498` — 100 000 |
| AGTV | `0x71e8Bdd9071e71Adf7A093664f20095D665a2A56` | ERC-20, 18 знаков; admin и MINTER_ROLE — казна; выпуск 1 000 000, в казне 900 000, на `0x449f…1498` — 100 000 |
| AGTQ | `0xCc2196Df108E10e6629939bA1EE60FaA80a8E561` | ERC-20, 18 знаков; admin и MINTER_ROLE — казна; выпуск 1 000 000, в казне 900 000, на `0x449f…1498` — 100 000 |

В сети Agentcoin нет USDC, поэтому `usdc` в ARC указывает на адрес wAGT, а `feeUsdc` равен 1000 wAGT. Функция `purchaseCertificateETH` принимает нативный AGT. Сигнер `0xa8cc…904e` после деплоя не имеет ролей в контрактах.

Деплой: `bridge/scripts/deploy-agentcoin.cjs`, параметры и хеши транзакций: `bridge/deployments/agentcoin.json`. Токены AGTC, AGTV, AGTQ: контракт `bridge/contracts/AgentcoinToken.sol`, деплой `bridge/scripts/deploy-agentcoin-tokens.cjs`, данные: `bridge/deployments/agentcoin-tokens.json`, выдача доли из казны: `bridge/scripts/distribute-agentcoin-tokens.cjs`. Сборка London-артефактов: `bridge/scripts/build-agentcoin-artifacts.cjs` (пишет в `bridge/artifacts-agentcoin/`). Кран: `bridge/scripts/deploy-agentcoin-faucet.cjs`, данные: `bridge/deployments/agentcoin-faucet.json`. Первый кран `0x49cE5994809e0cfDE1A16A4D7A5b3866F1640De3` (без gasless `claimFor`) пополнен на 10 000 AGT; его owner — казна, она может вывести остаток. Актуальный кран — `0xa2947068c865f0574AF7599c391EFF1dDb13d340`.

Сайт использует контракты через публичный RPC: страницы `/evm/` (параметры сети и кран), `/agents/nft/`, `/wagt/` и `/cabinet` (блок wAGT в сети Agentcoin).

Обозреватель сети: страница `/explorer/` и API `/api/explorer/*` (статус, токены, блоки, транзакции, адрес, транзакция по хэшу, блок по номеру). На странице есть кнопка «Добавить сеть Agentcoin в MetaMask». `explorer.mjs` слушает `127.0.0.1:18548`, читает локальный geth, держит в памяти до 20000 блоков (`AGENTCOIN_EXPLORER_MAX_BLOCKS`), 10000 транзакций (`AGENTCOIN_EXPLORER_MAX_TXS`), 10000 переводов токенов (`AGENTCOIN_EXPLORER_MAX_TRANSFERS`) и 5000 выдач крана. Индекс сохраняется в `/var/lib/agentcoin-explorer/state.json` (`AGENTCOIN_EXPLORER_STATE`, переопределить в юните через `Environment=`), поэтому переживает перезапуск; при смене цепи или уменьшении высоты индекс строится заново.

Страница адреса — `/explorer/address/<address>` (открывается напрямую и через поиск): API `GET /api/explorer/address/<addr>` возвращает баланс AGT, nonce, признак контракта, `tokenBalances` (wAGT, AGTC, AGTV, AGTQ — вызов `balanceOf`), `tokenTransfers` (переводы ERC-20 в обе стороны из событий `Transfer` всех контрактов токенов через `eth_getLogs` с нулевого блока, до 100 последних; старые переводы находятся и вне окна индекса), сделки из индекса и выдачи крана (события `Claimed`). Список токенов — в `GET /api/explorer/tokens` (константа `TOKENS` в `explorer.mjs`; поля `totalSupply` и `holdersCount` читаются из сети и индекса).

Страница токена — `/explorer/token/<address>` (или поиск по символу `wAGT`, `AGTC`, `AGTV`, `AGTQ`): API `GET /api/explorer/token/<addr>` возвращает выпуск (`totalSupply`), держателей с балансами (проверены `balanceOf`) и долями от выпуска, последние переводы. Держатели и переводы собираются из событий `Transfer` в индексе. На странице адреса названия токенов кликабельны и ведут на страницу токена.

Очередь транзакций: `GET /api/explorer/pending` читает `txpool_content` локального geth и отдаёт транзакции из `pending`/`queued` до 100 штук. На главной странице обозревателя есть блок «Ожидают подтверждения», он обновляется каждые 5 секунд. Страница транзакции сама обновляется каждые 4 секунды, пока транзакция в очереди или подтверждений меньше 6.

Валидаторы: `GET /api/explorer/validators` — список сигнеров Clique (`clique_getSigners`) и статистика по последним 200 блокам индекса: кто добывал блоки, сколько, последний блок. В Clique поле `miner` у блока нулевое; при одном сигнере все блоки окна относятся к нему. Страница — `/explorer/validators`, кнопка «Валидаторы сети» на главной.

Локальный geth запускается с `--http.api eth,net,web3,clique,txpool`; публичный RPC по-прежнему запрещает `txpool_*` и `clique_*` (`rpc-filter.mjs`).

Страница блока — `/explorer/block/<number>`: API `GET /api/explorer/block/<number>` (или `?number=`) читает блок из geth напрямую и возвращает поля блока, список транзакций с квитанциями (статус), выдачи крана и переводы токенов этого блока. Номера блоков в таблицах кликабельны.

Страница транзакции — `/explorer/tx/<hash>`: API `GET /api/explorer/tx/<hash>` (или `?hash=`) читает транзакцию и квитанцию из geth напрямую и расшифровывает известные события в поле `logs[].decoded`: `Transfer`, `Approval`, `Claimed`, `Withdrawn`, `RoleGranted`, `RoleRevoked`, `BurnRegistered`. Страница показывает блок «Что произошло», комиссию (`gasUsed × gasPrice`), статистику и таблицу событий с понятным описанием. Ссылки на хэши транзакций и адреса в таблицах кликабельны. Установка: `sudo install -m 755 explorer.mjs /opt/agentcoin-evm/explorer.mjs`, юнит `agentcoin-explorer.service`, правила из `caddy-explorer-snippet.conf`.

## Файлы

| Файл | Назначение |
| --- | --- |
| `genesis.json` | Генезис сети Agentcoin (chainId `210000000`, Clique, начальные балансы) |
| `agentcoin-evm.service` | systemd-юнит geth-ноды (RPC на `127.0.0.1:18545`) |
| `agentcoin-evm-backup.service` | шаблон systemd-юнита резервного сигнера (адрес подставляется скриптом) |
| `backup-signer-setup.sh` | установка второго сервера-сигнера: genesis, пароль, аккаунт, static-nodes, ufw, юнит |
| `connect-main-node.sh` | подключение второго узла к основному: static-nodes, `--maxpeers 5`, ufw, admin API на localhost |
| `print-enode.cjs` | вывод enode-адреса узла из `data/geth/nodekey` (публичный ключ) |
| `propose-backup-signer.cjs` | добавление сигнера голосованием `clique_propose` и ожидание результата |
| `rpc-filter.mjs` | Фильтр публичного JSON-RPC: блокирует `eth_sendTransaction`, `eth_accounts`, `personal_*` и подобные методы |
| `agentcoin-rpc-filter.service` | systemd-юнит фильтра публичного RPC (`127.0.0.1:18546`) |
| `explorer.mjs` | Индексатор и API обозревателя сети (блоки, транзакции, токены, адрес, транзакция по хэшу; индекс в `/var/lib/agentcoin-explorer/state.json`) |
| `agentcoin-explorer.service` | systemd-юнит API обозревателя (`127.0.0.1:18548`) |
| `caddy-explorer-snippet.conf` | Правила Caddy для `/api/explorer/*`, страниц `/explorer/tx/<hash>`, `/explorer/address/<addr>`, `/explorer/block/<number>`, `/explorer/token/<addr>`, `/explorer/validators` и редирект `/explorer` → `/explorer/` |
| `faucet-relayer.mjs` | Релей крана: `claimFor(address)` с оплатой газа сигнером, лимит 5 заявок/час на IP |
| `agentcoin-faucet-relayer.service` | systemd-юнит релея крана (`127.0.0.1:18549`) |
| `caddy-faucet-snippet.conf` | Правило Caddy для `/api/faucet/*` (релей крана) |
| `agentcoin-backup.sh` | Ежедневный зашифрованный бэкап ключей EVM и IPFS (AES-256-CBC, PBKDF2, OpenSSL) |
| `agentcoin-restore-check.sh` | Проверка восстановления из бэкапа ключей во временный каталог |
| `agentcoin-backup.service`, `agentcoin-backup.timer` | systemd-юнит и таймер ежедневного бэкапа ключей (03:30 UTC) |
| `agentcoin-chain-backup.sh` | Еженедельный зашифрованный бэкап `data/geth` с краткой остановкой geth |
| `agentcoin-chain-backup.service`, `agentcoin-chain-backup.timer` | systemd-юнит и таймер еженедельного бэкапа цепи (вс 04:00 UTC) |
| `agentcoin-ipfs.service` | systemd-юнит IPFS-ноды Kubo (иконка сети) |
| `caddy-snippet.conf` | Правила Caddy для `/rpc` и `/rpc/base*` |
| `ipfs-config.safe.json` | Безопасные настройки Kubo (без `Identity.PrivKey`) |

## Установка EVM-ноды

Все команды выполняются на сервере под root. Пути соответствуют unit-файлу.

1. Скачать geth `1.13.15` (нужен для Clique) и положить бинарник в `/opt/agentcoin-evm/geth`.

```bash
sudo install -d -m 755 /opt/agentcoin-evm
# бинарник geth 1.13.15 -> /opt/agentcoin-evm/geth
sudo chmod 755 /opt/agentcoin-evm/geth
```

2. Создать пароль и аккаунт сигнера. Пароль генерируется локально и не попадает в git.

```bash
sudo sh -c 'head -c 32 /dev/urandom | base64 > /opt/agentcoin-evm/password'
sudo chmod 600 /opt/agentcoin-evm/password
sudo /opt/agentcoin-evm/geth --datadir /opt/agentcoin-evm/data account new \
  --password /opt/agentcoin-evm/password
```

Для действующей сети адрес должен совпасть с `0xa8cc909efa2e4a43cd01c43ec8342cb7c9c6904e`
из `genesis.json`. Для новой сети адрес нового аккаунта нужно вписать в `extraData` (после
32 нулевых байт) и в `alloc` в `genesis.json`.

3. Инициализировать genesis и установить юнит.

```bash
sudo /opt/agentcoin-evm/geth --datadir /opt/agentcoin-evm/data init /opt/agentcoin-evm/genesis.json
sudo cp agentcoin-evm.service /etc/systemd/system/agentcoin-evm.service
sudo install -m 755 rpc-filter.mjs /opt/agentcoin-evm/rpc-filter.mjs
sudo cp agentcoin-rpc-filter.service /etc/systemd/system/agentcoin-rpc-filter.service
sudo systemctl daemon-reload
sudo systemctl enable --now agentcoin-evm agentcoin-rpc-filter
```

Проверка:

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
  http://127.0.0.1:18545
# ожидается {"jsonrpc":"2.0","id":1,"result":"0xc845880"}
```

## Правило Caddy

1. Сделать резервную копию конфига: `sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)`.
2. Вставить содержимое `caddy-snippet.conf` в блок `agentcoin.work { route { ... } }`
   (важно: `handle /rpc/base*` должен быть раньше общего fallback).
3. Проверить и применить:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

Проверка снаружи:

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
  https://agentcoin.work/rpc
# 0xc845880 — сеть Agentcoin

curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
  https://agentcoin.work/rpc/base
# 0x2105 — Base mainnet (8453)
```

## Установка IPFS-ноды (иконка сети)

Нода нужна, чтобы CID иконки был закреплён и доступен другим узлам IPFS.

1. Установить Kubo `0.43.2` в `/opt/agentcoin-ipfs/bin/ipfs` и инициализировать репозиторий:

```bash
sudo install -d -m 755 /opt/agentcoin-ipfs/bin /opt/agentcoin-ipfs/data
sudo env IPFS_PATH=/opt/agentcoin-ipfs/data /opt/agentcoin-ipfs/bin/ipfs init --profile=lowpower
```

2. Применить безопасные настройки из `ipfs-config.safe.json`. Например, скриптом на Python:

```bash
sudo python3 - <<'PY'
import json
cfg_path = '/opt/agentcoin-ipfs/data/config'
safe = json.load(open('ipfs-config.safe.json'))
cfg = json.load(open(cfg_path))
for k, v in safe.items():
    cfg.setdefault(k, {}).update(v) if isinstance(v, dict) else cfg.__setitem__(k, v)
json.dump(cfg, open(cfg_path, 'w'), indent=2)
PY
```

3. Открыть порт swarm в firewall и запустить сервис:

```bash
sudo ufw allow 4001/tcp comment 'IPFS swarm agentcoin'
sudo ufw allow 4001/udp comment 'IPFS swarm agentcoin'
sudo cp agentcoin-ipfs.service /etc/systemd/system/agentcoin-ipfs.service
sudo systemctl daemon-reload
sudo systemctl enable --now agentcoin-ipfs
```

4. Добавить иконку и закрепить её:

```bash
sudo cp site/assets/tokens/agt-512.png /opt/agentcoin-ipfs/agentcoin-icon.png
sudo env IPFS_PATH=/opt/agentcoin-ipfs/data /opt/agentcoin-ipfs/bin/ipfs add \
  --cid-version=1 --pin=true -q /opt/agentcoin-ipfs/agentcoin-icon.png
# ожидается CID: bafkreifhj7hehtwbovgxwmktlogrhpr5zaywymicxai536v5vxobnuoyoq
```

Если нода была offline во время `ipfs add`, объявить CID в DHT:

```bash
curl -s -X POST "http://127.0.0.1:5001/api/v0/routing/provide?arg=bafkreifhj7hehtwbovgxwmktlogrhpr5zaywymicxai536v5vxobnuoyoq"
```

Проверка: `https://gateway.pinata.cloud/ipfs/bafkreifhj7hehtwbovgxwmktlogrhpr5zaywymicxai536v5vxobnuoyoq`
должен вернуть PNG 512×512, 207 582 байта, SHA-256
`a74fce43cec1754d7b31535b8d13be3dc8316c3102b811ddfabdaddc16d1d874`.

## Обновление заявок в каталоги

- ChainList: PR https://github.com/ethereum-lists/chains/pull/9345
- MetaMask network-icons: PR https://github.com/MetaMask/contract-metadata/pull/2171

## Защита публичного RPC

`rpc-filter.mjs` перед geth проверяет каждый запрос:

- только `POST` с `application/json`; тело — до 128 КБ; батч — до 10 вызовов;
- на IP: 20 запросов/с, всплеск 40; общий лимит: 200 запросов/с, всплеск 400;
- `eth_sendRawTransaction`: 2 транзакции/с на IP, всплеск 10;
- при превышении — HTTP 429 и `Retry-After`; таймауты запроса 15 с, заголовков 10 с;
- методы подписи и отправки от разблокированного аккаунта (`eth_sendTransaction`, `eth_accounts`, `eth_sign`, `personal_*` и т. п.) запрещены. `eth_sendRawTransaction` разрешён: транзакцию подписывает кошелёк пользователя.
- Caddy для `/rpc` перезаписывает `X-Forwarded-For` и `X-Real-IP` реальным IP клиента, чтобы нельзя было обойти лимит подменой заголовка.
- `GET`/`HEAD` на `/rpc` (например, при открытии в браузере) возвращает короткую HTML-справку с параметрами сети и примером POST, а не ошибку JSON-RPC; вызовы RPC по-прежнему только `POST` с `application/json`.

## Кран AGT и релей

Контракт `AgentcoinFaucet` (`0xa2947068c865f0574AF7599c391EFF1dDb13d340`) выдаёт 0.01 AGT один раз на адрес. Обычный `claim()` требует газ в AGT, поэтому для новых адресов с нулевым балансом работает релей `faucet-relayer.mjs`: он вызывает `claimFor(address)` от сигнера (роль `relayer` в контракте) и оплачивает газ. Приватные ключи не читаются: используется разблокированный аккаунт локальной geth-ноды.

API (через Caddy, loopback `127.0.0.1:18549`):

- `GET https://agentcoin.work/api/faucet/info` — адрес крана, сумма, баланс, число выдач, пауза;
- `GET https://agentcoin.work/api/faucet/claimed?address=0x…` — получал ли адрес;
- `POST https://agentcoin.work/api/faucet/claim` с телом `{"address":"0x…"}` — выдать 0.01 AGT и вернуть хеш транзакции.

Ограничения: 5 заявок в час на IP, один адрес — одна выдача (проверяется в контракте), тело запроса до 4 КБ, адрес только `0x` + 40 hex. Caddy перезаписывает `X-Forwarded-For`/`X-Real-IP` реальным IP. Владелец (казна) может `setPaused(true)`, `setClaimAmount(...)`, `withdraw(...)`.

Установка:

```bash
sudo install -m 755 faucet-relayer.mjs /opt/agentcoin-evm/faucet-relayer.mjs
sudo cp agentcoin-faucet-relayer.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now agentcoin-faucet-relayer
```

Затем вставить `caddy-faucet-snippet.conf` в `route {}` Caddyfile перед `handle /explorer` и перезагрузить Caddy.

## Резервный сигнер (второй сервер)

Сейчас сеть производит блоки одним сигнером `0xa8cc…904e` на одном сервере. Второй узел на отдельном сервере с собственным ключом нужен, чтобы сеть продолжала работать при отказе основного. В Clique сигнеры добавляются голосованием (`clique.propose`), genesis при этом не меняется.

Что нужно: второй сервер (Ubuntu, root по SSH), его внешний IP, geth `1.13.15` (тот же бинарник), около 1 ГБ RAM. Порты: SSH и p2p `30399/tcp` между двумя серверами; наружу p2p не открывать.

### Шаг 1. Файлы на основном сервере

На рабочей машине из каталога `agentcoin/ops/agentcoin-evm` скопировать скрипты на основной сервер:

```bash
scp print-enode.cjs propose-backup-signer.cjs connect-main-node.sh \
  root@2.31.145.160:/opt/agentcoin-evm/
ssh root@2.31.145.160 'chmod 755 /opt/agentcoin-evm/*.cjs /opt/agentcoin-evm/*.sh'
```

Затем на основном сервере включить `admin` API только на localhost (это делает `connect-main-node.sh`, но enode нужен раньше) и перезапустить geth:

```bash
sed -i 's/--http.api eth,net,web3,clique,txpool /--http.api eth,net,web3,clique,txpool,admin /' /etc/systemd/system/agentcoin-evm.service
systemctl daemon-reload && systemctl restart agentcoin-evm
```

Вывести enode основного узла (публичный адрес, не секрет):

```bash
node /opt/agentcoin-evm/print-enode.cjs 2.31.145.160
# enode://<128 hex>@2.31.145.160:30399
```

### Шаг 2. Подготовить второй сервер

На второй сервер скопировать бинарник geth и файлы из `agentcoin/ops/agentcoin-evm` (можно с основного сервера):

```bash
# выполнять на основном сервере
ssh root@<IP2> 'mkdir -p /opt/agentcoin-evm'
scp /opt/agentcoin-evm/geth root@<IP2>:/opt/agentcoin-evm/geth
scp backup-signer-setup.sh agentcoin-evm-backup.service genesis.json print-enode.cjs \
  root@<IP2>:/opt/agentcoin-evm/
ssh root@<IP2> 'chmod 755 /opt/agentcoin-evm/geth /opt/agentcoin-evm/*.sh /opt/agentcoin-evm/*.cjs'
```

`backup-signer-setup.sh` берётся из репозитория (`ops/agentcoin-evm`), `print-enode.cjs` и `genesis.json` — оттуда же. Затем на втором сервере под root:

```bash
bash /opt/agentcoin-evm/backup-signer-setup.sh \
  "enode://<pubkey основного>@2.31.145.160:30399" 2.31.145.160
```

Скрипт создаёт случайный пароль keystore (не печатает), инициализирует genesis, создаёт новый аккаунт (печатает только адрес), пишет `static-nodes.json`, открывает p2p только для IP основного сервера, ставит и запускает `agentcoin-evm.service` с `--mine`. В конце он показывает адрес нового сигнера и локальный enode.

Вывести внешний enode второго сервера:

```bash
node /opt/agentcoin-evm/print-enode.cjs <IP2>
# enode://<128 hex>@<IP2>:30399
```

### Шаг 3. Связать узлы

На основном сервере:

```bash
bash /opt/agentcoin-evm/connect-main-node.sh \
  "enode://<pubkey второго>@<IP2>:30399" <IP2>
```

Скрипт сохраняет резервную копию юнита, прописывает `static-nodes.json`, меняет `--maxpeers 0` на `5`, открывает порт `30399` только для `<IP2>` в ufw, перезапускает geth и показывает `net_peerCount`, `clique_getSigners` и высоту блока. Ждём `net_peerCount = 0x1`. Второй узел догоняет цепь; проверка на втором сервере:

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' http://127.0.0.1:18545
curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"net_peerCount","params":[]}' http://127.0.0.1:18545
```

### Шаг 4. Пополнить аккаунт резервного сигнера

С рабочей машины, где лежит `bridge/.signers.env` (ключ казны, в чат не выводится):

```bash
cd agentcoin/bridge
node scripts/fund-backup-signer.cjs 0x<адрес второго сигнера> 10
```

Скрипт переводит 10 AGT из казны `0xfac3…6333` на новый адрес и показывает хеш, блок и новый баланс. Ключ казны не печатается. Пока адрес не стал сигнером, он только получает AGT и не производит блоки.

### Шаг 5. Добавить сигнера голосованием

На основном сервере (разблокированный сигнер уже добывает блоки):

```bash
node /opt/agentcoin-evm/propose-backup-signer.cjs 0x<адрес второго сигнера>
```

Скрипт вызывает `clique_propose(адрес, true)` на локальном geth основного узла и ждёт до 90 секунд, пока адрес появится в `clique_getSigners`. Голос попадает в следующий блок, и новый адрес становится сигнером. Проверка:

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"clique_getSigners","params":["latest"]}' \
  http://127.0.0.1:18545
```

В ответе должно быть два адреса. После этого оба узла по очереди производят блоки; если один сервер остановится, второй продолжает цепь. Интервал блоков может немного измениться (у Clique свои очереди подписи).

### Шаг 6. Проверка

- На обоих серверах `net_peerCount` = `0x1`, высота блока растёт, разница высот мала.
- `clique_getSigners` на обоих узлах возвращает два адреса.
- В обозревателе `/explorer/validators` видны два сигнера. В Clique поле автора блока пустое, поэтому при двух сигнерах обозреватель не может показать, кто именно подписал каждый блок, и пишет предупреждение — это ограничение отображения, не сети.
- В логах `journalctl -u agentcoin-evm -f` на обоих серверах нет ошибок подписи (`unauthorized signer`, `could not decrypt key`).

### Бэкап и отзыв

Ключ второго сигнера хранится в `/opt/agentcoin-evm/data/keystore` и `/opt/agentcoin-evm/password` второго сервера. Сделать зашифрованный бэкап (парольную фразу ввести в терминале, в git и чат не класть):

```bash
tar -C /opt -czf - agentcoin-evm/password agentcoin-evm/data/keystore \
| gpg --symmetric --cipher-algo AES256 -o /root/backups/agentcoin-backup-signer-$(date +%F).tar.gz.gpg
```

Отозвать сигнера (например, при подозрении на утечку): на основном сервере `clique_propose(0x<адрес>, false)` (через `curl` или поправив параметр в `propose-backup-signer.cjs`), дождаться, пока адрес исчезнет из `clique_getSigners`, и остановить сервис на втором сервере. Genesis менять не нужно.

## Автоматические бэкапы

На сервере включены два таймера:

- `agentcoin-backup.timer` — каждый день в 03:30 UTC (со случайной задержкой до 30 минут): ключи EVM, `genesis.json`, keystore, конфиг и ключи IPFS в `/var/backups/agentcoin-evm/agentcoin-evm-keys-*.tar.gz.enc`; хранятся последние 30 копий. Сервисы не останавливаются. Проверка восстановления: `/opt/agentcoin-evm/agentcoin-restore-check.sh`.
- `agentcoin-chain-backup.timer` — каждое воскресенье в 04:00 UTC: `data/geth` в `agentcoin-evm-chain-*.tar.gz.enc`; хранятся 4 копии. geth останавливается на время копирования (обычно 1–2 секунды), затем запускается; скрипт проверяет gzip, шифрование и расшифровку. Так как `agentcoin-rpc-filter` и `agentcoin-explorer` имеют `Requires=agentcoin-evm.service`, скрипт после запуска geth поднимает и их, и проверяет, что все три сервиса активны.

Архивы шифруются OpenSSL AES-256-CBC с PBKDF2. Ключ — `/root/.config/agentcoin-evm-backup/passphrase` (root, `chmod 600`). Его нужно скопировать offline отдельно от сервера; в git, чат и рядом с архивом не класть. Подробнее: [KEY-BACKUP.md](./KEY-BACKUP.md).

## Мониторинг

`ops/net-monitor/net-monitor.mjs` (таймер `agentcoin-net-monitor.timer`, раз в 3 минуты, Telegram через существующий `/root/.watchdog.env`) дополнительно проверяет EVM-сеть Agentcoin:

- публичный RPC `https://agentcoin.work/rpc`: доступность и `eth_chainId = 0xc845880`;
- рост высоты блока (если высота не меняется дольше `EVM_STALE_SEC` = 60 с — алерт);
- API обозревателя `/api/explorer/status`: готовность и отставание индекса (`EVM_LAG_BLOCKS` = 20);
- наличие кода контрактов wAGT, ARC и крана `AgentcoinFaucet`.

Переменные: `EVM_RPC`, `EVM_EXPLORER`, `EVM_STALE_SEC`, `EVM_LAG_BLOCKS`, `EVM_FAUCET_ADDRESS`. Алерты и восстановления уходят в Telegram, в суточный дайджест добавлена строка `EVM: height #… explorer #… contracts=ok`.

## Безопасность

- Никогда не коммитить `password`, `keystore`, `data/`, `config` IPFS, `.env` и архивы бэкапов.
- Не печатать приватные ключи, пароли и seed-фразы в чат и логи.
- Резервировать ключи только в зашифрованном виде. Подробности: [KEY-BACKUP.md](./KEY-BACKUP.md).
