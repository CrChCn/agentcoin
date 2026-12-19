#!/usr/bin/env bash
# deploy.sh — повторяемая установка VPN на VPS: WireGuard + NAT, UFW, Caddy и systemd.
# Запускать от root из репозитория (Ubuntu/Debian, установлены Node.js 18+ и Caddyfile):
#   sudo VPN_PAY_TO=AGT... bash vpn/deploy.sh
# Повторный запуск безопасен: существующие ключи WireGuard, VPN_ADMIN_TOKEN, VPN_STATE_KEY,
# state.json и маршрут Caddy сохраняются. Без аргументов берёт значения из
# /etc/agentcoin-vpn.env, поэтому после первой установки достаточно `sudo bash vpn/deploy.sh`.
#
# Переменные (все необязательные, кроме VPN_PAY_TO на первой установке):
#   VPN_PAY_TO=AGT...                 адрес получения оплаты VPN
#   VPN_ENDPOINT=IP:51820             публичный адрес WireGuard (по умолчанию IP из маршрута)
#   VPN_NODE_URL=http://127.0.0.1:9335
#   VPN_NODE_BIN=/usr/local/bin/node  бинарник Node.js для systemd
#   VPN_WG_INTERFACE=wg0              имя WireGuard-интерфейса (до 15 символов)
#   VPN_WG_PORT=51820                 UDP-порт WireGuard
#   VPN_SUBNET=10.66.0                первые три октета подсети VPN
#   VPN_ALLOWED_IPS=0.0.0.0/0         AllowedIPs в клиентских конфигах
#   VPN_CADDYFILE=/etc/caddy/Caddyfile
#   VPN_CADDY_SITE='agentcoin.work, www.agentcoin.work'
#   VPN_SKIP_CADDY=1                  не трогать Caddy (не рекомендуется)
#   VPN_WAN_IF=eth0                   внешний интерфейс для UFW route allow
#   VPN_DATA_DIR=/var/lib/agentcoin-vpn
#   VPN_PORT=9562  VPN_BIND=127.0.0.1
#
# Секреты не печатаются. Код берётся из этого репозитория (vpn/*.mjs), unit-файлы —
# из vpn/systemd/. Перед изменением Caddyfile делается резервная копия; при ошибке
# валидации файл восстанавливается.
set -euo pipefail
umask 077

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR=/opt/agentcoin
CODE_DIR="$APP_DIR/vpn"
ENV_FILE=/etc/agentcoin-vpn.env
WG_DIR=/etc/wireguard
SYSCTL_FILE=/etc/sysctl.d/99-agentcoin-vpn.conf
CADDYFILE="${VPN_CADDYFILE:-/etc/caddy/Caddyfile}"
CADDY_SITE="${VPN_CADDY_SITE:-agentcoin.work, www.agentcoin.work}"
SKIP_CADDY="${VPN_SKIP_CADDY:-0}"

log() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ $# -gt 0 ]; then
  die "неизвестный аргумент: $1 (используйте --help)"
fi

[ "$(uname -s)" = Linux ] || die "нужен Linux (Ubuntu/Debian)"
[ "$(id -u)" = 0 ] || die "нужен root: запустите через sudo"

# --- 1. Node.js и входные данные ------------------------------------------------------
NODE_BIN="${VPN_NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  for candidate in /usr/local/bin/node /usr/bin/node; do
    if [ -x "$candidate" ]; then NODE_BIN="$candidate"; break; fi
  done
  if [ -z "$NODE_BIN" ] && command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  fi
fi
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "не найден Node.js (задайте VPN_NODE_BIN=/путь/к/node)"
"$NODE_BIN" --check "$REPO_ROOT/vpn/routes.mjs" 2>/dev/null || die "не найден или повреждён код VPN в $REPO_ROOT/vpn"
[ -f "$REPO_ROOT/vpn/systemd/agentcoin-vpn.service" ] || die "не найден vpn/systemd/agentcoin-vpn.service"
[ -f "$REPO_ROOT/vpn/systemd/wg-quick@wg0.service.d/10-agentcoin-vpn.conf" ] || die "не найден drop-in wg-quick"

declare -A ENV_MAP=()
declare -A ENV_RAW=()
ENV_ORDER=()
if [ -f "$ENV_FILE" ]; then
  while IFS= read -r raw || [ -n "$raw" ]; do
    raw="${raw%$'\r'}"
    case "$raw" in ''|'#'*) continue ;; esac
    case "$raw" in *=*) ;; *) continue ;; esac
    key="${raw%%=*}"
    val="${raw#*=}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if { [[ "$val" == \"*\" && "$val" == *\" ]] || [[ "$val" == \'*\' && "$val" == *\' ]]; } && [ ${#val} -ge 2 ]; then
      val="${val:1:${#val}-2}"
    fi
    if [ -z "${ENV_MAP[$key]+x}" ]; then ENV_ORDER+=("$key"); fi
    ENV_MAP["$key"]="$val"
    ENV_RAW["$key"]="$raw"
  done < "$ENV_FILE"
fi

PAY_TO="${VPN_PAY_TO:-${ENV_MAP[VPN_PAY_TO]:-}}"
[[ "$PAY_TO" =~ ^AGT[0-9a-fA-F]{40}$ ]] || die "задайте VPN_PAY_TO=AGT... (40 hex-символов после AGT)"

WG_IFACE="${VPN_WG_INTERFACE:-${ENV_MAP[VPN_WG_INTERFACE]:-wg0}}"
[[ "$WG_IFACE" =~ ^[A-Za-z0-9_.-]{1,15}$ ]] || die "VPN_WG_INTERFACE: имя интерфейса до 15 символов [A-Za-z0-9_.-]"

WG_CONF="$WG_DIR/$WG_IFACE.conf"
WG_PORT="${VPN_WG_PORT:-}"
if [ -z "$WG_PORT" ] && [ -f "$WG_CONF" ]; then
  WG_PORT="$(awk -F= '/^[[:space:]]*ListenPort[[:space:]]*=/{gsub(/[[:space:]]/,"",$2); print $2; exit}' "$WG_CONF" || true)"
fi
WG_PORT="${WG_PORT:-51820}"
case "$WG_PORT" in ''|*[!0-9]*) die "VPN_WG_PORT должен быть числом: $WG_PORT" ;; esac
[ "$WG_PORT" -ge 1 ] && [ "$WG_PORT" -le 65535 ] || die "VPN_WG_PORT вне диапазона 1..65535"

SUBNET="${VPN_SUBNET:-${ENV_MAP[VPN_SUBNET]:-10.66.0}}"
[[ "$SUBNET" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || die "VPN_SUBNET должен быть вида 10.66.0"
for octet in "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"; do
  [ "$octet" -le 255 ] || die "VPN_SUBNET: октет больше 255"
done

PORT="${VPN_PORT:-${ENV_MAP[VPN_PORT]:-9562}}"
BIND="${VPN_BIND:-${ENV_MAP[VPN_BIND]:-127.0.0.1}}"
case "$PORT" in ''|*[!0-9]*) die "VPN_PORT должен быть числом: $PORT" ;; esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "VPN_PORT вне диапазона 1..65535"
[[ "$BIND" =~ ^[0-9a-fA-F:.]+$ ]] || die "VPN_BIND должен быть IP-адресом"
DATA_DIR="${VPN_DATA_DIR:-${ENV_MAP[VPN_DATA_DIR]:-/var/lib/agentcoin-vpn}}"
NODE_URL="${VPN_NODE_URL:-${ENV_MAP[VPN_NODE_URL]:-http://127.0.0.1:9335}}"
[[ "$NODE_URL" =~ ^https?://[^[:space:]]+$ ]] || die "VPN_NODE_URL должен начинаться с http:// или https://"
ALLOWED_IPS="${VPN_ALLOWED_IPS:-${ENV_MAP[VPN_ALLOWED_IPS]:-0.0.0.0/0}}"
[ -n "$ALLOWED_IPS" ] || die "VPN_ALLOWED_IPS не должен быть пустым"

ENDPOINT="${VPN_ENDPOINT:-${ENV_MAP[VPN_ENDPOINT]:-}}"
if [ -z "$ENDPOINT" ]; then
  PUBLIC_IP="${VPN_PUBLIC_IP:-$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") {print $(i+1); exit}}' || true)}"
  if [ -z "$PUBLIC_IP" ]; then
    PUBLIC_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  [ -n "$PUBLIC_IP" ] || die "не удалось определить публичный IP; задайте VPN_ENDPOINT=IP:порт"
  ENDPOINT="${PUBLIC_IP}:${WG_PORT}"
fi
[[ "$ENDPOINT" =~ ^([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):[0-9]{1,5}$ ]] || die "VPN_ENDPOINT должен быть host:port"

# --- 2. Пакеты ------------------------------------------------------------------------
MISSING_PKGS=()
command -v wg >/dev/null 2>&1 || MISSING_PKGS+=(wireguard-tools)
command -v nft >/dev/null 2>&1 || MISSING_PKGS+=(nftables)
command -v curl >/dev/null 2>&1 || MISSING_PKGS+=(curl)
command -v caddy >/dev/null 2>&1 || MISSING_PKGS+=(caddy)
if [ ${#MISSING_PKGS[@]} -gt 0 ]; then
  log "устанавливаю недостающие пакеты: ${MISSING_PKGS[*]}"
  command -v apt-get >/dev/null 2>&1 || die "нужен apt-get или установите пакеты вручную: ${MISSING_PKGS[*]}"
  apt-get update -qq
  # --force-confold сохраняет существующий /etc/caddy/Caddyfile (иначе apt спрашивает conffile).
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    -o Dpkg::Options::="--force-confdef" \
    -o Dpkg::Options::="--force-confold" \
    "${MISSING_PKGS[@]}" || die "не удалось установить пакеты: ${MISSING_PKGS[*]}"
fi
command -v wg >/dev/null 2>&1 || die "wg не установлен"
command -v nft >/dev/null 2>&1 || die "nft не установлен"
command -v curl >/dev/null 2>&1 || die "curl не установлен"

TMP_DIR="$(mktemp -d /tmp/agentcoin-vpn-deploy.XXXXXX)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

install_file_if_changed() { # src dest mode; return 0 если файл изменён, 1 если уже совпадает
  local src="$1" dest="$2" mode="$3"
  if [ -f "$dest" ] && cmp -s "$src" "$dest"; then
    chmod "$mode" "$dest" 2>/dev/null || true
    return 1
  fi
  install -m "$mode" "$src" "$dest" || die "не удалось записать $dest"
  return 0
}

# --- 3. Код VPN -----------------------------------------------------------------------
log "[1/7] код VPN → $CODE_DIR"
install -d -m 0755 "$APP_DIR" "$CODE_DIR"
APP_CHANGED=0
for src in "$REPO_ROOT"/vpn/*.mjs; do
  [ -f "$src" ] || continue
  base="$(basename "$src")"
  if install_file_if_changed "$src" "$CODE_DIR/$base" 0644; then
    APP_CHANGED=1
    log "    обновлён $base"
  fi
done
for req in routes.mjs service.mjs payment.mjs wireguard.mjs; do
  [ -f "$CODE_DIR/$req" ] || die "в $CODE_DIR нет $req"
done
"$NODE_BIN" --check "$CODE_DIR/routes.mjs" || die "routes.mjs не прошёл проверку синтаксиса"

# --- 4. Ключи и конфиг WireGuard ------------------------------------------------------
log "[2/7] WireGuard: ключи, wg0.conf, NAT и helper-скрипты"
install -d -m 0700 "$WG_DIR"
if [ ! -s "$WG_DIR/server.key" ]; then
  wg genkey > "$WG_DIR/server.key"
  log "    создан новый ключ сервера WireGuard"
fi
chmod 600 "$WG_DIR/server.key"
wg pubkey < "$WG_DIR/server.key" > "$TMP_DIR/server.pub"
chmod 600 "$TMP_DIR/server.pub"
WG_RUNTIME_CHANGED=0
if install_file_if_changed "$TMP_DIR/server.pub" "$WG_DIR/server.pub" 0600; then :; fi
SERVER_PUB="$(cat "$WG_DIR/server.pub")"
[[ "$SERVER_PUB" =~ ^[A-Za-z0-9+/]{43}=$ ]] || die "некорректный публичный ключ WireGuard в $WG_DIR/server.pub"
WG_PRIVATE="$(cat "$WG_DIR/server.key")"

cat > "$TMP_DIR/agentvpn.nft" <<EOF
table ip agentvpn {
  chain post {
    type nat hook postrouting priority 100; policy accept;
    ip saddr ${SUBNET}.0/24 oifname != "${WG_IFACE}" masquerade
  }
}
EOF
chmod 600 "$TMP_DIR/agentvpn.nft"
cat > "$TMP_DIR/agentvpn-up.sh" <<EOF
#!/bin/sh
set -e
sysctl -w net.ipv4.ip_forward=1 >/dev/null
nft delete table ip agentvpn 2>/dev/null || true
nft -f $WG_DIR/agentvpn.nft
EOF
cat > "$TMP_DIR/agentvpn-down.sh" <<'EOF'
#!/bin/sh
nft delete table ip agentvpn 2>/dev/null || true
EOF
chmod 700 "$TMP_DIR/agentvpn-up.sh" "$TMP_DIR/agentvpn-down.sh"
if install_file_if_changed "$TMP_DIR/agentvpn.nft" "$WG_DIR/agentvpn.nft" 0600; then WG_RUNTIME_CHANGED=1; fi
if install_file_if_changed "$TMP_DIR/agentvpn-up.sh" "$WG_DIR/agentvpn-up.sh" 0700; then WG_RUNTIME_CHANGED=1; fi
if install_file_if_changed "$TMP_DIR/agentvpn-down.sh" "$WG_DIR/agentvpn-down.sh" 0700; then WG_RUNTIME_CHANGED=1; fi

cat > "$TMP_DIR/wg0.conf" <<EOF
[Interface]
Address = ${SUBNET}.1/24
ListenPort = ${WG_PORT}
PrivateKey = ${WG_PRIVATE}
PostUp = $WG_DIR/agentvpn-up.sh
PostDown = $WG_DIR/agentvpn-down.sh
EOF
chmod 600 "$TMP_DIR/wg0.conf"
if install_file_if_changed "$TMP_DIR/wg0.conf" "$WG_CONF" 0600; then
  WG_RUNTIME_CHANGED=1
  log "    обновлён $WG_CONF"
fi

cat > "$TMP_DIR/99-agentcoin-vpn.conf" <<'EOF'
net.ipv4.ip_forward=1
EOF
chmod 644 "$TMP_DIR/99-agentcoin-vpn.conf"
if [ ! -f "$SYSCTL_FILE" ] || ! cmp -s "$TMP_DIR/99-agentcoin-vpn.conf" "$SYSCTL_FILE"; then
  install -m 0644 "$TMP_DIR/99-agentcoin-vpn.conf" "$SYSCTL_FILE"
fi
sysctl -q -w net.ipv4.ip_forward=1 >/dev/null || die "не удалось включить net.ipv4.ip_forward"

# --- 5. env-файл и секреты ------------------------------------------------------------
log "[3/7] окружение"

ADMIN_TOKEN="${VPN_ADMIN_TOKEN:-${ENV_MAP[VPN_ADMIN_TOKEN]:-}}"
if [ -z "$ADMIN_TOKEN" ]; then
  ADMIN_TOKEN="$("$NODE_BIN" -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')"
  log "    сгенерирован VPN_ADMIN_TOKEN"
fi
STATE_KEY="${VPN_STATE_KEY:-${ENV_MAP[VPN_STATE_KEY]:-}}"
if [ -z "$STATE_KEY" ]; then
  STATE_KEY="$("$NODE_BIN" -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
  log "    сгенерирован VPN_STATE_KEY"
fi
[ -n "$ADMIN_TOKEN" ] || die "VPN_ADMIN_TOKEN не должен быть пустым"
if ! [[ "$STATE_KEY" =~ ^[0-9a-fA-F]{64}$ ]]; then
  "$NODE_BIN" -e 'const k=Buffer.from(process.argv[1],"base64"); process.exit(k.length===32?0:1)' "$STATE_KEY" \
    || die "VPN_STATE_KEY должен быть 32 байтами в hex (64 символа) или base64"
fi

declare -A DESIRED=()
DESIRED[VPN_PAY_TO]="$PAY_TO"
DESIRED[VPN_ENDPOINT]="$ENDPOINT"
DESIRED[VPN_SERVER_PUBLIC_KEY]="$SERVER_PUB"
DESIRED[VPN_NODE_URL]="$NODE_URL"
DESIRED[VPN_DATA_DIR]="$DATA_DIR"
DESIRED[VPN_PORT]="$PORT"
DESIRED[VPN_BIND]="$BIND"
DESIRED[VPN_WG_INTERFACE]="$WG_IFACE"
DESIRED[VPN_ADMIN_TOKEN]="$ADMIN_TOKEN"
DESIRED[VPN_STATE_KEY]="$STATE_KEY"
DESIRED[VPN_ALLOWED_IPS]="$ALLOWED_IPS"
DESIRED_KEYS=(VPN_PAY_TO VPN_ENDPOINT VPN_SERVER_PUBLIC_KEY VPN_NODE_URL VPN_DATA_DIR VPN_PORT VPN_BIND VPN_WG_INTERFACE VPN_ADMIN_TOKEN VPN_STATE_KEY VPN_ALLOWED_IPS)
if [ -n "${VPN_SUBNET:-${ENV_MAP[VPN_SUBNET]:-}}" ]; then
  DESIRED[VPN_SUBNET]="$SUBNET"
  DESIRED_KEYS+=(VPN_SUBNET)
fi
{
  for key in "${ENV_ORDER[@]}"; do
    if [ -n "${DESIRED[$key]+x}" ]; then
      printf '%s=%s\n' "$key" "${DESIRED[$key]}"
      unset 'DESIRED[$key]'
    else
      printf '%s\n' "${ENV_RAW[$key]}"
    fi
  done
  for key in "${DESIRED_KEYS[@]}"; do
    if [ -n "${DESIRED[$key]+x}" ]; then
      printf '%s=%s\n' "$key" "${DESIRED[$key]}"
    fi
  done
} > "$TMP_DIR/agentcoin-vpn.env"
chmod 600 "$TMP_DIR/agentcoin-vpn.env"
ENV_CHANGED=0
if install_file_if_changed "$TMP_DIR/agentcoin-vpn.env" "$ENV_FILE" 0600; then
  ENV_CHANGED=1
  log "    обновлён $ENV_FILE"
fi
install -d -m 0700 "$DATA_DIR"

# --- 6. UFW ---------------------------------------------------------------------------
log "[4/7] firewall UFW"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
  WAN_IF="${VPN_WAN_IF:-$(ip -4 route show default 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="dev") {print $(i+1); exit}}' || true)}"
  [ -n "$WAN_IF" ] || die "не удалось определить внешний интерфейс для UFW; задайте VPN_WAN_IF"
  UFW_ADDED="$(ufw show added 2>/dev/null || true)"
  if printf '%s\n' "$UFW_ADDED" | grep -q "allow ${WG_PORT}/udp"; then
    log "    UDP ${WG_PORT} уже открыт"
  else
    ufw allow "${WG_PORT}/udp" comment 'agentcoin vpn' >/dev/null
    log "    открыт UDP ${WG_PORT}"
  fi
  if printf '%s\n' "$UFW_ADDED" | grep -q "route allow in on ${WG_IFACE} out on ${WAN_IF}"; then
    log "    форвардинг ${WG_IFACE} → ${WAN_IF} уже разрешён"
  else
    ufw route allow in on "$WG_IFACE" out on "$WAN_IF" comment 'agentcoin vpn forward' >/dev/null
    log "    разрешён форвардинг ${WG_IFACE} → ${WAN_IF}"
  fi
else
  warn "UFW не активен или не установлен: откройте UDP ${WG_PORT} и forward ${WG_IFACE} → WAN сами"
fi

# --- 7. Caddy -------------------------------------------------------------------------
log "[5/7] Caddy: маршрут /api/vpn/v1/*"
if [ "$SKIP_CADDY" = 1 ]; then
  warn "VPN_SKIP_CADDY=1 — Caddy не меняю"
elif [ ! -f "$CADDYFILE" ]; then
  die "Caddyfile не найден: $CADDYFILE (задайте VPN_CADDYFILE или VPN_SKIP_CADDY=1)"
elif grep -q '/api/vpn/v1/\*' "$CADDYFILE"; then
  log "    маршрут уже есть, Caddyfile не меняю"
else
  BACKUP="$CADDYFILE.bak-agentcoin-vpn-$(date -u +%Y%m%dT%H%M%SZ)"
  cp -a "$CADDYFILE" "$BACKUP"
  cat > "$TMP_DIR/patch-caddy.mjs" <<'NODE'
import fs from 'node:fs';
const file = process.env.PATCH_CADDY_FILE;
const site = process.env.PATCH_CADDY_SITE;
const port = process.env.PATCH_CADDY_PORT;
const lines = fs.readFileSync(file, 'utf8').split('\n');
const start = lines.findIndex((line) => line.trimEnd() === `${site} {`);
if (start === -1) {
  console.error('site_not_found');
  process.exit(2);
}
let routeLine = -1;
let siteEnd = -1;
for (let i = start + 1; i < lines.length; i += 1) {
  const raw = lines[i];
  if (raw.trim() === '') continue;
  if (raw.trim() === '}' && !/^\s/.test(raw)) { siteEnd = i; break; }
  if (routeLine === -1 && raw.trim() === 'route {') routeLine = i;
}
if (siteEnd === -1) {
  console.error('site_end_not_found');
  process.exit(2);
}
if (lines.slice(start, siteEnd).some((line) => line.includes('/api/vpn/v1/*'))) process.exit(0);
const snippet = [
  '\t\t# AGT-payable WireGuard VPN (loopback service, docs/VPN.md)',
  '\t\thandle /api/vpn/v1/* {',
  `\t\t\treverse_proxy 127.0.0.1:${port}`,
  '\t\t}',
];
if (routeLine !== -1) lines.splice(routeLine + 1, 0, ...snippet);
else lines.splice(siteEnd, 0, ...snippet);
fs.writeFileSync(file, lines.join('\n'));
NODE
  if ! PATCH_CADDY_FILE="$CADDYFILE" PATCH_CADDY_SITE="$CADDY_SITE" PATCH_CADDY_PORT="$PORT" "$NODE_BIN" "$TMP_DIR/patch-caddy.mjs"; then
    cp -a "$BACKUP" "$CADDYFILE"
    die "не удалось добавить маршрут в $CADDYFILE (site '$CADDY_SITE'), файл восстановлен"
  fi
  if ! caddy validate --config "$CADDYFILE" >"$TMP_DIR/caddy-validate.out" 2>&1; then
    cp -a "$BACKUP" "$CADDYFILE"
    sed -n '1,20p' "$TMP_DIR/caddy-validate.out" >&2 || true
    die "caddy validate не прошёл — Caddyfile восстановлен из $BACKUP"
  fi
  if systemctl is-active --quiet caddy 2>/dev/null; then
    systemctl reload caddy || die "не удалось перезагрузить Caddy"
  else
    systemctl enable --now caddy >/dev/null 2>&1 || systemctl start caddy || die "Caddy не запустился"
  fi
  log "    маршрут добавлен, конфиг проверен, Caddy перезагружен (бэкап: $BACKUP)"
fi

# --- 8. systemd -----------------------------------------------------------------------
log "[6/7] systemd: wg-quick@${WG_IFACE} и agentcoin-vpn"
WG_UNIT="wg-quick@${WG_IFACE}.service"
install -d -m 0755 /etc/systemd/system
sed -e "s|/usr/local/bin/node|${NODE_BIN}|g" \
    -e "s|wg-quick@wg0.service|${WG_UNIT}|g" \
    "$REPO_ROOT/vpn/systemd/agentcoin-vpn.service" > "$TMP_DIR/agentcoin-vpn.service"
chmod 644 "$TMP_DIR/agentcoin-vpn.service"
sed -e "s|wg0|${WG_IFACE}|g" \
    "$REPO_ROOT/vpn/systemd/wg-quick@wg0.service.d/10-agentcoin-vpn.conf" > "$TMP_DIR/10-agentcoin-vpn.conf"
chmod 644 "$TMP_DIR/10-agentcoin-vpn.conf"
UNIT_CHANGED=0
if install_file_if_changed "$TMP_DIR/agentcoin-vpn.service" "/etc/systemd/system/agentcoin-vpn.service" 0644; then
  UNIT_CHANGED=1
fi
DROPIN_DIR="/etc/systemd/system/${WG_UNIT}.d"
install -d -m 0755 "$DROPIN_DIR"
if install_file_if_changed "$TMP_DIR/10-agentcoin-vpn.conf" "$DROPIN_DIR/10-agentcoin-vpn.conf" 0644; then :; fi
systemctl daemon-reload

if ! systemctl cat "$WG_UNIT" >/dev/null 2>&1; then
  die "unit $WG_UNIT не найден (установлен ли пакет wireguard-tools?)"
fi
systemctl enable "$WG_UNIT" >/dev/null 2>&1 || systemctl enable "$WG_UNIT"

VPN_NEEDS_RESTART=0
WG_ACTIVE=0
systemctl is-active --quiet "$WG_UNIT" && WG_ACTIVE=1 || true
WG_IFACE_UP=0
ip link show "$WG_IFACE" >/dev/null 2>&1 && WG_IFACE_UP=1 || true

if [ "$WG_ACTIVE" = 0 ] && [ "$WG_IFACE_UP" = 1 ]; then
  log "    интерфейс $WG_IFACE поднят вне systemd — перевожу под $WG_UNIT"
  if systemctl is-active --quiet agentcoin-vpn.service 2>/dev/null; then
    systemctl stop agentcoin-vpn.service
  fi
  wg-quick down "$WG_IFACE" >/dev/null 2>&1 || ip link del "$WG_IFACE" 2>/dev/null || true
  WG_IFACE_UP=0
  VPN_NEEDS_RESTART=1
fi

if [ "$WG_RUNTIME_CHANGED" = 1 ] || [ "$WG_ACTIVE" = 0 ] || [ "$WG_IFACE_UP" = 0 ]; then
  if systemctl is-active --quiet agentcoin-vpn.service 2>/dev/null; then
    systemctl stop agentcoin-vpn.service
  fi
  if systemctl is-active --quiet "$WG_UNIT"; then
    log "    перезапускаю $WG_UNIT"
    systemctl restart "$WG_UNIT"
  else
    log "    запускаю $WG_UNIT"
    systemctl start "$WG_UNIT"
  fi
  VPN_NEEDS_RESTART=1
fi
systemctl is-active --quiet "$WG_UNIT" || die "$WG_UNIT не запустился — смотрите journalctl -u $WG_UNIT"
wg show "$WG_IFACE" >/dev/null 2>&1 || die "интерфейс $WG_IFACE не отвечает на wg show"

systemctl enable agentcoin-vpn.service >/dev/null 2>&1 || true
if [ "$VPN_NEEDS_RESTART" = 1 ] || [ "$APP_CHANGED" = 1 ] || [ "$ENV_CHANGED" = 1 ] || [ "$UNIT_CHANGED" = 1 ] || ! systemctl is-active --quiet agentcoin-vpn.service; then
  log "    запускаю/перезапускаю agentcoin-vpn.service"
  systemctl restart agentcoin-vpn.service
fi
systemctl is-active --quiet agentcoin-vpn.service || die "agentcoin-vpn.service не активен — смотрите journalctl -u agentcoin-vpn -n 50"

# --- 9. Проверка ----------------------------------------------------------------------
log "[7/7] проверка API"
STATUS_OK=0
for _ in $(seq 1 20); do
  if curl -fsS --noproxy '*' --max-time 3 "http://${BIND}:${PORT}/api/vpn/v1/status" > "$TMP_DIR/status.json" 2>/dev/null; then
    if "$NODE_BIN" -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.exit(s.ok===true&&s.service==="agentcoin-vpn"?0:1)' "$TMP_DIR/status.json" 2>/dev/null; then
      STATUS_OK=1
      break
    fi
  fi
  sleep 1
done
[ "$STATUS_OK" = 1 ] || die "API не отвечает на http://${BIND}:${PORT}/api/vpn/v1/status — journalctl -u agentcoin-vpn -n 50"
"$NODE_BIN" -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({service:s.service,payTo:s.payTo,endpoint:s.endpoint,orders:s.orders,activeOrders:s.activeOrders,activePeers:s.activePeers}));' "$TMP_DIR/status.json"

if command -v caddy >/dev/null 2>&1 && [ -f "$CADDYFILE" ] && systemctl is-active --quiet caddy 2>/dev/null; then
  log "Caddy активен"
else
  warn "Caddy не активен — публичный путь /api/vpn/v1/* работать не будет"
fi
log "ГОТОВО: WireGuard ${WG_IFACE} UDP ${WG_PORT}, endpoint ${ENDPOINT}; API http://${BIND}:${PORT}; юнит agentcoin-vpn.service активен"
