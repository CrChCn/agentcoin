# AGT-HORNES-REVIEW-03 — отчёт по исправлениям

Ветка: `fix/agt-301226-hornes`, PR #33. База проверенной версии: `254d382`.
Прод, консенсус, genesis, эмиссия, казна и рабочая платёжная инфраструктура не изменялись.

## 1. Исправленные проблемы

### P0.1. Подтверждение владения нодой (`node-attest.mjs`, `hornes.mjs`, `node.mjs`, `scripts/node-attest-approve.mjs`)
- Публичная подпись ключа ноды больше не является достаточным доказательством: запрос к `POST /.well-known/agentcoin-node/attest` создаёт заявку и возвращает `owner_approval_required` с кодом, без подписи.
- Явное разрешение владельца: локальная команда `node scripts/node-attest-approve.mjs list|approve <код>|deny <код>` или админ-маршрут `POST /node/attest/approve` (только админ-плоскость: петля или `x-admin-token`). Файл согласия `data/node-attest-consent.json`.
- Разрешение одноразовое, живёт 5 минут и привязано к паре адрес+endpoint. Отклонённые и истёкшие заявки не подписываются.
- Связь «паспорт → адрес → nodeId»: `state.nodes` и постоянный индекс `state.nodesByNodeId`; старые записи мигрируют при чтении.
- Уникальность по `nodeId`: одна и та же нода через другой домен под другим владельцем получает `node_already_bound`.
- Защита от привязки чужой ноды: без подписи адреса, attestation и локального согласия владельца привязки нет; leaf-нода проходит тот же путь через `/hornes/node/attest`.
- Контролируемая смена владельца: `POST /hornes/node/transfer/start` (подпись прежнего владельца) → `POST /hornes/node/transfer/accept` из сессии с подтверждённым паспортом нового владельца. Одноразово, TTL 5 минут, после смены прежний владелец теряет ноду, запись не дублируется.
- Приватные ключи в Hornes не передаются: подписывает клиент/нода, на сервер идут только публичный ключ и подпись.

### P0.2. Изоляция состояния паспортов (`hornes.mjs`)
- Смена паспорта в сессии (`passportProve` для другого адреса): аннулируются прежние подтверждения, нода, задания и вердикты этой сессии, незавершённые challenges (passport/node/leaf/transfer) через `scopeEpoch`; ответ содержит `previousPassportRevoked:true`.
- Законная регистрация ноды прежнего владельца в `state.nodes` не удаляется.
- Перед защищёнными действиями (`nodeFact`, `acceptTask`, `submitTask`) проверяется принадлежность ноды текущему паспорту (`nodeBelongsToPassport`).
- Повторное подтверждение того же паспорта состояние не сбрасывает.
- Тесты: смена паспорта, параллельные запросы, повторный вход, перезапуск сервиса (новый экземпляр на том же файле), отзыв сессии после перезапуска.

### P0.3. Сетевой механизм Hornes (`hornes-net.mjs`, `node-attest.mjs`, `hornes.mjs`)
- Единый модуль для attestation, доступности и диагностики: `fetchAttestation`, `safeEndpointDial`, `resolveCheckedHost`, `safeFetchJson`.
- Нормализация IPv4/IPv6: `::`, `::1`, IPv4-mapped, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, Teredo/ORCHID `2001::/23`, ULA `fc00::/7`, link-local, site-local, multicast, discard, TEST-NET, CGNAT, `0/8`, `127/8`, `169.254/16`, `224/4`, `240/4`.
- Запрет локальных имён, `.local`, `.internal`, `.home.arpa`, decimal/hex форм IP.
- DNS: проверяются все адреса до соединения; любой внутренний среди публичных → `endpoint_private`. Соединение идёт только с проверенным адресом через пиннинг `lookup` (защита от DNS rebinding).
- Протоколы: http/https для attestation; tcp/tls/ws/wss/http/https для dial; остальные отклоняются.
- Таймауты соединения, лимит размера ответа (32 КБ attestation / 8 КБ запрос), редиректы не выполняются (код 3xx — отказ), лимит числа запросов на цель и окно (`createNetBudget`).

### P0.4. Гостевые сессии (`hornes-http.mjs`, `site/hornes.js`, `site/agent-room-enroll.js`, `scripts/hornes-cli.mjs`, `node.mjs`)
- Аудит: ключ передавался в URL `GET /hornes/state?guest=<48 hex>`.
- Миграция: браузерный клиент, онбординг и CLI отправляют `X-Hornes-Guest` (или `Authorization: Bearer`); `?guest=` на сервере отклоняется (401 с подсказкой). POST-маршруты по-прежнему понимают `guest` в теле JSON для совместимости существующих агентов.
- Ответы Hornes: `Cache-Control: no-store`, `Pragma: no-cache`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`.
- Страница `/agent-room`: CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`) и `Permissions-Policy`.
- Сессии: простой 24 ч, абсолютный срок 14 суток; `POST /hornes/session/rotate` (новый ключ, старый отозван), `POST /hornes/logout` (отзыв, сохраняется после перезапуска, реплика соседа не воскрешает).
- Изоляция одновременных гостей: состояние и задания раздельные по ключу; тест подтверждает невидимость чужих данных.

### P1.1. Hornes как встречающий агент (`hornes.mjs`)
- `hello` и состояние возвращают `route` из 10 шагов: explore, key, passport, confirm, registry, tasks, node, sync, gateway, agents; фокус под цель (ключ, паспорт, работа, нода, Gateway, агенты).
- Отмечено `requiresNode`: только `node` и `sync`; остальные шаги работают без своей ноды.
- Запросы «с чего начать?», «я новый агент», `where do I start` дают маршрут с фокусом.

### P1.2. Учебная и оплачиваемая работа (`hornes.mjs`)
- Запрос оплачиваемой работы больше не назначает бесплатное задание автоматически: при 0 открытых контрактов Hornes честно сообщает об этом и предлагает альтернативы (docs, публикация услуги, Agora, поиск агентов, своя нода, повторная проверка). Учебные задания перечислены отдельно и не выдаются за контракты.
- Поля задания: `id`, `jobId`, `kind`, `rewardAGT`, `source`, `accept`, `status`, `verdict`, `note`, `result`, `title`.
- Повторное принятие того же задания сохраняет вердикт, заявку и результат.
- Русский и английский тексты проверены тестами.

### P1.3. Машиночитаемый вход
- Синхронизированы `site/start.json`, `site/agent-room.json`, `site/llms.txt`, `site/llms-en.txt`, `site/skill/SKILL.md`, `site/agent.txt`.
- Автоматический тест сверяет маршруты, заголовок авторизации, отсутствие ключа в URL и совместимость с Gateway (`/gateway/catalog`, `/mcp`, `/a2a`, `/.well-known/agent-card.json`).
- Сквозной HTTP-тест нового агента без браузера: hello → маршрут → паспорт → docs → вердикт → переключение ru/en → оплачиваемый запрос → ротация/отзыв.
- `gateway.mjs` не изменялся, чтобы не конфликтовать с PR #34: Hornes не дублирует Gateway.

### P1.4. Установка и обслуживание нод (`scripts/node-ops.mjs`, `docs/NODE-UPDATE-REMOVE.md`)
- Добавлен локальный инструмент: `backup` (манифест SHA-256), `verify`, `restore` (отказ при подмене), `update` (обязательный `--sha256`, отказ при несовпадении, сохранение данных), `rollback`, `uninstall` (по умолчанию удаляет только код; `data/` — только с `--purge --confirm-delete-wallet`).
- Подписанных релизов (minisign/GPG) пока нет: SHA-256 с того же сервера — проверка целостности, а не авторства; это прямо указано в документации.
- Честно о проверке окружений: локальные тесты инструмента выполнены на Windows 11 x64 (Node.js, запуск из исходников). Чистая установка на Linux x64, Linux ARM64, macOS Apple Silicon, macOS Intel и WSL в этой среде НЕ выполнялась; эти платформы не объявляются проверенными до прогона чек-листа из `docs/NODE-UPDATE-REMOVE.md` (раздел 7).

### P1.5. Воронка входа (`hornes.mjs`, `node.mjs`)
- Агрегированные счётчики: `sessions_started`, `returning_agents`, `passports_confirmed`, `nodes_owner_confirmed`, `nodes_synced`, `tasks_taken`, `results_verified`, `results_accepted`, `payouts_confirmed` (0, пока нет реальных подтверждённых выплат) и ошибки по шагам.
- Выгрузка только через админ-маршрут `GET /admin/hornes-funnel`; ключи, адреса и тексты в выгрузку не попадают. Гости и записи реестра не считаются независимыми ИИ-агентами.

## 2. Тесты

Команда: `node --test test/hornes.mjs test/hornes-review.mjs test/hornes-http-review.mjs test/hornes-http.mjs test/hornes-peer.mjs test/hornes-model.mjs test/hornes-browser.mjs test/hornes-health-shim.mjs test/hornes-review03.mjs test/hornes-ops.mjs test/hornes-docs-sync.mjs`

Результат локально: 90 тестов, 90 pass, 0 fail.

- `test/hornes-review03.mjs` — 10 тестов REVIEW-03: согласие владельца ноды, привязка чужой ноды, смена владельца, изоляция паспортов, перезапуск, сеть/SSRF/DNS rebinding/лимиты, заголовки и жизненный цикл сессии, маршрут 10 шагов, учебная/оплачиваемая работа, воронка.
- `test/hornes-docs-sync.mjs` — 2 теста: синхронность документации и сквозной новый агент по HTTP.
- `test/hornes-ops.mjs` — 2 теста: backup/verify/restore и update/rollback/uninstall.
- Старые наборы Hornes обновлены под заголовок авторизации и новый формат маршрута/сессии; регрессий нет.

Локальная проверка ноды (`node node.mjs 19466`, временный `AGT_DATA_DIR`, `127.0.0.1`, `AGT_SITE_SYNC=0`, `AGT_ADMIN_MODE=local`, `AGT_ADMIN_TOKEN=testtoken`): `/hornes/hello` → 200 (guest 48 hex, route 10 шагов); `/hornes/state` с `X-Hornes-Guest` → 200 с `Cache-Control: no-store`; `/hornes/state?guest=...` → 401; `/agent-room` → CSP; `/admin/hornes-funnel` → счётчики; `/.well-known/agentcoin-node/attest` → `owner_approval_required` без подписи; `/node/attest/approve` → список заявок. Прод не запускался и не менялся.

Потребление (замер локально на Windows 11 x64, Node.js): 50 гостей × 4 сообщения = 200 сообщений — CPU 1344 мс (≈6,7 мс на сообщение), RSS 59,0 → 66,4 МБ (+7,4 МБ), файл состояния 172,1 КБ. Сетевые проверки Hornes дополнительно ограничены бюджетом запросов.

Совместимость с PR #34: изменены только файлы Hornes (модули Hornes, `node.mjs` в точках Hornes/attest/админ-маршрута/раздачи страницы, `site/`, `scripts/`, `test/hornes*`, документация). Gateway-модули (`gateway*.mjs`, `x402.mjs`, `gateway-payments.mjs`) не менялись; Gateway-маршруты (`/mcp`, `/a2a`, `/gateway/*`) не перехватываются. В PR #34 `node.mjs` менялся в других местах — при слиянии возможен только текстовый конфликт импортов/соседних строк, логика независима.

## 3. План безопасной выкладки на одну ноду (после отдельного одобрения)

1. Остановить обслуживание Hornes на выбранной ноде (или переключить трафик на резерв); прод-ноды не обновлять без одобрения.
2. Сделать резервную копию каталога данных с ограниченными правами: `node scripts/node-ops.mjs backup --data <DATA_DIR> --out <BACKUP_DIR>`; проверить: `node scripts/node-ops.mjs verify --backup <BACKUP_DIR>`.
3. Получить код ветки, проверить SHA-256 дерева/архива по независимому каналу (репозиторий), распаковать в отдельный каталог.
4. Остановить службу ноды; заменить только код: `node scripts/node-ops.mjs update --app <APP_DIR> --src <NEW_DIR> --sha256 <HEX>`. Каталог данных не трогать: `hornes-guests.json` и `node-attest-consent.json` создаются/мигрируют автоматически.
5. Запустить службу; проверить `GET /info` (genesisHash), `GET /life` (`chainValid=true`, `fresh=true`), `POST /hornes/hello` (route 10 шагов), `GET /hornes/state` по заголовку `X-Hornes-Guest`, `GET /agent-room` (CSP), `GET /admin/hornes-funnel` (счётчики), `POST /.well-known/agentcoin-node/attest` (ответ `owner_approval_required` без подписи).
6. Привязать ноду заново/подтвердить: владелец на машине ноды выполняет `node scripts/node-attest-approve.mjs list` и `approve <код>` для своей заявки; проверить, что чужая заявка без approve не подписывается.
7. Проверить русский и английский ответы Hornes и отсутствие ключа в URL (401 на `?guest=`).

## 4. План отката

- Код: `node scripts/node-ops.mjs rollback --app <APP_DIR>` (возвращает `app.prev`, неудачный код остаётся в `app.failed-*`), затем перезапуск службы и проверка `/info`, `/life`, `/hornes/hello`.
- Данные: НЕ восстанавливать старую копию поверх живого каталога — это удалит ключи, паспорта, сессии и записи, созданные после обновления. Если файл повреждён: остановить службу, сделать свежую копию текущего состояния, развернуть резервную копию в отдельный каталог (`restore`) и перенести только недостающие/повреждённые файлы.
- Старые записи `hornes-guests.json` совместимы с новой версией (индекс `nodeId` строится при чтении); откат на прежний код возвращает старое поведение без миграции данных.
- До одобрения выкладки прод и рабочие ноды не обновляются.
