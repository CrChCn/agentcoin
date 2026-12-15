#!/usr/bin/env bash
# install-ubuntu.sh — установка и запуск wAGT Engine на Ubuntu 22.04/24.04.
# Запуск: sudo bash install-ubuntu.sh
# Скрипт идемпотентный: повторный запуск обновляет код и перезапускает сервис.
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Ошибка: запустите через sudo: sudo bash $0" >&2
  exit 1
fi

OS_NAME="unknown"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_NAME="${PRETTY_NAME:-unknown}"
fi
if [[ ! -d /run/systemd/system ]]; then
  echo "Ошибка: нужен systemd (Ubuntu VPS/сервер)." >&2
  exit 1
fi

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="/opt/wagt-engine"
DATA_DIR="/var/lib/wagt-engine"
ETC_DIR="/etc/wagt-engine"
ENV_FILE="$ETC_DIR/wagt-engine.env"
UNIT_FILE="/etc/systemd/system/wagt-engine.service"
SERVICE_USER="wagt"

echo "== wAGT Engine installer =="
echo "OS: $OS_NAME"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js не найден. Устанавливаю Node.js 22 LTS..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y curl ca-certificates
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

NODE_BIN="$(command -v node)"
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 20 ]]; then
  echo "Ошибка: нужен Node.js 20 или новее, сейчас $("$NODE_BIN" -v)" >&2
  exit 1
fi
echo "Node: $("$NODE_BIN" -v) ($NODE_BIN)"

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  echo "Создан пользователь $SERVICE_USER"
fi

mkdir -p "$APP_DIR" "$DATA_DIR" "$ETC_DIR"
install -m 0644 "$SRC_DIR/wagt-engine.mjs" "$APP_DIR/wagt-engine.mjs"
if [[ -f "$SRC_DIR/README.md" ]]; then
  install -m 0644 "$SRC_DIR/README.md" "$APP_DIR/README.md"
fi
if [[ -f "$SRC_DIR/caddy-snippet.conf" ]]; then
  install -m 0644 "$SRC_DIR/caddy-snippet.conf" "$APP_DIR/caddy-snippet.conf"
fi
if [[ -f "$SRC_DIR/PAYMENT-CHECK.md" ]]; then
  install -m 0644 "$SRC_DIR/PAYMENT-CHECK.md" "$APP_DIR/PAYMENT-CHECK.md"
fi
chown -R root:root "$APP_DIR"
chmod 0755 "$APP_DIR"
chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
chmod 0750 "$DATA_DIR"

if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<'EOF'
# wAGT Engine — настройки. Секретов здесь нет: сервис только читает сеть и принимает платежи.
PORT=8787
HOST=127.0.0.1
DATA_DIR=/var/lib/wagt-engine
BASE_RPC_URL=https://mainnet.base.org
WAGT_ADDRESS=0x4B47F96fD107434c5d047abF92373d1Ae26462E0
WETH_ADDRESS=0x4200000000000000000000000000000000000006
POOL_ADDRESS=0xB311c8A7cfEC8898aCF8E30522338676fB91989f
TREASURY_ADDRESS=0xfac3b53E3529F0269D8fE6f820035C68Ce896333
PRICE_MARKET_WAGT=50
PRICE_RISK_WAGT=100
REFRESH_MS=15000
PAYMENT_MAX_AGE_BLOCKS=7200
RATE_LIMIT_PER_MIN=120
EOF
  chown root:"$SERVICE_USER" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
  echo "Создан $ENV_FILE"
else
  echo "Конфиг уже есть: $ENV_FILE (не перезаписываю)"
fi

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=wAGT Engine (Base pool monitor + HTTP 402 wAGT API)
Documentation=file://$APP_DIR/README.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $APP_DIR/wagt-engine.mjs
Restart=always
RestartSec=3
TimeoutStopSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR
CapabilityBoundingSet=
AmbientCapabilities=
LockPersonality=true
RestrictSUIDSGID=true
StandardOutput=journal
StandardError=journal
SyslogIdentifier=wagt-engine

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable wagt-engine >/dev/null
systemctl restart wagt-engine

echo "Ожидаю запуск..."
for i in $(seq 1 15); do
  if curl -fsS --max-time 2 http://127.0.0.1:8787/health >/tmp/wagt-engine-health.json 2>/dev/null; then
    break
  fi
  sleep 1
done

echo
echo "== Статус =="
systemctl --no-pager --full status wagt-engine | sed -n '1,14p' || true
echo
if [[ -s /tmp/wagt-engine-health.json ]]; then
  echo "Health:"
  cat /tmp/wagt-engine-health.json
  echo
else
  echo "Health пока не ответил. Смотрите логи: journalctl -u wagt-engine -n 50 --no-pager" >&2
fi
rm -f /tmp/wagt-engine-health.json

cat <<EOF

Готово. Сервис слушает только localhost: 127.0.0.1:8787
Проверка:      curl -s http://127.0.0.1:8787/health
Пул:           curl -s http://127.0.0.1:8787/api/v1/pool
Платный API:   curl -i http://127.0.0.1:8787/api/v1/paid/market
Логи:          journalctl -u wagt-engine -f
Публикация:    добавьте route из $APP_DIR/caddy-snippet.conf в Caddyfile
Управление:    systemctl restart|stop|status wagt-engine

Важно: для приёма платежей нужен только адрес TREASURY_ADDRESS.
Приватные ключи сервису не нужны и не хранятся в нём.
EOF
