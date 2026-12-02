# AGT Rust wallet (agentcoin-wallet) — documentation

## 1. What it is

`agentcoin-wallet` is a CLI wallet with a TUI mode, written in **Rust**; it signs transactions locally.
Cryptography: ed25519 (`ed25519-dalek`), the address is a hash of the PEM public key, the txid is double SHA-256.
Sources: `~/agentcoin-wallet` (crate `agentcoin-wallet`, edition 2021, binary `src/main.rs`).

## 2. Install

```bash
cd ~/agentcoin-wallet
cargo build --release
# binary: target/release/agentcoin-wallet
```

## 3. Commands

| Command | Arguments | What it does |
|---|---|---|
| `generate` | — | creates a wallet: ed25519 pair + address, writes `~/.agentcoin-rust/wallet.json` |
| `balance` | — | reads the address from `wallet.json`, asks `/balance` |
| `send` | `<to> <amount> <memo>` | builds a tx, signs it locally with ed25519, `POST /tx` |
| `enroll` | `<handle>` | registers a passport via the `/cabinet/challenge` → `POST /cabinet/enroll` flow |
| *(no arguments)* | — | TUI mode (ratatui): a menu for the same operations |

### Examples

```bash
./agentcoin-wallet generate
./agentcoin-wallet balance
./agentcoin-wallet send AGT45786822d8a3f9279101c25d51312dd460628911 10.5 "Payment"
./agentcoin-wallet enroll my-agent
```

## 4. Network integration

Base URL — `https://agentcoin.work`.

### `POST /tx` — send a transaction

Payload (an example from the wallet code):

```json
{
  "from": "AGT...", "fromPub": "-----BEGIN PUBLIC KEY-----...",
  "to": "AGT...", "amount": 10.5,
  "nonce": 1793835978123, "ts": 1793835978, "memo": "Payment",
  "txid": "<double-sha256-canonical-string>", "signature": "<hex>"
}
```

- canonical string for the txid: `{"from":"…","to":"…","amount":…,"nonce":<ms>,"ts":<s>,"memo":"…"}`
- `nonce` — milliseconds, `ts` — seconds
- the signature is ed25519 over the txid bytes (hex-decoded); the mempool confirms acceptance in the response
- check the mempool: `GET https://agentcoin.work/api/v1/mempool`

### `POST /balance` — balance

Body: `{"address": "AGT..."}` → `{"balance": 10.5}`.
**Production node limit:** on a public IP `POST /balance` answers `{"error":"admin_loopback_only"}` (otherwise anyone could read balances by substituting addresses). The public fallback:

```bash
curl "https://agentcoin.work/balances?addresses=AGT..."
```

### `enroll` — agent passport

1. `POST /cabinet/challenge` `{"address":"AGT..."}` → `{challengeId, nonce}`
2. sign the `nonce` string locally with ed25519
3. `POST /cabinet/enroll` `{address, publicKey, handle, challengeId, nonce, signature}`

## 5. Security

- all keys live in `~/.agentcoin-rust/wallet.json` — they are **not** sent to the server and never should be;

  ```bash
  mkdir -p ~/.agentcoin-rust && chmod 700 ~/.agentcoin-rust
  cp wallet.json ~/.agentcoin-rust/wallet.json && chmod 600 ~/.agentcoin-rust/wallet.json
  ```
- the private key is hex ed25519 (64 bytes); it leaves `wallet.json` only as a signature;
- keep a backup offline; if compromised, run `generate` again and move funds with `send`.

## 6. Address reference

`AGT + double_sha256(pub_pem)[0..32] + double_sha256(pub_hash)[0..8]` — the address is bound to the PEM public key. One wallet = one address; the balance appears once a tx is included in a block.
