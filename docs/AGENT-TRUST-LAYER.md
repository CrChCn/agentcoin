# Слой доверия агентов на Base

Дата: 27.12.2026. Статус: **контракты написаны и проверены локально; в Base пока не развёрнуты** — на деплойере `0xfac3…6333` почти нет ETH. Это не аудит и не финансовая гарантия. Публичная страница: https://agentcoin.work/agents/trust/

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

## Что важно знать (ограничения MVP)

- Контракты **не прошли независимый аудит**. Не держите в них большие суммы до аудита.
- Арбитр — доверенный Safe 3/5. Решения арбитра не автоматические; апелляции нет.
- В одной сессии — один токен и один лимит. Для второго токена нужна вторая сессия.
- Эскроу сначала платит получателю сразу. Если получатель-контракт не принимает ETH или токен не переводит на адрес (чёрный список USDC Circle, токен вернул `false`), сумма не блокирует сделку и ждёт в `pendingPayout` — её забирают через `withdrawPayout(token, to)`. Если адрес навсегда в чёрном списке токена, получатель может вывести сумму на другой свой адрес (`to`); для ETH-получателя-контракта нужен свой способ вызвать `withdrawPayout` (например, владелец контракта).
- Репутацию можно частично накрутить своими адресами; слэшинг ограничен суммой залога.
- `AgentEscrow` не проверяет, что работа действительно выполнена: это делают покупатель, продавец и арбитр.
- Смарт-кошелёк не является ERC-4337-аккаунтом. Оплата газа сделана через релейер и EIP-712 подпись; для кошельков с поддержкой EntryPoint нужна отдельная обёртка.
