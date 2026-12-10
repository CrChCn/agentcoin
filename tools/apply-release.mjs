#!/usr/bin/env node
/* apply-release.mjs — установка релиза по подписанному manifest (AGIP-47, этап D).
   Порядок: manifest → сеть и срок → подпись закреплённым ключом → sha256 и размер
   каждого файла → node --check → копия в versions/<version> → атомарное
   переключение current. Предыдущая версия остаётся для отката.
   Сервис сам не перезапускается: это решение оператора.

   Пример (сначала без --apply):
     node tools/apply-release.mjs --manifest release/manifest.json --files release/bundle \
       --pinned release/release-pub.pem --chain-id AGENTCOIN \
       --genesis 00026d18…8e4e --target /opt/agentcoin-node --node /opt/.../node

   Флаг --apply обязателен для записи на диск. */
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { verifyReleaseManifest, verifyReleaseFiles, compareVersions } from '../release-manifest.mjs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const flag = (name) => process.argv.includes('--' + name);
const fail = (msg, code = 2) => { console.error('apply-release: ' + msg); process.exit(code); };

const manifestFile = arg('manifest');
const filesDir = arg('files');
const pinnedFile = arg('pinned');
const target = arg('target');
const nodeBin = arg('node', process.execPath);
const chainId = arg('chain-id');
const genesisHash = arg('genesis');
const updaterVersion = arg('updater-version', '1.0.0');
const apply = flag('apply');
const inPlace = flag('in-place');
const restart = flag('restart');
const service = arg('service', 'agentcoin-node.service');
const healthUrl = arg('health-url', 'http://127.0.0.1:9335/life');

if (!manifestFile || !filesDir || !pinnedFile || !target || !chainId || !genesisHash) {
  fail('нужны --manifest --files --pinned --target --chain-id --genesis');
}

let manifest;
try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); }
catch { fail('manifest не читается как JSON'); }

let pinned;
try { pinned = fs.readFileSync(pinnedFile, 'utf8'); }
catch { fail('закреплённый ключ не читается'); }

const verdict = verifyReleaseManifest(manifest, {
  pinnedPublicKeyPem: pinned, chainId, genesisHash, updaterVersion,
});
if (!verdict.ok) fail('manifest отклонён: ' + verdict.reason, 3);
if (manifest.activation.kind === 'consensus') {
  console.log(`[release] изменение консенсуса: активация на высоте ${manifest.activation.height}; обычный рестарт его не включает`);
}

const check = verifyReleaseFiles(manifest, filesDir);
if (!check.ok) {
  for (const f of check.failures) console.error(`  ${f.path}: ${f.reason}`);
  fail('файлы не совпали с manifest', 4);
}
console.log(`[release] manifest ${manifest.version}: подпись OK, файлов ${check.checked}, sha256 совпал`);

// Синтаксис каждого .mjs — до любой записи в целевую папку.
for (const f of manifest.files) {
  if (!f.path.endsWith('.mjs')) continue;
  const r = spawnSync(nodeBin, ['--check', path.join(filesDir, f.path)], { encoding: 'utf8' });
  if (r.status !== 0) fail(`node --check ${f.path}: ${(r.stderr || '').trim().slice(0, 300)}`, 5);
}
console.log('[release] node --check: OK');

const versionsDir = path.join(target, 'versions');
const versionDir = path.join(versionsDir, manifest.version);
const currentLink = path.join(target, 'current');

if (!apply) {
  console.log('[release] dry-run: перезапуска нет и записи нет. Добавь --apply.');
  console.log(inPlace ? `[release] был бы установлен in-place в ${path.join(target, 'src')}` : `[release] был бы установлен ${versionDir}`);
  process.exit(0);
}

/* in-place: обновление поверх рабочей папки с бэкапом и health-gate.
   Нужно там, где сервис запущен из src, а не из versions/current. */
if (inPlace) {
  const srcDir = path.join(target, 'src');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(target, 'src-backup-' + stamp);
  fs.cpSync(srcDir, backupDir, { recursive: true });
  for (const f of manifest.files) {
    const src = path.join(filesDir, f.path);
    const dst = path.join(srcDir, f.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  const restore = (why) => {
    console.error('[release] health gate: ' + why + ' — возвращаю бэкап');
    const tmp = path.join(target, 'src-restore-' + stamp);
    fs.cpSync(backupDir, tmp, { recursive: true });
    fs.cpSync(tmp, srcDir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
    spawnSync('systemctl', ['restart', service], { encoding: 'utf8' });
    process.exit(6);
  };
  if (!restart) {
    console.log(JSON.stringify({ ok: true, mode: 'in-place', version: manifest.version, backup: backupDir, restarted: false }, null, 2));
    process.exit(0);
  }
  spawnSync('systemctl', ['restart', service], { encoding: 'utf8' });
  let health = null;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
      if (r.ok) { health = await r.json(); break; }
    } catch { /* сервис ещё поднимается */ }
    await new Promise(r => setTimeout(r, 1500));
  }
  if (!health) restore('нет ответа ' + healthUrl);
  if (health.alive !== true) restore('alive=' + health.alive);
  if (health.chainValid === false) restore('chainValid=false');
  console.log(JSON.stringify({
    ok: true, mode: 'in-place', version: manifest.version, backup: backupDir,
    restarted: true, health: { alive: health.alive, blocks: health.blocks, chainValid: health.chainValid },
    rollback: 'systemctl restart ' + service + ' после возврата ' + backupDir,
  }, null, 2));
  process.exit(0);
}

fs.mkdirSync(versionsDir, { recursive: true });
const tmpDir = path.join(versionsDir, '.' + manifest.version + '.tmp-' + crypto.randomBytes(4).toString('hex'));
fs.rmSync(tmpDir, { recursive: true, force: true });
for (const f of manifest.files) {
  const src = path.join(filesDir, f.path);
  const dst = path.join(tmpDir, f.path);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  if (f.path.endsWith('.mjs')) fs.chmodSync(dst, 0o644);
}
const post = verifyReleaseFiles({ files: manifest.files }, tmpDir);
if (!post.ok) { fs.rmSync(tmpDir, { recursive: true, force: true }); fail('копия не прошла проверку sha256', 6); }

let previous = null;
try { previous = fs.readlinkSync(currentLink); } catch { /* первого релиза ещё нет */ }
fs.rmSync(versionDir, { recursive: true, force: true });
fs.renameSync(tmpDir, versionDir);

const nextLink = currentLink + '.new';
try { fs.rmSync(nextLink, { force: true }); } catch { /* ignore */ }
let switched = true;
try {
  fs.symlinkSync(path.join('versions', manifest.version), nextLink, 'dir');
  try { fs.renameSync(nextLink, currentLink); }
  catch { fs.rmSync(currentLink, { force: true }); fs.renameSync(nextLink, currentLink); }
} catch {
  switched = false;
  fs.writeFileSync(path.join(target, 'current.txt'), JSON.stringify({
    version: manifest.version, previous, updatedAt: Date.now(), note: 'symlink недоступен (Windows без прав)',
  }, null, 2));
}

console.log(JSON.stringify({
  ok: true, version: manifest.version, dir: versionDir,
  current: switched ? path.join('versions', manifest.version) : 'current.txt',
  previous, activation: manifest.activation,
  next: [
    `systemctl restart agentcoin-node.service`,
    'проверить /life: chainValid, высота, tipHash, chainWork',
    previous ? `откат: ln -sfn ${previous} ${currentLink} && systemctl restart agentcoin-node.service` : null,
  ].filter(Boolean),
}, null, 2));
