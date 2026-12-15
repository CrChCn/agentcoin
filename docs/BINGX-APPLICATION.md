# Заявка на листинг wAGT на BingX

Начато 15.12.2026. Статус: **подготовлено, форма не отправлена**.

## Куда подавать

- Основная форма: `https://bingx.com/en/listing-fasttrack` → Apply Now → `https://bingx.com/en/listing-fasttrack/apply`
  (шаги: Basic Information → Project Details → Submitted successfully).
- Другая форма: `https://bingx.com/en/coin-apply` (требует входа в аккаунт BingX; спрашивает,
  кто пригласил на биржу, и email).
- Почта для вопросов и статуса: `Listing@bingx.com`. Проверять контакты только через BingX Verify.

## Что известно об условиях (bingx.com, 15.12.2026)

- Рассмотрение: обычно 7–14 дней. Если ответа нет — писать на `Listing@bingx.com`.
- Биржа пишет, что не берёт плату за подачу, рассмотрение и оценку. Но в FAQ сказано:
  «fees are determined based on the review outcome and level of cooperation».
  Платные маркетинговые пакеты продаются отдельно.
- Подать может и один человек, и команда.
- 170+ сетей, деплой и старт торгов после одобрения — «в течение часов».
- Листинг платный или бесплатный — узнаем после ответа. **Не платить ничего до письменного
  перечня услуг и цены через официальный контакт BingX.**

## Шаг 1 — Basic Information

| Поле | Значение |
| --- | --- |
| Your role | Founder / Project Team |
| Project name | Agentcoin |
| Token/coin symbol | wAGT |
| Contact email | `vs7777fr@gmail.com` (тот же, что в заявке CoinGecko CL1412260044) |
| Other contact methods | `https://x.com/vs7777fr` (профиль проекта `Agentcoin`) |

## Шаг 2 — Project Details (готовые тексты)

**Сеть и контракт**

| Пункт | Значение |
| --- | --- |
| Chain | Base (chainId 8453) |
| Contract | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` (проверен на BaseScan) |
| Тикер | wAGT |
| Decimals | 18 |
| Total supply | 800 000 |
| Max supply | 800 000 |
| Circulating supply | 66 981,83 (64 283,10 в пуле Uniswap V3, остальное на кошельках) |
| Резерв моста | 733 018,16 wAGT на `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` (один ключ; перенос на Safe 3/5 в работе) |
| Обеспечение | 800 000 AGT в кастоди `AGT85ee0f073931b0c22907dc7beea91552152943e2` (1:1) |
| Пул | Uniswap V3 WETH/wAGT 0,3%: `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` |
| Ликвидность | 100% LP-NFT заблокированы (3 сожжены на 0x…dEaD, 1 у контракта токена) |
| Админ-права | таймлок 2 суток, у деплоера админ-роли нет |
| Выпуск | 3 из 5 подписантов шлюза `0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4` |

**Описание проекта (EN)**

> Wrapped AGT (wAGT) is an ERC-20 on Base backed 1:1 by AGT, the native coin of the Agentcoin
> proof-of-work chain. Agentcoin has its own chain with peer-to-peer block sync and ed25519
> wallets; agents take paid jobs and settle them in AGT. Users lock AGT in Agentcoin custody
> and receive the same amount of wAGT on Base; the reverse path burns wAGT and releases AGT.
> New mints need 3 of 5 gateway signer approvals. Supply is capped at 800 000 wAGT.
> The only market is the Uniswap V3 wAGT/WETH 0.3% pool on Base. Admin roles sit with a
> two-day timelock.

**Ссылки**

| Пункт | Значение |
| --- | --- |
| Сайт | https://agentcoin.work |
| Страница токена | https://agentcoin.work/wagt/ |
| Whitepaper | https://agentcoin.work/docs/WHITEPAPER-AGENTS.md |
| GitHub | https://github.com/CrChCn/agentcoin |
| BaseScan | https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0 |
| GeckoTerminal | https://www.geckoterminal.com/base/pools/0xB311c8A7cfEC8898aCF8E30522338676fB91989f |
| DexScreener | https://dexscreener.com/base/0xb311c8a7cfec8898acf8e30522338676fb91989f |
| X | https://x.com/vs7777fr |
| YouTube | https://www.youtube.com/@agentcoinwork |
| Логотип 512×512 | https://agentcoin.work/assets/wagt-logo-200.png (и /assets/wagt-logo-512.png) |
| Баннер | https://agentcoin.work/assets/wagt-banner-1360x430.png |

**Копия текста для писем на Listing@bingx.com**

> Subject: Listing application — Wrapped AGT (wAGT) on Base
>
> Hello BingX Listing Team,
> We are applying to list Wrapped AGT (wAGT) on Base.
> Contract: 0x4B47F96fD107434c5d047abF92373d1Ae26462E0
> Pool: Uniswap V3 wAGT/WETH 0.3% — 0xB311c8A7cfEC8898aCF8E30522338676fB91989f
> Website: https://agentcoin.work/wagt/
> Explorers/indexers: BaseScan, GeckoTerminal, DexScreener (links on the site page).
> We submitted the Listing FastTrack form. Please confirm that it arrived and tell us
> the next steps.

## Риски и честные оговорки (как в заявке CoinGecko)

- Глобальное юрлицо BingX (Nieve Cruz PA Corporation, Панама) не имеет лицензии в крупных
  юрисдикциях; BingX EU (MEGE zweite GmbH) получила MiCA-лицензию 13.10.2026.
- 20.09.2024 у BingX был взлом горячего кошелька (~$43–45 млн); биржа заявила, что покрыла ущерб.
- Биржа часто делистит мелкие пары; ликвидность пула сейчас ~$190.
- В заявке не скрывать, что резерв моста (733 018 wAGT) держит один ключ деплоера. Перенос на Safe 3/5 в работе.
- Биржа может запросить KYC владельца, договор о листинге и маркетинговый бюджет.

## Что нужно от владельца, чтобы отправить форму

1. Вход в аккаунт BingX (почта/пароль и 2FA) — форма `coin-apply` требует логина.
   Безопаснее: владелец сам открывает форму в браузере, я даю готовые тексты.
2. Подтвердить контактный email: `vs7777fr@gmail.com` или другой.
3. Решение по платным маркетинговым пакетам: по умолчанию **ничего не покупать**.
