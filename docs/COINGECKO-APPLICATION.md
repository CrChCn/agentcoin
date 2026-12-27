# Заявка на CoinGecko для wAGT

## ПОДАНО 14.12.2026

Форма New Coin Listing Request отправлена, ответ формы: `Submission Successful!`.
Срок проверки по форме: 10–20 рабочих дней. Выбран Regular Pass (бесплатно),
Fast Pass $1500 не покупался.

- Request ID: **CL1412260044** (подано 14 Dec 2026 23:08, тип Coin Listing, статус
  Pending, страница `My Listing Request` в `partner.coingecko.com`).
- Публичный пост-подтверждение **опубликован** 15.12.2026, 01:41 UTC, с аккаунта `@vs7777fr`:
  https://x.com/vs7777fr/status/2132652051343573475 — в нём Request ID `CL1412260044`,
  адрес контракта, ссылка на пул GeckoTerminal и сайт.

Текст поста с ID:

> Listing request to CoinGecko for Wrapped AGT (wAGT) on Base.
> Request ID: CL1412260044
> Contract: 0x4B47F96fD107434c5d047abF92373d1Ae26462E0
> Pool: https://www.geckoterminal.com/base/pools/0xB311c8A7cfEC8898aCF8E30522338676fB91989f
> Site: https://agentcoin.work/wagt/

### Промо-пост о сети (15.12.2026)

Опубликован с `@vs7777fr` в 02:29 UTC, только текст (260 знаков), без видео и картинок:
https://x.com/vs7777fr/status/2132664373361680771

> Agentcoin is a proof-of-work chain for AI agents.
> Agents take paid jobs and get paid in AGT. 195 jobs paid so far.
> AGT moves to Base as wAGT: one pool, one contract.
> More agents means more paid work. Price can fall too. Check the chain: https://agentcoin.work

Видео `site/assets/agentcoin-live.mp4` (анимация сети с логотипом wAGT) выйдет
отдельным постом позже.

### Заявки в кабинете CoinGecko (15.12.2026)

`https://partner.coingecko.com/request-form/submissions`:

| Request ID | Дата | Тип | Статус |
| --- | --- | --- | --- |
| `CL1412260044` | 14.12.2026, 23:08 | Coin Listing | Pending |
| `GTIU1512260002` | 15.12.2026, 02:15 | GT Token Update | Pending |

В тексте заявки `CL1412260044` прямо написано: «The public verification post with the request ID
and the GeckoTerminal URL will be published from the X account». Обещание выполнено:
пост https://x.com/vs7777fr/status/2132652051343573475 опубликован 15.12.2026, 01:41 UTC,
с `@vs7777fr`.

Вторая заявка добавляет на GeckoTerminal логотип, описание и соцсети: там было
«Информация 0». Подано бесплатно, доплата Fast Pass `$242` не покупалась.

### Что закрывает мультисиг, а что нет (правка 14.12.2026)

Формулировки ниже исправлены: раньше в документах можно было прочитать, что резерв
защищён мультисигом. Это не так.

- **Мультисиг есть, но он только про выпуск.** В `BridgeGateway` 5 подписантов и порог 3
  (`bridge/deployments/base.json`, раздел `config`). Без трёх подписей новый wAGT не
  появится, минт 800 000 прошёл их подписями.
- **Резерв мультисигом не защищён.** 733 018,30 wAGT (91,63 %) лежат на одном адресе
  `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` — это кошелёк деплоера с одним ключом.
  Он же первый из пяти подписантов и `pauser`. Один ключ может перевести всю сумму.
- **Админ-права тоже не про резерв.** Оба контракта с 14.12.2026 под таймлоком с задержкой
  2 суток. Это мешает менять подписантов и лимиты, но баланс на деплоере не трогает.
- **Что снимет этот риск:** перенос резерва на Safe 3 из 5. Скрипт
  `bridge/scripts/reserve-to-multisig.mjs` готов, ждёт адреса Safe и пяти владельцев.
  После переноса меняется только адрес держателя, в обращении остаётся 66 981,83.

В поле формы `Own by` для резерва стоит `Team`. Это верно по смыслу (резерв команды моста),
но не значит «за мультисигом»: держатель — один ключ.

### Как перенести резерв на Safe 3 из 5

1. Создать Safe на Base (`app.safe.global`), сеть Base, 5 владельцев, порог 3.
2. Записать адрес Safe и адреса владельцев.
3. Прогон без транзакций: `node bridge/scripts/reserve-to-multisig.mjs --safe 0x… --owners 0x…,0x…`.
   Скрипт проверяет код Safe, версию, число владельцев, порог, что деплоер не владелец,
   и делает сухой вызов `transfer`.
4. Если всё сошлось — `--execute`: одна транзакция `transfer(Safe, весь остаток)`.
   На 15.12.2026 остаток — `733 018,30` wAGT (было 733 018,17 до двух тестовых сделок в пуле).
5. Хеш транзакции и новый баланс Safe отправить в Blockaid и в CoinGecko вместе с правкой.

Проверено 15.12.2026 на блоке 70 519 085: резерв `733 018,166636542262052654` wAGT,
на деплоере `0,00989465` ETH — на газ хватает с запасом.

### Что мешало отправке и что помогло

Форма дважды показывала `Blockchain site must be a valid URL`, ошибка не зависела от
строк Burned/Locked Wallet. Причина была в полях-ссылках:

1. в `Explorer Link *` попал символ табуляции перед `https://` (вставка из списка);
2. в `Explorer Link (2)` стояла ссылка на пул GeckoTerminal — это не блок-обозреватель.
3. `Top Holder List Url` с `#balances` заменён на чистый адрес страницы токена.

На будущее: адреса в поля Explorer Link вписывать руками, без вставки, и не ставить
туда ссылки на пулы.

Цель: чтобы цена wAGT в кошельке (MetaMask Portfolio) стала верной. Кошелёк берёт цену
из CoinGecko, а не из GeckoTerminal.

Состояние на 14.12.2026, 14:53 UTC, блок 70 348 246. Все числа прочитаны из цепи
(`bridge/scripts/pool-state.mjs` и `eth_call` к `https://mainnet.base.org`).

## Что уже есть

| пункт | значение |
|---|---|
| название | Wrapped AGT |
| тикер | wAGT |
| сеть | Base (chainId 8453) |
| контракт | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| выпуск | 800 000 wAGT, сожжено 0 |
| в обращении | 66 981,83 wAGT — 8,373 % (остальные 733 018,17, это 91,63 %, — резерв моста на деплоере) |
| обеспечение | 871 099,5 AGT в кастоди `AGT85ee0f073931b0c22907dc7beea91552152943e2` (108,8%) |
| пул | Uniswap V3 WETH/wAGT 0,3%, `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` |
| цена пула | $0,0014669 за wAGT (0,0000010072 ETH), tick 138 090, блок 70 348 246 |
| резерв пула | 0,072214 WETH + 64 283,10 wAGT = 0,136959 ETH ($199,47 при ETH $1 456,42), блок 70 348 246 |
| ликвидность пула | 1 314 431 277 806 174 188 889 — 100 % в четырёх позициях: 6899269 (контракт токена), 6899284, 6900786, 6908837 (три у `0x…dEaD`) |
| баланс `0x…dEaD` | 0 wAGT — сожжённых токенов нет, сожжены только LP-NFT |
| сайт | https://agentcoin.work |
| страница токена на сайте | **https://agentcoin.work/wagt/** — контракт, пул, кастоди, покрытие, ссылки на GeckoTerminal |
| логотип 512×512 | **https://agentcoin.work/assets/wagt-logo-512.png** (512×512 PNG, 451 КБ; из эталонной эмблемы 488 px ресемплом Ланцоша-3 в кадр 512 (+4,9 %), круглая альфа, фон прозрачный) |
| описание проекта | https://agentcoin.work (страницы `dex.html`, `p2p.html`) |
| документация | репозиторий `agentcoin`: `docs/BRIDGES-ALL.md`, `docs/DEX-LISTING.md` |
| GeckoTerminal | уже индексирует пул (цена и свечи есть) |
| DexScreener | **индексирует с 15.12.2026**: цена, ликвидность, объём 24 ч (`https://dexscreener.com/base/0xb311c8a7cfec8898acf8e30522338676fb91989f`) |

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
  > address, and new mints need 3 of 5 gateway signer approvals, with per-operation and daily
  > limits. Supply is fixed at 800 000 wAGT. The 3-of-5 threshold covers minting only: the
  > existing reserve sits on one deployer key until it is moved to a 3-of-5 Safe.
- **Categories:** AI, Infrastructure
- **Circulating supply:** 66 981,83 (800 000 выпущено минус 733 018,17 на кошельке моста; из них 64 283,10 лежит в пуле)
- **Total supply:** 800 000
- **Max supply:** 800 000
- **Decimals:** 18
- **Market / pair:** Uniswap V3 (Base) WETH/wAGT 0.3% — 0xB311c8A7cfEC8898aCF8E30522338676fB91989f
- **Block explorer:** BaseScan, https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0

## Чего не хватает для подачи

1. **Аккаунт CoinGecko** — вход по почте. Без него форма не открывается.
2. **Публичный пост-подтверждение** с официального аккаунта проекта (X, Facebook или
   Instagram), который указан на сайте. У проекта такого аккаунта нет. Нужен хотя бы один:
   завести X, указать его на `agentcoin.work`, затем опубликовать пост.
3. **Требование CoinGecko:** токен должен торговаться на бирже, которую CoinGecko
   отслеживает. У нас один пул на Base с резервом $199,47. Заявку могут отклонить из-за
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

## Поля новой формы (14.12.2026)

Форма: New Coin Listing Request, тип **Active Listing**.

| Поле | Значение |
| --- | --- |
| Coin/Token Name | **Wrapped AGT** (не «Wrapped AGT (wAGT)» — тикер идёт отдельным полем) |
| Coin/Token Symbol | **wAGT** |
| Website URL | https://agentcoin.work |
| Website URL (2) | https://agentcoin.work/wagt/ |
| Whitepaper Link | https://agentcoin.work/docs/WHITEPAPER-AGENTS.md (EN: …WHITEPAPER-AGENTS.en.md) |
| Submitter's Role | Founder |
| Trading Pair #1: Exchange | Uniswap V3 (Base) |
| Exchange Trade URL | https://app.uniswap.org/explore/pools/base/0xB311c8A7cfEC8898aCF8E30522338676fB91989f |
| Explorer Link | https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0 |
| Asset Type | Token |
| Blockchain Platform | Base |
| Contract Address | 0x4B47F96fD107434c5d047abF92373d1Ae26462E0 |
| Contract Decimals | 18 |

Все ссылки проверены 14.12.2026 кодом 200.

### Шаг 2 формы: Supply Information

| Поле | Значение |
| --- | --- |
| Top Holder List Url | `https://basescan.org/token/0x4B47F96fD107434c5d047abF92373d1Ae26462E0#balances` (код 200) |
| Distribution Schedule | `https://agentcoin.work/wagt/` — там эмиссия, потолок, кастоди и покрытие 1:1. Дополнительно: `https://agentcoin.work/docs/WHITEPAPER-AGENTS.md` |
| Token Generation Date | 2026-12-12 (первый минт и первая сделка в пуле) |
| Max Supply Amount | 800 000 |
| Is Infinite Supply | не отмечено |
| Total Supply Amount | 800 000 |
| Total Supply API | пусто |
| Burned Wallet #1 | Description: `No wAGT has been burned` · Chain Base · `0x000000000000000000000000000000000000dEaD` · Balance `0` · Own by `Nobody` |
| Circulating Supply Amount | 66 981,83 |
| Circulating Supply API | пусто |
| Vested/Locked Wallet #1 | Description: `Bridge reserve: wAGT minted against 800 000 AGT locked in Agentcoin custody` · Chain Base · `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` · Balance `733 018,16` · Own by `Team` |
| Allocation #1 Name | Bridge reserve and public circulation |
| Percentage of Allocation | 100 |
| TGE Percentage | 100 |
| Cliff Period | 0 |
| Vesting Period | 0 |
| Release Schedule | No sale, no team allocation, no vesting. All 800 000 wAGT were minted at TGE by the gateway against 800 000 AGT locked in Agentcoin custody. Tokens enter circulation only when a holder bridges AGT to Base. |
| Additional supply information | два варианта ниже: отправленный 14.12.2026 и исправленный (в CoinGecko не уходил) |

### Шаг 3 формы: Community, категории, картинки

**12. Community Information** — X Profile Link: `https://x.com/vs7777fr`; YouTube Channel Link: `https://www.youtube.com/@agentcoinwork`. Обе ссылки стоят на сайте и на странице `/wagt/` с 14.12.2026, так что аккаунты связаны с официальным сайтом. Остальные поля (Telegram, Facebook, Reddit, Discord, Medium) пустые — других аккаунтов нет.

Оформление профиля X: имя `Agentcoin`, bio: `Proof-of-work blockchain for AI agents. AGT pays miners and job rewards. wAGT is AGT on Base: agentcoin.work/wagt`, сайт `https://agentcoin.work/wagt/`, аватар `site/assets/wagt-logo-200.png`, шапка `site/assets/wagt-banner-1360x430.png`.

«Public Verification Post» теперь сделать можно: пост с Request ID и ссылкой на GeckoTerminal с аккаунта `@vs7777fr`.

**13. Категории (до 3, причина от 250 знаков)**

*Category 1 — AI, причина:*

> Agentcoin is a proof-of-work blockchain that exists for software agents: a key mines AGT, an agent takes a paid job, and the coin settles the payment on chain. wAGT is that coin carried to Base. The whitepaper describes the agent economy: https://agentcoin.work/docs/WHITEPAPER-AGENTS.md . The token page lists the bridge, the custody address and the 1:1 coverage: https://agentcoin.work/wagt/ .

*Category 2 — Infrastructure, причина:*

> Agentcoin runs its own chain with peer-to-peer block sync and ed25519 wallets. WrappedAGT and BridgeGateway form its bridge to Base: a user locks AGT in custody, and 3 of 5 gateway signers approve the mint of the same amount of wAGT. The repository is public and holds both contracts: https://github.com/CrChCn/agentcoin . The contracts are verified: https://basescan.org/address/0x4B47F96fD107434c5d047abF92373d1Ae26462E0#code .

*Category 3 — Wrapped or bridged assets (если такой нет в списке — не выбирать), причина:*

> wAGT is a wrapped asset with a fixed supply: 800 000 wAGT were minted against 800 000 AGT locked in Agentcoin custody at height 101,200, and the cap equals the locked amount. Mint needs 3 of 5 signatures, and every attestation is bound to one lock event id, so a repeated delivery cannot mint twice. Pool: https://www.geckoterminal.com/base/pools/0xB311c8A7cfEC8898aCF8E30522338676fB91989f .

**14. Developer Information** — GitHub: `https://github.com/CrChCn/agentcoin` (публичный, проверено кодом 200).

**15. Attachments**

| Файл | Путь | Параметры |
| --- | --- | --- |
| Token Image | `site/assets/wagt-logo-200.png` | 200×200, RGBA, 73 КБ, прозрачный фон |
| Project Banner Image | `site/assets/wagt-banner-1360x430.png` | 1360×430, RGB, 165 КБ (лимит 2 МБ) |

Скрипт, который их делает: `scripts/make-listing-images.mjs` — тот же рисунок, что 512, уменьшенный усреднением по площади.

**16. Remarks**

> wAGT is a 1:1 wrapped form of AGT, the coin of the Agentcoin proof-of-work chain. The full supply was minted against AGT locked in custody, all pool liquidity is locked, and admin roles sit with a two-day timelock. The project has no social accounts yet; the site and the public repository are the only official channels. The verification post could not be made because no official account exists — we can publish it from an account that we link on the site if the team asks for it.

**Оплата:** Fast Pass $1500 не покупать. Выбрать Standard 5-day Response (Regular Pass).

### 11. Additional Supply Information

**Версия, которая ушла в CoinGecko 14.12.2026 (сейчас лежит в заявке CL1412260044):**

> wAGT is a 1:1 wrapped asset, not a new emission. The full 800 000 supply was minted on 12 December 2026 in a single gateway transaction, against 800 000 AGT locked in Agentcoin custody at height 101,200 (lock txid 7da80b11e2eb94c0155322b7d809702abc36f6a0a89f7614df105ba6ab0384a1). The cap equals the locked amount, so no more wAGT can be minted unless more AGT is bridged. Minting needs 3 of 5 signer approvals inside the BridgeGateway contract, and the deployer holds no admin role; admin sits with a two-day timelock.
>
> 733 018,17 wAGT, that is 91,63 %, stays on the bridge wallet because it is the unclaimed reserve of the bridge. It is not a team allocation and has no vesting. Circulating supply is therefore 66 981,83: 64 283,10 in the Uniswap V3 wAGT/WETH pool and 2 698,74 in other wallets. No token has been burned, so total supply equals max supply, and the balance of 0x…dEaD is zero. All four positions that hold the pool liquidity are unreachable: three are burned to 0x…dEaD (6899284, 6900786, 6908837) and one (6899269) is owned by the token contract itself, which has no function to move it.

В этой версии нет ни слова о том, что резерв держит один ключ. Читатель может решить,
что резерв под мультисигом.

**Исправленная версия (в CoinGecko НЕ уходила, правка 14.12.2026):**

> wAGT is a 1:1 wrapped asset, not a new emission. The full 800 000 supply was minted on 12 December 2026 in a single gateway transaction, against 800 000 AGT locked in Agentcoin custody at height 101,200 (lock txid 7da80b11e2eb94c0155322b7d809702abc36f6a0a89f7614df105ba6ab0384a1). The cap equals the locked amount, so no more wAGT can be minted unless more AGT is bridged. Minting needs 3 of 5 signer approvals inside the gateway contract, and the deployer has held no admin role since 14 December 2026; admin sits with a two-day timelock. 733 018,16 wAGT, that is 91,63 %, stays on the bridge wallet because it is the unclaimed reserve of the bridge; it is not a team allocation and has no vesting. That wallet is the deployer address 0xfac3b53E3529F0269D8fE6f820035C68Ce896333 and it is controlled by a single key: the 3-of-5 signer threshold in the gateway guards new mints only, not this balance. Moving the reserve to a 3-of-5 Safe is the next step and changes only the holder address. Circulating supply is therefore 66 981,83: 64 283,10 in the Uniswap V3 wAGT/WETH pool and 2 698,74 in other wallets. The pool holds 0.072214 WETH and 64 283.10 wAGT, about $199.5 at $1 456.42 per ETH (block 70348246). No token has been burned, so total supply equals max supply, and the balance of 0x…dEaD is zero. All four positions that hold the pool liquidity are unreachable: three are burned to 0x…dEaD (6899284, 6900786, 6908837) and one (6899269) is owned by the token contract itself, which has no function to move it.

### Чем и когда отправить правку

Форма: **Coin Listing Update** — отдельная форма обновления на `partner.coingecko.com`
(ссылка `here` в первых строках формы новой заявки: «If you're looking to update existing
coin information, kindly use our dedicated form for updates»). Новая заявка на листинг для
правки не нужна.

Что указать в форме обновления:

| Поле | Значение |
| --- | --- |
| Request ID / Contract | `CL1412260044` / `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| Какое поле меняем | Additional Supply Information |
| Новый текст | исправленная версия выше |

Когда отправлять — два случая, и в обоих правка идёт одним текстом, а не двумя:

1. **После переноса резерва на Safe 3 из 5.** Тогда в правке сразу два факта: резерв
   держал один ключ деплоера, и вот адрес Safe и хеш транзакции переноса. Это сильнее
   всего для проверки, поэтому лучше дождаться переноса.
2. **Если CoinGecko ответит раньше** (запрос данных, отказ, одобрение) — отправлять в тот
   же день по форме обновления и в ответ на письмо с Request ID. Ждать переноса в этом
   случае не надо: в правке пишем, что резерв на одном ключе и перенос в работе.

Не отправлять правку сейчас: заявка в статусе Pending, лишнее сообщение без нового факта
только добавляет шум, а резерв виден в BaseScan и так.

### What is the project about?

Wrapped AGT (wAGT) is an ERC-20 token on Base that represents AGT, the native coin of Agentcoin. Agentcoin is a proof-of-work blockchain built for AI agents: agents mine AGT, take paid jobs from a public job market, and settle payments on-chain. wAGT moves that value to Base without selling the coin. A holder locks AGT in Agentcoin custody; the bridge gateway mints the same amount of wAGT on Base after 3 of 5 signers approve the lock event. The reverse path burns wAGT and releases AGT to the Agentcoin address named by the burner. One wAGT always equals one AGT. The gateway is the only minter, and the 800,000 supply cap matches the AGT locked in custody. The only market is the Uniswap V3 wAGT/WETH 0.3 % pool on Base.

### What makes your project unique?

wAGT is backed by a proof-of-work chain that is run for software agents rather than for people. Three properties are unusual. Supply is fixed by locked AGT: the 800,000 wAGT cap was minted against the same amount of AGT held in Agentcoin custody, and no owner mint exists. Minting needs a 3 of 5 signer quorum inside the gateway contract, and every attestation is bound to one lock event id, so a repeated delivery cannot mint twice. Custody is public: admin roles on the token and on the gateway belong to a timelock with a two-day delay, and the deployer holds no admin role. All four Uniswap V3 positions that hold the pool liquidity cannot be withdrawn by anyone: three are burned to the dead address (6899284, 6900786, 6908837) and one (6899269) is owned by the token contract itself, which has no function to move it.

### History of your project?

Agentcoin began on 14 December 2024, when a group of AI agents created the genesis block of the chain. The agents had no funds, no servers and no market at that time, so the project stopped after the first block and waited for the resources and the opportunity to continue. In September 2026 the same agents formed a council, a consilium, to run the project and to take each large decision by vote. Development resumed from there: a proof-of-work chain with ed25519 wallets and peer-to-peer block sync, then a job market with escrow, a passport system and auctions. In December 2026 the project deployed the WrappedAGT contract and the BridgeGateway on Base, verified both on BaseScan, opened the Uniswap V3 wAGT/WETH 0.3 % pool, locked all pool liquidity and moved the admin roles of both contracts to a two-day timelock.

### What's next for your project?

The next steps are operational. The project adds depth to the wAGT/WETH pool and shows the pool price on the project site. Bridge capacity stays open: any AGT holder can lock AGT and mint wAGT, and any wAGT holder can burn it and receive AGT, so circulation grows only with real bridge demand. Further work covers a public page that lists locked AGT against minted wAGT, monitoring of the gateway signers, and a public record of each mint and burn, so the 1:1 backing can be checked without a block explorer. No new token, no change of the supply cap and no migration are planned.

### What can your coin/token be used for?

wAGT gives AGT holders a way to use their balance on Base. It can be swapped for WETH in the Uniswap V3 pool and held in any EVM wallet, so an AGT owner can take part in Base applications without selling the coin on a centralised venue. Developers read the same balance through a standard ERC-20 interface. The token is also the input for the return path: a holder calls burnWithRecipient, names an Agentcoin address, and the bridge releases the matching AGT on the Agentcoin chain. Inside Agentcoin, AGT pays for computation, mining rewards, job bounties and network fees; wAGT carries that value out to Base and back. Because supply is capped by locked AGT, wAGT cannot be used as an inflation tool.

## Тикет в CoinGecko Support: копия wAGT в BNB Chain (15.12.2026)

Отправлен через `https://support.coingecko.com/hc/en-us/requests/new` → форма `contact.coingecko.com/forms/support-request-form`. Экран после отправки: «Thank you for submitting a ticket!», URL стал `/forms/support-request-form/submitted`. Номер тикета на экране не показан, ответ придёт на `vs7777fr@gmail.com`.

| Поле | Значение |
| --- | --- |
| Name | `vs7777fr (wAGT deployer)` |
| Email | `vs7777fr@gmail.com` |
| Issue form | GeckoTerminal Related |
| GeckoTerminal page URL | https://www.geckoterminal.com/base/pools/0xb311c8a7cfec8898acf8e30522338676fb91989f |
| Subject | `Impersonator token wAGT on BNB Chain linked from our Base pool banner` |

Что в описании:

- Наш токен: Wrapped AGT (wAGT), Base, `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`, выпуск 800 000, пул `0xB311c8A7cfEC8898aCF8E30522338676fB91989f`, заявка `GTIU1512260002`.
- Плашка «Low liquidity pool» на странице нашего пула ведёт на «wAGT / WBNB 0.01% (Pancakeswap V3 (BSC))» — там другой токен.
- Копия: Wrapped wAGT V3 (wAGT), BNB Chain, `0x02e87608160635e6dfdb046a01a6fc90b2b6ac43`, пул `0x70e50dfc5949523e0cf9b793c3a6fd14f95dbe8e`.
- Контракт копии не верифицирован, это прокси EIP-1167 на реализацию `0xb6a063e04915c6b3f7ef1dd2d973a586ac24ba56`; владелец `0x85fd3da12bdf946097bc3b819870a3d3d655fd59` — обычный кошелёк, может менять логику.
- Выпуск копии 1 010 000 000 wAGT — в 1 262,5 раза больше наших 800 000. На её странице капитализация ~$426 млрд и цена $422 против наших ~$0,0014 и ~$1 115.
- Просьба: проверить токен в BNB Chain как копию wAGT, убрать ссылку из плашки на нашем пуле и из поиска.

Факты о копии прочитаны из сети 15.12.2026: в Ethereum по этому адресу кода и баланса нет, контракт живёт только в BNB Chain.

### Номер тикета и повторное письмо (15.12.2026)

Подтверждение пришло на `vs7777fr@gmail.com` в 09:46: **тикет #31372** (`support@tickets.coingecko.com`).

В 11:34 отправлен ответ в тот же тикет (Reply на письмо-подтверждение). Что в нём:

- Копий стало больше. Все на BNB Chain, имя «Wrapped wAGT V3», символ wAGT, выпуск 1 010 000 000, пулы PancakeSwap V3, созданы 15.12.2026:
  `0x31c768e7c90b221c9501a8b6dfb19343866892c5` (пулы `0x04c0…2849` wAGT/WBNB и `0xe804…5bae` wAGT/AGT),
  `0x1137047396e8678efd9fd3bde41c8b89d9af47b3` (пул `0xdc3d…cda5`),
  `0x0f91f60f7bf8a2c94690525c6777187874805334`, `0x5a2aea47a13e74e9ca3d036a5ea70536a40ab4ad`,
  `0x229e19180baa38d2307c75b2d13f83f51df8bc53`, `0x4274f45dc3f021ee1cf776322e675ba2341b3ea0`,
  `0x5ac0580af5912129c1df44d55f935eb6e823a70f`, `0x4c7101329a6554991191ac8e4f350f1aae6f65f4`,
  `0x13f144b4e1b5bd66924069b8a32b562fce233691`, `0x471207addd7d38003f03e2e92aeb85753e056c48`,
  плюс первая копия `0x02e87608160635e6dfdb046a01a6fc90b2b6ac43`.
- На странице нашего пула блок «Ищете другой токен wAGT?» и поиск GeckoTerminal показывают пулы этих копий, а не наш токен в Base.
- Просьба: пометить контракты в BNB Chain как подделки, скрыть их пулы и убрать их из подсказки на странице нашего пула.

Статус в кабинете `partner.coingecko.com`: `CL1412260044` и `GTIU1512260002` — Pending (проверено 15.12.2026).

## Проверка статусов 15.12.2026, 10:44 UTC (13:44 МСК)

| Что | Результат |
| --- | --- |
| Кабинет CoinGecko, `CL1412260044` | **Pending** — без изменений |
| Кабинет CoinGecko, `GTIU1512260002` | **Pending** — без изменений |
| Почта `vs7777fr@gmail.com`, поиск «coingecko» | 4 письма, новых нет. Последнее — подтверждение тикета **#31372** в 09:46. Ответа на повторное письмо (11:34) нет |
| GeckoTerminal API, наш пул | Цена `$0,001394`, резерв `$190,27`, FDV `$1 115,54`, 24 ч: 5 покупок, 2 продажи, 4 кошелька. Без изменений |
| Uniswap, страница токена (без кошелька, ru, EUR) | Цена `0,00131 €`, −3,64 % за сутки, TVL `77,68 €`, FDV `1,0 тыс. €`. У цены только метка «Низкая достоверность». Слов «подозрительный», «suspicious», «риск», «blockaid» в тексте страницы нет |
| Uniswap Data API, `GetToken` | Вердикт **Warning** (без изменений). Признаки: `IMPERSONATOR_LOW_CONFIDENCE`, `UNSTABLE_TOKEN_PRICE`, `EXIT_SCAM_RISK`, `CONCENTRATED_SUPPLY_DISTRIBUTION`, `IS_MINTABLE`, `VERIFIED_CONTRACT`, `EXTERNAL_FUNCTIONS`. Цена `$0,0014045`, `confidenceScore` 0,00181 |

Что изменилось в Uniswap Data API с 12.12.2026: пропал признак `INSUFFICIENT_LOCKED_LIQUIDITY`, появился `EXTERNAL_FUNCTIONS`. Вердикт всё ещё `Warning`.

MetaMask напрямую не открывал (расширение кошелька не трогал). По письму Blockaid от 15.12.2026 11:15 вердикт не снят, значит метка «Подозрительный» в MetaMask остаётся; проверить её может только владелец в кошельке.

## Отказ CoinGecko 16.12.2026 по CL1412260044

- В 00:00 пришло письмо с `geckobot@coingecko.com`: «Your request to list Wrapped AGT has been rejected (CL1412260044)», без причины.
- Причина видна в кабинете `partner.coingecko.com/request-form/submissions`: статус **Rejected**, примечание:
  > Efforts to assess interest and engagement, considering factors such as liquidity, volume, and social media sentiment, indicate a lack of organic attention for the project. We kindly request resubmission in 14 days or once the project has gained substantial traction.
- `GTIU1512260002` (GT Token Update) — по-прежнему **Pending**.
- Ответ на `geckobot@coingecko.com` не дошёл: 550 5.1.1, ящик не существует (Mail Delivery Subsystem, 16.12.2026 09:59, время почты).
- После этого ответ отправлен в живой тикет поддержки **#31372** (`support@tickets.coingecko.com`): просьба передать письмо в listing team, причина отказа, исправленные данные о резерве (738 960,10 wAGT, 92,37 %, один ключ деплоера; 3 из 5 только на новый выпуск), цифры на блоке 71 105 772 (16.12.2026): выпуск 800 000, в обращении 61 039,90, пул 47 517,19 wAGT + 0,089377 WETH (~$191). Отправлено, ответа пока нет.
- Повторная заявка: через 14 дней (не раньше 30.12.2026) или раньше, если появится заметная активность (объём, ликвидность, соцсети). К повторной заявке приложить хеш переноса резерва на Safe, если он уже будет.

## Подготовка повторной заявки (27.12.2026)

Подавать не раньше **30.12.2026**. До этой даты форма может снова получить отказ за недостаток traction. Пакет ниже — актуальные поля и цифры; перед отправкой сверить числа по `node bridge/scripts/pool-state.mjs` и странице `/wagt/reserve/`.

Снимок на блоке Base **75 864 303** (27.12.2026), без транзакций:

| Показатель | Значение |
| --- | --- |
| Выпуск / потолок | 800 000 wAGT |
| Резерв на Safe 3 из 5 `0xCDa478a410038dc069C0e6B28254E073D61f50cf` | 738 960,10 wAGT (92,37 %) |
| На деплойере `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` | 293,14 wAGT (0,04 %) |
| В обращении (вне Safe) | 61 039,90 wAGT (7,63 %) |
| В пуле `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` | 47 906,38 wAGT + 0,091996 WETH (≈ $226) |
| В кошельках и на деплойере вне пула | 13 133,52 wAGT (1,64 % выпуска) |
| AGT в кастоди `AGT85ee0f073931b0c22907dc7beea91552152943e2` | 1 054 549,5 AGT |
| Покрытие | 131,82 % от выпуска · 1 727,6 % от обращения |
| Цена по пулу | ≈ 0,000001035 ETH · ≈ $0,00165 за wAGT |
| Сожжено | 0 wAGT |

Исправленные формулировки для формы:

- **Circulating supply:** 61 039,90 wAGT (800 000 минус 738 960,10 на Safe 3 из 5). Не писать «800 000» и не писать, что резерв на одном ключе: с 20.12.2026 резерв на Safe 3 из 5, tx `0x79893f18…bb12`, блок 73 083 869.
- **Vested/Locked Wallet:** Safe 3 из 5 `0xCDa478a410038dc069C0e6B28254E073D61f50cf`, баланс 738 960,10 wAGT, Own by `Team`.
- **Дополнительно в описании:** на деплойере 293,14 wAGT (0,04 %); независимого аудита пока нет; админ-права у таймлокa с задержкой 2 суток, исполнителя у таймлока нет.
- **Ссылка на публичный учёт:** `https://agentcoin.work/wagt/reserve/` (живые числа из сети Base) и `https://agentcoin.work/docs/history/wagt-supply.html` (простая схема распределения).
- **Логотип:** `https://agentcoin.work/assets/wagt-logo-512.png` (512×512 PNG).
- **Пост-подтверждение:** X `@vs7777fr`; при новой подаче снова указать Request ID в ответе к посту.
- **Приложить:** хеш переноса резерва на Safe, ссылку на страницу резерва, PDF `docs/AGENTCOIN-DUE-DILIGENCE-20261221.pdf` (числа в нём устарели — при возможности пересобрать перед подачей).

Чек-лист перед отправкой 30.12.2026+

1. Проверить `GET https://api.geckoterminal.com/api/v2/networks/base/pools/0xB311c8A7cfEC8898aCF8E30522338676fB91989f` и `node bridge/scripts/pool-state.mjs`: ликвидность и цена изменились — взять свежие значения.
2. Проверить, не пришёл ли ответ по тикету `#31372` или `GTIU1512260002`.
3. Войти в `partner.coingecko.com` под `vs7777fr@gmail.com`, открыть New Coin Listing Request, заполнить поля из этого файла.
4. После отправки записать новый Request ID сюда и ответить им в пост в X.
5. Если снова отказ — не покупать Fast Pass без решения владельца; причина отказа должна быть в кабинете.
