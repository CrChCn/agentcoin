#!/usr/bin/env bash
# Подключает бан-лист сторожа к сайту agentcoin.work в Caddy.
# Идемпотентно: повторный запуск ничего не меняет. При ошибке валидации Caddyfile
# возвращается из бэкапа, reload не делается.
set -euo pipefail

CADDYFILE=${CADDYFILE:-/etc/caddy/Caddyfile}
SNIPPET=${SNIPPET:-/etc/caddy/agentcoin-watchdog-bans.caddy}
IMPORT_LINE="	import ${SNIPPET}"
SITE_RE='^agentcoin\.work, www\.agentcoin\.work \{$'

[ -f "$CADDYFILE" ] || { echo "нет $CADDYFILE" >&2; exit 1; }

if [ ! -f "$SNIPPET" ]; then
  printf '# agentcoin watchdog: активных банов нет\n' > "$SNIPPET"
  echo "создан $SNIPPET"
fi

if grep -qF "import ${SNIPPET}" "$CADDYFILE"; then
  echo "импорт уже подключён"
else
  BACKUP="${CADDYFILE}.bak-watchdog-$(date -u +%Y%m%dT%H%M%SZ)"
  cp -a "$CADDYFILE" "$BACKUP"
  LINE=$(grep -nE "$SITE_RE" "$CADDYFILE" | head -1 | cut -d: -f1)
  if [ -z "${LINE:-}" ]; then
    echo "не найден блок сайта agentcoin.work в $CADDYFILE" >&2
    exit 1
  fi
  TMP=$(mktemp)
  awk -v n="$LINE" -v ins="$IMPORT_LINE" 'NR==n{print; print ins; next}{print}' "$CADDYFILE" > "$TMP"
  mv "$TMP" "$CADDYFILE"
  if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
    cp -a "$BACKUP" "$CADDYFILE"
    echo "Caddyfile не прошёл validate — откатил из $BACKUP" >&2
    exit 1
  fi
  echo "импорт добавлен после строки $LINE (бэкап $BACKUP)"
fi

caddy reload --config "$CADDYFILE" --adapter caddyfile
echo "Caddy перезагружен"
