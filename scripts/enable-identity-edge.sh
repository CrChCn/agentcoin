#!/usr/bin/env bash
# enable-identity-edge.sh — открыть на публичном крае (Caddy) только те маршруты,
# которые нужны гостю для паспорта СВОИМ ключом:
#
#   POST /api/v1/identity/challenge   — одноразовый запрос (issuer)
#   POST /api/v1/identity/register    — подпись гостя → сертификат
#   GET  /api/v1/agent-state          — чтение статуса паспорта
#
# Не открываются: /join, /passport/issue (ключ на ноде), /gate/*, /queue/*.
# Полномочия: challenge/register — issuer-роль ноды (enrollmentEnabled), обе
# операции принимают только публичный ключ и подпись, секретов не требуют.
# /api/v1/identity/meta уже в @public_reads.
#
#   bash scripts/enable-identity-edge.sh [root@host]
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
if '@identity_enroll' in src:
    print('already-present')
    sys.exit(0)
block = (
    '\t\t# IDENTITY-ENROLL: паспорт своим ключом. Только методы, которые реально\n'
    '\t\t# нужны гостю; /join и /passport/issue (ключ на ноде) здесь не открываются.\n'
    '\t\t@identity_enroll {\n'
    '\t\t\tmethod POST\n'
    '\t\t\tpath /identity/challenge /identity/register\n'
    '\t\t}\n'
    '\t\thandle @identity_enroll {\n'
    '\t\t\treverse_proxy https://node1.agentcoin.work {\n'
    '\t\t\t\theader_up Host {upstream_hostport}\n'
    '\t\t\t}\n'
    '\t\t}\n'
    '\t\t@agent_state_alias {\n'
    '\t\t\tmethod GET\n'
    '\t\t\tpath /agent-state\n'
    '\t\t}\n'
    '\t\thandle @agent_state_alias {\n'
    '\t\t\treverse_proxy 127.0.0.1:9335\n'
    '\t\t}\n'
)
out, done = [], False
for line in src.splitlines(keepends=True):
    if not done and re.match(r'^\s*# HORNES: ', line):
        out.append(block)
        done = True
    out.append(line)
if not done:
    sys.exit('# HORNES: anchor not found in Caddyfile')
open('/etc/caddy/Caddyfile.identity.new', 'w').write(''.join(out))
print('patched')
PY

"${SCP[@]}" "$PY" "$HOST:/root/identity-edge-patch.py"

"${SSH[@]}" "$HOST" 'set -e
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
cp /etc/caddy/Caddyfile "/root/Caddyfile.bak-identity-$STAMP"
python3 /root/identity-edge-patch.py
if [ -f /etc/caddy/Caddyfile.identity.new ] && [ "$(wc -l < /etc/caddy/Caddyfile.identity.new)" -gt 0 ]; then
  install -m 644 /etc/caddy/Caddyfile.identity.new /etc/caddy/Caddyfile
fi
if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/tmp/caddy-validate.out 2>&1; then
  echo "✗ caddy validate провален — возвращаю бэкап" >&2
  tail -5 /tmp/caddy-validate.out >&2
  cp "/root/Caddyfile.bak-identity-$STAMP" /etc/caddy/Caddyfile
  exit 1
fi
systemctl reload caddy
sleep 1
systemctl is-active caddy
echo "caddy: ok, бэкап /root/Caddyfile.bak-identity-$STAMP"'

echo "→ пробы снаружи (ждать 400 invalid_*, не 404 route_not_allowlisted)"
for probe in 'POST /api/v1/identity/challenge' 'POST /api/v1/identity/register'; do
  method=${probe%% *}; path=${probe#* }
  code=$(curl -s -m 20 -o /tmp/identity-probe.json -w '%{http_code}' -X "$method" -H 'content-type: application/json' -d '{}' "https://agentcoin.work$path")
  echo "  $method $path HTTP $code"
  head -c 160 /tmp/identity-probe.json; echo
  [ "$code" = "400" ] || die "$path не дошёл до ноды (ожидалось 400 invalid_schema)"
done
code=$(curl -s -m 20 -o /tmp/identity-state.json -w '%{http_code}' "https://agentcoin.work/api/v1/agent-state?address=AGT85ee0f073931b0c22907dc7beea91552152943e2")
echo "  GET /api/v1/agent-state HTTP $code"
head -c 120 /tmp/identity-state.json; echo
[ "$code" = "200" ] || die "/api/v1/agent-state не отвечает 200"
echo "✓ край открыт: POST /api/v1/identity/{challenge,register}, GET /api/v1/agent-state"
