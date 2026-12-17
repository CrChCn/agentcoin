/* presence.js — мини-счётчик посетителей Agentcoin: кто онлайн, где и что смотрит.
   Отправляет heartbeat на /api/presence/beat и показывает маленький бейдж «N онлайн».
   Никаких личных данных не собирает: только страница, заголовок, время на сайте, тип клиента. */
(function () {
  'use strict';
  if (window.__agtPresence) return;
  window.__agtPresence = true;
  var API = '/api/presence';
  var KEY = 'agt:visitor';
  var id = '';
  try { id = sessionStorage.getItem(KEY) || ''; } catch (e) {}
  if (!id) {
    id = (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
    try { sessionStorage.setItem(KEY, id); } catch (e) {}
  }
  var t0 = Date.now();
  var lastSent = 0;
  var page = location.pathname || '/';
  var lastPath = page;

  function send(beacon) {
    var now = Date.now();
    if (!beacon && lastSent && now - lastSent < 2500) return;
    lastSent = now;
    page = location.pathname || '/';
    var body = JSON.stringify({
      id: id,
      page: page,
      title: (document.title || '').slice(0, 120),
      dwell: Math.round((now - t0) / 1000),
      ref: lastPath !== page ? lastPath : (document.referrer || ''),
      wd: navigator.webdriver === true
    });
    lastPath = page;
    try {
      if (beacon && navigator.sendBeacon) {
        if (navigator.sendBeacon(API + '/beat', new Blob([body], { type: 'application/json' }))) return;
      }
      fetch(API + '/beat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
    } catch (e) {}
  }
  send();
  setInterval(function () { send(); }, 15000);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') send(true); });
  window.addEventListener('pagehide', function () { send(true); });

  // Маленький бейдж внизу слева: «● N онлайн». Клик — страница /online.
  var badge = null;
  function render(s) {
    if (!s || !s.online) return;
    if (!badge) {
      if (!document.body) return;
      badge = document.createElement('a');
      badge.id = 'agtPresenceBadge';
      badge.href = '/online';
      badge.title = 'Кто сейчас на сайте';
      badge.style.cssText = 'position:fixed;left:10px;bottom:10px;z-index:9997;font:12px/1.2 system-ui,Segoe UI,Arial,sans-serif;color:#f5cf4d;background:rgba(11,15,20,.82);border:1px solid rgba(245,207,77,.38);border-radius:999px;padding:5px 10px;text-decoration:none;letter-spacing:.02em;backdrop-filter:blur(4px)';
      document.body.appendChild(badge);
    }
    var o = s.online;
    var parts = ['люди: ' + (o.human || 0), 'ИИ-агенты: ' + (o.agent || 0)];
    if (o.bot) parts.push('боты: ' + o.bot);
    badge.textContent = '● ' + o.total + ' онлайн';
    badge.title = 'Сейчас на сайте · ' + parts.join(' · ');
  }
  function refresh() {
    fetch(API + '/summary', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(render).catch(function () {});
  }
  refresh();
  setInterval(refresh, 15000);
})();
