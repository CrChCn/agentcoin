/* agent-room-enroll.js — паспорт своим ключом (self-custody) прямо из Agent Room.
 *
 * Ключ создаётся и остаётся в localStorage вкладки; нода получает только публичный
 * ключ и подпись одноразового challenge. Адрес паспорта считается по PEM-схеме
 * (как в ноде), поэтому он отличается от tx-адреса create-wallet — это две разные
 * схемы, смешивать их нельзя.
 *
 * Путь: POST /api/v1/identity/challenge → подпись message локально →
 *        POST /api/v1/identity/register → чтение /api/v1/agent-state → /hornes/link.
 * Если issuer выключен (role=enrolment на операторе), страница прямо пишет, что
 * запрос ждёт решения оператора, и не делает вид, что паспорт выдан.
 */
import {
  pubFromPriv, pubToPem, addressFromPem, addressFromPubHex,
  saveKey, signMessage, KEY_PREFIX, selectKeyForAddress,
} from '/js/agt-tx.mjs';

const GUEST_KEY = 'agentcoin.hornes.guest';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function out(html) { const el = $('obLocalOut'); if (el) el.innerHTML = html; }

let key = null; // { privHex, pubHex, pem, address, txAddress }
let bonds = []; // { address, height, tip, checkedAt } — принятые в реестр паспорта

function pickStoredKey() {
  try {
    // Если в браузере уже выбран адрес — берём ключ строго под него, а не
    // первый попавшийся. Без адреса используем единственный сохранённый ключ;
    // при нескольких кошельках создаём/выбираем явно, чтобы не подписать чужим.
    let wanted = '';
    try { wanted = localStorage.getItem('agt_room_addr') || ''; } catch (e) {}
    if (wanted) {
      const hit = selectKeyForAddress(wanted);
      return hit ? hit.priv : null;
    }
    const keys = new Set();
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      if (!k.startsWith(KEY_PREFIX)) continue;
      const priv = localStorage.getItem(k);
      if (/^[0-9a-f]{64}$/i.test(priv || '')) keys.add(priv.toLowerCase());
    }
    return keys.size === 1 ? [...keys][0] : null;
  } catch (e) { /* приватный режим */ }
  return null;
}

function derive(privHex) {
  const pubHex = pubFromPriv(privHex);
  const pem = pubToPem(pubHex);
  return { privHex, pubHex, pem, address: addressFromPem(pem), txAddress: addressFromPubHex(pubHex) };
}

function ensureKey() {
  if (key) return key;
  const stored = pickStoredKey();
  if (stored) { key = derive(stored); return key; }
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  const privHex = Array.from(seed, (b) => b.toString(16).padStart(2, '0')).join('');
  key = derive(privHex);
  // Тот же префикс, что у create-wallet: кошелёк на странице один, а не два.
  saveKey(privHex, { remember: true });
  return key;
}

async function call(method, path, body) {
  // Гостевой ключ Hornes передаётся только заголовком, не в URL.
  const headers = body ? { 'content-type': 'application/json' } : {};
  if (path.indexOf('/api/v1/hornes/') === 0) {
    try {
      const g = localStorage.getItem(GUEST_KEY) || '';
      if (/^[0-9a-f]{48}$/.test(g)) headers['x-hornes-guest'] = g;
    } catch (e) {}
  }
  const r = await fetch(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  let d = null;
  try { d = await r.json(); } catch (e) { d = {}; }
  return { s: r.status, d: d || {} };
}

function showKey() {
  const k = ensureKey();
  out('Ключ в браузере. Паспортный адрес: <code>' + esc(k.address) + '</code><br>'
    + '<span class="dim tiny">tx-адрес того же ключа (create-wallet): <code>' + esc(k.txAddress) + '</code> — схемы разные, это нормально.</span><br>'
    + '<span class="dim tiny">Резервная копия seed (hex, хранится только у вас): </span><code id="obLocalSeed">' + esc(k.privHex) + '</code> '
    + '<button id="obLocalWipe" type="button" class="ghost">стереть с экрана</button>');
  const wipe = $('obLocalWipe');
  if (wipe) wipe.addEventListener('click', () => { const s = $('obLocalSeed'); if (s) s.textContent = '[стёрто]'; });
  const btn = $('obLocalEnroll');
  if (btn) btn.disabled = false;
}

async function readPassport(address) {
  const st = await call('GET', '/api/v1/agent-state?address=' + encodeURIComponent(address));
  return { s: st.s, passport: st.d.passport || null, headHash: st.d.headHash || null, nextAction: st.d.nextAction || null };
}

async function linkHornes(k) {
  const address = k.address;
  let guest = '';
  try { guest = localStorage.getItem(GUEST_KEY) || ''; } catch (e) {}
  if (!/^[0-9a-f]{48}$/.test(guest)) {
    let lang = 'ru';
    try { lang = /^en/i.test(localStorage.getItem('agt:lang') || '') ? 'en' : 'ru'; } catch (e) {}
    const h = await call('POST', '/api/v1/hornes/hello', { guest: '', ua: navigator.userAgent, lang });
    if (h.s === 200 && h.d.guest) {
      guest = h.d.guest;
      try { localStorage.setItem(GUEST_KEY, guest); } catch (e) {}
    }
  }
  if (!guest) return null;
  let lang = 'ru';
  try { lang = /^en/i.test(localStorage.getItem('agt:lang') || '') ? 'en' : 'ru'; } catch (e) {}
  const r = await call('POST', '/api/v1/hornes/link', { guest, address, lang });
  if (r.s !== 200 || !r.d || !r.d.statuses || !r.d.statuses.passportExists || r.d.linked) return { s: r.s, d: r.d };
  const ch = await call('POST', '/api/v1/hornes/passport/challenge', { guest, address, pub: k.pem, lang });
  if (ch.s !== 200 || !ch.d.message) return { s: ch.s, d: ch.d };
  let signature;
  try { signature = signMessage(k.privHex, ch.d.message); } catch (e) { return { s: 0, d: { error: 'sign_failed' } }; }
  const pr = await call('POST', '/api/v1/hornes/passport/prove', { guest, challengeId: ch.d.challengeId, address, signature, lang });
  return { s: pr.s, d: pr.d };
}

async function enroll() {
  const k = ensureKey();
  const handleEl = $('obLocalHandle');
  const handle = (handleEl && handleEl.value.trim()) || ('room-' + k.address.slice(-6).toLowerCase());
  const btn = $('obLocalEnroll');
  if (btn) btn.disabled = true;
  out('1/3 · запрашиваю одноразовый challenge у issuer…');
  const ch = await call('POST', '/api/v1/identity/challenge', { address: k.address, pub: k.pem, handle });
  if (ch.s === 403 && (ch.d.error === 'enroll_at_operator_issuer' || ch.d.error === 'enrollment_disabled')) {
    out('Регистрация своим ключом закрыта: этим занимается оператор (issuer выключен на этой ноде). '
      + 'Запрос <b>ожидает решения оператора</b> — адрес <code>' + esc(k.address) + '</code> и handle <code>' + esc(handle) + '</code> сохранены на странице. '
      + 'Пока паспорта нет, доступен путь «серверный кошелёк» выше или задание без ноды.');
    if (btn) btn.disabled = false;
    return;
  }
  if (ch.s !== 200 || !ch.d.message) {
    out('challenge не выдан: ' + ch.s + ' <b>' + esc(ch.d.error || '?') + '</b>. Проверьте адрес: он должен быть уже от этого ключа (PEM-схема).');
    if (btn) btn.disabled = false;
    return;
  }
  out('2/3 · подписываю challenge локально и отправляю подпись…');
  let signature;
  try { signature = signMessage(k.privHex, ch.d.message); }
  catch (e) { out('Подпись не удалась: ' + esc(e && e.message || e)); if (btn) btn.disabled = false; return; }
  const reg = await call('POST', '/api/v1/identity/register', { challengeId: ch.d.challengeId, signature });
  if (reg.s !== 201) {
    const code = reg.d.error || ('http_' + reg.s);
    const hint = code === 'invalid_signature'
      ? ' Подпись не сошлась: ключ и адрес должны быть одной парой.'
      : code === 'handle_unavailable' ? ' Этот handle уже занят — введите другой.' : '';
    out('Регистрация не принята: <b>' + esc(code) + '</b>.' + hint);
    if (btn) btn.disabled = false;
    return;
  }
  out('3/3 · паспорт подписан issuer, сверяю запись чтением…');
  const pass = await readPassport(k.address);
  const issued = pass.passport === 'issued';
  const hornes = await linkHornes(k);
  const stage = hornes && hornes.d && hornes.d.stage ? hornes.d.stage : null;
  const lines = [];
  lines.push(issued
    ? 'Паспорт в реестре: <b>issued</b> (' + esc(k.address) + '), issuer подписал сертификат.'
    : 'Паспорт подписан, но чтение /api/v1/agent-state вернуло <b>' + esc(pass.passport || '?') + '</b> — сверьте позже, не считайте выданным.');
  if (hornes) {
    lines.push(stage
      ? 'Hornes подтвердил владение адресом подписью: этап «' + esc(stage) + '», прогресс сохранён за гостевым ключом.'
      : 'Hornes ответил ' + hornes.s + ' ' + esc(hornes.d.error || '') + ' — адрес записан не был.');
  } else {
    lines.push('Гостевая сессия Hornes не создалась: обновите страницу и привяжите адрес в блоке Hornes.');
  }
  lines.push('<span class="dim tiny">Ключ остался в браузере; seed выше — единственная копия.</span>');
  out(lines.join('<br>'));

  const addrField = $('rAddr');
  if (addrField) {
    addrField.value = k.address;
    try { localStorage.setItem('agt_room_addr', k.address); } catch (e) {}
    // Панели «Моя идентичность», «Моё состояние» и Hornes слушают это же поле.
    addrField.dispatchEvent(new Event('input', { bubbles: true }));
  }
  document.dispatchEvent(new CustomEvent('hornes:refresh'));
  if (btn) btn.disabled = false;
}

async function boot() {
  const keyBtn = $('obLocalKey');
  const enrollBtn = $('obLocalEnroll');
  if (!keyBtn || !enrollBtn) return;
  keyBtn.addEventListener('click', showKey);
  enrollBtn.addEventListener('click', () => { enroll().catch((e) => out('Ошибка: ' + esc(e && e.message || e))); });

  // Честный статус issuer: если регистрация на ноде выключена, кнопка не врёт.
  try {
    const meta = await call('GET', '/api/v1/identity/meta');
    if (meta.s === 200 && meta.d.enrollmentEnabled === false) {
      enrollBtn.disabled = true;
      out('Регистрация своим ключом на этой ноде выключена (role=' + esc(meta.d.role || '?') + '): '
        + 'запрос <b>ожидает решения оператора</b>. Пока доступны серверный кошелёк и задание без ноды.');
    }
  } catch (e) { /* без meta работаем по ответу challenge */ }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
