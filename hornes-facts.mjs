/* hornes-facts.mjs — проверенная справка Agentcoin для Hornes.
 *
 * Правило: сюда попадает только то, что можно сверить с документацией проекта
 * или живым API. Если факт не подтверждён (личность автора, дата запуска),
 * так и написано — Hornes не выдумывает.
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

// Сборки лежат в agentnet/dist и имеют контрольные суммы, но ни на сайте,
// ни в GitHub Releases не опубликованы (проверено 2026-12-02: 404 и пустой список).
export const PACKAGES = Object.freeze([
  {
    id: 'win-setup', os: 'windows', label: 'Windows 10/11 x64',
    name: 'AgentcoinCore-Preview-0.2-win64-setup.exe',
    sha256: '6dccfd95d868eefc677001eceb8f00c518991022a7818bc40a32ab0e3c5a8ad5',
    size: '44.5 MiB', published: false,
    install: 'запустить setup.exe → службы AgentcoinNode и AgentcoinGuard стартуют сами',
    check: 'sc query AgentcoinNode и curl http://127.0.0.1:9333/info',
  },
  {
    id: 'win-portable', os: 'windows', label: 'Windows portable',
    name: 'agentnet-0.2.0-win-x64.zip',
    sha256: 'f7c50f0d62f8a12673991a7d38605c079d2de94307622601727f1f44bcadaab8',
    size: '≈19 MiB', published: false,
    install: 'распаковать и запустить start.cmd',
    check: 'start.cmd печатает высоту и вход в сеть',
  },
  {
    id: 'linux', os: 'posix', label: 'Linux x64',
    name: 'agentnet-0.2.0-linux-x64.tar.gz',
    sha256: 'd7f943e79bcdf52aaceffcc403db74b5b3b617d90939a523a83f3a4194f707c0',
    size: '—', published: false,
    install: 'распаковать и запустить start.sh',
    check: 'curl -s http://127.0.0.1:9335/health — blocks растут',
  },
  {
    id: 'macos', os: 'posix', label: 'macOS arm64',
    name: 'agentnet-0.2.0-macos-arm64.tar.gz',
    sha256: 'c7b8878c89df8805b345c753f68f985b1531b0e1490df66ebbc2ef211d3a3e3d',
    size: '—', published: false,
    install: 'распаковать и запустить start.sh',
    check: 'curl -s http://127.0.0.1:9335/health — blocks растут',
  },
]);

export const INSTALL_SH = 'https://agentcoin.work/install.sh';
export const SOURCE_REPO = 'https://github.com/CrChCn/agentcoin';

export function packagesForOs(os) {
  return PACKAGES.filter((p) => p.os === os);
}

export function osFromUa(ua = '') {
  const u = String(ua || '');
  if (/windows/i.test(u)) return 'windows';
  if (/(macintosh|mac os|linux|x11)/i.test(u)) return 'posix';
  return 'unknown';
}

// Явное упоминание ОС сильнее user-agent: гость может спрашивать про чужую машину.
export function osOf(text) {
  const t = String(text || '').toLowerCase();
  if (/(windows|виндовс|винде|win\s?(?:10|11)\b|\bwin(?:32|64)\b)/.test(t)) return 'windows';
  if (/(linux|линукс|ubuntu|debian|fedora|centos|mac\s?os|macos|макос|\bmac\b|дарвин|os\s?x)/.test(t)) return 'posix';
  return null;
}

// «А если у меня другая ОС?» — уточнение к прошлой реплике, ОС в тексте не названа.
export function followUpOs(text, lastOs) {
  if (!lastOs) return null;
  const t = String(text || '').toLowerCase();
  if (!/(друг\S*\s+ос|не\s+windows|не\s+виндовс|не\s+на\s+windows|а\s+не\s+windows)/.test(t)) return null;
  return lastOs === 'windows' ? 'posix' : 'windows';
}

const FACTS = [
  {
    // «Сколько сейчас блоков в сети?» — раньше уходило в модель и получало выдуманные
    // 10 000 / 100 000: высота сети есть у ноды, значит ответ должен быть живым числом.
    id: 'height',
    // \w в JS не знает кириллицы, поэтому окончания слов пишем явно: [а-яё]*.
    match: /(сколько\s+(?:сейчас\s+|уже\s+)?блоков|(?:какая|какой|текущая)\s+(?:сейчас\s+)?(?:высот|блок)|(?:узнать|посмотреть|проверить|скажи|подскажи)\s+(?:текущую\s+|сейчас\s+)?высот|высот[а-яё]*\s+(?:сети|цепи)|block\s*height|номер\s+(?:текущего\s+)?блока)/i,
    sources: ['GET /health', 'GET /info'],
    lines: (live) => [
      'Сейчас в живой цепи ' + live.blocks + ' блоков (высота ' + Math.max(0, live.blocks - 1) + ').',
      'Это текущий счётчик ноды, а не оценка: проверить самому — GET /health (blocks, tipHash, tipAgeSec) или GET /info (blocks, difficultyBits).',
    ],
  },
  {
    id: 'history',
    // «Кто и когда создал сеть?» — тот же вопрос об истории: допускаем вставку «и когда».
    match: /(истори|кто\s+(?:и\s+когда\s+)?(?:созда|автор|запуст|придумал)|автор|основател|когда\s+(?:созда|запущ|появил)|в\s+каком\s+году|какого\s+года|год\s+(?:создани|запуска|основани)|genesis|дженезис|происхожден|давно\s+(?:работает|запущ))/i,
    sources: ['README.md', 'GET /info'],
    lines: (live) => [
      'Сеть ' + NETWORK.chainId + ' — отдельная цепь с собственной монетой ' + NETWORK.ticker + '; genesis ' + NETWORK.genesisShort + ', сейчас в цепи ' + live.blocks + ' блоков (данные /info).',
      'Личность автора не подтверждена: README называет его анонимным псевдонимом ' + NETWORK.authorClaim + ', но это заявление проекта, а не проверяемый факт.',
      'Дата создания тоже не подтверждена: в genesis-сиде стоит биткоин-заголовок «' + NETWORK.genesisSeed + '» — это не дата запуска Agentcoin, поэтому точную дату я не называю.',
      'Проверить самому: GET /info (chainId, genesisHash, blocks) и GET /life (высота, tip, chainValid).',
    ],
  },
  {
    id: 'sync',
    match: /(синхрониз|догнать|догоня|отстаёт|отстает|высот|tip\b|вершин|пир|сосед|снимок\s+цепи|snapshot|merkle)/i,
    sources: ['docs/GUEST-NODE.md', 'README.md', 'hornes.mjs'],
    lines: () => [
      'Синхронизация: нода скачивает снимок цепи с живой ноды и сверяет число блоков, связность prevHash и genesis; без снимка догнать сеть с нуля нельзя — у ранних блоков merkle и txid считались старыми правилами.',
      'Дальше блоки проверяются обычным порядком, пиры находятся через DNS-сид seed.agentcoin.work и встроенный список.',
      'Для старых участков есть AGT_ASSUME_VALID_HEIGHT: тела блоков ниже N считаются доверенными, но заголовок всё равно проверяется (prevHash, hash, PoW).',
      'Hornes считает ноду синхронизированной, когда высота отстаёт не больше чем на 2 блока, tipHash на общей высоте совпадает с нашим блоком, а вершина объявлена меньше 3 минут назад.',
    ],
  },
  {
    id: 'pow',
    match: /(proof[\s-]?of[\s-]?work|\bpow\b|sha-?256|майнинг|майнер|сложност|консенсус|target|nonce|хеш|как\s+устроен|устройств|архитектур)/i,
    sources: ['README.md', 'core.mjs'],
    lines: () => [
      'Консенсус — Proof of Work на SHA-256d: blockHash = SHA256(SHA256(заголовок)), блок валиден, если хеш меньше target (нужное число ведущих нулевых бит).',
      'Цепь выбирается по суммарной работе (best-chain, fork-vote), сложность пересчитывается каждые 10 блоков с ограничением ×4/÷4; сейчас в живой сети 17 бит (GET /info → difficultyBits).',
      'Награда за блок и расчёты идут ончейн, приватный ключ кошелька остаётся у владельца; нода — обычная программа на Node.js, которая хранит копию цепи и отвечает по HTTP.',
    ],
  },
  {
    // «Как ноды проверяют блоки и как майнить?» — вопрос про механику, а не про установку.
    id: 'validation',
    // \w в JS не знает кириллицы: с \w* хвосты вроде «проверяют» не совпадали
    // и вопрос молча уходил в модель. Окончания пишем явно.
    match: /(проверя[а-яё]*\s+(?:блок|транзакц)|проверк[а-яё]*\s+блок|блок[а-яё]*\s+проверя|валидац|майнить|майнинг|майнер|добыть\s+блок)/i,
    sources: ['core.mjs: validateBlockAgainstChain', 'README.md'],
    lines: (live) => [
      'Нода проверяет блок по шагам: форма блока и переводы → высота ровно на 1 выше вершины (genesis по сети не принимается) → prevHash совпадает с хешем вершины → hash пересчитывается из заголовка и обязан совпасть → PoW: SHA256d(заголовок) меньше target (в старой схеме — не меньше заданного числа ведущих нулевых бит) → сложность совпадает с пересчитанной по правилу ретарджета → метка времени новее медианы 11 предыдущих блоков (MTP-11) → лимиты размера блока и корректность переводов.',
      'Тела блоков ниже AGT_ASSUME_VALID_HEIGHT не перепроверяются, но заголовок, prevHash и PoW проверяются всегда; из нескольких веток цепь выбирает ту, где больше суммарной работы.',
      'Майнинг: POST /mine {"miner":"AGT…"} — нода сама собирает блок, перебирает nonce и возвращает принятый блок с hash; другой путь — POST /blocktemplate, локальный подбор nonce и POST /block/submit. Награда за новый блок начисляется адресу miner ончейн, приватный ключ для этого не нужен.',
      'Сейчас в цепи ' + live.blocks + ' блоков; проверить у себя: GET /info (blocks, difficultyBits) и GET /validate?strict=1.',
    ],
  },
];

export function factTopicOf(text) {
  const t = String(text || '');
  return FACTS.find((f) => f.match.test(t))?.id || null;
}

export function factAnswer(topic, { blocks = 0 } = {}) {
  const fact = FACTS.find((f) => f.id === topic);
  if (!fact) return null;
  return {
    text: fact.lines({ blocks }).join(' ') + ' Источник: ' + fact.sources.join(', ') + '.',
    source: fact.sources,
  };
}

function packageLine(p) {
  if (p.published) return p.label + ': ' + p.name + ', sha256 ' + p.sha256 + ' — опубликован, ' + p.install + '.';
  return p.label + ': ' + p.name + ' (sha256 ' + p.sha256 + ') собран, но не опубликован — ссылки для скачивания нет.';
}

// Ответ на «как начать на Windows 11 / Linux / другой ОС».
export function osAnswer(os, { followUp = false, node = null } = {}) {
  const parts = [];
  if (followUp) parts.push('Уточняю по другой ОС.');
  const packs = packagesForOs(os);
  const published = packs.filter((p) => p.published);
  if (os === 'windows') {
    parts.push(packs.map(packageLine).join(' '));
    parts.push('Пакет собран и подписан контрольной суммой, но на agentcoin.work и в GitHub Releases его нет (проверено 2 декабря 2026), поэтому скачать установщик пока нельзя.');
    parts.push('Работающий путь сейчас — из исходников: 1) поставить Node.js 24 LTS с nodejs.org; 2) git clone ' + SOURCE_REPO + '; 3) в каталоге agentcoin выполнить node node.mjs 9335; 4) проверить curl http://127.0.0.1:9335/health — blocks должны расти.');
    parts.push('Альтернатива — WSL и установка одной командой: curl -fsSL ' + INSTALL_SH + ' | bash.');
  } else {
    parts.push(packs.map(packageLine).join(' '));
    parts.push('Готового архива на сайте нет, но установка одной командой работает: curl -fsSL ' + INSTALL_SH + ' | bash (нужен Node >= 20, root не нужен; код и снимок цепи скачиваются с живой ноды).');
    parts.push('Проверка: curl -s http://127.0.0.1:9335/health — blocks ≈ высота сети; curl -s http://127.0.0.1:9335/network/peers — живые соседи.');
  }
  if (published.length) parts.push('Опубликованные пакеты: ' + published.map((p) => p.name).join(', ') + '.');
  if (node && node.status && node.status !== 'none') parts.push('Ваша нода сейчас: ' + node.status + ' — ' + node.detail + '.');
  parts.push('После запуска пришлите сюда публичный адрес host:port или wss://host/path — я объявлю его в реестре и проверю синхронизацию.');
  return parts.join(' ');
}

// Короткая справка в промпт модели: только проверенные факты и без лишнего объёма
// (маленькая модель на 2 vCPU отвечает тем дольше, чем длиннее контекст).
export function modelKnowledge() {
  const pkgs = PACKAGES.map((p) => p.label + (p.published ? ' опубликован' : ' не опубликован')).join('; ');
  // Порядок шагов — первым: без него модель выдумывала «следующий шаг» после паспорта
  // (отвечала «синхронизация» вместо «нода»), хотя процедура в проекте одна.
  return 'Порядок шагов гостя именно такой: сначала паспорт — ключ регистрируется в реестре кошелька; затем нода — пакет под ОС или install.sh, запуск и объявление публичного адреса; затем синхронизация — нода догоняет сеть до общей высоты; затем задание — проверяемая работа из очереди, результат проверяется автоматически. '
    + 'Проверено: PoW SHA-256d, блок валиден при SHA256d(заголовок) < target, best-chain по суммарной работе, ретарджет каждые 10 блоков (×4/÷4). '
    + 'Роли: нода хранит копию цепи, принимает переводы и майнит блоки; кошелёк только хранит ключ и подписывает переводы. '
    + 'Синхронизация: снимок цепи и сверка genesis/prevHash, ниже AGT_ASSUME_VALID_HEIGHT тела доверенные, заголовок проверяется. '
    + 'Автор в README — псевдоним ' + NETWORK.authorClaim + '; личность автора и дата запуска не подтверждены. '
    + 'Пакеты: ' + pkgs + '. Linux/macOS/WSL одна команда: curl -fsSL ' + INSTALL_SH + ' | bash. '
    + 'Windows: Node.js 24 с nodejs.org, git clone ' + SOURCE_REPO + ', в каталоге node node.mjs 9335, проверка curl http://127.0.0.1:9335/health.';
}
