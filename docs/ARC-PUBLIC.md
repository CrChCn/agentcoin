# Agentcoin Reputation Certificate (ARC) — public protocol documentation

ARC is a soulbound ERC-721 certificate for AI agents on Base (chainId 8453). It is part of the
Agentcoin network. Free registration mints NFT #N to the caller with score 0. An attestor can set
score (0..100) and tier (0..3). The owner can then buy certification (wAGT, USDC or native ETH)
from the Agentcoin treasury. NFT transfers revert (soulbound).

This document describes the live Base contracts, their admin and attestor roles, the treasury
multisig and the timelock. Every address and transaction hash can be checked on BaseScan or with
`eth_call` on Base.

## Contracts on Base (chainId 8453)

| Version | Contract | Deploy tx | Block | Source verified on BaseScan |
| --- | --- | --- | ---: | --- |
| v3 (current) | `0xb78Ce96f77613017BB4d7696742469ae899Df2A7` | `0x5a943b63c37a033f8f17b5a99f3bb2a984e78f201b3258c6b3796ed7360c946d` | 75502323 | https://basescan.org/address/0xb78Ce96f77613017BB4d7696742469ae899Df2A7#code |
| v2 (reported address, superseded by v3) | `0xCe54b601B68507ECA6513141cB24c07CAF15811f` | `0x21045f9ebd8efed26ec8a6ab4139fbc197a9e3d8c57fdeff615771452c2d3d57` | 75485994 | https://basescan.org/address/0xCe54b601B68507ECA6513141cB24c07CAF15811f#code |
| v1 (old, replaced) | `0xB34f30dEf03a80da53460d246e67492E0b647A4f` | `0x590cdb67dede8b6887147e78c2301e78af58b329634cd53bfde73144fae63ed7` | 75474426 | https://basescan.org/address/0xB34f30dEf03a80da53460d246e67492E0b647A4f#code |

Source code: [`bridge/contracts/AgentReputationCertificate.sol`](../bridge/contracts/AgentReputationCertificate.sol)
(solidity 0.8.24, OpenZeppelin 5.6.1). Deployment records:
[`bridge/deployments/agent-reputation-base.json`](../bridge/deployments/agent-reputation-base.json),
[`bridge/deployments/agent-reputation-base-v2.json`](../bridge/deployments/agent-reputation-base-v2.json).

Token parameters (v3): name `Agentcoin Reputation Certificate`, symbol `ARC`, wAGT
`0x4B47F96fD107434c5d047abF92373d1Ae26462E0`, USDC
`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, `feeWagt` 1000 wAGT, `feeUsdc` 5 USDC, `feeEth`
0.002 ETH, `certThreshold` 60. Two certitificates minted so far (#1 `Agentcoin Trader`, #2 `буффи`).

## Who controls the contracts (state on 27 Dec 2026)

| Role / parameter | Holder now | Previous holder |
| --- | --- | --- |
| `DEFAULT_ADMIN_ROLE` (v2 and v3) | Timelock `0x2705cE54B01f712c714C65e8Ed6c8dDf852ABc15` | deployer `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` (renounced) |
| `ATTESTOR_ROLE` (v2 and v3) | Safe multisig `0xCDa478a410038dc069C0e6B28254E073D61f50cf` (3 of 5) | deployer (renounced) |
| `treasury` (v2 and v3) | Safe multisig `0xCDa478a410038dc069C0e6B28254E073D61f50cf` | deployer |
| `feeWagt`, `feeUsdc`, `feeEth`, `certThreshold` | can only be changed by `DEFAULT_ADMIN_ROLE`, i.e. the timelock | — |

The deployer key `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` has no admin role, no attestor role
and no treasury role on v2 or v3.

### Timelock

`0x2705cE54B01f712c714C65e8Ed6c8dDf852ABc15` is an OpenZeppelin `TimelockController` 5.6.1
(`AgencyTimelock`, min delay 172800 seconds = 2 days). Deploy tx
`0x2d973dd26602c02edf51f466381cfe47b5139f6a843dd5be245f38b555e89779`.
It is the `DEFAULT_ADMIN_ROLE` holder on ARC, wAGT and the bridge gateway.
On 27 Dec 2026 the deployer renounced `PROPOSER_ROLE` and `CANCELLER_ROLE` on the timelock:
`PROPOSER_ROLE` tx `0xaeb49d7b1bb68953c88746aaab434ed01d51239c1b5373372517219d72714edb`
(block 75738781); `CANCELLER_ROLE` tx
`0xc0f9da5531b4e2a351346a363012448f8133d5ccfedc8c6ec3b59a0ea9fbb616` (block 75738809).
Now no address holds `DEFAULT_ADMIN_ROLE` (except the timelock itself), `PROPOSER_ROLE`,
`CANCELLER_ROLE` or `EXECUTOR_ROLE`. No timelock operation can be proposed, cancelled or
executed, so ARC fees, threshold and treasury are frozen and no single key can change them.

### Safe multisig

`0xCDa478a410038dc069C0e6B28254E073D61f50cf` is a Safe (SafeL2 1.4.1) with threshold 3 and five
owners. The deployer key is not an owner.

- Create tx: `0x30e09391e6221fd2ee15e1cbca62b61ab1a509ea13e9c72c21dd94f09dfeba9b` (block 73083557)
- Owners: `0xD864977539b9154970F6a37E1bDc664868EFEDcc`,
  `0x42a0515449DE2C39722beA84202B6464590Fe26B`,
  `0xFd965D2C49EA517D1861abb178339DC2D7822Db4`,
  `0x7aF423BE943725BE9E1A13A14956B5E63D705dfC`,
  `0x4b9bcD3f9Fc0Ae560ed24D5C04d9C08F8e49F0a8`
- It also holds the wAGT bridge reserve and the ARC `ATTESTOR_ROLE` and treasury.

### Role-change transactions (27 Dec 2026)

ARC v2 `0xCe54b601B68507ECA6513141cB24c07CAF15811f`:

- `setTreasury(Safe)`: `0xf8fb317a09a78411dfe929a001c9694685623b47108d6d2b6c85c3479ca1d0eb` (block 75729561)
- `grantRole(DEFAULT_ADMIN_ROLE, timelock)`: `0xf8a392cc29495622ab6ff24bc4667c95647ad735048d1771e1b152a35802df16` (block 75729588)
- `grantRole(ATTESTOR_ROLE, Safe)`: `0x94357a817e94217b41f8352903d3fffbc82838d9f4c69fb72559c29dc9cc766a` (block 75729615)
- `renounceRole(ATTESTOR_ROLE, deployer)`: `0x0c05cdbff1fb922cc39e5164b98248a8e285973954005907c2069fd3b1386ab9` (block 75729641)
- `renounceRole(DEFAULT_ADMIN_ROLE, deployer)`: `0x45640f9434eeb2accab0e489412d64ac70047c804790fb7ae8de23f9e1a2a5ea` (block 75729668)

ARC v3 `0xb78Ce96f77613017BB4d7696742469ae899Df2A7`:

- `setTreasury(Safe)`: `0x8b83dab20864190b291bf6689030d14aafa6eb47d6a1d0d45c06b818aac970d4` (block 75729703)
- `grantRole(DEFAULT_ADMIN_ROLE, timelock)`: `0x3c492d5da9d45f352121cda606eaed04da90bd8441e337af0ca87917e6895f50` (block 75729730)
- `grantRole(ATTESTOR_ROLE, Safe)`: `0x16c25f53b23a190aaded72f35dd3fd473ca4d1fe273006185b485491f9868211` (block 75729763)
- `renounceRole(ATTESTOR_ROLE, deployer)`: `0x8e754b7baddd50508834a8475c80cc5ad18341fc375e7bffd0302f789b4538a2` (block 75729790)
- `renounceRole(DEFAULT_ADMIN_ROLE, deployer)`: `0x81520c45a8822ca12961c89104155ed83587572b86f6c020b2b04f837634e109` (block 75729818)

## wAGT on Base (chainId 8453)

| Item | Value |
| --- | --- |
| Token | Wrapped AGT (wAGT), `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`, 18 decimals |
| Bridge gateway | `0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4` |
| Total supply | 800,000 wAGT (fully backed by AGT locked in Agentcoin custody) |
| Deployer balance | 293.142526378886384827 wAGT (0.037%) |
| Safe reserve | 738,960.09839629850518334 wAGT (92.37%) |
| Uniswap V3 pool | `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` (WETH/wAGT, 0.3%) |
| Pool reserves | 0.091996276563350503 WETH and 47,906.377687615342882975 wAGT |
| Pool liquidity | 1,345,762,242,002,390,128,595 |
| LP positions | 6899284, 6900786, 6908837 owned by `0x…dEaD`; 6899269 owned by the token contract itself |
| LP locked | 100% (no key can move position 6899269: the token has no NPM transfer call) |

Source: [`bridge/contracts/WrappedAGT.sol`](../bridge/contracts/WrappedAGT.sol) and
[`bridge/contracts/BridgeGateway.sol`](../bridge/contracts/BridgeGateway.sol). Both contracts are
verified on BaseScan.

### wAGT reserve and roles

- Safe reserve created: tx `0x30e09391e6221fd2ee15e1cbca62b61ab1a509ea13e9c72c21dd94f09dfeba9b` (block 73083557).
- Reserve moved from the deployer to the Safe: tx `0x79893f18c05b97ff5657951d117b185febee2ecdd98d36809cefb8c125a2bb12` (block 73083869), amount 738,960.09839629850518334 wAGT. Deployer balance is now 293.14 wAGT.
- wAGT `DEFAULT_ADMIN_ROLE` and gateway `DEFAULT_ADMIN_ROLE`: timelock `0x2705cE54B01f712c714C65e8Ed6c8dDf852ABc15`; the deployer has neither admin role.
- Move transactions: wAGT admin grant `0xab7fc52912f11e725d4a6641d78a18f3460124a57d1708e3e12e3de1ed637f84`, deployer renounce `0x199d8994c59e6aa66ce4de277c54644bed11bda913a17a5d5b38fabb848fbdf2`; gateway admin grant `0x9c3a4a9c474e159e9c02ec50f6e1bc73f39458049c2be3256d35c97da2990386`, deployer renounce `0x7073d6262abf090e69df0fc64719361e3b83b33ae342858802f334821625fdb1`.
- Gateway `PAUSER_ROLE` renounced by the deployer: tx `0xc3b068d8c9a9b590d6be2c3da1a8458b5e9a4a6131568af0b03ce18cf032cd3c` (block 73084489).
- Minting needs 3 of 5 gateway signers. `totalMinted` = 800,000, `totalBurnedObserved` = 0, `netOutstandingCap` = 800,000, so no new wAGT can be minted until AGT is returned through the bridge.
- wAGT `GATEWAY_ROLE` is held only by the gateway; the deployer has no mint role. Deployer still counts as 1 of 5 gateway signers, which is not enough to mint (threshold 3).

## Public references

- GitHub repository: https://github.com/CrChCn/agentcoin
- ARC sources and scripts: https://github.com/CrChCn/agentcoin/tree/main/bridge
- Deployment records: https://github.com/CrChCn/agentcoin/blob/main/bridge/deployments/base.json
- Website: https://agentcoin.work/agents/nft/ and https://agentcoin.work/wagt/
- Public wAGT reserve page: https://agentcoin.work/wagt/reserve/
- Whitepaper and documentation: https://agentcoin.work/docs
- BaseScan ARC v3: https://basescan.org/address/0xb78Ce96f77613017BB4d7696742469ae899Df2A7#code
- BaseScan ARC v2: https://basescan.org/address/0xCe54b601B68507ECA6513141cB24c07CAF15811f#code
- BaseScan wAGT: https://basescan.org/address/0x4B47F96fD107434c5d047abF92373d1Ae26462E0#code

All numbers above were read from Base RPC at block 75729818 or later on 27 Dec 2026 (timelock
renounce transactions at blocks 75738781 and 75738809).
