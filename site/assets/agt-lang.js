// Единый язык сайта: одна настройка (localStorage 'agt:lang') на все страницы.
// v7: перевод не только по точному совпадению, но и по сегментам («·», «⟡»),
// правилам для чисел/снимков и инкрементальному наблюдению за DOM — страница
// постоянно перерисовывает данные, и статические проходы их не догоняют.
(function () {
  var LS = 'agt:lang';
  var MIRROR = 'agt-lang';
  var V = '13'; // версия словаря: без неё браузер держит старый JSON из force-cache // ключ Next-приложения: язык должен совпадать на всех страницах
  var SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|CODE|PRE|OPTION|SVG|PATH|CANVAS)$/;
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
  var state = { lang: normalize(pathLang() || localStorage.getItem(LS) || localStorage.getItem(MIRROR)), dict: null, page: null, delegated: false };
  var DICT = {};
  var orig = new Map();        // текстовый узел -> исходная строка
  var attrOrig = new WeakMap();
  var seen = new WeakSet();    // узлы, которые только что переписали мы сами
  var queue = [];
  var timer = null, writing = false, observer = null;

  // Правила для динамических строк: числа, блоки, снимки, счётчики.
  var RULES = [
    [/^Блок #(\S+)$/, 'Block #$1'],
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
    for (var i = 0; i < PHRASES.length; i++) {
      if (out.indexOf(PHRASES[i][0]) !== -1) { out = out.split(PHRASES[i][0]).join(PHRASES[i][1]); hit = true; }
    }
    if (!hit || CYR.test(out)) return null;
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

  function loadDict() {
    if (state.dict) return Promise.resolve(state.dict);
    state.page = pageSlug();
    return fetchDict(state.page)
      .then(function (d) { return Object.keys(d).length ? d : fetchDict('home'); })
      .then(function (d) { state.dict = d; DICT = d; return d; });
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
    if (out == null || out === key) return;
    if (!orig.has(n)) orig.set(n, raw);
    var lead = (raw.match(/^\s*/) || [''])[0];
    var tail = (raw.match(/\s*$/) || [''])[0];
    n.nodeValue = lead + out + tail;
    seen.add(n);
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
    if (state.lang !== 'en' || state.delegated) { queue.length = 0; return; }
    writing = true;
    try {
      var batch = queue.slice(); queue.length = 0;
      for (var i = 0; i < batch.length; i++) translateNode(batch[i]);
    } finally { writing = false; }
  }

  function schedule(nodes) {
    for (var i = 0; i < nodes.length; i++) if (nodes[i] && queue.indexOf(nodes[i]) === -1) queue.push(nodes[i]);
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 150);
  }

  function onMutations(recs) {
    if (writing || state.lang !== 'en' || state.delegated) return;
    var nodes = [];
    for (var i = 0; i < recs.length; i++) {
      var r = recs[i];
      if (r.type === 'characterData') {
        if (seen.has(r.target)) { seen.delete(r.target); continue; }
        nodes.push(r.target);
      } else if (r.type === 'childList') {
        for (var j = 0; j < r.addedNodes.length; j++) {
          var a = r.addedNodes[j];
          if (a.nodeType === 3) nodes.push(a);
          else if (a.nodeType === 1) { translateTree(a); }
        }
      }
    }
    if (nodes.length) schedule(nodes);
  }

  function startObserver() {
    if (observer || state.delegated) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  }

  function stopObserver() {
    if (observer) { observer.disconnect(); observer = null; }
    if (timer) { clearTimeout(timer); timer = null; }
    queue.length = 0;
  }

  function restoreAll() {
    orig.forEach(function (raw, node) { node.nodeValue = raw; });
    orig.clear();
  }

  function setLang(l) {
    l = normalize(l);
    state.lang = l;
    localStorage.setItem(LS, l);
    try { localStorage.setItem(MIRROR, l); } catch (e) {}
    syncPath(l);
    document.documentElement.lang = l;
    document.dispatchEvent(new CustomEvent('agt:lang', { detail: { lang: l } }));

    if (state.delegated) {
      var btn = document.getElementById(l === 'en' ? 'langEn' : 'langRu');
      if (btn) btn.click();
      return Promise.resolve(l);
    }
    if (l === 'en') {
      return loadDict().then(function () {
        translateTree(document.body);
        startObserver();
        // страница рисует данные асинхронно — ещё два контрольных прохода
        [600, 2500].forEach(function (ms) { setTimeout(function () { translateTree(document.body); }, ms); });
        if (document.getElementById('__next') && state.lang === 'en') location.reload();
        return l;
      });
    }
    stopObserver();
    restoreAll();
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
      loadDict().then(function () {
        translateTree(document.body);
        startObserver();
        [600, 2500].forEach(function (ms) { setTimeout(function () { translateTree(document.body); }, ms); });
      });
    }
  }

  var API = {
    get lang() { return state.lang; },
    setLang: setLang,
    t: function (k) { return DICT[k] || k; },
    reload: function () { state.dict = null; return setLang(state.lang); }
  };
  API.debug = function () { return { page: state.page, dict: DICT ? Object.keys(DICT).length : null, rules: RULES.length, lang: state.lang, delegated: state.delegated, pending: queue.length }; };
  window.AgtLang = API;
  if (!window.AGT || !window.AGT.setLang) window.AGT = API;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
