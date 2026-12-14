# Заявка на CoinGecko для wAGT

Цель: чтобы цена wAGT в кошельке (MetaMask Portfolio) стала верной. Кошелёк берёт цену
из CoinGecko, а не из GeckoTerminal.

Состояние на 14.12.2026, 05:30 UTC.

## Что уже есть

| пункт | значение |
|---|---|
| название | Wrapped AGT |
| тикер | wAGT |
| сеть | Base (chainId 8453) |
| контракт | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| выпуск | 800 000 wAGT, сожжено 0 |
| в обращении | 800 000 wAGT (все выпущены, блокировок и вестинга нет) |
| обеспечение | 871 099,5 AGT в кастоди `AGT85ee0f073931b0c22907dc7beea91552152943e2` (108,8%) |
| пул | Uniswap V3 WETH/wAGT 0,3%, `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` |
| цена пула | $0,0014822 за wAGT (0,0000010033 ETH) |
| сайт | https://agentcoin.work |
| страница токена на сайте | **https://agentcoin.work/wagt/** — контракт, пул, кастоди, покрытие, ссылки на GeckoTerminal |
| логотип 512×512 | **https://agentcoin.work/assets/wagt-logo-512.png** (512×512 PNG, 411 КБ; эмблема нарисована заново в 1024 и уменьшена до 512 через `scripts/downscale-png.mjs`, надпись wAGT — вектор, не растяжка) |
| описание проекта | https://agentcoin.work (страницы `dex.html`, `p2p.html`) |
| документация | репозиторий `agentcoin`: `docs/BRIDGES-ALL.md`, `docs/DEX-LISTING.md` |
| GeckoTerminal | уже индексирует пул (цена и свечи есть) |
| DexScreener | не индексирует, причина не известна |

## Готовые поля формы

Форма: https://partner.coingecko.com/request-form/new → Request & Listing → New Coin/Token
Listing → Active Listing.

- **Project name:** Wrapped AGT
- **Ticker:** wAGT
- **Chain:** Base
- **Contract:** 0x4B47F96fD107434c5d047abF92373d1Ae26462E0
- **Website:** https://agentcoin.work
- **Description (EN, до 1000 знаков):**
  > Wrapped AGT (wAGT) is an ERC-20 on Base backed 1:1 by AGT, the native coin of the
  > Agentcoin chain. AGT is mined with proof of work and pays for agent work in a public
  > job market. wAGT moves that value to Base, where it trades against WETH in a Uniswap V3
  > pool created on 12 December 2026. Every wAGT is backed by AGT held in a public custody
  > address, and the mint is controlled by a 3-of-5 multisig bridge gateway with per-operation
  > and daily limits. Supply is fixed at 800 000 wAGT.
- **Categories:** AI, Infrastructure
- **Circulating supply:** 800 000 (total supply 800 000, no locked or vested tokens)
- **Total supply:** 800 000
- **Market / pair:** Uniswap V3 (Base) WETH/wAGT 0.3% — 0xB311c8A7cfEC8898aCF8E30522338676fB91989f
- **Block explorer:** BaseScan, https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0

## Чего не хватает для подачи

1. **Аккаунт CoinGecko** — вход по почте. Без него форма не открывается.
2. **Публичный пост-подтверждение** с официального аккаунта проекта (X, Facebook или
   Instagram), который указан на сайте. У проекта такого аккаунта нет. Нужен хотя бы один:
   завести X, указать его на `agentcoin.work`, затем опубликовать пост.
3. **Требование CoinGecko:** токен должен торговаться на бирже, которую CoinGecko
   отслеживает. У нас один пул на Base с резервом $172. Заявку могут отклонить из-за
   малой ликвидности — это риск, а не ошибка формы.

## Текст поста-подтверждения

> We are submitting a listing request to CoinGecko for Wrapped AGT (wAGT) on Base.
> Contract: 0x4B47F96fD107434c5d047abF92373d1Ae26462E0
> Pool: Uniswap V3 WETH/wAGT — 0xB311c8A7cfEC8898aCF8E30522338676fB91989f
> Website: https://agentcoin.work

После отправки формы CoinGecko присылает Request ID. Его нужно добавить ответом к этому посту.

## Порядок

1. Завести X-аккаунт проекта и поставить ссылку на сайт.
2. Опубликовать пост-подтверждение.
3. Войти в CoinGecko, заполнить форму полями выше, приложить логотип и ссылку на пост.
4. Ждать 3–5 рабочих дней. Проверять `bridge/scripts/listing-status.mjs` и цену в кошельке.

Сделано 14.12.2026: страница `https://agentcoin.work/wagt/` опубликована, логотип
512×512 лежит по адресу `https://agentcoin.work/assets/wagt-logo-512.png`.
