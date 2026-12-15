# Разбор Dependabot PR #20–#27 (15.12.2026, 12:30–13:05 UTC)

Проверка: каждая группа зависимостей ставилась в отдельный временный worktree через `npm ci`, затем запускались сборка/тесты. CI на GitHub (`node-check`) был красным на main по двум причинам, не связанным с PR: устаревший `site/release.json` (исправлен коммитом `1843f83`) и падающие тесты в `test/` (остаются). Поэтому решение принималось по локальной сборке.

| PR | Что меняет | Проверка | Решение |
| --- | --- | --- | --- |
| #24 | cross-spawn 7.0.6 → 7.1.2 (lockfile only) | `npm ci` OK, `hardhat compile` OK | **Смержен** (`5e71d25`) |
| #25 | next 15.3.4 → 15.5.29 в `/web` (+ postcss 8.5.35) | `npm ci` OK, `next build` OK (Windows) | **Смержен** (`1cee4d0`). Sharp остался 0.34.5 — не исправлен |
| #21 | hardhat 2.29.1 → 2.30.0, adm-zip 0.6.1, undici 6.29.2 | `npm ci` OK, `hardhat compile` OK, `npm run cycle` OK | **Смержен** (`d9642f2`) |
| #23 | то же, что #21 (идентичное дерево) | — | **Закрыт** как дубликат #21 |
| #27 | то же, что #25 (идентичное дерево) | — | **Закрыт** как дубликат #25 |
| #20 | hardhat 2.29.1 → 3.25.0, serialize-javascript удалён | Hardhat 3 не читает `hardhat.config.cjs` (HHE3) | **Закрыт**: major-миграция нужна отдельно |
| #22 | hardhat 3.25.0 + hardhat-ethers 4.2.3, glob удалён | `npm ci` OK, `hardhat compile` → HHE3: No Hardhat config file found | **Закрыт**: та же несовместимость с конфигом |
| #26 | next 15.3.4 → 16.5.1 + postcss 8.5.35, sharp 0.35.6 | Linux: `next build` OK; Windows: ошибка `outputFileTracingRoot` (/C:/... os error 123) | **Закрыт**: major-обновление legacy `web/`, Windows-сборка ломается |

Проверка объединённого main после слияний (`d9642f2`): `tools/wagt-cycle` — `npm ci` + `npm run cycle` OK; `web` — `npm ci` + `next build` OK.

Новые PR, созданные Dependabot после слияния:
- #28, #30 — тот же Hardhat 3.25.0 + hardhat-ethers 4.2.3; закрыты по той же причине (HHE3).
- #29 — vite 5 → 8 в `/site/agent`; оставлен открытым для отдельной проверки сборки. #31 — его дубликат, закрыт.

Итог: открытых Dependabot PR осталось 1 (#29), оповещений Dependabot с открытым статусом — 0. Ветки закрытых/влитых PR удалены.
