#!/usr/bin/env bash
# Добавляет в блок agentcoin.work заголовки безопасности:
#   Content-Security-Policy-Report-Only — ничего не ломает, но показывает в
#   браузере, что именно нарушит строгая политика (включать блокирующую пока рано:
#   на страницах империи много inline-скриптов);
#   X-Permitted-Cross-Domain-Policies none.
# Идемпотентно; при провале validate — откат из бэкапа, без reload.
set -euo pipefail

CADDYFILE=${CADDYFILE:-/etc/caddy/Caddyfile}
SITE_RE='^agentcoin\.work, www\.agentcoin\.work \{$'
MARK='Content-Security-Policy-Report-Only'

[ -f "$CADDYFILE" ] || { echo "нет $CADDYFILE" >&2; exit 1; }
if grep -q "$MARK" "$CADDYFILE"; then
  echo "заголовки уже стоят"
  exit 0
fi

SITE_LINE=$(grep -nE "$SITE_RE" "$CADDYFILE" | head -1 | cut -d: -f1)
[ -n "${SITE_LINE:-}" ] || { echo "не найден блок agentcoin.work" >&2; exit 1; }
ANCHOR=$(awk -v s="$SITE_LINE" 'NR>s && /X-Frame-Options "SAMEORIGIN"/ {print NR; exit}' "$CADDYFILE")
[ -n "${ANCHOR:-}" ] || { echo "не найден X-Frame-Options в блоке сайта" >&2; exit 1; }

BACKUP="${CADDYFILE}.bak-secheaders-$(date -u +%Y%m%dT%H%M%SZ)"
cp -a "$CADDYFILE" "$BACKUP"

CSP=">Content-Security-Policy-Report-Only \"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; object-src 'none'\""
PERM=">X-Permitted-Cross-Domain-Policies \"none\""

TMP=$(mktemp)
awk -v n="$ANCHOR" -v a="$CSP" -v b="$PERM" 'NR==n{print; print "\t\t" a; print "\t\t" b; next}{print}' "$CADDYFILE" > "$TMP"
mv "$TMP" "$CADDYFILE"

if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
  cp -a "$BACKUP" "$CADDYFILE"
  echo "validate не прошёл — откатил из $BACKUP" >&2
  exit 1
fi
caddy reload --config "$CADDYFILE" --adapter caddyfile
echo "заголовки добавлены после строки $ANCHOR (бэкап $BACKUP)"
