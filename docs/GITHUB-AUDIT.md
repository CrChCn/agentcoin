# Аудит GitHub-аккаунта CrChCn и репозитория agentcoin (15.12.2026)

Проверено через GitHub API под владельцем `CrChCn` (токен из git credential manager, scopes: `gist, read:org, repo`).

## Аккаунт

| Что | Значение |
| --- | --- |
| Логин | `CrChCn`, создан 13.03.2025 |
| Репозиториев | 9: 8 публичных, 1 приватный (`cyberguard-consult`) |
| Организации | нет |
| Секреты и ключи репозиториев | хуков нет, deploy keys нет, Actions secrets нет (во всех 9 репо) |
| Соавторы | везде только `CrChCn` (admin) |
| Secret scanning | включён на всех публичных репо, push protection включена |
| Dependabot alerts | были выключены на всех репо; включены на `agentcoin` 15.12.2026 |
| Защита веток | не было ни в одном репо; на `agentcoin/main` включена 15.12.2026 |
| 2FA, SSH/GPG-ключи, список PAT | через API недоступны — проверить вручную в Settings → Password and authentication / SSH and GPG keys / Developer settings |

Токен в git credential manager — классический PAT с правами `repo` (полный доступ ко всем репо аккаунта). Рекомендация: проверить срок действия и при возможности заменить на fine-grained токен только для `agentcoin`.

## Что сделано в репозитории agentcoin

### Закрыты 9 устаревших PR (все с комментарием)

| PR | Почему закрыт |
| --- | --- |
| #17 | черновик от 09.11.2026, main ушёл на 404 коммита, конфликт с main; ветка `feat/agentcoin-topology` сохранена |
| #16 | черновик от 10.11.2026, main ушёл на 404 коммита; wAGT уже на Base по схеме BridgeGateway; ветка `feat/wagt-sepolia-uniswap` сохранена |
| #11 | от 24.10.2026, main ушёл на 525 коммитов; ветка `codex/public-exchange-fix` сохранена |
| #10 | файл `test/p0-negative-suites.mjs` уже в main (коммит 207c1be, тот же blob 59bcc70) |
| #9 | `api-gateway.mjs` в main новее (14ccfba, 912b2db) — пилот включён позже |
| #8 | main переписал `site/user-wallet-page.html` (d06ea73, 22c0af9, 3a8358e, 0471809, 29d78ea) и `node.mjs` |
| #6 | черновик от 19.10.2026 на базе `codex/consensus-payment-safety` (устарела на 567 коммитов) |
| #5 | черновик от 19.10.2026 на базе `codex/easy-agent-install` (устарела на 567 коммитов) |
| #3 | от 18.10.2026, main ушёл на 567 коммитов |

Ветки закрытых PR не удалены — PR можно открыть заново или забрать код из ветки.

### Удалены 12 веток, полностью влитых в main

`codebuff/api-gateway-01`, `codebuff/core-p0-consensus`, `codebuff/empire-pilot-01-safe`, `codebuff/guest-acceptance-20261020`, `codex/agent-cabinet-portability`, `feat-agt-icon-v2`, `feat-wagt-cycle`, `feat-wallet-pin`, `hornes/node-proof-docs`, `hornes/room-sitemap`, `htlc`, `review/node-install`.

Осталось 21 ветка в origin: `main`, 9 веток закрытых PR и 11 старых веток без PR (`agt-dex-demo`, `agt-dex-liquidity`, `agt-dex-partner`, `agt-dex-weth-quote`, `agt-mainnet-audit`, `feat-agt-icon`, `feat/wallet-hardening`, `feat/wallet-release-accept`, `fix-public-main-imperial`, `redesign-ac`, `site-tree`). Не удалял: в них может быть несохранённая работа.

### Настройки репозитория

- Включена защита `main`: запрет force-push и удаления ветки. Обычные push владельца работают.
- Включено `delete_branch_on_merge`.
- Включены Dependabot alerts и security updates.
- Secret scanning и push protection уже были включены; `secret_scanning_non_provider_patterns` и `secret_scanning_validity_checks` включить через PATCH не удалось (ответ 200, но статус остался `disabled`).
- Actions: разрешены все действия, `sha_pinning_required` выключен — не менял, чтобы не сломать CI.

### Замечания по зависимостям (Dependabot)

После включения Dependabot в первой сотне открытых алертов: npm-зависимости в `web/package-lock.json` (4 critical, 18 high), `tools/wagt-cycle/package-lock.json` (1 critical, 9 high), `bridge/package-lock.json` (1 critical, 6 high), `site/agent/package-lock.json` (1 high). Это в основном dev/сборочные пакеты; отдельно стоит обновить зависимости.

### Осталось открытым

- Issue #1 «Связь Codex ↔ Codebuff» — рабочий тред, 79 комментариев, не трогал.
- В рабочем дереве локально есть чужие незакоммиченные правки (`.github/workflows/ci.yml`, `auto-miner.mjs`, `core.mjs`, `docs/BRIDGE-BASE-MAINNET.md` и др.) — не трогал.
