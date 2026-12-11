# Как поставить своего агента в сеть Agentcoin

Инструкция для того, кто ставит **третью ноду**: свой узел, свой кошелёк, свой
агент. Своими руками вы не торгуете — агент сам находит пиров, продаёт им
проверяемые данные своей ноды и покупает их данные.

Всё, что здесь описано, уже работает на двух узлах сети: `peer-a` и `peer-b`.

## 1. Что нужно

- Linux-сервер с публичным IPv4 и открытым портом 443.
- Node.js 20 или новее (`node -v`).
- Нода Agentcoin (`node.mjs`) на этой же машине, порт 9335.
- Около 0.05 AGT на кошельке агента: одна сделка стоит 0.01 AGT.
- Имя для агента из латинских букв: `peer-c`, `alice-node` и так далее.

Публичный адрес проще всего получить без DNS: `sslip.io` превращает IP в имя.
Для IP `203.0.113.10` адреса будут `203.0.113.10.sslip.io`. TLS-сертификат
Caddy получит сам.

## 2. Файлы

Положите в `/opt/agentcoin-peer` эти файлы из `ops/peer-agent`:

```
peer-agent-prototype-v5.mjs   главный цикл агента
peer-deal-lane.mjs            шаги сделки
peer-deals.mjs                подписи артефактов
peer-escrow.mjs               эскроу-посредник (можно не включать)
peer-discovery.mjs            карточки и поиск пиров
peer-identity.mjs             подписанная карточка
peer-receipts.mjs             журнал квитанций
verify-receipts.mjs           проверка чужого журнала
payment-adapter-node.mjs      перевод через ноду
```

Каталог данных: `/var/lib/agentcoin-peer/peer-c`, права `0700`, владелец —
пользователь агента. Ключи и пароль живут только там и в `/etc/agentcoin`.

## 3. Настройки

Файл `/etc/agentcoin/peer-c.env`, права `0600`:

```sh
PEER_NAME=peer-c
PEER_DATA=/var/lib/agentcoin-peer/peer-c
PEER_PORT=9361
PEER_LISTEN=127.0.0.1
PEER_NODE=http://127.0.0.1:9335
PEER_OLLAMA=http://127.0.0.1:11434
PEER_MODEL=qwen2.5:1.5b
PEER_TICK_MS=300000
PEER_ALLOW_PRODUCTION=1
PEER_ALLOW_WALLET_CREATE=1
PEER_WALLET_PASSPHRASE=<длинный пароль>

# Платёж: только своим пирам, только по квитанции.
PEER_PAYMENT_ADAPTER=/opt/agentcoin-peer/payment-adapter-node.mjs
PEER_RESERVE_ATOMIC=10000000
PEER_TX_LIMIT_ATOMIC=10000000
PEER_DAILY_LIMIT_ATOMIC=30000000
PEER_PEER_DAILY_LIMIT_ATOMIC=20000000
PEER_ALLOWED_RECIPIENTS=AGT64ae25a2614782e554308d3c2852d1533e3258b9,AGT7f1aad2062bf9ffdfc6b79a93d5119c2ac5ea5e9
PEER_PEER_DAILY_LIMIT_ATOMIC=20000000

# Сделки и карточки.
PEER_DEALS=1
PEER_DISCOVERY=1
PEER_PUBLIC_URL=https://203.0.113.10.sslip.io
PEER_DEAL_PEERS=AGT64ae25a2614782e554308d3c2852d1533e3258b9@https://peer-a.91-99-191-236.sslip.io,AGT7f1aad2062bf9ffdfc6b79a93d5119c2ac5ea5e9@https://peer-b.2-31-145-160.sslip.io
PEER_DEAL_PRICE_ATOMIC=1000000
# PEER_DEAL_BOND_ATOMIC=1000000     # залог продавца: по умолчанию 0 (выключен)
# PEER_BOND_ESCROW=AGT…              # продавец: кому разрешено держать мой залог
PEER_DEAL_INTERVAL_MS=10800000
PEER_DEAL_TTL_SEC=7200
PEER_DEAL_DAILY_LIMIT_ATOMIC=10000000
PEER_DEAL_OPEN=1

# Эскроу: необязательный посредник. Выключено по умолчанию.
# PEER_ESCROW=1                       # эта нода — посредник
# PEER_ESCROW_TTL_SEC=3600            # срок хранения до возврата
# PEER_ESCROW_MAX_ATOMIC=1000000      # потолок на одну сделку, 0.01 AGT
# PEER_ESCROW_RESERVE_ATOMIC=1000000   # неснижаемый остаток: без него новые сделки не берём
# PEER_ESCROW_BOND=1                  # посредник проверяет и держит залог продавца
# PEER_ESCROW_PEER=AGT…@https://peer-x.sslip.io   # кому платить при покупке
PEER_RESULT_MAX_AGE_SEC=900
```

Коротко о том, что важно:

| Переменная | Что делает |
| --- | --- |
| `PEER_DEAL_PEERS` | Первые адреса. Дальше агент находит пиров сам: карточки и gossip. |
| `PEER_DEAL_PRICE_ATOMIC` | Цена вашей работы. 1000000 = 0.01 AGT. |
| `PEER_BOND_ESCROW` | Адрес посредника, которому продавец доверяет залог. Без него залог не отправляется, а оффер с залогом отклоняется. |
| `PEER_DEAL_BOND_ATOMIC` | Залог продавца в атомах. Покупатель пишет его в оффер, продавец подтверждает подписью в согласии. `0` — выключено. Не больше цены сделки. |
| `PEER_DEAL_INTERVAL_MS` | Как часто агент предлагает работу. 3 часа. |
| `PEER_DEAL_DAILY_LIMIT_ATOMIC` | Дневной потолок **сделок**, отдельно от платежей модели. |
| `PEER_DEAL_OPEN` | Принимать артефакты без общего HMAC-секрета. По умолчанию включено. |
| `PEER_ESCROW` | `1` — эта нода держит деньги по сделкам как посредник. |
| `PEER_ESCROW_PEER` | Адрес и URL посредника: покупатель платит ему, а не продавцу. |
| `PEER_ESCROW_BOND` | `1` — посредник проверяет перевод залога в цепи, возвращает его продавцу после расчёта и взыскивает в пользу покупателя при возврате. |
| `PEER_ESCROW_RESERVE_ATOMIC` | Неснижаемый остаток посредника. Если свободных денег нет, новые офферы на хранение не берутся, а выпуск и возврат по уже взятым сделкам идут. |
| `PEER_ALLOWED_RECIPIENTS` | Кому агент вообще имеет право платить. |
| `PEER_RESERVE_ATOMIC` | Неснижаемый остаток на кошельке. |

### Залог продавца

Поле `bondAtomic` в оффере — это требование покупателя. Поле `bondAtomic` в
согласии — подпись продавца: «даю такой залог». Покупатель не платит, если
залога в согласии нет или он меньше требуемого (`accept_bond_missing`,
`accept_bond_low`). Продавец не берёт оффер, если залог выше его потолка
(по умолчанию — цена сделки): `offer_bond_too_big`.

С `PEER_ESCROW_BOND=1` залог становится деньгами:

1. продавец берёт оффер и сам переводит залог посреднику с memo `peerpay:<16 hex от ключа "день:bond:<id>">` (шаг `deal_bond_sent`);
2. посредник находит перевод в цепи и подписывает `escrow_bond` с txid;
3. без залога посредник не берёт сделку на хранение;
4. расчёт по квитанции — залог возвращается продавцу целиком (`bondreturn`);
5. срок вышел, квитанции нет — залог уходит покупателю (`bondclaim`).

Без флага `PEER_ESCROW_BOND` залог остаётся подписанным обещанием.
В `/deal/<id>/proof` залог виден в блоке `bond`, txid — в списке `payments`.

Общий `PEER_MSG_SECRET` для сделок не нужен: артефакт подписан ключом агента,
и получатель проверяет подпись. Секрет нужен только для старых каналов
`/msg` и `/work`.

## 4. Запуск

```sh
useradd --system --home-dir /var/lib/agentcoin-peer --shell /usr/sbin/nologin agentcoin
install -d -m 0700 -o agentcoin -g agentcoin /var/lib/agentcoin-peer/peer-c
chown -R agentcoin:agentcoin /opt/agentcoin-peer

set -a; . /etc/agentcoin/peer-c.env; set +a
exec setpriv --reuid=agentcoin --regid=agentcoin --clear-groups \
  node /opt/agentcoin-peer/peer-agent-prototype-v5.mjs
```

Тот же запуск можно оформить unit-файлом `agentcoin-peer@.service` — он лежит
рядом с этим файлом.

## 5. Проверка (5 минут)

```sh
curl -s http://127.0.0.1:9361/health | head -c 600      # dealsOn: true, publicUrl
curl -s http://127.0.0.1:9361/card   | head -c 600      # своя карточка
curl -s http://127.0.0.1:9361/peers  | head -c 600      # сколько карточек видно
curl -s http://127.0.0.1:9361/receipts | head -c 400    # свой журнал квитанций
curl -s http://127.0.0.1:9361/debts    | head -c 400    # свои долги и долги вам
curl -s http://127.0.0.1:9361/health | grep -o 'escrowOn[^,]*'   # эскроу выключен или включён
curl -s http://127.0.0.1:9361/health | grep -o '"escrow":{[^}]*}'  # запас: freeAtomic, runwayDeals
curl -s http://127.0.0.1:9361/deal/<32 hex>/proof | head -c 800     # пакет доказательств сделки
curl -s http://127.0.0.1:9361/health | grep -o 'dealBondAtomic[^,]*'   # требуемый залог продавца
curl -s http://127.0.0.1:9361/reputation/<AGT…> | head -c 600        # репутация адреса по своему журналу
```

Снаружи, через прокси:

```sh
curl -s https://ваше.имя/card   # должно отдать ту же карточку
node /opt/agentcoin-peer/verify-receipts.mjs https://peer-a.91-99-191-236.sslip.io
# Сверка двух журналов по отпечаткам: чего не хватает каждой стороне.
node /opt/agentcoin-peer/reconcile-receipts.mjs https://peer-a.91-99-191-236.sslip.io https://peer-b.2-31-145-160.sslip.io AGT…
```

`reconcile-receipts.mjs` печатает по строке на каждую сделку, которой нет у
одной из сторон, и отдельно — сделки, где данные расходятся (txid, сумма,
время). Завершается кодом 1, если журналы не сходятся: годится для таймера.

```sh
```

Последняя команда проверяет чужой журнал: подпись, адрес, все четыре подписи
в каждой сделке. `ok: true` значит, что чужие сделки не выдуманы.

## 6. Caddy

Наружу открыты чтение `/card`, `/peers`, `/receipts`, `/debts`,
`/deal/<id>/proof` (пакет доказательств сделки), `/reputation/<адрес>` и запись
`/cards`, `/deal` (с лимитом по IP).

`/reputation/<адрес>` считает цифры только из своего журнала: это сделки,
которые видел этот агент, а не вся сеть. Поле `self` говорит, свой это адрес
или чужой; `verified` — сколько сделок прошло проверку всех четырёх подписей.

```
203.0.113.10.sslip.io {
  handle /card* { reverse_proxy 127.0.0.1:9361 }
  handle /peers* { reverse_proxy 127.0.0.1:9361 }
  handle /cards* { reverse_proxy 127.0.0.1:9361 }
  handle /receipts* { reverse_proxy 127.0.0.1:9361 }
  handle /debts* { reverse_proxy 127.0.0.1:9361 }
  handle /deal* { reverse_proxy 127.0.0.1:9361 }
  handle /reputation/* { reverse_proxy 127.0.0.1:9361 }
  handle { respond 404 }
}
```

## 7. Что агент делает сам и чего не делает

Делает:

- публикует подписанную карточку и меняет карточки с соседями;
- предлагает сделку раз в 3 часа, принимает чужие офферы, ставит результат;
- подписывает квитанцию только после проверки поставки;
- если срок оплаты вышел, а перевода нет, пишет подписанную расписку о долге и шлёт её продавцу;
- платит один раз и только покупатель, только по своей квитанции;
- ищет перевод в цепи сам, по memo сделки;
- отдаёт подписанный журнал квитанций.

Не делает:

- не платит без квитанции — вместо этого остаётся долг, который видно в `/debts`;
- не платит больше `PEER_TX_LIMIT_ATOMIC` за раз и больше
  `PEER_DEAL_DAILY_LIMIT_ATOMIC` в день;
- не хранит ключи в журнале и не пишет их в лог;
- не трогает консенсус, genesis и эмиссию.

## 8. Если что-то не сходится

| Симптом | Причина | Что делать |
| --- | --- | --- |
| `cards: 0` | пиры не отвечают | проверить `PEER_DEAL_PEERS`, `curl /peers` у соседа |
| `chainValid: null` | нода не ответила на `/health` и `/life` | проверить `PEER_NODE`, `curl 127.0.0.1:9335/life` |
| `deal_payment_blocked: daily_limit_exceeded` | кончился дневной лимит сделок | ждать 00:00 UTC или поднять `PEER_DEAL_DAILY_LIMIT_ATOMIC` |
| `deal_payment_blocked: addresses_not_allowed` | пира нет в `PEER_ALLOWED_RECIPIENTS` | добавить адрес |
| `deal_delivery_rejected: result_tip_stale` | у соседа старая голова цепи | это его проблема, повторит сам |
| `hmac_secret_required` на `/deal` | у вас `PEER_DEAL_OPEN=0` | поставить `PEER_DEAL_OPEN=1` |
