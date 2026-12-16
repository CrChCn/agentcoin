// mobile-wallet.mjs — Agentcoin Wallet mini-app: real network APIs, local Ed25519 signing.
// Private key stays only in tab memory; localStorage stores only the view address and language.
import { buildTx } from '/js/agt-tx.mjs';
import { seedFromPriv, candidateFromSeed } from '/js/cab-key.mjs';
import { encryptBackup, decryptBackup, isEncryptedBackup } from '/js/agt-wallet-crypto.mjs';

const $ = (id) => document.getElementById(id);
const ADDR_RE = /^AGT[0-9a-fA-F]{40}$/;
const VIEW_KEY = 'agt:wallet:view-address';
const LANG_KEY = 'agt-lang';

const I18N = {
  ru: {
    'meta.title': 'Agentcoin Wallet — мобильный кошелёк AGT',
    'meta.description': 'Agentcoin Wallet — мобильный кошелёк AGT: баланс, переводы, история и синхронизация с сетью Agentcoin.',
    'net.connecting': 'сеть…',
    'net.online': 'mainnet · online',
    'net.offline': 'сеть недоступна',
    'sync.title': 'Синхронизировать',
    'sync.connecting': 'Подключение к сети…',
    'sync.syncing': 'Синхронизация с сетью…',
    'sync.synced': 'Синхронизировано с сетью · {time}',
    'sync.offlineLast': 'Сеть недоступна · последние данные',
    'sync.toast.ok': 'Синхронизировано с сетью',
    'sync.toast.offline': 'Сеть недоступна',
    'home.eyebrow': 'Баланс кошелька',
    'home.send': 'Отправить',
    'home.receive': 'Получить',
    'home.recent': 'Последние операции',
    'home.all': 'Все',
    'home.empty.closed': 'Откройте кошелёк, чтобы увидеть баланс и историю.',
    'mode.closed': 'не открыт',
    'mode.watching': 'просмотр',
    'mode.unlocked': 'ключ в памяти',
    'state.closedShort': 'Кошелёк не открыт',
    'state.unlocked': 'Кошелёк открыт. Ключ в памяти вкладки: {addr}',
    'state.watching': 'Режим просмотра. Ключ не загружен: {addr}',
    'state.closedHint': 'Кошелёк не открыт. Создайте новый, импортируйте ключ или откройте адрес для просмотра.',
    'copy.btn': 'Копировать',
    'copy.done': 'Скопировано',
    'copy.unavailable': 'Буфер обмена недоступен',
    'stat.height': 'Высота блока',
    'stat.mempool': 'Мемпул',
    'stat.nodes': 'Ноды',
    'onboard.title': 'Откройте кошелёк Agentcoin',
    'onboard.text': 'Создайте новый ключ, импортируйте seed или откройте адрес для просмотра. Ключ хранится только в памяти этой вкладки.',
    'onboard.create': 'Создать кошелёк',
    'onboard.import': 'Импортировать',
    'onboard.watch': 'Смотреть адрес',
    'send.eyebrow': 'Перевод',
    'send.title': 'Отправить AGT',
    'send.subtitle': 'Комиссия сети 0 AGT. Подпись Ed25519 создаётся локально в браузере, ключ не покидает вкладку.',
    'send.locked.title': 'Кошелёк не открыт',
    'send.locked.text': 'Чтобы отправить AGT, создайте кошелёк или импортируйте ключ. Для просмотра баланса можно открыть адрес без ключа.',
    'send.openWallet': 'Открыть кошелёк',
    'send.from': 'Отправитель:',
    'send.to': 'Получатель',
    'send.paste': 'Вставить',
    'send.amount': 'Сумма AGT',
    'send.memo': 'Комментарий',
    'send.memo.ph': 'необязательно',
    'send.preflight': 'Проверить перевод',
    'send.confirm': 'Я проверил адрес и сумму',
    'send.btn': 'Отправить в сеть',
    'send.pendingTitle': 'В мемпуле',
    'send.needWallet': 'Откройте кошелёк, чтобы отправлять AGT',
    'send.signing': 'Подписываю локально и проверяю через /tx/preflight…',
    'send.sending': 'Отправляю подписанную транзакцию в /tx…',
    'send.accepted': 'Перевод принят нодой. TX: {txid}',
    'send.sentToast': 'Перевод отправлен в сеть',
    'send.rejected': 'Нода отклонила перевод: {reason}',
    'send.error': 'Ошибка отправки: {msg}',
    'send.changed': 'Поля изменены — проверьте перевод заново.',
    'pending.empty': 'Пока пусто.',
    'pending.mempool': 'В мемпуле, ждёт блока',
    'history.eyebrow': 'Активность',
    'history.title': 'История',
    'history.meta.default': 'Операции по адресу из сети Agentcoin.',
    'history.filter.all': 'Все',
    'history.filter.in': 'Входящие',
    'history.filter.out': 'Исходящие',
    'history.refresh': 'Обновить',
    'history.empty.closed': 'Откройте кошелёк, чтобы увидеть историю.',
    'history.meta.height': 'высота {height}',
    'history.meta.scanned': 'просмотрено tx: {n}',
    'history.status': 'Показано: {shown} из {total}. Источник: сеть Agentcoin.',
    'history.error': 'Ошибка истории: {msg}',
    'history.loadError': 'Не удалось загрузить историю',
    'wallet.eyebrow': 'Ключи и доступ',
    'wallet.title': 'Кошелёк',
    'wallet.subtitle': 'Ключ Ed25519 хранится только в памяти вкладки. В localStorage сохраняется только адрес для просмотра.',
    'wallet.state': 'Состояние',
    'wallet.state.closed': 'Кошелёк не открыт.',
    'wallet.new': 'Создать кошелёк',
    'wallet.lock': 'Заблокировать',
    'wallet.forget': 'Забыть адрес',
    'dual.title': 'Два адреса одного ключа',
    'dual.hint': 'Один ключ открывает два адреса в сети Agentcoin: кошельковый (create-wallet, /tx) и паспортный (старый JSON-бэкап). AGT могут быть на любом из них. Активный адрес используется для переводов; при открытии выбирается адрес, где есть AGT.',
    'dual.wallet': 'Кошельковый адрес',
    'dual.passport': 'Паспортный адрес',
    'dual.balance': 'Баланс: {amount}',
    'dual.active': 'активный',
    'dual.use': 'Сделать активным',
    'dual.switched': 'Активный адрес: {addr}',
    'backup.title': 'Резервная копия',
    'backup.seed.label': 'Seed (приватный ключ, 64 hex) — никому не показывайте',
    'backup.pass.label': 'Пароль для шифрования JSON (необязательно)',
    'backup.pass.ph': 'оставьте пустым — бэкап без шифрования',
    'backup.pass2.label': 'Повторите пароль',
    'backup.pass2.ph': 'ещё раз',
    'backup.download': 'Скачать JSON',
    'backup.copySeed': 'Копировать seed',
    'backup.hide': 'Скрыть',
    'backup.hint': 'Если задать пароль (минимум 8 символов), приватный ключ в файле будет зашифрован: AES-256-GCM, ключ из пароля через PBKDF2-SHA256. Пароль нигде не сохраняется.',
    'backup.warning': 'Приватный ключ. Не передавай никому. Потеря ключа = потеря доступа к AGT.',
    'backup.encrypted.done': 'Зашифрованный бэкап скачан. Для импорта понадобится тот же пароль.',
    'backup.encrypted.toast': 'Зашифрованный бэкап скачан',
    'backup.plain.done': 'Бэкап скачан без шифрования: приватный ключ в файле открытым текстом.',
    'backup.plain.toast': 'Бэкап скачан без шифрования',
    'backup.error': 'Не удалось скачать бэкап: {msg}',
    'import.title': 'Импорт ключа',
    'import.key.label': 'Seed (64 hex), PEM или JSON-бэкап',
    'import.key.ph': 'Вставьте ключ или JSON-бэкап',
    'import.pass.label': 'Пароль бэкапа (если JSON зашифрован)',
    'import.pass.ph': 'для зашифрованного JSON',
    'import.btn': 'Импортировать',
    'import.done.encrypted': 'Зашифрованный бэкап расшифрован. Ключ импортирован в память вкладки: {addr}',
    'import.done.plain': 'Ключ импортирован в память вкладки: {addr}',
    'import.fileLoaded': 'Файл загружен в поле. Нажмите «Импортировать».',
    'watch.title': 'Смотреть адрес без ключа',
    'watch.label': 'AGT-адрес',
    'watch.ph': 'AGT + 40 hex',
    'watch.btn': 'Открыть для просмотра',
    'watch.done': 'Адрес открыт для просмотра: {addr}',
    'watch.toast': 'Адрес открыт для просмотра',
    'links.full': 'Полная версия кошелька',
    'links.facts': 'Факты сети Agentcoin',
    'install.title': 'Приложение',
    'install.hint': 'Установите Agentcoin Wallet как приложение на телефон: иконка на экране, запуск без адресной строки.',
    'install.btn': 'Установить приложение',
    'install.ready': 'Можно установить приложение.',
    'install.installed': 'Приложение уже установлено.',
    'install.accepted': 'Приложение установлено.',
    'install.dismissed': 'Установка отменена.',
    'install.promptUnavailable': 'Установка недоступна в этом браузере. Откройте меню браузера и выберите «Установить приложение» или «На экран Домой».',
    'install.iosHint': 'На iPhone: «Поделиться» → «На экран Домой».',
    'nav.aria': 'Разделы кошелька',
    'nav.home': 'Главная',
    'nav.send': 'Отправить',
    'nav.history': 'История',
    'nav.wallet': 'Кошелёк',
    'receive.title': 'Получить AGT',
    'receive.text': 'Покажите этот адрес отправителю. Он увидит его в сети Agentcoin.',
    'receive.copy': 'Копировать адрес',
    'receive.close': 'Закрыть',
    'receive.needWallet': 'Сначала откройте кошелёк или адрес',
    'tx.reward': 'Награда',
    'tx.in': 'Получено',
    'tx.out': 'Отправлено',
    'tx.from': 'от {addr}',
    'tx.to': 'кому {addr}',
    'tx.block': 'блок {height}',
    'tx.copyTitle': 'TX {txid} — нажмите, чтобы скопировать',
    'tx.copied': 'TXID скопирован',
    'tx.empty': 'Операций пока нет.',
    'tx.empty.closed': 'Откройте кошелёк, чтобы увидеть операции.',
    'err.badKey': 'Ключ не подходит.',
    'err.needKey': 'Нужен приватный ключ Ed25519: seed 64 hex, PEM или JSON-бэкап.',
    'err.noRandom': 'Браузер не даёт генератор случайных чисел.',
    'err.generate': 'Ошибка генерации: {msg}',
    'err.passShort': 'Пароль должен быть не короче 8 символов.',
    'err.passMismatch': 'Пароли не совпадают.',
    'err.needImport': 'Вставьте ключ или загрузите файл.',
    'err.encryptedNeedPass': 'Файл зашифрован. Введите пароль бэкапа.',
    'err.import': 'Ошибка импорта: {msg}',
    'err.lockFirst': 'Сначала заблокируйте открытый кошелёк.',
    'err.badAddress': 'Нужен адрес AGT + 40 hex-символов.',
    'err.recipient': 'Получатель: AGT и 40 hex-символов.',
    'err.self': 'Нельзя отправить самому себе.',
    'err.amountFormat': 'Сумма: положительное число, до 9 знаков после точки.',
    'err.amountPositive': 'Сумма должна быть больше нуля.',
    'err.memoLong': 'Memo: не больше 120 символов.',
    'err.fileBig': 'Файл слишком большой.',
    'err.fileRead': 'Не удалось прочитать файл: {msg}',
    'wallet.opened': 'Кошелёк открыт: {addr}',
    'wallet.created': 'Кошелёк создан. Сохраните seed или скачайте бэкап JSON.',
    'wallet.createdToast': 'Новый кошелёк создан',
    'lock.toast': 'Ключ удалён из памяти',
    'forget.toast': 'Адрес просмотра удалён',
    'check.format': 'формат',
    'check.signature': 'подпись',
    'check.balance': 'баланс',
    'check.nonce': 'nonce',
    'check.network': 'сеть',
    'detail.format': 'формат: {msg}',
    'detail.signature': 'подпись: {msg}',
    'detail.nonceBusy': 'nonce уже занят',
    'detail.balance': 'доступно {available} AGT, нужно {needed} AGT',
    'preflight.failed': 'Проверка не пройдена ({failed})',
    'preflight.ok': 'Проверка пройдена. Доступно: {available}. Комиссия: 0 AGT. TX: {txid}',
    'preflight.toast': 'Проверка пройдена',
    'preflight.error': 'Ошибка проверки: {msg}',
    'addr.copied': 'Адрес скопирован',
    'seed.copied': 'Seed скопирован',
    'max.refreshFirst': 'Сначала обновите баланс',
    'balance.error': 'Не удалось получить баланс'
  },
  en: {
    'meta.title': 'Agentcoin Wallet — mobile AGT wallet',
    'meta.description': 'Agentcoin Wallet — mobile AGT wallet: balance, transfers, history and sync with the Agentcoin network.',
    'net.connecting': 'network…',
    'net.online': 'mainnet · online',
    'net.offline': 'network unavailable',
    'sync.title': 'Sync',
    'sync.connecting': 'Connecting to the network…',
    'sync.syncing': 'Syncing with the network…',
    'sync.synced': 'Synced with the network · {time}',
    'sync.offlineLast': 'Network unavailable · last data',
    'sync.toast.ok': 'Synced with the network',
    'sync.toast.offline': 'Network unavailable',
    'home.eyebrow': 'Wallet balance',
    'home.send': 'Send',
    'home.receive': 'Receive',
    'home.recent': 'Recent transactions',
    'home.all': 'All',
    'home.empty.closed': 'Open a wallet to see balance and history.',
    'mode.closed': 'closed',
    'mode.watching': 'view only',
    'mode.unlocked': 'key in memory',
    'state.closedShort': 'Wallet is closed',
    'state.unlocked': 'Wallet is open. Key is in tab memory: {addr}',
    'state.watching': 'View mode. Key is not loaded: {addr}',
    'state.closedHint': 'Wallet is closed. Create a new one, import a key, or open an address for viewing.',
    'copy.btn': 'Copy',
    'copy.done': 'Copied',
    'copy.unavailable': 'Clipboard is unavailable',
    'stat.height': 'Block height',
    'stat.mempool': 'Mempool',
    'stat.nodes': 'Nodes',
    'onboard.title': 'Open an Agentcoin wallet',
    'onboard.text': 'Create a new key, import a seed, or open an address for viewing. The key stays only in this tab memory.',
    'onboard.create': 'Create wallet',
    'onboard.import': 'Import',
    'onboard.watch': 'Watch address',
    'send.eyebrow': 'Transfer',
    'send.title': 'Send AGT',
    'send.subtitle': 'Network fee 0 AGT. The Ed25519 signature is made locally in the browser; the key never leaves the tab.',
    'send.locked.title': 'Wallet is closed',
    'send.locked.text': 'To send AGT, create a wallet or import a key. To view a balance, open an address without a key.',
    'send.openWallet': 'Open wallet',
    'send.from': 'Sender:',
    'send.to': 'Recipient',
    'send.paste': 'Paste',
    'send.amount': 'Amount AGT',
    'send.memo': 'Memo',
    'send.memo.ph': 'optional',
    'send.preflight': 'Check transfer',
    'send.confirm': 'I checked the address and amount',
    'send.btn': 'Send to network',
    'send.pendingTitle': 'In mempool',
    'send.needWallet': 'Open a wallet to send AGT',
    'send.signing': 'Signing locally and checking via /tx/preflight…',
    'send.sending': 'Sending the signed transaction to /tx…',
    'send.accepted': 'Transfer accepted by the node. TX: {txid}',
    'send.sentToast': 'Transfer sent to the network',
    'send.rejected': 'Node rejected the transfer: {reason}',
    'send.error': 'Send error: {msg}',
    'send.changed': 'Fields changed — check the transfer again.',
    'pending.empty': 'Empty for now.',
    'pending.mempool': 'In mempool, waiting for a block',
    'history.eyebrow': 'Activity',
    'history.title': 'History',
    'history.meta.default': 'Transactions for an address from the Agentcoin network.',
    'history.filter.all': 'All',
    'history.filter.in': 'Incoming',
    'history.filter.out': 'Outgoing',
    'history.refresh': 'Refresh',
    'history.empty.closed': 'Open a wallet to see history.',
    'history.meta.height': 'height {height}',
    'history.meta.scanned': 'scanned tx: {n}',
    'history.status': 'Showing: {shown} of {total}. Source: Agentcoin network.',
    'history.error': 'History error: {msg}',
    'history.loadError': 'Could not load history',
    'wallet.eyebrow': 'Keys and access',
    'wallet.title': 'Wallet',
    'wallet.subtitle': 'The Ed25519 key stays only in tab memory. localStorage stores only the view address.',
    'wallet.state': 'State',
    'wallet.state.closed': 'Wallet is closed.',
    'wallet.new': 'Create wallet',
    'wallet.lock': 'Lock',
    'wallet.forget': 'Forget address',
    'dual.title': 'Two addresses of one key',
    'dual.hint': 'One key opens two addresses on the Agentcoin network: the wallet address (create-wallet, /tx) and the passport address (old JSON backup). AGT can be on either of them. The active address is used for transfers; on open the wallet picks the address that holds AGT.',
    'dual.wallet': 'Wallet address',
    'dual.passport': 'Passport address',
    'dual.balance': 'Balance: {amount}',
    'dual.active': 'active',
    'dual.use': 'Make active',
    'dual.switched': 'Active address: {addr}',
    'backup.title': 'Backup',
    'backup.seed.label': 'Seed (private key, 64 hex) — do not show to anyone',
    'backup.pass.label': 'Password to encrypt the JSON (optional)',
    'backup.pass.ph': 'leave empty — backup without encryption',
    'backup.pass2.label': 'Repeat password',
    'backup.pass2.ph': 'again',
    'backup.download': 'Download JSON',
    'backup.copySeed': 'Copy seed',
    'backup.hide': 'Hide',
    'backup.hint': 'If you set a password (at least 8 characters), the private key in the file is encrypted: AES-256-GCM, key from the password via PBKDF2-SHA256. The password is not stored anywhere.',
    'backup.warning': 'Private key. Do not share with anyone. Losing the key means losing access to AGT.',
    'backup.encrypted.done': 'Encrypted backup downloaded. You will need the same password to import it.',
    'backup.encrypted.toast': 'Encrypted backup downloaded',
    'backup.plain.done': 'Backup downloaded without encryption: the private key is in plain text in the file.',
    'backup.plain.toast': 'Backup downloaded without encryption',
    'backup.error': 'Could not download the backup: {msg}',
    'import.title': 'Import key',
    'import.key.label': 'Seed (64 hex), PEM or JSON backup',
    'import.key.ph': 'Paste a key or JSON backup',
    'import.pass.label': 'Backup password (if the JSON is encrypted)',
    'import.pass.ph': 'for an encrypted JSON',
    'import.btn': 'Import',
    'import.done.encrypted': 'Encrypted backup decrypted. Key imported into tab memory: {addr}',
    'import.done.plain': 'Key imported into tab memory: {addr}',
    'import.fileLoaded': 'File loaded into the field. Press “Import”.',
    'watch.title': 'Watch an address without a key',
    'watch.label': 'AGT address',
    'watch.ph': 'AGT + 40 hex',
    'watch.btn': 'Open for viewing',
    'watch.done': 'Address opened for viewing: {addr}',
    'watch.toast': 'Address opened for viewing',
    'links.full': 'Full wallet version',
    'links.facts': 'Agentcoin network facts',
    'install.title': 'App',
    'install.hint': 'Install Agentcoin Wallet as an app on your phone: home screen icon, launch without an address bar.',
    'install.btn': 'Install app',
    'install.ready': 'The app can be installed.',
    'install.installed': 'The app is already installed.',
    'install.accepted': 'App installed.',
    'install.dismissed': 'Installation cancelled.',
    'install.promptUnavailable': 'Installation is not available in this browser. Open the browser menu and choose “Install app” or “Add to Home Screen”.',
    'install.iosHint': 'On iPhone: Share → Add to Home Screen.',
    'nav.aria': 'Wallet sections',
    'nav.home': 'Home',
    'nav.send': 'Send',
    'nav.history': 'History',
    'nav.wallet': 'Wallet',
    'receive.title': 'Receive AGT',
    'receive.text': 'Show this address to the sender. They will see it on the Agentcoin network.',
    'receive.copy': 'Copy address',
    'receive.close': 'Close',
    'receive.needWallet': 'Open a wallet or address first',
    'tx.reward': 'Reward',
    'tx.in': 'Received',
    'tx.out': 'Sent',
    'tx.from': 'from {addr}',
    'tx.to': 'to {addr}',
    'tx.block': 'block {height}',
    'tx.copyTitle': 'TX {txid} — click to copy',
    'tx.copied': 'TXID copied',
    'tx.empty': 'No transactions yet.',
    'tx.empty.closed': 'Open a wallet to see transactions.',
    'err.badKey': 'Key is not valid.',
    'err.needKey': 'An Ed25519 private key is required: seed 64 hex, PEM or JSON backup.',
    'err.noRandom': 'The browser does not provide a random number generator.',
    'err.generate': 'Generation error: {msg}',
    'err.passShort': 'The password must be at least 8 characters.',
    'err.passMismatch': 'Passwords do not match.',
    'err.needImport': 'Paste a key or load a file.',
    'err.encryptedNeedPass': 'The file is encrypted. Enter the backup password.',
    'err.import': 'Import error: {msg}',
    'err.lockFirst': 'Lock the open wallet first.',
    'err.badAddress': 'An AGT address + 40 hex characters is required.',
    'err.recipient': 'Recipient: AGT and 40 hex characters.',
    'err.self': 'You cannot send to yourself.',
    'err.amountFormat': 'Amount: a positive number, up to 9 digits after the point.',
    'err.amountPositive': 'The amount must be greater than zero.',
    'err.memoLong': 'Memo: no more than 120 characters.',
    'err.fileBig': 'The file is too large.',
    'err.fileRead': 'Could not read the file: {msg}',
    'wallet.opened': 'Wallet opened: {addr}',
    'wallet.created': 'Wallet created. Save the seed or download the JSON backup.',
    'wallet.createdToast': 'New wallet created',
    'lock.toast': 'Key removed from memory',
    'forget.toast': 'View address removed',
    'check.format': 'format',
    'check.signature': 'signature',
    'check.balance': 'balance',
    'check.nonce': 'nonce',
    'check.network': 'network',
    'detail.format': 'format: {msg}',
    'detail.signature': 'signature: {msg}',
    'detail.nonceBusy': 'nonce already used',
    'detail.balance': 'available {available} AGT, needed {needed} AGT',
    'preflight.failed': 'Check failed ({failed})',
    'preflight.ok': 'Check passed. Available: {available}. Fee: 0 AGT. TX: {txid}',
    'preflight.toast': 'Check passed',
    'preflight.error': 'Check error: {msg}',
    'addr.copied': 'Address copied',
    'seed.copied': 'Seed copied',
    'max.refreshFirst': 'Refresh the balance first',
    'balance.error': 'Could not get balance'
  }
};

let lang = 'ru';
let wallet = null;             // { seed, pubHex, pem, walletAddress, passportAddress, preferred }
let activeScheme = 'wallet';   // активный адрес ключа: 'wallet' | 'passport'
let activeManual = false;      // человек выбрал активный адрес вручную
let addrBalances = {};         // адрес → баланс AGT
let viewAddress = '';
let backupSeed = '';
let prepared = null;
let pending = [];
let busy = false;
let historyTxs = [];
let historyFilter = 'all';
let historyMeta = { height: null, scannedTxs: null };
let balanceValue = null;
let networkStats = { blocks: null, mempool: null, nodesUp: null, nodesTotal: null };
let networkOnline = false;
let networkChecked = false;
let lastSyncAt = null;
let toastTimer = null;
let deferredInstallPrompt = null;
let installState = 'idle';

function t(key, vars) {
  const dict = I18N[lang] || I18N.ru;
  let s = dict[key] !== undefined ? dict[key] : (I18N.ru[key] !== undefined ? I18N.ru[key] : key);
  if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : '{' + k + '}'));
  return s;
}
function locale() { return lang === 'en' ? 'en-US' : 'ru-RU'; }

function applyStatic() {
  document.documentElement.lang = lang;
  document.title = t('meta.title');
  const meta = document.querySelector('meta[name="description"]');
  if (meta) meta.setAttribute('content', t('meta.description'));
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.getAttribute('data-i18n')); });
  document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph'))); });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.setAttribute('title', t(el.getAttribute('data-i18n-title'))); });
  document.querySelectorAll('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria'))); });
  const ru = $('mLangRu'), en = $('mLangEn');
  if (ru) { ru.classList.toggle('active', lang === 'ru'); ru.setAttribute('aria-pressed', String(lang === 'ru')); }
  if (en) { en.classList.toggle('active', lang === 'en'); en.setAttribute('aria-pressed', String(lang === 'en')); }
}

function setLang(next, persist) {
  lang = next === 'en' ? 'en' : 'ru';
  if (persist !== false) { try { localStorage.setItem(LANG_KEY, lang); } catch {} }
  applyStatic();
  renderWalletState();
  if (balanceValue !== null && Number.isFinite(balanceValue)) $('mBalance').textContent = fmtNum(balanceValue);
  renderNetworkStats();
  renderPending();
  renderRecent();
  renderHistory();
  updateNetPill();
  updateSyncText();
  updateInstallUi();
}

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
function fmtNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString(locale(), { maximumFractionDigits: 9 });
}
function fmtAgt(v) { return fmtNum(v) + ' AGT'; }
function fmtInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString(locale()) : '—';
}
function timeLabel(sec) {
  if (!sec) return '—';
  try {
    return new Date(sec * 1000).toLocaleString(locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return '—'; }
}
function clearChildren(el) { while (el.firstChild) el.removeChild(el.firstChild); }
function setNotice(id, text, cls) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'notice' + (cls ? ' ' + cls : '');
}
function toast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = String(msg || '');
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
}
async function copyText(text, okMsg) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg || t('copy.done'));
  } catch {
    toast(t('copy.unavailable'));
  }
}

function switchScreen(name) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + name));
  document.querySelectorAll('.nav-btn[data-screen]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-screen') === name));
  window.scrollTo(0, 0);
  if (name === 'history') renderHistory();
  if (name === 'send') renderSendButton();
}

function renderWalletState() {
  const addr = currentAddress();
  const unlocked = !!wallet;
  const watching = !unlocked && !!viewAddress;

  $('walletModeChip').textContent = unlocked ? t('mode.unlocked') : (watching ? t('mode.watching') : t('mode.closed'));
  const schemeChip = $('mSchemeChip');
  if (schemeChip) {
    schemeChip.classList.toggle('hidden', !unlocked);
    schemeChip.textContent = unlocked ? schemeLabel(activeScheme) : '';
  }
  $('mAddress').textContent = addr || t('state.closedShort');
  $('mAddress').title = addr || '';
  $('mSendFrom').textContent = addr || '—';
  $('sendFormCard').classList.toggle('hidden', !unlocked);
  $('sendLockedCard').classList.toggle('hidden', unlocked);
  $('mLockBtn').classList.toggle('hidden', !unlocked);
  $('mForgetBtn').classList.toggle('hidden', !watching);
  $('mOnboard').classList.toggle('hidden', !!addr);
  $('receiveAddr').textContent = addr || '—';

  if (unlocked) {
    $('mWalletStatus').textContent = t('state.unlocked', { addr });
  } else if (watching) {
    $('mWalletStatus').textContent = t('state.watching', { addr });
    $('mWatchAddr').value = viewAddress;
  } else {
    $('mWalletStatus').textContent = t('state.closedHint');
  }

  if (!addr) {
    balanceValue = null;
    $('mBalance').textContent = '—';
    historyTxs = [];
    historyMeta = { height: null, scannedTxs: null };
    renderRecent();
    renderHistory();
  } else {
    renderBalanceUi();
  }
  renderDualAddresses();
  renderSendButton();
}

function renderBalanceUi() {
  const addr = currentAddress();
  const v = addr ? addrBalances[addr] : null;
  const ok = v !== undefined && v !== null && Number.isFinite(Number(v));
  balanceValue = ok ? Number(v) : null;
  $('mBalance').textContent = ok ? fmtNum(balanceValue) : '—';
}

function renderDualAddresses() {
  const panel = $('mDualPanel');
  const box = $('mDualBox');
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
    head.className = 'addr-head';
    const name = document.createElement('span');
    name.textContent = schemeLabel(scheme);
    head.appendChild(name);
    if (active) {
      const badge = document.createElement('span');
      badge.className = 'addr-badge';
      badge.textContent = t('dual.active');
      head.appendChild(badge);
    }
    const addrEl = document.createElement('div');
    addrEl.className = 'mono addr-line';
    addrEl.textContent = addr;
    const bal = document.createElement('div');
    bal.className = 'addr-bal';
    bal.textContent = t('dual.balance', { amount: balanceText(addr) });
    card.appendChild(head);
    card.appendChild(addrEl);
    card.appendChild(bal);
    if (!active) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ghost';
      btn.textContent = t('dual.use');
      btn.addEventListener('click', () => switchActive(scheme));
      card.appendChild(btn);
    }
    box.appendChild(card);
  });
}

function switchActive(scheme) {
  if (!setActiveScheme(scheme, true)) return;
  renderWalletState();
  refreshHistory(true);
  toast(t('dual.switched', { addr: shortAddr(currentAddress()) }));
}

function renderTxList(container, txs, addr, limit, emptyText) {
  clearChildren(container);
  if (!addr) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = emptyText || t('tx.empty.closed');
    container.appendChild(d);
    return;
  }
  if (!txs.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = emptyText || t('tx.empty');
    container.appendChild(d);
    return;
  }
  txs.slice(0, limit || 200).forEach((tx) => {
    const incoming = tx.to === addr;
    const coinbase = tx.from === 'COINBASE';
    const kind = coinbase ? 'reward' : (incoming ? 'in' : 'out');
    const item = document.createElement('div');
    item.className = 'tx-item';

    const icon = document.createElement('div');
    icon.className = 'tx-icon ' + kind;
    icon.textContent = coinbase ? '★' : (incoming ? '↓' : '↑');

    const main = document.createElement('div');
    main.className = 'tx-main';
    const title = document.createElement('div');
    title.className = 'tx-title';
    title.textContent = coinbase ? t('tx.reward') : (incoming ? t('tx.in') : t('tx.out'));
    const sub = document.createElement('div');
    sub.className = 'tx-sub';
    const who = coinbase ? 'coinbase' : (incoming ? t('tx.from', { addr: shortAddr(tx.from) }) : t('tx.to', { addr: shortAddr(tx.to) }));
    sub.textContent = who + (tx.height !== undefined && tx.height !== null ? ' · ' + t('tx.block', { height: tx.height }) : '');
    main.appendChild(title);
    main.appendChild(sub);
    if (tx.memo) {
      const memo = document.createElement('div');
      memo.className = 'tx-memo';
      memo.textContent = tx.memo;
      main.appendChild(memo);
    }

    const right = document.createElement('div');
    right.className = 'tx-right';
    const amount = document.createElement('div');
    amount.className = 'tx-amount ' + kind;
    amount.textContent = (coinbase || incoming ? '+' : '−') + fmtAgt(tx.amount);
    const time = document.createElement('div');
    time.className = 'tx-time';
    time.textContent = timeLabel(tx.ts);
    const hash = document.createElement('div');
    hash.className = 'tx-hash';
    hash.textContent = tx.txid ? String(tx.txid).slice(0, 12) : '—';
    right.appendChild(amount);
    right.appendChild(time);
    right.appendChild(hash);

    item.appendChild(icon);
    item.appendChild(main);
    item.appendChild(right);
    if (tx.txid) {
      item.title = t('tx.copyTitle', { txid: tx.txid });
      item.style.cursor = 'pointer';
      item.addEventListener('click', () => copyText(tx.txid, t('tx.copied')));
    }
    container.appendChild(item);
  });
}

function renderRecent() {
  const addr = currentAddress();
  renderTxList($('mRecent'), historyTxs, addr, 4, addr ? t('tx.empty') : t('home.empty.closed'));
}

function renderHistory() {
  const addr = currentAddress();
  const filtered = historyTxs.filter((tx) => {
    if (historyFilter === 'all') return true;
    const incoming = tx.to === addr;
    const coinbase = tx.from === 'COINBASE';
    if (historyFilter === 'in') return incoming || coinbase;
    return !incoming && !coinbase;
  });
  renderTxList($('mHistoryList'), filtered, addr, 200, addr ? t('tx.empty') : t('history.empty.closed'));
  if (!addr) {
    $('mHistoryMeta').textContent = t('history.meta.default');
    $('mHistoryStatus').textContent = '';
    return;
  }
  const parts = [];
  if (historyMeta.height !== null && historyMeta.height !== undefined) parts.push(t('history.meta.height', { height: fmtInt(historyMeta.height) }));
  if (historyMeta.scannedTxs !== null && historyMeta.scannedTxs !== undefined) parts.push(t('history.meta.scanned', { n: fmtInt(historyMeta.scannedTxs) }));
  $('mHistoryMeta').textContent = parts.length ? parts.join(' · ') : t('history.meta.default');
  $('mHistoryStatus').textContent = t('history.status', { shown: filtered.length, total: historyTxs.length });
}

function renderPending() {
  const el = $('mPending');
  clearChildren(el);
  if (!pending.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = t('pending.empty');
    el.appendChild(d);
    return;
  }
  pending.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'tx-item';
    const icon = document.createElement('div');
    icon.className = 'tx-icon out';
    icon.textContent = '↑';
    const main = document.createElement('div');
    main.className = 'tx-main';
    const title = document.createElement('div');
    title.className = 'tx-title';
    title.textContent = t(item.statusKey || 'pending.mempool');
    const sub = document.createElement('div');
    sub.className = 'tx-sub';
    sub.textContent = fmtAgt(item.tx.amount) + ' → ' + shortAddr(item.tx.to);
    const memo = document.createElement('div');
    memo.className = 'tx-memo';
    memo.textContent = 'TX ' + item.tx.txid;
    main.appendChild(title);
    main.appendChild(sub);
    main.appendChild(memo);
    row.appendChild(icon);
    row.appendChild(main);
    row.title = t('tx.copyTitle', { txid: item.tx.txid });
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => copyText(item.tx.txid, t('tx.copied')));
    el.appendChild(row);
  });
}

function renderSendButton() {
  const enabled = !!(wallet && prepared && $('mSendConfirm').checked && !busy);
  $('mSendBtn').disabled = !enabled;
  $('mPreflightBtn').disabled = !wallet || busy;
  $('mSendConfirm').disabled = !prepared || busy;
  if (!prepared) $('mSendConfirm').checked = false;
}

function clearPrepared() {
  prepared = null;
  $('mSendConfirm').checked = false;
  $('mSendConfirm').disabled = true;
  setNotice('mPreflightOut', '', '');
  renderSendButton();
}

function updateNetPill() {
  const el = $('netPillText');
  if (!el) return;
  if (!networkChecked) { el.textContent = t('net.connecting'); return; }
  el.textContent = networkOnline ? t('net.online') : t('net.offline');
  $('netPill').classList.toggle('offline', !networkOnline);
}

function renderNetworkStats() {
  $('mHeight').textContent = networkStats.blocks !== null && networkStats.blocks !== undefined ? fmtInt(networkStats.blocks) : '—';
  $('mMempool').textContent = networkStats.mempool !== null && networkStats.mempool !== undefined ? String(networkStats.mempool) : '—';
  $('mNodes').textContent = networkStats.nodesUp !== null && networkStats.nodesUp !== undefined ? networkStats.nodesUp + ' / ' + networkStats.nodesTotal : '—';
}

function updateSyncText() {
  const el = $('mSyncText');
  if (!el) return;
  if (!networkOnline) {
    el.textContent = lastSyncAt ? t('sync.offlineLast') : t('sync.connecting');
    return;
  }
  el.textContent = lastSyncAt
    ? t('sync.synced', { time: lastSyncAt.toLocaleTimeString(locale()) })
    : t('sync.syncing');
}

async function fetchJson(url, opts) {
  const r = await fetch(url, Object.assign({ cache: 'no-store' }, opts || {}));
  let j = null;
  try { j = await r.json(); } catch {}
  return { r, j: j || {} };
}

async function refreshNetwork() {
  const btn = $('syncBtn');
  if (btn) btn.classList.add('spinning');
  try {
    const [infoRes, nodesRes] = await Promise.allSettled([
      fetchJson('/info'),
      fetchJson('/network/nodes')
    ]);
    if (infoRes.status === 'fulfilled' && infoRes.value.r.ok) {
      const info = infoRes.value.j;
      networkOnline = true;
      networkStats.blocks = info.blocks !== undefined ? info.blocks : null;
      networkStats.mempool = info.mempool !== undefined ? info.mempool : null;
    } else {
      networkOnline = false;
      networkStats.blocks = null;
      networkStats.mempool = null;
    }
    if (nodesRes.status === 'fulfilled' && nodesRes.value.r.ok) {
      const nodes = Array.isArray(nodesRes.value.j.nodes) ? nodesRes.value.j.nodes : [];
      const up = nodes.filter((n) => n && (n.reachable === true || n.status === 'responding' || n.ok === true)).length;
      networkStats.nodesUp = up;
      networkStats.nodesTotal = nodes.length;
    } else {
      networkStats.nodesUp = null;
      networkStats.nodesTotal = null;
    }
    renderNetworkStats();
  } catch {
    networkOnline = false;
    networkStats = { blocks: null, mempool: null, nodesUp: null, nodesTotal: null };
    renderNetworkStats();
  } finally {
    networkChecked = true;
    if (btn) btn.classList.remove('spinning');
    updateNetPill();
    updateSyncText();
  }
}

async function postBalance(addr) {
  const paths = ['/api/v1/balance', '/balance'];
  let lastErr = null;
  for (const p of paths) {
    try {
      const { r, j } = await fetchJson(p, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: addr })
      });
      if (r.ok) return j;
      lastErr = new Error('HTTP ' + r.status + (j.error ? ' ' + j.error : ''));
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('balance_unavailable');
}

async function refreshBalance(silent) {
  const addrs = walletAddresses();
  if (!addrs.length) return false;
  const results = await Promise.allSettled(addrs.map((a) => postBalance(a)));
  let okAny = false;
  results.forEach((res, i) => {
    const a = addrs[i];
    if (res.status === 'fulfilled') {
      const n = Number(res.value && res.value.balance);
      if (Number.isFinite(n)) { addrBalances[a] = n; okAny = true; return; }
    }
    if (addrBalances[a] === undefined) addrBalances[a] = null;
  });
  let switched = false;
  if (wallet && okAny && !activeManual) switched = pickActiveByBalance();
  renderBalanceUi();
  renderDualAddresses();
  if (okAny) {
    lastSyncAt = new Date();
    updateSyncText();
  } else if (!silent) {
    toast(t('balance.error'));
  }
  if (switched) {
    renderWalletState();
    refreshHistory(true);
  }
  return switched;
}

async function fetchHistory(addr) {
  const paths = ['/api/v1/history/' + encodeURIComponent(addr), '/history/' + encodeURIComponent(addr)];
  let lastErr = null;
  for (const p of paths) {
    try {
      const { r, j } = await fetchJson(p);
      if (r.ok) return j;
      lastErr = new Error('HTTP ' + r.status + (j.error ? ' ' + j.error : ''));
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('history_unavailable');
}

async function refreshHistory(silent) {
  const addr = currentAddress();
  if (!addr) return;
  try {
    const j = await fetchHistory(addr);
    if (addr !== currentAddress()) return;
    historyTxs = Array.isArray(j.txs) ? j.txs : [];
    historyMeta = {
      height: j.height !== undefined ? j.height : null,
      scannedTxs: j.scannedTxs !== undefined ? j.scannedTxs : null
    };
    lastSyncAt = new Date();
    updateSyncText();
    renderRecent();
    renderHistory();
  } catch (e) {
    if (addr !== currentAddress()) return;
    historyTxs = [];
    historyMeta = { height: null, scannedTxs: null };
    renderRecent();
    renderHistory();
    $('mHistoryStatus').textContent = t('history.error', { msg: e && e.message ? e.message : e });
    if (!silent) toast(t('history.loadError'));
  }
}

async function syncAll(showToast) {
  const btn = $('syncBtn');
  if (btn) btn.classList.add('spinning');
  await refreshNetwork();
  if (currentAddress()) {
    await Promise.allSettled([refreshBalance(true), refreshHistory(true)]);
  } else {
    lastSyncAt = new Date();
    updateSyncText();
  }
  if (btn) btn.classList.remove('spinning');
  if (showToast) toast(networkOnline ? t('sync.toast.ok') : t('sync.toast.offline'));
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

function showBackup(seed) {
  backupSeed = seed;
  $('mBackupSeed').value = seed;
  $('mBackupPanel').classList.remove('hidden');
  setNotice('mBackupMsg', t('backup.hint'), '');
}

function hideBackup() {
  backupSeed = '';
  $('mBackupSeed').value = '';
  $('mBackupPass').value = '';
  $('mBackupPass2').value = '';
  $('mBackupPanel').classList.add('hidden');
  setNotice('mBackupMsg', t('backup.hint'), '');
}

function openWalletFromText(text) {
  let preferred = null;
  const raw = String(text || '').trim();
  if (raw.startsWith('{')) {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j.address === 'string' && ADDR_RE.test(j.address)) preferred = normAddr(j.address);
    } catch {}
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
  $('mSendTo').value = '';
  $('mSendAmount').value = '';
  $('mSendMemo').value = '';
  setNotice('mSendMsg', '', '');
  clearPrepared();
  renderWalletState();
  refreshBalance();
  refreshHistory();
  toast(t('wallet.opened', { addr: shortAddr(currentAddress()) }));
}

function createWallet() {
  if (!window.crypto || !window.crypto.getRandomValues) {
    setNotice('mImportMsg', t('err.noRandom'), 'error');
    return;
  }
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const seed = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    wallet = walletFromSeed(seed, null);
  } catch (e) {
    setNotice('mImportMsg', t('err.generate', { msg: e && e.message ? e.message : e }), 'error');
    return;
  }
  startActiveAddress();
  viewAddress = '';
  try { localStorage.setItem(VIEW_KEY, currentAddress()); } catch {}
  showBackup(seed);
  prepared = null;
  clearPrepared();
  renderWalletState();
  setNotice('mImportMsg', t('wallet.created'), 'ok');
  refreshBalance();
  refreshHistory();
  toast(t('wallet.createdToast'));
}

async function downloadBackup() {
  if (!wallet || !backupSeed) return;
  const pass = $('mBackupPass').value;
  const pass2 = $('mBackupPass2').value;
  if (pass || pass2) {
    if (pass.length < 8) { setNotice('mBackupMsg', t('err.passShort'), 'error'); return; }
    if (pass !== pass2) { setNotice('mBackupMsg', t('err.passMismatch'), 'error'); return; }
  }
  const btn = $('mDownloadBackupBtn');
  btn.disabled = true;
  try {
    const data = {
      format: 'agentcoin-wallet-seed-v1',
      network: 'AGENTCOIN',
      address: currentAddress(),
      privateKey: backupSeed,
      createdAt: new Date().toISOString(),
      warning: t('backup.warning')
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
    $('mBackupPass').value = '';
    $('mBackupPass2').value = '';
    if (encrypted) {
      setNotice('mBackupMsg', t('backup.encrypted.done'), 'ok');
      toast(t('backup.encrypted.toast'));
    } else {
      setNotice('mBackupMsg', t('backup.plain.done'), 'error');
      toast(t('backup.plain.toast'));
    }
  } catch (e) {
    setNotice('mBackupMsg', t('backup.error', { msg: e && e.message ? e.message : e }), 'error');
  } finally {
    btn.disabled = false;
  }
}

async function importWallet() {
  const text = $('mImportKey').value;
  const pass = $('mImportPass').value;
  if (!text.trim()) { setNotice('mImportMsg', t('err.needImport'), 'error'); return; }
  const btn = $('mImportBtn');
  btn.disabled = true;
  try {
    let importText = text.trim();
    let wasEncrypted = false;
    if (importText.startsWith('{')) {
      let obj = null;
      try { obj = JSON.parse(importText); } catch {}
      if (isEncryptedBackup(obj)) {
        if (!pass) throw new Error(t('err.encryptedNeedPass'));
        importText = await decryptBackup(obj, pass);
        wasEncrypted = true;
      }
    }
    openWalletFromText(importText);
    $('mImportKey').value = '';
    $('mImportPass').value = '';
    $('mImportFile').value = '';
    setNotice('mImportMsg', t(wasEncrypted ? 'import.done.encrypted' : 'import.done.plain', { addr: currentAddress() }), 'ok');
  } catch (e) {
    setNotice('mImportMsg', t('err.import', { msg: e && e.message ? e.message : e }), 'error');
  } finally {
    btn.disabled = false;
  }
}

function watchAddress() {
  if (wallet) {
    setNotice('mWatchMsg', t('err.lockFirst'), 'error');
    return;
  }
  const addr = normAddr($('mWatchAddr').value);
  if (!addr) { setNotice('mWatchMsg', t('err.badAddress'), 'error'); return; }
  viewAddress = addr;
  try { localStorage.setItem(VIEW_KEY, viewAddress); } catch {}
  $('mWatchAddr').value = addr;
  setNotice('mWatchMsg', t('watch.done', { addr }), 'ok');
  clearPrepared();
  renderWalletState();
  refreshBalance();
  refreshHistory();
  toast(t('watch.toast'));
}

function lockWallet() {
  if (!wallet) return;
  viewAddress = currentAddress();
  try { localStorage.setItem(VIEW_KEY, viewAddress); } catch {}
  wallet = null;
  activeManual = false;
  hideBackup();
  clearPrepared();
  renderWalletState();
  refreshBalance();
  refreshHistory();
  toast(t('lock.toast'));
}

function forgetWatch() {
  viewAddress = '';
  try { localStorage.removeItem(VIEW_KEY); } catch {}
  clearPrepared();
  renderWalletState();
  renderRecent();
  renderHistory();
  toast(t('forget.toast'));
}

function openReceive() {
  const addr = currentAddress();
  if (!addr) {
    switchScreen('wallet');
    toast(t('receive.needWallet'));
    return;
  }
  $('receiveAddr').textContent = addr;
  $('receiveSheet').classList.remove('hidden');
}
function closeReceive() { $('receiveSheet').classList.add('hidden'); }

async function preflight() {
  if (!wallet || busy) return;
  const to = normAddr($('mSendTo').value);
  if (!to) { setNotice('mPreflightOut', t('err.recipient'), 'error'); return; }
  const info = activeInfo();
  if (to === info.address || to === wallet.walletAddress || to === wallet.passportAddress) { setNotice('mPreflightOut', t('err.self'), 'error'); return; }
  const rawAmount = $('mSendAmount').value.trim().replace(',', '.');
  if (!/^\d+(?:\.\d{1,9})?$/.test(rawAmount)) { setNotice('mPreflightOut', t('err.amountFormat'), 'error'); return; }
  const amount = Number(rawAmount);
  if (!(amount > 0) || !Number.isFinite(amount)) { setNotice('mPreflightOut', t('err.amountPositive'), 'error'); return; }
  const memo = $('mSendMemo').value.trim();
  if (memo.length > 120) { setNotice('mPreflightOut', t('err.memoLong'), 'error'); return; }

  busy = true;
  prepared = null;
  renderSendButton();
  setNotice('mPreflightOut', t('send.signing'), '');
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
      if (j.nonce && (j.nonce.in_chain || j.nonce.in_queue)) detail.push(t('detail.nonceBusy'));
      if (j.balance && j.balance.ok === false) detail.push(t('detail.balance', { available: j.balance.available, needed: j.balance.needed }));
      prepared = null;
      setNotice('mPreflightOut', t('preflight.failed', { failed: failed.join(', ') }) + (detail.length ? ': ' + detail.join('; ') : ''), 'error');
    } else {
      prepared = tx;
      const avail = j.balance && j.balance.available !== undefined ? fmtAgt(j.balance.available) : '—';
      setNotice('mPreflightOut', t('preflight.ok', { available: avail, txid: tx.txid }), 'ok');
      toast(t('preflight.toast'));
    }
  } catch (e) {
    prepared = null;
    setNotice('mPreflightOut', t('preflight.error', { msg: e && e.message ? e.message : e }), 'error');
  }
  busy = false;
  renderSendButton();
}

async function sendTx() {
  if (!wallet || !prepared || !$('mSendConfirm').checked || busy) return;
  busy = true;
  renderSendButton();
  const tx = prepared;
  setNotice('mSendMsg', t('send.sending'), '');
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
      $('mSendTo').value = '';
      $('mSendAmount').value = '';
      $('mSendMemo').value = '';
      $('mSendConfirm').checked = false;
      setNotice('mSendMsg', t('send.accepted', { txid: tx.txid }), 'ok');
      setNotice('mPreflightOut', '', '');
      toast(t('send.sentToast'));
      setTimeout(() => { refreshBalance(true); refreshHistory(true); refreshNetwork(); }, 4000);
      setTimeout(() => { refreshBalance(true); refreshHistory(true); refreshNetwork(); }, 12000);
    } else {
      const reason = j.error || j.reason || ('HTTP ' + r.status);
      setNotice('mSendMsg', t('send.rejected', { reason }), 'error');
    }
  } catch (e) {
    setNotice('mSendMsg', t('send.error', { msg: e && e.message ? e.message : e }), 'error');
  }
  busy = false;
  renderSendButton();
}

// ===== Установка как приложение =====
function isStandalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
}
function renderInstallMsg() {
  const map = {
    ready: 'install.ready',
    installed: 'install.installed',
    accepted: 'install.accepted',
    dismissed: 'install.dismissed',
    unavailable: 'install.promptUnavailable',
    ios: 'install.iosHint'
  };
  if (installState === 'idle') { setNotice('installMsg', '', ''); return; }
  const ok = installState === 'installed' || installState === 'accepted';
  setNotice('installMsg', t(map[installState] || 'install.ready'), ok ? 'ok' : '');
}
function updateInstallUi() {
  const btn = $('installBtn');
  if (!btn) return;
  if (isStandalone()) {
    btn.classList.add('hidden');
    installState = 'installed';
    renderInstallMsg();
    return;
  }
  btn.classList.remove('hidden');
  if (deferredInstallPrompt && installState === 'idle') installState = 'ready';
  renderInstallMsg();
}
function setupInstall() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    installState = 'ready';
    updateInstallUi();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    installState = 'installed';
    updateInstallUi();
  });
  const btn = $('installBtn');
  if (btn) {
    btn.addEventListener('click', async () => {
      if (isStandalone()) { installState = 'installed'; updateInstallUi(); return; }
      if (!deferredInstallPrompt) {
        installState = /iphone|ipad|ipod/i.test(navigator.userAgent) ? 'ios' : 'unavailable';
        renderInstallMsg();
        return;
      }
      const promptEvent = deferredInstallPrompt;
      deferredInstallPrompt = null;
      try {
        promptEvent.prompt();
        const res = await promptEvent.userChoice;
        installState = res && res.outcome === 'accepted' ? 'accepted' : 'dismissed';
      } catch {
        installState = 'dismissed';
      }
      updateInstallUi();
    });
  }
  updateInstallUi();
}

// ===== События =====
document.querySelectorAll('.nav-btn[data-screen]').forEach((b) => {
  b.addEventListener('click', () => switchScreen(b.getAttribute('data-screen')));
});
document.querySelectorAll('.filter[data-filter]').forEach((b) => {
  b.addEventListener('click', () => {
    historyFilter = b.getAttribute('data-filter');
    document.querySelectorAll('.filter[data-filter]').forEach((x) => x.classList.toggle('active', x === b));
    renderHistory();
  });
});

$('mLangRu').addEventListener('click', () => setLang('ru'));
$('mLangEn').addEventListener('click', () => setLang('en'));
window.addEventListener('storage', (e) => {
  if (e.key !== LANG_KEY) return;
  const next = e.newValue === 'en' ? 'en' : 'ru';
  if (next !== lang) setLang(next, false);
});

$('syncBtn').addEventListener('click', () => syncAll(true));
$('mCopyAddr').addEventListener('click', () => copyText(currentAddress(), t('addr.copied')));
$('goSendBtn').addEventListener('click', () => {
  if (!wallet) { switchScreen('wallet'); toast(t('send.needWallet')); return; }
  switchScreen('send');
});
$('goReceiveBtn').addEventListener('click', openReceive);
$('allHistoryBtn').addEventListener('click', () => switchScreen('history'));
$('sendGoWalletBtn').addEventListener('click', () => switchScreen('wallet'));
$('mOnboardCreateBtn').addEventListener('click', () => { switchScreen('wallet'); createWallet(); });
$('mOnboardImportBtn').addEventListener('click', () => { switchScreen('wallet'); $('mImportKey').focus(); });
$('mOnboardWatchBtn').addEventListener('click', () => { switchScreen('wallet'); $('mWatchAddr').focus(); });
$('mNewWalletBtn').addEventListener('click', createWallet);
$('mLockBtn').addEventListener('click', lockWallet);
$('mForgetBtn').addEventListener('click', forgetWatch);
$('mDownloadBackupBtn').addEventListener('click', downloadBackup);
$('mCopySeedBtn').addEventListener('click', () => copyText(backupSeed, t('seed.copied')));
$('mHideSeedBtn').addEventListener('click', hideBackup);
$('mImportBtn').addEventListener('click', importWallet);
$('mWatchBtn').addEventListener('click', watchAddress);
$('mHistoryRefreshBtn').addEventListener('click', () => refreshHistory());
$('receiveCopyBtn').addEventListener('click', () => copyText(currentAddress(), t('addr.copied')));
$('receiveCloseBtn').addEventListener('click', closeReceive);
$('receiveSheet').addEventListener('click', (e) => { if (e.target === $('receiveSheet')) closeReceive(); });

$('mImportFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (file.size > 100000) { setNotice('mImportMsg', t('err.fileBig'), 'error'); return; }
  try {
    $('mImportKey').value = await file.text();
    setNotice('mImportMsg', t('import.fileLoaded'), '');
  } catch (err) {
    setNotice('mImportMsg', t('err.fileRead', { msg: err && err.message ? err.message : err }), 'error');
  }
});

$('pasteToBtn').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      $('mSendTo').value = text.trim();
      if (prepared) { prepared = null; setNotice('mPreflightOut', t('send.changed'), ''); renderSendButton(); }
    }
  } catch { toast(t('copy.unavailable')); }
});
$('maxAmountBtn').addEventListener('click', () => {
  if (balanceValue === null || !Number.isFinite(balanceValue) || balanceValue <= 0) {
    toast(t('max.refreshFirst'));
    return;
  }
  $('mSendAmount').value = String(balanceValue);
  if (prepared) { prepared = null; setNotice('mPreflightOut', t('send.changed'), ''); renderSendButton(); }
});

['mSendTo', 'mSendAmount', 'mSendMemo'].forEach((id) => {
  $(id).addEventListener('input', () => {
    if (prepared) {
      prepared = null;
      setNotice('mPreflightOut', t('send.changed'), '');
      renderSendButton();
    }
  });
});
$('mSendConfirm').addEventListener('change', renderSendButton);
$('mPreflightBtn').addEventListener('click', preflight);
$('mSendBtn').addEventListener('click', sendTx);

(async function init() {
  try {
    const savedLang = localStorage.getItem(LANG_KEY);
    if (savedLang === 'en' || savedLang === 'ru') lang = savedLang;
  } catch {}
  try {
    const saved = normAddr(localStorage.getItem(VIEW_KEY));
    if (saved) viewAddress = saved;
  } catch {}
  applyStatic();
  setupInstall();
  renderWalletState();
  renderPending();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/mobile-wallet-sw.js', { scope: '/mobile-wallet.html' }).catch(() => {});
  }
  await refreshNetwork();
  if (currentAddress()) {
    await Promise.allSettled([refreshBalance(true), refreshHistory(true)]);
  } else {
    lastSyncAt = new Date();
    updateSyncText();
  }
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    refreshNetwork();
    if (currentAddress()) {
      refreshBalance(true);
      refreshHistory(true);
    }
  }, 25000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncAll(false);
  });
})();
