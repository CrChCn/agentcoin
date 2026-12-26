#!/usr/bin/env bash
# Проверка восстановления из зашифрованного бэкапа ключей Agentcoin.
# Распаковывает архив во временный каталог, сверяет ключевые файлы с живыми
# и проверяет JSON keystore/конфигов. Секреты не печатает.
set -euo pipefail
umask 077

BACKUP_DIR="${AGENTCOIN_BACKUP_DIR:-/var/backups/agentcoin-evm}"
KEY_FILE="${AGENTCOIN_BACKUP_KEY:-/root/.config/agentcoin-evm-backup/passphrase}"
ARCHIVE="${1:-$(ls -1t "$BACKUP_DIR"/agentcoin-evm-keys-*.tar.gz.enc 2>/dev/null | head -1 || true)}"
[ -n "${ARCHIVE:-}" ] && [ -s "$ARCHIVE" ] || { echo "backup archive not found in $BACKUP_DIR" >&2; exit 1; }
[ -s "$KEY_FILE" ] || { echo "backup key not found: $KEY_FILE" >&2; exit 1; }

TMP="$(mktemp -d /tmp/agentcoin-restore-check.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY_FILE" -in "$ARCHIVE" | tar -C "$TMP" -xzf -

for p in opt/agentcoin-evm/password opt/agentcoin-evm/genesis.json opt/agentcoin-ipfs/data/config; do
  [ -s "$TMP/$p" ] || { echo "missing in archive: $p" >&2; exit 1; }
done
[ -d "$TMP/opt/agentcoin-evm/data/keystore" ] || { echo "missing keystore in archive" >&2; exit 1; }
KS="$(find "$TMP/opt/agentcoin-evm/data/keystore" -type f | head -1)"
[ -n "$KS" ] || { echo "keystore is empty" >&2; exit 1; }

# Сверка с живыми файлами (если они есть на этом сервере).
for p in opt/agentcoin-evm/password opt/agentcoin-evm/genesis.json opt/agentcoin-ipfs/data/config; do
  if [ -f "/$p" ]; then
    cmp -s "$TMP/$p" "/$p" || { echo "mismatch with live file: /$p" >&2; exit 1; }
  fi
done

python3 - "$TMP/opt/agentcoin-evm/genesis.json" "$TMP/opt/agentcoin-ipfs/data/config" "$KS" <<'PY'
import json, sys
genesis, ipfs_cfg, ks = sys.argv[1:4]
g = json.load(open(genesis))
assert g['config']['chainId'] == 210000000, 'unexpected chainId in genesis'
c = json.load(open(ipfs_cfg))
assert 'Identity' in c and 'PeerID' in c['Identity'], 'IPFS config has no Identity.PeerID'
k = json.load(open(ks))
assert k.get('address'), 'keystore has no address'
print('restore check ok: chainId', g['config']['chainId'], 'signer', '0x' + k['address'], 'ipfs peer present')
PY

echo "restore check ok: archive $(basename "$ARCHIVE")"
