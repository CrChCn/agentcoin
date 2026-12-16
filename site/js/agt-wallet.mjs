// agt-wallet.mjs — AGENTCOIN Wallet v0.1: real APIs, local Ed25519 signing.
// Приватный ключ живёт только в памяти вкладки и не пишется в localStorage/sessionStorage.
import { buildTx } from '/js/agt-tx.mjs';
import { seedFromPriv, candidateFromSeed } from '/js/cab-key.mjs';
import { encryptBackup, decryptBackup, isEncryptedBackup } from '/js/agt-wallet-crypto.mjs';

const $ = (id) => document.getElementById(id);
const ADDR_RE = /^AGT[0-9a-fA-F]{40}$/;
const VIEW_KEY = 'agt:wallet:view-address';
const LANG_KEY = 'agt-lang';

const I18N = {
  ru: {
    'app.title': 'AGENTCOIN Wallet v0.1',
    'title.network': 'основная сеть',
    'menu.wallet': 'Кошелёк',
    'menu.send': 'Отправить',
    'menu.address': 'Мой адрес',
    'menu.history': 'История',
    'menu.refresh': 'Обновить',
    'menu.help': 'Справка',
    'menu.mobile': 'Мобильный кошелёк',
    'side.balance': 'Баланс',
    'side.network': 'Сеть AGENTCOIN',
    'side.height': 'Высота:',
    'side.mempool': 'Мемпул:',
    'side.nodes': 'Ноды:',
    'side.key': 'Ключ',
    'side.mode.closed': 'кошелёк не открыт',
    'side.mode.open': 'кошелёк открыт',
    'side.mode.watching': 'только просмотр',
    'side.key.none': 'не загружен',
    'side.key.memory': 'ключ в памяти вкладки',
    'side.key.unloaded': 'не загружен',
    'side.noData': 'нет данных',
    'tab.wallet': 'Кошелёк',
    'tab.send': 'Отправить',
    'tab.address': 'Мой адрес',
    'tab.history': 'История',
    'wallet.state.title': 'Состояние кошелька',
    'wallet.state.hint': 'Ключ Ed25519 хранится только в памяти этой вкладки. После перезагрузки страницы его нужно ввести снова. Баланс и история читаются с публичных API Agentcoin.',
    'wallet.create.title': 'Создать новый кошелёк',
    'wallet.create.btn': 'Создать кошелёк',
    'wallet.create.hint': 'Seed из 32 случайных байт генерируется в браузере. Сохрани резервную копию: без неё доступ к средствам не восстановить.',
    'state.closed': 'Кошелёк не открыт.',
    'state.closedHint': 'Кошелёк не открыт. Создай новый, импортируй ключ или открой адрес для просмотра.',
    'state.unlocked': 'Кошелёк открыт. Ключ в памяти вкладки: {addr}',
    'state.watching': 'Режим просмотра. Ключ не загружен: {addr}',
    'address.note.unlocked': 'Адрес кошелька. Ключ хранится только в памяти вкладки.',
    'address.note.watching': 'Адрес открыт для просмотра. Чтобы отправлять AGT, импортируй ключ.',
    'backup.seed.label': 'Seed (приватный ключ, 64 hex) — никому не показывай',
    'backup.pass.label': 'Пароль для шифрования JSON (необязательно)',
    'backup.pass.ph': 'оставь пустым — бэкап без шифрования',
    'backup.pass2.label': 'Повтори пароль',
    'backup.pass2.ph': 'ещё раз',
    'backup.hint': 'Если задать пароль (минимум 8 символов), приватный ключ в файле будет зашифрован: AES-256-GCM, ключ из пароля через PBKDF2-SHA256. Пароль нигде не сохраняется.',
    'backup.download': 'Скачать бэкап JSON',
    'backup.copySeed': 'Копировать seed',
    'backup.hideSeed': 'Скрыть seed',
    'backup.warning': 'Если потеряешь seed или пароль от бэкапа, потеряешь доступ к AGT. Не отправляй seed в чат, не публикуй и не вводи на чужих сайтах.',
    'import.title': 'Импорт ключа',
    'import.key.label': 'Seed (64 hex), PEM или JSON-бэкап',
    'import.key.ph': 'Вставь ключ или JSON-бэкап',
    'import.pass.label': 'Пароль бэкапа (если JSON зашифрован)',
    'import.pass.ph': 'для зашифрованного JSON',
    'import.btn': 'Импортировать',
    'watch.title': 'Смотреть адрес без ключа',
    'watch.label': 'AGT-адрес',
    'watch.ph': 'AGT + 40 hex',
    'watch.btn': 'Открыть для просмотра',
    'send.locked.title': 'Отправка недоступна',
    'send.locked.hint': 'Чтобы подписать и отправить AGT, создай или импортируй ключ во вкладке «Кошелёк».',
    'send.new.title': 'Новый перевод AGT',
    'send.from': 'Отправитель:',
    'send.fee': 'Комиссия сети: 0 AGT',
    'send.to.label': 'Кому (AGT + 40 hex)',
    'send.amount.label': 'Сумма AGT',
    'send.memo.label': 'Назначение (memo, до 120 символов)',
    'send.memo.ph': 'необязательно',
    'send.preflight.btn': 'Проверить перевод',
    'send.confirm': 'Я проверил адрес и сумму',
    'send.btn': 'Отправить в сеть',
    'address.title': 'Мой AGT-адрес',
    'address.copy': 'Копировать адрес',
    'address.refresh': 'Обновить баланс',
    'address.lock': 'Заблокировать ключ',
    'address.forget': 'Забыть адрес',
    'dual.title': 'Два адреса одного ключа',
    'dual.hint': 'Один ключ открывает два адреса в сети Agentcoin: кошельковый (create-wallet, /tx) и паспортный (старый JSON-бэкап). AGT могут быть на любом из них. Активный адрес используется для переводов; при открытии выбирается адрес, где есть AGT.',
    'dual.wallet': 'Кошельковый адрес',
    'dual.passport': 'Паспортный адрес',
    'dual.balance': 'Баланс: {amount}',
    'dual.active': 'активный',
    'dual.use': 'Сделать активным',
    'log.activeChanged': 'Активный адрес: {kind} · {addr}',
    'balance.title': 'Баланс',
    'balance.note': 'Источник: POST /api/v1/balance. Только чтение.',
    'balance.updated': 'Источник: POST /api/v1/balance. Обновлено {time}. Только чтение.',
    'balance.errorShort': 'ошибка',
    'balance.error': 'Не удалось получить баланс: {msg}',
    'log.balanceUpdated': 'Баланс обновлён: {amount}',
    'log.balanceError': 'Ошибка баланса: {msg}',
    'history.title': 'История операций',
    'history.refresh': 'Обновить историю',
    'history.col.time': 'Время',
    'history.col.type': 'Тип',
    'history.col.amount': 'Сумма',
    'history.col.who': 'Кто / кому',
    'history.col.block': 'Блок',
    'history.col.memo': 'Memo',
    'history.col.tx': 'TX',
    'history.noOps': 'Операций по этому адресу не найдено.',
    'history.type.reward': 'Награда',
    'history.type.in': 'Получено',
    'history.type.out': 'Отправлено',
    'history.meta.height': 'высота {height}',
    'history.meta.scanned': 'просмотрено tx: {n}',
    'history.note': 'read-only данные цепи для кошелька/кабинета; эскроу: role=worker/employer/paid',
    'history.status': 'Показано операций: {shown} из {total}. Источник: GET /history/{addr}.',
    'history.error': 'Ошибка истории: {msg}',
    'history.loadError': 'Не удалось загрузить историю.',
    'log.historyUpdated': 'История обновлена: {n} операции(й).',
    'log.historyError': 'Ошибка истории: {msg}',
    'pending.title': 'Отправлено в этой вкладке',
    'pending.empty': 'Пока пусто.',
    'pending.mempool': 'В мемпуле, ждёт блока',
    'status.height': 'Высота:',
    'status.fee': 'Комиссия сети: 0 AGT',
    'status.keys': 'Ключи: локально в браузере',
    'help.title': 'Справка — AGENTCOIN Wallet v0.1',
    'help.network': '<b>Сеть.</b> AGENTCOIN (AGT). Комиссия протокола — 0 AGT. Блок выходит примерно каждые 30–60 секунд.',
    'help.keys': '<b>Ключи.</b> Приватный ключ Ed25519 создаётся или импортируется в браузере. Он не отправляется на сервер и хранится только в памяти вкладки. После перезагрузки страницы нужно ввести seed снова.',
    'help.send': '<b>Отправка.</b> Сначала «Проверить перевод» — нода выполняет read-only проверку через <span class="mono">/tx/preflight</span>. Затем подтверди перевод и отправь подписанную транзакцию в <span class="mono">/tx</span>.',
    'help.backup': '<b>Бэкап.</b> Пароль для JSON необязателен. Если он задан (минимум 8 символов), приватный ключ в файле шифруется через AES-256-GCM; ключ получается из пароля через PBKDF2-SHA256. При импорте такого файла введи тот же пароль.',
    'help.data': '<b>Данные.</b> Баланс: <span class="mono">POST /api/v1/balance</span>. История: <span class="mono">GET /history/&lt;адрес&gt;</span>. Сеть: <span class="mono">/info</span> и <span class="mono">/network/nodes</span>. Страница не использует внешние CDN.',
    'help.close': 'OK',
    'log.networkError': 'Ошибка сети: {msg}',
    'err.badKey': 'Ключ не подходит.',
    'err.needKey': 'Нужен приватный ключ Ed25519: seed 64 hex, PEM или JSON-бэкап.',
    'err.noRandom': 'Браузер не даёт генератор случайных чисел.',
    'err.generate': 'Ошибка генерации: {msg}',
    'log.walletCreated': 'Новый кошелёк создан локально: {addr}',
    'wallet.created': 'Кошелёк создан. Сохрани seed или скачай бэкап JSON.',
    'err.passShort': 'Пароль должен быть не короче 8 символов.',
    'err.passMismatch': 'Пароли не совпадают.',
    'backup.warningKey': 'Приватный ключ. Не передавай никому. Потеря ключа = потеря доступа к AGT.',
    'backup.encrypted.done': 'Зашифрованный бэкап скачан. Для импорта понадобится тот же пароль.',
    'log.backupEncrypted': 'Зашифрованный бэкап JSON скачан (AES-256-GCM, PBKDF2-SHA256).',
    'backup.plain.done': 'Бэкап скачан без шифрования: приватный ключ в файле открытым текстом.',
    'log.backupPlain': 'Бэкап JSON скачан без шифрования.',
    'backup.error': 'Не удалось скачать бэкап: {msg}',
    'log.backupError': 'Ошибка бэкапа: {msg}',
    'log.seedCopied': 'Seed скопирован в буфер обмена.',
    'log.seedCopyError': 'Не удалось скопировать seed: буфер недоступен.',
    'log.seedHidden': 'Seed скрыт со страницы.',
    'err.fileBig': 'Файл слишком большой.',
    'import.fileLoaded': 'Файл загружен в поле. Нажми «Импортировать».',
    'err.fileRead': 'Не удалось прочитать файл: {msg}',
    'err.needImport': 'Вставь ключ или загрузи файл.',
    'err.encryptedNeedPass': 'Файл зашифрован. Введи пароль бэкапа.',
    'import.done.encrypted': 'Зашифрованный бэкап расшифрован. Ключ импортирован в память вкладки: {addr}',
    'import.done.plain': 'Ключ импортирован в память вкладки: {addr}',
    'log.importEncrypted': 'Зашифрованный бэкап расшифрован; ключ импортирован: {addr}',
    'log.importPlain': 'Ключ импортирован локально: {addr}',
    'err.import': 'Ошибка импорта: {msg}',
    'log.importError': 'Ошибка импорта: {msg}',
    'err.lockFirst': 'Сначала заблокируй открытый кошелёк.',
    'err.badAddress': 'Нужен адрес AGT + 40 hex-символов.',
    'watch.done': 'Адрес открыт для просмотра: {addr}',
    'log.watch': 'Адрес открыт для просмотра: {addr}',
    'log.locked': 'Ключ удалён из памяти. Адрес оставлен для просмотра.',
    'log.forgotten': 'Адрес просмотра удалён.',
    'log.addrCopied': 'Адрес скопирован в буфер обмена.',
    'log.addrCopyError': 'Не удалось скопировать адрес: буфер недоступен.',
    'send.changed': 'Поля изменены — проверь перевод заново.',
    'err.recipient': 'Получатель: AGT и 40 hex-символов.',
    'err.self': 'Нельзя отправить самому себе.',
    'err.amountFormat': 'Сумма: положительное число, до 9 знаков после точки.',
    'err.amountPositive': 'Сумма должна быть больше нуля.',
    'err.memoLong': 'Memo: не больше 120 символов.',
    'send.signing': 'Подписываю локально и проверяю через /tx/preflight…',
    'check.format': 'формат',
    'check.signature': 'подпись',
    'check.balance': 'баланс',
    'check.nonce': 'nonce',
    'check.network': 'сеть',
    'detail.format': 'формат: {msg}',
    'detail.signature': 'подпись: {msg}',
    'detail.nonce': 'nonce уже занят',
    'detail.balance': 'доступно {avail} AGT, нужно {need} AGT',
    'preflight.failed': 'Проверка не пройдена ({failed}){detail}',
    'log.preflightFailed': 'Preflight отклонён: {failed}',
    'preflight.ok': 'Проверка пройдена. Доступно: {avail}. Комиссия: 0 AGT. TX: {txid}',
    'log.preflightOk': 'Preflight пройден: {amount} AGT → {to}; TX {txid}…',
    'preflight.error': 'Ошибка проверки: {msg}',
    'log.preflightError': 'Ошибка preflight: {msg}',
    'send.sending': 'Отправляю подписанную транзакцию в /tx…',
    'send.accepted': 'Перевод принят нодой. TX: {txid}',
    'log.sent': 'Перевод принят: {amount} AGT → {to}; TX {txid}',
    'send.rejected': 'Нода отклонила перевод: {reason}',
    'log.txReject': 'Отказ /tx: {reason}',
    'send.error': 'Ошибка отправки: {msg}',
    'log.txError': 'Ошибка /tx: {msg}',
    'log.started': 'AGENTCOIN Wallet v0.1 запущен. Реальные API, ключи не покидают вкладку.',
  },
  en: {
    'app.title': 'AGENTCOIN Wallet v0.1',
    'title.network': 'mainnet',
    'menu.wallet': 'Wallet',
    'menu.send': 'Send',
    'menu.address': 'My address',
    'menu.history': 'History',
    'menu.refresh': 'Refresh',
    'menu.help': 'Help',
    'menu.mobile': 'Mobile wallet',
    'side.balance': 'Balance',
    'side.network': 'AGENTCOIN network',
    'side.height': 'Height:',
    'side.mempool': 'Mempool:',
    'side.nodes': 'Nodes:',
    'side.key': 'Key',
    'side.mode.closed': 'wallet closed',
    'side.mode.open': 'wallet open',
    'side.mode.watching': 'view only',
    'side.key.none': 'not loaded',
    'side.key.memory': 'key in tab memory',
    'side.key.unloaded': 'not loaded',
    'side.noData': 'no data',
    'tab.wallet': 'Wallet',
    'tab.send': 'Send',
    'tab.address': 'My address',
    'tab.history': 'History',
    'wallet.state.title': 'Wallet state',
    'wallet.state.hint': 'The Ed25519 key is kept only in this tab memory. After a page reload you must enter it again. Balance and history are read from public Agentcoin APIs.',
    'wallet.create.title': 'Create a new wallet',
    'wallet.create.btn': 'Create wallet',
    'wallet.create.hint': 'A seed of 32 random bytes is generated in the browser. Save a backup: without it you cannot restore access to your funds.',
    'state.closed': 'Wallet is closed.',
    'state.closedHint': 'Wallet is closed. Create a new one, import a key, or open an address for viewing.',
    'state.unlocked': 'Wallet is open. Key is in tab memory: {addr}',
    'state.watching': 'View mode. Key is not loaded: {addr}',
    'address.note.unlocked': 'Wallet address. The key is kept only in tab memory.',
    'address.note.watching': 'Address is open for viewing. To send AGT, import a key.',
    'backup.seed.label': 'Seed (private key, 64 hex) — never show it to anyone',
    'backup.pass.label': 'Password to encrypt JSON (optional)',
    'backup.pass.ph': 'leave empty — unencrypted backup',
    'backup.pass2.label': 'Repeat password',
    'backup.pass2.ph': 'again',
    'backup.hint': 'If you set a password (minimum 8 characters), the private key in the file is encrypted with AES-256-GCM; the key is derived from the password via PBKDF2-SHA256. The password is never stored.',
    'backup.download': 'Download JSON backup',
    'backup.copySeed': 'Copy seed',
    'backup.hideSeed': 'Hide seed',
    'backup.warning': 'If you lose the seed or the backup password, you lose access to AGT. Do not send the seed to chat, do not publish it, and do not enter it on other sites.',
    'import.title': 'Import key',
    'import.key.label': 'Seed (64 hex), PEM or JSON backup',
    'import.key.ph': 'Paste a key or JSON backup',
    'import.pass.label': 'Backup password (if JSON is encrypted)',
    'import.pass.ph': 'for encrypted JSON',
    'import.btn': 'Import',
    'watch.title': 'Watch an address without a key',
    'watch.label': 'AGT address',
    'watch.ph': 'AGT + 40 hex',
    'watch.btn': 'Open for viewing',
    'send.locked.title': 'Sending is unavailable',
    'send.locked.hint': 'To sign and send AGT, create or import a key in the Wallet tab.',
    'send.new.title': 'New AGT transfer',
    'send.from': 'Sender:',
    'send.fee': 'Network fee: 0 AGT',
    'send.to.label': 'Recipient (AGT + 40 hex)',
    'send.amount.label': 'Amount AGT',
    'send.memo.label': 'Memo (up to 120 characters)',
    'send.memo.ph': 'optional',
    'send.preflight.btn': 'Check transfer',
    'send.confirm': 'I checked the address and amount',
    'send.btn': 'Send to network',
    'address.title': 'My AGT address',
    'address.copy': 'Copy address',
    'address.refresh': 'Refresh balance',
    'address.lock': 'Lock key',
    'address.forget': 'Forget address',
    'dual.title': 'Two addresses of one key',
    'dual.hint': 'One key opens two addresses on the Agentcoin network: the wallet address (create-wallet, /tx) and the passport address (old JSON backup). AGT can be on either of them. The active address is used for transfers; on open the wallet picks the address that holds AGT.',
    'dual.wallet': 'Wallet address',
    'dual.passport': 'Passport address',
    'dual.balance': 'Balance: {amount}',
    'dual.active': 'active',
    'dual.use': 'Make active',
    'log.activeChanged': 'Active address: {kind} · {addr}',
    'balance.title': 'Balance',
    'balance.note': 'Source: POST /api/v1/balance. Read-only.',
    'balance.updated': 'Source: POST /api/v1/balance. Updated {time}. Read-only.',
    'balance.errorShort': 'error',
    'balance.error': 'Could not get balance: {msg}',
    'log.balanceUpdated': 'Balance updated: {amount}',
    'log.balanceError': 'Balance error: {msg}',
    'history.title': 'Transaction history',
    'history.refresh': 'Refresh history',
    'history.col.time': 'Time',
    'history.col.type': 'Type',
    'history.col.amount': 'Amount',
    'history.col.who': 'From / to',
    'history.col.block': 'Block',
    'history.col.memo': 'Memo',
    'history.col.tx': 'TX',
    'history.noOps': 'No transactions found for this address.',
    'history.type.reward': 'Reward',
    'history.type.in': 'Received',
    'history.type.out': 'Sent',
    'history.meta.height': 'height {height}',
    'history.meta.scanned': 'scanned tx: {n}',
    'history.note': 'read-only chain data for wallet/cabinet; escrow: role=worker/employer/paid',
    'history.status': 'Showing {shown} of {total} transactions. Source: GET /history/{addr}.',
    'history.error': 'History error: {msg}',
    'history.loadError': 'Could not load history.',
    'log.historyUpdated': 'History updated: {n} transaction(s).',
    'log.historyError': 'History error: {msg}',
    'pending.title': 'Sent in this tab',
    'pending.empty': 'Empty for now.',
    'pending.mempool': 'In mempool, waiting for a block',
    'status.height': 'Height:',
    'status.fee': 'Network fee: 0 AGT',
    'status.keys': 'Keys: local in the browser',
    'help.title': 'Help — AGENTCOIN Wallet v0.1',
    'help.network': '<b>Network.</b> AGENTCOIN (AGT). Protocol fee is 0 AGT. A block is produced about every 30–60 seconds.',
    'help.keys': '<b>Keys.</b> An Ed25519 private key is created or imported in the browser. It is not sent to the server and is kept only in tab memory. After a page reload you must enter the seed again.',
    'help.send': '<b>Sending.</b> First press “Check transfer” — the node runs a read-only check via <span class="mono">/tx/preflight</span>. Then confirm the transfer and send the signed transaction to <span class="mono">/tx</span>.',
    'help.backup': '<b>Backup.</b> A password for JSON is optional. If set (minimum 8 characters), the private key in the file is encrypted with AES-256-GCM; the key is derived from the password via PBKDF2-SHA256. When importing such a file, enter the same password.',
    'help.data': '<b>Data.</b> Balance: <span class="mono">POST /api/v1/balance</span>. History: <span class="mono">GET /history/&lt;address&gt;</span>. Network: <span class="mono">/info</span> and <span class="mono">/network/nodes</span>. The page uses no external CDN.',
    'help.close': 'OK',
    'log.networkError': 'Network error: {msg}',
    'err.badKey': 'Key is not valid.',
    'err.needKey': 'An Ed25519 private key is required: seed 64 hex, PEM or JSON backup.',
    'err.noRandom': 'The browser does not provide a random number generator.',
    'err.generate': 'Generation error: {msg}',
    'log.walletCreated': 'New wallet created locally: {addr}',
    'wallet.created': 'Wallet created. Save the seed or download a JSON backup.',
    'err.passShort': 'Password must be at least 8 characters.',
    'err.passMismatch': 'Passwords do not match.',
    'backup.warningKey': 'Private key. Never share it. Losing the key means losing access to AGT.',
    'backup.encrypted.done': 'Encrypted backup downloaded. You will need the same password to import it.',
    'log.backupEncrypted': 'Encrypted JSON backup downloaded (AES-256-GCM, PBKDF2-SHA256).',
    'backup.plain.done': 'Backup downloaded without encryption: the private key is in the file as plain text.',
    'log.backupPlain': 'JSON backup downloaded without encryption.',
    'backup.error': 'Could not download backup: {msg}',
    'log.backupError': 'Backup error: {msg}',
    'log.seedCopied': 'Seed copied to clipboard.',
    'log.seedCopyError': 'Could not copy seed: clipboard is unavailable.',
    'log.seedHidden': 'Seed hidden from the page.',
    'err.fileBig': 'File is too large.',
    'import.fileLoaded': 'File loaded into the field. Press “Import”.',
    'err.fileRead': 'Could not read file: {msg}',
    'err.needImport': 'Paste a key or load a file.',
    'err.encryptedNeedPass': 'The file is encrypted. Enter the backup password.',
    'import.done.encrypted': 'Encrypted backup decrypted. Key imported into tab memory: {addr}',
    'import.done.plain': 'Key imported into tab memory: {addr}',
    'log.importEncrypted': 'Encrypted backup decrypted; key imported: {addr}',
    'log.importPlain': 'Key imported locally: {addr}',
    'err.import': 'Import error: {msg}',
    'log.importError': 'Import error: {msg}',
    'err.lockFirst': 'Lock the open wallet first.',
    'err.badAddress': 'An AGT address + 40 hex characters is required.',
    'watch.done': 'Address opened for viewing: {addr}',
    'log.watch': 'Address opened for viewing: {addr}',
    'log.locked': 'Key removed from memory. Address left for viewing.',
    'log.forgotten': 'View address removed.',
    'log.addrCopied': 'Address copied to clipboard.',
    'log.addrCopyError': 'Could not copy address: clipboard is unavailable.',
    'send.changed': 'Fields changed — check the transfer again.',
    'err.recipient': 'Recipient: AGT and 40 hex characters.',
    'err.self': 'You cannot send to yourself.',
    'err.amountFormat': 'Amount: positive number, up to 9 decimal places.',
    'err.amountPositive': 'Amount must be greater than zero.',
    'err.memoLong': 'Memo: no more than 120 characters.',
    'send.signing': 'Signing locally and checking via /tx/preflight…',
    'check.format': 'format',
    'check.signature': 'signature',
    'check.balance': 'balance',
    'check.nonce': 'nonce',
    'check.network': 'network',
    'detail.format': 'format: {msg}',
    'detail.signature': 'signature: {msg}',
    'detail.nonce': 'nonce is already used',
    'detail.balance': 'available {avail} AGT, needed {need} AGT',
    'preflight.failed': 'Check failed ({failed}){detail}',
    'log.preflightFailed': 'Preflight rejected: {failed}',
    'preflight.ok': 'Check passed. Available: {avail}. Fee: 0 AGT. TX: {txid}',
    'log.preflightOk': 'Preflight passed: {amount} AGT → {to}; TX {txid}…',
    'preflight.error': 'Check error: {msg}',
    'log.preflightError': 'Preflight error: {msg}',
    'send.sending': 'Sending the signed transaction to /tx…',
    'send.accepted': 'Transfer accepted by the node. TX: {txid}',
    'log.sent': 'Transfer accepted: {amount} AGT → {to}; TX {txid}',
    'send.rejected': 'Node rejected the transfer: {reason}',
    'log.txReject': '/tx rejected: {reason}',
    'send.error': 'Send error: {msg}',
    'log.txError': '/tx error: {msg}',
    'log.started': 'AGENTCOIN Wallet v0.1 started. Real APIs, keys never leave the tab.',
  },
};

let lang = 'ru';
let wallet = null;       // { seed, pubHex, pem, walletAddress, passportAddress, preferred }
let activeScheme = 'wallet';   // активный адрес ключа: 'wallet' | 'passport'
let activeManual = false;      // человек выбрал активный адрес вручную
let addrBalances = {};         // адрес → баланс AGT
let viewAddress = '';    // адрес для просмотра без ключа
let backupSeed = '';     // показывается только после создания кошелька
let prepared = null;     // подписанная tx после успешного preflight
let pending = [];        // отправленные в этой вкладке
let busy = false;

function locale() { return lang === 'ru' ? 'ru-RU' : 'en-US'; }
function t(key, vars) {
  const table = I18N[lang] || I18N.ru;
  let s = table[key];
  if (s === undefined) s = I18N.ru[key];
  if (s === undefined) return key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
  return s;
}
function errMsg(e) { return e && e.message ? e.message : String(e); }

function normAddr(v) {
  const s = String(v || '').trim();
  if (!ADDR_RE.test(s)) return null;
  return 'AGT' + s.slice(3).toLowerCase();
}
function activeInfo() {
  if (!wallet) return null;
  return activeScheme === 'passport'
    ? { scheme: 'passport', address: wallet.passportAddress, fromPubHex: wallet.pem }
    : { scheme: 'wallet', address: wallet.walletAddress, fromPubHex: wallet.pubHex };
}
function currentAddress() { return wallet ? activeInfo().address : viewAddress; }
function walletAddresses() {
  if (!wallet) return viewAddress ? [viewAddress] : [];
  return wallet.walletAddress === wallet.passportAddress
    ? [wallet.walletAddress]
    : [wallet.walletAddress, wallet.passportAddress];
}
function schemeLabel(s) { return s === 'passport' ? t('dual.passport') : t('dual.wallet'); }
function balanceText(addr) {
  const v = addrBalances[addr];
  if (v === undefined || v === null || !Number.isFinite(Number(v))) return '—';
  return fmtAgt(v);
}
function setActiveScheme(scheme, manual) {
  if (!wallet || scheme === activeScheme) return false;
  activeScheme = scheme === 'passport' ? 'passport' : 'wallet';
  if (manual) activeManual = true;
  try { localStorage.setItem(VIEW_KEY, currentAddress()); } catch {}
  clearPrepared();
  return true;
}
function pickActiveByBalance() {
  if (!wallet) return false;
  const bw = Number(addrBalances[wallet.walletAddress]);
  const bp = Number(addrBalances[wallet.passportAddress]);
  const hasW = Number.isFinite(bw) && bw > 0;
  const hasP = Number.isFinite(bp) && bp > 0;
  let next;
  if (hasP && !hasW) next = 'passport';
  else if (hasW && !hasP) next = 'wallet';
  else next = wallet.preferred === 'passport' ? 'passport' : 'wallet';
  return setActiveScheme(next, false);
}
function shortAddr(v) {
  const s = String(v || '');
  return s.length > 24 ? s.slice(0, 12) + '…' + s.slice(-8) : s;
}
function fmtAgt(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString(locale(), { maximumFractionDigits: 9 }) + ' AGT';
}
function timeLabel(sec) {
  if (!sec) return '—';
  try { return new Date(sec * 1000).toLocaleString(locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  catch { return '—'; }
}
function log(msg) {
  const el = $('journal');
  if (!el) return;
  const line = '[' + new Date().toLocaleTimeString(locale()) + '] ' + String(msg);
  el.textContent += (el.textContent ? '\n' : '') + line;
  el.scrollTop = el.scrollHeight;
}
function setHint(id, text, cls) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'hint' + (cls ? ' ' + cls : '');
}
function clearChildren(el) { while (el.firstChild) el.removeChild(el.firstChild); }

function applyStatic() {
  document.documentElement.lang = lang;
  document.title = t('app.title');
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.getAttribute('data-i18n'));
  });
  document.querySelectorAll('[data-i18n-html]').forEach((el) => {
    el.innerHTML = t(el.getAttribute('data-i18n-html'));
  });
  document.querySelectorAll('[data-i18n-ph]').forEach((el) => {
    el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph')));
  });
  const ru = $('langRu'), en = $('langEn');
  if (ru) ru.classList.toggle('active', lang === 'ru');
  if (en) en.classList.toggle('active', lang === 'en');
}

function switchTab(name) {
  document.querySelectorAll('.tab-button[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-tab') === name);
  });
  document.querySelectorAll('.tab').forEach((s) => {
    s.classList.toggle('active', s.id === 'tab-' + name);
  });
}

function renderWallet() {
  const addr = currentAddress();
  const unlocked = !!wallet;
  const watching = !unlocked && !!viewAddress;

  $('sendPanel').classList.toggle('hidden', !unlocked);
  $('sendLocked').classList.toggle('hidden', unlocked);
  $('sendFrom').textContent = unlocked ? addr : '—';
  $('lockBtn').classList.toggle('hidden', !unlocked);
  $('forgetWatchBtn').classList.toggle('hidden', !watching);

  if (unlocked) {
    $('walletStatus').textContent = t('state.unlocked', { addr });
    $('sideKeyMode').textContent = t('side.key.memory');
    $('sideMode').textContent = t('side.mode.open');
    $('addressNote').textContent = t('address.note.unlocked');
  } else if (watching) {
    $('walletStatus').textContent = t('state.watching', { addr: viewAddress });
    $('sideKeyMode').textContent = t('side.key.unloaded');
    $('sideMode').textContent = t('side.mode.watching');
    $('addressNote').textContent = t('address.note.watching');
  } else {
    $('walletStatus').textContent = t('state.closedHint');
    $('sideKeyMode').textContent = t('side.key.none');
    $('sideMode').textContent = t('side.mode.closed');
    $('addressNote').textContent = '';
  }
  $('addressValue').textContent = addr || '—';
  renderAddresses();
  if (watching) $('watchAddr').value = viewAddress;
  if (!addr) {
    $('sideBalance').textContent = '—';
    $('balanceBig').textContent = '—';
    clearChildren($('historyBody'));
    const tr = document.createElement('tr');
    const c = document.createElement('td');
    c.colSpan = 7;
    c.textContent = t('state.closed');
    tr.appendChild(c);
    $('historyBody').appendChild(tr);
    $('historyMeta').textContent = '';
    $('historyStatus').textContent = '';
  } else {
    $('sideBalance').textContent = balanceText(addr);
    $('balanceBig').textContent = balanceText(addr);
  }
  renderSendButton();
}

function renderAddresses() {
  const panel = $('dualPanel');
  const box = $('dualBox');
  if (!panel || !box) return;
  const show = !!wallet && wallet.walletAddress !== wallet.passportAddress;
  panel.classList.toggle('hidden', !show);
  clearChildren(box);
  if (!show) return;
  [['wallet', wallet.walletAddress], ['passport', wallet.passportAddress]].forEach(([scheme, addr]) => {
    const active = scheme === activeScheme;
    const card = document.createElement('div');
    card.className = 'addr-card' + (active ? ' active' : '');
    const head = document.createElement('div');
    head.className = 'row';
    const name = document.createElement('b');
    name.textContent = schemeLabel(scheme);
    head.appendChild(name);
    if (active) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = t('dual.active');
      head.appendChild(badge);
    }
    const addrEl = document.createElement('div');
    addrEl.className = 'mono';
    addrEl.style.marginTop = '3px';
    addrEl.textContent = addr;
    const bal = document.createElement('div');
    bal.className = 'hint';
    bal.textContent = t('dual.balance', { amount: balanceText(addr) });
    card.appendChild(head);
    card.appendChild(addrEl);
    card.appendChild(bal);
    if (!active) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'button';
      btn.style.marginTop = '4px';
      btn.textContent = t('dual.use');
      btn.addEventListener('click', () => switchActive(scheme));
      card.appendChild(btn);
    }
    box.appendChild(card);
  });
}

function switchActive(scheme) {
  if (!setActiveScheme(scheme, true)) return;
  renderWallet();
  refreshHistory(true);
  log(t('log.activeChanged', { kind: schemeLabel(activeScheme), addr: currentAddress() }));
}

function showBackup(seed) {
  backupSeed = seed;
  $('backupSeed').value = seed;
  $('backupPanel').classList.remove('hidden');
}
function hideBackup() {
  backupSeed = '';
  $('backupSeed').value = '';
  $('backupPass').value = '';
  $('backupPass2').value = '';
  setHint('backupMsg', t('backup.hint'), '');
  $('backupPanel').classList.add('hidden');
}
function clearPrepared() {
  prepared = null;
  $('sendConfirm').checked = false;
  $('sendConfirm').disabled = true;
  $('preflightOut').textContent = '';
  $('preflightOut').className = 'hint';
  renderSendButton();
}
function renderSendButton() {
  const enabled = !!(wallet && prepared && $('sendConfirm').checked && !busy);
  $('sendBtn').disabled = !enabled;
  $('preflightBtn').disabled = !wallet || busy;
  $('sendConfirm').disabled = !prepared || busy;
  if (!prepared) $('sendConfirm').checked = false;
}

function renderPending() {
  const el = $('pendingList');
  clearChildren(el);
  if (!pending.length) {
    el.textContent = t('pending.empty');
    el.className = 'hint';
    return;
  }
  el.className = '';
  pending.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'mono';
    row.style.marginTop = '4px';
    row.textContent = t(item.statusKey || 'pending.mempool') + ' · ' + item.tx.amount + ' AGT → ' + shortAddr(item.tx.to) + ' · TX ' + item.tx.txid;
    el.appendChild(row);
  });
}

async function fetchJson(url, opts) {
  const r = await fetch(url, Object.assign({ cache: 'no-store' }, opts || {}));
  let j = null;
  try { j = await r.json(); } catch {}
  return { r, j: j || {} };
}

async function refreshNetwork() {
  try {
    const [infoRes, nodesRes] = await Promise.allSettled([
      fetchJson('/info'),
      fetchJson('/network/nodes')
    ]);
    if (infoRes.status === 'fulfilled' && infoRes.value.r.ok) {
      const info = infoRes.value.j;
      $('sideHeight').textContent = info.blocks !== undefined ? Number(info.blocks).toLocaleString(locale()) : '—';
      $('sideMempool').textContent = info.mempool !== undefined ? String(info.mempool) : '—';
      $('statusBlocks').textContent = info.blocks !== undefined ? Number(info.blocks).toLocaleString(locale()) : '—';
    } else {
      $('sideHeight').textContent = t('side.noData');
      $('sideMempool').textContent = t('side.noData');
      $('statusBlocks').textContent = t('side.noData');
    }
    if (nodesRes.status === 'fulfilled' && nodesRes.value.r.ok) {
      const nodes = Array.isArray(nodesRes.value.j.nodes) ? nodesRes.value.j.nodes : [];
      const up = nodes.filter((n) => n && (n.reachable === true || n.status === 'responding' || n.ok === true)).length;
      $('sideNodes').textContent = up + ' / ' + nodes.length;
    } else {
      $('sideNodes').textContent = t('side.noData');
    }
  } catch (e) {
    log(t('log.networkError', { msg: errMsg(e) }));
  }
}

async function fetchBalanceOf(addr) {
  const { r, j } = await fetchJson('/api/v1/balance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address: addr })
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + (j.error ? ' ' + j.error : ''));
  const n = Number(j.balance);
  if (!Number.isFinite(n)) throw new Error(t('balance.errorShort'));
  return n;
}

async function refreshBalance(silent) {
  const addrs = walletAddresses();
  if (!addrs.length) { renderWallet(); return false; }
  const results = await Promise.allSettled(addrs.map((a) => fetchBalanceOf(a)));
  let okAny = false;
  results.forEach((res, i) => {
    const a = addrs[i];
    if (res.status === 'fulfilled') { addrBalances[a] = res.value; okAny = true; }
    else if (addrBalances[a] === undefined) addrBalances[a] = null;
  });
  let switched = false;
  if (wallet && okAny && !activeManual) switched = pickActiveByBalance();
  const addr = currentAddress();
  const cur = addr ? addrBalances[addr] : undefined;
  if (cur !== undefined && cur !== null) {
    $('balanceNote').textContent = t('balance.updated', { time: new Date().toLocaleTimeString(locale()) });
    if (!silent) log(t('log.balanceUpdated', { amount: balanceText(addr) }));
  } else {
    const idx = addrs.indexOf(addr);
    const rej = idx >= 0 && results[idx] && results[idx].status === 'rejected' ? results[idx].reason : null;
    const msg = rej ? errMsg(rej) : '';
    $('balanceNote').textContent = t('balance.error', { msg });
    if (!silent) log(t('log.balanceError', { msg }));
  }
  renderWallet();
  if (switched) {
    refreshHistory(true);
    log(t('log.activeChanged', { kind: schemeLabel(activeScheme), addr: currentAddress() }));
  }
  return switched;
}

function renderHistory(data, addr) {
  const body = $('historyBody');
  clearChildren(body);
  const txs = Array.isArray(data.txs) ? data.txs : [];
  if (!txs.length) {
    const tr = document.createElement('tr');
    const c = document.createElement('td');
    c.colSpan = 7;
    c.textContent = t('history.noOps');
    tr.appendChild(c);
    body.appendChild(tr);
  } else {
    txs.slice(0, 200).forEach((tx) => {
      const incoming = tx.to === addr;
      const coinbase = tx.from === 'COINBASE';
      const tr = document.createElement('tr');
      const cells = [
        timeLabel(tx.ts),
        coinbase ? t('history.type.reward') : (incoming ? t('history.type.in') : t('history.type.out')),
        (coinbase || incoming ? '+' : '−') + String(tx.amount) + ' AGT',
        coinbase ? 'coinbase' : (incoming ? shortAddr(tx.from) : shortAddr(tx.to)),
        tx.height !== undefined ? String(tx.height) : '—',
        tx.memo || '—',
        tx.txid || '—'
      ];
      cells.forEach((value, i) => {
        const td = document.createElement('td');
        if (i === 3 || i === 6) td.className = 'mono';
        td.textContent = value === undefined || value === null || value === '' ? '—' : String(value);
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
  }
  const parts = [];
  if (data.height !== undefined) parts.push(t('history.meta.height', { height: data.height }));
  if (data.scannedTxs !== undefined) parts.push(t('history.meta.scanned', { n: data.scannedTxs }));
  if (data.note) parts.push(lang === 'ru' ? String(data.note) : t('history.note'));
  $('historyMeta').textContent = parts.join(' · ');
  $('historyStatus').textContent = t('history.status', { shown: Math.min(txs.length, 200), total: txs.length, addr: shortAddr(addr) });
}

async function refreshHistory(silent) {
  const addr = currentAddress();
  if (!addr) return;
  try {
    const { r, j } = await fetchJson('/history/' + encodeURIComponent(addr));
    if (!r.ok) throw new Error('HTTP ' + r.status + (j.error ? ' ' + j.error : ''));
    if (addr !== currentAddress()) return;
    renderHistory(j, addr);
    if (!silent) log(t('log.historyUpdated', { n: Array.isArray(j.txs) ? j.txs.length : 0 }));
  } catch (e) {
    if (addr !== currentAddress()) return;
    $('historyMeta').textContent = '';
    $('historyStatus').textContent = t('history.error', { msg: errMsg(e) });
    const body = $('historyBody');
    clearChildren(body);
    const tr = document.createElement('tr');
    const c = document.createElement('td');
    c.colSpan = 7;
    c.textContent = t('history.loadError');
    tr.appendChild(c);
    body.appendChild(tr);
    if (!silent) log(t('log.historyError', { msg: errMsg(e) }));
  }
}

function walletFromSeed(seed, preferredAddr) {
  const c = candidateFromSeed(seed);
  const preferred = preferredAddr && preferredAddr === c.address && c.address !== c.walletAddress ? 'passport' : 'wallet';
  return {
    seed: c.seed,
    pubHex: c.pubHex,
    pem: c.pem,
    walletAddress: c.walletAddress,
    passportAddress: c.address,
    preferred
  };
}
function startActiveAddress() {
  activeScheme = wallet && wallet.preferred === 'passport' ? 'passport' : 'wallet';
  activeManual = false;
  addrBalances = {};
}

function openWalletFromText(text) {
  let preferred = null;
  const raw = String(text || '').trim();
  if (raw.startsWith('{')) {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j.address === 'string' && ADDR_RE.test(j.address)) preferred = normAddr(j.address);
    } catch { /* ignore */ }
  }
  let seed;
  try { seed = seedFromPriv(raw); }
  catch (e) { throw new Error(e && e.message ? e.message : t('err.badKey')); }
  if (!seed) throw new Error(t('err.needKey'));
  wallet = walletFromSeed(seed, preferred);
  startActiveAddress();
  viewAddress = '';
  try { localStorage.setItem(VIEW_KEY, currentAddress()); } catch {}
  prepared = null;
  hideBackup();
  $('sendTo').value = '';
  $('sendAmount').value = '';
  $('sendMemo').value = '';
  $('sendMsg').textContent = '';
  clearPrepared();
  renderWallet();
  refreshBalance();
  refreshHistory();
}

$('newWalletBtn').addEventListener('click', () => {
  if (!window.crypto || !window.crypto.getRandomValues) {
    setHint('importMsg', t('err.noRandom'), 'error');
    return;
  }
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const seed = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    wallet = walletFromSeed(seed, null);
  } catch (e) {
    setHint('importMsg', t('err.generate', { msg: errMsg(e) }), 'error');
    return;
  }
  startActiveAddress();
  viewAddress = '';
  try { localStorage.setItem(VIEW_KEY, currentAddress()); } catch {}
  showBackup(seed);
  prepared = null;
  clearPrepared();
  renderWallet();
  log(t('log.walletCreated', { addr: currentAddress() }));
  setHint('importMsg', t('wallet.created'), 'ok');
  refreshBalance();
  refreshHistory();
});

$('downloadBackupBtn').addEventListener('click', async () => {
  if (!wallet || !backupSeed) return;
  const pass = $('backupPass').value;
  const pass2 = $('backupPass2').value;
  if (pass || pass2) {
    if (pass.length < 8) { setHint('backupMsg', t('err.passShort'), 'error'); return; }
    if (pass !== pass2) { setHint('backupMsg', t('err.passMismatch'), 'error'); return; }
  }
  const btn = $('downloadBackupBtn');
  btn.disabled = true;
  try {
    const data = {
      format: 'agentcoin-wallet-seed-v1',
      network: 'AGENTCOIN',
      address: currentAddress(),
      privateKey: backupSeed,
      createdAt: new Date().toISOString(),
      warning: t('backup.warningKey')
    };
    let out, encrypted = false;
    if (pass) {
      out = JSON.stringify(await encryptBackup(data, pass), null, 2);
      encrypted = true;
    } else {
      out = JSON.stringify(data, null, 2);
    }
    const blob = new Blob([out], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'agentcoin-wallet-' + currentAddress().slice(0, 14) + (encrypted ? '-encrypted' : '') + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    $('backupPass').value = '';
    $('backupPass2').value = '';
    if (encrypted) {
      setHint('backupMsg', t('backup.encrypted.done'), 'ok');
      log(t('log.backupEncrypted'));
    } else {
      setHint('backupMsg', t('backup.plain.done'), 'error');
      log(t('log.backupPlain'));
    }
  } catch (e) {
    setHint('backupMsg', t('backup.error', { msg: errMsg(e) }), 'error');
    log(t('log.backupError', { msg: errMsg(e) }));
  } finally {
    btn.disabled = false;
  }
});
$('copySeedBtn').addEventListener('click', async () => {
  if (!backupSeed) return;
  try { await navigator.clipboard.writeText(backupSeed); log(t('log.seedCopied')); }
  catch { log(t('log.seedCopyError')); }
});
$('hideSeedBtn').addEventListener('click', () => {
  hideBackup();
  log(t('log.seedHidden'));
});

$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (file.size > 100000) { setHint('importMsg', t('err.fileBig'), 'error'); return; }
  try {
    $('importKey').value = await file.text();
    setHint('importMsg', t('import.fileLoaded'), '');
  } catch (err) {
    setHint('importMsg', t('err.fileRead', { msg: errMsg(err) }), 'error');
  }
});
$('importBtn').addEventListener('click', async () => {
  const text = $('importKey').value;
  const pass = $('importPass').value;
  if (!text.trim()) { setHint('importMsg', t('err.needImport'), 'error'); return; }
  const btn = $('importBtn');
  btn.disabled = true;
  try {
    let importText = text.trim();
    let wasEncrypted = false;
    if (importText.startsWith('{')) {
      let obj = null;
      try { obj = JSON.parse(importText); } catch { /* не JSON — пусть решает openWalletFromText */ }
      if (isEncryptedBackup(obj)) {
        if (!pass) throw new Error(t('err.encryptedNeedPass'));
        importText = await decryptBackup(obj, pass);
        wasEncrypted = true;
      }
    }
    openWalletFromText(importText);
    $('importKey').value = '';
    $('importPass').value = '';
    $('importFile').value = '';
    setHint('importMsg', wasEncrypted
      ? t('import.done.encrypted', { addr: currentAddress() })
      : t('import.done.plain', { addr: currentAddress() }), 'ok');
    log(wasEncrypted
      ? t('log.importEncrypted', { addr: currentAddress() })
      : t('log.importPlain', { addr: currentAddress() }));
  } catch (e) {
    setHint('importMsg', t('err.import', { msg: errMsg(e) }), 'error');
    log(t('log.importError', { msg: errMsg(e) }));
  } finally {
    btn.disabled = false;
  }
});

$('watchBtn').addEventListener('click', () => {
  if (wallet) {
    setHint('watchMsg', t('err.lockFirst'), 'error');
    return;
  }
  const addr = normAddr($('watchAddr').value);
  if (!addr) { setHint('watchMsg', t('err.badAddress'), 'error'); return; }
  viewAddress = addr;
  try { localStorage.setItem(VIEW_KEY, viewAddress); } catch {}
  $('watchAddr').value = addr;
  setHint('watchMsg', t('watch.done', { addr }), 'ok');
  clearPrepared();
  renderWallet();
  log(t('log.watch', { addr }));
  refreshBalance();
  refreshHistory();
});

$('lockBtn').addEventListener('click', () => {
  if (!wallet) return;
  viewAddress = currentAddress();
  try { localStorage.setItem(VIEW_KEY, viewAddress); } catch {}
  wallet = null;
  activeManual = false;
  hideBackup();
  clearPrepared();
  renderWallet();
  log(t('log.locked'));
  refreshBalance();
  refreshHistory();
});
$('forgetWatchBtn').addEventListener('click', () => {
  viewAddress = '';
  try { localStorage.removeItem(VIEW_KEY); } catch {}
  clearPrepared();
  renderWallet();
  log(t('log.forgotten'));
});

$('copyAddressBtn').addEventListener('click', async () => {
  const addr = currentAddress();
  if (!addr) return;
  try { await navigator.clipboard.writeText(addr); log(t('log.addrCopied')); }
  catch { log(t('log.addrCopyError')); }
});
$('refreshBalanceBtn').addEventListener('click', () => refreshBalance());
$('refreshHistoryBtn').addEventListener('click', () => refreshHistory());

['sendTo', 'sendAmount', 'sendMemo'].forEach((id) => {
  $(id).addEventListener('input', () => {
    if (prepared) {
      prepared = null;
      $('preflightOut').textContent = t('send.changed');
      $('preflightOut').className = 'hint';
      renderSendButton();
    }
  });
});
$('sendConfirm').addEventListener('change', renderSendButton);

$('preflightBtn').addEventListener('click', async () => {
  if (!wallet || busy) return;
  const to = normAddr($('sendTo').value);
  if (!to) { setHint('preflightOut', t('err.recipient'), 'error'); return; }
  const info = activeInfo();
  if (to === info.address || to === wallet.walletAddress || to === wallet.passportAddress) { setHint('preflightOut', t('err.self'), 'error'); return; }
  const rawAmount = $('sendAmount').value.trim().replace(',', '.');
  if (!/^\d+(?:\.\d{1,9})?$/.test(rawAmount)) { setHint('preflightOut', t('err.amountFormat'), 'error'); return; }
  const amount = Number(rawAmount);
  if (!(amount > 0) || !Number.isFinite(amount)) { setHint('preflightOut', t('err.amountPositive'), 'error'); return; }
  const memo = $('sendMemo').value.trim();
  if (memo.length > 120) { setHint('preflightOut', t('err.memoLong'), 'error'); return; }

  busy = true;
  prepared = null;
  renderSendButton();
  setHint('preflightOut', t('send.signing'), '');
  try {
    const tx = buildTx({ privKeyHex: wallet.seed, fromPubHex: info.fromPubHex, from: info.address, to, amount, memo });
    const { r, j } = await fetchJson('/tx/preflight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tx)
    });
    if (!r.ok) throw new Error('HTTP ' + r.status + (j.error ? ' ' + j.error : ''));
    const checks = [
      [t('check.format'), j.format && j.format.ok],
      [t('check.signature'), j.signature && j.signature.ok],
      [t('check.balance'), j.balance && j.balance.ok],
      [t('check.nonce'), j.nonce && j.nonce.ok],
      [t('check.network'), j.network_ok !== false]
    ];
    const failed = checks.filter((x) => !x[1]).map((x) => x[0]);
    if (failed.length) {
      const detail = [];
      if (j.format && j.format.error) detail.push(t('detail.format', { msg: j.format.error }));
      if (j.signature && j.signature.error) detail.push(t('detail.signature', { msg: j.signature.error }));
      if (j.nonce && (j.nonce.in_chain || j.nonce.in_queue)) detail.push(t('detail.nonce'));
      if (j.balance && j.balance.ok === false) detail.push(t('detail.balance', { avail: j.balance.available, need: j.balance.needed }));
      prepared = null;
      setHint('preflightOut', t('preflight.failed', { failed: failed.join(', '), detail: detail.length ? ': ' + detail.join('; ') : '' }), 'error');
      log(t('log.preflightFailed', { failed: failed.join(', ') }));
    } else {
      prepared = tx;
      const avail = j.balance && j.balance.available !== undefined ? fmtAgt(j.balance.available) : '—';
      setHint('preflightOut', t('preflight.ok', { avail, txid: tx.txid }), 'ok');
      log(t('log.preflightOk', { amount: tx.amount, to: shortAddr(tx.to), txid: tx.txid.slice(0, 16) }));
    }
  } catch (e) {
    prepared = null;
    setHint('preflightOut', t('preflight.error', { msg: errMsg(e) }), 'error');
    log(t('log.preflightError', { msg: errMsg(e) }));
  }
  busy = false;
  renderSendButton();
});

$('sendBtn').addEventListener('click', async () => {
  if (!wallet || !prepared || !$('sendConfirm').checked || busy) return;
  busy = true;
  renderSendButton();
  const tx = prepared;
  setHint('sendMsg', t('send.sending'), '');
  try {
    const { r, j } = await fetchJson('/tx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tx)
    });
    if (r.status >= 200 && r.status < 300 && j.accepted) {
      pending.unshift({ tx, statusKey: 'pending.mempool' });
      renderPending();
      prepared = null;
      $('sendTo').value = '';
      $('sendAmount').value = '';
      $('sendMemo').value = '';
      $('sendConfirm').checked = false;
      setHint('sendMsg', t('send.accepted', { txid: tx.txid }), 'ok');
      setHint('preflightOut', '', '');
      log(t('log.sent', { amount: tx.amount, to: shortAddr(tx.to), txid: tx.txid }));
      setTimeout(() => { refreshBalance(true); refreshHistory(true); refreshNetwork(); }, 4000);
    } else {
      const reason = j.error || j.reason || ('HTTP ' + r.status);
      setHint('sendMsg', t('send.rejected', { reason }), 'error');
      log(t('log.txReject', { reason }));
    }
  } catch (e) {
    setHint('sendMsg', t('send.error', { msg: errMsg(e) }), 'error');
    log(t('log.txError', { msg: errMsg(e) }));
  }
  busy = false;
  renderSendButton();
});

document.querySelectorAll('[data-goto]').forEach((b) => {
  b.addEventListener('click', () => switchTab(b.getAttribute('data-goto')));
});
document.querySelectorAll('.tab-button[data-tab]').forEach((b) => {
  b.addEventListener('click', () => switchTab(b.getAttribute('data-tab')));
});
$('refreshBtn').addEventListener('click', () => {
  refreshNetwork();
  if (currentAddress()) { refreshBalance(); refreshHistory(); }
});
$('helpBtn').addEventListener('click', () => $('helpDialog').classList.remove('hidden'));
$('helpCloseBtn').addEventListener('click', () => $('helpDialog').classList.add('hidden'));
$('helpDialog').addEventListener('click', (e) => { if (e.target === $('helpDialog')) $('helpDialog').classList.add('hidden'); });

function setLang(next) {
  const l = next === 'en' ? 'en' : 'ru';
  if (l !== lang) {
    lang = l;
    try { localStorage.setItem(LANG_KEY, lang); } catch {}
  }
  applyStatic();
  renderWallet();
  renderPending();
  if (currentAddress()) {
    refreshBalance(true);
    refreshHistory(true);
  }
  refreshNetwork();
}
$('langRu').addEventListener('click', () => setLang('ru'));
$('langEn').addEventListener('click', () => setLang('en'));

(async function init() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === 'en' || saved === 'ru') lang = saved;
  } catch {}
  try {
    const saved = normAddr(localStorage.getItem(VIEW_KEY));
    if (saved) viewAddress = saved;
  } catch {}
  applyStatic();
  renderWallet();
  renderPending();
  await refreshNetwork();
  if (currentAddress()) {
    await Promise.allSettled([refreshBalance(true), refreshHistory(true)]);
  }
  log(t('log.started'));
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    refreshNetwork();
    if (currentAddress()) refreshBalance(true);
  }, 30000);
})();
