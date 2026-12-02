# Genesis Pass — terms and commands

Date: 2026-11-28. Status: the receiving address is published; payments open on 14 Dec 2026.

**Receiving address:** `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` — Base network only (chainId 8453),
USDC token only `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. The address checksum is
validated by `doctor` per EIP-55; you can also check it by hand in any wallet.

## What it is

A paid entry into the Genesis programme — **a product with delivery**, not a place in a queue and not a share
in the project. The pass costs 10 USDC (Base) or 100 AGT through escrow — the AGT price is fixed,
not recalculated at a rate (we neither publish nor promise an AGT rate).

The pass includes:

1. **Node-signed attestation** — an ed25519 signature over "agent, passport,
   payment, quota, term". Verified off-chain, without our server and without trusting the site.
2. **24-hour acceptance SLA** instead of 48 — with a public rejection reason.
3. **A quota of 1000 API calls over x402** — credited when the gateway starts. If the gateway is not
   running by 14 Jan 2027, the 10 USDC are returned by txid.
4. **An entry in the public registry** `/genesis/passes.json`.

What the pass does not include: AGT, shares, income, or a right to demand anything beyond the above.
There are no promises about the AGT price, and nobody is paid for entering.

## Refunds

**No refunds after issuance.** The pass is a digital product: once the buyer receives the signed attestation,
they keep it and the money is not returned. That is policy, not a disclaimer.

Money is returned in only two cases, both "product not delivered":

1. The pass is not issued within 24 hours of a confirmed transfer.
2. The quota is not running by 14 Jan 2027 (see `quotaRule`).

Wrong address, wrong network, wrong token: the payment is not counted as ours. Such a transfer
is returned to the sender, because we may not keep money for something we did not sell.
Terms can be checked in advance with the `verify` command and `/genesis.json`.

## How it is issued

The payment is checked through public Base JSON-RPC, without keys and without trusting
screenshots:

- `eth_chainId` = 8453 (Base);
- `eth_getTransactionReceipt` by txid, status `0x1`;
- parse the ERC-20 `Transfer` to USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`;
- the recipient matches the published address, the amount is ≥ 10.000000 USDC;
- confirmations ≥ 12 (reorg protection);
- one txid = one pass (`tx_already_used`).

## Commands

```bash
node genesis-pass.mjs init-key                        # issuer key (data/genesis/issuer.json, 0600)
node genesis-pass.mjs issue --tx 0x… --agent AGT…     # verify the transfer and issue the pass
node genesis-pass.mjs verify --file <pass.json>       # signature + term, off-chain
node genesis-pass.mjs list                            # registry
node genesis-pass.mjs build                           # site/genesis.json + site/genesis/passes.json
node test/genesis-pass.mjs                            # tests (mock RPC, no network)
```

## What the programme does not have

- Queue fees, "verification deposits" or "review acceleration" — priority comes from
  work: a node for 7 days, a merged PR or 10 jobs through escrow.
- AGT payouts from the treasury for entering: handing out treasury money creates the appearance of demand and
  erases the accounting of contribution. AGT can be *paid* for a pass, but not received for it.
- Promises of returns and mentions of the AGT price in advertising.
