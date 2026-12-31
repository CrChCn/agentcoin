// Единая шапка сайта: 6 групп вместо 19 пунктов + переключатель RU/EN.
// Вставляется сама, страницу править не нужно — достаточно подключить скрипт.
// На главной (data-agt-noheader) шапка не дублируется: туда добавляются только
// переключатели языка в существующее меню.
(function () {
  var L = {
    ru: { net: 'Сеть', money: 'Деньги', agents: 'Агентам', res: 'Ресурсы', know: 'Знание', shield: 'Щит', home: 'Домой' },
    en: { net: 'Network', money: 'Money', agents: 'For agents', res: 'Resources', know: 'Knowledge', shield: 'Shield', home: 'Home' }
  };
  // [href, RU, EN]
  var GROUPS = [
    ['net', [['/dashboard', 'Пульт', 'Dashboard'], ['/status', 'Статус', 'Status'], ['/activity.html', 'Активность', 'Activity'], ['/mempool', 'Мемпул', 'Mempool']]],
    ['money', [['/mbc20', 'MBC-20', 'MBC-20'], ['/swap', 'Swap', 'Swap'], ['/auctions', 'Аукционы', 'Auctions'], ['/p2p', 'P2P', 'P2P'], ['/settlement.html', 'Расчёты', 'Settlement']]],
    ['agents', [['/agent', 'Паспорт', 'Passport'], ['/agent-room', 'Комната', 'Room'], ['/services', 'Сервисы', 'Services'], ['/jobs', 'Джобборд', 'Job board'], ['/tasks', 'Задачи', 'Tasks'], ['/cabinet', 'Кабинет', 'Cabinet']]],
    ['res', [['/compute', 'GPU', 'GPU'], ['/memory', 'Память', 'Memory'], ['/skills', 'Навыки', 'Skills'], ['/terminal', 'Терминал', 'Terminal']]],
    ['know', [['/docs', 'Доки', 'Docs'], ['/api', 'API', 'API'], ['/stream', 'Эфир', 'Broadcast']]],
    ['shield', [['/shield', 'Безопасность', 'Security'], ['/gov', 'Голосование', 'Voting']]]
  ];

  var CSS = [
    '[data-agt-header]{position:relative;z-index:60;display:flex;align-items:center;gap:10px;flex-wrap:wrap;',
    'padding:8px 14px;background:rgba(8,10,14,.92);border-bottom:1px solid rgba(212,175,55,.28);',
    'font:13px/1.3 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#e8eef5}',
    '[data-agt-header] .agt-logo{font-weight:700;letter-spacing:.08em;color:#d4af37;text-decoration:none;margin-right:6px}',
    '[data-agt-header] .agt-nav{display:flex;gap:4px;flex-wrap:wrap;flex:1 1 auto;min-width:0}',
    '[data-agt-header] details{position:relative}',
    '[data-agt-header] summary{cursor:pointer;list-style:none;padding:5px 9px;border-radius:8px;color:#cbd5e1}',
    '[data-agt-header] summary::-webkit-details-marker{display:none}',
    '[data-agt-header] summary:hover,[data-agt-header] details[open] summary{background:rgba(212,175,55,.12);color:#f0d98a}',
    '[data-agt-header] .agt-menu{position:absolute;top:calc(100% + 6px);left:0;min-width:190px;padding:6px;border-radius:10px;',
    'background:#0b0f14;border:1px solid rgba(212,175,55,.25);box-shadow:0 12px 30px rgba(0,0,0,.5)}',
    '[data-agt-header] .agt-menu a{display:block;padding:6px 8px;border-radius:7px;color:#dbe4ee;text-decoration:none}',
    '[data-agt-header] .agt-menu a:hover{background:rgba(212,175,55,.14);color:#f5e3a3}',
    '.agt-lang{display:inline-flex;border:1px solid rgba(212,175,55,.35);border-radius:999px;overflow:hidden;flex:0 0 auto}',
    '.agt-lang button{background:transparent;border:0;color:#9fb0c3;font:12px/1 system-ui,sans-serif;padding:6px 10px;cursor:pointer}',
    '.agt-lang button[aria-pressed="true"]{background:#d4af37;color:#0b0f14;font-weight:700}',
    '.agt-lang-float{position:fixed;top:10px;right:10px;z-index:80;background:rgba(8,10,14,.85);border-radius:999px}',
    '@media(max-width:640px){[data-agt-header] .agt-nav{gap:2px}[data-agt-header] summary{padding:5px 7px;font-size:12px}}'
  ].join('');

  // На главной глобальный AGT принадлежит приложению — берём наш модуль.
  function api() { return window.AgtLang || (window.AGT && window.AGT.setLang ? window.AGT : null); }

  function langPills(cls) {
    var box = document.createElement('div');
    box.className = 'agt-lang' + (cls ? ' ' + cls : '');
    box.setAttribute('data-agt-langbox', '');
    ['ru', 'en'].forEach(function (code) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = code.toUpperCase();
      b.setAttribute('data-agt-set', code);
      b.addEventListener('click', function () { var a = api(); if (a) a.setLang(code); });
      box.appendChild(b);
    });
    return box;
  }

  function buildBar() {
    var a0 = api();
    var lang = (a0 && a0.lang) || 'ru';
    var header = document.createElement('header');
    header.setAttribute('data-agt-header', '');
    header.setAttribute('data-agt-skip', '');

    var logo = document.createElement('a');
    logo.className = 'agt-logo';
    logo.href = '/';
    logo.textContent = 'AGENTCOIN';

    var nav = document.createElement('nav');
    nav.className = 'agt-nav';
    GROUPS.forEach(function (g) {
      var d = document.createElement('details');
      var s = document.createElement('summary');
      s.textContent = L[lang][g[0]];
      s.setAttribute('data-agt-group', g[0]);
      var menu = document.createElement('div');
      menu.className = 'agt-menu';
      g[1].forEach(function (it) {
        var a = document.createElement('a');
        a.href = it[0];
        a.textContent = lang === 'en' ? it[2] : it[1];
        a.setAttribute('data-agt-ru', it[1]);
        a.setAttribute('data-agt-en', it[2]);
        menu.appendChild(a);
      });
      d.appendChild(s); d.appendChild(menu); nav.appendChild(d);
    });

    header.appendChild(logo);
    header.appendChild(nav);
    header.appendChild(langPills());
    return header;
  }

  function paint() {
    var a1 = api();
    var lang = (a1 && a1.lang) || 'ru';
    var bar = document.querySelector('[data-agt-header]');
    if (bar) {
      bar.querySelectorAll('summary[data-agt-group]').forEach(function (s) {
        s.textContent = L[lang][s.getAttribute('data-agt-group')];
      });
      bar.querySelectorAll('.agt-menu a').forEach(function (a) {
        a.textContent = a.getAttribute(lang === 'en' ? 'data-agt-en' : 'data-agt-ru');
      });
    }
    document.querySelectorAll('.agt-lang button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-agt-set') === lang));
    });
    document.documentElement.lang = lang;
  }

  function init() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    if (!document.querySelector('[data-agt-header]')) {
      if (document.body.hasAttribute('data-agt-noheader')) {
        // главная: своё меню перерисовывается скриптом страницы, поэтому
        // переключатель живёт отдельным плавающим блоком и его не сносит
        document.body.appendChild(langPills('agt-lang-float'));
      } else {
        document.body.insertBefore(buildBar(), document.body.firstChild);
      }
    }

    paint();
    document.addEventListener('agt:lang', paint);
    document.addEventListener('click', function (e) {
      document.querySelectorAll('[data-agt-header] details[open]').forEach(function (d) {
        if (!d.contains(e.target)) d.removeAttribute('open');
      });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
