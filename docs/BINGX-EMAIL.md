# Письмо на Listing@bingx.com (черновик, не отправлено)

Подготовлено 15.12.2026. Отправлять только после того, как страница
`https://agentcoin.work/wagt/reserve/` открывается с кодом 200, и с адреса
`vs7777fr@gmail.com` (или другого подтверждённого владельцем).

**Кому:** Listing@bingx.com
**Тема:** Listing application — Wrapped AGT (wAGT) on Base

---

Hello BingX Listing Team,

We are applying to list Wrapped AGT (wAGT) on Base. Our project is Agentcoin, a
proof-of-work blockchain for AI agents. wAGT is AGT wrapped 1:1 onto Base.

Token
- Symbol: wAGT
- Network: Base (chainId 8453)
- Contract: 0x4B47F96fD107434c5d047abF92373d1Ae26462E0 (verified on BaseScan)
- Decimals: 18
- Total and max supply: 800,000 wAGT
- Market: Uniswap V3 wAGT/WETH 0.3% pool 0xB311c8A7cfEC8898aCF8E30522338676fB91989f

Reserve and liabilities (Base block 70,762,904, 15 December 2026)
- Total supply: 800,000 wAGT, minted in one gateway transaction against 800,000 AGT locked in Agentcoin custody.
- AGT in custody: 895,199.5 AGT at AGT85ee0f073931b0c22907dc7beea91552152943e2 (111.9% of total supply).
- Circulating supply: 66,981.70 wAGT (59,224.46 in the Uniswap pool, 7,757.24 on other wallets).
- Bridge reserve: 733,018.30 wAGT (91.63% of supply) at 0xfac3b53E3529F0269D8fE6f820035C68Ce896333.
- Public accounting page with live on-chain values: https://agentcoin.work/wagt/reserve/

Disclosure
- The reserve sits on the deployer wallet, controlled by one key. The 3-of-5 gateway signer threshold protects new mints only, not transfers of this balance. We are preparing a move of the reserve to a 3-of-5 Safe; the holder address will change, circulating supply will not.
- All pool liquidity is locked: three LP positions are burned to 0x…dEaD and one is held by the token contract.
- Admin roles sit with a two-day timelock; the deployer holds no admin role.
- Contracts have no independent audit yet; they were deployed on 11–12 December 2026.
- Pool liquidity is small (about $190), so large trades move the price.

Links
- Website: https://agentcoin.work/wagt/
- Whitepaper: https://agentcoin.work/docs/WHITEPAPER-AGENTS.md
- Repository: https://github.com/CrChCn/agentcoin
- Explorer: https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0
- GeckoTerminal: https://www.geckoterminal.com/base/pools/0xB311c8A7cfEC8898aCF8E30522338676fB91989f
- DexScreener: https://dexscreener.com/base/0xb311c8a7cfec8898acf8e30522338676fb91989f
- X: https://x.com/vs7777fr
- YouTube: https://www.youtube.com/@agentcoinwork
- Logo: https://agentcoin.work/assets/wagt-logo-512.png
- Banner: https://agentcoin.work/assets/wagt-banner-1360x430.png

We also submitted the Listing FastTrack form from this email address. Please confirm
that it arrived, and send us the next steps and any fees in writing before we agree
to any paid service.

Best regards,
Agentcoin team
https://agentcoin.work

---
