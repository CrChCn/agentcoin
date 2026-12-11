# twAGT в Remix: чек-лист деплоя на Base Sepolia

Только тестовые средства. Сеть — Base Sepolia (chainId **84532**), не
мейннет Base (8453) и не Ethereum (1).

Контракт: `tools/wagt-cycle/contracts/WrappedAgentCoinTest.sol`
(символ `twAGT`, имя «Wrapped AgentCoin Test», decimals 18).

## 0. Что нужно заранее

- MetaMask с отдельным тестовым аккаунтом (не тот, где лежат реальные ETH).
- Немного тестового ETH на Base Sepolia: хватает ~0.0005 ETH. Создание
  контракта ≈ 1.41 млн газа (измерено локально), байткод 8032 байта.
- Браузер с Remix: `https://remix.ethereum.org`.

## 1. Сеть

1. В MetaMask: «Add network» → «Add manually».
2. Заполнить: Network name `Base Sepolia`, RPC `https://sepolia.base.org`,
   Chain ID `84532`, Symbol `ETH`, Explorer `https://sepolia.basescan.org`.
3. Переключиться на Base Sepolia.
4. Проверка: в MetaMask видно сумму в ETH и адрес вида `0x…`. Если сеть не
   та, дальше не идти.

Кран для газа: `https://portal.cdp.coinbase.com/products/faucet` (нужен
аккаунт Coinbase) или `https://www.alchemy.com/faucets/base-sepolia`.

## 2. Код в Remix

1. Открыть `https://remix.ethereum.org`, слева выбрать «File explorer» →
   «Create new file» → имя `WrappedAgentCoinTest.sol`.
2. Вставить код из репозитория:
   `https://raw.githubusercontent.com/CrChCn/agentcoin/main/tools/wagt-cycle/contracts/WrappedAgentCoinTest.sol`
3. Remix сам подтянет OpenZeppelin 5.x по импортам. Если ругается на импорт —
   открыть «Solidity compiler» → включить «Auto compile», затем
   «Remixd/npm» не нужно, просто подождать загрузку.

## 3. Компилятор

1. Вкладка «Solidity compiler».
2. Version: **0.8.24** (ровно эта; не 0.8.34 из прошлой сессии).
3. EVM version: **paris** (как в `tools/wagt-cycle/hardhat.config.cjs`).
4. Optimizer: **off** (контракт маленький, 8 КБ — лимит 24 КБ).
5. Нажать «Compile». Должно быть зелёное и без предупреждений об ошибках.

## 4. Деплой

1. Вкладка «Deploy & run transactions».
2. Environment: **Injected Provider — MetaMask**.
3. Проверить строку «Custom (84532) network» под списком. Если там 1 или
   8453 — сменить сеть в MetaMask и перезагрузить страницу.
4. Contract: `WrappedAgentCoinTest`.
5. Поля конструктора, по порядку:
   - `testOperator` — адрес оператора. Для теста — свой адрес из MetaMask.
   - `maxSupply_` — потолок выпуска в wei. Пример: 1000 токенов =
     `1000000000000000000000`.
   - `maxMintPerOp_` — лимит одной операции в wei. Пример: 100 токенов =
     `100000000000000000000`.
6. Нажать «Deploy» и подтвердить в MetaMask.
7. Записать адрес контракта и хеш транзакции.

Потолок и лимит после деплоя поменять нельзя. Если ошибся в числах — новый
деплой, старый контракт просто не использовать.

## 5. Проверка чтения (вкладка «Deployed/Unlocked Contracts»)

Под адресом контракта нажать стрелку и проверить:

| Поле | Ожидаемое значение |
| --- | --- |
| `name` | Wrapped AgentCoin Test |
| `symbol` | twAGT |
| `decimals` | 18 |
| `maxSupply` | твоё число из шага 4 |
| `maxMintPerOp` | твоё число из шага 4 |
| `mintPaused` | false |
| `owner` | адрес оператора |
| `totalSupply` | 0 |
| `balanceOf(твой адрес)` | 0 |

## 6. Проверка минта (по шагам)

1. `mint(твой адрес, 10000000000000000000)` — 10 токенов. Подтвердить.
2. `balanceOf(твой адрес)` → `10000000000000000000`.
3. `totalSupply` → `10000000000000000000`.
4. `mint(твой адрес, 100000000000000000001)` — на 1 wei больше лимита.
   Ожидание: ошибка `MintAboveOpLimit`. Баланс не меняется.
5. `mint(твой адрес, 990000000000000000000)` (990 токенов) при потолке 1000 и
   уже выпущенных 10: сумма 1000 — проходит. Ещё один `mint` на 1 wei:
   ожидание `MintAboveSupplyCap`.
6. `setMintPaused(true)`, затем `mint(твой адрес, 1)`. Ожидание:
   `MintIsPaused`.
7. `setMintPaused(false)` — минт снова работает.
8. Чужая рука: сменить аккаунт в MetaMask на другой, вызвать
   `setMintPaused(true)`. Ожидание: `OwnableUnauthorizedAccount`.
9. `transfer(другой адрес, 1000000000000000000)` — переводы не зависят от
   паузы, проходят всегда.

Если на шагах 4–8 транзакция не отклонена, а прошла — контракт не тот, что в
репозитории. Остановиться и сравнить код.

## 7. Верификация на BaseScan (по желанию)

1. `https://sepolia.basescan.org/address/<адрес>` → «Verify and Publish».
2. В Remix: плагин «Flattener» → «Flatten WrappedAgentCoinTest.sol» → скопировать
   результат в однофайловое поле.
3. Compiler: `0.8.24`, EVM `paris`, optimizer off, constructor args —
   ABI-кодированные значения из шага 4 (BaseScan даст поле для них).

Без верификации контракт работает так же. Верификация нужна, чтобы код был
виден в explorer.

## 8. После деплоя

1. Дописать в `docs/WRAPPED-AGT-STATUS.md` строку: адрес, сеть, хеш, оператор.
2. Не выдавать `twAGT` за `wAGT`: в пул идёт `WAGT.sol`.
3. Если контракт нужен для пула на Base Sepolia — следующий шаг отдельный:
   `WAGT.sol` (bridge-минт) + `TestPool.sol`, и только потом ликвидность.

## Деплой скриптом вместо Remix

Если в Remix заходить не хочется, есть готовый скрипт:

```sh
cd tools/wagt-cycle
npx hardhat compile
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org \
DEPLOYER_KEY=0x... TWAGT_MAX_SUPPLY=1000 TWAGT_MAX_MINT=100 \
  npm run deploy:twagt
```

Он делает то же самое: проверяет chainId, баланс и аргументы, печатает
смету, деплоит, перечитывает поля контракта, выпускает 10 токенов на
деплоера и сверяет `balanceOf` с `totalSupply`.

- `TWAGT_MINT_TOKENS=10` — сколько выпустить (не больше `TWAGT_MAX_MINT`);
- `TWAGT_SKIP_MINT=1` — не выпускать ничего;
- `DRY_RUN=1` — без транзакции.

Ключ берётся только из окружения. Если оператор — не деплоер, скрипт
пропустит минт: права выпуска у оператора, а не у деплоера.

## Стоп-условия

Не нажимать «Deploy», если:

- chain id в MetaMask не 84532;
- компилятор не 0.8.24 или EVM не paris;
- в поле оператора стоит адрес не из твоего тестового аккаунта;
- `maxMintPerOp_` больше `maxSupply_` (контракт откажет с `bad_op_limit`);
- на балансе меньше 0.0003 ETH — не хватит на газ.
