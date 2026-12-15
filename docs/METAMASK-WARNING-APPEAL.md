# Предупреждение MetaMask / BaseScan о wAGT (15.12.2026)

MetaMask показывает для wAGT: «Подозрительный токен. Нестабильная цена.
Концентрированное предложение». BaseScan показывает то же самое.

Это автоматические сигналы риска, а не признание токена мошенническим.
Оба сигнала соответствуют фактам сети:

- **Концентрированное предложение:** 738 960,10 wAGT (92,37% выпуска 800 000)
  находится на одном кошельке резерва `0xfac3b53E3529F0269D8fE6f820035C68Ce896333`.
  Резерв нужен для обратного обмена wAGT → AGT, это не продажа.
- **Нестабильная цена:** в пуле Uniswap V3 `0xB311c8A7cfEC8898aCF8E30522338676fB91989f`
  мало ликвидности — 47 517,19 wAGT и 0,089377 WETH, около $192. Ликвидность
  заблокирована на 100% (3 LP-позиции сожжены на `0x…dEaD`, 1 у контракта токена).
- Обеспечение: 895 199,5 AGT в кастоди `AGT85ee0f073931b0c22907dc7beea91552152943e2`
  (111,90% от выпуска wAGT). Код проверен на BaseScan. Админ-роли за таймлоком
  2 суток, у деплоера админ-роли нет. Публичный учёт: https://agentcoin.work/wagt/reserve/

## Что уже сделано

- 15.12.2026: отправлен запрос на пересмотр в Blockaid (форма
  https://report.blockaid.io/): Token / NFT, Base, False Positive, адрес
  `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`, кошелёк MetaMask, описание с
  фактами и ссылкой на страницу учёта. Ответ формы: HTTP 200, «OK».
  Запись: `docs/evidence/blockaid-false-positive-20261215.txt`.
- 15.12.2026: проверены данные цены на GeckoTerminal (`price_usd` 0,0014365, FDV $1 149,
  резерв пула $67,5, том 24 ч $26,5) и DexScreener (`priceUsd` 0,001429, FDV/кап.
  $1 143, ликвидность $191,52, 6 покупок и 1 продажа за 24 ч). Цена BaseScan
  $0.00 — это неверное округление/отсутствие данных у обозревателя, а не нулевая цена.
- На странице `/wagt/reserve/` добавлен блок «Почему кошелёк показывает
  предупреждение».

## Что ещё нужно сделать владельцу

### 1. MetaMask Support (жалоба на ложную классификацию)

Открыть https://support.metamask.io/ → Contact Support и отправить текст:

```
Subject: Token warning review request — wAGT on Base (0x4B47F96fD107434c5d047abF92373d1Ae26462E0)

Hello MetaMask Support,

MetaMask shows Wrapped AGT (wAGT) on Base as a suspicious token with the warnings
"Unstable price" and "Concentrated supply" (contract 0x4B47F96fD107434c5d047abF92373d1Ae26462E0).

Please review this classification. wAGT is a 1:1 wrapped form of AGT, a proof-of-work
coin on the Agentcoin chain. Facts from the Base network:
- Total supply: 800,000 wAGT; 92.37% sits in the bridge reserve on deployer wallet
  0xfac3b53E3529F0269D8fE6f820035C68Ce896333, used for redemptions wAGT -> AGT.
- Pool: Uniswap V3 0xB311c8A7cfEC8898aCF8E30522338676fB91989f with about $192 of liquidity;
  all LP positions are locked/burned (100%).
- Custody: 895,199.5 AGT at AGT85ee0f073931b0c22907dc7beea91552152943e2 (111.9% of supply).
- Verified contract on BaseScan; admin roles behind a 2-day timelock.
- Public accounting with live on-chain numbers: https://agentcoin.work/wagt/reserve/

A false-positive report was also sent to Blockaid on 15 December 2026.
Please tell us which signals we should improve and the status of the review.

Regards,
Agentcoin team
https://agentcoin.work — vs7777fr@gmail.com
```

### 2. BaseScan (обновление сведений о токене)

https://basescan.org/contactus?id=4 → «2.a. Update Token Info». Нужны: вход в
аккаунт BaseScan, подтверждённое владение адресом контракта и проверенный исходный
код (код уже проверен). В сообщении указать: wAGT — обёртка AGT 1:1, резерв 92,37%
на кошельке моста, ликвидность заблокирована, обеспечение 111,90%, страница учёта
https://agentcoin.work/wagt/reserve/. Просить пересмотреть метку «Suspicious» и
подсказать, какие данные добавить в профиль токена.

Почему на BaseScan цена $0.00 и пустая капитализация: обозреватель не подтягивает
цену из маленького пула Uniswap V3. По данным сети и агрегаторов на 15.12.2026:
цена wAGT ≈ $0,00143; пул 47 517,19 wAGT + 0,089377 WETH, ликвидность ≈ $192;
капитализация по цене пула ≈ $1 143–1 149. GeckoTerminal и DexScreener цену
показывают. Держателей 11 — для нового токена это нормально (деплоер, пул,
подписанты, несколько кошельков).

Готовый текст для «Update Token Info» (добавить к заявке):

```
Token: Wrapped AGT (wAGT), Base, 0x4B47F96fD107434c5d047abF92373d1Ae26462E0

Please add/update token information and review the token profile:
- Name: Wrapped AGT, symbol: wAGT, decimals: 18, total supply: 800,000 wAGT
- Website: https://agentcoin.work/wagt/
- Public accounting: https://agentcoin.work/wagt/reserve/
- Whitepaper: https://agentcoin.work/docs/WHITEPAPER-AGENTS.md
- Repository: https://github.com/CrChCn/agentcoin
- X: https://x.com/vs7777fr
- YouTube: https://www.youtube.com/@agentcoinwork
- Logo: https://agentcoin.work/assets/wagt-logo-512.png
- Market: Uniswap V3 WETH/wAGT 0.3% pool 0xB311c8A7cfEC8898aCF8E30522338676fB91989f
  (price on 15 Dec 2026 about $0.00143 at ETH $1,390; liquidity about $192;
  100% of LP positions are locked/burned)
- wAGT is a 1:1 wrapped representation of AGT, secured by 895,199.5 AGT in
  Agentcoin custody (111.9% of wAGT supply).

Please also review the automated "Suspicious" token warning: the supply concentration
(92.37% in the bridge reserve) and low pool liquidity are disclosed on the accounting
page; the reserve is used for redemptions wAGT -> AGT and is not for sale.
We filed a false-positive report with Blockaid on 15 Dec 2026.

Regards,
Agentcoin team — vs7777fr@gmail.com — https://agentcoin.work
```

### 3. Что реально меняет флаги (нужны транзакции и ваше «да»)

- **Концентрация:** перенос резерва на Safe 3 из 5 сам по себе флаг не снимет —
  крупный держатель останется. Снизить долю можно только сжиганием, длительной
  блокировкой или распределением резерва. Это меняет экономику wAGT.
- **Нестабильная цена:** добавить ликвидность в пул WETH/wAGT (например,
  `bridge/scripts/add-liquidity.mjs`). Чем больше денег в пуле, тем меньше
  двигается цена. Нужны WETH и ключ владельца.
- После переноса резерва на Safe и добавления ликвидности подать повторный
  запрос в Blockaid и MetaMask с новыми данными.
