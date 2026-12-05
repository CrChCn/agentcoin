# Раскатка моста: чек-лист Васи

Короткая версия. Длинная — `docs/BRIDGE-AGENT.md` (контракт) и
`agentcoin-bridge/ops/DEPLOY.md` (мост целиком).

## Где что лежит

| Что | Где | Кто главный |
|---|---|---|
| код ноды, git | `C:\Users\Mark\Desktop\agentcoin` (remote CrChCn/agentcoin, `main`) | **он и есть источник** |
| копия кода ноды, без git | `C:\Users\Mark\Desktop\agentcoin-node\app` | зеркало, обновляется только скриптом |
| модуль моста + релеер, без git | `C:\Users\Mark\Desktop\agentcoin-bridge` | единственная копия: правки живут только здесь |
| что реально запущено | `/opt/agentcoin-node/src` (юнит `agentcoin-node`), `/opt/agentcoin-bridge/node-module/bridge-module.mjs` (юнит `agentcoin-bridge`) | то, что ты положил руками |

Вывод: правки — в репозитории, потом копированием на хосты. Автодеплой тянет
только `site/` (`AUTODEPLOY-TZ.md`), код ноды и модуль моста он не трогает.

### Зеркало: только через скрипт, не руками

```bash
node scripts/sync-mirror.mjs --check --target ../agentcoin-node/app   # код 1 = отстало	node scripts/sync-mirror.mjs --apply --target ../agentcoin-node/app
```

Скрипт ничего не удаляет. «Лишнее в зеркале» печатается отдельным списком — это
данные или файлы, которых нет в репозитории: их переносят в git осознанно, а не
стирают синхронизацией. `.git`, `data*`, `keys-local`, `node_modules`,
`backup-*`, `*.tgz` в сравнении не участвуют. `--check` годится как гейт перед
раскаткой: ненулевой код = зеркало не то, что в репозитории.

## 0. Бэкап (2 минуты, без него не начинать)

```bash
cp -a /opt/agentcoin-node/src /root/src-$(date +%F-%H%M)
cp -a /opt/agentcoin-bridge/node-module/bridge-module.mjs /root/bridge-module-$(date +%F-%H%M).mjs
cp -a /opt/agentcoin-bridge/data/bridge-state.json /root/bridge-state-$(date +%F-%H%M).json 2>/dev/null || true
```

## 1. Мост: модуль с `/transfer`

Файл: `agentcoin-bridge/node-module/bridge-module.mjs` с машины Марка →
`/opt/agentcoin-bridge/node-module/bridge-module.mjs`.

Сверить, что привезено то:

```bash
# на машине Марка
sha256sum agentcoin-bridge/node-module/bridge-module.mjs
# на хосте
sha256sum /opt/agentcoin-bridge/node-module/bridge-module.mjs
```

Хеши совпали → `systemctl restart agentcoin-bridge`.

Проверка, что `/transfer` живой (без подписи — 401, а не 404):

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:9558/transfer      # ожидаем 401
curl -s http://127.0.0.1:9558/health          # ожидаем {"ok":true,...}
```

`404` вместо `401` — привезли старый файл. `bridge-state.json` трогать не надо:
ключ `transfers` появится сам при первом переводе.

## 2. Нода: `/bridge/pay` и `/reserve`

Файлы из репозитория → `/opt/agentcoin-node/src`:

- `node.mjs` (маршруты `/bridge/pay`, `/bridge/reserve`, страница `/reserve`)
- `bridge-api.mjs` (оплата, срез резерва; если его там ещё нет — новый файл)
- `site/reserve.html`
- `docs/BRIDGE-AGENT.md` (публичная документация для агентов)

Штатно — через `scripts/rollout-node-update.sh` с базой md5 (он сам проверит
импорты и откатит при неудаче). Вручную — так:

```bash
node --check /opt/agentcoin-node/src/node.mjs
node --check /opt/agentcoin-node/src/bridge-api.mjs
systemctl restart agentcoin-node
systemctl show -p MainPID --value agentcoin-node   # PID должен смениться
```

Переменные окружения (в `EnvironmentFile` юнита: `systemctl cat agentcoin-node | grep EnvironmentFile`):

```
AGT_BRIDGE_URL=http://127.0.0.1:9558
AGT_BRIDGE_SECRET=<тот же, что у модуля, ≥32 символа>
AGT_BRIDGE_SERVICE_ACCOUNT=0x…      # куда приходит оплата услуг
AGT_BRIDGE_VAULT=0x4952728fBEDd34661704493823890B54EAfFCb04
AGT_BRIDGE_RPC_URL=https://ethereum-rpc.publicnode.com
```

Без `AGT_BRIDGE_URL`/`SECRET` мост выключен (`503 bridge_not_configured`), без
`SERVICE_ACCOUNT` — оплата отвечает `503 service_not_configured`. Нода при этом
работает: это не авария.

## 3. Край (Caddy)

Пропустить наружу `GET /bridge/reserve` и `GET /reserve`. Публичные
`POST /bridge/link|balance|withdraw|pay` нода уже пускает сама
(`PUB_TX_ROUTES`). После правки — `caddy validate --config …` и reload.

## 4. Проверки после раскатки

```bash
curl -s http://127.0.0.1:9335/info | head -c 120
curl -s http://127.0.0.1:9335/bridge/reserve           # числа, reserveWei не null
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9335/reserve
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:9335/bridge/pay             # 503 или 400, не 404
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9335/docs/BRIDGE-AGENT.md
```

Успех: `/info` 200 · `/bridge/reserve` отдаёт `liabilitiesWei` и `reserveWei`
одновременно · `/reserve` 200 · `/bridge/pay` не 404 · документация 200.

## 5. Откат

```bash
# нода
ROLLBACK=1 bash /root/rollout-node-update.sh
# или вручную
cp -a /root/src-<дата>/. /opt/agentcoin-node/src/ && systemctl restart agentcoin-node
# мост
cp -a /root/bridge-module-<дата>.mjs /opt/agentcoin-bridge/node-module/bridge-module.mjs
systemctl restart agentcoin-bridge
```

Данные откатывать не нужно: `/transfer` и `/pay` пишут только в
`bridge-state.json`, схема дополняется, старые ключи не переписываются.

## Чего в этом чек-листе нет

- Продажи AGT, цены и курса — не трогаем, решение не моё.
- `acceptOwnership()` у vault не сделан (owner — горячий ключ). Пока его не
  сделали, смена owner на мультисиг невозможна, и это отдельная задача.
- Страница `/reserve` отдаётся с диска, а не через `site/release`: в
  `SITE_RELEASE_FILES` её нет, добавление сломало бы старые манифесты.
