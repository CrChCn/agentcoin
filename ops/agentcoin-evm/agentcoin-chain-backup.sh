#!/usr/bin/env bash
# Зашифрованный еженедельный бэкап состояния сети Agentcoin (data/geth).
# На время копирования geth кратко останавливается; trap гарантирует запуск.
# Ключ: /root/.config/agentcoin-evm-backup/passphrase (тот же, что у ключей).
# Архив собирается во временный файл, проверяется gzip и сверяется после
# расшифровки; открытый временный файл удаляется при выходе.
set -euo pipefail
umask 077

BACKUP_DIR="${AGENTCOIN_BACKUP_DIR:-/var/backups/agentcoin-evm}"
KEY_FILE="${AGENTCOIN_BACKUP_KEY:-/root/.config/agentcoin-evm-backup/passphrase}"
KEEP="${AGENTCOIN_CHAIN_BACKUP_KEEP:-4}"

[ -s "$KEY_FILE" ] || { echo "backup key not found: $KEY_FILE" >&2; exit 1; }
[ -d /opt/agentcoin-evm/data/geth ] || { echo "geth data directory not found" >&2; exit 1; }
install -d -m 700 "$BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/agentcoin-evm-chain-$STAMP.tar.gz.enc"
TMP="$BACKUP_DIR/.chain-$STAMP.tar.gz"
VERIFY="$BACKUP_DIR/.chain-$STAMP.verify.tar.gz"

cleanup() {
  rm -f -- "$TMP" "$VERIFY"
  systemctl start agentcoin-evm agentcoin-rpc-filter.service agentcoin-explorer.service >/dev/null 2>&1 || true
}
trap cleanup EXIT

# rpc-filter и explorer имеют Requires=agentcoin-evm.service, поэтому при
# остановке geth systemd останавливает их; после запуска поднимаем обратно.
systemctl stop agentcoin-evm
tar -C /opt -czf "$TMP" agentcoin-evm/data/geth
gzip -t "$TMP"
systemctl start agentcoin-evm agentcoin-rpc-filter.service agentcoin-explorer.service
sleep 2
for s in agentcoin-evm agentcoin-rpc-filter agentcoin-explorer; do
  systemctl is-active --quiet "$s" || { echo "$s is not active after backup" >&2; exit 1; }
done

openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$KEY_FILE" -in "$TMP" -out "$OUT"
chmod 600 "$OUT"
sha256sum "$OUT" > "$OUT.sha256"
chmod 600 "$OUT.sha256"

openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY_FILE" -in "$OUT" -out "$VERIFY"
cmp -s "$TMP" "$VERIFY" || { echo "encrypted backup verification failed" >&2; exit 1; }
tar -tzf "$VERIFY" >/dev/null

mapfile -t OLD < <(ls -1t "$BACKUP_DIR"/agentcoin-evm-chain-*.tar.gz.enc 2>/dev/null | tail -n +$((KEEP + 1)) || true)
for f in "${OLD[@]}"; do
  rm -f -- "$f" "$f.sha256"
done

echo "chain backup ok: $(basename "$OUT") ($(stat -c%s "$OUT") bytes)"
