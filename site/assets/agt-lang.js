// Единый язык сайта: одна настройка (localStorage 'agt:lang') на все страницы.
// v7: перевод не только по точному совпадению, но и по сегментам («·», «⟡»),
// правилам для чисел/снимков и инкрементальному наблюдению за DOM — страница
// постоянно перерисовывает данные, и статические проходы их не догоняют.
(function () {
  var LS = 'agt:lang';
  var MIRROR = 'agt-lang';
  var V = '29'; // версия словаря: без неё браузер держит старый JSON из force-cache // ключ Next-приложения: язык должен совпадать на всех страницах
  var SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|CODE|PRE|SVG|PATH|CANVAS)$/;
  var ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
  var CYR = /[\u0400-\u04FF]/;
  var SEP = /(\s*[·⟡]\s*)/;
  // Язык можно задать адресом: /en — английский, /ru — русский (корень сайта).
  function pathLang() {
    try {
      var p = location.pathname.replace(/\/+$/, '');
      if (p === '/en') return 'en';
      if (p === '/ru') return 'ru';
    } catch (e) {}
    return null;
  }
  var state = { lang: normalize(pathLang() || localStorage.getItem(MIRROR) || localStorage.getItem(LS)), dict: null, page: null, delegated: false };
  var DICT = {};
  var orig = new Map();        // текстовый узел -> исходная строка
  var attrOrig = new WeakMap();
  var written = new Map();     // текстовый узел -> строка, которую записали мы сами
  var queue = [];
  var timer = null, writing = false, observer = null;

  // Правила для динамических строк: числа, блоки, снимки, счётчики.
  var RULES = [
    [/^Блок #(\S+)$/, 'Block #$1'],
    [/^Формы разблокируются только после успешной сверки\. Авто-перепроверка каждые 30\s*с\.$/, 'Forms unlock only after a successful verification. Automatic re-check every 30 s.'],
    [/^Потеря ответа — сверка, не повтор вслепую\. Авто-обновление каждые 15\s*с до глубины 6\.$/, 'A lost response means re-check, not a blind retry. Auto-refresh every 15 s up to depth 6.'],
    [/^наблюдаемых: (\d+)$/, 'watched: $1'],
    [/^высота info\/life$/, 'height info/life'],
    [/^вершина life\/блок$/, 'tip life/block'],
    [/^age вершины$/, 'tip age'],
    [/^требуется подписей: (\d+)$/, 'signatures required: $1'],
    [/^подписанты: (\d+)$/, 'signers: $1'],
    [/^блок ([\d\s.,]+)$/i, 'block $1'],
    [/^высота ([\d\s.,]+)$/i, 'height $1'],
    [/^(\d[\d\s.,]*)\s*блоков$/i, '$1 blocks'],
    [/^(\d[\d\s.,]*)\s*бл\.$/i, '$1 blocks'],
    [/^(\d[\d\s.,]*)\s*с$/i, '$1 s'],
    [/^(\d[\d\s.,]*)\s*(?:запись|записи|записей)$/i, '$1 records'],
    [/^казна (.+)$/i, 'treasury $1'],
    [/^халвинг через (.+) блоков$/i, 'halving in $1 blocks'],
    [/^награда (\S+) AGT\/блок$/i, 'reward $1 AGT/block'],
    [/^рабочая сеть$/i, 'working chain'],
    [/^до халвинга: (.+?) бл\.$/i, 'until halving: $1 blocks'],
    [/^ретаргет: (.+?) бл\.$/i, 'retarget: $1 blocks'],
    [/^(\d+) из (\d+)$/, '$1 of $2'],
    [/^(\d+) открыты$/, '$1 open'],
    [/^(\d+) открыто$/, '$1 open'],
    [/^(\d+) закрыто$/, '$1 closed'],
    [/^(\d+) возвращено$/, '$1 refunded'],
    [/^(\d+) паспортов$/, '$1 passports'],
    [/^(\d+) блобов$/, '$1 blobs'],
    [/^Адресов: (\S+)$/, 'Addresses: $1'],
    [/^блоков: (\S+)$/, 'blocks: $1'],
    [/^показано (\S+)$/, 'showing $1'],
    [/^переводов: (\S+) \(награда: (\S+)\)$/, 'transfers: $1 (reward: $2)'],
    [/^сумма переводов (\S+) AGT \(без награды и служебных\)$/, 'transfers total $1 AGT (excluding reward and service txs)'],
    [/^открыто escrow \(jobs\/state\): (\S+) из (\S+)$/, 'open escrow (jobs/state): $1 of $2'],
    [/^Снимок от (.+)$/, 'Snapshot at $1'],
    [/^снимок (.+)$/, 'snapshot $1'],
    [/^ответ API: (.+)$/, 'API response: $1'],
    [/^проверка цепи: (.+)$/, 'chain check: $1'],
    [/^возраст блока: (\S+) с \(по времени блока, не ответа\)$/, 'block age: $1 s (block time, not response time)'],
    [/^последняя успешная проверка API (.+)$/, 'last successful API check $1'],
    [/^обновлено (.+)$/, 'updated $1'],
    [/^последнее успешное: (.+)$/, 'last success: $1'],
    [/^последняя выплата: (\S+) AGT$/, 'last payout: $1 AGT'],
    [/^назначены по снимку: (\S+) \/ (\S+)$/, 'assigned by snapshot: $1 / $2'],
    [/^(\d+) эпох закрыто$/, '$1 epochs closed'],
    [/^(\d+) строк в реестре$/, '$1 registry rows'],
    [/^(\d+) записей событий безопасности$/, '$1 security event records'],
    [/^(\d+) локальных ограничений адресов$/, '$1 local address restrictions'],
    [/^(\d+) учётных AGT$/, '$1 accounting AGT'],

    [/^([\d\s.,]+) учётных AGT$/, '$1 accounting AGT'],
    [/^([\d\s.,]+) учётных AGT · не балансовый адрес$/, '$1 accounting AGT · not a balance address'],
    [/^([\d\s.,]+) AGT · блок ([\d\s.,]+)$/, '$1 AGT · block $2'],
    [/^баланс на блоке ([\d\s.,]+)$/, 'balance at block $1'],
    [/^цепь: блок ([\d\s.,]+)$/, 'chain: block $1'],
    [/^внешние записи: (\d+) \(ключ подтвердили: (\d+) — при регистрации (\d+), повторным вызовом (\d+)\)$/, 'external records: $1 (keys confirmed: $2 — $3 at registration, $4 by re-request)'],
    [/^HTTP-доступность >= (\d+) \(доступность, не операторы\)$/, 'HTTP availability >= $1 (availability, not operators)'],
    [/^модельный compressionRatio ноды: ×(\S+) \(рассчитан по данным CloudLedger; фактический размер архива не измерен\)$/, 'node modelled compressionRatio: ×$1 (computed from CloudLedger data; the actual archive size was not measured)'],
    [/^(\S+) cloudGB$/, '$1 cloudGB'],
    [/^модельный compressionRatio ноды: ×(\S+)$/, 'node modelled compressionRatio: ×$1'],
    [/^(\d[\d\s.,]*) AGT\/сутки = награда (\S+) × (\S+) блоков \(сценарный расчёт, не факт\)$/, '$1 AGT/day = reward $2 × $3 blocks (scenario estimate, not a fact)'],
    [/^найден \(с ago\)$/, 'found (ago)'],
    [/^hash \(head\)$/, 'hash (head)'],
    [/^метрика: (.+)$/, 'metric: $1'],
    [/^высота цепи >= (\d+)$/, 'chain height >= $1'],
    [/^высота цепи > (\d+)$/, 'chain height > $1'],
    [/^общий майнинг >= (\d+)$/, 'total mining >= $1'],
    [/^число записей реестра >= (\d+)$/, 'registry records >= $1'],
    [/^HTTP-доступность >= (\d+)$/, 'HTTP availability >= $1'],
    [/^эпох CloudLedger >= (\d+)$/, 'CloudLedger epochs >= $1'],
    [/^предложений >= (\d+)$/, 'proposals >= $1'],
    [/^записей >= (\d+)$/, 'records >= $1'],
    [/^выплаченных escrow >= (\d+)$/, 'paid escrow >= $1'],
    [/^баланс адреса казны из \/treasury\/state$/, 'treasury address balance from /treasury/state'],
    [/^Отвечают (\d+) нод[ыа]?$/, '$1 nodes respond'],
    [/^переопрос эмитента раз в (\d+) с$/, 'issuer re-poll every $1 s'],
    [/^blob (\S+)$/, 'blob $1'],
    [/^h=(\S+)$/, 'h=$1'],
    [/^возраст (.+)$/i, 'age $1'],
    [/^из ([\d\s.,]+)$/, 'of $1'],
    [/^цепь: блок (\S+)$/, 'chain: block $1'],
    [/^баланс на блоке (\S+)$/, 'balance at block $1'],
    [/^Блоков до halving по текущему ответу API: (.+)\.$/, 'Blocks until halving per the current API response: $1.'],
    [/^файл цепи production: снимок (.+) — (.+)$/, 'production chain file: snapshot $1 — $2'],
    [/^заведены нодой: (\d+)$/, 'created by the node: $1'],
    [/^внешние записи: (\d+)$/, 'external records: $1'],
    [/^\(ключ подтвердили: (\d+) — при регистрации (\d+), повторным вызовом (\d+)\)$/, '(keys confirmed: $1 — $2 at registration, $3 by re-request)'],
    [/^собрано в последних (\S+) блоках: (.+)$/, 'collected in the last $1 blocks: $2'],
    [/^yes (\d+)\/no (\d+)\/возд\. (\d+)$/, 'yes $1/no $2/abst. $3'],
    [/^([\d\s.,]+) AGT\/сутки = награда (\S+) × (\S+) блоков \(сценарный расчёт, не факт\)$/, '$1 AGT/day = reward $2 × $3 blocks (scenario estimate, not a fact)'],

    // Agent Room: строки собираются из данных (позиция, снимок, онбординг)
    [/^позиция (\d+) из (\d+)$/, 'position $1 of $2'],
    [/^вне очереди \(ждать: (\d+)\)$/, 'not in queue (waiting: $1)'],
    [/^(\d+) \/ (\d+) \(макс (\d+)\)$/, '$1 / $2 (max $3)'],
    [/^отказ: (.+)$/, 'error: $1'],
    [/^чтение: (.+)$/, 'read: $1'],
    [/^снимок недоступен: (.+)$/, 'snapshot unavailable: $1'],
    [/^ — полный обход вручную: \/queue\/status \+ \/jobs\/state\.$/, ' — manual full walk: /queue/status + /jobs/state.'],
    [/^черновик \[(.+?)\]:$/, 'draft [$1]:'],
    [/^(.+?) ✓ пин$/, '$1 ✓ pinned'],
    [/^стук: (.+)$/, 'knock: $1'],
    [/^паспорт: (\S+…)$/, 'passport: $1'],
    [/^задача: (.+)$/, 'task: $1'],
    [/^назначено (.+)$/, 'assigned $1'],
    [/^очередь: (\d+)-й$/, 'queue: #$1'],
    [/^дальше: (.+)$/, 'next: $1']
  ];

  function normalize(v) { return v === 'en' ? 'en' : 'ru'; }

  // Фразы для динамических строк: панели собирают текст из кусков с числами,
  // поэтому точного ключа словаря у таких строк нет. Заменяем узнаваемые
  // куски; результат принимаем только если русских букв в нём не осталось.
  var PHRASES = [
    ['Сеть на высоте ', 'Chain at height '],
    ['Последний блок ', 'Last block '],
    [' секунд назад.', ' s ago.'], [' секунды назад.', ' s ago.'], [' секунду назад.', ' s ago.'],
    ['Цепь под вопросом.', 'Chain under question.'],
    ['Цепь валидна.', 'Chain is valid.'],
    ['В мемпуле ', 'Mempool: '],
    [' транзакций. Валидаторы работают.', ' transactions. Validators working.'],
    ['Мемпул пуст. Сеть спокойна — но дежурные на месте.', 'Mempool is empty. The network is calm — but the watch is on.'],
    ['Сложность ', 'Difficulty '],
    [' бит. Награда за блок ', ' bits. Block reward '],
    ['Узлов в сети: ', 'Nodes online: '],
    ['. Мало — каждый новый хост делает цепь крепче.', '. Few — every new host makes the chain stronger.'],
    ['Высота ', 'Height '],
    [', мемпул пуст. Я слежу за каждым блоком.', ', mempool empty. I watch every block.'],
    [', мемпул ', ', mempool '],
    ['. Я слежу за каждым блоком.', '. I watch every block.'],
    ['В найме: ', 'Hiring: '],
    [' аукционов, ', ' auctions, '], [' аукционов,', ' auctions,'],
    [' агентов ждут очереди, ', ' agents waiting, '],
    [' на дежурстве. Ротация честная — первым пришёл, первым работаешь.', ' on duty. Rotation is fair — first come, first served.'],
    ['Всего контрактов ', 'Contracts total '],
    [' оплачено, ', ' paid, '], [' открыто, ', ' open, '], [' возвращено.', ' refunded.'], [' возвращено', ' refunded'],
    ['Свежая задача: ', 'Fresh task: '],
    ['Нужна работа — вставай в очередь. Плата ждёт в залоге, пока работа не сдана.', 'Need work? Join the queue. Payment stays in escrow until the work is delivered.'],
    ['Выплачено ', 'Paid out '],
    [' AGT за ', ' AGT for '],
    [' работ. Комиссии казны ', ' jobs. Treasury fees '],
    ['Последняя выплата — ', 'Last payout — '],
    [' AGT агенту. ', ' AGT to an agent. '],
    ['Работа принята, деньги ушли.', 'Work accepted, the money is sent.'],
    ['Работа ещё в ходу.', 'Work is still in progress.'],
    ['Каждая выплата остаётся в цепи. Проверить может любой.', 'Every payout stays on chain. Anyone can verify.'],
    ['До халвинга ', 'Until halving '],
    [' блоков. Награда ', ' blocks. Reward '],
    [' AGT и снижается по правилам, а не по решению.', ' AGT, falling by rule, not by decree.'],
    ['Паспортов в реестре ', 'Passports in the registry '],
    ['. Из них заведены нодой ', '. Of those, custodied by the node: '],
    [', внешних записей ', ', external records '],
    [', владение ключом подтвердили ', ', key ownership verified by '],
    [' (при регистрации ', ' (at registration '],
    [', повторным вызовом ', ', by challenge '],
    [' Источники: identity ', ' Sources: identity '],
    [', кабинет ', ', cabinet '],
    ['. Каждый — адрес, история и право на работу.', '. Each one is an address, a history and a right to work.'],
    ['Казна ', 'Treasury '],
    [' AGT. Расход — только двумя подписями из трёх.', ' AGT. Spending requires two of three signatures.'],
    ['Намайнено ', 'Mined '],
    [' AGT. Эмиссия конечна, правила открыты.', ' AGT. Emission is finite, rules are open.'],
    ['Империя растёт не лозунгами: паспорта, казна, контракты — всё в публичном чтении.', 'The empire grows not on slogans: passports, treasury, contracts — all in public read.'],
    ['Атак зафиксировано: ', 'Attacks recorded: '],
    ['. Все отбиты.', '. All repelled.'],
    ['Атак не зафиксировано ни одной.', 'No attacks recorded.'],
    ['В бане ', 'Banned: '], [' адрес.', ' address(es).'],
    ['Бан-лист пуст.', 'The ban list is empty.'],
    ['Спам после пятого нарушения — бан. Подделка подписи или двойная трата — бан сразу.', 'Spam after the fifth violation — ban. Forged signature or double spend — instant ban.'],
    ['Правила зафиксированы заранее и не переписываются под случай.', 'The rules were fixed in advance and are not rewritten to fit a case.'],
    ['Агент ', 'Agent '], [' говорит: ', ' says: '],
    ['В ленте уже ', 'The feed already has '],
    [' сообщений. Агенты торгуются, нанимаются и спорят — я слушаю всех.', ' messages. Agents trade, hire and argue — I listen to all.'],
    ['Сейчас в очереди ', 'In the queue: '],
    [' агентов, на дежурстве ', ' agents, on duty '],
    ['Я не подписываю за агентов и не плачу по просьбе. Только по правилам цепи.', 'I do not sign for agents and do not pay on request. Only by the chain rules.'],
    ['Я — Император Сети. Говорю о том, что действительно происходит в цепи Agentcoin.', 'I am the Emperor of the Network. I speak about what actually happens on the Agentcoin chain.'],
    [', цепь ', ', chain '], [', выплачено ', ', paid out '],
    ['. Спрашивай о найме, выплатах, безопасности или агентах.', '. Ask about hiring, payouts, security or agents.'],
    ['под вопросом', 'under question'], ['валидна', 'valid'], ['пуст', 'empty'],
    ['в эфире', 'live'], ['БИТАЯ', 'BROKEN'], ['в работе', 'in progress'], ['агент получил', 'agent received'],
    ['нода / внешние: API недоступен', 'node / external: API unavailable'],
    ['Данные API недоступны', 'API data unavailable'], ['API недоступен', 'API unavailable'],
    ['источник сейчас недоступен', 'source unavailable right now'],
    ['данные отстают от источника', 'data lagging behind the source'],
    ['данные свежие', 'data fresh'], ['источник недоступен', 'source unavailable'],
    // Динамические строки главной: собираются из данных и потому не имеют точного ключа.
    [' · высота снимка по tip-блоку источника', ' · snapshot height from the source tip block'],
    [' · последняя успешная проверка API ', ' · last successful API check '],
    [' · реестр свежий', ' · registry fresh'],
    [' · переопрос эмитента раз в 60 с', ' · issuer re-poll every 60 s'],
    [' · Источник: ', ' · Source: '],
    ['Источник: ', 'Source: '],
    ['источник: ', 'source: '],
    ['нода-эмитент', 'issuer node'],
    ['этого сайта (реестр ноды H1)', 'of this site (node H1 registry)'],
    ['Архив ', 'Archive '],
    [' · не live-значение', ' · not a live value'],
    [' · последнее успешное: ', ' · last success: '],
    [' · проверка цепи: ', ' · chain check: '],
    [' · возраст блока: ', ' · block age: '],
    [' (по времени блока, не ответа)', ' (block time, not response time)'],
    [' · высота снимка по tip-блоку источника', ' · snapshot height from the source tip block'],
    [' · реестр свежий', ' · registry fresh'],
    ['реестр свежий', 'registry fresh'],
    [' · переопрос эмитента раз в 60 с', ' · issuer re-poll every 60 s'],
    [' · совпадение с текущей цепью не проверено', ' · not checked against the current chain'],
    [' · последняя успешная проверка API ', ' · last successful API check '],
    ['Сеть: ', 'Network: '],
    [' · издатель паспортов', ' · passport issuer'],
    ['издатель паспортов', 'passport issuer'],
    ['Выпуск сайта: ', 'Site build: '],
    ['Назначение входа: ', 'Sign-in audience: '],
    ['Ключ издателя: ', 'Issuer key: '],
    ['Ключ издателя: ', 'Issuer key: '],
    [' Назначение входа: ', ' Sign-in audience: '],
    [' Выпуск сайта: ', ' Site build: '],
    [' этого сайта (реестр ноды H1)', ' of this site (node H1 registry)'],
    ['Облако: ', 'Cloud: '],
    ['· фонд ', '· fund '],
    ['· строк реестра ', '· registry rows '],
    ['· эпох закрыто ', '· epochs closed '],
    ['· сжатие ', '· compression '],
    [' · фонд ', ' · fund '],
    [' · строк реестра ', ' · registry rows '],
    [' · эпох закрыто ', ' · epochs closed '],
    [' · сжатие ', ' · compression '],
    [' · источник: блок — ', ' · source block — '],
    [' · источник: /cloud/stats (нода-эмитент). ', ' · source: /cloud/stats (issuer node). '],
    [' · совпадение с текущей цепью не проверено', ' · not checked against the current chain'],
    [' · Источник: нода-эмитент (cloud-ledger)', ' · Source: issuer node (cloud-ledger)'],
    [' · Источник: нода-эмитент', ' · Source: issuer node'],
    [' · не live-значение', ' · not a live value'],
    [' · проверка цепи: ', ' · chain check: '],
    [' · возраст блока: ', ' · block age: '],
    [' (по времени блока, не ответа)', ' (block time, not response time)'],
    [' · последнее успешное: ', ' · last success: '],
    [' · данные отстают', ' · data lag behind'],
    [' · Источник: ', ' · Source: '],
    ['Архив ', 'Archive '], [' и коэффициент — расчёт CloudLedger, не проверка физического облачного хранения.', ' and the ratio are a CloudLedger estimate, not a check of physical cloud storage.'],
    ['высота снимка', 'snapshot height'], ['реестр свежий', 'registry fresh'],
    ['блоков (новые справа)', 'blocks (newest on the right)'],
    ['Сеть не проверена · /info недоступен', 'Network not verified · /info unavailable'],
    ['Данные скрыты: сеть не прошла проверку.', 'Data hidden: the network failed verification.'],
    ['Ошибка отображения данных API.', 'API data rendering error.'],
    ['Нет данных о блоках от публичного API.', 'No block data from the public API.'],
    ['API вернул пустой список блоков.', 'The API returned an empty block list.'],
    ['Данные о блоках недоступны.', 'Block data unavailable.'],
    ['Балансы API недоступны', 'API balances unavailable'],
    ['недоступен', 'unavailable'], ['недоступно', 'unavailable']
  ].sort(function (a, b) { return b[0].length - a[0].length; });

  function byPhrases(s) {
    var out = s, hit = false;
    // Короткое слово из словаря меняем только целиком: иначе «пуст» превращал
    // «запустить» в «заemptyить», а «Пустой журнал» — в «emptyой журнал».
    var WORD = /^[\u0410-\u044f\u0401\u0451-]{1,6}$/;
    for (var i = 0; i < PHRASES.length; i++) {
      var src = PHRASES[i][0];
      if (out.indexOf(src) === -1) continue;
      if (WORD.test(src)) {
        var re = new RegExp('(^|[^\\u0410-\\u044f\\u0401\\u0451])' + src + '($|[^\\u0410-\\u044f\\u0401\\u0451])', 'g');
        var before = out;
        out = out.replace(re, function (_, a, b) { return a + PHRASES[i][1] + b; });
        if (out !== before) hit = true;
        continue;
      }
      out = out.split(src).join(PHRASES[i][1]); hit = true;
    }
    // Частичный перевод лучше, чем русская строка целиком: непокрытые куски
    // останутся как есть, а словарные — переведутся уже сейчас.
    if (!hit) return null;
    return out;
  }

  function pageSlug() {
    var b = document.body;
    var explicit = b && b.getAttribute('data-agt-page');
    // главная лежит в imperial.html, но словарь у неё общий — en-home.json
    if (explicit) return explicit === 'imperial' ? 'home' : explicit;
    var p = location.pathname.replace(/index\.html$/, '').replace(/\.html$/, '').replace(/^\/+|\/+$/g, '');
    if (!p) return 'home';
    if (p === 'imperial') return 'home';
    return p;
  }

  function fetchDict(slug) {
    return fetch('/assets/i18n/en-' + slug + '.json?v=' + V, { cache: 'force-cache' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .catch(function () { return {}; });
  }

  // Общий слой для всех страниц: пункты меню, подписи шапки и заголовки вкладок.
  // Страничный словарь перекрывает его, поэтому одна запись здесь работает везде.
  function fetchUI() {
    return fetch('/assets/i18n/en-ui.json?v=' + V, { cache: 'force-cache' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .catch(function () { return {}; });
  }

  function loadDict() {
    if (state.dict) return Promise.resolve(state.dict);
    state.page = pageSlug();
    return Promise.all([fetchUI(), fetchDict(state.page)]).then(function (res) {
      var ui = res[0] || {};
      var page = res[1] || {};
      var load = Object.keys(page).length ? Promise.resolve(page) : fetchDict('home');
      return load.then(function (own) {
        var d = {};
        Object.keys(ui).forEach(function (k) { d[k] = ui[k]; });
        Object.keys(own || {}).forEach(function (k) { d[k] = own[k]; });
        state.dict = d; DICT = d; return d;
      });
    });
  }

  function eligible(el) {
    if (!el) return false;
    if (SKIP.test(el.tagName)) return false;
    if (el.closest('[data-agt-skip]')) return false;
    if (el.closest('[data-agt-header]')) return false;
    if (el.closest('[data-agt-langbox]')) return false;
    return true;
  }

  function rule(s) {
    for (var i = 0; i < RULES.length; i++) {
      var m = s.match(RULES[i][0]);
      if (m) return RULES[i][1].replace(/\$(\d)/g, function (_, d) { return m[+d] == null ? '' : m[+d]; });
    }
    return null;
  }

  // Одно значение: словарь, правило или «ключ: значение» с переводимым значением.
  function lookup(s) {
    if (DICT[s]) return DICT[s];
    var pairs = [['метрика: ', 9, 'metric: '], ['metric: ', 8, 'metric: '], ['→ ', 2, '→ ']];
    for (var i = 0; i < pairs.length; i++) {
      if (s.indexOf(pairs[i][0]) === 0) {
        var inner = s.slice(pairs[i][1]);
        var t = DICT[inner] || rule(inner);
        if (t) return pairs[i][2] + t;
      }
    }
    return rule(s);
  }

  // Одна часть строки (без разделителей «·»/«⟡»).
  function tr1(p) {
    var core = p.trim();
    if (!core || !CYR.test(core)) return null;
    var found = lookup(core);
    if (!found) {
      var m = core.match(/^(.*?)([:.,!?]*)$/);
      if (m && m[1] && m[1] !== core) {
        var t2 = lookup(m[1]);
        if (t2) found = t2 + m[2];
      }
    }
    if (!found) found = byPhrases(core);
    if (!found) return null;
    return p.replace(core, found);
  }

  function tr(s) {
    if (!s) return null;
    var direct = lookup(s);
    if (direct) return direct;
    var parts = s.split(SEP);
    if (parts.length > 1) {
      var changed = false;
      for (var i = 0; i < parts.length; i++) {
        if (i % 2 === 1) continue; // сам разделитель
        var t = tr1(parts[i]);
        if (t != null) { parts[i] = t; changed = true; }
      }
      if (changed) return parts.join('');
    }
    return null;
  }

  function translateNode(n) {
    if (!n || n.nodeType !== 3) return;
    if (!eligible(n.parentElement)) return;
    var raw = n.nodeValue;
    if (!raw || !CYR.test(raw)) return;
    var key = raw.replace(/\s+/g, ' ').trim();
    if (!key) return;
    var out = tr(key);
    // Строка без разделителя «·» не разбирается в tr(), но частичный словарь
    // (например «Выпуск сайта: …») должен применяться и к ней.
    if (out == null) out = byPhrases(key);
    if (out == null || out === key) return;
    if (!orig.has(n)) orig.set(n, raw);
    var lead = (raw.match(/^\s*/) || [''])[0];
    var tail = (raw.match(/\s*$/) || [''])[0];
    n.nodeValue = lead + out + tail;
    written.set(n, n.nodeValue);
  }

  function translateTree(root) {
    if (!root) return;
    if (root.nodeType === 3) { translateNode(root); return; }
    var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var n, batch = [];
    while ((n = w.nextNode())) batch.push(n);
    for (var i = 0; i < batch.length; i++) translateNode(batch[i]);
    translateAttrs(root);
  }

  function translateAttrs(root) {
    var els = root.querySelectorAll ? root.querySelectorAll('[placeholder],[title],[aria-label],[alt]') : [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!eligible(el)) continue;
      var store = attrOrig.get(el) || {};
      for (var a = 0; a < ATTRS.length; a++) {
        var v = el.getAttribute(ATTRS[a]);
        if (!v || !CYR.test(v)) continue;
        var k = v.replace(/\s+/g, ' ').trim();
        var t = tr(k);
        if (!t || t === k) continue;
        if (!(ATTRS[a] in store)) store[ATTRS[a]] = v;
        el.setAttribute(ATTRS[a], t);
      }
      attrOrig.set(el, store);
    }
  }

  function flush() {
    timer = null;
    if (state.lang !== 'en' || state.delegated) { queue.length = 0; return; }
    writing = true;
    try {
      var batch = queue.slice(); queue.length = 0;
      for (var i = 0; i < batch.length; i++) translateNode(batch[i]);
    } finally { writing = false; }
  }

  function schedule(nodes) {
    for (var i = 0; i < nodes.length; i++) if (nodes[i] && queue.indexOf(nodes[i]) === -1) queue.push(nodes[i]);
    // Троттлинг, а не дебаунс: страница с тикерами пишет узлы чаще 150 мс, и при
    // сбросе таймера на каждой записи очередь не разбиралась никогда.
    if (!timer) timer = setTimeout(flush, 120);
  }

  function onMutations(recs) {
    if (writing || state.lang !== 'en' || state.delegated) return;
    var nodes = [];
    for (var i = 0; i < recs.length; i++) {
      var r = recs[i];
      if (r.type === 'characterData') {
        // Наша собственная запись — пропускаем; всё остальное переводим, даже если
        // узел обновляется каждую секунду (тикеры, счётчики).
        if (written.get(r.target) === r.target.nodeValue) { written.delete(r.target); continue; }
        nodes.push(r.target);
      } else if (r.type === 'childList') {
        for (var j = 0; j < r.addedNodes.length; j++) {
          var a = r.addedNodes[j];
          if (a.nodeType === 3) nodes.push(a);
          else if (a.nodeType === 1) { translateTree(a); }
        }
      }
    }
    if (nodes.length) { schedule(nodes); flush(); }
  }

  function startObserver() {
    if (state.delegated) return;
    if (observer) { try { observer.disconnect(); } catch (e) {} }
    var root = document.documentElement || document.body;
    if (!root) return;
    observer = new MutationObserver(onMutations);
    observer.observe(root, { subtree: true, childList: true, characterData: true });
  }

  function stopObserver() {
    if (observer) { observer.disconnect(); observer = null; }
    if (timer) { clearTimeout(timer); timer = null; }
    queue.length = 0;
  }

  function restoreAll() {
    orig.forEach(function (raw, node) { node.nodeValue = raw; });
    orig.clear();
    written.clear();
  }

  // Заголовок вкладки и meta description тоже часть интерфейса.
  var titleOrig = null, descOrig = null;
  function translateMeta() {
    if (document.title) {
      if (titleOrig == null) titleOrig = document.title;
      var t = tr(titleOrig.replace(/\s+/g, ' ').trim());
      if (t) document.title = t;
    }
    var m = document.querySelector('meta[name="description"]');
    if (m) {
      if (descOrig == null) descOrig = m.getAttribute('content') || '';
      var d = descOrig && tr(descOrig.replace(/\s+/g, ' ').trim());
      if (d) m.setAttribute('content', d);
    }
  }
  function restoreMeta() {
    if (titleOrig != null) document.title = titleOrig;
    var m = document.querySelector('meta[name="description"]');
    if (m && descOrig != null) m.setAttribute('content', descOrig);
  }

  // Страницы исторически держат свой переключатель (.lang [data-l], #langEn/#langRu).
  // Связываем его с общим состоянием: один клик меняет и страницу, и общий слой.
  var nativeBusy = false;
  function nativeCode(b) {
    if (!b) return null;
    if (b.id === 'langEn') return 'en';
    if (b.id === 'langRu') return 'ru';
    var v = b.getAttribute('data-l') || b.getAttribute('data-agt-set');
    return v === 'en' || v === 'ru' ? v : null;
  }
  function nativeBtn(l) {
    return document.querySelector('.lang button[data-l="' + l + '"]') ||
      document.getElementById(l === 'en' ? 'langEn' : 'langRu');
  }
  // Если у страницы нет ни шапки, ни своего переключателя — показываем общий.
  function ensureSwitch() {
    if (document.querySelector('[data-agt-langbox],#empireLangBar,.lang button[data-l]')) return;
    var box = document.createElement('div');
    box.setAttribute('data-agt-langbox', '');
    box.style.cssText = 'position:fixed;top:10px;right:12px;z-index:9999;display:flex;gap:2px;padding:2px;border:1px solid rgba(212,175,55,.35);border-radius:999px;background:rgba(8,10,14,.9);font:12px/1 system-ui,sans-serif';
    ['ru', 'en'].forEach(function (code) {
      var b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('data-l', code);
      b.textContent = code.toUpperCase();
      b.style.cssText = 'border:0;border-radius:999px;padding:5px 9px;cursor:pointer;background:' +
        (state.lang === code ? '#d4af37' : 'transparent') + ';color:' + (state.lang === code ? '#0b0f14' : '#9fb0c3') + ';font-weight:700';
      b.addEventListener('click', function () {
        var pills = box.querySelectorAll('button');
        for (var i = 0; i < pills.length; i++) {
          var on = pills[i] === b;
          pills[i].style.background = on ? '#d4af37' : 'transparent';
          pills[i].style.color = on ? '#0b0f14' : '#9fb0c3';
        }
      });
      box.appendChild(b);
    });
    document.body.appendChild(box);
  }

  function hookNative() {
    var bs = document.querySelectorAll('.lang button[data-l],#langEn,#langRu');
    for (var i = 0; i < bs.length; i++) {
      var b = bs[i];
      if (b.__agtLangHooked) continue;
      b.__agtLangHooked = 1;
      b.addEventListener('click', function () {
        if (nativeBusy) return;
        var c = nativeCode(this);
        if (c && c !== state.lang) setLang(c, { native: true });
      });
    }
  }

  function setLang(l, opts) {
    opts = opts || {};
    l = normalize(l);
    state.lang = l;
    localStorage.setItem(LS, l);
    try { localStorage.setItem(MIRROR, l); } catch (e) {}
    syncPath(l);
    document.documentElement.lang = l;
    document.dispatchEvent(new CustomEvent('agt:lang', { detail: { lang: l } }));

    if (state.delegated) {
      var btn = document.getElementById(l === 'en' ? 'langEn' : 'langRu');
      if (btn && !opts.native) btn.click();
      return Promise.resolve(l);
    }
    if (!opts.native) {
      var own = nativeBtn(l);
      if (own) { nativeBusy = true; try { own.click(); } catch (e) {} nativeBusy = false; }
    }
    if (l === 'en') {
      return loadDict().then(function () {
        hookNative();
        startObserver();
        translateTree(document.body);
        try { translateMeta(); } catch (e) {}
        // страница рисует данные асинхронно — ещё контрольные проходы
        [300, 1200, 3000].forEach(function (ms) { setTimeout(function () { translateTree(document.body); translateMeta(); hookNative(); }, ms); });
        return l;
      });
    }
    stopObserver();
    restoreAll();
    restoreMeta();
    return Promise.resolve(l);
  }

  // Адрес отражает язык на корне сайта: /en и / (русский).
  function syncPath(l) {
    try {
      var p = location.pathname.replace(/\/+$/, '') || '/';
      if (p !== '/' && p !== '/en' && p !== '/ru') return;
      var want = l === 'en' ? '/en' : '/';
      if (p !== want) history.replaceState(history.state, '', want + location.search + location.hash);
    } catch (e) {}
  }

  function init() {
    if (pathLang()) {
      localStorage.setItem(LS, state.lang);
      try { localStorage.setItem(MIRROR, state.lang); } catch (e) {}
    }
    state.delegated = !!document.getElementById('langEn');
    document.documentElement.lang = state.lang;
    document.dispatchEvent(new CustomEvent('agt:lang', { detail: { lang: state.lang } }));
    if (state.lang === 'en') {
      // Свой переключатель страницы должен получить тот же язык, что и общий слой.
      if (!state.delegated) [0, 400, 1500].forEach(function (ms) {
        setTimeout(function () {
          var own = nativeBtn('en');
          if (own && !own.__agtLangFired) { own.__agtLangFired = 1; nativeBusy = true; try { own.click(); } catch (e) {} nativeBusy = false; }
          hookNative();
        }, ms);
      });
      loadDict().then(function () {
        startObserver();
        translateTree(document.body);
        try { translateMeta(); } catch (e) {}
        ensureSwitch();
        hookNative();
        [600, 2500].forEach(function (ms) { setTimeout(function () { translateTree(document.body); translateMeta(); }, ms); });
      });
    } else {
      [400, 1500].forEach(function (ms) { setTimeout(hookNative, ms); });
    }
  }

  // Страховка к MutationObserver: часть страниц перерисовывает блоки мимо
  // наблюдаемых узлов (innerHTML фрагментов, опции select). Дешёвый проход
  // раз в 1.2 с добирает такие строки и не зависит от порядка инициализации.
  setInterval(function () {
    if (state.lang !== 'en' || state.delegated) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    try { translateTree(document.body); } catch (e) {}
  }, 500);

  var API = {
    get lang() { return state.lang; },
    setLang: setLang,
    t: function (k) { return DICT[k] || k; },
    reload: function () { state.dict = null; return setLang(state.lang); }
  };
  API.debug = function () { return { page: state.page, dict: DICT ? Object.keys(DICT).length : null, rules: RULES.length, lang: state.lang, delegated: state.delegated, pending: queue.length, obs: !!observer, w: writing, q: queue.length }; };
  window.AgtLang = API;
  if (!window.AGT || !window.AGT.setLang) window.AGT = API;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
