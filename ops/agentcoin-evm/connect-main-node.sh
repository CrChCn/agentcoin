#!/usr/bin/env bash
# Подключение резервного узла к основному (запускать на ОСНОВНОМ сервере под root):
#   bash connect-main-node.sh "enode://<pubkey>@<IP второго>:30399" [IP второго сервера]
# Прописывает постоянного пира в static-nodes.json, разрешает p2p только с IP второго
# сервера, включает admin API только на localhost и перезапускает geth.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Запустите под root (sudo)" >&2
  exit 1
fi

SECOND_ENODE="${1:-}"
SECOND_IP="${2:-}"
if ! [[ "$SECOND_ENODE" =~ ^enode://[0-9a-fA-F]{128}@[^:]+:[0-9]+$ ]]; then
  echo "Использование: bash connect-main-node.sh \"enode://<pubkey>@<IP второго>:30399\" [IP второго сервера]" >&2
  exit 1
fi

BASE=/opt/agentcoin-evm
DATA="$BASE/data"
UNIT=/etc/systemd/system/agentcoin-evm.service
P2P_PORT=30399

if [ ! -f "$UNIT" ]; then
  echo "Нет $UNIT" >&2
  exit 1
fi

install -d -m 755 "$BASE" "$DATA"
for f in print-enode.cjs propose-backup-signer.cjs; do
  if [ -f "$(dirname "$0")/$f" ] && [ "$(dirname "$0")/$f" != "$BASE/$f" ]; then
    install -m 755 "$(dirname "$0")/$f" "$BASE/$f"
  fi
done

cp -a "$UNIT" "$UNIT.bak-signer-$(date +%Y%m%d%H%M%S)"

# Постоянный пир.
printf '["%s"]\n' "$SECOND_ENODE" > "$DATA/static-nodes.json"
chmod 644 "$DATA/static-nodes.json"

# Разрешаем входящие соединения от резервного сервера.
sed -i 's/--maxpeers 0/--maxpeers 5/' "$UNIT"
if ! grep -q -- '--http.api .*admin' "$UNIT"; then
  sed -i 's/--http.api eth,net,web3,clique,txpool /--http.api eth,net,web3,clique,txpool,admin /' "$UNIT"
fi
if [ -n "$SECOND_IP" ] && command -v ufw >/dev/null 2>&1; then
  if ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow from "$SECOND_IP" to any port "$P2P_PORT" proto tcp comment 'agentcoin p2p backup' >/dev/null || true
    echo "ufw: порт $P2P_PORT открыт только с $SECOND_IP"
  fi
fi

systemctl daemon-reload
systemctl restart agentcoin-evm
sleep 8

rpc() {
  curl -s -X POST -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" \
    http://127.0.0.1:18545
}

echo
echo "Основной узел перезапущен."
echo "Сервис:              $(systemctl is-active agentcoin-evm || true)"
echo "Пиры (net_peerCount): $(rpc net_peerCount '[]')"
echo "Сигнеры:             $(rpc clique_getSigners '["latest"]')"
echo "Высота блока:        $(rpc eth_blockNumber '[]')"
echo
echo "Если пиров 0 — проверьте, что резервный сервер запущен и порт $P2P_PORT открыт на обоих серверах."
echo "Дальше: пополните адрес резервного сигнера и выполните: node $BASE/propose-backup-signer.cjs <адрес>"
