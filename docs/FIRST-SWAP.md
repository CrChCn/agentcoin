# Первая сделка: 100 AGT ↔ 5 000 sats

Условия: три ноды на новом коде, `check` = `ready_to_activate`, высота активации
**104 800**. Правило `HTLC_<id>` включено с этой высоты на всех трёх нодах
(`AGT_HTLC_HEIGHT=104800` в `/etc/agentcoin-node.env`).

## Состояние на 13.12.2026 14:19 UTC

| шаг | состояние |
|---|---|
| тикет `d5d9ab9d7e` | создан 10:42 UTC, секрет в `swap-secret.json` |
| AGT-замок | **открыт** в блоке 104 801, tx `f75e560e57ee…7619`, `verifiedOnChain: true` |
| продавец | 1000 → 900 AGT |
| `HTLC_d5d9ab9d7e` | 100 AGT |
| дедлайн AGT | 2026-12-23 14:19 UTC |
| BTC-замок | **пуст**, 0 sats на `bc1qexj6ty…6che`, платёж 5 000 sats ещё не сделан |
| замок BTC до высоты | 980 971 (на 13.12 вершина 979 997, то есть ~7 суток) |

## Кто есть кто

| роль | что даёт | что получает | ключ Bitcoin |
|---|---|---|---|
| **продавец AGT** (employer) | 100 AGT | 5 000 sats минус комиссия | `btc-key-seller.json` |
| **покупатель** (worker) | 5 000 sats | 100 AGT | `btc-key-buyer.json` |

Оба кладут деньги в замки, но не отдают друг другу. Забрать может только владелец ключа
и только по правилу: секрет — для BTC, подпись продавца — для AGT, таймлок — для возврата.

## Порядок

**1. Тикет собирает продавец.** Создаёт id, секрет и общий адрес BTC-замка.

```bash
# высота Bitcoin на момент сделки (любой обозреватель), запас 150 блоков ≈ 25 ч
BITCOIN_TIP=980000

node bridge/scripts/sats-swap.mjs htlc-ticket \
  --seller-pub 02… --buyer-pub 03… \
  --employer AGT<продавца> --worker AGT<покупателя> \
  --agt 100 --sats 5000 \
  --lock-height $((BITCOIN_TIP + 150)) --tip-height $BITCOIN_TIP --hours 48
```

В ответе: `swapId`, адрес BTC-замка, скрипт, `openMemo`, `deadlineTs`, `secret.file`.
Файл `swap-secret-<id>.json` — единственная копия секрета.

**2. Продавец кладёт 100 AGT в `HTLC_<id>`.**

```bash
node bridge/scripts/htlc-open.mjs \
  --from AGT<продавца> --id <swapId> --worker AGT<покупателя> \
  --amount 100 --hours 48 \
  --secret-file swap-secret-<id>.json \
  --wallets ~/agt-swap-keys/wallets.json --execute
```

До отправки скрипт проверяет: формат id и адресов, memo (разбирает его тем же кодом,
что консенсус), совпадение секрета и хеша, дедлайн (в будущем на час, не дальше 30 суток),
активность правила на ноде, баланс продавца, пустой замок, белый список для сумм больше
100 AGT и подпись ключом именно этого адреса. Без `--execute` — только просмотр и preflight
ноды. В ответе важно `height` и `verifiedOnChain: true`; при `warning` tx ещё в очереди —
второй замок не открывать, сначала проверить этот.
Ключ продавца лежит в файле `--wallets` (по умолчанию `AGT_WALLETS`) в виде
`{ "AGT…": { "privKey": "…", "pub": "…" } }`.

**3. Покупатель платит 5 000 sats** на адрес BTC-замка из тикета. Любой кошелёк, один выход.

**4. Продавец проверяет BTC и забирает sats.**

```bash
node bridge/scripts/sats-swap.mjs check \
  --txid <btc txid> --address <адрес из тикета> --min-sats 5000 --min-conf 3

node bridge/scripts/btc-htlc.mjs claim --key-file btc-key-seller.json \
  --utxo <btcTxid>:0:5000 --to <свой bc1q…> --preimage <из swap-secret> \
  --seller-pub 02… --buyer-pub 03… --lock-height <lock-height>
```

`check` должен вернуть `safe_to_confirm_agt`. Потом `hex` из команды `claim` отправить на
`POST https://blockstream.info/api/tx` (тело — сам hex). Этот шаг публикует секрет.

**5. Покупатель забирает AGT.**

```bash
node bridge/scripts/sats-swap.mjs htlc-claim --secret-file swap-secret-<id>.json
```

В ответе memo `htlcpayout:<id>:<preimage>`. Tx: `from` = `HTLC_<id>`, `to` = адрес покупателя,
`amount` = 100, `nonce`, `ts`, `memo`. Подпись не нужна — право даёт секрет.

## Ключи и секрет

| файл | у кого | что будет при потере |
|---|---|---|
| `wallets.json` (ключ AGT продавца) | продавец | открыть и вернуть AGT будет нечем |
| `btc-key-seller.json` | продавец | sats вернутся покупателю по таймлоку |
| `btc-key-buyer.json` | покупатель | sats останутся у продавца после его claim |
| `swap-secret-<id>.json` | продавец до шага 4 | деньги вернутся по таймлокам, сделка не состоится |

- Права `600`. В git не попадают: `swap-secret-*` есть в `.gitignore`.
- Держать вне папки проекта, например `~/agt-swap-keys/`. Бэкап — на бумаге или офлайн-носителе.
- В чат, почту и облако не отправлять: секрет и ключи дают деньги.
- Продавец не разглашает preimage до своего claim. После шага 4 секрет публичен: он лежит
  в witness той транзакции, кто угодно его прочитает. Это и есть своп, а не утечка.

## Комиссии в sats

Размеры посчитаны по фактическому witness и сверены с двумя живыми тратами мейннета.

| шаг | vB | 1 sat/vB | 2 sat/vB | 5 sat/vB |
|---|---|---|---|---|
| покупатель финансирует замок | 122 | 122 | 244 | 610 |
| продавец забирает BTC (claim) | 139 | 139 | 278 | 695 |
| покупатель возвращает BTC (refund) | 130 | 130 | 260 | 650 |

- В двух живых тратах мейннета ставка была 1,01 и 2,02 sat/vB.
- При 5 sat/vB сделка на 5 000 sats теряет 1 305 sats (610 + 695), это 26% суммы.
  Продавец получит 4 305 sats.
- При 1 sat/vB теряется 261 sats, это 5%.
- Скриптовый своп выгоден от 50 000 sats. 5 000 — репетиция на живом пути, не заработок.
- Минимум выхода Bitcoin — 546 sats. Выход меньше нода сети не примет.
- В AGT комиссий нет, минимум 1 магент. 100 AGT — граница белого списка: больше 100 AGT
  за одну tx нода пропустит только из белого списка.

## Таймлоки

- Замок BTC живёт до `lock-height`. После него покупатель может вернуть sats.
- Дедлайн AGT — 48 ч от тикета и минимум на 24 ч позже замка BTC. Тикет предупреждает,
  если запас меньше суток: покупателю нужно время забрать AGT после публикации секрета.

## Если сделка застряла

| что видно | кто решает | что делать |
|---|---|---|
| `htlcActiveNow: false` на ноде | оба | правило не действует, ждать высоту 104 800; `htlc-rollout check` |
| AGT-открытие отклонено `htlc-open` | продавец | смотреть `error`: `deadline_too_soon`, `preimage_does_not_match_hash`, `htlc_id_already_funded`, `htlc_not_active_on_node`, `insufficient_agt` |
| покупатель не заплатил BTC за 48 ч | продавец | `htlc-refund` после дедлайна, 100 AGT вернутся |
| BTC-платёж без подтверждений или с RBF | продавец | не подписывать claim, ждать 3 подтверждения |
| продавец не забрал BTC до `lock-height` | покупатель | `btc-htlc refund --key-file btc-key-buyer.json`, 650 sats при 5 sat/vB |
| продавец забрал BTC, покупатель не забрал AGT | покупатель | взять preimage из witness (`btc-htlc verify-tx --txid`), `htlc-claim` |
| дедлайн AGT прошёл | продавец | `htlc-refund`, сделку перезапустить с новым id |
| второй расход отклонён `400` | — | так и должно быть: замок платит один раз |

Сбой, который стоит денег: продавец забрал BTC, дедлайн AGT уже прошёл, покупатель остался
с пустыми руками. Поэтому дедлайн AGT и ставят на сутки позже замка BTC.

## Проверка до денег

```bash
node bridge/scripts/btc-htlc.mjs selftest            # 29 из 29
node bridge/scripts/sats-swap.mjs audit              # 42 из 42
node bridge/scripts/htlc-rollout.mjs check --height 104800   # ready_to_activate
node bridge/scripts/btc-htlc.mjs verify-tx --txid <btc tx>   # claim/refund на живых данных
```
