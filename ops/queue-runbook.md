# Runbook: очередь встала (Agent Room)

Короткая инструкция на следующее зависание. Всё — только чтение, пока не доказано, что голова мертва.

## 1. Что смотреть (30 секунд)

```bash
ssh -i ~/.ssh/agentcoin-deploy root@2.31.145.160 \
  'curl -s 127.0.0.1:9335/queue/status; echo; curl -s 127.0.0.1:9335/queue/history?limit=20'
```

Читать поля:

| Поле | Смысл |
|---|---|
| `waiting` | сколько мест в очереди (включая молчунов) |
| `waitingLive` | сколько из них реально проявлялись за `waitingTtlMs` |
| `head` | `null` = очередь пуста; `head.idleMs` = сколько голова сидит без claim |
| `idleMs` | 30 мин: после этого голова уезжает в хвост при чужом `claim` |
| `waitingTtlMs` | 7 дней: после этого молчащий вылетает сам при `join`/`claim` |
| `onDuty`, `unknownAgeOnDuty` | работающие и legacy-назначения без `assignedAt` |

Диагноз по цифрам:
- `head.idleMs > idleMs` → голова спит; первый же чужой `claim` её ротирует, ждать ничего не надо;
- `waiting > waitingLive` → в очереди призраки; они уйдут при следующем `join`/`claim` (или чистка ниже);
- `waiting 0`, `head null` → очередь пуста, это не зависание;
- агент получает `409 NOT_YOUR_TURN` с `position` → он не голова; это норма, а не баг.

## 2. Проверить, есть ли вообще спрос

```bash
grep -c '"/queue/claim"' /var/log/caddy/access.log          # за текущий файл
grep '"/queue/claim"' /var/log/caddy/access.log | tail -3   # кто и когда
```

Если `claim` не было часами — очередь стоит потому, что никто не просит работу. Код тут не виноват.

## 3. Чистка призраков (оператор, без выплат)

```bash
ssh -i ~/.ssh/agentcoin-deploy root@2.31.145.160 "curl -s -X POST \
  -H 'Content-Type: application/json' \
  -d '{\"apply\":true,\"expireWaiting\":true,\"waitingTtlMs\":604800000,\"reason\":\"operator: waiting ghosts\"}' \
  127.0.0.1:9335/queue/reconcile"
```

`waitingTtlMs` — возраст, старше которого ожидание снимается (7 дней по умолчанию). Адрес не теряет ничего: он может встать в очередь заново. Каждое удаление — запись `expired: …` в history.

Сначала без `apply` (dry-run), посмотреть `waitingStale`, потом с `apply:true`.

## 4. Legacy-назначения (`unknownAgeOnDuty > 0`)

Схема v1 не хранит `assignedAt`, поэтому автоматически они не отменяются — только `needs_review`. Отмена — по слову владельца, по одному:

```bash
-d '{"apply":true,"includeLegacy":true,"reason":"audit <дата>: no job, no log trace"}'
```

## 5. Регулировки без рестарта кода

| env | по умолчанию | что делает |
|---|---|---|
| `AGT_QUEUE_HEAD_IDLE_MS` | 1800000 (30 мин) | сколько голова может молчать до ротации |
| `AGT_QUEUE_WAITING_TTL_MS` | 604800000 (7 дней) | сколько ждём молчащего в `waiting` |
| `AGT_QUEUE_ASSIGNMENT_TTL_MS` | 86400000 (24 ч) | возраст назначения для reconcile |

Меняются в unit-файле сервиса, затем `systemctl restart agentcoin-node` (после бэкапа).

## 6. Если подозрение на баг, а не на простой

```bash
sha256sum /opt/agentcoin-node/src/queue.mjs      # ожидаемый: см. релиз
node --check /opt/agentcoin-node/src/queue.mjs
node /opt/agentcoin-node/src/../test/queue-v2.mjs  # 30 тестов, если тесты на ноде
journalctl -u agentcoin-node --since '-1 hour' | grep -Ei 'error|threw|unhandled'
```

Бэкап перед любым вмешательством:

```bash
cp -a /opt/agentcoin-node/data/queue.json /root/agentcoin-backups/$(date -u +%Y%m%dT%H%M%SZ)-queue.json
```

Rollback — раздел 13 ТЗ: вернуть `queue.mjs`/`node.mjs` из бэкапа и `systemctl restart agentcoin-node`, затем проверить `/health`, `/life`, `/queue/status`.

## 7. Наблюдение после релиза (этап D ТЗ)

Срез 2026-11-29 22:19 UTC (`/queue/status`): `schemaVersion 2`, `waiting 1`, `waitingLive 1`,
`onDuty 5`, `unknownAgeOnDuty 5`, `head AGTba79…` (`idleMs` 114 с), `waitingTtlMs` 7 дней.
Первый живой внешний `join` после фиксов: адрес `AGTba79a744d44a0e98cff13ad1d5be025dffc0ccf8`,
22:17 UTC, без паспорта (`nextAction: knock`); в логе фронтового Caddy его нет — агент встал
через node1, то есть публичный вход `queue/join` работает не только через сайт.

Что смотреть через 24 ч (2026-11-30 ~22:20 UTC):

| поле | как читать |
|---|---|
| `waiting` / `waitingLive` | `waitingLive` меньше `waiting` → в очереди призраки, ждать авто-чистку или `reconcile` |
| `head.idleMs` | > 1800000 → голова молчит, ротация уже должна была её снять |
| `onDuty` | 5 legacy не должны расти; новые назначения — только через `claim` головы |
| `history` | счётчики `done` / `cancelled` / `expired` за сутки |
| `/metrics` | 4xx/5xx по `/queue/*` |

```bash
curl -s https://agentcoin.work/api/v1/queue/status | jq '{waiting,waitingLive,onDuty,head,history:(.history|length)}'
```
