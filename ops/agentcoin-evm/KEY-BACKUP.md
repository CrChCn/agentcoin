# Бэкап ключей Agentcoin EVM и IPFS

В репозитории нет секретов: только genesis, unit-файлы, правило Caddy и безопасные настройки.
Пароли, keystore и приватные ключи хранятся только на сервере и в зашифрованных резервных копиях.

## Автоматический бэкап (уже настроен на сервере)

- `agentcoin-backup.timer` (ежедневно 03:30 UTC): `/opt/agentcoin-evm/agentcoin-backup.sh` создаёт `/var/backups/agentcoin-evm/agentcoin-evm-keys-<UTC>.tar.gz.enc` из `password`, `genesis.json`, `data/keystore`, конфига и ключей IPFS. Хранятся последние 30 копий, рядом пишется `.sha256`, архив проверяется расшифровкой и чтением tar.
- `agentcoin-chain-backup.timer` (воскресенье 04:00 UTC): `/opt/agentcoin-evm/agentcoin-chain-backup.sh` кратко останавливает `agentcoin-evm`, копирует `data/geth` в `agentcoin-evm-chain-*.tar.gz.enc`, запускает geth обратно и проверяет архив. Хранятся 4 копии.
- Шифрование: OpenSSL AES-256-CBC + PBKDF2. Ключ-парольная фраза: `/root/.config/agentcoin-evm-backup/passphrase` (root, `chmod 600`). Скопируйте её offline отдельно от сервера; в git, чат и рядом с архивом не класть.
- Проверка восстановления ключей: `/opt/agentcoin-evm/agentcoin-restore-check.sh [архив]` — распаковывает во временный каталог, сверяет `password`, `genesis.json` и конфиг IPFS с живыми файлами, проверяет keystore и chainId. Секреты не печатает.
- Каталог архивов: `/var/backups/agentcoin-evm` (`chmod 700`), архивы `chmod 600`.

Если ключ-фраза потеряна, архивы не расшифровать; если потеряны и ключи, и архив, прежний сигнер не восстановить.

## Что именно является секретом

### EVM-нода (`agentcoin-evm`)

| Путь на сервере | Что это | Почему важен |
| --- | --- | --- |
| `/opt/agentcoin-evm/data/keystore/UTC--...--a8cc909efa2e4a43cd01c43ec8342cb7c9c6904e` | Зашифрованный JSON-ключ сигнера Clique | Единственный сигнер сети: без него нода не производит блоки |
| `/opt/agentcoin-evm/password` | Пароль от keystore (текстовый файл, `chmod 600`) | Без него keystore нельзя расшифровать |
| `/opt/agentcoin-evm/data/geth` | Состояние блокчейна | При полной потере не восстанавливается из одного genesis; нужен отдельный бэкап |

Оба файла — keystore и password — нужны вместе. Пароль и keystore нельзя отправлять в чат,
в git, в тикеты и в открытые облачные хранилища.

### IPFS-нода (`agentcoin-ipfs`)

| Путь на сервере | Что это | Почему важен |
| --- | --- | --- |
| `/opt/agentcoin-ipfs/data/config` | Конфиг Kubo, внутри `Identity.PrivKey` | Приватный ключ PeerID ноды |
| `/opt/agentcoin-ipfs/data/keystore` | Ключи IPFS | Часть идентичности ноды |
| `/opt/agentcoin-ipfs/data/provider-keystore` | Ключи провайдера (если создан) | Служебные ключи Kubo |

Содержимое иконки не секрет: CID `bafkreifhj7hehtwbovgxwmktlogrhpr5zaywymicxai536v5vxobnuoyoq`
всегда можно заново добавить в IPFS из `site/assets/tokens/agt-512.png`.
Но без бэкапа `config` потеряется прежний PeerID.

## Правила хранения

1. Делать бэкап только в зашифрованном виде (автоматические скрипты используют OpenSSL AES-256-CBC + PBKDF2; ручной вариант ниже — GPG AES256).
2. Хранить минимум две копии в разных местах: например, зашифрованный архив на офлайн-носителе
   и второй экземпляр в менеджере паролей или на другом сервере.
3. Права на архив: `chmod 600`, каталог бэкапов: `chmod 700`.
4. Парольную фразу шифрования не хранить рядом с архивом и не писать в git.
5. Раз в месяц проверять восстановление во временный каталог (см. ниже).
6. Не коммитить в git: `password`, `data/`, `keystore/`, `config` IPFS, `.env`, `*.gpg`.

## Бэкап ключей EVM

Команды выполняются на сервере под root. Keystore и password не меняются во время работы,
поэтому сервис можно не останавливать.

```bash
sudo install -d -m 700 /root/backups

sudo tar -C /opt -czf - \
  agentcoin-evm/password \
  agentcoin-evm/data/keystore \
  agentcoin-evm/genesis.json \
| gpg --symmetric --cipher-algo AES256 \
  -o /root/backups/agentcoin-evm-keys-$(date +%F).tar.gz.gpg

sudo chmod 600 /root/backups/agentcoin-evm-keys-*.tar.gz.gpg
```

GPG спросит парольную фразу в терминале. Она не попадёт в историю команд.

Для полного бэкапа состояния сети (тяжёлый архив) остановить ноду на время копирования:

```bash
sudo systemctl stop agentcoin-evm
sudo tar -C /opt -czf - agentcoin-evm/data/geth \
| gpg --symmetric --cipher-algo AES256 \
  -o /root/backups/agentcoin-evm-chain-$(date +%F).tar.gz.gpg
sudo systemctl start agentcoin-evm
```

## Бэкап ключей IPFS

```bash
sudo tar -C /opt -czf - \
  agentcoin-ipfs/data/config \
  agentcoin-ipfs/data/keystore \
  agentcoin-ipfs/data/provider-keystore \
  agentcoin-ipfs/icon.cid \
| gpg --symmetric --cipher-algo AES256 \
  -o /root/backups/agentcoin-ipfs-identity-$(date +%F).tar.gz.gpg

sudo chmod 600 /root/backups/agentcoin-ipfs-identity-*.tar.gz.gpg
```

Если `provider-keystore` ещё не создан, исключите его из списка.

## Проверка архива

Проверять список файлов без распаковки:

```bash
gpg -d /root/backups/agentcoin-evm-keys-YYYY-MM-DD.tar.gz.gpg | tar -tzf - | head
gpg -d /root/backups/agentcoin-ipfs-identity-YYYY-MM-DD.tar.gz.gpg | tar -tzf -
```

Убедиться, что в списке есть `password` и файл keystore для EVM, а для IPFS — `config`.

## Восстановление ключей EVM

```bash
sudo systemctl stop agentcoin-evm

gpg -d /root/backups/agentcoin-evm-keys-YYYY-MM-DD.tar.gz.gpg \
| sudo tar -C /opt -xzf -

sudo chown -R root:root /opt/agentcoin-evm
sudo chmod 700 /opt/agentcoin-evm/data/keystore
sudo chmod 600 /opt/agentcoin-evm/password
sudo systemctl start agentcoin-evm
sudo systemctl status agentcoin-evm --no-pager
```

Проверка, что нода снова подписывает блоки:

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' \
  http://127.0.0.1:18545
```

Повторить запрос через 10 секунд: номер блока должен вырасти.
Если в `journalctl -u agentcoin-evm` ошибка `could not decrypt key` — неверный password
или повреждён keystore; остановить сервис и разобраться до запуска.

Если keystore и password потеряны полностью, восстановить прежний сигнер нельзя.
Для новой ноды нужен новый аккаунт и новый genesis (другой signer в `extraData`),
то есть фактически новая сеть. Поэтому резервная копия ключей обязательна.

## Восстановление IPFS

```bash
sudo systemctl stop agentcoin-ipfs

gpg -d /root/backups/agentcoin-ipfs-identity-YYYY-MM-DD.tar.gz.gpg \
| sudo tar -C /opt -xzf -

sudo chown -R root:root /opt/agentcoin-ipfs
sudo chmod 600 /opt/agentcoin-ipfs/data/config
sudo systemctl start agentcoin-ipfs
```

Проверка:

```bash
IPFS_PATH=/opt/agentcoin-ipfs/data /opt/agentcoin-ipfs/bin/ipfs id
IPFS_PATH=/opt/agentcoin-ipfs/data /opt/agentcoin-ipfs/bin/ipfs pin ls --type=recursive \
  | grep bafkreifhj7hehtwbovgxwmktlogrhpr5zaywymicxai536v5vxobnuoyoq
```

Иконка снова доступна по CID. Если пина нет, добавить файл заново:

```bash
IPFS_PATH=/opt/agentcoin-ipfs/data /opt/agentcoin-ipfs/bin/ipfs add \
  --cid-version=1 --pin=true -q /opt/agentcoin-ipfs/agentcoin-icon.png
```

Файл `agentcoin-icon.png` — это копия `site/assets/tokens/agt-512.png` (SHA-256
`a74fce43cec1754d7b31535b8d13be3dc8316c3102b811ddfabdaddc16d1d874`).
