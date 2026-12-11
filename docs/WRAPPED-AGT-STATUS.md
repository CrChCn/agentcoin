# wAGT: какие токены есть в репозитории и чем они отличаются

Дата: 2026-12-11. Короткая карта, чтобы один и тот же символ не означал
разные контракты. Все средства тестовые, аудита нет.

| Файл | Имя и символ | Кто выпускает | Где развёрнут | Роль |
| --- | --- | --- | --- | --- |
| `tools/wagt-cycle/contracts/WAGT.sol` | Wrapped AGT (test) / `wAGT` | только адрес `bridge`; повтор `depositId` → `deposit_replayed` | локальный hardhat, chainId 31337 | мостовой токен прототипа |
| `tools/wagt-cycle/contracts/TAGT.sol` | Test counterparty (test) / `tAGT` | любой, метод `faucet` | локальный hardhat | контр-токен для пула |
| `tools/wagt-cycle/contracts/WrappedAgentCoinTest.sol` | Wrapped AgentCoin Test / `twAGT` | оператор (`Ownable`), лимит на операцию, потолок выпуска, пауза минта | нигде | версия контракта из Remix, с ограничениями |
| `bridge/contracts/WrappedAGT.sol`, `BridgeGateway.sol` | WrappedAGT / BridgeGateway | роль `GATEWAY_ROLE`; выпуск m-of-n через `BridgeGateway` | локально, `bridge/deployments/hardhat.json`; **Base mainnet** — см. раздел ниже | боевой мост v1. Исходники восстановлены из `build-info`, сборка совпадает с артефактами байт-в-байт |

## Правила, которые из этого следуют

- В пул и в торговлю идёт `wAGT` из `WAGT.sol` (или `WrappedAGT` из моста),
  а не `twAGT`. У `twAGT` нет привязки к нативному AGT.
- `twAGT` нужен только для опытов: минт вручную, с потолком и паузой.
- Сжигание `twAGT` ничего не освобождает. У `WAGT.sol` сжигание пишет
  `agtRecipient`, по нему релейер отпускает нативный AGT.

## Тестовый ETH: где он есть на 2026-12-11

| Адрес | Ethereum Sepolia (11155111) | Base Sepolia (84532) |
| --- | --- | --- |
| `0x1711cc61dc1f9d545c0a82f3c920738f16f645e1` | 2.8848 ETH (кран дал 2.5, tx `0xb08845…e647f`) | 0 |
| `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` | 0.6959 ETH | 0 |

Сети не взаимозаменяемы: ETH из Sepolia не платит газ в Base Sepolia.

Оценка газа деплоя `twAGT` (измерена на Sepolia 2026-12-11): ~1.5e14 wei,
то есть ≈0.00015 ETH. 2.88 ETH хватает на тысячи деплоев.

Ключей в репозитории нет и быть не должно. Деплой делает владелец:

```sh
cd tools/wagt-cycle && npx hardhat compile
BASE_SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
DEPLOYER_KEY=0x... TWAGT_CHAIN_ID=11155111 \
TWAGT_MAX_SUPPLY=1000 TWAGT_MAX_MINT=100 npm run deploy:twagt
```

Для Base Sepolia — сначала мост `https://bridge.base.org` (Sepolia → Base
Sepolia), потом та же команда без `TWAGT_CHAIN_ID`.

## Мост в Base mainnet (задеплоен 2026-12-11)

Сеть Base, chainId `8453`. Артефакт: `bridge/deployments/base.json`.

| Контракт | Адрес | Транзакция |
| --- | --- | --- |
| `WrappedAGT` (Wrapped AGT / `wAGT`, 18 знаков) | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` | `0xf2ed4766…f4a606` |
| `BridgeGateway` | `0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4` | `0x8ea8ee91…b042cf` |

Параметры, прочитанные из контрактов после деплоя: `threshold` = 3 из 5
подписантов, `dstChainId` = 8453, `agentcoinChainId` = 7777 (якорь сети
источника; релеер обязан использовать то же число),
лимиты 1000 / 10000 / 100000 AGT, `mintPaused` = false,
`totalSupply` = 0, `totalMinted` = 0.

Первый деплой (якорь `0`, wAGT `0xB51Fd860…5Baee1`, шлюз
`0x35aE610F…c11418`) не используется: `agentcoinChainId` в контракте
неизменяем, поэтому при смене якоря адреса стали другими.

Что это значит: контракты живые, но выпуска нет. Пока в хранилище
моста не положен настоящий AGT, любой выпуск wAGT ничем не обеспечен.
Создание пула на DEX и включение релеера — отдельный шаг.

## Чего ещё нет

- На Sepolia и Base Sepolia мост не развёрнут. На Base mainnet мост
  развёрнут, но хранилище AGT не наполнено и релеер не включён.
- Пула на живом DEX нет. Локальный пул `TestPool.sol` повторяет математику
  Uniswap V2 (`x*y=k`, комиссия 0.3%), но это не Uniswap.
- Адреса для будущего пула и порядок шагов — `docs/AGENT-TRADING-STACK.md`,
  раздел 5.

Пошаговая инструкция деплоя `twAGT` на Base Sepolia:
`docs/TWAGT-DEPLOY-CHECKLIST.md`.

## Как собрать

```sh
cd tools/wagt-cycle
npm install
npx hardhat compile      # компилирует все четыре файла в contracts/
```

## Как проверить новый токен перед деплоем

1. `maxSupply` и `maxMintPerOp` задаются в конструкторе и не меняются.
2. Минт сверх лимита → `MintAboveOpLimit`, сверх потолка → `MintAboveSupplyCap`.
3. `setMintPaused(true)` останавливает минт; трансферы и сжигание работают.
4. Для тестнета брать символ `twAGT`, чтобы его не спутали с `wAGT` на Base.
