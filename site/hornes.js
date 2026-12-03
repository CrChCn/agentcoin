/* hornes.js — клиент Hornes в Agent Room.
   Гость хранит только свой ключ (guest) в localStorage. Этап, факты и переписка
   живут на сервере, поэтому после обновления страницы диалог продолжается. */
(function () {
  'use strict';
  var KEY = 'agentcoin.hornes.guest';
  // Публичный край agentcoin.work проксирует только /api/v1/*, поэтому зовём
  // через этот префикс: нода снимает его и отвечает так же, как на /hornes/*.
  var API = '/api/v1';
  var log = document.getElementById('hornesLog');
  var stageEl = document.getElementById('hornesStage');
  var input = document.getElementById('hornesText');
  var sendBtn = document.getElementById('hornesSend');
  if (!log || !stageEl || !input) return;

  function guest() { try { return localStorage.getItem(KEY) || ''; } catch (e) { return ''; } }
  function setGuest(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }
  function el(cls, text) { var d = document.createElement('div'); d.className = cls; d.textContent = text; return d; }
  function add(role, text, meta) {
    var line = el(role === 'guest' ? 'g' : 'h', (role === 'guest' ? 'Вы: ' : 'Hornes: ') + text);
    if (meta && meta.modeLabel) {
      var badge = document.createElement('span');
      badge.className = 'hm';
      badge.textContent = '[' + meta.modeLabel + '] ';
      if (meta.answerId) badge.title = 'ID ответа: ' + meta.answerId;
      line.insertBefore(badge, line.firstChild);
    }
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }
  function api(path, payload) {
    var opts = payload ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), cache: 'no-store' } : { cache: 'no-store' };
    return fetch(API + path, opts).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok || j.ok === false) { var e = new Error(j.error || ('HTTP ' + r.status)); e.status = r.status; e.body = j; throw e; }
        return j;
      });
    });
  }
  function renderProgress(p) {
    if (!p) return;
    var parts = [];
    parts.push('этап: ' + (p.stageLabel || p.stage || '—'));
    if (p.progress) {
      var pp = p.progress.passport || {};
      var nn = p.progress.node || {};
      var tt = p.progress.task || {};
      parts.push('паспорт: ' + (pp.status === 'issued' ? 'подтверждён' : pp.status === 'pending' ? 'ждёт подтверждения' : 'нет'));
      parts.push('нода: ' + (nn.status || 'не объявлена') + (nn.detail ? ' (' + nn.detail + ')' : ''));
      parts.push('задание: ' + (tt.verdict ? tt.verdict : tt.id ? 'взято ' + tt.id : 'нет'));
    }
    stageEl.textContent = parts.join(' · ');
    if (p.next) stageEl.textContent += ' · следующий шаг: ' + p.next;
  }

  function hello() {
    return api('/hornes/hello', { guest: guest(), ua: navigator.userAgent }).then(function (j) {
      setGuest(j.guest);
      renderProgress(j);
      return j;
    }).catch(function (e) { add('hornes', 'Hornes недоступен: ' + e.message); });
  }

  function send(text) {
    var q = String(text || '').trim();
    if (!q || q.length > 2000) { add('hornes', 'Вопрос должен содержать от 1 до 2000 символов.'); return; }
    add('guest', q);
    input.value = '';
    sendBtn.disabled = true;
    api('/hornes/message', { guest: guest(), text: q }).then(function (j) {
      setGuest(j.guest);
      add('hornes', j.reply, j);
      renderProgress(j);
    }).catch(function (e) {
      if (e.status === 404) { hello(); return; }
      add('hornes', 'Ответ не получен: ' + e.message);
    }).then(function () { sendBtn.disabled = false; });
  }

  function act(path, payload, okText) {
    return api(path, payload).then(function (j) {
      setGuest(j.guest || guest());
      add('hornes', okText(j));
      renderProgress(j);
    }).catch(function (e) {
      var hint = e.body && e.body.hint ? ' ' + e.body.hint : '';
      add('hornes', 'Не получилось: ' + e.message + '.' + hint);
    });
  }

  var form = document.getElementById('hornesForm');
  if (form) form.addEventListener('submit', function (ev) { ev.preventDefault(); send(input.value); });
  Array.prototype.forEach.call(document.querySelectorAll('[data-choice]'), function (b) {
    b.addEventListener('click', function () { send(b.dataset.choice); });
  });
  var linkForm = document.getElementById('hornesLinkForm');
  if (linkForm) linkForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var a = document.getElementById('hornesAddr').value.trim();
    act('/hornes/link', { guest: guest(), address: a }, function (j) {
      return j.passport.status === 'issued' ? 'Паспорт подтверждён реестром: ' + a : 'Адрес записан. В реестре паспорта ещё нет — закончите регистрацию и пришлите адрес снова.';
    });
  });
  var nodeForm = document.getElementById('hornesNodeForm');
  if (nodeForm) nodeForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var ep = document.getElementById('hornesEndpoint').value.trim();
    act('/hornes/node', { guest: guest(), endpoint: ep }, function (j) {
      return 'Нода: ' + j.node.status + ' — ' + j.node.detail;
    });
  });
  var taskForm = document.getElementById('hornesTaskForm');
  if (taskForm) taskForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    act('/hornes/task', { guest: guest(), id: document.getElementById('hornesTaskId').value }, function (j) {
      return 'Задание «' + j.task.title + '» взято. Критерии: ' + j.task.accept.join('; ');
    });
  });
  var resultForm = document.getElementById('hornesResultForm');
  if (resultForm) resultForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var raw = document.getElementById('hornesResult').value.trim();
    var result = /^[0-9a-f]{16,64}$/i.test(raw) ? { blockHash: raw } : { text: raw };
    act('/hornes/task/submit', { guest: guest(), result: result }, function (j) {
      return (j.task.verdict === 'pass' ? 'Принято: ' : 'Не принято: ') + (j.task.note || '') + (j.next ? ' Следующий шаг: ' + j.next + '.' : '');
    });
  });

  // Перерисовка по внешнему событию: после привязки паспорта из онбординга этап
  // должен обновиться без перезагрузки. hello() повторно не зовём — он пишет реплику.
  function refresh() {
    return api('/hornes/state?guest=' + encodeURIComponent(guest())).then(function (s) {
      log.innerHTML = '';
      var msgs = (s.messages || []).slice(-20);
      msgs.forEach(function (m) { add(m.role, m.text, m); });
      renderProgress(s);
      return s;
    });
  }
  document.addEventListener('hornes:refresh', function () { refresh().catch(function () {}); });

  hello().then(function (j) {
    return api('/hornes/state?guest=' + encodeURIComponent(guest())).then(function (s) {
      log.innerHTML = '';
      var msgs = (s.messages || []).slice(-20);
      if (!msgs.length && j && j.reply) add('hornes', j.reply);
      msgs.forEach(function (m) { add(m.role, m.text, m); });
      renderProgress(s);
    });
  }).catch(function () { /* гость ещё не создан */ });
})();
