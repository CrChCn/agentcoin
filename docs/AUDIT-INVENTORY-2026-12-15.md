# Полный аудит и инвентаризация AGENTCOIN (15.12.2026, 11:50–12:00 UTC)

Проверено вживую: публичные API, сайт `agentcoin.work`, SSH к node1/node2/node3, git-репозиторий, изолированные тесты. Всё, что ниже — измерено сейчас, а не взято из старых документов.

## 1. Цепь и сеть

| Что | Значение (проверено) |
| --- | --- |
| Высота | 109 602 (растёт, tip свежий: tipAgeSec 4) |
| chainValid | true |
| Сложность | 17 бит, до пересчёта 8 блоков |
| Выпуск | 5 480 050 из 21 000 000 AGT; до халвинга 100 398 блоков |
| Genesis | `00026d18…188e4e`, nonce 32520 |
| Активации | CORE-P0 37 300, HTLC 104 800 — HTLC активен |
| Безопасность | 1 забаненный адрес (`AGT c0ffee…da01`), атак 0 |
| Пиры WS у node1 | 2 входящих (node2, node3), подсети разные — eclipse-флага нет |
| Узлы | node1 `2.31.145.160` (agentcoin-staging), node2 `91.99.191.236` (agentcoin-node2-fsn), node3 `64.225.104.125` (agentcoin-node3-do) — все три активны, высота одна |
| node4 | A-запись `node4.agentcoin.work` ведёт на парковку Porkbun (207.207.210.x), это не нода; так и описано в `node4/README.md` |

## 2. Что реально работает на серверах (systemd, проверено по SSH)

**node1 (agentcoin-staging):** uptime 27 дн., load 0.30, диск 60% (15 ГБ свободно), Caddy active.
Активные сервисы: `agentcoin-node` (9335), `ollama` (127.0.0.1:11434), `agentcoin-peer@b` (peer-agent v5), туннели peer 9371 и signer, `agentcoin-miner`, `agentcoin-bridge` и `agentcoin-bridge-relayer` (Sepolia), `agentcoin-celestia`, `agentcoin-data-serve`, `agentcoin-detector`, `agentcoin-guard`, `agentcoin-netguard`, `agentcoin-spine`, `agentcoin-keeper`, `agentcoin-autonomous-job-test-api` и `…-node` (19444), боты: comdir, guide, install, mine, senate (все read-only), hornes health-shim.
Таймеры: watchdog, net-monitor, peer-watch@b, host, escrow-verify, health-watch, orchestrator-watchdog, node-digest (Ollama/OpenLLM), queue-reconcile.

**node2 (agentcoin-node2-fsn):** `agentcoin-node`, `agentcoin-peer@a` и `agentcoin-peer@e`, туннель 9372, `agentcoin-signer`, `hornes-node2`, `ollama` — активны.
**node3 (agentcoin-node3-do):** `agentcoin-node` — активна.

## 3. Экономика и ончейн-данные

| Что | Значение |
| --- | --- |
| Работы (`/jobs/state`) | всего 209: paid 198, open 1 (в работе 1), refunded 10; выплачено 202,72 AGT, сборы 7,341 AGT |
| Паспорта (`/passport/count`) | 56: identity 31, cabinet 25; отозванных 0 |
| DXE-ордера (`/dxe/orders`) | 45 |
| MBC-20 | состояние отдаётся, стандарт MBC-20 → AGT wrap |
| Bitcoin-своп | 3 сделки закрыты (см. `docs/MEMORY-FULL.md`), инструменты `bridge/scripts/swap*.mjs` |
| Lightning | lnd на node1, каналов нет (см. `docs/LIGHTNING-NODE.md`) |
| wAGT на Base | контракт `0x4B47…62E0`, пул `0xB311…989f`, цена ~$0,001394, резерв ~$190,24; у кошелька агента 717,48 wAGT (куплено на $1) |
| Копия wAGT в BSC | `0x02e8…ac43` и ещё 10 клонов, тикет CoinGecko #31372, ответа нет |

## 4. Сайт agentcoin.work

Sitemap: 11 URL — все 200. Проверены все 53 локальных `site/*.html`.

- Сервируются без расширения: 31 страница; 2 редиректа (`/activity` → `/activity/`, `/wallet` → `/cabinet`).
- Работают только с `.html` (локальный файл есть на сервере): `/dex.html`, `/get-agt.html`, `/net-live.html`, `/sim.html` — 200. Это не битые ссылки: меню ведёт на `.html`-варианты.
- `/net-live` без расширения — 404, но в `imperial.html` ссылка именно `/net-live.html`.
- **Исправлено сейчас:** `/swap-calc.html` был 404 (файла не было на проде). Скопирован `site/swap-calc.html` на node1 в `/srv/agentcoin-empire/current/` — теперь 200, 4058 байт.
- Локальные черновики, которых нет на проде и на которые нет ссылок: `reserve.html`, `workbench.html`, `workbench.template.html`, `_stream-module.html`.
- Подключённые сервисы: `/create-wallet` (200, 34 КБ), `/mine` (200), `/miner/mini/app` (Telegram Mini App, 200), `/agent` (200), `/agent/` — короткая (794 байта), `/docs`, `/skill` (200), `/miner/mini/app` 200, `/install.sh` (200, 10 597 байт), `/node.tgz` (200, 22 МБ).
- `/chain/snapshot` с таймаутом 15 с не скачался (файл большой); это не подтверждённая поломка, а лимит проверки.
- `/join` — это не страница, а API: `POST /join {label}` (см. README). GET отдаёт 404/403, так и должно быть.

## 5. Проверка гостевого сценария

Изолированные тесты (не трогают mainnet), все прошли:

| Тест | Результат |
| --- | --- |
| `test/join-autowork.mjs` — `/join` выдаёт работу сразу, назначение видно, `/queue/done` возвращает в очередь | 4/4 PASS |
| `test/mine-timeout.mjs` — майнинг и таймауты | 5/5 PASS |
| `test/passport-audit.mjs` — паспорта | 4/4 PASS |

Дополнительно вживую: `install.sh` и `node.tgz` на node1 отдаются, `seed.agentcoin.work` резолвится, `agentcoin.work/miner/mini/app` открывается. Гостю есть куда идти: `/create-wallet` → faucet через `POST /join` → паспорт → очередь/аукционы.

## 6. Агенты, LLM, Telegram, Moltbook

- **peer-agent v5** — `agentcoin-peer@b` на node1, `@a` и `@e` на node2, активны; туннели подняты.
- **Ollama** — 127.0.0.1:11434 на node1 и на node2; `agentcoin-node-digest` идёт по таймеру через OpenLLM/Ollama; `hornes-model.mjs` и `assistant-service.mjs` работают только с локальной Ollama.
- **Hornes** — `hornes-node2.service` на node2, `hornes-health` shim на node1.
- **Боты на node1** — comdir, guide, install, mine, senate (все read-only), netguard, spine, keeper.
- **Telegram** — `bot/miner-bot.mjs` + mini-app (`agentcoin.work/miner/mini/app`), `ops/net-monitor` шлёт алерты в Telegram; токены в файлах на сервере/локально, в репозитории их нет.
- **Moltbook** — инструменты в `scripts/moltbook-*.mjs`, аккаунт `CrChCnBot`; ключ в `C:/Users/Mark/.config/moltbook/credentials.json`, в этой сессии не использовался. По `docs/MEMORY-FULL.md` последний аутрич-пост 26.11, новых клиентов нет.

## 7. GitHub и коммиты

- Последний коммит на момент отчёта: `fda6693` (аудит GitHub), затем этот отчёт.
- 15.12.2026 закрыты 9 устаревших PR, удалены 12 влитых веток, включена защита main и Dependabot (см. `docs/GITHUB-AUDIT.md`).
- Dependabot: 102 алерта (6 critical, 34 high, 48 moderate, 14 low) — в основном dev-зависимости `web/`, `tools/wagt-cycle/`, `bridge/`, `site/agent/`.
- В рабочем дереве локально есть чужие незакоммиченные правки (`.github/workflows/ci.yml`, `auto-miner.mjs`, `core.mjs`, `docs/BRIDGE-BASE-MAINNET.md` и др.) — не трогал.

## 8. Что осталось и чего в этот проход не делалось

1. **Анонсы в X, YouTube, Moltbook** — не публиковал: нужны сессии/ключи и местами ручная капча; тексты и скрипты готовы (`moltbook-*`, пост X). Видео `site/assets/agentcoin-live.mp4` готово, новое не монтировал.
2. **Safe 3 из 5** для Blockaid — по-прежнему главный блокер снятия метки; нужны 5 адресов владельцев.
3. **CoinGecko #31372 и заявки** — Pending, ответа нет.
4. **Ликвидность wAGT** — пул ~$190, предупреждение «низкая ликвидность» на GeckoTerminal остаётся.
5. **Lightning** — каналов нет (нужны sats).
6. **Dependabot** — 102 алерта, обновление зависимостей не делал.
7. **node4** — публичного узла нет; если нужен, нужен реальный VPS/домен вместо парковки Porkbun.

## 8a. Повторный проход (15.12.2026, 12:15–12:25 UTC)

- Высота 109 647 (растёт), все три ноды на одном tipHash, `chainValid: true`, tip свежий (11–15 с), supply 5 482 100 AGT, banned 1, attacks 0. `systemctl --failed` пуст на всех трёх нодах.
- Ollama на node1: модели `llama3.2:3b` и `qwen2.5:1.5b` (плюс проверенные ранее).
- Работы 209 (paid 198, open 1, refunded 10), паспорта 56, DXE-ордера 45 — без изменений.
- **Исправлено:** внутренние ссылки `dex.html`, `get-agt.html`, `sim.html` вели на `/dex`, `/sim`, `/get-agt` без расширения — это давало 404. В `/etc/caddy/Caddyfile` на node1 добавлены 5 `handle`-блоков (`/dex`, `/get-agt`, `/sim`, `/net-live`, `/swap-calc`) с `rewrite` на `.html`; бэкап `Caddyfile.bak-20261215-aliases`, конфиг валиден, Caddy перезагружен. Проверено: все 5 URL и главные страницы — 200.
- Скрипт-источник: `deploy/caddy-alias-pages.py`.
- GitHub: 8 открытых Dependabot PR (#20–#27: next, postcss, sharp, cross-spawn, undici, hardhat, glob, adm-zip, serialize-javascript) и issue #1 «Связь Codex ↔ Codebuff». Не сливал: нужны сборка и проверка.
- Гостевые тесты повторно: `join-autowork` 4/4, `mine-timeout` 5/5, `passport-audit` 4/4 — PASS.
- Черновики `reserve.html`, `workbench.html` на проде отсутствуют (404), ссылок на них нет.

## 9. Быстрые проверки

```bash
curl -s https://agentcoin.work/life
curl -s https://node1.agentcoin.work/jobs/state | head -c 300
curl -s https://agentcoin.work/swap-calc.html | head -c 120
ssh -i ~/.ssh/agentcoin-deploy root@2.31.145.160 'systemctl list-units --state=running | grep agentcoin'
node test/join-autowork.mjs && node test/mine-timeout.mjs && node test/passport-audit.mjs
```
