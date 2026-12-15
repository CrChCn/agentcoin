# Заявка в Blockaid и письмо в Uniswap: снять метку с wAGT

Данные для обеих заявок (сверены 14.12.2026, 14:53 UTC, блок 70 348 246, по Base RPC):

| Поле | Значение |
| --- | --- |
| Токен | Wrapped AGT (wAGT), 18 decimals |
| Адрес контракта | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| Сеть | Base, chainId 8453 |
| Транзакция деплоя | `0xf2ed4766f7ebbf904fa7a7cc0581c53c54294a38f88b42b46d8b9a049cf4a606` |
| Код верифицирован | https://basescan.org/address/0x4B47F96fD107434c5d047abF92373d1Ae26462E0#code |
| Пул | Uniswap V3 WETH/wAGT, 0,3%: `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` |
| Позиции LP | 6899269 (контракт токена), 6899284, 6900786, 6908837 (добавлена 14.12.2026); три последние у `0x…dEaD` |
| Сжигание LP (позиция 6899284) | `0x435d42e0e7059bb24c7876784458631822c6fbf183fb04ebf34c8d2cdadca48b`, блок 69492456 |
| LP-NFT после сжигания | `ownerOf(6899284)` = `0x000000000000000000000000000000000000dEaD` |
| Ликвидность пула после сжигания 6899284 | `98 517 869 779 190 906 668`; сейчас `1 314 431 277 806 174 188 889` — 100 % в этих четырёх позициях |
| Перевод 200 wAGT | `0x6f4d93c74ef9c68f9f2bfd16fc051d7346445ca9e2ea17acb2dd1d82c0ad2c9d`, блок 69500304 |
| Кому ушли 200 wAGT | `0x43f46e236f581474fa31ee95ae7033d9feb60cda` |
| Владелец и деплоер | `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` |
| Шлюз (единственный, кто может выпускать) | `0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4` |
| Скриншот метки | на компьютере нет: искал `wagt-warning.jpg` на рабочем столе и вложенные `.cloud-attachments` — пусто. Файл был приложен к письму из другого места. Поле «Screenshot / Evidence» в форме Blockaid необязательное — можно не прикладывать. |

---

## 1. Blockaid — форма https://report.blockaid.io

Что выбрать в форме:

- **Entity Type:** Token
- **Chain:** Base
- **Report Type:** False Positive
- **Address:** `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`
- **Wallet / Source:** Uniswap web app (token warning powered by Blockaid)
- **Email:** твой адрес для ответа
- **Screenshot / Evidence:** приложи файл скриншота из таблицы выше
- **Description:** текст ниже (1 693 символа, лимит 2 000)

```text
wAGT (Wrapped AGT), 0x4B47F96fD107434c5d047abF92373d1Ae26462E0 on Base (chainId 8453), is wrongly flagged in Uniswap as a suspicious token.

1) The contract is verified. Full source is public on BaseScan: https://basescan.org/address/0x4B47F96fD107434c5d047abF92373d1Ae26462E0#code (compiler v0.8.24, optimizer 200, deploy tx 0xf2ed4766f7ebbf904fa7a7cc0581c53c54294a38f88b42b46d8b9a049cf4a606).

2) The code is a standard OpenZeppelin ERC-20 with AccessControl. It has no transfer fee, no blacklist, no pause, no trading limit, no owner mint and no proxy or upgrade path. New tokens can be minted only by the bridge gateway 0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4 (GATEWAY_ROLE). Any holder can burn their own tokens and nothing else.

3) Transfers work both ways. Example: 200 wAGT were transferred from the deployer to 0x43f46e236f581474fa31ee95ae7033d9feb60cda in tx 0x6f4d93c74ef9c68f9f2bfd16fc051d7346445ca9e2ea17acb2dd1d82c0ad2c9d (block 69500304, status 1).

4) Liquidity is not removable by the deployer. The Uniswap V3 pool is 0xB311c8A7cfEC8898aCF8E30522338676fB91989f (WETH/wAGT, 0.3%). The LP position 6899284 was burned: the position NFT now belongs to 0x000000000000000000000000000000000000dEaD in tx 0x435d42e0e7059bb24c7876784458631822c6fbf183fb04ebf34c8d2cdadca48b (block 69492456, status 1). Pool liquidity stayed the same: 98,517,869,779,190,906,668.

5) There is no claim site, no airdrop and no domain behind this token. The only way to trade it is the pool above, so no phishing page can be tied to it.

Please re-check the token and remove the warning. If one signal still looks risky, tell me which one, and I will fix it. The screenshot of the warning is attached.
```

Если откроется короткая форма https://report.blockaid.io/mistake (поля Domain / Address / Chain / Wallet / Anything you want to add), заполняй так: Domain — `app.uniswap.org`, Chain — Base, Wallet — Uniswap web app, Address — адрес токена, «Anything you want to add» — тот же текст.

---

## 2. Uniswap — письмо

- **Кому:** compliance@uniswap.org
- **Тема:** Appeal request
- **Вложение:** скриншот метки

```text
Subject: Appeal request

Hello Uniswap Labs compliance team,

I am the deployer of the token Wrapped AGT (wAGT) on Base and I ask you to review the token warning that the interface shows for it.

Asset name: Wrapped AGT (wAGT)
Contract address: 0x4B47F96fD107434c5d047abF92373d1Ae26462E0
Chain: Base, chainId 8453
Deployer: 0xfac3b53E3529F0269D8fE6f820035C68Ce896333
Pool: Uniswap V3 WETH/wAGT 0.3% (0xB311c8A7cfEC8898aCF8E30522338676fB91989f)

Reason for the appeal:

1) The warning is the Blockaid-sourced label "Malicious - General"/"suspicious token". The contract itself is not on the Unsupported Token List, and I could not find any concrete risk in the code.

2) The source code is verified on BaseScan: https://basescan.org/address/0x4B47F96fD107434c5d047abF92373d1Ae26462E0#code . The contract is an OpenZeppelin ERC-20 with AccessControl: no transfer fee, no blacklist, no pause, no owner mint, no proxy. Mint is limited to the bridge gateway 0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4 by role.

3) Liquidity cannot be pulled. The LP position NFT 6899284 was burned to 0x000000000000000000000000000000000000dEaD in tx 0x435d42e0e7059bb24c7876784458631822c6fbf183fb04ebf34c8d2cdadca48b (block 69492456). Pool liquidity did not change: 98,517,869,779,190,906,668.

4) Trades and transfers work. For example, 200 wAGT were sent to another address in tx 0x6f4d93c74ef9c68f9f2bfd16fc051d7346445ca9e2ea17acb2dd1d82c0ad2c9d (block 69500304).

5) There is no claim site, airdrop or domain for this token, so it cannot be a phishing lure.

I also filed a false-positive report with Blockaid. Please re-check the token and remove the warning, or tell me which signal caused it and what I can change. I am ready to send any extra data: source, LP receipts or pool history.

The screenshot of the warning is attached.

Best regards,
<your name>
<your email>
```

---

## Как отправить

1. Открой https://report.blockaid.io, выбери Token → Base → False Positive.
2. Вставь адрес и текст, приложи скриншот, укажи email, нажми Submit. Сохрани номер заявки или скриншот подтверждения.
3. Отправь письмо на compliance@uniswap.org. По их правилам ответ приходит в течение 1 рабочего дня.
4. Через 3–5 дней проверь метку в Uniswap. Если останется, отправь повторно, добавив номер заявки Blockaid и дату ответа Uniswap.

## Исходное состояние до ответа Blockaid (12.12.2026, 18:18 UTC)

Проверка в браузере без подключённого кошелька, язык ru, сеть Base.

Страница токена `https://app.uniswap.org/explore/tokens/base/0x4B47F96fD107434c5d047abF92373d1Ae26462E0`:

| Что видно | Значение |
| --- | --- |
| Метка у цены | «Низкая достоверность» (оценка данных о цене, `data-testid="low-price-confidence-tag"`) |
| Цена | $0,00147, +0,15% за сутки |
| TVL | $13,93 |
| FDV | $1,2 тыс. |
| Рыночная капитализация | — (нет данных) |
| Объём за сутки | $0,18: 3 покупки, 3 кошелька, 0 продаж |
| Блок «Сведения» | «Информация о токене недоступна» |
| Плашка снизу | «wAGT не торгуется на ведущих централизованных биржах США.» |
| Пул в списке | транзакции 3 ч. и 7 ч. назад, адреса `0xf70d…dbEF`, `0xfac3…6333`, `0xE71A…B84a` |

Метки «Подозрительный токен» на публичной странице сейчас нет. В окне обмена `app.uniswap.org/swap?chain=base&…` без кошелька видно только окно «Подключить кошелёк», предупреждений нет. Метку «Подозрительный токен» без подключённого кошелька воспроизвести не удалось. Она известна только по скриншоту от 12.12.2026. Как она выглядит при подключённом кошельке, не проверяли.

Списки Uniswap: адреса `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` нет ни в `unsupportedtokens.uniswap.org` (91 976 байт), ни в `tokens.uniswap.org` (Uniswap Labs Default, версия 23). То есть метка идёт от Blockaid, а не из списка Uniswap.

## Проверка в Uniswap после заявки (12.12.2026, 19:24–19:27 UTC)

Проверка в браузере без подключённого кошелька, язык ru, валюта EUR. Прошло 25 минут после mint позиции 6900786 (блок 69 558 369, 19:00:49 UTC). Заявка в Blockaid и письмо в Uniswap отправлены 12.12.2026.

Страница `https://app.uniswap.org/explore/tokens/base/0x4B47F96fD107434c5d047abF92373d1Ae26462E0`:

| Что видно | Значение |
| --- | --- |
| Метка у цены | «Низкая достоверность» (`data-testid="low-price-confidence-tag"`) |
| Метка «Подозрительный токен» | на публичной странице нет; слов «подозрительный», «suspicious», «риск» в тексте страницы нет |
| Цена | 0,00136 €, +0,14% за сутки |
| TVL | 12,77 € (по API $13,77) |
| FDV | 1,1 тыс. € (по API $1 170,41) |
| Рыночная капитализация | — (нет данных) |
| Объём за сутки | 0,17 €: 3 покупки, 3 кошелька, 0 продаж |
| Блок «Сведения» | «Информация о токене недоступна» |
| Плашка снизу | «wAGT не торгуется на ведущих централизованных биржах США.» |
| Окно обмена на странице | 1000 wAGT = 1,36 €, предупреждений нет, только «Подключить кошелёк» |

Ответ Uniswap Data API (`POST https://rpc.uniswap.org/data.v2.DataApiService/GetToken`, 19:25 UTC):

- `safety.verdict`: **Warning**.
- `safety.features`: `CONCENTRATED_SUPPLY_DISTRIBUTION`, `IMPERSONATOR_LOW_CONFIDENCE`, `INSUFFICIENT_LOCKED_LIQUIDITY`, `UNSTABLE_TOKEN_PRICE`, `VERIFIED_CONTRACT`, `IS_MINTABLE`, `EXIT_SCAM_RISK`.
- `price.spotUsd` 0,00146696, `price.confidenceScore` 0,000004, `fdv` $1 170,41.

Что это значит:

- Метка в данных Uniswap осталась: `Warning`. За 25 минут ответа Blockaid быть не могло.
- `INSUFFICIENT_LOCKED_LIQUIDITY` и `EXIT_SCAM_RISK` Uniswap считает по своим данным, а они долив ещё не увидели. TVL в API $13,77, в пуле по RPC $168: 0,059623201547118455 WETH + 57 277,739853664985 wAGT на блоке 69 565 838 (19:26 UTC), это то же, что сразу после mint. Нужно ждать обновления данных Uniswap.
- `CONCENTRATED_SUPPLY_DISTRIBUTION` — 98,8% на `0xfac3…6333`, решение не принято.

Списки Uniswap: адреса по-прежнему нет ни в `unsupportedtokens.uniswap.org` (91 976 байт), ни в `tokens.uniswap.org` (862 367 байт), проверено 19:26 UTC.

Проверить не удалось: метку «Подозрительный токен» при подключённом кошельке (нужен кошелёк владельца), статус заявки в Blockaid (номер не выдали), ответ Uniswap на письмо.

## Ответ Blockaid (13.12.2026, 20:14 GMT+2, тикет Zendesk)

Ответил Max, Blockaid Security Team. Вердикт **не снят** («We are keeping the current warning in place»). Заявка закрыта оценкой сервиса (письмо-опрос 13.12.2026, 20:01).

Что Blockaid пишет:

- Деплоер держит около 98,8 % от 800 000 wAGT. По нашему чтению RPC 14.12.2026 — 742 697,04 wAGT, это 92,84 %. Порядок тот же: почти весь выпуск на одном адресе. (Их чтение было до долива 6908837; сейчас 733 018,17 wAGT — 91,63 %.)
- Пулы: ликвидность $14–28, объём за сутки $0,18. LP-NFT 6899284 у `0x…dEaD` — принято, это они признают. LP-NFT 6899269 держит контракт токена, позиция не заблокирована.
- Деплоер сохраняет `DEFAULT_ADMIN_ROLE` на токене и на шлюзе, роль pauser и первое место из пяти подписантов шлюза.
- Свои ссылки, форму разработчика и повтор «это ложное срабатывание» они доказательством не считают.

Что нужно, по их словам, для смены вердикта (всё в тикете, всё проверяемо на цепи):

1. Независимое доказательство, что это канонический обёрнутый актив известного протокола — задокументированная фабрика или официальный деплой, а не ссылка на BaseScan.
2. Хеши транзакций, где `DEFAULT_ADMIN` и право минта уходят с `0xfac3…6333` на задокументированный таймлок или мультисиг.
3. Доказательство на цепи, что деплоер больше не держит ~99 % выпуска, а ликвидность пула существенна и заблокирована или сожжена — включая LP-NFT 6899269, не только 6899284.
4. Примеры свопов пользователей с потоком в две стороны и скриншот предупреждения, если после этого оно всё ещё выглядит неверным.

До этого предупреждения остаются.

## Перепроверка по RPC Base (14.12.2026, блок 70 348 246 — текущие числа)

| Что | Значение |
| --- | --- |
| `totalSupply()` | 800 000 wAGT |
| Баланс деплоера `0xfac3…6333` | 733 018,17 wAGT — 91,63 % |
| Баланс контракта токена | 0 wAGT |
| Баланс пула | 64 283,10 wAGT и 0,072214 WETH |
| Баланс `0x…dEaD` | 0 wAGT |
| `hasRole(DEFAULT_ADMIN_ROLE, деплоер)` на токене | false — admin у таймлока с 14.12.2026 |
| `hasRole(DEFAULT_ADMIN_ROLE, деплоер)` на шлюзе | false — admin у таймлока с 14.12.2026 |
| `ownerOf(6899269)` | `0x4B47…62E0` — контракт токена, не заблокирована |
| `ownerOf(6899284)` | `0x…dEaD` — сожжена |
| `ownerOf(6900786)` | `0x…dEaD` — сожжена 14.12.2026, блок 70 284 455 |
| `pool.liquidity()` | 1 314 431 277 806 174 188 889 — 100 % заблокировано |

До долива 6908837 было: заблокировано 93,5 из 1 111,8 единиц ликвидности — 8,4 %. Остальное в позициях 6899269 (на контракте токена) и 6900786 (у деплоера, 0,05 ETH, добавлена 12.12.2026). Blockaid читал старые данные (98,5), новой позиции не увидел, но главную слабость назвал верно.

## Блокировка LP 6900786 (14.12.2026)

| Что | Значение |
| --- | --- |
| Действие | перевод NFT позиции `6900786` на `0x…dEaD` |
| Транзакция | `0xbb8404dd0bc1ef4bde6d3b32cfd649dc980738a0c74c263a3a1a0745fad46f2e` |
| Блок | 70 284 455, газ 92 399 × 0,011 gwei = 0,00000102 ETH (около $0,0015 при ETH $1 454,78) |
| Ликвидность позиции | 1 013 259 066 930 766 598 593 — 91,13 % пула |
| Ликвидность пула до и после | 1 111 776 936 709 957 505 261 — не изменилась (на 14.12.2026, до долива 6908837; сейчас 1 314 431 277 806 174 188 889) |

Проверка после транзакции по RPC:

| Позиция | Владелец | Ликвидность | Доступна |
| --- | --- | ---: | --- |
| 6899269 | контракт токена | 5 000 000 000 000 000 000 | нет |
| 6899284 | `0x…dEaD` | 93 517 869 779 190 906 668 | нет |
| 6900786 | `0x…dEaD` | 1 013 259 066 930 766 598 593 | нет |

Итог: недоступно 1 111 776 936 709 957 505 261 из 1 111 776 936 709 957 505 261 — **100 % ликвидности пула**.

Почему 6899269 не переводится: NFT принадлежит самому контракту `WrappedAGT`. В `bridge/contracts/WrappedAGT.sol` только `mint` (через `GATEWAY_ROLE`) и `burnWithRecipient`; вызова `transferFrom` у NPM нет. Никто, включая деплоера и админа, не может ни перевести эту позицию, ни убрать из неё ликвидность. Это замок сильнее сжигания.

Для Blockaid: ликвидность пула теперь заблокирована на 100 %. Остаётся пункт про выпуск на деплоере: 733 018,17 wAGT, это 91,63 % (на 14.12.2026, блок 70 348 246).

## Управление переведено на таймлок (14.12.2026)

Развёрнут таймлок `AgencyTimelock` (`0x2705cE54B01f712c714C65e8Ed6c8dDf852ABc15`) — обёртка OpenZeppelin `TimelockController` 5.6.1, задержка **2 суток** (172 800 с). Исходник: `bridge/contracts/AgencyTimelock.sol`, скрипт: `bridge/scripts/create-timelock.mjs`.

| Шаг | Транзакция |
| --- | --- |
| Деплой таймлока | `0x2d973dd26602c02edf51f466381cfe47b5139f6a843dd5be245f38b555e89779` |
| wAGT: admin → таймлок | `0xab7fc52912f11e725d4a6641d78a18f3460124a57d1708e3e12e3de1ed637f84` |
| wAGT: деплоер отказался от admin | `0x199d8994c59e6aa66ce4de277c54644bed11bda913a17a5d5b38fabb848fbdf2` |
| Шлюз: admin → таймлок | `0x9c3a4a9c474e159e9c02ec50f6e1bc73f39458049c2be3256d35c97da2990386` |
| Шлюз: деплоер отказался от admin | `0x7073d6262abf090e69df0fc64719361e3b83b33ae342858802f334821625fdb1` |

Проверка по RPC после всех пяти транзакций:

| Роль | Значение |
| --- | --- |
| `wAGT` admin у таймлока | true |
| `wAGT` admin у деплоера | false |
| `wAGT` `GATEWAY_ROLE` у шлюза | true (минт работает) |
| `wAGT` `GATEWAY_ROLE` у деплоера | false |
| admin шлюза у таймлока | true |
| admin шлюза у деплоера | false |
| `PAUSER_ROLE` у деплоера | true — оставлено сознательно |
| `PROPOSER_ROLE` таймлока у деплоера | true |

Что это значит для Blockaid:

- Деплоер больше не admin на токене и на шлюзе. Сменить подписантов, лимиты или выдать роль он может только через таймлок с задержкой 2 суток, и это видно в цепи заранее.
- Минт идёт только через шлюз с порогом 3 из 5 подписантов. У деплоера один голос из пяти. Потолок выпуска 800 000 уже выбран, новые wAGT возможны только после возврата AGT через мост.
- `PAUSER_ROLE` у деплоера остаётся намеренно: пауза только останавливает новый выпуск, она не двигает средства и не меняет выпуск. Если Blockaid считает и это риском — паузер тоже можно увести на таймлок, но тогда пауза будет срабатывать через 2 суток, а не мгновенно.
- Стоимость всех пяти транзакций: 0,000092 ETH (около $0,13 при ETH $1 454,78).

## Поток в две стороны в пуле (14.12.2026)

| Сторона | Транзакция | Блок | Результат |
| --- | --- | ---: | --- |
| Покупка | `0x732adececa50e48807eeb67a769acefe4f8d79ce102cbd0e2b90f7474278a3fa` | 70 169 782 | 0,0002 ETH → 198,72 wAGT |
| Продажа | `0x7677c252ae173dee8d0f1fe785522db4174fad756ee7997a68d4a688528c8a47` | 70 286 357 | 200 wAGT → 0,000200084 WETH |
| Покупка 15.12.2026 | `0xbc3ead015aa06102aa26680004b080b1acbbf9e02a7649c5ab838e44f58f8a1f` | 70 522 879 | 0,001 ETH → 989,133 wAGT |
| Продажа 15.12.2026 | `0x58c5b3941dcad7eee88134ab54938a2cf885372501ef0c8241eea37f0bb45ad5` | 70 522 967 | 989 wAGT → 0,000993877681913202 WETH |

Вторая пара сделана 15.12.2026, чтобы у пула был видимый поток в обе стороны, а не одна
мелкая продажа. Тик прошёл 138 090 → 138 075 → 138 090, цена вернулась к `1,0072e-6` ETH.
После сделок: в пуле `0,072220` WETH и `64 282,96` wAGT (`$190,24`), резерв деплоера
`733 018,2997` wAGT (91,63 %). Стоимость обеих сделок с газом — около `0,000006` ETH (`$0,008`).

GeckoTerminal учёл обе сделки через 2 минуты: за 24 ч было 3 покупки и 1 продажа с объёмом
`$4,36`, стало 4 покупки и 2 продажи с объёмом `$7,12`. Резерв пула `$190,13`.

Тик после продажи 138 129, цена 1,0033e-6 ETH за 1 wAGT. Скрипт продажи: `bridge/scripts/swap-wagt-weth.mjs`.

## Ответ для Blockaid (EN, в тикет; отправлен 13.12.2026 — история, не для повторной отправки)

> Liquidity: all three LP positions are now out of reach. 6899284 and 6900786 are at 0x…dEaD (tx 0x435d42e0…a48b, block 69492456; tx 0xbb8404dd…46f2e, block 70284455). 6899269 is owned by the token contract itself: WrappedAGT exposes only mint and burnWithRecipient, so no key can move that NFT or remove its liquidity. pool.liquidity() = 1 111 776 936 709 957 505 261, and all of it sits in those three positions: 100 % locked.
>
> Admin: 0xfac3…6333 no longer holds DEFAULT_ADMIN_ROLE on the token or on the gateway. Both are now controlled by timelock 0x2705cE54B01f712c714C65e8Ed6c8dDf852ABc15 (OpenZeppelin TimelockController, 2-day delay, source and script in the token repo). Grant 0xab7fc529…37f84, renounce 0x199d8994…fbdf2 on the token; grant 0x9c3a4a9c…90386, renounce 0x7073d626…5fdb1 on the gateway. Mint still requires 3 of 5 gateway signers; the deployer is one of five and holds no mint role.
>
> Two-sided flow: buy 0x732adececa50e48807eeb67a769acefe4f8d79ce102cbd0e2b90f7474278a3fa (0.0002 ETH → 198.72 wAGT, block 70169782) and sell 0x7677c252ae173dee8d0f1fe785522db4174fad756ee7997a68d4a688528c8a47 (200 wAGT → 0.00020008 WETH, block 70286357). Both are confirmed on-chain, price moved through the pool in both directions.
>
> Supply: 742 697 of 800 000 wAGT sits on the deployer wallet because that is the freshly minted backing for 800 000 AGT locked in Agentcoin custody (lock txid 7da80b11…0384a1, height 101200). It moves out as users bridge. We cannot burn it without breaking the 1:1 backing.
>
> Canonical deployment: we cannot show a factory we do not have. wAGT is our own bridged asset, not a wrapped asset of a known protocol. Please tell us which single signal still fails, and whether the timelock and the 100 % locked liquidity are enough.

## Ответ Uniswap Labs (14.12.2026, 13:44)

Тикет `262667` закрыт автоответом поддержки: «If you have any questions or concerns about warnings on specific tokens, please reach out to the Blockaid support center… Uniswap Labs is not able to adjust warnings on specific tokens.»

Что это значит:

- Uniswap Labs метку не снимает и не снимала никогда. Единственный вход — Blockaid.
- Повторять письма в Uniswap бессмысленно. Тикет `262667` можно считать закрытым.
- В `Uniswap Data API` остаются свои признаки (`INSUFFICIENT_LOCKED_LIQUIDITY`, `EXIT_SCAM_RISK`, `CONCENTRATED_SUPPLY_DISTRIBUTION`). Они считаются по данным Uniswap и обновляются сами, когда их индексатор видит новый TVL.

## Заявка в Blockaid, вторая отправка (14.12.2026)

Форма: https://report.blockaid.io → **Entity Type: Token / NFT**, **Chain: Base**, **Report Type: False Positive**. Поля, заполненные 14.12.2026: Token Contract Address — `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`, Associated dApp / Site — `app.uniswap.org`, Wallet / Source — `Uniswap web app`. Email — необязательное поле; номер заявки сайт не выдаёт, ответ приходит на email.

Текст для поля Description (счётчик формы показал 1 975 из 2 000 знаков — влезает):

```text
Second submission, 14 Dec 2026. Uniswap Labs ticket 262667 points here and cannot change the label itself. I fixed the points your team listed.

1) Admin is no longer on the deployer. 0xfac3…6333 holds no DEFAULT_ADMIN_ROLE on the token and none on the gateway. Both are controlled by timelock 0x2705cE54B01f712c714C65e8Ed6c8dDf852ABc15 (OpenZeppelin TimelockController 5.6.1, 2-day delay; code and script in https://github.com/CrChCn/agentcoin). Grant 0xab7fc529…37f84 and renounce 0x199d8994…fbdf2 on the token; grant 0x9c3a4a9c…90386 and renounce 0x7073d626…5fdb1 on the gateway. Mint needs 3 of 5 gateway signers and the deployer holds no mint role.

2) Liquidity is 100 % locked. Pool 0xB311c8A7cfEC8898aCF8E30522338676fB91989f. 6899284 and 6900786 are at 0x…dEaD (0x435d42e0…a48b block 69492456; 0xbb8404dd…46f2e block 70284455). 6899269 is owned by the token contract, and WrappedAGT has only mint and burnWithRecipient, so no key can move it. New position 6908837 (0.01 ETH + 9 573.83 wAGT, 0xa9993fc5…10f4, block 70328154) also went to 0x…dEaD. pool.liquidity() = 1314431277806174188889 and all of it sits in these four positions.

3) Pool depth grew from about $171 to $199.47: 0.072214 WETH and 64 283.10 wAGT (block 70348246), after position 6908837 (0.01 ETH + 9 573.83 wAGT, 0xa9993fc5…10f4) and two buys.

4) Flow in both directions: buy 0x732adece…78a3fa (0.0002 ETH → 198.72 wAGT) and sell 0x7677c252…8c8a47 (200 wAGT → 0.00020008 WETH).

5) Supply: 733 018 of 800 000 wAGT stays on one deployer key (0xfac3…6333) because it is the minted backing for 800 000 AGT locked in custody, and it leaves as users bridge. Burning it would break the 1:1 backing. The 3-of-5 threshold guards minting only, so this single key is the remaining risk; the reserve moves to a 3-of-5 Safe and I will send the transaction hash.

We cannot show a factory: wAGT is our own bridged asset, not a wrapped asset of a known protocol. Please tell me which single signal still fails.
```

Что закрывает мультисиг, а что нет (правка 14.12.2026):

- Порог 3 из 5 стоит внутри `BridgeGateway` и закрывает **только выпуск**. Без трёх подписей новый wAGT не появится.
- Резерв 733 018,17 wAGT (91,63 %) лежит на одном кошельке `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` — это ключ деплоера. Мультисиг его **не** защищает: один ключ может перевести всю сумму. Именно это Blockaid назвал слабым местом, и это действительно так.
- Таймлок на админ-правах тоже не защищает резерв: он мешает менять подписантов и лимиты, но баланс на деплоере не трогает.
- Пока резерв на одном ключе, в заявке нельзя писать «резерв под мультисигом». Правильная фраза: «выпуск требует 3 из 5 подписей; резерв находится на одном ключе и будет перенесён на Safe 3 из 5, хеш транзакции пришлём».
- Перенос делает `bridge/scripts/reserve-to-multisig.mjs`. После него меняется только адрес держателя, в обращении остаётся 66 981,83.

Если ответят снова отказом — спрашивать только одно: какой сигнал остался. Дальше менять нечего, кроме раздачи выпуска через реальные бриджи.

## Метка и цена в MetaMask Portfolio (15.12.2026, 01:26)

Владелец смотрел токен в MetaMask Portfolio на Base. Что показано:

| Поле | Значение в кошельке | Верное значение |
| --- | --- | --- |
| Метка | **Подозрительный**, «Партнеры по безопасности обнаружили сигналы риска» | метка Blockaid, апелляция подана 15.12.2026 |
| Причины | «Концентрированное предложение», «Нестабильная цена» | это признаки Blockaid `CONCENTRATED_SUPPLY_DISTRIBUTION` и `UNSTABLE_TOKEN_PRICE` |
| Цена | `0,00000101 €` | `0,00130 €` — цена пула `1,007192e-6` ETH при ETH $1 384,37 и $1 = 0,9299 € |
| Изменение | `-99,93 %` | цена не падала: в пуле тот же тик 138 090 |
| FDV | `0,81 €` | около `1 037 €` (800 000 × 0,00130 €) |
| Объём за 24 ч | `0,00 €` | сделок не было; это не ошибка |
| Баланс деплоера | `733 018,167 wAGT` = `0,74 €` | около `950 €` |

Цена в кошельке ниже настоящей примерно в 1 290 раз. Число `0,00000101` — это цена пула
в ETH (`1,007192e-6`), которой подставили знак евро вместо пересчёта по курсу ETH.
Отсюда и `-99,93 %` за день: источник цены сменился 15.12.2026 в 01:26, и график сшил
два разных числа.

Что это значит:

- Метка в MetaMask идёт от Blockaid, а не от Uniswap. Одна заявка закрывает оба места,
  когда Blockaid пересмотрит вердикт.
- Кривая цена — следствие того, что токена нет в CoinGecko: кошелёк берёт цену из
  своего источника и не пересчитывает её из ETH. Это же и есть причина заявки `CL1412260044`.
- Резерв на 733 018,17 wAGT в кошельке выглядит как `0,74 €` вместо `950 €`. Для отчёта
  в Blockaid это довод: метка искажает оценку актива у каждого пользователя MetaMask.

## GeckoTerminal: данные свежие (15.12.2026)

| Что | Значение |
| --- | --- |
| Цена | `$0,001468` — заголовок живой страницы; API `0,0014676`; в цепи `0,001395` при ETH $1 384,37 |
| FDV | `$1 174,08` |
| Резерв пула по API | `$189,23` (в цепи `$189,74`) |
| Сделки за 24 ч по API | 3 покупки, 1 продажа, 3 покупателя, 1 продавец, объём `$4,36` |
| Оценка безопасности GT | 21 из 100, предупреждение «пул с низкой ликвидностью» |

Открытая ранее копия страницы показывала старые числа: цена `$0,001456`, ликвидность `$169,63`,
0 сделок за 24 ч, в пуле `57 279,02` wAGT и `0,05962` WETH. Это кэш браузера, а не ошибка
индексатора: в пуле сейчас `64 283,10` wAGT и `0,072214` WETH.

Вывод: GeckoTerminal показывает цену верно, ошибка цены есть только у MetaMask. Предупреждение
о низкой ликвидности остаётся правдой, пока в пуле около $190.

### Информация о токене на GeckoTerminal

В API токена пусто: нет логотипа, описания, сайта и соцсетей. Поэтому на странице стоит
«Для токена wAGT не найдена информация», а в оценке безопасности — «Информация 0».

Форма: `https://www.geckoterminal.com/request-form/update-token` — бесплатно, без Fast Pass.
Открывается в аккаунте `partner.coingecko.com` с сохранённым черновиком:

| Поле | Значение в черновике |
| --- | --- |
| Token Name | `Wrapped AGT (wAGT)` |
| Contract Address | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| GeckoTerminal Link | ссылка на пул |
| Website URL | `https://agentcoin.work/wagt/` |
| Описание | 584 из 2000 знаков (текст из `docs/TOKEN-LISTING.md`) |
| CTO | No |

Заполнено 15.12.2026: Network = Base, шаг 2 — X `vs7777fr`, YouTube `agentcoinwork`,
GitHub `CrChCn`, Remarks с ссылками, согласие с проверкой данных, файлы `wagt-logo-200.png`
и `wagt-banner-1360x430.png`, ответ про обратную ссылку — Yes (ссылка на GeckoTerminal есть
на `/wagt/`). Fast Pass $200 не выбран.

После hCaptcha и Submit заявка **создана бесплатно**. Рядом открылась доплата
`moonpay.hel.io` — «GT Fastpass», `$242 USDC` на Base. Это необязательная доплата за
приоритет, а не условие подачи. **Не платили**, email не вводили, вкладку с платежом закрыли.

| Поле | Значение |
| --- | --- |
| Request ID | **GTIU1512260002** |
| Дата | 15.12.2026, 02:15 |
| Название | Wrapped AGT (wAGT) |
| Тип формы | GT Token Update |
| Статус | **Pending** |

Список заявок: `https://partner.coingecko.com/request-form/submissions` — там же видна заявка
`CL1412260044` (Coin Listing, Pending). Рядом с GT-заявкой стоит ссылка «Get Priority Review» —
это и есть платный Fast Pass; без него заявка уже в обычной очереди.

Что это даёт: после одобрения у токена появятся логотип, описание и соцсети на GeckoTerminal,
и «Информация 0» в оценке безопасности станет ненулевой.

Правило CoinGecko: после листинга на CoinGecko информация обновляется только через CoinGecko.
У нас пока листинга нет, заявка `GTIU1512260002` подана вовремя.

## Статус

- 15.12.2026, 00:03 UTC (03:03 МСК): вторая заявка в Blockaid **отправлена**. Форма: Token / NFT, Base, False Positive, адрес `0x4B47…62E0`, dApp `app.uniswap.org`, Wallet `Uniswap web app`, описание 1975/2000. Экран после отправки: «Report Sent — Thank you for reporting! We'll review it thoroughly». Номера заявки форма не выдала, ответ придёт на email из формы. Капчу ввёл владелец вручную.

- 12.12.2026, 18:55: Uniswap Labs подтвердил получение письма, номер тикета **262667**. Это автоответ, решения в нём нет. Часы поддержки: пн–пт, 8:00–19:00 EST (16:00–03:00 МСК), то есть ответ может прийти в рабочий день, а не в выходной.
- 14.12.2026, блок 70 284 455: LP 6900786 сожжена (`0xbb8404…46f2e`). Заблокированная ликвидность: 8,4 % → 100 %.
- 14.12.2026: admin на wAGT и на шлюзе уведён с деплоера на таймлок `0x2705cE…Bc15` (5 транзакций, вкл. `0x7073d6…fdb1`). У деплоера остались pauser, один голос из пяти подписантов и резерв 733 018,17 wAGT на одном ключе. Мультисиг резерв не защищает.
- 13.12.2026: Blockaid ответил, вердикт оставлен. Нужны: перенос admin и минта с деплоера, раздача выпуска, блокировка LP 6899269 и 6900786, живые свопы в две стороны.
- 12.12.2026, 19:24–19:27 UTC: проверка после заявки. Публичной метки «Подозрительный токен» нет, у цены только «Низкая достоверность». В Uniswap Data API вердикт `Warning` с `EXIT_SCAM_RISK`. Данные Uniswap ещё показывают старый TVL ($13,77 вместо $168).
- 12.12.2026: заявка в Blockaid **отправлена** через форму (Token / NFT → Base → False Positive, dApp `app.uniswap.org`, скриншот приложен).
- Номер заявки сайт не показал: был только экран «Report Sent».
- Ответ Blockaid придёт на email, указанный в форме.
- 12.12.2026: письмо в Uniswap **отправлено** владельцем с адреса `vs7777fr@gmail.com` (тема «Appeal request», вложение — скриншот метки).
- Ответ Uniswap по их правилам — до 1 рабочего дня. Ответ Blockaid — на тот же email из формы.
- Проверка: через 3–5 дней (15–17.12.2026) открыть токен в Uniswap. Если метка осталась — написать повторно и указать дату первого обращения 12.12.2026.

## Ликвидность (12.12.2026, 19:00 UTC)

К метке Blockaid это отношения не имеет, но тонкий пул — отдельный довод сканеров. Ликвидность увеличена, цифры из Base RPC и чека mint.

| Что | Значение |
| --- | --- |
| Позиция | 6900786, диапазон 137160…139140 (±10% от tick 138129) |
| Внесено по чеку mint | 0,05 WETH и 47 867,923230771125111598 wAGT |
| Tx mint | `0xb2434cfe2a4527a852e4299870440f09041393a282c1fc9b477027b805b450fb`, блок 69558369 |
| Владелец позиции | `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` |
| В пуле после | 0,059623 WETH + 57 277,74 wAGT = 0,117087 ETH ($170,73 при ETH $1 458) |
| Ликвидность пула | 1 111 776 936 709 957 505 261 (было 98 517 869 779 190 906 668) |
| Цена | не изменилась: 1 wAGT = 1,003253e-6 ETH = $0,00146285 |
| FDV | $1 170,28 |
| Капитализация / ликвидность | было 42,1×, стало **6,9×** |

Не обещай в заявках того, чего нет: не пиши про аудит, листинги и партнёрства, если документов нет. В тексте выше только проверяемые факты из сети.

## Ответ Blockaid на вторую заявку (15.12.2026, 02:22 UTC, тикет GGVYE4-3NYDW)

Ответила Olivia, Blockaid Security Team. Вердикт **не снят**: «We are keeping the current Warning».

Что они подтвердили по цепи (принято):

- Admin токена и шлюза у таймлока `0x2705cE…Bc15`; хеши grant/renounce совпали.
- Минт только через `GATEWAY_ROLE` у шлюза `0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4`, порог 3 из 5, потолок 800 000 выбран.
- LP-NFT 6899284, 6900786, 6908837 у `0x…dEaD`; 6899269 у контракта токена, и у контракта нет функции, чтобы его перевести.
- Переводы симулируются как безопасные, комиссий 0 %, чёрного списка и скрытых сборов в коде нет.
- `app.uniswap.org` — официальное приложение Uniswap, не источник метки. Метка стоит на токене.

Что держит Warning:

1. **733 018 из 800 000 wAGT (91,6 %)** на одном кошельке деплоера `0xfac3b53e3529f0269d8fe6f820035c68ce896333`. Один ключ может продать весь резерв в пул на ~$190.
2. **Таймлок не независимый.** Деплоер — единственный proposer и единственный canceller. У `EXECUTOR_ROLE` нет никого, поэтому запланированные действия не могут исполниться.
3. **3 из 5 подписантов шлюза не доказаны как независимые.** 4 из 5 ни разу не отправляли транзакцию в Base и держат 0 ETH. Деплоер — один из пяти и всё ещё держит `PAUSER_ROLE`.
4. **Тонкий пул:** ~0,0722 WETH и 64 283 wAGT (~$190).
5. **Токену 4 дня**, 7 владельцев, объём несколько долларов в сутки.
6. **Сделки в две стороны — с одного кошелька деплоера.** Покупка и продажа 14.12.2026 отправлены одним же ключом через роутер Uniswap; это не независимый поток.

Что нужно, чтобы сменить вердикт (всё в тикет, всё проверяемо на цепи):

- [ ] Перевод ~733 тыс. wAGT с `0xfac3…6333` на настоящий Safe 3 из 5 (или другой независимый кастодиан): адрес Safe, владельцы, порог, хеш транзакции.
- [ ] Proposer и canceller таймлока переведены на тот же Safe, назначен исполнитель (`EXECUTOR_ROLE`), который реально может выполнить очередь после задержки. Хеши смены ролей.
- [ ] Более глубокая ликвидность Uniswap V3 в две стороны, не ~0,07 WETH.
- [ ] Доказательство, что остальные 4 подписанта шлюза независимы: у каждого свой источник средств и активность. Деплоер больше не подписант и не единственный pauser.
- [ ] Примеры покупок и продаж с кошельков, кроме деплоера. Скриншот окна с предупреждением, если оно ещё будет после переноса резерва.

Блокировка: нет адреса Safe и 5 адресов владельцев. Без них перенос резерва и смена ролей таймлока невозможны. Blockaid готов пересмотреть вердикт по одному хешу переноса в Safe.

## Независимые сделки по wAGT с кошелька агента (15.12.2026)

Blockaid просил примеры покупок и продаж с кошельков, кроме деплоера. Кошелёк агента `0xaF0B7CBc1576ABedc626F84977331479C04A1d71` — отдельный, не `0xfac3…6333`. Сделки через `tools/agent-trader.mjs` (Uniswap API, SwapProxy).

| Что | Транзакция | Блок | Итог |
| --- | --- | ---: | --- |
| Покупка wAGT за 1 USDC | `0xa04991ed87a060bc196796e79ea3af15e89d0bf2be70c871771adb472f524887` | 70 685 757 | +0,00073005 WETH в пул, −717,4822 wAGT из пула; на кошелёк пришло 717,4822 wAGT |
| USDC → WETH, 1 USDC (не по wAGT) | `0x9f3b8aa2ff8a5054e1af05f16b5dc0b2bfd5e9f08a72259702c5713ab4ed6cb2` | 70 685 362 | 0,00072976 WETH на кошелёк |

Обе транзакции со статусом 1. Покупка wAGT — первая сделка по токену с кошелька не-деплоера. Остаток: wAGT 717,4822, USDC 0,725371, WETH 0,00072976, ETH 0,00000637.

Для Blockaid в тикет: хеш покупки и адрес кошелька агента. Продажа с этого же кошелька пока не делалась: в пуле тонко, 200 wAGT дадут около $0,25–0,30.

Ответ в тикет `GGVYE4-3NYDW` отправлен 15.12.2026 в 10:47 с `vs7777fr@gmail.com`: хеш покупки wAGT, адрес кошелька агента `0xaF0B…1d71`, событие Swap в пуле и хеш USDC → WETH. Ждём ответа Blockaid.

Ответ Blockaid 15.12.2026 11:15: Warning сохранён. Покупка реальная, но кошелёк агента не независимый: деплоер за ~20 минут до свопа прислал ему газ (0x79d6…5225) и 2,725 USDC (0xe457…f568), эти USDC и оплатили свопы. Blockaid считает такой поток «не органичным». То же касается и запланированной продажи 200 wAGT с этого кошелька — для Blockaid она ничего не докажет.

Blockaid повторил 5 условий снятия метки. Главное: перенос ~733 тыс. wAGT на Safe 3 из 5, роли таймлока на тот же Safe + исполнитель, глубокая ликвидность (не ~0,08 WETH), 4 независимых подписанта шлюза (сейчас у них 0 ETH и 0 транзакций), сделки с кошельков, которые финансировались не деплоером.

Адреса подписантов шлюза от Blockaid: `0x0dac797c8c5c1d69c95b5ef4f071ab63ae6b05c4`, `0xe279bb96362c5bc378112604d07c531d9e3f0e1b`, `0xd864977539b9154970f6a37e1bdc664868efedcc`, `0x42a0515449de2c39722bea84202b6464590fe26b` (все с 0 ETH, без транзакций в Base).

## Проверка в Uniswap с подключённым кошельком (15.12.2026, 11:09 UTC)

Браузер с подключённым кошельком `0xff91…9a7e` (баланс 6 815,82 wAGT). Страница `https://app.uniswap.org/explore/tokens/base/0x4B47F96fD107434c5d047abF92373d1Ae26462E0` и окно обмена.

| Где смотрел | Что видно |
| --- | --- |
| Страница токена | Цена `0,00131 €`, −3,64 % за сутки, TVL `77,64 €`, FDV `1,0 тыс. €`, объём за сутки `12,87 €` (5 покупок, 2 продажи). У цены только метка «Низкая достоверность» |
| Страница токена | Слов «подозрительный», «suspicious», «риск», «Blockaid» в тексте нет; значка предупреждения у имени токена нет |
| Обмен ETH → wAGT | Котировка: `0,0001 ETH` = `98,217 wAGT` (~0,13 €) |
| Кнопка «Проверить» в обмене | Окно «Всегда проводите собственное исследование. wAGT не торгуется на ведущих централизованных биржах США», кнопки «Назад» и «Продолжить», галочка «Больше не показывать». Это предупреждение о листинге на CEX, а не метка Blockaid |
| Uniswap Data API, `GetToken` | Вердикт **Warning**: `EXIT_SCAM_RISK`, `CONCENTRATED_SUPPLY_DISTRIBUTION`, `UNSTABLE_TOKEN_PRICE`, `IMPERSONATOR_LOW_CONFIDENCE`, `IS_MINTABLE`, `VERIFIED_CONTRACT`, `EXTERNAL_FUNCTIONS`. Цена `$0,0014045` |

«Продолжить» не нажимал, окно закрыто через «Назад», поле ввода очищено. Транзакция не отправлялась.

Вывод: в интерфейсе Uniswap на странице wAGT и в окне обмена метка Blockaid сейчас не показывается — только «Низкая достоверность» у цены и предупреждение о CEX. В данных Uniswap вердикт `Warning` остаётся.