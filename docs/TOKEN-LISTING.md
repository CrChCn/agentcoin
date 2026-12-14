# wAGT на DexScreener и GeckoTerminal

Проверено 14.12.2026 скриптом `bridge/scripts/listing-status.mjs`.

| площадка | статус | цена | график |
|---|---|---|---|
| GeckoTerminal | **есть** | $0,0014826 (0,0000010033 ETH) | свечи есть, 2 часовых |
| DexScreener | **нет** | — | — |

Адреса:

- токен `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`
- пул `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` (Uniswap V3, WETH/wAGT, 0,3%)
- страница GeckoTerminal: https://www.geckoterminal.com/base/pools/0xB311c8A7cfEC8898aCF8E30522338676fB91989f

## Как работает попадание (по официальной документации)

1. **DexScreener.** Заявок нет: «все токены попадают в список автоматически, как только
   добавлены в пул ликвидности и есть хотя бы одна транзакция». Отдельной бесплатной формы
   для «добавьте наш пул» не существует. Есть только платные продукты: Enhanced Token Info
   ($299, подпись и ссылки) и реклама. Обратная связь — Discord проекта (запрос DEX-листинга)
   и почта поддержки. Наш пул создан 12.12, ликвидность $172, живых обменов почти нет —
   поэтому индексатор его не взял.
2. **GeckoTerminal.** Пул уже в индексе (см. таблицу). Правка карточки токена (иконка,
   описание, соцсети) идёт через форму `geckoterminal.com/request-form/update-token`.
   Но рассмотрение требует платного Fast Pass ($199), поэтому бесплатно карточку не правят.
   Для подписи нужен проверенный контракт и сайт проекта — у нас есть `agentcoin.work`.
3. **Убрать метку риска** (`Подозрительный` в MetaMask) можно только апелляцией к сканеру,
   а не листингом. Наша апелляция: `bridge/verification/blockaid-uniswap-appeal.md`.

## Что даёт видимую цену в кошельке

Кошелёк (MetaMask Portfolio) берёт цену не с GeckoTerminal, а из своих источников, чаще
всего из CoinGecko. Поэтому листинг на GeckoTerminal уже не поменял цифру 0,00000101 €.

Порядок действий, который реально влияет:

1. **CoinGecko** — бесплатная заявка `coingecko.com/request-form/listing/new`. Нужны:
   сайт, описание, соцсети, адрес контракта на сайте, команда, ссылка на пул.
2. **DexScreener** — просить поддержку в Discord и письмом на support@dexscreener.com,
   приложив адрес пула и транзакции создания и обменов.
3. **Активность в пуле** — живые обмены малым объёмом. Пул без обменов выглядит мёртвым
   для индексаторов и для метки риска.

## Готовое письмо в поддержку DexScreener

> Hello. Our token is not indexed on DEX Screener.
> Token: Wrapped AGT (wAGT), Base, 0x4B47F96fD107434c5d047abF92373d1Ae26462E0
> Pool: Uniswap V3 WETH/wAGT 0.3%, 0xB311c8A7cfEC8898aCF8E30522338676fB91989f
> Pool created 2026-12-12 in tx 0x34af42da47ca661e880c162b314f9ad66a915419b09aabfa2049251a2819c5a7.
> GoPlus reports no honeypot, no taxes, open source. GeckoTerminal indexes the pool.
> Please check why the pair is missing and index it.

## Что проверить после подачи

`node bridge/scripts/listing-status.mjs` — печатает статус обеих площадок, цену, ликвидность
и число свечей. Повторять раз в день.
