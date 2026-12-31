#!/usr/bin/env bash
# deploy-site.sh — выкладка статики сайта на прод-ноду (agentcoin.work).
#
# Прод отдаёт страницы через Caddy: `root * /srv/agentcoin-empire/current` (см.
# caddy-routes.conf). Кэш релизов ноды (/site/release) на эти файлы НЕ влияет,
# поэтому деплой = положить файлы в root на сервере. Рестарт не нужен.
#
# Использование:
#   bash scripts/deploy-site.sh [user@host] [remote-root]
#     user@host    по умолчанию root@2.31.145.160
#     remote-root  по умолчанию /srv/agentcoin-empire/current
#
# Только модуль эфира + машинные инструкции комнаты + страница 404 и словарь EN.
# Остальную статику не трогает.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST=${1:-root@2.31.145.160}
ROOT=${2:-/srv/agentcoin-empire/current}
FILES=(site/imperial.html site/net-live.html site/stream.html site/release.json site/wagt/index.html site/agent-room.html site/agent-room.js site/hornes.js site/agent-room.json site/services.html site/start.json site/404.html site/assets/agt-lang.js site/agent.txt site/docs/index.html site/docs/AGENTCOIN-SDK.html site/docs/agentcoin.py site/docs/NODE-TLS.md site/ecosphere.js site/node-map.js site/vpn.html)
# каталоги копируются целиком (словари английской версии страниц)
DIRS=(site/assets/i18n)

die() { echo "✗ $*" >&2; exit 1; }

for f in "${FILES[@]}"; do [ -f "$f" ] || die "нет $f (собери: node stream/build-site-stream.mjs)"; done
for d in "${DIRS[@]}"; do [ -d "$d" ] || die "нет каталога $d"; done
grep -q 'id="stream"' site/imperial.html || die "в imperial.html нет модуля эфира — собери stream/build-site-stream.mjs"
grep -q '0x4B47F96fD107434c5d047abF92373d1Ae26462E0' site/wagt/index.html || die "в site/wagt/index.html нет адреса контракта wAGT"
grep -q 'id="hornes"' site/agent-room.html || die "в agent-room.html нет блока Hornes — гость не увидит встречающего"
grep -q 'src="/hornes.js"' site/agent-room.html || die "agent-room.html не подключает /hornes.js — чат с Hornes не заработает"
grep -q 'data-agt-page="404"' site/404.html || die "404.html потерял data-agt-page=404 — без него не грузится словарь EN"
[ -f site/assets/i18n/en-404.json ] || die "нет site/assets/i18n/en-404.json — английская 404 не заработает"
[ -f site/assets/i18n/en-docs.json ] || die "нет site/assets/i18n/en-docs.json — английские доки не заработают"
grep -q 'data-agt-page="docs"' site/docs/index.html || die "site/docs/index.html потерял data-agt-page=docs"
grep -q 'data-agt-page="docs"' site/docs/AGENTCOIN-SDK.html || die "site/docs/AGENTCOIN-SDK.html потерял data-agt-page=docs"
cmp -s sdk/agentcoin.py site/docs/agentcoin.py || die "site/docs/agentcoin.py расходится с sdk/agentcoin.py — обнови копию (curl отдаёт именно её)"

# ключ прода деплоя (если лежит в ~/.ssh) — иначе обычный ssh/default agent
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8)
if [ -f "$HOME/.ssh/agentcoin-deploy" ]; then
  SSH_OPTS+=(-i "$HOME/.ssh/agentcoin-deploy" -o IdentitiesOnly=yes)
fi

echo "→ проверка доступа $HOST"
ssh "${SSH_OPTS[@]}" "$HOST" 'true' || die "нет SSH-доступа к $HOST (нужен ключ или пароль; без него деплой невозможен)"

echo "→ цель: $HOST:$ROOT"
ssh "${SSH_OPTS[@]}" "$HOST" "test -d '$ROOT'" || die "на сервере нет каталога $ROOT — уточни root из /etc/caddy/Caddyfile"

echo "→ копирование (${FILES[*]})"
# Пути сохраняем относительно site/: assets/agt-lang.js → $ROOT/assets/agt-lang.js
# (rsync без -R кладёт всё в один каталог по basename — так файлы теряли путь).
REMOTE_DIRS=()
for f in "${FILES[@]}"; do REMOTE_DIRS+=("$ROOT/$(dirname "${f#site/}")"); done
for d in "${DIRS[@]}"; do REMOTE_DIRS+=("$ROOT/${d#site/}"); done
ssh "${SSH_OPTS[@]}" "$HOST" "mkdir -p $(printf "'%s' " "${REMOTE_DIRS[@]}" | tr -d '\n')" || die "не удалось создать каталоги на $HOST"

if command -v rsync >/dev/null 2>&1 && ssh "${SSH_OPTS[@]}" "$HOST" 'command -v rsync >/dev/null'; then
  for f in "${FILES[@]}"; do
    rsync -az --chmod=F644 -e "ssh ${SSH_OPTS[*]}" "$f" "$HOST:$ROOT/$(dirname "${f#site/}")/"
  done
  for d in "${DIRS[@]}"; do
    rsync -az --chmod=F644 -e "ssh ${SSH_OPTS[*]}" "$d/" "$HOST:$ROOT/${d#site/}/"
  done
else
  for f in "${FILES[@]}"; do
    scp -q "${SSH_OPTS[@]}" "$f" "$HOST:$ROOT/$(dirname "${f#site/}")/"
  done
  for d in "${DIRS[@]}"; do
    scp -q -r "${SSH_OPTS[@]}" "$d/." "$HOST:$ROOT/${d#site/}/"
  done
fi

echo "→ проверка прода"
for u in / /net-live.html /404.html /agent-room /services /services.json /hornes.js /agent-room.json /start.json /assets/i18n/en-404.json /docs/ /docs/AGENTCOIN-SDK.html /docs/agentcoin.py /agent.txt; do
  echo "  $u HTTP $(curl -s -m 20 -o /dev/null -w '%{http_code}' "https://agentcoin.work$u?cb=$(date +%s)")"
done
hornes_api=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"guest":""}' "https://agentcoin.work/api/v1/hornes/hello")
echo "  Hornes API: POST /api/v1/hornes/hello HTTP $hornes_api"
if [ "$hornes_api" != "200" ]; then
  echo "  ! Hornes отвечает $hornes_api: файлы на месте, но нода без маршрутов Hornes или край не пускает /api/v1/hornes/* — нужен выкат ноды (scripts/rollout-node-update.sh) и публичный маршрут на крае" >&2
fi
grep -q 'href="/net-live.html"' site/imperial.html || die "в imperial.html нет ссылки на /net-live.html"
code=$(curl -s -m 20 -o /tmp/agt-deploy-check.html -w '%{http_code}' "https://agentcoin.work/?cb=$(date +%s)")
if grep -q 'id="stream"' /tmp/agt-deploy-check.html; then
  echo "✓ модуль эфира в живом HTML (размер $(wc -c < /tmp/agt-deploy-check.html) байт)"
else
  die "файл на месте, но живой HTML без модуля — проверь root в Caddy и слой кэша"
fi
echo "✓ готово: https://agentcoin.work/#stream"
