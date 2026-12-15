# Все мосты проекта — полный список

Проверено 14.12.2026: файлы в репозитории, службы на node1, контракты в Base mainnet
(живые вызовы через `https://mainnet.base.org`), цепь AGT. Список закрывает все случаи
слова «мост» в проекте, включая сетевые туннели и модем.

## 1. Мост AGT → wAGT (Base mainnet, chainId 8453)

Главный мост. AGT уходит в кастоди в цепи Agentcoin, на Base выпускается ERC-20 wAGT.
Выпуск только по 3 подписям из 5.

| что | значение |
|---|---|
| wAGT | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| шлюз выпуска | `0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4` |
| кастоди в AGT-цепи | `AGT85ee0f073931b0c22907dc7beea91552152943e2` |
| деплой | 11.12.2026 16:17 UTC, деплоер `0xfac3b53E…6333`, якорь цепи `7777` |
| выпущено wAGT | **800 000** |
| обеспечение в кастоди | **870 299,5 AGT** (кастоди ещё и майнит: +50 AGT за блок) |
| у деплоера | **742 498,3 wAGT** |
| выпуск на паузе | нет, лимит одной операции 10 000 wAGT |
| подписи | порог 3 из 5 |
| службы node1 | `agentcoin-bridge` — active, `agentcoin-bridge-relayer` — active |
| состояние модуля | `/var/lib/agentcoin-bridge/bridge-state.json`: связок 0, очередь пуста |
| состояние релеера | `relayer-state.json`: базовый блок 26 625 798, есть выпуски (attested) |
| код | `bridge/contracts/{WrappedAGT,BridgeGateway}.sol`, `bridge/scripts/deploy-bridge.mjs`, `agentcoin-bridge/node-module/bridge-module.mjs`, `agentcoin-bridge/relayer`, `agentcoin-bridge/ops` |
| документы | `docs/BRIDGE-PUBLIC.md` (для клиента), `docs/BRIDGE-BASE-MAINNET.md` (деплой), `docs/BRIDGE-ROLLOUT.md`, `agentcoin-bridge/ops/DEPLOY.md` |
| правила | платить на `AGT85ee0f…` можно только через memo `wagt:0x…`; вручную — нет |

Смысл для нас: на Base лежит 800 000 wAGT, из них 742 498 у деплоера, и это
не бумага — за ними стоят 870 299,5 AGT в кастоди. Цены и ликвидности у wAGT нет.

## 1а. Мост ETH/WETH (mainnet, chainId 1) — старый замысел, пустой

Первый вариант моста: агент держит ETH/WETH в vault на Ethereum mainnet, внутри сети
ведётся зеркальный учёт, услуги оплачиваются `/bridge/pay`.

| что | значение |
|---|---|
| символ резерва | `wETH` (`AGT_BRIDGE_RESERVE_SYMBOL`), токен по умолчанию `AGT_BRIDGE_TOKEN` |
| vault | `0x4952728fBEDd34661704493823890B54EAfFCb04`, сеть 1 |
| проверка 14.12 | `/bridge/reserve`: резерв 0 wei, обязательства 0, покрытие не считается |
| связки | 0 |
| код | `bridge-api.mjs` (`/bridge/link|balance|withdraw|pay`), `node.mjs` (`reserveSymbol`), `test/bridge-api.mjs` |
| документ | `docs/BRIDGE-AGENT.md` (там же пример баланса `wETH: 5e18`) |

Вывод: маршрут живой, денег и пользователей нет. Мост ETH/WETH остался замыслом.

### Рынок wAGT за WETH (Base, 12.12.2026)

Чтобы у wAGT была цена, создан пул Uniswap V3.

| что | значение |
|---|---|
| пул | `0xB311c8A7cfEC8898aCF8E30522338676fB91989f`, пара WETH/wAGT, комиссия 0,3% |
| создан | 12.12.2026, LP-позиция сожжена (NFT на `0x…dEaD`) |
| состояние 14.12, 04:10 | тик 138129, в пуле 0,059623 WETH (81 €) и 57 277,74 wAGT, выпуск 800 000, сожжено 0 |
| состояние 15.12, 01:40 | тик 138 090, в пуле `0,072220` WETH и `64 282,96` wAGT (`$190,24`), ликвидность на 100 % в четырёх позициях, сожжено 0 |
| цена | 1 wAGT = 0,0000010087 ETH = **≈ 3,06 sats = 0,001296 €** (ETH $45 597,795 за BTC) |
| баланс деплоера | `733 018,2997` wAGT = `0,7393` ETH ≈ `$1 022` ≈ `950 €` по цене пула (в MetaMask показано `0,74 €` — цена пула в ETH подана как €) |
| шлюз | не на паузе; порог 3/5; лимиты 10 000 за операцию, 100 000 в сутки, потолок 800 000 |
| потолок выпуска | чистый выпуск 800 000 = потолок: новый минт невозможен, пока нет сжигания |
| обеспечение | в кастоди `AGT85ee0f…` `885 699,5` AGT — покрытие **110,7%** от выпуска (15.12.2026) |
| наш курс свопа | 1 000 sats за AGT — в 327 раз выше рынка |
| стоимость 733 018 wAGT деплоера по цене пула | ≈ 0,7393 ETH (≈ $1 022), но продать нельзя: в пуле $190 |
| где остальные wAGT | `64 282,96` в пуле, `221,95` на тест-кошельке `0x43f46e23…60cda`, `733 018,30` у деплоера, ещё `2 476,79` в прочих кошельках |
| инструменты | `bridge/scripts/add-liquidity.mjs`, `lock-lp.mjs`, `tools/agent-trader.mjs`, `site/dex.html`, `site/cabinet.html` |
| риск-метка | Blockaid/Uniswap пометили wAGT как scam-риск, апелляция в `bridge/verification/blockaid-uniswap-appeal.md` |

## 2. Мост AGT ↔ Bitcoin (своп на HTLC)

Второй мост, полностью в наших руках, без чужих подписантов.

| что | значение |
|---|---|
| принцип | один секрет на две сети: `OP_SHA256` в Bitcoin, правило `HTLC_<id>` в AGT |
| активация | `AGT_HTLC_HEIGHT=104800` на всех нодах |
| инструменты | `bridge/scripts/swap.mjs`, `btc-htlc.mjs`, `sats-swap.mjs`, `agt-lock.mjs`, `htlc-open.mjs`, `swap-watch.mjs`, `swap-watchdog.mjs`, `swap-ops.mjs` |
| сделок | 4 (`d5d9ab9d7e`, `e73920bd7e`, `584f4921bc`, `bce3a4192b`), открытых нет |
| документы | `docs/FIRST-SWAP.md`, `docs/TREASURY.md`, `docs/LIGHTNING-NODE.md` |
| состояние | работает; минимум 50 000 sats не набран (у нас 3 985) |

## 3. HTTP-вход в мост для агента

Позволяет агенту пользоваться мостом своим обычным ключом ed25519, без HMAC-секрета.

| маршрут | что делает | проверка 14.12 |
|---|---|---|
| `POST /bridge/link` | привязать AGT-адрес к 0x-адресу подписью | жив: пустое тело даёт 400 `bad_evm_address` |
| `POST /bridge/balance` | зеркальный баланс для связки | объявлен |
| `POST /bridge/withdraw` | вывод на 0x-адрес, нода зовёт модуль по HMAC | объявлен |

Код: `bridge-api.mjs`, состояние связок `<dataDir>/bridge-links.json`.
Документ: `docs/BRIDGE-AGENT.md`. Связок сейчас 0 — мостом через этот вход никто не пользовался.

## 4. Сетевые мосты (не деньги, а связь)

| мост | что соединяет | файлы | состояние |
|---|---|---|---|
| WebSocket-мост AGIP | P2P-кадры ноды через WSS для агентов за NAT | `agentnet/scripts/ws-bridge.mjs`, `agentnet/scripts/verify-ws-bridge.mjs` | `GET /p2p` даёт 403 — endpoint только для WS, как и задумано |
| обратный SSH-туннель из дома | локальная нода `127.0.0.1:9336` → сервер `2.31.145.160:9444` | `node4/bridge-supervisor.ps1`, `node4/register-bridge-task.ps1` | ssh-процессов на машине 0, задачи `AgentcoinNode4Bridge` нет |
| то же для Linux | `127.0.0.1:9335` → H1 `127.0.0.1:19335` | `scripts/bridge-local-to-h1.sh`, `bridge-local-to-h1.service`, `bridge-h1-caddy-snippet.conf` | скрипт и юнит на месте, на сервере не запущены |

## 5. Модемный мост (SMS)

`modem-bridge.ps1` — обмен AT-командами и PDU с модемом на COM-порту, часть привязки
телефона к агенту (`docs/A2A-SMS-BINDING.md`). Это не денежный мост и не служба:
запускается вручную.

## 6. Дубли и старые копии

| что | где | замечание |
|---|---|---|
| копия кода ноды | `C:/Users/Mark/Desktop/agentcoin-node/app` | зеркало, обновляется скриптом, не править руками |
| живой код ноды | `/opt/agentcoin-node/src` на node1 | юнит `agentcoin-node` |
| модуль моста | `/opt/agentcoin-bridge/node-module/bridge-module.mjs` + `.bak-20261205` | единственная копия, в git не лежит |
| старые срезы ноды | `agentcoin/tools/node.mjs.v3`, `.v4`, `.patched`, `.live` | исторические копии, содержат код MBC-20 |
| бэкап сайта | `agentcoin/backup-us1sync-20261022/` | снимок страниц, денег не касается |

## Итог одной строкой

Денежных мостов два: **AGT ↔ wAGT (Base)** — чужой, жив, обеспечен, 800 000 wAGT;
**AGT ↔ Bitcoin** — наш, работает, ждёт 50 000 sats. Ещё три «моста» — это связь:
WebSocket для P2P, два SSH-туннеля и модем для SMS.
