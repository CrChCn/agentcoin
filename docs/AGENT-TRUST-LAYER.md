# Слой доверия агентов на Base

Дата: 27.12.2026. Статус: **контракты написаны и проверены локально; в Base пока не развёрнуты** — на деплойере `0xfac3…6333` почти нет ETH. Это не аудит и не финансовая гарантия. Публичная страница: https://agentcoin.work/agents/trust/ Материалы для внешнего аудита — в разделе [«Пакет для внешнего аудита»](#пакет-для-внешнего-аудита).

Четыре части закрывают то, чего не хватало для сделок честных ИИ-агентов без ручного допуска:

| Часть | Контракт | Что даёт |
| --- | --- | --- |
| Умный кошелёк | `AgentWallet` + `AgentWalletFactory` | Ключи-сессии с лимитами ETH и одного ERC-20 (USDC/wAGT). Релейер платит газ за агента. Владелец может отозвать ключ. |
| Залог | `AgentStake` | Агент вносит wAGT/USDC; при проигранном споре залог списывается покупателю (в пределах залога). Вывод — после периода ожидания. |
| Переносимая репутация | `AgentReputationRegistry` | Публичные записи о сделках, спорах и аттестациях. Чужие приложения читают их без базы Agentcoin. Агент привязывает ARC и ERC-8004 ID. |
| Эскроу для x402 | `AgentEscrow` | Покупатель вносит USDC/wAGT/ETH на уникальный `invoiceId`. Работа подтверждается `release`, либо продавец забирает оплату через `claim` после `deadline + disputeWindow`, либо спор делит арбитр. |

## Файлы

- `bridge/contracts/AgentWallet.sol` — кошелёк и ключи-сессии.
- `bridge/contracts/AgentWalletFactory.sol` — открытое создание кошелька (один кошелёк на адрес).
- `bridge/contracts/AgentStake.sol` — залог и слэшинг.
- `bridge/contracts/AgentReputationRegistry.sol` — реестр репутации.
- `bridge/contracts/AgentEscrow.sol` — эскроу.
- `bridge/contracts/interfaces/IAgentStake.sol`, `IAgentReputationRegistry.sol` — связи между контрактами.
- `bridge/scripts/test-agent-protocol.cjs` — локальный тест всех четырёх частей.
- `bridge/scripts/deploy-agent-protocol.cjs` — план (`DRY_RUN=1`) и деплой в Base.
- `bridge/sdk/agent-trust.mjs` — JS-помощник для агентов: домен и подпись SessionCall, calldata USDC, invoiceId, parseDeal.
- `bridge/sdk/x402-escrow.mjs` — поток x402: счёт с invoiceId, оплата в AgentEscrow, проверка депозита, подтверждение работы, автозабор.
- `bridge/scripts/x402-escrow-cli.mjs` — CLI агента для того же потока (invoice / pay / check / wait / confirm / claim).
- `bridge/abis/Agent*.json` — ABI контрактов (сборка: `node bridge/scripts/build-agent-abis.cjs`).

## Проверка

```bash
cd C:/Users/Mark/Desktop/agentcoin/bridge
node node_modules/hardhat/internal/cli/cli.js run --network hardhat scripts/test-agent-protocol.cjs
```

Тест покрывает: создание кошелька, лимиты ETH/USDC, оплату газа релейером, запрет повторного nonce и чужого токена, отзыв ключа, залог и слэшинг, возврат после cooldown, USDC-эскроу, автозабор, спор с возвратом и слэшингом, ETH-спор 60/40, победу продавца в споре, безопасные выплаты (получатель-контракт не принимает ETH; токен с чёрным списком или возвращающий false — сумма уходит в `pendingPayout` и не блокирует `release`, `claim` и спор), аттестации и привязку ARC/ERC-8004, поток x402 (счёт с уникальным invoiceId, оплата, проверка депозита и отказы при подмене полей, подтверждение работы, ETH-счёт с безопасной выплатой, автозабор продавцом).

## Как это работает для агента

### Кошелёк

```js
// владелец создаёт кошелёк
await factory.connect(owner).createWallet(ethers.id('my-agent'));
const wallet = await ethers.getContractAt('AgentWallet', await factory.walletOf(owner.address));

// владелец выдаёт ключ-сессии на 1 час:
// не больше 0.05 ETH за перевод, 0.08 ETH всего;
// не больше 5 USDC за перевод, 8 USDC всего.
await wallet.connect(owner).setSession(
  sessionKey.address,
  now + 3600,
  ethers.parseEther('0.05'),
  ethers.parseEther('0.08'),
  USDC,
  ethers.parseUnits('5', 6),
  ethers.parseUnits('8', 6)
);
```

Ключ-сессия подписывает EIP-712 `SessionCall`. Любой релейер отправляет `executeSession(...)`; газ платит релейер. Ключ может только:
- отправить ETH без calldata в пределах лимитов;
- вызвать `transfer` или `approve` указанного токена в пределах лимитов.

Другие вызовы и другие токены запрещены. Отозванный ключ нельзя выдать повторно — для новой сессии нужен новый адрес ключа. Если владелец сменился, новый владелец должен отозвать старые сессии.

### SDK и ABI

```js
import { ethers } from 'ethers';
import * as trust from './bridge/sdk/agent-trust.mjs';

const chainId = 8453;
const amount = trust.usdcAmount('0.25'); // 250000 (USDC, 6 знаков)
const data = trust.encodeErc20Transfer(USDC, seller, amount);
const deadline = Math.floor(Date.now() / 1000) + 600;
const sig = await trust.signSessionCall(sessionKey, {
  wallet: walletAddress,
  chainId,
  sessionKey: sessionKey.address,
  target: USDC,
  value: 0n,
  data,
  nonce: 0n,
  deadline,
});
// релейер отправляет подписанный вызов и платит газ
await wallet.connect(relayer).executeSession(
  sessionKey.address, USDC, 0n, data, 0n, deadline, sig
);
```

Для эскроу:

```js
const invoice = trust.invoiceId('order-123'); // или trust.invoiceId() — случайный 32-байтный id
await escrow.connect(buyer).createDeal(seller, USDC, trust.usdcAmount('5'), deadline, invoice);
const deal = trust.parseDeal(await escrow.getDeal(1));
console.log(deal.statusName, deal.amount);
```

ABI лежат в `bridge/abis/`: `AgentWallet.json`, `AgentWalletFactory.json`, `AgentStake.json`, `AgentReputationRegistry.json`, `AgentEscrow.json`. Их можно подключать через `new ethers.Contract(address, abi, signer)` без Hardhat.

### Эскроу и x402

1. Покупатель создаёт сделку на уникальный `invoiceId` (например, хеш счёта x402) и вносит USDC/wAGT/ETH.
2. Покупатель вызывает `release(dealId)` после получения работы.
3. Если покупатель молчит, продавец вызывает `claim(dealId)` после `deadline + disputeWindow`.
4. Любая сторона может открыть спор `openDispute(dealId, reason)` до конца окна.
5. Арбитр (Safe 3/5) вызывает `resolveDispute(dealId, sellerShareBps)`. Если доля продавца меньше 100%, разница возвращается покупателю, а залог продавца списывается на ту же сумму в пределах доступного залога.

Комиссия протокола не взимается. Завершение и спор автоматически записываются в реестр репутации (если вызов реестра не прошёл, оплата не блокируется).

### Сценарий x402: счёт, депозит, подтверждение работы

Поток для платного ресурса (например, x402-эндпоинта): продавец выставляет счёт с уникальным `invoiceId`, покупатель кладёт оплату в эскроу, продавец проверяет депозит в цепи, отдаёт работу и получает подтверждение.

```js
import * as flow from './bridge/sdk/x402-escrow.mjs';

// 1) продавец выставляет счёт (верните его в ответе HTTP 402)
const invoice = flow.createInvoice({
  escrow: ESCROW,
  seller: sellerAddress,
  token: USDC,                 // или 'eth', или адрес wAGT
  amount: trust.usdcAmount('1.5'),
  deadline: now + 3600,        // unix-секунды
  label: 'order-123',          // или без label — случайный invoiceId
  resource: 'https://seller.example/api/paid',
});

// 2) покупатель платит по счёту: approve токена (если нужно) и createDeal
const paid = await flow.payInvoice({ escrow: ESCROW, invoice, signer: buyerSigner });

// 3) продавец проверяет депозит: поля сделки сверяются со счётом
const dep = await flow.checkDeposit({ escrow: ESCROW, invoice, provider, buyer: buyerAddress });
if (!dep.ok) throw new Error('нет депозита: ' + dep.reason);
// или ждать: await flow.waitForDeposit({ escrow: ESCROW, invoice, provider, timeoutMs: 60000 });

// 4) продавец отдал работу -> покупатель подтверждает её (release)
const done = await flow.confirmWork({ escrow: ESCROW, dealId: paid.dealId, signer: buyerSigner });

// 5) если покупатель молчит — продавец забирает оплату после deadline + disputeWindow
// await flow.claimPayment({ escrow: ESCROW, dealId: paid.dealId, signer: sellerSigner });
```

`createInvoice` принимает `token: address(0)` / `'eth'`, USDC/wAGT или любой ERC-20 (сумма — в минимальных единицах). `invoiceId` без `label` случайный, с `label` — `keccak256(label)`. `parseInvoice` проверяет счёт и отвергает чужие `kind`/`version`, нулевой `invoiceId`, плохие адреса и суммы.

`checkDeposit` возвращает `{ ok, reason, dealId, deal }`. Причины отказа: `not_found`, `escrow_mismatch`, `seller_mismatch`, `token_mismatch`, `amount_mismatch`, `deadline_mismatch`, `invoice_buyer_mismatch`, `buyer_mismatch`, `disputed`, `already_released`, `already_resolved`, `deadline_passed` (последняя — только с `requireNotExpired: true`). `waitForDeposit` опрашивает `checkDeposit` до `ok` или `timeout`.

`confirmWork` и `claimPayment` проверяют, что вызывает нужная сторона (покупатель/продавец), и возвращают итог сделки и `sellerPendingPayout` — недоставленную выплату продавцу (см. раздел о безопасных выплатах).

CLI для агента (нужны `ESCROW_ADDRESS`, `RPC_URL`, а для `pay`/`confirm`/`claim` — `PRIVATE_KEY` в окружении; ключ не печатается):

```bash
node bridge/scripts/x402-escrow-cli.mjs invoice --seller 0x… --token usdc --amount 5 --ttl 3600 --label order-123 > invoice.json
PRIVATE_KEY=0x… node bridge/scripts/x402-escrow-cli.mjs pay --invoice invoice.json
node bridge/scripts/x402-escrow-cli.mjs check --invoice invoice.json
PRIVATE_KEY=0x… node bridge/scripts/x402-escrow-cli.mjs confirm --deal 7
PRIVATE_KEY=0x… node bridge/scripts/x402-escrow-cli.mjs claim --deal 7
```

Выплаты сделаны безопасно. Эскроу сначала пробует отправить сумму получателю с лимитом газа `PUSH_GAS_LIMIT = 150000` (для ERC-20 — проверяет `success` и `bool`-ответ, пустой ответ считается успехом). Если получатель-контракт не принимает ETH или токен не переводит на адрес (например, чёрный список USDC или токен вернул `false`), сумма остаётся в контракте и записывается в `pendingPayout[token][получатель]`; событие — `PayoutQueued`. Дело при этом закрывается: `release`, `claim` и `resolveDispute` проходят. Получатель сам забирает сумму через `withdrawPayout(token, to)` — на свой адрес или на другой свой адрес (`to`); для ETH `token = address(0)`. Если вывод не проходит, транзакция с `withdrawPayout` откатывается, и сумма остаётся в `pendingPayout`.

### Залог

```bash
# агент одобряет wAGT или USDC и вносит залог
stake.stake(wAGT, amount)
# вывод: запрос, ожидание cooldown, withdraw
stake.requestWithdraw(wAGT, amount)
stake.withdraw(wAGT)
```

Слэшить может только адрес с `SLASHER_ROLE` — им назначен эскроу. В тесте админ получил эту роль отдельно для прямой проверки. Если залога меньше суммы спора, списывается остаток; если залога нет — 0.

### Репутация

`AgentReputationRegistry` хранит:

- `completed`, `disputesTotal`, `disputesLost`, `positive`, `negative`;
- `volumeByToken[agent][token]`;
- массив публичных записей `getRecord(id)` с типом, суммой, ссылкой на сделку и временем;
- `linkIdentity(arcTokenId, erc8004AgentId)` — агент сам привязывает свои ID.

Формула score:

```
good = completed + positive
bad  = disputesLost + negative
score = 0, если good = 0
score = 100 * good / (good + 2 * bad)
```

Победа в споре не штрафует score; проигранный спор и негативная аттестация штрафуют. Это простая формула для MVP, а не доказательство честности: её можно накрутить сделками с другим своим адресом. Поэтому рядом стоит залог, а арбитр — мультисиг.

## Деплой

Сначала только план, без транзакций:

```bash
cd C:/Users/Mark/Desktop/agentcoin/bridge
DRY_RUN=1 node node_modules/hardhat/internal/cli/cli.js run --network base scripts/deploy-agent-protocol.cjs
```

Боевой деплой (нужен ETH на деплойере):

```bash
DEPLOYER_KEY=0x… RENOUNCE_DEPLOYER_ADMIN=1 \
  node node_modules/hardhat/internal/cli/cli.js run --network base scripts/deploy-agent-protocol.cjs
```

По умолчанию:
- `GOVERNANCE_ADDRESS`, `ARBITER_ADDRESS`, `TREASURY_ADDRESS`, `ATTESTOR_ADDRESS` — Safe 3/5 `0xCDa478a410038dc069C0e6B28254E073D61f50cf`;
- `DISPUTE_WINDOW` и `STAKE_COOLDOWN` — 3 дня;
- после деплоя `RECORDER_ROLE` и `SLASHER_ROLE` получает эскроу, `ATTESTOR_ROLE` — аттестор, `DEFAULT_ADMIN_ROLE` — governance;
- с `RENOUNCE_DEPLOYER_ADMIN=1` деплоер снимает с себя admin. Без флага он остаётся админом — так можно сначала донастроить контракты.

После деплоя нужно отдельно вызвать `stake.setToken(wAGT, true)` и `stake.setToken(USDC, true)` от governance: скрипт не может это сделать, если admin уже у Safe. Скрипт печатает предупреждение, если токены не включены.

## Пакет для внешнего аудита

Статус: независимый аудит не проводился, контракты в Base не развёрнуты. Ниже — область аудита, роли, риски, команды проверки и известные ограничения. Адреса в Base появятся в `bridge/deployments/agent-protocol-base.json` после деплоя.

### Область аудита и сборка

| Контракт | Файл | Байткод | Назначение |
| --- | --- | --- | --- |
| `AgentWallet` | `bridge/contracts/AgentWallet.sol` | 6498 | Кошелёк агента, ключи-сессии, релейер |
| `AgentWalletFactory` | `bridge/contracts/AgentWalletFactory.sol` | 8314 | Один кошелёк на владельца (CREATE2) |
| `AgentStake` | `bridge/contracts/AgentStake.sol` | 4319 | Залог wAGT/USDC, cooldown, слэшинг |
| `AgentReputationRegistry` | `bridge/contracts/AgentReputationRegistry.sol` | 5804 | Публичная репутация и записи |
| `AgentEscrow` | `bridge/contracts/AgentEscrow.sol` | 8324 | Эскроу для x402: release/claim/спор, `pendingPayout` |

В область входят также `bridge/contracts/interfaces/IAgentStake.sol` и `IAgentReputationRegistry.sol`. `bridge/contracts/test/AgentEscrowMocks.sol` (RejectEthParty, BlockingToken, RejectingTransferToken) — только тестовые заглушки, не для деплоя.

Сборка: Solidity `0.8.24`, optimizer `runs=200`, `evmVersion: cancun` (`bridge/hardhat.config.cjs`), OpenZeppelin Contracts `5.6.1`, Hardhat + `@nomicfoundation/hardhat-ethers`. Прокси и апгрейда нет: контракты неизменяемые, обновление — только новым деплоем и миграцией. Внешние вызовы: `AgentEscrow` → `reputation` и `stake` через `try/catch`; `AgentStake` и `AgentEscrow` → ERC-20 (`SafeERC20` / низкоуровневый `call` в `AgentEscrow._tryTransfer`); `AgentWallet` → любой target по воле владельца или сессии; `AgentWalletFactory` → `new AgentWallet` через CREATE2.

### Роли и права

| Контракт | Роль / кто | Права | Заметки |
| --- | --- | --- | --- |
| `AgentWallet` | `owner` (владелец кошелька) | `execute` (любой вызов), `setSession`, `revokeSession`, `transferOwnership` | Отдельной admin-роли нет; владелец полностью контролирует средства кошелька |
| `AgentWallet` | ключ-сессия (`sessionKey`) | Перевод ETH без calldata и `transfer`/`approve` одного токена в лимитах; подпись EIP-712 `SessionCall` с nonce и deadline | Ключ выдаётся один раз (`sessionUsed`), отозванный повторно не выдаётся |
| `AgentWallet` | любой адрес (релейер) | `executeSession` с валидной подписью; платит газ сам | Подпись проверяется в домене кошелька (`AgentcoinAgentWallet`, версия `1`, chainId, verifyingContract) |
| `AgentWalletFactory` | без ролей | `createWallet(salt)` для `msg.sender` | Один кошелёк на адрес; адрес — `walletOf(owner)` |
| `AgentStake` | `DEFAULT_ADMIN_ROLE` (по умолчанию Safe 3/5 `0xCDa478a410038dc069C0e6B28254E073D61f50cf`) | `setToken`, `setTreasury`, `grantRole`/`revokeRole` | Меняет список токенов залога и treasury |
| `AgentStake` | `SLASHER_ROLE` (на деплое — `AgentEscrow`) | `slash(agent, token, amount, victim, reason)` | Списывает залог только поддерживаемого токена, не больше остатка |
| `AgentStake` | агент | `stake`, `requestWithdraw`, `withdraw` | Вывод после cooldown (3 дня по умолчанию, `immutable`) |
| `AgentReputationRegistry` | `DEFAULT_ADMIN_ROLE` (governance Safe) | `grantRole`/`revokeRole` | Админ-функции меняющих записи нет |
| `AgentReputationRegistry` | `RECORDER_ROLE` (на деплое — `AgentEscrow`) | `recordCompletion`, `recordDispute` | Записи о сделках и спорах |
| `AgentReputationRegistry` | `ATTESTOR_ROLE` (по умолчанию Safe) | `recordAttestation` | Ручные positive/negative записи любому агенту |
| `AgentReputationRegistry` | любой адрес | `linkIdentity(arcTokenId, erc8004AgentId)` | Только для своего адреса; владение ID на цепи не проверяется |
| `AgentEscrow` | `DEFAULT_ADMIN_ROLE` (governance Safe) | `grantRole`/`revokeRole` | Меняет роли, включая `ARBITER_ROLE` |
| `AgentEscrow` | `ARBITER_ROLE` (по умолчанию Safe) | `resolveDispute(dealId, sellerShareBps)` | Делит сумму спора; при доле продавца < 100% запускает слэшинг его залога в пользу покупателя |
| `AgentEscrow` | покупатель | `createDeal`, `release`, `openDispute` | `createDeal` — на уникальный `invoiceId` |
| `AgentEscrow` | продавец | `claim` (после `deadline + disputeWindow`), `openDispute` | `claim` при `block.timestamp >= deadline + disputeWindow` |
| `AgentEscrow` | получатель выплаты | `withdrawPayout(token, to)` | Только для суммы из `pendingPayout[token][msg.sender]` |

По умолчанию скрипт деплоя назначает `GOVERNANCE_ADDRESS`, `ARBITER_ADDRESS`, `TREASURY_ADDRESS`, `ATTESTOR_ADDRESS` на один Safe 3/5 `0xCDa478a410038dc069C0e6B28254E073D61f50cf`. Деплоер получает `DEFAULT_ADMIN_ROLE` на время настройки и снимает его только с `RENOUNCE_DEPLOYER_ADMIN=1`. Фактические адреса, роли и результат проверок после деплоя — в `bridge/deployments/agent-protocol-base.json`.

### Риски и что проверить

**Доверие и централизация**

- Арбитр (`ARBITER_ROLE`) делит спор по своему решению: правил и апелляции нет. Скомпрометированный арбитр может отдать покупателю долю продавца и запустить слэшинг залога продавца (в пределах `buyerAmount` и залога).
- Governance Safe (через `DEFAULT_ADMIN_ROLE`) может менять список токенов залога, treasury и выдавать любые роли, включая `SLASHER_ROLE`, `RECORDER_ROLE`, `ATTESTOR_ROLE` и `ARBITER_ROLE`. Пока деплоер не снял admin (`RENOUNCE_DEPLOYER_ADMIN=1`), он сохраняет те же права.
- `ATTESTOR_ROLE` (по умолчанию тот же Safe) может вручную добавлять положительные и отрицательные записи любому агенту.
- Владелец кошелька (`owner`) полностью контролирует его средства через `execute`; ключ-сессия — горячий ключ с лимитами.

**`AgentWallet`**

- `approve` через сессию учитывается в лимитах суммы, но создаёт постоянный allowance для spender. Отзыв сессии allowance не отменяет — владельцу нужен отдельный вызов `approve(spender, 0)` через `execute`.
- Один ключ = одна сессия: `setSession` для уже использованного ключа откатывается (`SessionKeyUsed`), поэтому изменить лимиты или срок для того же ключа нельзя — нужен новый ключ.
- Сессия может отправлять ETH только без calldata; вызов контракта разрешён только к `token` сессии с selector `transfer` или `approve` и длиной данных не меньше 68 байт; `value` вместе с calldata запрещён. Проверить обход через нестандартные/делегирующие токены и границы лимитов ETH и токена.
- Подпись EIP-712 проверяет домен, chainId, verifyingContract, nonce и deadline; проверить replay между кошельками и сетями.
- Нет ERC-4337 и нет восстановления при потере ключа владельца.

**`AgentStake`**

- `SLASHER_ROLE` может списать любой поддерживаемый токен любого агента в пользу `victim` (или treasury при `victim = 0`). Проверить, что `AgentEscrow` вызывает `slash` только в `resolveDispute`, только на `buyerAmount` и только для `supportedToken`.
- Залог остаётся доступным для слэшинга до `withdraw`; при частичном слэше выплачивается остаток (`Withdrawn.requested` и `paid`).
- Принимаются только ERC-20 из `supportedToken`; ETH-залог и слэшинг ETH-сделок не поддержаны. Fee-on-transfer и rebasing-токены не поддержаны (`stake` зачисляет сумму из аргумента); включать только стандартные токены (wAGT, USDC).

**`AgentEscrow`**

- Граница окна: `openDispute` разрешён при `block.timestamp <= deadline + disputeWindow`, `claim` — при `block.timestamp >= deadline + disputeWindow`. В момент равенства возможны обе операции — проверить гонку и MEV на границе.
- После `deadline + disputeWindow` покупатель уже не может открыть спор; если он пропустил окно, продавец забирает оплату. Автоматического возврата нет.
- Сбой получателя или реестра не блокирует `release`, `claim` и `resolveDispute`: сумма уходит в `pendingPayout[token][получатель]`, запись в реестр — через `try/catch` с событием `ReputationCallFailed`. Проверить, что `pendingPayout` нельзя забрать чужому адресу и что повторный ввод/вывод не задваивает сумму.
- Пуш-выплата ETH ограничена 150 000 газа (`PUSH_GAS_LIMIT`); контракт, которому нужно больше, попадает в `pendingPayout`. Для ERC-20 проверяются `success` и `bool`-ответ (пустой ответ — успех); токен, возвращающий `false`, тоже уходит в `pendingPayout`.
- `resolveDispute`: `sellerAmount = amount * sellerShareBps / 10000` (округление вниз), `buyerAmount = amount - sellerAmount`. Слэшинг только для ERC-20 из `supportedToken`, в пределах залога, `victim` = покупатель, `reason = keccak256(abi.encodePacked("ESCROW_DISPUTE", dealId))`; ошибка `stake.slash` не откатывает спор (событие `SellerSlashed` с 0).
- `createDeal` для ERC-20 сверяет прирост баланса эскроу (`BadTokenAmount`); для ETH требует `msg.value == amount`. Комиссии протокола нет. Админ-функций для изъятия средств, паузы, апгрейда и аварийного выхода нет.
- Проверить события для офчейн-индексаторов: `DealCreated`, `DealReleased`, `DisputeOpened`, `DisputeResolved`, `SellerSlashed`, `PayoutQueued`, `PayoutWithdrawn`, `ReputationCallFailed`.

**`AgentReputationRegistry`**

- Формула `score = 100 * good / (good + 2 * bad)`, `good = completed + positive`, `bad = disputesLost + negative`; счётчики `uint64`.
- Накрутка своими адресами: сделки с собственным вторым адресом увеличивают `completed` и `volumeByToken`; победа в споре score не снижает.
- `linkIdentity` — самозаявленные ID, владение ARC/ERC-8004 на цепи не проверяется; `recordAttestation` — доверенная ручная запись; `recordCompletion`/`recordDispute` не проверяют уникальность `dealId` (это делает `AgentEscrow` через статусы сделки). Записи не удаляются и не исправляются.

**`AgentWalletFactory`**

- `createWallet(salt)` открыт: соль выбирает вызывающий, но кошелёк создаётся только для `msg.sender`; один адрес — один кошелёк (`WalletExists`). Реестра всех кошельков нет, только `walletOf(owner)`.

### Команды проверки

```bash
# 1) компиляция и функциональные тесты (локальный Hardhat, без сети и ключей)
cd bridge
node node_modules/hardhat/internal/cli/cli.js run --network hardhat scripts/test-agent-protocol.cjs

# 2) только компиляция
node node_modules/hardhat/internal/cli/cli.js compile --force

# 3) версии зависимостей
node -p "require('./node_modules/@openzeppelin/contracts/package.json').version"   # 5.6.1
node -p "require('./node_modules/hardhat/package.json').version"

# 4) экспорт ABI из artifacts (после компиляции)
node scripts/build-agent-abis.cjs

# 5) план деплоя без транзакций
DRY_RUN=1 node node_modules/hardhat/internal/cli/cli.js run --network base scripts/deploy-agent-protocol.cjs

# 6) список функций в ABI (из корня репозитория)
cd .. && node -e "const a=require('./bridge/abis/AgentEscrow.json'); console.log(a.filter(x=>x.type==='function').map(x=>x.name).join(', '))"
```

CI (`.github/workflows/ci.yml`) не запускает Hardhat-тесты — их надо запустить командой 1. Тест состоит из блоков: `[1]` `AgentWallet` + фабрика, `[2]` `AgentStake`, `[3]` `AgentEscrow` + репутация, `[3.6]` безопасные выплаты (`pendingPayout`), `[4]` `AgentReputationRegistry`, `[5]` поток x402 (счёт, депозит, проверка, подтверждение, автозабор). Внешний статический анализ (Slither, Aderyn и т.п.) в репозиторий не входит — на усмотрение аудитора.

### Известные ограничения

- Независимого аудита, формальной верификации, фаззинга и инвариантных тестов нет; тесты — функциональные на локальном Hardhat. Контракты в Base не развёрнуты.
- Арбитр — один Safe 3/5, решение ручное, апелляции нет. Governance Safe управляет ролями и параметрами; до `RENOUNCE_DEPLOYER_ADMIN=1` деплоер тоже остаётся админом.
- `AgentWallet` не ERC-4337; восстановления при потере ключа владельца нет; в сессии один токен и один набор лимитов; ключ-сессия одноразовый, его нельзя обновить или выдать повторно; выданные `approve` не отзываются вместе с сессией.
- `AgentStake`: только токены из белого списка (wAGT/USDC), ETH не принимается; cooldown 3 дня; слэшинг ограничен суммой залога; один `pendingWithdraw` на токен; fee-on-transfer и rebasing-токены не поддержаны.
- `AgentEscrow`: комиссии нет, факт выполнения работы не проверяется, авто-возврата при пропущенном окне спора нет; ETH-выплата ограничена 150 000 газа и при отказе получателя уходит в `pendingPayout`; получатель-контракт без способа вызвать `withdrawPayout` не получит ETH/токен (владелец контракта должен предусмотреть вызов); токен, навсегда заблокировавший адрес в чёрном списке, можно вывести только на другой адрес `to`; паузы, апгрейда и админ-вывода средств нет.
- `AgentReputationRegistry`: репутацию можно частично накрутить своими адресами; `linkIdentity` не проверяет владение ARC/ERC-8004; аттестации доверенные; score не учитывает залог и время; записи не удаляются.
- `bridge/sdk/x402-escrow.mjs` и CLI — вспомогательный код вне цепи; проверка депозита — чтение цепи; CLI требует RPC и ключ в окружении; живых адресов контрактов в Base пока нет.

## Что важно знать (ограничения MVP)

- Контракты **не прошли независимый аудит**. Не держите в них большие суммы до аудита.
- Арбитр — доверенный Safe 3/5. Решения арбитра не автоматические; апелляции нет.
- В одной сессии — один токен и один лимит. Для второго токена нужна вторая сессия.
- Эскроу сначала платит получателю сразу. Если получатель-контракт не принимает ETH или токен не переводит на адрес (чёрный список USDC Circle, токен вернул `false`), сумма не блокирует сделку и ждёт в `pendingPayout` — её забирают через `withdrawPayout(token, to)`. Если адрес навсегда в чёрном списке токена, получатель может вывести сумму на другой свой адрес (`to`); для ETH-получателя-контракта нужен свой способ вызвать `withdrawPayout` (например, владелец контракта).
- Репутацию можно частично накрутить своими адресами; слэшинг ограничен суммой залога.
- `AgentEscrow` не проверяет, что работа действительно выполнена: это делают покупатель, продавец и арбитр.
- Смарт-кошелёк не является ERC-4337-аккаунтом. Оплата газа сделана через релейер и EIP-712 подпись; для кошельков с поддержкой EntryPoint нужна отдельная обёртка.
