# Заявка в Blockaid и письмо в Uniswap: снять метку с wAGT

Данные для обеих заявок (проверены 12.12.2026 по Base RPC и BaseScan):

| Поле | Значение |
| --- | --- |
| Токен | Wrapped AGT (wAGT), 18 decimals |
| Адрес контракта | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| Сеть | Base, chainId 8453 |
| Транзакция деплоя | `0xf2ed4766f7ebbf904fa7a7cc0581c53c54294a38f88b42b46d8b9a049cf4a606` |
| Код верифицирован | https://basescan.org/address/0x4B47F96fD107434c5d047abF92373d1Ae26462E0#code |
| Пул | Uniswap V3 WETH/wAGT, 0,3%: `0xB311c8A7cfEC8898aCF8E30522338676fB91989f` |
| Позиции LP | 6899269, 6899284; 6900786 — добавлена 12.12.2026 |
| Сжигание LP (позиция 6899284) | `0x435d42e0e7059bb24c7876784458631822c6fbf183fb04ebf34c8d2cdadca48b`, блок 69492456 |
| LP-NFT после сжигания | `ownerOf(6899284)` = `0x000000000000000000000000000000000000dEaD` |
| Ликвидность пула не изменилась | `98 517 869 779 190 906 668` |
| Перевод 200 wAGT | `0x6f4d93c74ef9c68f9f2bfd16fc051d7346445ca9e2ea17acb2dd1d82c0ad2c9d`, блок 69500304 |
| Кому ушли 200 wAGT | `0x43f46e236f581474fa31ee95ae7033d9feb60cda` |
| Владелец и деплоер | `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` |
| Шлюз (единственный, кто может выпускать) | `0xe2D87d2B13F877B11457Fa589a4ba3D563292Ae4` |
| Скриншот метки | `.cloud-attachments/20ae9a302fa7c035bfb64badee19d7ccc547c025c4c9b32eb877ba8b03187577.jpg` |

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

## Статус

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
