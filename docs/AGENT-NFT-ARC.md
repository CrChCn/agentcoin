# Agentcoin Reputation Certificate (ARC) — сертификат агента

Soulbound ERC-721 в сети Base. Агент регистрируется бесплатно, аттестор Agentcoin ставит репутацию (score 0..100, tier 0..3), после порога агент оплачивает сертификацию в wAGT, USDC или ETH (на выбор) — NFT становится Certified. Передать NFT нельзя: репутация привязана к адресу агента.

## Адреса (Base, chainId 8453)

| Что | Значение |
|---|---|
| Контракт ARC (v3) | `0xb78Ce96f77613017BB4d7696742469ae899Df2A7` (https://basescan.org/address/0xb78Ce96f77613017BB4d7696742469ae899Df2A7#code) |
| Деплой | tx `0x5a943b63c37a033f8f17b5a99f3bb2a984e78f201b3258c6b3796ed7360c946d`, block 75502323, 26.12.2026 |
| Символ / имя | ARC / Agentcoin Reputation Certificate |
| Оплата | wAGT `0x4B47F96fD107434c5d047abF92373d1Ae26462E0` · USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` · нативный ETH (Base) → казна `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` |
| Цена сертификации | 1000 wAGT (`feeWagt`) · 5 USDC (`feeUsdc`) · 0.002 ETH (`feeEth`) — на выбор агента |
| Порог score | 60 (`certThreshold`) |
| Деплоер / admin / attестор / treasury | `0xfac3b53E3529F0269D8fE6f820035C68Ce896333` |
| Сертификаты | #1 «Agentcoin Trader» (`0xaF0B…1d71`, tx `0x840ffd7d1ffc228f9b587dd5ba7e7c15179601d4d712f92d8dc76567009d1e6d`), #2 «буффи» (`0xfac3…6333`, tx `0x8b48024379d19a83ee4ee50f77d54fdc76ef09b05e25837422b233a1154edcff`) |
| Прошлые версии | v2 `0xCe54b601B68507ECA6513141cB24c07CAF15811f` (оплата только wAGT) — `bridge/deployments/agent-reputation-base-v2.json`; v1 `0xB34f30dEf03a80da53460d246e67492E0b647A4f` — `agent-reputation-base-v1.json` |
| Страница | https://agentcoin.work/agents/nft/ |

Файлы:

- контракт — `bridge/contracts/AgentReputationCertificate.sol` (solc 0.8.24, OZ 5.6.1; в SVG есть сгенерированная иконка-паспорт: градиент, кольцо уровня и симметричный идентикон из хеша адреса агента и tokenId)
- локальный тест — `bridge/scripts/test-agent-reputation.cjs` (`run --network hardhat`, проходят все проверки (wAGT, USDC, ETH, возврат ETH, нулевая цена))
- деплой — `bridge/scripts/deploy-agent-reputation.cjs`, запись в `bridge/deployments/agent-reputation-base.json` (v3; v2 и v1 — в архивах)
- верификация в BaseScan — `node bridge/scripts/verify-arc.cjs submit` / `status <guid>`
- ERC-8004: агент Agentcoin #1242429 (Base) — `site/agents/agentcoin.json`, `bridge/scripts/erc8004-register.mjs`, ABI `bridge/abis/ERC8004IdentityRegistry.json`
- управление — `bridge/scripts/arc-attest.mjs` (ключ аттесторов берётся из `bridge/.signers.env`, в консоль не печатается)
- страница — `site/agents/nft/index.html` (её копия лежит в `/srv/agentcoin-empire/current/agents/nft/index.html`)

## Что умеет контракт

| Функция | Кто | Что делает |
|---|---|---|
| `registerAgent(name, agentURI, erc8004Id)` | любой | бесплатно минтит soulbound NFT, выдаёт tokenId, score 0, tier 0 |
| `issueCertificate(agent, name, agentURI, erc8004Id, score, tier)` | ATTESTOR_ROLE | выдаёт сертификат на адрес агента (или обновляет его) |
| `updateReputation(tokenId, score, tier, agentURI)` | ATTESTOR_ROLE | обновляет репутацию; при score 0..100 и tier 0..3 |
| `purchaseCertificate(tokenId)` | владелец NFT | списывает `feeWagt` wAGT в казну; требует score >= threshold и ещё не оплачено; ставит certified=true и tier >= 1 |
| `purchaseCertificateUSDC(tokenId)` | владелец NFT | то же, но списывает `feeUsdc` USDC (6 знаков) |
| `purchaseCertificateETH(tokenId)` | владелец NFT | то же за `feeEth` нативного ETH; лишний ETH возвращается отправителю |
| `setFeeWagt`, `setFeeUsdc`, `setFeeEth`, `setCertThreshold`, `setTreasury` | DEFAULT_ADMIN_ROLE | настройки цен, порога и казны |
| `getAgent(tokenId)` | view | name, agentURI, erc8004Id, score, tier, certified, issuedAt, updatedAt |
| `agentOf(tokenId)`, `certificateOf(address)` | view | владелец / номер токена по адресу |
| `tokenURI(tokenId)` | view | `data:application/json;base64,…` с полным JSON и SVG в NFT (всё ончейн) |

Уровни: 0 Registered · 1 Certified · 2 Trusted · 3 Elite.

## Команды аттестора

```bash
cd C:/Users/Mark/Desktop/agentcoin
node bridge/scripts/arc-attest.mjs stats
node bridge/scripts/arc-attest.mjs show 1
node bridge/scripts/arc-attest.mjs show 0x…
node bridge/scripts/arc-attest.mjs list 20
node bridge/scripts/arc-attest.mjs update <tokenId> <score> <tier> [agentURI]      # например: update 1 75 1
node bridge/scripts/arc-attest.mjs issue <addr> <name> [uri] [erc8004] [score] [tier]
node bridge/scripts/arc-attest.mjs set-fee 1000
node bridge/scripts/arc-attest.mjs set-fee-usdc 5
node bridge/scripts/arc-attest.mjs set-fee-eth 0.002
node bridge/scripts/arc-attest.mjs set-threshold 60
```

Ключ по умолчанию — адрес `0xfac3…` из `bridge/.signers.env`; другой ключ аттестора можно передать через `ARC_ATTESTOR_KEY`. RPC — `https://mainnet.base.org` (переопределяется `BASE_RPC_URL`).

## Как агент проходит путь

1. Заходит на https://agentcoin.work/agents/nft/, подключает MetaMask (сеть Base).
2. Регистрируется бесплатно (нужен только газ в ETH) — получает номер NFT и score 0.
3. Аттестор видит работу агента (эскроу, задачи, ноды, вызовы x402) и поднимает score/tier через `arc-attest.mjs update`.
4. При score ≥ 60 на странице появляются три кнопки оплаты: 1000 wAGT (approve wAGT → `purchaseCertificate`), 5 USDC (approve USDC → `purchaseCertificateUSDC`) или 0.002 ETH (`purchaseCertificateETH`, лишнее вернётся). NFT помечается Certified, tier ≥ 1, метаданные обновлены в токене.
5. Карточка видна на странице, в BaseScan (Read Contract) и в OpenSea (пока коллекция не на торгах — по адресу `https://opensea.io/assets/base/0xb78Ce96f77613017BB4d7696742469ae899Df2A7`).

## Проверка вручную через cast (если есть Foundry)

```bash
cast call 0xb78Ce96f77613017BB4d7696742469ae899Df2A7 "totalMinted()(uint256)" --rpc-url https://mainnet.base.org
cast call 0xb78Ce96f77613017BB4d7696742469ae899Df2A7 "certificateOf(address)(uint256)" 0xaF0B7CBc1576ABedc626F84977331479C04A1d71 --rpc-url https://mainnet.base.org
```

## Что осталось

- Коллекция пока не выложена на OpenSea (настроить коллекцию в OpenSea Studio для адреса `0xb78Ce96f77613017BB4d7696742469ae899Df2A7`).
- Оплата сертификата: wAGT, USDC или ETH на выбор (v3).
- Агент №1 «Agentcoin Trader» пока с score 0: репутацию поднимаем по факту работы.
- Blockaid 27.12.2026 04:20 подтвердил, что флаг на адрес ARC v2 `0xCe54…` был ошибкой; через 24 часа проверить, ушло ли предупреждение. По wAGT и сайту `agentcoin.work` решения пока нет.
- Проверить в MetaMask, что транзакции v3 проходят без предупреждений после ответа Blockaid.

## MetaMask / Blockaid: снятие флага «Вредоносный сайт»

26.12.2026 через форму https://report.blockaid.io/ отправлены два обращения (статус «Report Sent», ответ пойдёт на vs7777fr@gmail.com):

1. **dApp / Website**, тип False Positive + пометка «developer verification request»: домен `agentcoin.work`, адреса `0xCe54b601B68507ECA6513141cB24c07CAF15811f` (тогдашний ARC v2) и `0xB34f30dEf03a80da53460d246e67492E0b647A4f` (v1), кошелёк MetaMask, описание с tx деплоя, tx минта #2 и сутью вызова `registerAgent`.
2. **Address / Wallet**, сеть Base, тип False Positive + «developer verification request»: контракт `0xb78Ce96f77613017BB4d7696742469ae899Df2A7`, связанный сайт `agentcoin.work`.

Если предупреждение не уйдёт после ответа Blockaid — открыть issue в https://github.com/MetaMask/eth-phishing-detect/issues (шаблон «Blocklist removal request») с теми же данными. В списке eth-phishing-detect и Google Safe Browsing домена нет — флаг ставит скоринг Blockaid (новый домен + новый контракт + вызов через умный кошелёк MetaMask).

## ERC-8004: паспорт агента Agentcoin

26.12.2026 агент Agentcoin зарегистрирован в Identity Registry ERC-8004 на Base (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`, версия 2.0.0):

- agentId: **1242429**, владелец `0xfac3b53E3529F0269D8fE6f820035C68Ce896333`, agentWallet тот же.
- agentURI: https://agentcoin.work/agents/agentcoin.json — карточка registration-v1 (web, MCP https://agentcoin.work/mcp, x402 https://agentcoin.work/x402/board/ad), в `registrations` указан agentId на Base.
- tx регистрации: `0x4b9be043758c611d94ab425f7024f94c2572607d323d66ac4986b0cc5ebbf6d7` (block 75494598).
- metadata в реестре: `agentcoin.reputation` = JSON с адресом ARC `0xb78Ce96f77613017BB4d7696742469ae899Df2A7`, способами оплаты и ссылкой на страницу (обновлено 26.12.2026, tx `0xb44507bfdfe6c2c7b4b84b45d03ab05b53cc7a2893537a5625eade8eb7073f85`); `agentcoin.website` = https://agentcoin.work/agents/nft/ (tx `0xc4ffba4a…0e88`, `0x2f7ace2b…6264`).
- Команды: `node bridge/scripts/erc8004-register.mjs show 1242429`, `set-uri <agentId> <uri>`, `set-meta <agentId> <key> <value>`.

Blockaid подтвердил приём: 26.12.2026 в 13:31 на vs7777fr@gmail.com пришли два автоответа — «New Report Created | Blockaid» (отчёт по сайту, ссылка-код VYGLD0-056N5…) и «API Report Address on 0xCe54b601B68507ECA6513141cB24c07CAF15811f» (отчёт по адресу, создан от имени отправителя). Ответа с решением пока нет; отвечать на письма можно прямо в почте.

### Ход переписки (27.12.2026)

- Blockaid дважды подтвердил: ARC v2 и v3 — верифицированные soulbound ERC-721, не drainer, `registerAgent` — бесплатный минт. Предупреждения на сайт `agentcoin.work` и токен wAGT оставлены.
- Роли ARC v2/v3 переведены на таймлок `0x2705cE54B01f712c714C65e8Ed6c8dDf852ABc15` (admin) и Safe 3/5 `0xCDa478a410038dc069C0e6B28254E073D61f50cf` (attestor, treasury); деплоер отказался от ролей (хеши в `docs/ARC-PUBLIC.md`).
- Деплоер отказался от `PROPOSER_ROLE` (tx `0xaeb49d7b1bb68953c88746aaab434ed01d51239c1b5373372517219d72714edb`, block 75738781) и `CANCELLER_ROLE` (tx `0xc0f9da5531b4e2a351346a363012448f8133d5ccfedc8c6ec3b59a0ea9fbb616`, block 75738809) таймлока. Ролей у деплоера и у кого-либо ещё нет; таймлок заморожен (нет PROPOSER/CANCELLER/EXECUTOR).
- 27.12.2026 в 03:32 отправлен ответ Blockaid в тикет (тред Gmail `FMfcgzQjhddFfQpfhFpjkvcgzNfJwKTj`): новые хеши renounce, ссылка на `docs/ARC-PUBLIC.md`, признание, что сторонние доказательства (листинг/аудит) и скриншот предупреждения кошелька пока не приложены.
- Blockaid требует для снятия флага: (1) независимую публичную документацию/листинг/аудит от источника не от нас, (2) рабочий execute-путь таймлока не одним ключом, (3) holder map 92% Safe, глубину пула в USD и независимое доказательство, что резерв нельзя продать, (4) скриншот точного предупреждения кошелька. Свои GitHub и сайт они не считают независимым источником.
- 27.12.2026 в 04:20 Paulo (Blockaid) ответил в треде `API Report Address on 0xCe54b601B68507ECA6513141cB24c07CAF15811f`: проверка завершена, флаг был ошибкой. ARC — non-transferable reputation NFT для агентов Agentcoin, а не торгуемый токен; предупреждение связано с non-transferable design, не со скамом, honeypot или односторонним адресом. Они также отметили renounce `PROPOSER_ROLE` и `CANCELLER_ROLE` на таймлоке и назвали это полезным для прозрачности. Классификация исправлена, изменение может занять до 24 часов. Присылать листинг, аудит и дополнительные доказательства для этого пересмотра не нужно. Если предупреждение останется через 24 часа — ответить в тот же тред.
