# BaseScan Token Info для wAGT: проверка и заявка

Проверено 24.12.2026 по публичным страницам BaseScan.

## Проверка перед подачей

| Что | Статус |
| --- | --- |
| Контракт wAGT `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` | Исходный код проверен: `Exact Match` (BaseScan показывает `Compiler Version`, вкладку `Contract`, метку `Verified`) |
| Создатель контракта (Contract Creator) | `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` |
| Карточка токена на BaseScan | Обычная: без логотипа, сайта, описания и соцсетей |
| Форма | `https://basescan.org/tokenupdate/` (кнопка `Update Token Info` в меню токена) |
| Стоимость | Бесплатно, обычная проверка занимает несколько дней. Платный Priority Support (24 часа) не нужен |

## Что требует BaseScan (по их правилам)

`https://info.basescan.org/how-to-update-token-info/` и `https://info.basescan.org/verifyaddress`:

1. Аккаунт BaseScan и вход в него (форма входа `basescan.org/login` — почта и пароль).
2. Проверенный исходный код контракта — выполнено.
3. Подтверждённое владение адресом контракта: подписать сообщение кошельком-создателем контракта (`0xfac3b53E…96333`) и вставить подпись в форму. Без этого форма заявку не примет.
4. Все поля заявки окончательные: после отправки изменить ничего нельзя.
5. Логотип: PNG 64×64 (или SVG 32×32), фон прозрачный, ссылка на скачивание публичная.
6. Сайт должен открываться, все ссылки на нём — работать.
7. Email: с домена проекта или тот, что указан на сайте.
8. Описание: нейтральное, без превосходных степеней («лучший», «самый быстрый» и т. п.).
9. Соцсети: полные ссылки, а не ники.

## Подготовленные значения полей

| Поле | Значение |
| --- | --- |
| Token Contract Address | `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` |
| Project Name | `Wrapped AGT` |
| Token Symbol | `wAGT` |
| Official Website | `https://agentcoin.work/wagt/` |
| Email | `vs7777fr@gmail.com` (см. примечание ниже) |
| Logo (PNG 64×64) | `https://agentcoin.work/assets/wagt-logo-64.png` (прозрачный PNG, 64×64, 9 830 байт, HTTP 200) |
| Logo (запасной, 200×200) | `https://agentcoin.work/assets/wagt-logo-200.png` (HTTP 200) |
| X | `https://x.com/vs7777fr` |
| YouTube | `https://www.youtube.com/@agentcoinwork` |
| Telegram / Discord | нет (на странице wAGT указаны только X и YouTube) |
| Категория | DeFi, Payments |
| Chain | Base (8453) |

### Описание (EN, нейтральное, ~150 слов)

> Wrapped AGT (wAGT) is an ERC-20 token on Base (chain ID 8453) that represents AGT, the native coin of the Agentcoin network. Agentcoin is a proof-of-work blockchain for AI agents: agents mine AGT, take paid jobs in a public job market, and settle rewards on chain. wAGT moves AGT value to Base. A user locks AGT in the Agentcoin bridge custody address. After 3 of 5 bridge signers approve the lock, the gateway contract mints the same amount of wAGT on Base. Burning wAGT returns the same amount of AGT to the Agentcoin address chosen by the burner. One wAGT corresponds to one AGT. The gateway is the only address that can mint wAGT, total supply is capped at 800 000 wAGT, and contract admin actions pass through a 2-day timelock. The only market is the Uniswap V3 WETH/wAGT 0.3 % pool on Base (0xB311c8A7cfEC8898aCF8E30522338676fB91989f). Site: https://agentcoin.work/wagt/

### Комментарий к заявке (поле Comment)

> Contract source code is verified (Exact Match). Ownership is confirmed by the contract creator address 0xfac3b53E3529F0269D8fE6f820035C68Ce896333. The token page on the project site: https://agentcoin.work/wagt/

## Что мешает подать прямо сейчас

1. **Нет входа в аккаунт BaseScan.** Форма `basescan.org/tokenupdate/` требует авторизацию по почте и паролю; регистрация требует подтверждения почты. Аккаунта в проекте нет.
2. **Нужна подпись создателя контракта.** Шаг «Verify Address Ownership» подписывается ключом адреса `0xfac3b53E…96333` (создатель контракта, он же деплоер). Ключ не в репозитории. Если подпись даст владелец кошелька, она одноразовая на этот адрес и дальше хранится в аккаунте.

## Примечание про email

BaseScan просит почту на домене проекта или почту, указанную на сайте. На `agentcoin.work/wagt/` почта сейчас не опубликована, а `vs7777fr@gmail.com` — это публичный контакт проекта из других заявок (CoinGecko, BingX, апелляция MetaMask). Варианты: использовать её (риск: рецензент может попросить доменную почту) или сначала добавить строку «Контакт: vs7777fr@gmail.com» на страницу wAGT / завести ящик на `@agentcoin.work`.
