/* hornes.js — клиент Hornes в Agent Room.
   Гость хранит только свой ключ (guest) в localStorage. Этап, факты и переписка
   живут на сервере, поэтому после обновления страницы диалог продолжается.
   Приветствие создаётся один раз при первом входе; повторный вход только
   восстанавливает состояние через GET /hornes/state. Язык сайта (agt:lang)
   передаётся в hello/message и сохраняется за гостевым ключом. */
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
  var lastProgress = null, lastNext = null, lastStageLabel = null;

  function siteLang() {
    try {
      var v = localStorage.getItem('agt:lang') || localStorage.getItem('agt-lang') || document.documentElement.lang || 'ru';
      return /^en/i.test(String(v)) ? 'en' : 'ru';
    } catch (e) { return 'ru'; }
  }
  var UI = {
    ru: {
      you: 'Вы: ', hornes: 'Hornes: ',
      stage: 'этап', passport: 'паспорт', node: 'нода', task: 'задание', next: 'следующий шаг',
      pIssued: 'подтверждён', pPending: 'ждёт подтверждения ключом', pNotFound: 'адрес найден, паспорта нет', pNone: 'нет',
      nNone: 'не объявлена', nNotAnnounced: 'не объявлена в реестре', nAnnounced: 'объявлена', nSyncing: 'синхронизируется', nSynced: 'синхронизирована',
      tNone: 'нет', tTaken: 'взято', tPass: 'принято', tFail: 'не принято', reward: 'учебное, 0 AGT',
      stages: { new: 'знакомство', passport: 'паспорт', node: 'подключение ноды', sync: 'синхронизация', task: 'первое задание', done: 'первое задание принято' },
      errUnavailable: 'Hornes недоступен: ', errSend: 'Ответ не получен: ', errLen: 'Вопрос должен содержать от 1 до 2000 символов.',
      errPassport: 'Сначала подтвердите паспорт своим ключом (блок «Паспорт своим ключом» ниже).',
      errKey: 'Локальный ключ не найден в этом браузере. Создайте его в блоке «Паспорт своим ключом» ниже — приватный ключ никуда не отправляется.',
      linkIssued: 'Паспорт подтверждён и привязан к сессии: ', linkFound: 'Адрес и паспорт найдены. Подписываю challenge ключом этого адреса…', linkProved: 'Владение подтверждено подписью, паспорт привязан: ', linkPending: 'Адрес найден, но паспорта в реестре нет — закончите регистрацию и пришлите адрес снова.',
      errKeyAddress: 'В этом браузере нет ключа именно для этого адреса. Другой кошелёк не используется — откройте кошелёк с этим адресом.', leafPending: 'Подпись адреса принята. Отправьте attestToken и подпись ключа leaf-ноды на /api/v1/hornes/node/attest.',
      broken: 'Не получилось: ', nodeOk: 'Нода подтверждена подписью. ', nodeStatus: 'Статус: ',
      taskTaken: 'Учебное задание взято (оплата 0 AGT). Критерии: ', taskAccepted: 'Принято: ', taskFailed: 'Не принято: ',
    },
    en: {
      you: 'You: ', hornes: 'Hornes: ',
      stage: 'stage', passport: 'passport', node: 'node', task: 'task', next: 'next step',
      pIssued: 'confirmed', pPending: 'awaiting key proof', pNotFound: 'address found, no passport', pNone: 'none',
      nNone: 'not announced', nNotAnnounced: 'not in registry', nAnnounced: 'announced', nSyncing: 'syncing', nSynced: 'synced',
      tNone: 'none', tTaken: 'assigned', tPass: 'accepted', tFail: 'not accepted', reward: 'training, 0 AGT',
      stages: { new: 'introduction', passport: 'passport', node: 'node setup', sync: 'sync', task: 'first task', done: 'first task accepted' },
      errUnavailable: 'Hornes is unavailable: ', errSend: 'No reply: ', errLen: 'The question must contain 1 to 2000 characters.',
      errPassport: 'Confirm the passport with your own key first (see the «Passport with your own key» block below).',
      errKey: 'No local key found in this browser. Create one in the «Passport with your own key» block below — the private key is never sent anywhere.',
      linkIssued: 'Passport confirmed and linked to this session: ', linkFound: 'Address and passport found. Signing the challenge with the key of this address…', linkProved: 'Ownership confirmed by signature, passport linked: ', linkPending: 'Address found, but the registry has no passport yet — finish registration and send the address again.',
      errKeyAddress: 'No key for this exact address exists in this browser. Another wallet is not used — open the wallet with this address.', leafPending: 'The address signature is accepted. Send attestToken and the leaf node key signature to /api/v1/hornes/node/attest.',
      broken: 'Failed: ', nodeOk: 'Node confirmed by signature. ', nodeStatus: 'Status: ',
      taskTaken: 'Training task assigned (reward 0 AGT). Criteria: ', taskAccepted: 'Accepted: ', taskFailed: 'Not accepted: ',
    },
  };
  function ui() { return UI[siteLang()]; }
  function guest() { try { return localStorage.getItem(KEY) || ''; } catch (e) { return ''; } }
  function setGuest(v) { try { if (v) localStorage.setItem(KEY, v); } catch (e) {} }
  function clearGuest() { try { localStorage.removeItem(KEY); } catch (e) {} }
  function el(cls, text) { var d = document.createElement('div'); d.className = cls; d.textContent = text; return d; }
  function modeText(meta) {
    var label = (meta && meta.modeLabel) || '';
    if (siteLang() === 'en') {
      if (label === 'сценарий') return 'scenario';
      if (label === 'запасной ответ') return 'fallback answer';
      if (label.indexOf('модель ') === 0) return 'model ' + label.slice(7);
    } else {
      if (label === 'scenario') return 'сценарий';
      if (label === 'fallback answer') return 'запасной ответ';
      if (label.indexOf('model ') === 0) return 'модель ' + label.slice(6);
    }
    return label;
  }
  function add(role, text, meta) {
    var u = ui();
    var line = el(role === 'guest' ? 'g' : 'h', (role === 'guest' ? u.you : u.hornes) + text);
    var mt = modeText(meta);
    if (mt) {
      var badge = document.createElement('span');
      badge.className = 'hm';
      badge.textContent = '[' + mt + '] ';
      if (meta && meta.answerId) badge.title = 'ID: ' + meta.answerId;
      line.insertBefore(badge, line.firstChild);
    }
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }
  function api(path, payload) {
    // Гостевой ключ едет только в заголовке: в URL его больше не передаём.
    var headers = {};
    var g = guest();
    if (g) headers['x-hornes-guest'] = g;
    if (payload) headers['content-type'] = 'application/json';
    var opts = { headers: headers, cache: 'no-store', credentials: 'same-origin' };
    if (payload) { opts.method = 'POST'; opts.body = JSON.stringify(payload); }
    return fetch(API + path, opts).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok || j.ok === false) { var e = new Error(j.error || ('HTTP ' + r.status)); e.status = r.status; e.body = j; throw e; }
        return j;
      });
    });
  }
  function nodeStatus(s) {
    var u = ui();
    return { none: u.nNone, not_announced: u.nNotAnnounced, announced: u.nAnnounced, syncing: u.nSyncing, synced: u.nSynced }[s] || (s || u.nNone);
  }
  function renderProgress(s) {
    if (!s) return;
    var u = ui();
    if (s.progress) lastProgress = s.progress;
    if (s.next) lastNext = s.next;
    if (s.stageLabel) lastStageLabel = s.stageLabel;
    var p = lastProgress || {};
    var pp = p.passport || {}, nn = p.node || {}, tt = p.task || {};
    var parts = [];
    var stage = s.stage || '';
    parts.push(u.stage + ': ' + (s.stageLabel || lastStageLabel || u.stages[stage] || stage || '—'));
    if (s.progress) {
      parts.push(u.passport + ': ' + (pp.status === 'issued' ? u.pIssued : pp.status === 'pending' ? u.pPending : pp.status === 'not_found' ? u.pNotFound : u.pNone));
      parts.push(u.node + ': ' + nodeStatus(nn.status) + (nn.detail ? ' (' + nn.detail + ')' : ''));
      var ttxt = tt.verdict ? (tt.verdict === 'pass' ? u.tPass : u.tFail) : tt.id ? u.tTaken + ' ' + tt.id : u.tNone;
      if (tt.id) ttxt += ' · ' + u.reward;
      parts.push(u.task + ': ' + ttxt);
    }
    if (s.next || lastNext) parts.push(u.next + ': ' + (s.next || lastNext));
    stageEl.textContent = parts.join(' · ');
  }
  function fillTasks(tasks) {
    var sel = document.getElementById('hornesTaskId');
    if (!sel || !Array.isArray(tasks) || !tasks.length) return;
    var current = sel.value;
    sel.innerHTML = '';
    tasks.forEach(function (t) {
      var o = document.createElement('option');
      o.value = t.id;
      o.textContent = (t.title || t.id) + ' — ' + ui().reward;
      sel.appendChild(o);
    });
    if (current) sel.value = current;
  }
  function showState(s) {
    log.innerHTML = '';
    var msgs = (s.messages || []).slice(-20);
    msgs.forEach(function (m) { add(m.role, m.text, m); });
    renderProgress(s);
    if (s.tasks) fillTasks(s.tasks);
  }
  function showError(e) { add('hornes', ui().errUnavailable + (e && e.message ? e.message : e)); }
  function loadState() {
    var g = guest();
    if (!g) return Promise.reject({ status: 404, message: 'no_guest' });
    return api('/hornes/state?lang=' + encodeURIComponent(siteLang())).then(function (s) { showState(s); return s; });
  }
  function createSession() {
    var lang = siteLang();
    return api('/hornes/hello', { guest: '', ua: navigator.userAgent, lang: lang }).then(function (j) {
      setGuest(j.guest);
      return api('/hornes/state?lang=' + encodeURIComponent(lang)).then(function (s) {
        showState(s);
        if (!(s.messages || []).length && j.reply) add('hornes', j.reply, j);
        return s;
      }).catch(function () {
        log.innerHTML = '';
        if (j.reply) add('hornes', j.reply, j);
        renderProgress(j);
        return j;
      });
    });
  }
  function boot() {
    // Повторное открытие страницы не зовёт hello: сессия восстанавливается чтением.
    if (!guest()) { return createSession().catch(showError); }
    return loadState().catch(function (e) {
      if (e && e.status === 404) { clearGuest(); return createSession().catch(showError); }
      showError(e);
    });
  }
  function send(text, retried) {
    var u = ui();
    var q = String(text || '').trim();
    if (!q || q.length > 2000) { add('hornes', u.errLen); return; }
    add('guest', q);
    input.value = '';
    sendBtn.disabled = true;
    api('/hornes/message', { guest: guest(), text: q, lang: siteLang() }).then(function (j) {
      setGuest(j.guest);
      add('hornes', j.reply, j);
      renderProgress(j);
    }).catch(function (e) {
      if (e.status === 404 && !retried) {
        // Сессия потеряна (например, истёк срок) — создаём один раз и повторяем.
        clearGuest();
        return createSession().then(function () { return send(q, true); }).catch(function () { showError(e); });
      }
      if (e.status === 429) { add('hornes', ui().broken + (e.body && e.body.hint ? e.body.hint : e.message)); return; }
      add('hornes', u.errSend + e.message);
    }).then(function () { sendBtn.disabled = false; });
  }
  function act(path, payload, okText) {
    return api(path, payload).then(function (j) {
      setGuest(j.guest || guest());
      add('hornes', okText(j));
      renderProgress(j);
      return j;
    }).catch(function (e) {
      var hint = e.body && e.body.hint ? ' ' + e.body.hint : '';
      add('hornes', ui().broken + e.message + '.' + hint);
    });
  }

  var form = document.getElementById('hornesForm');
  if (form) form.addEventListener('submit', function (ev) { ev.preventDefault(); send(input.value); });
  Array.prototype.forEach.call(document.querySelectorAll('[data-choice]'), function (b) {
    b.addEventListener('click', function () { send(b.dataset.choice); });
  });
  function provePassport(address, lang) {
    return import('/js/agt-tx.mjs').then(function (mod) {
      var key = mod.selectKeyForAddress(address);
      if (!key) { var err = new Error(ui().errKeyAddress); err.noKey = true; throw err; }
      return api('/hornes/passport/challenge', { guest: guest(), address: address, pub: key.pub, lang: lang }).then(function (ch) {
        var sig = mod.signMessage(key.priv, ch.message);
        return api('/hornes/passport/prove', { guest: guest(), challengeId: ch.challengeId, address: address, signature: sig, lang: lang });
      });
    });
  }
  var linkForm = document.getElementById('hornesLinkForm');
  if (linkForm) linkForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var a = document.getElementById('hornesAddr').value.trim();
    var u = ui();
    if (linkForm.disabled) return;
    api('/hornes/link', { guest: guest(), address: a, lang: siteLang() }).then(function (j) {
      setGuest(j.guest || guest());
      if (j.linked && j.passport && j.passport.status === 'issued') {
        add('hornes', u.linkIssued + a); renderProgress(j); return;
      }
      if (!j.statuses || !j.statuses.passportExists) {
        add('hornes', u.linkPending); renderProgress(j); return;
      }
      add('hornes', u.linkFound);
      return provePassport(a, siteLang()).then(function (pr) {
        setGuest(pr.guest || guest());
        add('hornes', u.linkProved + a);
        renderProgress(pr);
      }).catch(function (e) {
        if (e && e.noKey) { add('hornes', u.errKeyAddress); return; }
        var hint = e.body && e.body.hint ? ' ' + e.body.hint : '';
        add('hornes', u.broken + (e.message || e) + '.' + hint);
      });
    }).catch(function (e) {
      var hint = e.body && e.body.hint ? ' ' + e.body.hint : '';
      add('hornes', u.broken + (e.message || e) + '.' + hint);
    }).then(function () { linkForm.disabled = false; });
  });
  var nodeForm = document.getElementById('hornesNodeForm');
  if (nodeForm) nodeForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var endpoint = document.getElementById('hornesEndpoint').value.trim();
    if (!endpoint) return;
    var u = ui();
    var pp = lastProgress && lastProgress.passport;
    if (!pp || pp.status !== 'issued' || !pp.address || !pp.ownershipConfirmed) { add('hornes', u.errPassport); return; }
    var leaf = endpoint.toLowerCase() === 'leaf';
    import('/js/agt-tx.mjs').then(function (mod) {
      // Ключ выбирается строго под адрес паспорта; перед подписью адрес
      // повторно сверяется с публичным ключом внутри selectKeyForAddress.
      var key = mod.selectKeyForAddress(pp.address);
      if (!key) { var err = new Error(u.errKeyAddress); err.noKey = true; throw err; }
      var challengeInput = { guest: guest(), address: pp.address, pub: key.pub, lang: siteLang() };
      if (leaf) challengeInput.leaf = true; else challengeInput.endpoint = endpoint;
      return api('/hornes/node/challenge', challengeInput).then(function (ch) {
        var sig = mod.signMessage(key.priv, ch.message);
        var proveInput = { guest: guest(), challengeId: ch.challengeId, signature: sig, lang: siteLang() };
        if (!leaf) proveInput.endpoint = endpoint;
        return api('/hornes/node/prove', proveInput);
      }).then(function (j) {
        setGuest(j.guest || guest());
        if (j.pending && j.attestToken) {
          add('hornes', u.leafPending + ' ' + j.attestToken);
          return;
        }
        add('hornes', u.nodeOk + u.nodeStatus + nodeStatus(j.node && j.node.status) + (j.node && j.node.detail ? ' (' + j.node.detail + ')' : ''));
        renderProgress(j);
      });
    }).catch(function (e) {
      if (e && e.noKey) { add('hornes', ui().errKeyAddress); return; }
      var hint = e.body && e.body.hint ? ' ' + e.body.hint : '';
      add('hornes', ui().broken + (e.message || e) + '.' + hint);
    });
  });
  function reloadForLang() {
    if (!guest()) return;
    loadState().catch(function () { /* язык применится при следующем запросе */ });
  }
  window.addEventListener('storage', function (e) { if (e && (e.key === 'agt:lang' || e.key === 'agt-lang')) reloadForLang(); });
  document.addEventListener('hornes:lang', reloadForLang);
  var taskForm = document.getElementById('hornesTaskForm');
  if (taskForm) taskForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var id = document.getElementById('hornesTaskId').value;
    act('/hornes/task', { guest: guest(), id: id, lang: siteLang() }, function (j) {
      var t = (j && j.task) || {};
      return ui().taskTaken + (t.accept || []).join('; ');
    });
  });
  var resultForm = document.getElementById('hornesResultForm');
  if (resultForm) resultForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var raw = document.getElementById('hornesResult').value.trim();
    var result = /^[0-9a-f]{16,64}$/i.test(raw) ? { blockHash: raw } : { text: raw };
    act('/hornes/task/submit', { guest: guest(), result: result, lang: siteLang() }, function (j) {
      var note = (j.task && j.task.note) || '';
      var head = j.task && j.task.verdict === 'pass' ? ui().taskAccepted : ui().taskFailed;
      return head + note + (j.next ? '. ' + j.next : '');
    });
  });

  // Смена языка сайта: сервер сохраняет язык за гостевым ключом (hello без новой
  // реплики), затем перечитываем состояние — подписи и следующий шаг на новом языке.
  document.addEventListener('agt:lang', function () {
    var g = guest();
    if (!g) { if (lastProgress) renderProgress({ progress: lastProgress, next: lastNext }); return; }
    var lang = siteLang();
    api('/hornes/hello', { guest: g, ua: navigator.userAgent, lang: lang }).then(function () {
      return loadState();
    }).catch(function () { renderProgress({ progress: lastProgress, next: lastNext }); });
  });

  // Обновление после привязки паспорта из онбординга: без повторного приветствия.
  document.addEventListener('hornes:refresh', function () {
    if (guest()) loadState().catch(function () {});
  });

  boot();
})();
