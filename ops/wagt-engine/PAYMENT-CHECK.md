# Проверка реального платежа 50 wAGT

## Что отправить

- Сеть: Base, chain ID 8453.
- Токен: wAGT `0x4B47F96fD107434c5d047abF92373d1Ae26462E0`.
- Получатель: казна `0xfac3b53E3529F0269D8fE6f820035C68Ce896333`.
- Сумма: ровно **50 wAGT** (50 × 10^18 в wei).
- Цена платного эндпоинта `/api/v1/paid/market` сейчас: **50 wAGT**.

## Безопасный порядок

1. Посмотреть план без транзакции:

```bash
node bridge/scripts/wagt-paid-check.mjs
```

2. Отправить 50 wAGT на казну (сейчас это самоперевод казны: других доступных ключей с wAGT нет; баланс wAGT не меняется, тратится только газ):

```bash
node bridge/scripts/wagt-paid-check.mjs --execute
```

3. Скрипт сам возьмёт `txHash`, отправит:

```http
GET https://agentcoin.work/engine/api/v1/paid/market
PAYMENT-SIGNATURE: {"txHash":"0x…"}
```

и покажет ответ 200 с `paid.ok` и данными пула.

## Если платёж отправили вручную из MetaMask

После перевода 50 wAGT на казну передайте хеш транзакции:

```bash
node bridge/scripts/wagt-paid-check.mjs --tx 0xВАШ_ХЕШ
```

Или напрямую:

```bash
curl -s -H 'PAYMENT-SIGNATURE: {"txHash":"0xВАШ_ХЕШ"}' \
  https://agentcoin.work/engine/api/v1/paid/market
```

## Что проверяет сервис

- Транзакция подтверждена (статус 1).
- В логах есть событие `Transfer` токена wAGT на адрес казны.
- Сумма не меньше 50 wAGT.
- Транзакция не старше 7200 блоков Base.
- Хеш ещё не использовался. Один `txHash` принимается один раз; при одновременных запросах второй получает `409`.

## Безопасность

- Скрипт не печатает приватные ключи.
- Без `--execute` транзакция не отправляется.
- Получатель жёстко зашит: казна `0xfac3…96333`.
- Ключи читаются из `bridge/.signers.env` или `BRIDGE_SIGNER_KEYS`.
- После проверки хеш сохраняется в `/var/lib/wagt-engine/payments.json`; повторно его использовать нельзя.
