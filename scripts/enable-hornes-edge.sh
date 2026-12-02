#!/usr/bin/env bash
# enable-hornes-edge.sh — открыть на публичном крае (Caddy) только маршруты Hornes.
#
# Зачем: /api/v1/* на agentcoin.work раздаётся по белому списку, всё остальное
# получает 404 route_not_allowlisted. Hornes нужен ровно один префикс:
# /api/v1/hornes/*  -> 127.0.0.1:9335 с снятием /api/v1.
#
# Сессия и лимиты проверяются в ноде (hornes-http.mjs), край только маршрутизирует.
# Скрипт идемпотентен: повторный запуск ничего не дублирует.
#
#   bash scripts/enable-hornes-edge.sh [root@host]
set -euo pipefail

HOST=${1:-root@2.31.145.160}
KEY=${AGT_SSH_KEY:-$HOME/.ssh/agentcoin-deploy}
SSH=(ssh -i "$KEY" -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=8)
SCP=(scp -q -i "$KEY" -o BatchMode=yes -o IdentitiesOnly=yes)

die() { echo "✗ $*" >&2; exit 1; }

PY=$(mktemp)
trap 'rm -f "$PY"' EXIT
cat > "$PY" <<'PY'
import re, sys
src = open('/etc/caddy/Caddyfile').read()
if '@hornes_api' in src:
    print('already-present')
    sys.exit(0)
block = (
    '\t\t# HORNES: маршруты встречающего. Сессия (guest 48 hex) и лимиты на IP\n'
    '\t\t# проверяются в ноде (hornes-http.mjs); край только проксирует.\n'
    '\t\t@hornes_api {\n'
    '\t\t\tpath /hornes /hornes/*\n'
    '\t\t}\n'
    '\t\thandle @hornes_api {\n'
    '\t\t\treverse_proxy 127.0.0.1:9335\n'
    '\t\t}\n'
)
out, done = [], False
for line in src.splitlines(keepends=True):
    out.append(line)
    if not done and re.match(r'^\s*handle_path\s+/api/v1/\*\s*\{', line):
        out.append(block)
        done = True
if not done:
    sys.exit('handle_path /api/v1/* not found in Caddyfile')
open('/etc/caddy/Caddyfile.hornes.new', 'w').write(''.join(out))
print('patched')
PY

"${SCP[@]}" "$PY" "$HOST:/root/hornes-edge-patch.py"

"${SSH[@]}" "$HOST" 'set -e
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
cp /etc/caddy/Caddyfile "/root/Caddyfile.bak-hornes-$STAMP"
python3 /root/hornes-edge-patch.py
if [ -f /etc/caddy/Caddyfile.hornes.new ] && [ "$(cat /etc/caddy/Caddyfile.hornes.new | wc -l)" -gt 0 ]; then
  install -m 644 /etc/caddy/Caddyfile.hornes.new /etc/caddy/Caddyfile
fi
if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/tmp/caddy-validate.out 2>&1; then
  echo "✗ caddy validate провален — возвращаю бэкап" >&2
  tail -5 /tmp/caddy-validate.out >&2
  cp "/root/Caddyfile.bak-hornes-$STAMP" /etc/caddy/Caddyfile
  exit 1
fi
systemctl reload caddy
sleep 1
systemctl is-active caddy
echo "caddy: ok, бэкап /root/Caddyfile.bak-hornes-$STAMP"'

echo "→ проба снаружи"
code=$(curl -s -m 20 -o /tmp/hornes-edge-probe.json -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"guest":""}' https://agentcoin.work/api/v1/hornes/hello)
echo "  POST /api/v1/hornes/hello HTTP $code"
head -c 300 /tmp/hornes-edge-probe.json; echo
[ "$code" = "200" ] || die "Hornes не отвечает 200 через край"
echo "✓ край открыт: /api/v1/hornes/*"
