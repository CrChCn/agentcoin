# Значок wAGT в кошельках и обменниках

wAGT: `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`, сеть Base (chainId 8453).
Файлы значка: `logo.png` и `trustwallet/base/<адрес>/logo.png` — 256×256, PNG с прозрачным фоном.

Важно: MetaMask не берёт значок из контракта. Он показывает картинку только
для токенов из своего каталога. Свой значок в MetaMask поставить нельзя.

## Что уже работает

- Сайт: `https://agentcoin.work/assets/wagt-logo.png` (отдаёт 200).
- Список токенов: `https://agentcoin.work/tokenlist.json`.
  В Uniswap: Manage token lists → вставить этот адрес → значок появится в обмене.

## Шаг 1. BaseScan (быстро, нужна подпись владельца)

1. Открыть `https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0`.
2. Кнопка «Update Token Info» (или `https://basescan.org/contactus#token-update`).
3. Заполнить:

   - Token Contract Address: `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`
   - Project Name: `Wrapped AGT`
   - Official Website: `https://agentcoin.work/dex.html`
   - Email: адрес владельца
   - Logo: загрузить файл `bridge/token/logo.png`
   - Description: `wAGT is a 1:1 bridged AGT token on Base. 1 wAGT = 1 AGT.` (не более 200 знаков)
   - Contract source: отметить, что проверен (`basescan.org` уже видит исходник шлюза)

4. Подписать сообщение кошельком, который создал контракт. Проверить создателя:

   `curl -s "https://api.basescan.org/api?module=contract&action=getcontractcreation&contractaddresses=0x4B47F96fD107434c5d047abF92373d1Ae26462E0&apikey=YourApiKey"`

   Если создатель не тот кошелёк, что у владельца, BaseScan попросит другой путь
   подтверждения (домен или GitHub). Тогда проще шаг 2.

## Шаг 2. Trust Wallet (главный путь, бесплатно, ждать 2–6 недель)

Каталог Trust Wallet используют Trust Wallet, Rabby, Zerion, Uniswap, 1inch и другие.

1. Форк `https://github.com/trustwallet/assets`.
2. Скопировать папку `trustwallet/base/0x4B47F96fD107434c5d047abF92373d1Ae26462E0`
   в форк по пути `blockchains/base/assets/0x4B47F96fD107434c5d047abF92373d1Ae26462E0`,
   а `info.json` — в ту же папку.
3. Коммит, push, Pull Request в `trustwallet/assets` по их шаблону.
4. В описании PR: адрес, ссылка на сайт, ссылка на пул Uniswap V3
   `0xB311c8A7cfEC8898aCF8E30522338676fB91989f`.

Правила: файл `logo.png` ровно 256×256, прозрачный фон, меньше 100 КБ.
Наш файл подходит: 256×256, прозрачный фон, 34 536 байт.

## Шаг 3. CoinGecko (позже)

Заявка бесплатная, но нужны обороты и ликвидность. Сейчас в пуле 0,0096 ETH —
мало. Подавать после долива ликвидности.

## Проверка

- `curl -sI https://agentcoin.work/assets/wagt-logo.png` → 200, image/png.
- BaseScan: значок у токена и у переводов.
- Uniswap после добавления списка: значок в строке wAGT.
