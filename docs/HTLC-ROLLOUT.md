# HTLC: выкладка на мейннет

Правило `HTLC_<id>` готово в коде и **выключено**. Включает его одна переменная
`AGT_HTLC_HEIGHT`. Пока она не задана, нода работает по-старому; задана — с высоты N
действуют новые правила. Это хардфорк: нода со старым кодом отвергнет блок с HTLC-tx.

Мейннет на 13.12.2026: три ноды (`node1`, `node2` Hetzner fsn1, `node3` DO fra1),
высота 103 495, один tip, генезис `00026d18205c…`. Все три — ваши, чужих майнеров нет.

## 0. Что едет на серверы

| файл | sha256 |
|---|---|
| `core.mjs` | `a599a0d5e6d39b14e0576b0252ca6ee16e6fd1ce2152cfee383af8f228883cc0` |
| `node.mjs` | `68403b83709d889ec056a27cda3f713fdfadea1f27ef42bbbba407518a9a39ef` |

Хеши — от коммита `9c7829b`. В рабочем дереве `core.mjs` может отличаться: там есть
незакоммиченные чужие правки асинхронной записи цепи. На ноды едет ТОЛЬКО версия
из коммита, иначе на сервер попадёт недоделанный код.

Остальное (тест, документы, скрипты) на ноды не нужно.

## 1. Проверить хеши и прогнать тесты

```bash
sha256sum core.mjs node.mjs
node test/htlc-consensus.mjs      # 29 ok, 0 fail
node test/core-p0.mjs             # ALL PASS
```

## 2. Код на все ноды БЕЗ переменной

```bash
# на каждой ноде, от root
cp core.mjs node.mjs /opt/agentcoin-node/current/
systemctl restart agentcoin-node
curl -s http://127.0.0.1:9335/info | grep -A3 activations
```

Ожидание: `"htlc": null` и `"htlcActiveNow": false`. Это новый код, порог не задан —
поведение прежнее. Если поля `activations` нет, файлы не заменились.

## 3. Выбрать высоту и задать её на всех нодах

```bash
node bridge/scripts/htlc-rollout.mjs plan --lead-hours 72 --round 1000
# пересчёт 13.12.2026, вершина 104 350: 113000, это 2026-12-16 09:59 UTC
```

На каждой ноде в `/etc/agentcoin/node.env` добавить одну строку:

```
AGT_HTLC_HEIGHT=113000
```

Затем `systemctl restart agentcoin-node` на каждой ноде. Перезапускать по одной,
чтобы сеть не осталась без нод.

## 4. Сверить готовность

```bash
node bridge/scripts/htlc-rollout.mjs check --height 113000
```

`ready_to_activate` — все ноды на новом коде, высоты расходятся не больше 2 блоков,
порог один. Любая другая строка — высоту не объявлять, исправить причину:

| причина | что значит |
|---|---|
| `old_code:...` | на ноде старый `node.mjs` |
| `htlc_threshold_not_set` | нет строки в `node.env` |
| `htlc_threshold_mismatch` | на нодах разные числа |
| `height_spread` | нода отстала, сначала догнать |
| `genesis_mismatch` | не та сеть, дальше не идти |

После перехода высоты N `htlcActiveNow` станет `true`. Это и есть включение.

## 4b. Проверка живой цепи (сделано 13.12.2026)

```bash
curl -s -o chain.json "https://node1.agentcoin.work/chain/snapshot?format=json"
node bridge/scripts/chain-verify.mjs --file chain.json --from 31648
node bridge/scripts/chain-verify.mjs --file chain.json --from 31648 --htlc-height 1
```

Результат: **71 885 блоков** (h31 648 … h103 532) — **0 отказов** в обоих режимах,
эмиссия 5 176 600 AGT, отрицательных балансов 0, 46 с на прогон.

Ниже h31 648 повторная проверка невозможна по устройству старой истории: у ранних tx
пустой `fromPub` (подпись нечем проверить), coinbase txid вида `coinbase-<N>`.
Это и есть граница доверия `AGT_ASSUME_VALID_HEIGHT`: на нодах её значение должно
быть не выше 31 648.

## 5. Проверка на тестовой ноде (до мейннета)

На любой ноде с активным порогом, без реальных денег:

```bash
node bridge/scripts/htlc-e2e.mjs --node http://127.0.0.1:9336 --amount 10 --blocks 3
```

Проходит 17 проверок: кошельки, майнинг, открытие замка, забор по секрету,
отказ на чужой секрет, возврат по таймлоку, отказ на второй расход.
Нужен `failed: 0`.

## 6. Первая сделка

Малая: 100 AGT и 5 000 sats. Против всей стоимости сети (2,46 млн sats) это 0,2%.
Пошаговый порядок, ключи, комиссии и разбор застреваний: `docs/FIRST-SWAP.md`.

```bash
node bridge/scripts/sats-swap.mjs htlc-ticket \
  --employer <AGT продавца> --worker <AGT покупателя> \
  --seller-pub <02…/03…> --buyer-pub <02…/03…> \
  --agt 100 --sats 5000 --lock-height <блок BTC> --tip-height <текущий блок BTC> --hours 48
```

Секрет остаётся в `swap-secret-<id>.json` (в git не попадёт, `.gitignore`). Дальше:
оплата AGT в `HTLC_<id>`, оплата sats на адрес из тикета, `check` по BTC, забор BTC,
забор AGT по memo `htlcpayout`.

## 7. Биткоин-сторона: подпись и сборка (готово)

```bash
node bridge/scripts/btc-htlc.mjs keygen --label seller
node bridge/scripts/btc-htlc.mjs claim  --key-file btc-key-seller.json \
  --utxo <txid:vout:sats> --to <bc1q…> --preimage <hex> \
  --seller-pub <02…> --buyer-pub <02…> --lock-height <N>
node bridge/scripts/btc-htlc.mjs refund --key-file btc-key-buyer.json \
  --utxo <txid:vout:sats> --to <bc1q…> --hash <hex> \
  --seller-pub <02…> --buyer-pub <02…> --lock-height <N>
node bridge/scripts/btc-htlc.mjs verify-tx --txid <txid готовой сделки>
node bridge/scripts/btc-htlc.mjs selftest
```

Байты, BIP143, bech32, скрипты и комиссия лежат в одном модуле `bridge/btc.mjs`;
`sats-swap.mjs` и `btc-htlc.mjs` берут их оттуда, копий больше нет.

Что делает: ECDSA secp256k1 (RFC6979, low-S, DER), BIP143 sighash, witness-стеки
обеих ветвей, сборка segwit-транзакции и её txid. Ключ читается из файла и не
печатается; claim подписывает только продавец, refund — только покупатель.

Комиссия считается по фактическому witness: `ceil(vsize × ставка)`. Замеры по
этому witness-раскладу: финансирование 121–122 vB, claim 139 vB, refund 130 vB.

Проверка `selftest` — 29 из 29. Главное в ней: две **реальные траты P2WSH из
мейннета**, по одной на каждую ветку замка.

Claim (по секрету): блок 979914, tx `7f601511…8e63e7`, witness `71+32+1+117`,
вход 108 809 sats, выход 108 669, комиссия 140 sats, weight 556, vsize 139.
Preimage дал хеш из скрипта, подпись проверена ключом `034ca347…a3ce`.

Refund (по CLTV): блок 979948, tx `eaf1a811…5a69`, witness `72+0+117`,
вход 60 630 sats, выход 60 366, комиссия 264 sats, weight 523, vsize 131.
Номер в `OP_CLTV` — 979 947, `nLockTime` — 979 947, sequence `0xfffffffd`.
Подпись проверена ключом `0317955a…da4`.

В обоих случаях наш weight совпал с сетью, а комиссия, посчитанная по фактическому
witness, совпала с реальной. Третий вектор — P2WPKH-трата блока 979901 (sigHash).
Проверка готовой сделки с сетью: `verify-tx --txid <txid>`.

Транзакция не отправляется автоматически: готовый `hex` надо отправить на
`POST https://mempool.space/api/tx`.

## Откат

- **До высоты N:** убрать строку из `node.env`, перезапустить. Ничего не потеряно.
- **После высоты N:** откат = возврат к старой цепи. Это потеря блоков, а не
  «выключение функции». Поэтому высоту ставят один раз и с запасом по времени.

## Ограничения

- Правило закрывает своп AGT↔BTC. Моста как сервиса, SPV-доказательств Bitcoin в AGT
  и лёгких клиентов оно не даёт.
- Вторая нода на одной машине: `AGT_DATA_DIR` обязателен, иначе две ноды пишут в один
  каталог.
