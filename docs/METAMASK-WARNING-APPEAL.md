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

### 3. Что реально меняет флаги (нужны транзакции и ваше «да»)

- **Концентрация:** перенос резерва на Safe 3 из 5 сам по себе флаг не снимет —
  крупный держатель останется. Снизить долю можно только сжиганием, длительной
  блокировкой или распределением резерва. Это меняет экономику wAGT.
- **Нестабильная цена:** добавить ликвидность в пул WETH/wAGT (например,
  `bridge/scripts/add-liquidity.mjs`). Чем больше денег в пуле, тем меньше
  двигается цена. Нужны WETH и ключ владельца.
- После переноса резерва на Safe и добавления ликвидности подать повторный
  запрос в Blockaid и MetaMask с новыми данными.
