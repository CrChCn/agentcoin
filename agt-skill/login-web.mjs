#!/usr/bin/env node
// Вход в кабинет одной командой: challenge → подпись локально → токен → ссылка.
//
//   login-web.sh  (спрашивает пароль, открывает браузер)
//
// Секрет не покидает машину: ключ расшифровывается только в этом процессе,
// ноде уходит подпись. Токен попадает в ссылку и сразу стирается страницей
// из адресной строки и истории (см. consumeTokenLink в user-wallet-page.html).
import fs from 'node:fs';
import { readPublicProfile, signProfileChallenge } from './agent-profile.mjs';

const MAX_STDIN = 8192;
function fail(code) { const e = new Error(code); e.code = code; throw e; }

async function stdinJSON() {
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN) fail('stdin_too_large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('invalid_stdin_json'); }
}

async function post(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false || json.error) fail(json.error || 'node_rejected');
  return json;
}

const input = await stdinJSON();
const { password, profilePath, configPath } = input || {};
if (typeof password !== 'string' || !password) fail('password_required');
if (typeof profilePath !== 'string' || typeof configPath !== 'string') fail('profile_and_config_required');

let cfg;
try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { fail('node_config_unreadable'); }
const nodeUrl = String(cfg.nodeUrl || '').replace(/\/+$/, '');
if (!/^https?:\/\/[^\s]+$/.test(nodeUrl)) fail('node_config_without_url');
// connect сохраняет пины как network/passportIssuerFingerprint; expected* — на случай
// конфига из других инструментов.
const pinnedNetwork = cfg.network || cfg.expectedNetwork;
const pinnedIssuer = cfg.passportIssuerFingerprint || cfg.expectedIssuerFingerprint;
if (typeof pinnedNetwork !== 'string' || !pinnedNetwork) fail('node_config_without_network');
if (typeof pinnedIssuer !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(pinnedIssuer)) fail('node_config_without_issuer');

const pub = await readPublicProfile(profilePath);
const reply = await post(nodeUrl + '/cabinet/challenge', { address: pub.address, pub: pub.pub });
const challenge = reply.challenge && reply.challenge.message ? reply.challenge : reply;

// Пины из node.json проверяются ДО подписи: иначе подпись ушла бы чужой ноде.
if (challenge.address !== pub.address) fail('challenge_address_mismatch');
if (challenge.network !== pinnedNetwork) fail('challenge_network_mismatch');
if (challenge.issuerFingerprint !== pinnedIssuer) fail('challenge_issuer_mismatch');
if (challenge.action !== 'login') fail('challenge_action_mismatch');

const signed = await signProfileChallenge({
  profilePath, password, challenge,
  expectedAction: 'login',
  expectedAudience: challenge.audience,
  expectedIssuerFingerprint: pinnedIssuer,
  expectedNetwork: pinnedNetwork,
});

const out = await post(nodeUrl + '/cabinet/login', {
  address: pub.address,
  mode: 'challenge',
  nonce: reply.nonce || challenge.nonce,
  challengeId: reply.challengeId || challenge.challengeId,
  signature: signed.signature,
});
if (typeof out.token !== 'string' || !/^[0-9a-f]{64}$/.test(out.token)) fail('login_token_missing');

process.stdout.write(JSON.stringify({
  ok: true,
  address: pub.address,
  expiresAt: out.expiresAt || null,
  ttlSec: out.ttlSec || null,
  url: nodeUrl + '/cabinet#a=' + encodeURIComponent(pub.address) + '&t=' + encodeURIComponent(out.token),
}) + '\n');
