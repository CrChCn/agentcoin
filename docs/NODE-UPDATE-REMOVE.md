# Agentcoin node: safe update and removal

This guide covers the node packages published on 30.12.2026.
Always check integrity before running a new file. Never send a private key or seed to the site or to anyone else.

## 0. Release verification (required before running)

A SHA-256 file on the same server as the archive checks only that the download was not corrupted in transit. It is **not** proof of authorship: whoever can replace the archive can replace its checksum too.

- Prefer the official source repository / release page and compare the published checksum through a second independent channel (the repository or a signed release note), not only `agentcoin.work`.
- If a release is published with a detached signature (minisign, GPG, cosign), verify that signature with the public key from an independent source before unpacking. Do not trust a key downloaded from the same archive server.
- If no independent signature is available, do not run the binary on a machine with keys or funds. Build from the audited source instead, or wait for a signed release.
- Check `genesisHash` after start: `00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e`. If it differs, stop and do not send funds or register the node.

The package table below lists the current files and their published SHA-256 values for integrity checks only.

## 1. What is published

| Platform | File | Integrity check |
| --- | --- | --- |
| Windows 10/11 x64 | `https://agentcoin.work/download/agentcoin-portable-0.2.0-win-x64.zip` | `certutil -hashfile agentcoin-portable-0.2.0-win-x64.zip SHA256` must equal `25c37d03b09758780e8dbf9ce5900df1a5f441927f678922e00e248eff3c3b5f` |
| macOS arm64 (Apple Silicon) | `https://agentcoin.work/download/agentcoin-portable-0.2.0-macos-arm64.tar.gz` | `shasum -a 256 agentcoin-portable-0.2.0-macos-arm64.tar.gz` must equal `17db4b9ad906d68200855b5932a7550aeaa54a9cdbeb4a01116d44c82beee6cf` |
| Linux x86_64 / WSL, no root | `https://agentcoin.work/install.sh` | The script downloads the node code and runs it from `~/.agentcoin`; it listens on `127.0.0.1:9335` and makes outbound connections only |
| Linux x86_64 server, root | `https://agentcoin.work/release/install.sh` | Installs `/opt/agentcoin-node`, writes `/etc/agentcoin-node.env` and enables `agentcoin-node.service` (starts after reboot). `--leaf` = outbound only, `--peer` = accepts inbound (needs public address and port) |

The `.exe` installer is not published. The shared checksum list is `https://agentcoin.work/download/SHA256SUMS.downloads` (same-server checksum; see section 0).
The no-root installer is for Linux and WSL. It is not for macOS: it checks `x86_64` and uses `apt-get`.

## 2. Public node or outbound node

- **Leaf (outbound only, default):** the node connects to peers itself, listens on `127.0.0.1:9335`, and needs no public port or firewall change. This is enough to sync the chain, check the chain and mine. In Hornes a leaf node is bound with `POST /api/v1/hornes/node/challenge {guest,leaf:true,address,pub}` → sign → `node/prove` → the node itself posts its signed attestation to `/api/v1/hornes/node/attest` with the one-time token. No public port is needed.
- **Peer:** the node also accepts incoming connections. It needs a public address (or reverse proxy) and an open node port (default `9335`). Only expose the node after you understand who can reach it.
- Loopback `127.0.0.1` stays in the default config because local API calls and admin routes must not be public. Do not bind admin routes (`/wallet/create`, `/passport/issue`, `/security/*`) to a public interface without a proxy or firewall.
- Hornes verifies public endpoint ownership with a signed attestation served at `POST /.well-known/agentcoin-node/attest` (key in `data/peer-identity.json`, mode `0600`). Plain `/health` or HTTP 200 is not proof. Declare the node's **https** API address, e.g. `https://node.example.com`.
- REVIEW-03: the node does not sign every incoming attestation request. The first request creates a local binding request and returns `owner_approval_required` with a short code. The owner approves it on the node machine, once, for one address+endpoint pair, for 5 minutes:
  `node scripts/node-attest-approve.mjs list` and `node scripts/node-attest-approve.mjs approve <code>` (or `deny <code>`).
  The admin route `POST /node/attest/approve {action:"list"|"approve"|"deny", code}` works only in the admin plane (loopback or `x-admin-token`). The consent file is `data/node-attest-consent.json`. A node with no local approval never signs an attestation, so it cannot be bound to someone else's passport.

## 3. Update a Linux server node (root, systemd)

Data and keys live in `AGT_DATA_DIR` (default `/var/lib/agentcoin/data`), not in `/opt/agentcoin-node`. Keep them. The backup contains private keys — create it with restricted permissions and store it encrypted/offline, never in a public folder.

```bash
# 1. Backup code, config and chain data (contains keys; readable only by root)
umask 077
systemctl stop agentcoin-node
BACKUP=/root/agentcoin-node-backup-$(date +%F-%H%M).tgz
tar czf "$BACKUP" /etc/agentcoin-node.env /var/lib/agentcoin/data /opt/agentcoin-node
chmod 600 "$BACKUP"
# Do not copy the backup to the site or unencrypted shared storage.

# 2. Download new source and verify it (see section 0: same-server SHA alone is not authorship)
curl -fsSL https://agentcoin.work/release/agentcoin-node-latest.tar.gz -o /tmp/agn.tgz
curl -fsSL https://agentcoin.work/release/agentcoin-node-latest.tar.gz.sha256 -o /tmp/agn.sha256
sha256sum /tmp/agn.tgz          # must equal the value in /tmp/agn.sha256
# If a detached signature is published, verify it before unpacking.

# 3. Replace code only (data is untouched)
mkdir -p /opt/agentcoin-node.new
tar xzf /tmp/agn.tgz -C /opt/agentcoin-node.new
mv /opt/agentcoin-node /opt/agentcoin-node.old && mv /opt/agentcoin-node.new /opt/agentcoin-node

# 4. Start and check
systemctl start agentcoin-node
curl -s http://127.0.0.1:9335/health
curl -s http://127.0.0.1:9335/life      # chainValid=true, fresh=true, blocks grow
journalctl -u agentcoin-node -n 50 --no-pager
```

Rollback (code only, **do not restore the old data directory**): stop the service, move `/opt/agentcoin-node.old` back to `/opt/agentcoin-node`, restore only `/etc/agentcoin-node.env` if it was changed, and start the service. Leave `/var/lib/agentcoin/data` in place: a full restore of the old backup would erase keys, passports and chain records created after the update.

If the data directory is actually damaged, restore the backup into a **separate temporary directory** (`/root/agentcoin-restore`), then copy only the missing or damaged files into the live directory after stopping the service, never overwriting newer keys or records. Keep a fresh restricted backup of the current state first.

Autostart: `systemctl is-enabled agentcoin-node` must print `enabled`.

## 4. Update a no-root node (Linux / WSL)

```bash
# Backup first (contains keys; restricted permissions)
umask 077
BACKUP=$HOME/agentcoin-backup-$(date +%F).tgz
tar czf "$BACKUP" ~/.agentcoin
chmod 600 "$BACKUP"
# Reinstall code, keep data
curl -fsSL https://agentcoin.work/install.sh | bash -s -- --force
curl -s http://127.0.0.1:9335/health
```

Rollback: stop the process, install the previous code version with the installer/archive, and keep `~/.agentcoin/data` (and `peer-identity.json`). Do **not** unpack the old backup over `~/.agentcoin`; that would lose keys and records created after the update. If a file must be restored, extract the backup into a separate directory and copy only that file after stopping the node.

Stop it with Ctrl+C in its terminal. The no-root installer does not create an autostart unit. If you need the node after reboot, use the root installer on a server or add your own `systemd --user` unit that runs the same command from `~/.agentcoin` with the same `AGT_DATA_DIR`.
Removal: stop the process, keep a restricted backup if you need keys, then delete `~/.agentcoin`. This deletes the local chain and any keys stored there.

## 5. Update or remove a portable node (Windows / macOS)

The archives contain a self-contained `node` / `node.exe`, the app code and `chain.json` / `data/` (including keys). Back up and copy data with restricted permissions: Windows `icacls <folder> /inheritance:r /grant:r "%USERNAME%":(OI)(CI)F`; macOS/Linux `chmod 700` on the folder and `chmod 600` on key files.

Windows:
1. Stop the old node (`Ctrl+C` or close its window).
2. Make a restricted backup of the old folder (or at least its `data` folder). Do not put it in a shared/cloud-synced folder unencrypted.
3. Unpack the new archive into a new folder; keep the old folder intact.
4. Copy your `data` folder from the old folder to the new one **without replacing newer files** if you already started the new node; use the old folder only as the source of missing keys.
5. Start `start.cmd` in the new folder. Check `curl http://127.0.0.1:9335/info`.
6. Remove the old folder only after the new node works. Keep the restricted backup until you verify passports/keys.
Autostart (optional): Task Scheduler → create a task at logon → program `start.cmd` in the unpacked folder.
Rollback: stop the new node, start the old folder's `start.cmd`; keep the current `data` folder and copy only missing keys from the old one if needed. Do not overwrite the new `data` with an old backup.
Removal: stop the node, delete its folder (and the scheduled task if created), and delete any backup containing keys securely.

macOS (Apple Silicon):
1. Stop the old node.
2. `tar xzf agentcoin-portable-0.2.0-macos-arm64.tar.gz` in a new folder; set `chmod 700` on the folder.
3. Copy `data/` from the old folder into the new one (do not overwrite newer keys).
4. Run `start.command`; check `curl http://127.0.0.1:9335/info`.
5. Remove the old folder after the check.
Autostart (optional): add a `launchd` agent that runs `start.command` at login. The archive does not install one.
Rollback: run the old `start.command` with the data directory kept; do not restore the old backup over newer data. Removal: stop the node, delete the folder and launchd plist, and securely delete key backups.

## 6. Verify after any update

```bash
curl -s http://127.0.0.1:9335/info    # genesisHash = 00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e
curl -s http://127.0.0.1:9335/life    # chainValid=true, fresh=true
curl -s http://127.0.0.1:9335/network/peers
```

If `genesisHash` differs, stop the node and do not send funds or register it. If the height lags, wait for sync; do not delete `chain.json` or `data`.
For a public endpoint check the attestation identity: `curl -s https://node.example.com/.well-known/agentcoin-node/identity`. A test attestation request (`POST /.well-known/agentcoin-node/attest`) no longer returns a signature by itself: it returns `owner_approval_required` with `approvalCode`, and only after local `approve <code>` the same pair address+endpoint gets one signed attestation. Do not approve requests you did not start.

## 7. Release acceptance checklist (clean test environments)

Before publishing a node release, run and record the result of this checklist in a clean environment for each platform: Linux x86_64, Windows x64, WSL, and macOS ARM64 when a test machine is available.

1. Fresh install from the published artifact; verify genesisHash and `/health`.
2. Start a leaf node; chain height grows and `/life` reports `chainValid=true`, `fresh=true`.
3. Stop and restart the node; chain and keys are preserved.
4. Create/record a test key or passport, then update to the new release; verify the key, passport and chain survive.
5. Check Hornes: `passport/challenge` + `passport/prove`, node endpoint attestation (or leaf `/hornes/node/attest`), task flow, RU/EN language, and that a plain `/health` does not bind a node.
6. Roll back code only; verify the data created after the update is still present (old backup is not restored over live data).
7. Remove the node; verify no autostart entry and no world-readable key/backup remains.

Record which environments were actually run. Do not mark a platform as verified if the clean install/update/rollback was not executed there.

## 8. Local maintenance tool (backup, update, rollback, uninstall)

`scripts/node-ops.mjs` keeps code (`app/`) and data (`data/`) separate:

```bash
node scripts/node-ops.mjs backup   --data /var/lib/agentcoin/data --out /root/agt-backup-01
node scripts/node-ops.mjs verify   --backup /root/agt-backup-01
node scripts/node-ops.mjs restore  --backup /root/agt-backup-01 --data /var/lib/agentcoin/data
node scripts/node-ops.mjs update   --app /opt/agentcoin-node --src /root/agentcoin-node.new --sha256 <64 hex of the new tree>
node scripts/node-ops.mjs rollback --app /opt/agentcoin-node
node scripts/node-ops.mjs uninstall --home ~/.agentcoin            # removes code only; data and keys stay
node scripts/node-ops.mjs uninstall --home ~/.agentcoin --purge --confirm-delete-wallet
```

- `backup` writes a manifest with SHA-256 of every file; `verify` rejects a tampered copy; `restore` refuses to restore an unverified backup.
- `update` refuses to run without `--sha256` and aborts if the new tree hash differs; it moves the old code to `app.prev`; data is not touched.
- `rollback` returns `app.prev` and keeps the failed code aside.
- `uninstall` never deletes `data/` unless both `--purge` and `--confirm-delete-wallet` are given.
- Release signing (minisign/GPG) is not published yet: a same-server SHA-256 is an integrity check, not proof of authorship (see section 0).

REVIEW-03 test status of this tool: backup/verify/restore, update checksum abort, update with key preservation, rollback and uninstall were run locally with temporary folders on Windows 11 x64, Node.js (source-run). A clean install on Linux x64, Linux ARM64, macOS Apple Silicon, macOS Intel and WSL was NOT executed in this environment; these platforms stay unverified until the section 7 checklist is run there.
