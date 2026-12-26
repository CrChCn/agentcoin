#!/usr/bin/env bash
# Подготовка второго (резервного) сервера-сигнера Agentcoin.
# Запускать на ВТОРОМ сервере под root:
#   bash backup-signer-setup.sh "enode://<pubkey>@<IP основного>:30399" [IP основного]
# Скрипт не печатает пароль и приватный ключ.
# Требования: /opt/agentcoin-evm/geth (geth 1.13.15), файлы скриптов и genesis.json
# лежат рядом с этим скриптом (например, в /opt/agentcoin-evm/).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Запустите под root (sudo)" >&2
  exit 1
fi

MAIN_ENODE="${1:-}"
MAIN_IP="${2:-}"
if ! [[ "$MAIN_ENODE" =~ ^enode://[0-9a-fA-F]{128}@[^:]+:[0-9]+$ ]]; then
  echo "Использование: bash backup-signer-setup.sh \"enode://<pubkey>@<IP>:30399\" [IP основного сервера]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BASE=/opt/agentcoin-evm
DATA="$BASE/data"
P2P_PORT=30399

if [ ! -f "$SCRIPT_DIR/genesis.json" ]; then
  echo "Нет $SCRIPT_DIR/genesis.json — скопируйте файлы ops/agentcoin-evm на сервер" >&2
  exit 1
fi
if [ ! -x "$BASE/geth" ]; then
  echo "Нет исполняемого $BASE/geth — положите туда geth 1.13.15 (chmod 755)" >&2
  exit 1
fi
if [ ! -f "$SCRIPT_DIR/agentcoin-evm-backup.service" ]; then
  echo "Нет $SCRIPT_DIR/agentcoin-evm-backup.service" >&2
  exit 1
fi

install -d -m 755 "$BASE" "$DATA"
install -m 644 "$SCRIPT_DIR/genesis.json" "$BASE/genesis.json"
install -m 755 "$SCRIPT_DIR/print-enode.cjs" "$BASE/print-enode.cjs"

# Пароль от keystore: случайный, только на сервере, chmod 600.
if [ ! -f "$BASE/password" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 > "$BASE/password"
  chmod 600 "$BASE/password"
  echo "Создан пароль keystore: $BASE/password (не выводится)"
fi
chmod 600 "$BASE/password"

# Инициализация genesis только при первом запуске.
if [ ! -d "$DATA/geth/chaindata" ]; then
  echo "Инициализирую genesis сети Agentcoin..."
  "$BASE/geth" --datadir "$DATA" init "$BASE/genesis.json" >/dev/null
fi

# Аккаунт сигнера: создаётся один раз, адрес печатается (это не секрет).
SIGNER=""
if [ -d "$DATA/keystore" ]; then
  KEYFILE="$(ls -1 "$DATA/keystore"/UTC--* 2>/dev/null | head -n 1 || true)"
  if [ -n "$KEYFILE" ]; then
    ADDR_HEX="$(basename "$KEYFILE" | sed -E 's/.*--([0-9a-fA-F]{40})$/\1/')"
    if [ ${#ADDR_HEX} -eq 40 ]; then
      SIGNER="0x$(echo "$ADDR_HEX" | tr 'A-F' 'a-f')"
    fi
  fi
fi
if [ -z "$SIGNER" ]; then
  echo "Создаю аккаунт резервного сигнера..."
  OUT="$("$BASE/geth" --datadir "$DATA" account new --password "$BASE/password" 2>&1)"
  SIGNER="$(echo "$OUT" | grep -Eo '0x[0-9a-fA-F]{40}' | head -n 1 || true)"
  if [ -z "$SIGNER" ]; then
    echo "Не удалось создать аккаунт: $OUT" >&2
    exit 1
  fi
  SIGNER="$(echo "$SIGNER" | tr 'A-F' 'a-f')"
fi
chmod 700 "$DATA/keystore"

# Постоянный пир — основной узел.
printf '["%s"]\n' "$MAIN_ENODE" > "$DATA/static-nodes.json"
chmod 644 "$DATA/static-nodes.json"

# Firewall: p2p только с IP основного сервера.
if [ -n "$MAIN_IP" ] && command -v ufw >/dev/null 2>&1; then
  if ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow from "$MAIN_IP" to any port "$P2P_PORT" proto tcp comment 'agentcoin p2p main' >/dev/null || true
    echo "ufw: порт $P2P_PORT открыт только с $MAIN_IP"
  fi
fi

# Юнит systemd с адресом сигнера.
sed "s/__SIGNER_ADDRESS__/$SIGNER/g" "$SCRIPT_DIR/agentcoin-evm-backup.service" > /etc/systemd/system/agentcoin-evm.service
systemctl daemon-reload
systemctl enable agentcoin-evm >/dev/null 2>&1 || true
systemctl restart agentcoin-evm
sleep 6

ENODE="$(node "$BASE/print-enode.cjs" "$(hostname -I | awk '{print $1}')" "$P2P_PORT" 2>/dev/null || true)"
echo
echo "Резервный узел запущен."
echo "Адрес сигнера:      $SIGNER"
echo "Сервис:             $(systemctl is-active agentcoin-evm || true)"
echo "Локальный enode:    ${ENODE:-не удалось получить; запустите: node $BASE/print-enode.cjs <внешний IP>}"
echo "Пиры (net_peerCount): $(curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"net_peerCount","params":[]}' http://127.0.0.1:18545 || true)"
echo "Высота блока:       $(curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' http://127.0.0.1:18545 || true)"
echo
echo "Дальше:"
echo "1) На этом сервере выведите внешний enode: node $BASE/print-enode.cjs <внешний IP второго сервера>"
echo "2) На основном сервере: bash connect-main-node.sh \"<этот enode>\" <внешний IP второго сервера>"
echo "3) Пополните адрес $SIGNER (скрипт fund-backup-signer.cjs)."
echo "4) На основном сервере: node propose-backup-signer.cjs $SIGNER"
