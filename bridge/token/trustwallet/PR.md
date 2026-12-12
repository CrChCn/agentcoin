# Заявка в каталог Trust Wallet (wAGT на Base)

Папка `blockchains/` здесь повторяет путь в репозитории `trustwallet/assets`.
Значок `logo.png` уже лежит в папке токена. Адрес проверен: контрольный регистр
совпадает с EIP-55 (`node tools/verify-eip55.mjs 0x4B47…62E0`).

## Перед подачей — важное правило

Trust Wallet не принимает совсем новые токены: «brand new tokens are not accepted,
the projects have to be sound, with information available, and non-minimal circulation».
Сейчас у wAGT мало держателей и в пуле всего 0,0096 ETH. Заявку могут отклонить.
Сначала лучше долить ликвидность и набрать обороты.

Два пути подачи:

1. **Приложение Assets** — `https://assets.trustwallet.com` (нужен вход через GitHub).
   Это их рекомендуемый путь для новых токенов. Загрузить логотип и данные формы.
2. **Pull Request** — скрипт `make-pr.sh` ниже.

## Путь 1: приложение Assets

1. Открыть `https://assets.trustwallet.com`, войти через GitHub.
2. «Add asset» → сеть Base → адрес `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`.
3. Загрузить `logo.png` из папки токена.
4. Заполнить поля так же, как в `info.json` рядом.
5. Отправить. Дальше ждать проверки.

## Путь 2: Pull Request

1. Сделать форк: открыть `https://github.com/trustwallet/assets` → Fork.
2. Запустить скрипт (подставь свой логин GitHub):

   ```bash
   cd agentcoin/bridge/token/trustwallet
   ./make-pr.sh твой-логин
   ```

   Скрипт склонирует твой форк, скопирует папку токена, сделает ветку и push.
   В конце он печатает ссылку «Create pull request».

3. Открыть напечатанную ссылку и вставить заголовок и текст ниже.

### Заголовок

```
Add Wrapped AGT (wAGT) on Base
```

### Текст

```
Adds Wrapped AGT (wAGT) on Base.

Token: 0x4B47F96fD107434c5d047abF92373d1Ae26462E0
Symbol: wAGT, decimals: 18
Website: https://agentcoin.work/dex.html
Explorer: https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0
Logo: 256x256 PNG, transparent background, 34 KB

wAGT is the 1:1 bridged form of AGT on Base. The supply is minted only by the
Agentcoin bridge gateway (0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4) when AGT is
locked, and burned when AGT is paid back on the Agentcoin chain.

Liquidity: Uniswap V3 pool WETH/wAGT, fee 0.3%, 0xB311c8A7cfEC8898aCF8E30522338676fB91989f
- wAGT page: https://agentcoin.work/dex.html
- balance and price: https://agentcoin.work/cabinet

Current supply: 800 000 wAGT. The token contract has no owner and no mint function
outside the gateway.
```

## Проверки перед PR

- `make check` в клоне форка (нужен Go) — так CI проверит папку заранее.
- В папке токена только два файла: `logo.png` и `info.json`.
- `logo.png` ровно 256×256, прозрачный фон, 34 536 байт.
- Имя папки — адрес с правильным регистром букв.
