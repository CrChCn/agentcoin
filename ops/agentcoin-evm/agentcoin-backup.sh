#!/usr/bin/env bash
# Зашифрованный бэкап ключей Agentcoin EVM и IPFS.
# Создаёт /var/backups/agentcoin-evm/agentcoin-evm-keys-<UTC>.tar.gz.enc,
# проверяет читаемость архива и хранит последние 30 копий.
# Ключ шифрования: /root/.config/agentcoin-evm-backup/passphrase (root, 600).
# Его нужно скопировать offline отдельно от сервера; в git и чат не класть.
set -euo pipefail
umask 077

BACKUP_DIR="${AGENTCOIN_BACKUP_DIR:-/var/backups/agentcoin-evm}"
KEY_FILE="${AGENTCOIN_BACKUP_KEY:-/root/.config/agentcoin-evm-backup/passphrase}"
KEEP="${AGENTCOIN_BACKUP_KEEP:-30}"

install -d -m 700 "$BACKUP_DIR"
if [ ! -s "$KEY_FILE" ]; then
  install -d -m 700 "$(dirname "$KEY_FILE")"
  head -c 48 /dev/urandom | base64 > "$KEY_FILE"
  chmod 600 "$KEY_FILE"
  echo "created backup passphrase: $KEY_FILE (copy it offline)"
fi

REQUIRED=(
  opt/agentcoin-evm/password
  opt/agentcoin-evm/genesis.json
  opt/agentcoin-ipfs/data/config
)
for p in "${REQUIRED[@]}"; do
  [ -s "/$p" ] || { echo "missing required file: /$p" >&2; exit 1; }
done
[ -d /opt/agentcoin-evm/data/keystore ] || { echo "missing keystore directory" >&2; exit 1; }

FILES=(
  opt/agentcoin-evm/password
  opt/agentcoin-evm/genesis.json
  opt/agentcoin-evm/data/keystore
  opt/agentcoin-ipfs/data/config
  opt/agentcoin-ipfs/data/keystore
  opt/agentcoin-ipfs/data/provider-keystore
  opt/agentcoin-ipfs/icon.cid
)
EXISTING=()
for p in "${FILES[@]}"; do
  [ -e "/$p" ] && EXISTING+=("$p")
done

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/agentcoin-evm-keys-$STAMP.tar.gz.enc"

tar -C / -czf - "${EXISTING[@]}" \
  | openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$KEY_FILE" -out "$OUT"
chmod 600 "$OUT"
sha256sum "$OUT" > "$OUT.sha256"
chmod 600 "$OUT.sha256"

# Проверка: архив расшифровывается и читается как tar.gz.
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY_FILE" -in "$OUT" | tar -tzf - >/dev/null

# Ротация: оставляем последние KEEP копий.
mapfile -t OLD < <(ls -1t "$BACKUP_DIR"/agentcoin-evm-keys-*.tar.gz.enc 2>/dev/null | tail -n +$((KEEP + 1)) || true)
for f in "${OLD[@]}"; do
  rm -f -- "$f" "$f.sha256"
done

echo "backup ok: $(basename "$OUT") ($(stat -c%s "$OUT") bytes)"
