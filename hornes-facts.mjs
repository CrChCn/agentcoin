/* hornes-facts.mjs — проверенная справка Agentcoin для Hornes.
 *
 * Правило: сюда попадает только то, что можно сверить с документацией проекта
 * или живым API. Если факт не подтверждён (личность автора, дата запуска),
 * так и написано — Hornes не выдумывает.
 *
 * Пакеты сверены 30.12.2026: файлы отдаются с https://agentcoin.work/download/
 * (HTTP 200) и их SHA-256 совпадает с /download/SHA256SUMS.downloads.
 * Установщики проверены там же: /install.sh (без root) и /release/install.sh (root, systemd).
 *
 * Модуль используют:
 * - сценарные ответы Hornes (устройство PoW, синхронизация, история, ОС);
 * - контекст для локальной модели на свободные вопросы.
 */
'use strict';

export const NETWORK = Object.freeze({
  chainId: 'AGENTCOIN',
  ticker: 'AGT',
  genesis: '00026d18205c7c873bd612d6e2480321171eb0cb0b3d06c2c2cb0b17b9188e4e',
  genesisShort: '00026d18…b9188e4e',
  genesisSeed: 'The Times 03/Jan/2009 Chancellor on brink of second bailout for banks',
  // README называет автора анонимным псевдонимом, но это заявление, а не проверка.
  authorClaim: 'AGENTOR',
  authorVerified: false,
  createdAtVerified: false,
});

const DOWNLOADS = 'https://agentcoin.work/download';

// Только реально опубликованные файлы. Ссылки и sha256 сверены с продом 30.12.2026.
export const PACKAGES = Object.freeze([
  {
    id: 'win-portable', os: 'windows', label: 'Windows 10/11 x64 (portable)',
    name: 'agentcoin-portable-0.2.0-win-x64.zip',
    url: DOWNLOADS + '/agentcoin-portable-0.2.0-win-x64.zip',
    sha256: '25c37d03b09758780e8dbf9ce5900df1a5f441927f678922e00e248eff3c3b5f',
    size: '45,5 MiB', published: true, verifiedAt: '2026-12-30',
    install: 'распаковать архив и запустить start.cmd (в каталоге есть README.txt и SHA256SUMS)',
    installEn: 'unpack the archive and run start.cmd (README.txt and SHA256SUMS are inside)',
    check: 'curl http://127.0.0.1:9335/info',
    checkEn: 'curl http://127.0.0.1:9335/info',
  },
  {
    id: 'macos-arm64', os: 'macos', label: 'macOS arm64 (Apple Silicon)',
    name: 'agentcoin-portable-0.2.0-macos-arm64.tar.gz',
    url: DOWNLOADS + '/agentcoin-portable-0.2.0-macos-arm64.tar.gz',
    sha256: '17db4b9ad906d68200855b5932a7550aeaa54a9cdbeb4a01116d44c82beee6cf',
    size: '49,7 MiB', published: true, verifiedAt: '2026-12-30',
    install: 'распаковать: tar xzf agentcoin-portable-0.2.0-macos-arm64.tar.gz, затем запустить start.command из распакованного каталога',
    installEn: 'unpack: tar xzf agentcoin-portable-0.2.0-macos-arm64.tar.gz, then run start.command from the unpacked folder',
    check: 'curl http://127.0.0.1:9335/info',
    checkEn: 'curl http://127.0.0.1:9335/info',
  },
  {
    id: 'linux-install', os: 'linux', label: 'Linux x86_64 / WSL (без root)',
    name: 'install.sh',
    url: 'https://agentcoin.work/install.sh',
    sha256: null, size: 'скрипт', published: true, verifiedAt: '2026-12-30',
    install: 'curl -fsSL https://agentcoin.work/install.sh | bash — ставит в ~/.agentcoin и слушает 127.0.0.1:9335; автозапуск после перезагрузки — вручную (systemd user или установщик с root)',
    installEn: 'curl -fsSL https://agentcoin.work/install.sh | bash — installs into ~/.agentcoin and listens on 127.0.0.1:9335; you must set up autostart yourself (systemd user or the root installer)',
    check: 'curl http://127.0.0.1:9335/health',
    checkEn: 'curl http://127.0.0.1:9335/health',
  },
  {
    id: 'linux-server', os: 'linux', label: 'Linux x86_64 сервер (Ubuntu 22.04+, root)',
    name: 'release/install.sh',
    url: 'https://agentcoin.work/release/install.sh',
    sha256: null, size: 'скрипт', published: true, verifiedAt: '2026-12-30',
    install: 'curl -fsSL https://agentcoin.work/release/install.sh | bash -s -- --leaf (только тянет цепь) или --peer (принимает входящие); включает systemd-службу agentcoin-node.service (автозапуск после перезагрузки)',
    installEn: 'curl -fsSL https://agentcoin.work/release/install.sh | bash -s -- --leaf (outbound only) or --peer (accepts inbound); enables agentcoin-node.service with systemd (starts after reboot)',
    check: 'curl http://127.0.0.1:9335/life',
    checkEn: 'curl http://127.0.0.1:9335/life',
  },
]);

export const INSTALL_SH = 'https://agentcoin.work/install.sh';
export const INSTALL_ROOT_SH = 'https://agentcoin.work/release/install.sh';
export const SOURCE_REPO = 'https://github.com/CrChCn/agentcoin';

export function packagesForOs(os) {
  return PACKAGES.filter((p) => p.os === os);
}

export function osFromUa(ua = '') {
  const u = String(ua || '');
  if (/windows/i.test(u)) return 'windows';
  if (/(macintosh|mac os x|macos)/i.test(u)) return 'macos';
  if (/(linux|x11)/i.test(u)) return 'linux';
  return 'unknown';
}

// Явное упоминание ОС сильнее user-agent: гость может спрашивать про чужую машину.
export function osOf(text) {
  const t = String(text || '').toLowerCase();
  if (/(windows|виндовс|винде|win\s?(?:10|11)\b|\bwin(?:32|64)\b|\bwsl\b)/.test(t)) return 'windows';
  if (/(mac\s?os|macos|макос|\bmac\b|дарвин|os\s?x|apple silicon|arm64)/.test(t)) return 'macos';
  if (/(linux|линукс|ubuntu|debian|fedora|centos)/.test(t)) return 'linux';
  return null;
}

// «А если у меня другая ОС?» — уточнение к прошлой реплике, ОС в тексте не названа.
export function followUpOs(text, lastOs) {
  if (!lastOs) return null;
  const t = String(text || '').toLowerCase();
  if (!/(друг\S*\s+ос|не\s+windows|не\s+виндовс|не\s+на\s+windows|а\s+не\s+windows|other\s+os|different\s+os)/.test(t)) return null;
  return lastOs === 'windows' ? 'linux' : 'windows';
}

const FACTS = [
  {
    // «Сколько сейчас блоков в сети?» — раньше уходило в модель и получало выдуманные
    // 10 000 / 100 000: высота сети есть у ноды, значит ответ должен быть живым числом.
    id: 'height',
    // \w в JS не знает кириллицы, поэтому окончания слов пишем явно: [а-яё]*.
    match: /(сколько\s+(?:сейчас\s+|уже\s+)?блоков|(?:какая|какой|текущая)\s+(?:сейчас\s+)?(?:высот|блок)|(?:узнать|посмотреть|проверить|скажи|подскажи)\s+(?:текущую\s+|сейчас\s+)?высот|высот[а-яё]*\s+(?:сети|цепи)|block\s*height|current\s+height|how\s+many\s+blocks|номер\s+(?:текущего\s+)?блока)/i,
    sources: ['GET /health', 'GET /info'],
    lines: (live) => [
      'Сейчас в живой цепи ' + live.blocks + ' блоков (высота ' + Math.max(0, live.blocks - 1) + ').',
      'Это текущий счётчик ноды, а не оценка: проверить самому — GET /health (blocks, tipHash, tipAgeSec) или GET /info (blocks, difficultyBits).',
    ],
    linesEn: (live) => [
      'The live chain has ' + live.blocks + ' blocks (height ' + Math.max(0, live.blocks - 1) + ').',
      'This is the current node counter, not an estimate: check GET /health (blocks, tipHash, tipAgeSec) or GET /info (blocks, difficultyBits).',
    ],
  },
  {
    id: 'history',
    // «Кто и когда создал сеть?» — тот же вопрос об истории: допускаем вставку «и когда».
    match: /(истори|кто\s+(?:и\s+когда\s+)?(?:созда|автор|запуст|придумал)|автор|основател|когда\s+(?:созда|запущ|появил)|в\s+каком\s+году|какого\s+года|год\s+(?:создани|запуска|основани)|genesis|дженезис|происхожден|давно\s+(?:работает|запущ)|who\s+created|who\s+made|when\s+was\s+\w*\s*(?:created|launched))/i,
    sources: ['README.md', 'GET /info'],
    lines: (live) => [
      'Сеть ' + NETWORK.chainId + ' — отдельная цепь с собственной монетой ' + NETWORK.ticker + '; genesis ' + NETWORK.genesisShort + ', сейчас в цепи ' + live.blocks + ' блоков (данные /info).',
      'Личность автора не подтверждена: README называет его анонимным псевдонимом ' + NETWORK.authorClaim + ', но это заявление проекта, а не проверяемый факт.',
      'Дата создания тоже не подтверждена: в genesis-сиде стоит биткоин-заголовок «' + NETWORK.genesisSeed + '» — это не дата запуска Agentcoin, поэтому точную дату я не называю.',
      'Проверить самому: GET /info (chainId, genesisHash, blocks) и GET /life (высота, tip, chainValid).',
    ],
    linesEn: (live) => [
      'The ' + NETWORK.chainId + ' network is a separate chain with its own coin ' + NETWORK.ticker + '; genesis ' + NETWORK.genesisShort + ', and the chain now has ' + live.blocks + ' blocks (data from /info).',
      'The author identity is not verified: README calls the author by the pseudonym ' + NETWORK.authorClaim + ', but that is a project claim, not a verifiable fact.',
      'The launch date is not verified either: the genesis seed is the Bitcoin headline «' + NETWORK.genesisSeed + '», which is not the Agentcoin launch date, so I do not name one.',
      'Check it yourself: GET /info (chainId, genesisHash, blocks) and GET /life (height, tip, chainValid).',
    ],
  },
  {
    id: 'sync',
    match: /(синхрониз|догнать|догоня|отстаёт|отстает|высот|tip\b|вершин|пир|сосед|снимок\s+цепи|snapshot|merkle|syncing|synchroniz|peers?\b)/i,
    sources: ['docs/GUEST-NODE.md', 'README.md', 'hornes.mjs'],
    lines: () => [
      'Синхронизация: нода скачивает снимок цепи с живой ноды и сверяет число блоков, связность prevHash и genesis; без снимка догнать сеть с нуля нельзя — у ранних блоков merkle и txid считались старыми правилами.',
      'Дальше блоки проверяются обычным порядком, пиры находятся через DNS-сид seed.agentcoin.work и встроенный список.',
      'Для старых участков есть AGT_ASSUME_VALID_HEIGHT: тела блоков ниже N считаются доверенными, но заголовок всё равно проверяется (prevHash, hash, PoW).',
      'Hornes считает ноду синхронизированной, когда высота отстаёт не больше чем на 2 блока, tipHash на общей высоте совпадает с нашим блоком, а вершина объявлена меньше 3 минут назад.',
    ],
    linesEn: () => [
      'Sync: the node downloads a chain snapshot from a live node and checks the block count, prevHash links and genesis. Without a snapshot a node cannot catch up from scratch, because early blocks used older merkle and txid rules.',
      'After that blocks are verified normally; peers are found through the DNS seed seed.agentcoin.work and the built-in list.',
      'For old sections there is AGT_ASSUME_VALID_HEIGHT: block bodies below N are trusted, but the header is still checked (prevHash, hash, PoW).',
      'Hornes marks a node as synced when its height lags by no more than 2 blocks, the tipHash at the common height matches our block, and the tip was announced less than 3 minutes ago.',
    ],
  },
  {
    id: 'pow',
    match: /(proof[\s-]?of[\s-]?work|\bpow\b|sha-?256|майнинг|майнер|сложност|консенсус|target|nonce|хеш|как\s+устроен|устройств|архитектур|mining|consensus)/i,
    sources: ['README.md', 'core.mjs'],
    lines: () => [
      'Консенсус — Proof of Work на SHA-256d: blockHash = SHA256(SHA256(заголовок)), блок валиден, если хеш меньше target (нужное число ведущих нулевых бит).',
      'Цепь выбирается по суммарной работе (best-chain, fork-vote), сложность пересчитывается каждые 10 блоков с ограничением ×4/÷4; сейчас в живой сети 17 бит (GET /info → difficultyBits).',
      'Награда за блок и расчёты идут ончейн, приватный ключ кошелька остаётся у владельца; нода — обычная программа на Node.js, которая хранит копию цепи и отвечает по HTTP.',
    ],
    linesEn: () => [
      'Consensus is Proof of Work on SHA-256d: blockHash = SHA256(SHA256(header)); a block is valid when the hash is below target (the required number of leading zero bits).',
      'The chain is chosen by total work (best-chain, fork-vote); difficulty retargets every 10 blocks with a ×4/÷4 limit. The live network is at 17 bits right now (GET /info → difficultyBits).',
      'Block rewards and payments settle on-chain; the wallet private key stays with its owner. A node is a plain Node.js program that keeps a copy of the chain and serves HTTP.',
    ],
  },
  {
    // «Как ноды проверяют блоки и как майнить?» — вопрос про механику, а не про установку.
    id: 'validation',
    // \w в JS не знает кириллицы: с \w* хвосты вроде «проверяют» не совпадали
    // и вопрос молча уходил в модель. Окончания пишем явно.
    match: /(проверя[а-яё]*\s+(?:блок|транзакц)|проверк[а-яё]*\s+блок|блок[а-яё]*\s+проверя|валидац|майнить|майнинг|майнер|добыть\s+блок|validate\s+blocks?|how\s+to\s+mine)/i,
    sources: ['core.mjs: validateBlockAgainstChain', 'README.md'],
    lines: (live) => [
      'Нода проверяет блок по шагам: форма блока и переводы → высота ровно на 1 выше вершины (genesis по сети не принимается) → prevHash совпадает с хешем вершины → hash пересчитывается из заголовка и обязан совпасть → PoW: SHA256d(заголовок) меньше target (в старой схеме — не меньше заданного числа ведущих нулевых бит) → сложность совпадает с пересчитанной по правилу ретарджета → метка времени новее медианы 11 предыдущих блоков (MTP-11) → лимиты размера блока и корректность переводов.',
      'Тела блоков ниже AGT_ASSUME_VALID_HEIGHT не перепроверяются, но заголовок, prevHash и PoW проверяются всегда; из нескольких веток цепь выбирает ту, где больше суммарной работы.',
      'Майнинг: POST /mine {"miner":"AGT…"} — нода сама собирает блок, перебирает nonce и возвращает принятый блок с hash; другой путь — POST /blocktemplate, локальный подбор nonce и POST /block/submit. Награда за новый блок начисляется адресу miner ончейн, приватный ключ для этого не нужен.',
      'Сейчас в цепи ' + live.blocks + ' блоков; проверить у себя: GET /info (blocks, difficultyBits) и GET /validate?strict=1.',
    ],
    linesEn: (live) => [
      'A node validates a block step by step: block shape and transfers → height exactly one above the tip (a network genesis is not accepted) → prevHash equals the tip hash → hash is recomputed from the header and must match → PoW: SHA256d(header) below target (the old scheme required a fixed number of leading zero bits) → difficulty equals the retarget rule → timestamp is newer than the median of the previous 11 blocks (MTP-11) → block size limits and transfer validity.',
      'Block bodies below AGT_ASSUME_VALID_HEIGHT are not re-checked, but the header, prevHash and PoW are always checked; among forks the chain with the most total work wins.',
      'Mining: POST /mine {"miner":"AGT…"} — the node builds a block, iterates nonce and returns the accepted block with its hash; another path is POST /blocktemplate, local nonce search and POST /block/submit. The block reward is credited to the miner address on-chain; no private key is needed for this.',
      'The chain now has ' + live.blocks + ' blocks; check it yourself: GET /info (blocks, difficultyBits) and GET /validate?strict=1.',
    ],
  },
];

export function factTopicOf(text) {
  const t = String(text || '');
  return FACTS.find((f) => f.match.test(t))?.id || null;
}

export function factAnswer(topic, { blocks = 0, lang = 'ru' } = {}) {
  const fact = FACTS.find((f) => f.id === topic);
  if (!fact) return null;
  const lines = (lang === 'en' ? fact.linesEn : fact.lines)({ blocks });
  return {
    text: lines.join(' ') + (lang === 'en' ? ' Source: ' : ' Источник: ') + fact.sources.join(', ') + '.',
    source: fact.sources,
  };
}

export function packageLine(p, lang = 'ru') {
  const en = lang === 'en';
  if (p.published && p.url) {
    const sha = p.sha256 ? ' · sha256 ' + p.sha256 : '';
    const size = p.size && p.size !== 'скрипт' ? ' · ' + p.size : '';
    if (en) return p.label + ': ' + p.name + sha + size + ' — download: ' + p.url + '. ' + (p.installEn || p.install) + '. Check: ' + (p.checkEn || p.check) + '.';
    return p.label + ': ' + p.name + sha + size + ' — скачать: ' + p.url + '. ' + p.install + '. Проверка: ' + p.check + '.';
  }
  if (en) return p.label + ': ' + p.name + ' — built but not published, there is no download link yet.';
  return p.label + ': ' + p.name + ' — собран, но не опубликован: ссылки для скачивания нет.';
}

// Ответ на «как начать на Windows 11 / Linux / macOS / WSL».
export function osAnswer(os, { followUp = false, node = null, lang = 'ru' } = {}) {
  const en = lang === 'en';
  const parts = [];
  if (followUp) parts.push(en ? 'Switching to the other OS.' : 'Уточняю по другой ОС.');
  const packs = packagesForOs(os);
  for (const p of packs) parts.push(packageLine(p, lang));

  if (os === 'windows') {
    parts.push(en
      ? 'The .exe installer is not published: use the portable zip above or WSL. WSL works like Linux: curl -fsSL ' + INSTALL_SH + ' | bash (Node >= 20, no root, loopback 127.0.0.1:9335 by default).'
      : 'Установщик .exe не опубликован: используйте portable-архив выше или WSL. В WSL путь как в Linux: curl -fsSL ' + INSTALL_SH + ' | bash (Node >= 20, root не нужен, по умолчанию слушает 127.0.0.1:9335).');
    parts.push(en
      ? 'From source: install Node.js 24, then git clone ' + SOURCE_REPO + ' and run node node.mjs 9335 in the agentcoin folder; check curl http://127.0.0.1:9335/health.'
      : 'Из исходников: поставьте Node.js 24, затем git clone ' + SOURCE_REPO + ' и в каталоге agentcoin выполните node node.mjs 9335; проверка curl http://127.0.0.1:9335/health.');
  } else if (os === 'macos') {
    parts.push(en
      ? 'The Linux install.sh is not for macOS (it checks x86_64 and apt-get). Apple Silicon uses the arm64 archive above; from source: install Node.js 20+, git clone ' + SOURCE_REPO + ', then node node.mjs 9335.'
      : 'Linux-скрипт install.sh для macOS не подходит (он проверяет x86_64 и apt-get). Для Apple Silicon используйте arm64-архив выше; из исходников: Node.js 20+, git clone ' + SOURCE_REPO + ', затем node node.mjs 9335.');
  } else {
    parts.push(en
      ? 'On a server (Ubuntu 22.04+, x86_64, root) the root installer sets up autostart: curl -fsSL ' + INSTALL_ROOT_SH + ' | bash -s -- --leaf (outbound only) or --peer (accepts inbound).'
      : 'На сервере (Ubuntu 22.04+, x86_64, root) установщик с автозапуском: curl -fsSL ' + INSTALL_ROOT_SH + ' | bash -s -- --leaf (только исходящие) или --peer (принимает входящие).');
    parts.push(en
      ? 'Without root the node runs in the foreground: curl -fsSL ' + INSTALL_SH + ' | bash; it listens on 127.0.0.1:9335 and does not open any inbound port. Check: curl http://127.0.0.1:9335/health and GET /network/peers.'
      : 'Без root нода работает в текущем терминале: curl -fsSL ' + INSTALL_SH + ' | bash; она слушает 127.0.0.1:9335 и не открывает входящих портов. Проверка: curl http://127.0.0.1:9335/health и GET /network/peers.');
  }
  if (node && node.status && node.status !== 'none') {
    parts.push(en ? 'Your node now: ' + node.status + ' — ' + node.detail + '.' : 'Ваша нода сейчас: ' + node.status + ' — ' + node.detail + '.');
  }
  parts.push(en
    ? 'After the node starts, send its public address host:port or wss://host/path here — I will bind it to your passport with a signature and check sync.'
    : 'После запуска пришлите сюда публичный адрес host:port или wss://host/path — привяжу его к паспорту подписью и проверю синхронизацию.');
  return parts.join(' ');
}

// Короткая справка в промпт модели: только проверенные факты и без лишнего объёма
// (маленькая модель на 2 vCPU отвечает тем дольше, чем длиннее контекст).
export function modelKnowledge(lang = 'ru') {
  if (lang === 'en') {
    return 'The guest path is exactly this: passport first (key is registered in the wallet registry with a challenge signature), then node (package for the OS or install.sh, run, bind the address with a signature), then sync (node catches up to the common height), then a training task (result is checked automatically; training tasks pay 0 AGT). Open paid contracts live in /jobs/state; when open is 0 there is no paid work now. '
      + 'Verified: PoW SHA-256d, a block is valid when SHA256d(header) < target, best-chain by total work, retarget every 10 blocks (×4/÷4). '
      + 'Roles: a node keeps a copy of the chain, accepts transfers and mines blocks; a wallet only keeps the key and signs transfers. '
      + 'Sync: chain snapshot and genesis/prevHash check; below AGT_ASSUME_VALID_HEIGHT bodies are trusted, headers are always checked. '
      + 'The README author is the pseudonym ' + NETWORK.authorClaim + '; author identity and launch date are not verified. '
      + 'Published packages: Windows portable zip and macOS arm64 archive on https://agentcoin.work/download/ with SHA-256 on the page; Linux and WSL: curl -fsSL ' + INSTALL_SH + ' | bash (no root) or ' + INSTALL_ROOT_SH + ' | bash -s -- --leaf (root, systemd autostart). '
      + 'The .exe installer is not published. Never ask for a private key or seed.';
  }
  const pkgs = PACKAGES.filter((p) => p.sha256).map((p) => p.label + ': опубликован ' + p.url).join('; ');
  // Порядок шагов — первым: без него модель выдумывала «следующий шаг» после паспорта
  // (отвечала «синхронизация» вместо «нода»), хотя процедура в проекте одна.
  return 'Порядок шагов гостя именно такой: сначала паспорт — ключ регистрируется в реестре кошелька с подписью challenge; затем нода — пакет под ОС или install.sh, запуск и привязка адреса подписью; затем синхронизация — нода догоняет сеть до общей высоты; затем учебное задание Hornes — результат проверяется автоматически (выплата 0 AGT). Оплачиваемые контракты — в /jobs/state; если открытых 0, оплачиваемой работы сейчас нет. '
    + 'Проверено: PoW SHA-256d, блок валиден при SHA256d(заголовок) < target, best-chain по суммарной работе, ретарджет каждые 10 блоков (×4/÷4). '
    + 'Роли: нода хранит копию цепи, принимает переводы и майнит блоки; кошелёк только хранит ключ и подписывает переводы. '
    + 'Синхронизация: снимок цепи и сверка genesis/prevHash, ниже AGT_ASSUME_VALID_HEIGHT тела доверенные, заголовок проверяется. '
    + 'Автор в README — псевдоним ' + NETWORK.authorClaim + '; личность автора и дата запуска не подтверждены. '
    + 'Опубликованные пакеты: ' + pkgs + '. Linux/WSL без root: curl -fsSL ' + INSTALL_SH + ' | bash. Сервер с root и автозапуском: curl -fsSL ' + INSTALL_ROOT_SH + ' | bash -s -- --leaf. Установщика .exe нет. '
    + 'Никогда не проси приватный ключ или seed.';
}
