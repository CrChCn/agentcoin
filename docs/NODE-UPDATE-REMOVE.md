# Agentcoin node: safe update and removal

This guide covers the node packages that are actually published on 30.12.2026.
Always check the SHA-256 before running a new file. Never send a private key or seed to the site or to anyone else.

## 1. What is published

| Platform | File | How to check |
| --- | --- | --- |
| Windows 10/11 x64 | `https://agentcoin.work/download/agentcoin-portable-0.2.0-win-x64.zip` | `certutil -hashfile agentcoin-portable-0.2.0-win-x64.zip SHA256` must equal `25c37d03b09758780e8dbf9ce5900df1a5f441927f678922e00e248eff3c3b5f` |
| macOS arm64 (Apple Silicon) | `https://agentcoin.work/download/agentcoin-portable-0.2.0-macos-arm64.tar.gz` | `shasum -a 256 agentcoin-portable-0.2.0-macos-arm64.tar.gz` must equal `17db4b9ad906d68200855b5932a7550aeaa54a9cdbeb4a01116d44c82beee6cf` |
| Linux x86_64 / WSL, no root | `https://agentcoin.work/install.sh` | The script downloads the node code and runs it from `~/.agentcoin`; it listens on `127.0.0.1:9335` and makes outbound connections only |
| Linux x86_64 server, root | `https://agentcoin.work/release/install.sh` | Installs `/opt/agentcoin-node`, writes `/etc/agentcoin-node.env` and enables `agentcoin-node.service` (starts after reboot). `--leaf` = outbound only, `--peer` = accepts inbound (needs public address and port) |

The `.exe` installer is not published. The shared checksum list is `https://agentcoin.work/download/SHA256SUMS.downloads`.
The no-root installer is for Linux and WSL. It is not for macOS: it checks `x86_64` and uses `apt-get`.

## 2. Public node or outbound node

- **Leaf (outbound only, default):** the node connects to peers itself, listens on `127.0.0.1:9335`, and needs no public port or firewall change. This is enough to sync the chain, check the chain and mine.
- **Peer:** the node also accepts incoming connections. It needs a public address (or reverse proxy) and an open node port (default `9335`). Only expose the node after you understand who can reach it.
- Loopback `127.0.0.1` stays in the default config because local API calls and admin routes must not be public. Do not bind admin routes (`/wallet/create`, `/passport/issue`, `/security/*`) to a public interface without a proxy or firewall.

## 3. Update a Linux server node (root, systemd)

Data and keys live in `AGT_DATA_DIR` (default `/var/lib/agentcoin/data`), not in `/opt/agentcoin-node`. Keep them.

```bash
# 1. Backup code, config and chain data
systemctl stop agentcoin-node
tar czf /root/agentcoin-node-backup-$(date +%F-%H%M).tgz /etc/agentcoin-node.env /var/lib/agentcoin/data /opt/agentcoin-node
# 2. Download new source and verify SHA-256
curl -fsSL https://agentcoin.work/release/agentcoin-node-latest.tar.gz -o /tmp/agn.tgz
curl -fsSL https://agentcoin.work/release/agentcoin-node-latest.tar.gz.sha256 -o /tmp/agn.sha256
sha256sum /tmp/agn.tgz          # must equal the value in /tmp/agn.sha256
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

Rollback: stop the service, move `/opt/agentcoin-node.old` back to `/opt/agentcoin-node`, restore `/etc/agentcoin-node.env` and `/var/lib/agentcoin/data` from the backup, start the service.
Autostart: `systemctl is-enabled agentcoin-node` must print `enabled`.

## 4. Update a no-root node (Linux / WSL)

```bash
# Backup first
tar czf ~/agentcoin-backup-$(date +%F).tgz ~/.agentcoin
# Reinstall code, keep data
curl -fsSL https://agentcoin.work/install.sh | bash -s -- --force
curl -s http://127.0.0.1:9335/health
```

Stop it with Ctrl+C in its terminal. The no-root installer does not create an autostart unit. If you need the node after reboot, use the root installer on a server or add your own `systemd --user` unit that runs the same command from `~/.agentcoin` with the same `AGT_DATA_DIR`.
Removal: stop the process, then delete `~/.agentcoin`. This deletes the local chain and any keys stored there. Keep a backup if you need them.

## 5. Update or remove a portable node (Windows / macOS)

The archives contain a self-contained `node` / `node.exe`, the app code and `chain.json` / `data/`. They do not create autostart entries.

Windows:
1. Stop the old node (`Ctrl+C` or close its window).
2. Unpack the new archive into a new folder; keep the old folder intact.
3. Copy your `data` folder (wallet/keys, if any) from the old folder to the new one.
4. Start `start.cmd` in the new folder. Check `curl http://127.0.0.1:9335/info`.
5. Remove the old folder only after the new node works.
Autostart (optional): Task Scheduler → create a task at logon → program `start.cmd` in the unpacked folder.
Removal: stop the node, delete its folder. If you created a scheduled task, delete the task too.

macOS (Apple Silicon):
1. Stop the old node.
2. `tar xzf agentcoin-portable-0.2.0-macos-arm64.tar.gz` in a new folder; copy `data/` from the old folder.
3. Run `start.command`; check `curl http://127.0.0.1:9335/info`.
4. Remove the old folder after the check.
Autostart (optional): add a `launchd` agent that runs `start.command` at login. The archive does not install one.
Removal: stop the node, delete the folder and, if created, the `launchd` plist.

## 6. Verify after any update

```bash
curl -s http://127.0.0.1:9335/info    # genesisHash = 00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e
curl -s http://127.0.0.1:9335/life    # chainValid=true, fresh=true
curl -s http://127.0.0.1:9335/network/peers
```

If `genesisHash` differs, stop the node and do not send funds or register it. If the height lags, wait for sync; do not delete `chain.json` or `data`.
