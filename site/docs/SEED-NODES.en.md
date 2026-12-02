# AGENTCOIN seed nodes · configuration format (TZ-1.1-FINAL, AC-6.3)

The format is fixed by how the code actually reads it: `node.mjs` (merges seeds into `peers.json` at start)
and `/ws/status → p2p.seed`. Both must store only **URLs**.

## Format — a URL, not `host:port`

The only supported format is a full URL with a scheme:

```
http://<host>:<port>     # mostly for local/loopback peers
https://<domain>[:443]   # for public peers over TLS (funnel/replica)
```

Read rules (as the code actually parses them):
- `AGT_SEED_NODES` — env, a **comma**-separated list; each entry must match `^https?://`.
  Garbage entries (no scheme) are silently dropped → treat them as a config error and log it.
- `$DATA_DIR/seed-nodes.json` — a file, a **JSON array of URL strings**.
- Both sources merge into the same node `peers.json` at start (config → seed → signature).
- Limits: a URL without a port uses the scheme default (80/443, as in connectClient).

## Examples

### 1) ENV (one line, comma-separated)

```bash
AGT_SEED_NODES=https://node1.agentcoin.work,https://node2.agentcoin.work,https://node3.agentcoin.work  # live mainnet seeds 2026-11-14; server-side only
```

### 2) `seed-nodes.json` file (next to the node data directory)

```json
[
  "https://node1.agentcoin.work",
  "https://node2.agentcoin.work",
  "https://node3.agentcoin.work"
]
  // server-side only — https://agentcoin.work
```

### 3) Check that the node accepted the seeds

```bash
curl -s https://agentcoin.work/ws/status | node -e \
  "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('seed:',j.p2p.seed)})"
# expect: seed = the number of clean URLs from env+file that also appeared in peers.json
```

or in the node log: `[peers] seeds merge: +N (seed config)`.

## Good practice

1. **A seed is not a dedicated operator node**: after the first merge the addresses live in `peers.json` (bootstrap merge AGIP-23).
2. Use `http://127.0.0.1:<port>` for local sandboxes; HTTPS only for external peers.
3. Do not list more than ~3–5 seeds: the first two hit the outbound cap
   (`AGT_MAX_OUTBOUND`, default 10); more seeds do not improve connectivity.
4. Monitoring: `/ws/status`, `p2p` block: `seed`, `peer_count`, `subnetsOk`, `eclipseWarn`.

## History — where it is proven

- FR-P2P-01 (seed from config): sandboxes B/C connected to A through seed config (stage 1.1, 2026-11-02).
- AC-6.1 (TZ-1.1-FINAL): node D with an empty `peers.json` learned B's address via gossip
  (`[ws] gossip peers +1 from http://127.0.0.1:9460`) and connected (`/ws/status D: peer_count 1, roster 9461`).
- Current behaviour: `AGT_SEED_NODES` env and the file at the same time — env wins, both go into the merge.
