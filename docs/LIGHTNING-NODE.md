# Lightning-нода агентства свопа (node1)

Поднята 14.12.2026 для дешёвых и быстрых переводов sats. Своп AGT ↔ Bitcoin
она не заменяет: замок с секретом живёт в основной сети. Нода ускоряет
перевод sats до и после свопа.

## Что стоит

| параметр | значение |
|---|---|
| программа | lnd 0.21.8-beta, sha256 сверен с манифестом релиза |
| где | node1 (`root@node1.agentcoin.work`), каталог `/root/lightning` |
| служба | `lnd.service`, автозапуск, `Restart=always` |
| сеть Bitcoin | Neutrino (лёгкий клиент), комиссии берёт с `nodes.lightning.computer` |
| псевдоним | `agt-swap` |
| адрес для пополнения | `bc1qjeyegprm0c62lnq5xgvp8vsqr9ywuhe3e5q5x2` |
| высота на 14.12 | 980 067, `synced_to_chain: true` |

## Проверка

```bash
systemctl is-active lnd
lncli --lnddir=/root/lightning getinfo | grep -E "synced|block_height|num_peers"
lncli --lnddir=/root/lightning walletbalance
lncli --lnddir=/root/lightning listchannels
journalctl -u lnd -n 50 --no-pager
```

## Секреты

| файл | что внутри |
|---|---|
| `/root/lightning/seed-words.txt` | 24 слова кошелька, права 600 |
| `/root/lightning/password.txt` | пароль кошелька, права 600, нужен при каждом старте |

Слова нужны для восстановления при потере сервера: сделать офлайн-копию
(бумага или офлайн-носитель) и никому не пересылать. В git и в чат они не попадают.

## Каналы

Каналов пока нет. Для одного свопа нужно 100 000 sats (одна сделка — 50 000),
минимум сети — 20 000 sats, плюс комиссия около 300–1 000 sats.

Порядок:

```bash
# 1. пополнить адрес выше, дождаться 1 подтверждения
lncli --lnddir=/root/lightning walletbalance
# 2. открыть канал к крупному узлу
lncli --lnddir=/root/lightning openchannel --local_amt 100000 --sat_per_vbyte 1 --node_key <pubkey>
# 3. проверить
lncli --lnddir=/root/lightning listchannels
```

Входящая ликвидность (чтобы клиенты платили нам) сама не появится: нужен
сервис вроде Olympus от ZEUS (LSPS1) или чужой канал к нам. Это отдельное
решение и отдельные деньги.

## Риски

- Кошелёк горячий: ключи лежат на том же сервере, что и нода AGT.
- Закрытие канала стоит сетевой комиссии; при обрыве связи нужен force-close.
- Нода AGT на том же сервере: следить за памятью (`free -m`), lnd берёт 200–400 МБ.
- Без офлайн-копии слов восстановление после потери диска невозможно.
