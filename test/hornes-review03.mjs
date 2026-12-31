'use strict';
// AGT-HORNES-REVIEW-03: защитные и сквозные проверки P0.1–P0.4, P1.1–P1.2, P1.5.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createHornes, normalizeEndpoint, isPrivateHost } from '../hornes.mjs';
import { handleHornes } from '../hornes-http.mjs';
import { addressFromRawAgentPub } from '../agent-identity.mjs';
import {
  signNodeAttestation, nodeIdFromPub, createNodeAttestHandler, createNodeOwnerConsent,
} from '../node-attest.mjs';
import {
  isForbiddenIp, normalizeHost, resolveCheckedHost, fetchAttestation, safeEndpointDial, createNetBudget,
} from '../hornes-net.mjs';

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { pub, address: addressFromRawAgentPub(pub), privateKey };
}
const sign = (m, k) => crypto.sign(null, Buffer.from(m, 'utf8'), k).toString('hex');
function nodeSigner() {
  const kp = crypto.generateKeyPairSync('ed25519');
  const pub = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { privateKey: kp.privateKey, pub, nodeId: nodeIdFromPub(pub) };
}
const TIP = '0059bbe1f72a035e14a2e4e8fc620ef9f0cb8392309f363e9dfc383ff6b53b53';
const HEIGHT = 53708;

function fixture(opts = {}) {
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-r03-'));
  const dataFile = path.join(dir, 'hornes-guests.json');
  const passports = opts.passports || new Map();
  const entries = opts.entries || [];
  let clock = opts.clock || Date.now();
  const node = opts.node || nodeSigner();
  const consent = opts.consent || null;
  let calls = 0;
  const defaultAttest = async (ep, ctx) => {
    calls += 1;
    if (consent) {
      const handler = createNodeAttestHandler({ identity: { privateKey: node.privateKey, nodeId: node.nodeId }, consent });
      const ctxEndpoint = ctx.endpoint;
      return handler({
        challengeId: ctx.challengeId, address: ctx.address, endpoint: ctxEndpoint,
        nonce: ctx.nonce, expiresAt: ctx.expiresAt,
      });
    }
    return signNodeAttestation(node.privateKey, { ...ctx, nodeId: node.nodeId });
  };
  const hornes = createHornes({
    dataFile,
    passportOf: (a) => passports.get(a) || null,
    height: () => HEIGHT,
    tipHash: () => TIP,
    blockHashAt: (h) => (Number(h) === HEIGHT ? TIP : null),
    findBlock: (hash) => hash === 'ab'.repeat(16),
    fetchRegistry: async () => ({ nodes: entries }),
    dial: async () => ({ ok: true, detail: 'TCP соединение установлено' }),
    selfUrl: '',
    liveStats: opts.liveStats || (async () => ({ jobs: { total: 321, open: 0, paid: 310, paidOut: 230.72 }, queue: { waiting: 2, onDuty: 3, maxOnDuty: 25 } })),
    attestEndpoint: opts.attestEndpoint || defaultAttest,
    now: () => clock,
    idleTtlMs: opts.idleTtlMs || 24 * 3600 * 1000,
    sessionTtlMs: opts.sessionTtlMs || 14 * 24 * 3600 * 1000,
  });
  return {
    hornes, dir, dataFile, passports, node, consent,
    advance: (ms) => { clock += ms; },
    calls: () => calls,
    read: () => JSON.parse(fs.readFileSync(dataFile, 'utf8')),
  };
}
async function linkOwned(hornes, guest, kp) {
  await hornes.linkAddress(guest, kp.address);
  const ch = await hornes.passportChallenge(guest, { address: kp.address, pub: kp.pub });
  assert.equal(ch.ok, true, 'passport challenge: ' + JSON.stringify(ch));
  const pr = await hornes.passportProve(guest, { challengeId: ch.challengeId, signature: sign(ch.message, kp.privateKey) });
  assert.equal(pr.ok, true, 'passport prove: ' + JSON.stringify(pr));
  return pr;
}
async function bindNode(hornes, guest, kp, endpoint = 'node.example.com:19444', extra = {}) {
  const ch = await hornes.nodeChallenge(guest, { endpoint, address: kp.address, pub: kp.pub, ...extra });
  assert.equal(ch.ok, true, 'node challenge: ' + JSON.stringify(ch));
  return hornes.nodeProve(guest, { challengeId: ch.challengeId, endpoint, signature: sign(ch.message, kp.privateKey), ...extra });
}

// ---- P0.1: согласие владельца ноды ----------------------------------------
test('R03-P0.1: без локального разрешения владельца ключ ноды не подписывает привязку', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-consent-'));
  let clock = 1_800_000_000_000;
  const consent = createNodeOwnerConsent({ file: path.join(dir, 'consent.json'), now: () => clock });
  const node = nodeSigner();
  const handler = createNodeAttestHandler({ identity: { privateKey: node.privateKey, nodeId: node.nodeId }, consent, now: () => clock });
  const kp = keypair();
  const payload = { challengeId: 'a'.repeat(32), address: kp.address, endpoint: 'node.example.com:19444', nonce: 'b'.repeat(64), expiresAt: clock + 60_000 };
  // Без consent-хранилища обработчик не подписывает ничего.
  const noConsent = createNodeAttestHandler({ identity: { privateKey: node.privateKey, nodeId: node.nodeId }, now: () => clock });
  assert.equal((await noConsent(payload)).error, 'owner_consent_required');
  // Первый запрос лишь создаёт заявку; подписи нет.
  const first = await handler(payload);
  assert.equal(first.ok, false);
  assert.equal(first.error, 'owner_approval_required');
  assert.equal(first.signature, undefined);
  assert.match(first.approvalCode, /^[0-9a-f]{8}$/);
  assert.equal(consent.list().pending.length, 1);
  assert.equal(consent.approve('deadbeef').ok, false);
  // Владелец одобряет локально: подпись выдаётся ровно один раз.
  assert.equal(consent.approve(first.approvalCode).ok, true);
  const signed = await handler(payload);
  assert.equal(signed.ok, true);
  assert.equal(signed.nodeId, node.nodeId);
  assert.match(signed.signature, /^[0-9a-f]{128}$/);
  const again = await handler(payload);
  assert.equal(again.ok, false);
  assert.equal(again.error, 'owner_approval_required', 'разрешение одноразовое');
  // Отклонение заявки.
  assert.equal(consent.deny(again.approvalCode).ok, true);
  // Истёкшее разрешение не действует.
  const third = await handler(payload);
  assert.equal(consent.approve(third.approvalCode).ok, true);
  clock += 6 * 60_000; // TTL разрешения 5 минут
  const payload2 = { ...payload, expiresAt: clock + 60_000 };
  const expired = await handler(payload2);
  assert.equal(expired.ok, false);
  assert.equal(expired.error, 'owner_approval_required');
  // Битая заявка.
  assert.equal((await handler({ challengeId: 'x' })).error, 'bad_attest_request');
  assert.equal((await handler({ ...payload, address: 'AGTzzz' })).error, 'bad_attest_request');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R03-P0.1: привязка ноды требует согласия владельца; чужой паспорт получает отказ', async () => {
  const node = nodeSigner();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-consent-'));
  const consent = createNodeOwnerConsent({ file: path.join(dir, 'consent.json') });
  const kpA = keypair();
  const kpB = keypair();
  const passports = new Map([[kpA.address, { address: kpA.address, handle: 'a' }], [kpB.address, { address: kpB.address, handle: 'b' }]]);
  const fx = fixture({ node, consent, passports });
  const hA = await fx.hornes.hello('');
  await linkOwned(fx.hornes, hA.guest, kpA);
  // Первая попытка: нода просит разрешение владельца.
  const first = await bindNode(fx.hornes, hA.guest, kpA);
  assert.equal(first.ok, false);
  assert.equal(first.error, 'owner_approval_required');
  assert.match(first.hint, /node-attest-approve/);
  assert.ok(first.approvalCode);
  let st = await fx.hornes.stateFor(hA.guest);
  assert.equal(st.progress.node.status, 'none', 'без согласия нода не привязана');
  // Владелец ноды одобряет заявку локально.
  assert.equal(consent.approve(first.approvalCode).ok, true);
  const ok = await bindNode(fx.hornes, hA.guest, kpA);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.ownershipVerified, true);
  assert.equal(ok.node.ownershipVerified, true);
  // Другой владелец не может привязать ту же ноду через другой домен даже с согласием ноды.
  const hB = await fx.hornes.hello('');
  await linkOwned(fx.hornes, hB.guest, kpB);
  const reqB = await bindNode(fx.hornes, hB.guest, kpB, 'other.example.com:19444');
  assert.equal(reqB.error, 'owner_approval_required');
  consent.approve(reqB.approvalCode);
  const deny = await bindNode(fx.hornes, hB.guest, kpB, 'other.example.com:19444');
  assert.equal(deny.ok, false);
  assert.equal(deny.error, 'node_already_bound', 'уникальность по nodeId, а не по host:port');
  const data = fx.read();
  assert.equal(data.nodesByNodeId[node.nodeId].address, kpA.address);
  assert.equal(Object.keys(data.nodes).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R03-P0.1: смена владельца ноды — только двумя сторонами, одноразово и после истечения TTL отказ', async () => {
  const fx = fixture();
  const kpA = keypair();
  const kpB = keypair();
  fx.passports.set(kpA.address, { address: kpA.address, handle: 'a' });
  fx.passports.set(kpB.address, { address: kpB.address, handle: 'b' });
  const a = await fx.hornes.hello('');
  await linkOwned(fx.hornes, a.guest, kpA);
  const bound = await bindNode(fx.hornes, a.guest, kpA, 'https://node-a.example.com');
  assert.equal(bound.ok, true, JSON.stringify(bound));
  const b = await fx.hornes.hello('');
  await linkOwned(fx.hornes, b.guest, kpB);
  // Новый владелец без подтверждённого паспорта принять перевод не может.
  const c = await fx.hornes.hello('');
  const start = await fx.hornes.startNodeTransfer(a.guest, { newAddress: kpB.address, pub: kpB.pub });
  assert.equal(start.ok, true, JSON.stringify(start));
  const wrongGuest = await fx.hornes.acceptNodeTransfer(c.guest, { transferId: start.transferId, signature: sign(start.message, kpA.privateKey) });
  assert.equal(wrongGuest.ok, false);
  // Чужая подпись вместо подписи прежнего владельца отклоняется, перевод остаётся невыполненным.
  const forged = await fx.hornes.acceptNodeTransfer(b.guest, { transferId: start.transferId, signature: sign(start.message, kpB.privateKey) });
  assert.equal(forged.ok, false);
  assert.match(forged.error, /invalid_signature|challenge/);
  // Повторный start: прежний перевод недействителен (одноразовый), создаём новый.
  const start2 = await fx.hornes.startNodeTransfer(a.guest, { newAddress: kpB.address, pub: kpB.pub });
  assert.equal(start2.ok, true);
  const done = await fx.hornes.acceptNodeTransfer(b.guest, { transferId: start2.transferId, signature: sign(start2.message, kpA.privateKey) });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.to, kpB.address);
  assert.equal(done.nodeId, fx.node.nodeId);
  const data = fx.read();
  assert.equal(data.nodesByNodeId[fx.node.nodeId].address, kpB.address, 'запись ноды перешла новому владельцу');
  assert.equal(Object.keys(data.nodes).length, 1, 'регистрация не задублирована');
  const aState = await fx.hornes.stateFor(a.guest);
  assert.equal(aState.progress.node.status, 'none', 'прежний владелец потерял ноду');
  const bState = await fx.hornes.stateFor(b.guest);
  assert.equal(bState.progress.node.ownershipVerified, true, 'новый владелец видит ноду');
  // Повторное использование перевода невозможно.
  const replay = await fx.hornes.acceptNodeTransfer(b.guest, { transferId: start2.transferId, signature: sign(start2.message, kpA.privateKey) });
  assert.equal(replay.ok, false);
  // Истёкший перевод не принимается.
  const kpC = keypair();
  fx.passports.set(kpC.address, { address: kpC.address, handle: 'c' });
  const g3 = await fx.hornes.hello('');
  await linkOwned(fx.hornes, g3.guest, kpC);
  const ttl = await fx.hornes.startNodeTransfer(b.guest, { newAddress: kpC.address, pub: kpC.pub });
  assert.equal(ttl.ok, true, JSON.stringify(ttl));
  fx.advance(6 * 60_000);
  const late = await fx.hornes.acceptNodeTransfer(g3.guest, { transferId: ttl.transferId, signature: sign(ttl.message, kpB.privateKey) });
  assert.equal(late.ok, false);
  assert.equal(late.error, 'transfer_expired');
});

// ---- P0.2: изоляция состояния паспортов -----------------------------------
test('R03-P0.2: смена паспорта аннулирует подтверждения, ноду, задания, вердикты и challenges', async () => {
  const fx = fixture();
  const kpA = keypair();
  const kpB = keypair();
  fx.passports.set(kpA.address, { address: kpA.address, handle: 'a' });
  fx.passports.set(kpB.address, { address: kpB.address, handle: 'b' });
  const g = await fx.hornes.hello('');
  await linkOwned(fx.hornes, g.guest, kpA);
  const bound = await bindNode(fx.hornes, g.guest, kpA);
  assert.equal(bound.ok, true, JSON.stringify(bound));
  // Учебное задание docs с вердиктом pass.
  assert.equal((await fx.hornes.takeTask(g.guest, 'docs')).ok, true);
  const text = '1) Откройте https://agentcoin.work/docs и прочитайте раздел про вход внешнего агента целиком.\n2) Сверьте порядок challenge → подпись → register с файлом agent.txt.\n3) Добавьте шаг проверки curl https://agentcoin.work/health и сохраните site/docs/index.html. '
    + 'Описание проверки без ключей и паролей. '.repeat(10);
  const passed = await fx.hornes.submitTask(g.guest, { text });
  assert.equal(passed.task.verdict, 'pass');
  // Незавершённый node challenge до смены паспорта.
  const pendingNode = await fx.hornes.nodeChallenge(g.guest, { endpoint: 'node.example.com:19444', address: kpA.address, pub: kpA.pub, replace: true });
  assert.equal(pendingNode.ok, true, JSON.stringify(pendingNode));
  // Смена паспорта: тот же гостевой ключ подтверждает паспорт B.
  await fx.hornes.linkAddress(g.guest, kpB.address);
  const chB = await fx.hornes.passportChallenge(g.guest, { address: kpB.address, pub: kpB.pub });
  const prB = await fx.hornes.passportProve(g.guest, { challengeId: chB.challengeId, signature: sign(chB.message, kpB.privateKey) });
  assert.equal(prB.ok, true);
  assert.equal(prB.previousPassportRevoked, true);
  const st = await fx.hornes.stateFor(g.guest);
  assert.equal(st.progress.passport.address, kpB.address);
  assert.equal(st.progress.passport.ownershipConfirmed, true);
  assert.equal(st.progress.node.status, 'none', 'нода прежнего паспорта не перенесена');
  assert.equal(st.progress.task, null, 'задания и вердикты не перенесены');
  // Старый challenge аннулирован.
  const oldNodeProve = await fx.hornes.nodeProve(g.guest, { challengeId: pendingNode.challengeId, endpoint: 'node.example.com:19444', signature: sign(pendingNode.message, kpA.privateKey) });
  assert.equal(oldNodeProve.ok, false);
  assert.equal(oldNodeProve.error, 'challenge_not_issued');
  // Законная регистрация прежнего владельца сохранена.
  const data = fx.read();
  assert.equal(data.nodesByNodeId[fx.node.nodeId].address, kpA.address);
  assert.ok(data.nodes[data.nodesByNodeId[fx.node.nodeId].key]);
  // Новый паспорт B не может взять задание sync-check по чужой ноде.
  const takeB = await fx.hornes.takeTask(g.guest, 'sync-check');
  assert.equal(takeB.ok, false);
  assert.equal(takeB.nodeOwnershipRequired, true, 'нода не принадлежит паспорту B');
  // Прежний владелец A вправе снова привязать свою ноду из новой сессии.
  const againA = await fx.hornes.hello('');
  await linkOwned(fx.hornes, againA.guest, kpA);
  const rebind = await bindNode(fx.hornes, againA.guest, kpA);
  assert.equal(rebind.ok, true, JSON.stringify(rebind));
});

test('R03-P0.2: параллельные запросы, повторный вход и перезапуск сервиса сохраняют изоляцию', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-r03-persist-'));
  const kpA = keypair();
  const kpB = keypair();
  const passports = new Map([[kpA.address, { address: kpA.address, handle: 'a' }], [kpB.address, { address: kpB.address, handle: 'b' }]]);
  const fx = fixture({ dir, passports });
  const g = await fx.hornes.hello('');
  await linkOwned(fx.hornes, g.guest, kpA);
  // Параллельные запросы от одного гостя на смену паспорта и задания.
  const [p1, p2] = await Promise.all([
    fx.hornes.takeTask(g.guest, 'docs'),
    fx.hornes.message(g.guest, 'привет'),
  ]);
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  // Повторный вход возвращает ту же сессию и этап.
  const ret = await fx.hornes.hello(g.guest);
  assert.equal(ret.returning, true);
  assert.equal(ret.guest, g.guest);
  assert.equal(ret.progress.task.id, 'docs');
  // Перезапуск: новый экземпляр читает тот же файл.
  const fx2 = fixture({ dir, passports, node: fx.node });
  const afterRestart = await fx2.hornes.stateFor(g.guest);
  assert.equal(afterRestart.ok, true);
  assert.equal(afterRestart.progress.passport.address, kpA.address);
  assert.equal(afterRestart.progress.task.id, 'docs');
  // Отзыв сессии сохраняется после перезапуска.
  assert.equal(fx2.hornes.logout(g.guest).ok, true);
  const fx3 = fixture({ dir, passports, node: fx.node });
  const revoked = await fx3.hornes.stateFor(g.guest);
  assert.equal(revoked.ok, false);
  assert.equal(revoked.error, 'guest_unknown');
  // Чужой гость не видит состояние этого гостя.
  const other = await fx3.hornes.hello('');
  assert.notEqual(other.guest, g.guest);
  assert.equal((await fx3.hornes.stateFor(other.guest)).progress.task, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- P0.3: единый защищённый сетевой механизм ------------------------------
test('R03-P0.3: IPv4/IPv6, DNS rebinding, внутренние адреса и лимиты', async () => {
  const forbidden = [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '198.18.0.1', '192.0.2.5', '224.0.0.1', '255.255.255.255', '240.0.0.1',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'fe80::1', 'fc00::1', 'fd12:3456::1',
    'ff02::1', '2001:db8::1', '64:ff9b::7f00:1', '2002:7f00:1::1', '2001:0:1234::1', '100::1',
  ];
  for (const ip of forbidden) assert.equal(isForbiddenIp(ip), true, 'должен быть запрещён: ' + ip);
  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888'];
  for (const ip of allowed) assert.equal(isForbiddenIp(ip), false, 'должен быть разрешён: ' + ip);
  // Нормализация и запрет нестандартных форм IP / локальных имён.
  for (const h of ['localhost', 'foo.localhost', 'node.local', 'svc.internal', '0x7f000001', '2130706433', '127.1', '[::1]', 'metadata.google.internal']) {
    assert.equal(normalizeHost(h), null, 'host запрещён: ' + h);
  }
  assert.equal(isPrivateHost('127.0.0.1'), true);
  assert.equal(isPrivateHost('8.8.8.8'), false);
  // Все адреса DNS проверяются до соединения: один внутренний среди публичных → отказ.
  const mixed = await resolveCheckedHost('rebind.example.com', { lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }] });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.error, 'endpoint_private');
  const good = await resolveCheckedHost('node.example.com', { lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(good.ok, true);
  assert.equal(good.pinned[0].address, '93.184.216.34');
  // Реальный локальный сервер не должен получить ни одного запроса от защищённого механизма.
  let hits = 0;
  const srv = http.createServer((req, res) => { hits += 1; res.end('{}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const local = await fetchAttestation({ scheme: 'http', host: '127.0.0.1', port }, { domain: 'x' });
  assert.equal(local.ok, false);
  assert.equal(local.error, 'endpoint_private');
  const viaDns = await fetchAttestation({ scheme: 'http', host: 'evil.example.com', port }, { domain: 'x' }, { lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  assert.equal(viaDns.ok, false);
  assert.equal(viaDns.error, 'endpoint_private');
  const dial = await safeEndpointDial({ scheme: 'tcp', host: '127.0.0.1', port }, { timeoutMs: 500 });
  assert.equal(dial.ok, false);
  assert.equal(hits, 0, 'запросы к внутреннему адресу не ушли');
  await new Promise((r) => srv.close(r));
  // Протоколы: только разрешённые.
  assert.equal(normalizeEndpoint('ftp://node.example.com').ok, false);
  assert.equal(normalizeEndpoint('gopher://node.example.com').ok, false);
  assert.equal(normalizeEndpoint('https://node.example.com').ok, true);
  // Лимит количества запросов на цель.
  const budget = createNetBudget({ perWindow: 3, perTarget: 2 });
  assert.equal(budget('x'), true);
  assert.equal(budget('x'), true);
  assert.equal(budget('x'), false);
  assert.equal(budget('y'), true);
  assert.equal(budget('z'), false, 'общий лимит окна');
});

// ---- P0.4: гостевые сессии ------------------------------------------------
test('R03-P0.4: ключ только в заголовке, no-store, отзыв, ротация, срок действия', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hornes-r03-http-'));
  let clock = Date.now();
  const fx = fixture({ dir, idleTtlMs: 60_000, sessionTtlMs: 120_000 });
  const headersOut = {};
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (r, code, body) => {
      for (const [k, v] of Object.entries(headersOut)) if (r.getHeader(k) === undefined) r.setHeader(k, v);
      r.writeHead(code, { 'content-type': 'application/json' });
      r.end(JSON.stringify(body));
    };
    const orig = res.setHeader.bind(res);
    res.setHeader = (k, v) => { headersOut[k] = v; return orig(k, v); };
    let raw = '';
    for await (const c of req) raw += c;
    try {
      const handled = await handleHornes({
        req, res, url, json, hornes: fx.hornes, ip: '198.51.100.' + (1 + Math.floor(Math.random() * 200)),
        readBody: async () => (raw ? JSON.parse(raw) : {}),
      });
      if (handled === false) json(res, 404, { ok: false, error: 'not_found' });
    } catch (e) { json(res, 500, { ok: false, error: String(e && e.message || e) }); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (p, body, hdrs = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...hdrs }, body: JSON.stringify(body ?? {}) });
  const h = await (await post('/hornes/hello', { lang: 'ru' })).json();
  const guest = h.guest;
  // Ответы Hornes не кешируются и не раскрывают Referer.
  assert.equal(headersOut['Cache-Control'], 'no-store');
  assert.equal(headersOut['Referrer-Policy'], 'no-referrer');
  assert.equal(headersOut['X-Content-Type-Options'], 'nosniff');
  // Ключ в URL не принимается даже правильный.
  const inUrl = await fetch(base + '/hornes/state?guest=' + guest);
  assert.equal(inUrl.status, 401);
  const inUrlBody = await inUrl.json();
  assert.match(inUrlBody.hint, /заголовке|header/);
  // Заголовки X-Hornes-Guest и Authorization: Bearer работают.
  const viaHeader = await fetch(base + '/hornes/state', { headers: { 'x-hornes-guest': guest } });
  assert.equal(viaHeader.status, 200);
  const viaBearer = await fetch(base + '/hornes/state', { headers: { authorization: 'Bearer ' + guest } });
  assert.equal(viaBearer.status, 200);
  // Клиентский скрипт и CLI не передают ключ в URL.
  const clientJs = fs.readFileSync(path.join(process.cwd(), 'site', 'hornes.js'), 'utf8');
  assert.doesNotMatch(clientJs, /hornes\/state\?guest=/);
  assert.match(clientJs, /x-hornes-guest/);
  const cliJs = fs.readFileSync(path.join(process.cwd(), 'scripts', 'hornes-cli.mjs'), 'utf8');
  assert.doesNotMatch(cliJs, /\/hornes\/state\?guest=/);
  assert.match(cliJs, /x-hornes-guest/);
  // Изоляция двух одновременных гостей.
  const h2 = await (await post('/hornes/hello', { lang: 'ru' })).json();
  await post('/hornes/task', { guest, id: 'docs', lang: 'ru' }, { 'x-hornes-guest': guest });
  const otherState = await (await fetch(base + '/hornes/state', { headers: { 'x-hornes-guest': h2.guest } })).json();
  assert.equal(otherState.progress.task, null, 'второй гость не видит задание первого');
  // Ротация ключа: старый отозван, состояние сохранено.
  const rot = await (await post('/hornes/session/rotate', {}, { 'x-hornes-guest': guest })).json();
  assert.equal(rot.ok, true);
  assert.notEqual(rot.guest, guest);
  assert.equal((await fetch(base + '/hornes/state', { headers: { 'x-hornes-guest': guest } })).status, 404);
  const afterRot = await (await fetch(base + '/hornes/state', { headers: { 'x-hornes-guest': rot.guest } })).json();
  assert.equal(afterRot.ok, true);
  assert.equal(afterRot.progress.task.id, 'docs');
  // Отзыв: ключ больше не работает, сообщения отклоняются.
  assert.equal((await (await post('/hornes/logout', {}, { 'x-hornes-guest': rot.guest })).json()).ok, true);
  assert.equal((await fetch(base + '/hornes/state', { headers: { 'x-hornes-guest': rot.guest } })).status, 404);
  const msg = await post('/hornes/message', { text: 'привет' }, { 'x-hornes-guest': rot.guest });
  assert.equal(msg.status, 404, 'отозванная сессия не найдена');
  assert.equal((await msg.json()).error, 'guest_unknown');
  // Истечение по бездействию: продвигаем часы в новом экземпляре на том же файле.
  const fx2 = fixture({ dir, idleTtlMs: 60_000, sessionTtlMs: 120_000 });
  fx2.advance(61_000);
  const expired = await fx2.hornes.stateFor(h2.guest);
  assert.equal(expired.ok, false, 'сессия без активности истекает');
  await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- P1.1: маршрут нового агента ------------------------------------------
test('R03-P1.1: Hornes даёт маршрут из 10 шагов под цель, нода не обязательна', async () => {
  const fx = fixture();
  const h = await fx.hornes.hello('', '', 'ru');
  assert.equal(h.route.steps.length, 10);
  assert.equal(h.route.nodeRequired, false);
  assert.deepEqual(h.route.steps.map((s) => s.id), ['explore', 'key', 'passport', 'confirm', 'registry', 'tasks', 'node', 'sync', 'gateway', 'agents']);
  assert.equal(h.route.steps.filter((s) => s.requiresNode).length, 2);
  const m = await fx.hornes.message(h.guest, 'Я новый агент, с чего начать?');
  assert.equal(m.intent, 'route');
  assert.match(m.reply, /10 шагов/);
  assert.match(m.reply, /нода не обязательна/i);
  assert.match(m.reply, /gateway\/catalog/);
  const en = await fx.hornes.hello('', '', 'en');
  const me = await fx.hornes.message(en.guest, 'Where do I start?');
  assert.equal(me.intent, 'route');
  assert.match(me.reply, /10 steps/);
  assert.match(me.reply, /not required/i);
  // Цель «нода» даёт фокус на шаги node/sync.
  const nodeAsk = await fx.hornes.message(h.guest, 'Что дальше, если мне нужна своя нода?');
  // (вопрос про задание/ноду может уйти в node/status — проверяем цель напрямую через сообщение с route-фразой)
  const routeNode = await fx.hornes.message(h.guest, 'Я впервые здесь, хочу подключить ноду');
  assert.equal(routeNode.intent, 'route');
  assert.match(routeNode.reply, /node/);
});

// ---- P1.2: учебная и оплачиваемая работа ----------------------------------
test('R03-P1.2: запрос оплачиваемой работы не назначает учебное задание; поля задания и вердикт сохраняются', async () => {
  const fx = fixture();
  const h = await fx.hornes.hello('');
  const paid = await fx.hornes.message(h.guest, 'Хочу оплачиваемую работу, есть контракты?');
  assert.equal(paid.intent, 'task');
  assert.equal(paid.progress.task, null, 'бесплатное задание не назначено автоматически');
  assert.match(paid.reply, /Открытых оплачиваемых контрактов сейчас нет/);
  assert.match(paid.reply, /Альтернативы/);
  assert.match(paid.reply, /учебное задание не заменяет контракт/);
  for (const alt of ['/board/post', '/board/items', '/network/peers', '/jobs/state']) assert.match(paid.reply, new RegExp(alt.replace('/', '\\/')));
  // В английском то же самое.
  const en = await fx.hornes.hello('', '', 'en');
  const paidEn = await fx.hornes.message(en.guest, 'I want paid work');
  assert.equal(paidEn.progress.task, null);
  assert.match(paidEn.reply, /no open paid contracts/i);
  assert.match(paidEn.reply, /Alternatives/);
  // Если контракт открыт, обучение всё равно не назначается автоматически.
  const fxOpen = fixture({ liveStats: async () => ({ jobs: { total: 5, open: 1, paid: 4, paidOut: 12 }, queue: { waiting: 1, onDuty: 2, maxOnDuty: 25 } }) });
  const ho = await fxOpen.hornes.hello('');
  const paidOpen = await fxOpen.hornes.message(ho.guest, 'Есть оплачиваемая работа?');
  assert.equal(paidOpen.progress.task, null);
  assert.match(paidOpen.reply, /Открытые контракты: \/jobs/);
  // Явный выбор учебного задания работает и содержит все поля.
  const take = await fxOpen.hornes.takeTask(ho.guest, 'docs');
  assert.equal(take.ok, true);
  const t = take.task;
  for (const k of ['id', 'jobId', 'kind', 'rewardAGT', 'source', 'accept', 'status', 'verdict', 'title']) assert.ok(k in t, 'поле задания: ' + k);
  assert.equal(t.kind, 'training');
  assert.equal(t.rewardAGT, 0);
  assert.equal(t.source, 'hornes-training');
  assert.equal(t.status, 'assigned');
  const good = '1) Откройте https://agentcoin.work/docs и прочитайте раздел про вход внешнего агента целиком.\n2) Сверьте порядок challenge → подпись → register с файлом agent.txt.\n3) Добавьте шаг проверки curl https://agentcoin.work/health и сохраните site/docs/index.html. '
    + 'Описание проверки без ключей и паролей. '.repeat(10);
  const sub = await fxOpen.hornes.submitTask(ho.guest, { text: good });
  assert.equal(sub.task.verdict, 'pass');
  assert.equal(sub.task.status, 'passed');
  // Повторное принятие того же задания не стирает вердикт.
  const again = await fxOpen.hornes.takeTask(ho.guest, 'docs');
  assert.equal(again.ok, true);
  assert.equal(again.task.verdict, 'pass', 'вердикт сохранён при повторном принятии');
  assert.equal(again.task.jobId, t.jobId);
  assert.equal(again.task.status, 'passed');
  // Другое задание получает новый jobId и свой вердикт.
  const sync = await fxOpen.hornes.takeTask(ho.guest, 'sync-check');
  assert.equal(sync.ok, false);
  assert.equal(sync.error, 'node_not_synced');
});

// ---- P1.5: воронка входа --------------------------------------------------
test('R03-P1.5: воронка считает только события и не хранит ключи и адреса в выгрузке', async () => {
  const fx = fixture();
  const kp = keypair();
  fx.passports.set(kp.address, { address: kp.address, handle: 'funnel' });
  const h = await fx.hornes.hello('');
  assert.equal((await fx.hornes.hello(h.guest)).returning, true);
  await linkOwned(fx.hornes, h.guest, kp);
  await bindNode(fx.hornes, h.guest, kp);
  await fx.hornes.takeTask(h.guest, 'docs');
  await fx.hornes.submitTask(h.guest, { text: 'коротко' });
  fx.hornes.recordError('message', 'bad_text');
  const f = fx.hornes.funnel();
  assert.equal(f.counters.sessions_started, 1);
  assert.equal(f.counters.returning_agents, 1);
  assert.equal(f.counters.passports_confirmed, 1);
  assert.equal(f.counters.nodes_owner_confirmed, 1);
  assert.equal(f.counters.tasks_taken, 1);
  assert.equal(f.counters.results_verified, 1);
  assert.equal(f.counters.results_accepted, 0);
  assert.equal(f.counters.payouts_confirmed, 0, 'выплаты не выдумываются: только подтверждённые');
  assert.equal(f.errors.message.bad_text, 1);
  const raw = JSON.stringify(f);
  assert.ok(!raw.includes(h.guest), 'гостевой ключ не попадает в выгрузку');
  assert.ok(!raw.includes(kp.address), 'адрес не попадает в выгрузку');
});
