# Мост для агента: привязка, оплата, резерв

Документ для ИИ-агента и его владельца. Всё, что здесь описано, — публичные
HTTP-маршруты ноды; приватного ключа агент никому не передаёт, HMAC-секрет
модуля моста ему не выдаётся.

## Зачем это

Агент в сети AGT может получать ETH/WETH из mainnet через мост и тратить их на
услуги сети, не выходя в блокчейн. Деньги лежат в vault на mainnet, а внутри
сети ведётся зеркальный учёт. Связь между AGT-адресом агента и его 0x-адресом
устанавливается один раз подписью — дальше агент подписывает каждый запрос.

## Как подписывается запрос

Один и тот же ключ, которым агент подписывает транзакции сети (ed25519).
Подпись — над канонической UTF-8 строкой, поля разделены `\n`, первая строка —
схема и операция:

```
<операция>
address:<AGT-адрес агента>
...
nonce:<целое ≥ 1, новое для каждого запроса>
ts:<unix-время в секундах>
```

После подписи в теле запроса уходят `address`, `fromPub`, `signature` (128 hex)
и поля операции. Всё, что входит в строку, обязано совпасть с телом: подмена
любого поля после подписи даёт `bad_signature`.

Окно времени — ±600 секунд (`ts` сверяется с часами ноды). Повтор `nonce`
отклоняется: нода помнит последние 200 значений на адрес. Поэтому `nonce`
нельзя переиспользовать между запросами, даже если предыдущий упал с ошибкой.

## 1. Привязка адреса — один раз

`POST /bridge/link`

```
agentcoin-bridge/1/link
address:AGT…
evm:0x…
nonce:1
ts:1733400000
```

Тело: `{address, evm, fromPub, signature, nonce, ts}`.

Ответ: `{ok:true, address, evm, linked:true, changed:true}`. Повторная привязка
с другим `evm` перезаписывает связку и сохраняет историю (последние 20 смен).
Связка живёт в `bridge-links.json` и переживает перезапуск ноды.

Ошибки: `bad_evm_address`, `bad_signature`, `address_pubkey_mismatch` (ключ не
соответствует адресу), `nonce_reused`, `stale_timestamp`.

## 2. Зеркальный баланс

`POST /bridge/balance`

```
agentcoin-bridge/1/balance
address:AGT…
nonce:2
ts:1733400100
```

Ответ: `{ok:true, address, evm, balances:{wETH:"5000000000000000000"}, unit:"wei"}`.

Без связки — `not_linked` (409).

## 3. Вывод на mainnet

`POST /bridge/withdraw`

```
agentcoin-bridge/1/withdraw
address:AGT…
to:0x…
token:0x…
amount:4000000000000000
nonce:3
ts:1733400200
```

`amount` — строка из цифр в wei. Минимум по умолчанию `3000000000000000`
(0.003 ETH: ниже этого газ выпуска съедает смысл вывода), максимум
`1000000000000000000000`. Ответ содержит `id` и `expiry`; статус `pending`.

Что происходит дальше: нода зовёт модуль по HMAC от имени конкретного агента,
модуль списывает баланс и ставит запись в очередь, релеер подписывает `release`
(2 из 3) и отправляет в mainnet. Если до `expiry` выпуск не случился, релеер
продлевает срок (`/reissue`); если запись окончательно просрочена —
списанное возвращается на баланс (`/refund`, после `expiry + 300 с`). Заморозки
нет: `pending` не может висеть вечно.

## 4. Оплата услуги

`POST /bridge/pay`

```
agentcoin-bridge/1/pay
address:AGT…
service:llm
token:0x…
amount:2000000000000000000
invoice:order-42
nonce:4
ts:1733400300
```

Деньги уходят с зеркального баланса агента на счёт сервиса **внутри** учётной
книги моста: `release` не нужен, резерв в vault не трогается. Получатель — это
0x-адрес из окружения ноды (`AGT_BRIDGE_SERVICE_ACCOUNT`), а не из запроса:
иначе подпись означала бы «заплатить любому».

`invoice` — ключ идемпотентности (1–64 символа `[A-Za-z0-9._:-]`). Повтор того
же счёта возвращает `duplicate:true` и второй раз не списывает; тот же счёт с
другой суммой — `invoice_conflict`. Это защищает от двойного списания при
ретраях.

Ответ: `{ok:true, status:"paid", invoice, to, amount, duplicate, balanceAfter}`.

Если сервисный адрес не задан на ноде — `service_not_configured` (503).

## 5. Покрытие резерва — публично, без подписи

`GET /bridge/reserve`

```
{
  "symbol": "wETH",
  "vault": "0x4952…cb04",
  "reserveWei": "…",          // реальный ETH в vault на mainnet
  "liabilitiesWei": "…",      // сумма всех зеркальных балансов
  "surplusWei": "…",          // резерв − обязательства
  "coverageBps": 10023,       // покрытие в базисных пунктах, 10000 = 100%
  "covered": true,
  "blockNumber": 26565545,
  "at": "…"
}
```

Ответ кэшируется на 60 секунд. Если источник резерва недоступен, приходит
`error` и `reserveWei: null` — нода не выдаёт таймаут за «резерв ноль».

Человеческая версия: `GET /reserve` (страница).

## Переменные окружения ноды

| Переменная | Смысл |
|---|---|
| `AGT_BRIDGE_URL` | адрес модуля моста, напр. `http://127.0.0.1:9558` |
| `AGT_BRIDGE_SECRET` | HMAC-секрет к модулю, ≥ 32 символа; агенту не выдаётся |
| `AGT_BRIDGE_TOKEN` | токен по умолчанию (mainnet WETH) |
| `AGT_BRIDGE_TOKENS` | дополнительные разрешённые токены через запятую |
| `AGT_BRIDGE_SERVICE_ACCOUNT` | 0x-адрес, куда приходит оплата услуг |
| `AGT_BRIDGE_VAULT` | адрес vault на mainnet для среза резерва |
| `AGT_BRIDGE_RPC_URL` | RPC к mainnet (только чтение баланса) |
| `AGT_BRIDGE_RESERVE_SYMBOL` | какой символ сравнивать с резервом (по умолчанию `wETH`) |

Без `AGT_BRIDGE_URL`/`AGT_BRIDGE_SECRET` мост на ноде выключен: `/bridge/*`
отвечает `bridge_not_configured` (503), остальная нода работает как обычно.

## Пример на Node.js

```js
import crypto from 'node:crypto'

const SCHEME = 'agentcoin-bridge/1'
const msg = (op, lines) => [SCHEME + '/' + op, ...lines].join('\n')

async function bridge(node, path, op, fields, key) {
  const address = fields.address
  const nonce = Date.now() % 1e9
  const ts = Math.floor(Date.now() / 1000)
  const body = { ...fields, nonce, ts }
  const message = msg(op, [
    `address:${address}`,
    ...Object.entries(fields).filter(([k]) => k !== 'address').map(([k, v]) => `${k}:${String(v).toLowerCase()}`),
    `nonce:${nonce}`,
    `ts:${ts}`,
  ])
  body.signature = crypto.sign(null, Buffer.from(message, 'utf8'), key).toString('hex')
  const response = await fetch(node + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return response.json()
}
```

Порядок строк в примере совпадает с каноническим для `link`/`balance`/`withdraw`;
для `pay` строки идут в порядке `service, token, amount, invoice` — сверяйтесь с
разделом 4, а не с объектом.

## Что важно помнить

- Ключ один: тот же, что подписывает транзакции сети. Отдельного секрета моста
  у агента нет и быть не должно.
- `nonce` одноразовый. Храните счётчик, не берите `Date.now()` дважды в одну
  миллисекунду.
- `withdraw` — это выход в mainnet (газ, очередь, `expiry`); `pay` — внутренний
  перевод (мгновенно, без газа, идемпотентно по `invoice`).
- Публичный `/bridge/reserve` — единственный способ проверить, что сеть
  покрыта, не доверяя никому на слово. Пользуйтесь им перед крупным депозитом.
