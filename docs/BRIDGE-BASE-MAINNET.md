# Мост wAGT в Base mainnet (chainId 8453)

Короткий порядок: что проверить, чем деплоить, что выйдет, что делать после.
Деплой необратим: контракты без прокси, сменить логику можно только новым
развёртыванием.

## 0. Что готово

- `bridge/contracts/WrappedAGT.sol` и `bridge/contracts/BridgeGateway.sol` —
  исходники восстановлены из `build-info`, сборка совпадает с артефактами
  байт-в-байт (wAGT 4176 байт, gateway 7723 байта).
- `bridge/hardhat.config.cjs` — сети `base` (8453) и `baseSepolia` (84532).
- `bridge/scripts/deploy-bridge.mjs` — деплой, выдача `GATEWAY_ROLE`, пять
  проверок состояния, артефакт в `bridge/deployments/<сеть>.json`.
- Локальный прогон: 5 проверок OK, газ wAGT ~871k, gateway ~1.86M.

## 1. Что нужно до деплоя

| Что | Зачем |
| --- | --- |
| 5 адресов подписантов | выпуск wAGT только по 3 подписям из 5. Ключи — у разных людей, не у деплоера |
| адрес паузера | мгновенная остановка выпуска. Лучше мультисиг или отдельный кошелёк |
| ключ деплоера с ETH в Base | газ ~2.73M, при 0.006 gwei это ≈0.000017 ETH (копейки). Держи запас 0.0005 ETH |
| решение по лимитам | `MAX_MINT_PER_OP`, `WINDOW_VOLUME_CAP`, `NET_OUTSTANDING_CAP` в wei (по умолчанию 1000 / 10000 / 100000 AGT) |
| якорь `AGENTCOIN_CHAIN_ID` | число, которое войдёт в `eventId`. На стенде `0`. Должно совпадать с тем, что использует релеер. Выбери один раз и запиши |

Без хранилища с настоящими AGT токен wAGT не обеспечен: выпуск возможен
только по подписям, но экономически это обещание, а не мост. Хранилище и
политика 2-of-3 — отдельное решение владельца.

## 2. Деплой

```sh
cd bridge
npx hardhat compile            # или: node node_modules/hardhat/internal/cli/cli.js compile

export BASE_RPC_URL=https://mainnet.base.org
export DEPLOYER_KEY=0x...      # ключ деплоера, только в окружении
export BRIDGE_SIGNERS=0xaaa...,0xbbb...,0xccc...,0xddd...,0xeee...
export BRIDGE_THRESHOLD=3
export DEPLOY_PAUSER=0x...
export AGENTCOIN_CHAIN_ID=0
export MAX_MINT_PER_OP=1000000000000000000000      # 1000 AGT
export WINDOW_VOLUME_CAP=10000000000000000000000   # 10000 AGT
export NET_OUTSTANDING_CAP=100000000000000000000000 # 100000 AGT
export CONFIRM_DEPLOY=base     # защита от случайного запуска

node node_modules/hardhat/internal/cli/cli.js run --network base scripts/deploy-bridge.mjs
```

Скрипт остановится, если:

- сеть внешняя, а `CONFIRM_DEPLOY` не равен её имени;
- на деплоере нет газа;
- порог не согласуется с числом подписантов;
- подписантов меньше пяти и не задан `BRIDGE_SIGNERS`.

## 3. Что выйдет

```
[1/4] WrappedAGT        адрес, хеш
[2/4] BridgeGateway     адрес, хеш
[3/4] GATEWAY_ROLE      выдан шлюзу на wAGT
[4/4] 5 проверок        gateway.wag, hasRole, dstChainId, agentcoinChainId, threshold
```

Артефакт: `bridge/deployments/base.json` — адреса, хеши, параметры, результаты
проверок. Ключей в нём нет.

Проверка вручную: `https://basescan.org/address/<WrappedAGT>` и
`https://basescan.org/address/<BridgeGateway>`, затем «Read contract»:
`totalSupply` = 0, `hasRole(GATEWAY_ROLE, gateway)` = true, `threshold` = 3.

## 4. Сразу после деплоя

1. Админ-ключ (`DEFAULT_ADMIN_ROLE`) — в холодное хранение или мультисиг.
   Он может менять подписантов и лимиты.
2. Паузер — отдельный адрес, не деплоер.
3. Записать адреса в `site/dex.html` (`const DEPLOY`) и в этот файл.
4. Обеспечение: перевести AGT в хранилище и только потом выпускать wAGT.
5. Верификация кода на BaseScan: solc 0.8.24, optimizer 200, evmVersion cancun.
6. Не выдавать `GATEWAY_ROLE` никому, кроме шлюза.

## 5. Риски, которые остаются

- Контракт без прокси: ошибка в параметрах исправляется только новым деплоем.
- Смена подписантов — двумя шагами с задержкой `MIN_DELAY` (2 дня).
- Аудита нет. При реальных деньгах аудит обязателен до наполнения хранилища.
- `mintAttested` не отменяется при реорге исходной цепи — остаточный риск
  описан в `docs/BRIDGE-V1-REPORT.md`.
- Тонкий пул на Base = манипулируемая цена; это отдельный риск торговли.
