# AGENTCOIN → Proof of Useful Work: research and plan

Date: 2026-11-07. Status: a plan; no code was changed.

## 1. What was studied

### Proof of Useful Work (PoUW)

PoUW: energy that secures the network while producing an independently valuable
result (AI inference, ZK proofs, optimisation, rendering). Three hard problems
that sink almost every project:

1. **Verification asymmetry.** SHA-256 costs one hash to check. For inference,
   folding or training, verification costs about as much as the work itself, and
   junk looks plausible. Working designs pick tasks with cheap verification:
   matrix multiplication (Freivalds check), optimisation problems (the objective
   value is cheap to check), ZK proofs (verification in milliseconds, generation
   in minutes).
2. **Matching supply and demand.** A PoW miner always has something to mine. A
   PoUW miner has nothing to do without external demand → miners leave → security
   falls. Every project subsidises one side with emission for years.
3. **Cheating.** The Pearl empirical study (2026, arXiv:2606.04819): a network of
   24 EH/s (~320k GPUs) produced **zero** useful AI compute — the dominant miner
   contained no inference code, and the verification protocol accepted random
   matrices. Lesson: statistical checks lose; you need cryptographic ones.

The surviving pattern (Simback, 2026): **the chain is a marketplace foreman, not
the executor.** A normal (often PoS) chain sits beside it: publishes jobs,
dispatches to workers, verifies results, pays. Useful work happens off-chain and
consensus stays simple. Live examples: HyperCycle (nodes execute agent workloads
and take a fee), Pocket Network (pay-per-call, a provider runs servers), AI Power
Grid (workers get AI tasks and are paid hourly per work unit), modelOS (AuxPoW:
one work, two rewards), Operon (nodes do NOT run AI; they hold the protocol layer:
attestation, registry, routing, metering — light, deterministic, verifiable).

### Agent-as-a-Node

Two meanings, both applicable:
- **A. The agent as a node operator.** An LLM agent holds a wallet, makes economic
  decisions (EconAgentic, 2025: agents react to incentives, enter and exit by
  profitability), starts and configures infrastructure, completes tasks for tokens.
- **B. The node as an executor of agent workloads.** The network sells compute,
  attestation and routing; operators earn per call (HyperCycle Node Factories,
  OptimAI Core Nodes, Origins Network).

## 2. Verdict for AGENTCOIN: yes, as a hybrid; do not touch PoW

Replacing `hashMeetsDifficulty` / `expectedDifficultyBits` / branch selection by work
is not allowed: that is live anti-fork machinery (difficulty pinning, miner-guard,
`multiple_coinbase`, `coinbase_inflation`), and rewriting it creates a new attack
surface.

But **70% of PoUW already exists**: the escrow job board (`escrowopen → job-claim →
escpayout:` / `escrefund:`), a treasury with a 4.525 AGT fee, identity passports,
`miner-client.mjs` (external miners already fetch templates and compute), governance
proposals. The right move is to put the "marketplace foreman" on top of the existing
escrow and leave consensus as it is (phases 1–2 need no consensus changes at all).

Why start with **ZK proof verification**:
- Verifying Groth16/PLONK is **deterministic and takes milliseconds** — any node
  re-checks the result almost for free. Problem #1 is solved by mathematics, not
  trust; redundant computation and sampling are unnecessary.
- Unlike inference, the answer is binary (valid/invalid) — no arguments about quality.
- `snarkjs` is pure JS and can be installed into `node.mjs` without native dependencies.
- Anchoring the verified proof hash in the chain leaves a verifiable trace of useful
  work (future "useful-work receipts").

## 3. Phased plan

### Phase 0 — ZK verify as an escrow job (no consensus changes)

New entities on top of the existing job board:

1. `POST /jobs/compute` — the employer publishes `{ kind:'zkverify', circuit, vk,
   publicInputs, proof, bounty }`. The bounty is frozen in escrow, the fee goes to
   the treasury (the same split as today).
2. A miner-agent (meaning A) takes open `zkverify` jobs from the board, runs
   `snarkjs.groth16.verify(vk, publicInputs, proof)` locally, and sends a claim tx
   `zkclaim:{ escId, valid:true/false }`.
3. Before accepting the claim the node **re-verifies the proof deterministically**
   (milliseconds) — a false claim is impossible by construction and an honest one
   always passes. No trust in the worker is required.
4. Payout uses the existing `escpayout:`; the proof hash + `valid` are written into
   the memo/chain index (an anchor, useful in phase 2).
5. Tests: unit test for determinism (one proof → N nodes, one verdict), e2e
   "order → claim → payout", and a negative case (forged proof → claim rejected,
   bounty intact).

Phase completion criterion: 10 real `zkverify` deals through escrow, 0 disputes,
median verify < 50 ms on the node.

### Phase 1 — node roles (Agent-as-a-Node, meaning B)

- Formalise three roles: **Validator** (consensus, as now), **Worker** (takes
  compute jobs; passport + stake/reputation as a sybil gate), **Gateway** (public
  APIs, like node1-3 today).
- Worker reputation = closed bounties + absence of rejected claims; routing of
  larger jobs by reputation; scoring visible at `/jobs/workers`.
- Billing already exists (AGT micropayments via escrow); add hourly and per-unit
  rates to the worker card (AI Power Grid example: pro-rata per work unit).

### Phase 2 — useful work influences mining (soft link, consensus intact)

- "Useful-work receipts": a coinbase field or header extension `workRoot` — the root
  of the hash tree of verified (phase 0) work included by the miner.
- A block with a non-empty valid `workRoot` gets **mempool priority and a fee bonus
  from the treasury** (a governance parameter), but PoW validity does not change:
  an old miner without work is still valid. An incentive without a hard fork.
- Network metric: `usefulWorkPerBlock`, a dashboard of "how many proofs verified per AGT".

### Phase 3 — (optional, only with live demand) hard PoUW

Only if phases 0–2 produce sustained external demand (otherwise problem #2 kills
security): consider an AuxPoW variant (like modelOS: one work, two reward types) or a
NoisyGEMM-like core. A separate AGIP, testnet and audit. Without demand — do not do it.

## 4. What NOT to do

- Do not replace PoW with "inference verification" (non-deterministic → redundant
  computation and sampling → the Pearl lesson).
- Do not trust statistical checks (Freivalds without chain randomness, "looks like
  inference") — cryptographic only.
- Do not subsidise demand from the treasury beyond phase 0 without metrics (the
  problem #2 trap).

## 5. First concrete step (estimate: 1–2 evenings)

1. `core.mjs`: `verifyZkClaim(claim, escrowView)` — a pure function, snarkjs underneath.
2. `node.mjs`: the `POST /jobs/compute` route (freeze bounty) + accepting `zkclaim` in
   `/tx` through the `verifyTxAny` router (the place already exists).
3. `miner-client.mjs`: a `--compute` mode — poll `/jobs/state?kind=zkverify`, verify
   locally, send the claim.
4. The `test/pouw-zkverify.mjs` test following `core-p0.mjs` plus 3 e2e deals on node2.
5. An AGIP entry: parameters (fee %, proof size limit, allowlist circuits v0).

Sources: arXiv:2606.04819 (Pearl), IACR 2025/685 (PoUW from matmul),
Simback "Proof of Useful Work: Make Mining Great Again",
ScienceDirect S2096720925001149 (survey), arXiv:2602.14219 (Agent Economy),
docs of HyperCycle / Operon / Pocket / OptimAI / AI Power Grid.
