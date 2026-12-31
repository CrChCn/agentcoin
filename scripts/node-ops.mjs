#!/usr/bin/env node
/* node-ops.mjs — обслуживание установки ноды без потери ключей и кошелька.
 *
 *   node scripts/node-ops.mjs backup   --data DIR --out BACKUP_DIR
 *   node scripts/node-ops.mjs verify   --backup BACKUP_DIR
 *   node scripts/node-ops.mjs restore  --backup BACKUP_DIR --data DIR
 *   node scripts/node-ops.mjs update   --app DIR --src NEW_DIR --sha256 HEX
 *   node scripts/node-ops.mjs rollback --app DIR
 *   node scripts/node-ops.mjs uninstall --home DIR [--purge --confirm-delete-wallet]
 *
 * Правила:
 * - данные (data/, ключи, кошельки) лежат отдельно от кода приложения (app/);
 * - update сначала проверяет sha256 нового дерева и только потом меняет app;
 * - rollback возвращает предыдущее дерево app.prev;
 * - uninstall по умолчанию удаляет только код и НИКОГДА не удаляет data/;
 *   удаление data/ возможно только с двумя явными флагами.
 */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const opt = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);
const cmd = (args.find((a) => !a.startsWith('--')) || 'help').toLowerCase();
const fail = (msg) => { console.error('✗ ' + msg); process.exit(1); };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name === '.tmp' || ent.name.endsWith('.tmp')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, base, out);
    else if (ent.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}
function treeHash(dir) {
  const files = walk(dir);
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    h.update(rel + '\0');
    h.update(fs.readFileSync(path.join(dir, rel)));
    h.update('\0');
  }
  return { sha256: h.digest('hex'), files: files.length };
}
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const rel of walk(src)) {
    const to = path.join(dst, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, rel), to);
  }
}
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* */ } }

function backup(dataDir, outDir) {
  if (!dataDir || !fs.existsSync(dataDir)) fail('каталог данных не найден: ' + dataDir);
  if (!outDir) fail('нужен --out');
  fs.mkdirSync(outDir, { recursive: true });
  const filesDir = path.join(outDir, 'files');
  const list = [];
  for (const rel of walk(dataDir)) {
    const buf = fs.readFileSync(path.join(dataDir, rel));
    const to = path.join(filesDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, buf);
    list.push({ path: rel, sha256: sha256(buf), bytes: buf.length });
  }
  const manifest = { version: 1, createdAt: new Date().toISOString(), source: path.basename(path.resolve(dataDir)), files: list };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { ok: true, backup: outDir, files: list.length, bytes: list.reduce((a, f) => a + f.bytes, 0) };
}
function verify(backupDir) {
  if (!backupDir) fail('нужен --backup');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')); }
  catch { fail('manifest.json не читается'); }
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files)) fail('неизвестный формат manifest');
  for (const f of manifest.files) {
    if (!f.path || f.path.includes('..') || path.isAbsolute(f.path)) fail('недопустимый путь в manifest: ' + f.path);
    const full = path.join(backupDir, 'files', f.path);
    if (!fs.existsSync(full)) fail('файл отсутствует: ' + f.path);
    const got = sha256(fs.readFileSync(full));
    if (got !== f.sha256) fail('контрольная сумма не совпала: ' + f.path);
  }
  return { ok: true, files: manifest.files.length, createdAt: manifest.createdAt };
}
function restore(backupDir, dataDir) {
  if (!dataDir) fail('нужен --data');
  verify(backupDir);
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
  fs.mkdirSync(dataDir, { recursive: true });
  for (const f of manifest.files) {
    const to = path.join(dataDir, f.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(backupDir, 'files', f.path), to);
  }
  return { ok: true, restored: manifest.files.length, data: dataDir };
}
function update(appDir, srcDir, sha) {
  if (!appDir || !srcDir) fail('нужны --app и --src');
  if (!fs.existsSync(srcDir)) fail('каталог новой версии не найден: ' + srcDir);
  if (!/^[0-9a-f]{64}$/i.test(String(sha || ''))) fail('нужен --sha256 <64 hex>: обновление без проверки контрольной суммы запрещено');
  const got = treeHash(srcDir);
  if (got.sha256 !== String(sha).toLowerCase()) fail('sha256 не совпал: ожидался ' + sha + ', получен ' + got.sha256);
  const prev = appDir + '.prev';
  const incoming = appDir + '.incoming-' + process.pid;
  rmrf(incoming);
  copyDir(srcDir, incoming);
  if (fs.existsSync(appDir)) {
    rmrf(prev);
    fs.renameSync(appDir, prev);
  }
  fs.renameSync(incoming, appDir);
  return { ok: true, updated: appDir, prev, files: got.files, sha256: got.sha256 };
}
function rollback(appDir) {
  if (!appDir) fail('нужен --app');
  const prev = appDir + '.prev';
  if (!fs.existsSync(prev)) fail('предыдущая версия не найдена: ' + prev);
  const failed = appDir + '.failed-' + Date.now();
  if (fs.existsSync(appDir)) fs.renameSync(appDir, failed);
  fs.renameSync(prev, appDir);
  return { ok: true, rolledBack: appDir, movedFailed: fs.existsSync(failed) ? failed : null };
}
function uninstall(home) {
  if (!home) fail('нужен --home');
  const app = path.join(home, 'app');
  const data = path.join(home, 'data');
  const keep = { app: false, data: true, wallet: true };
  if (fs.existsSync(app)) rmrf(app);
  keep.app = true;
  for (const p of [app, app + '.prev', path.join(home, 'app.failed')]) rmrf(p);
  if (flag('purge')) {
    if (!flag('confirm-delete-wallet')) fail('удаление данных с ключами и кошельком запрещено без --confirm-delete-wallet');
    if (fs.existsSync(data)) rmrf(data);
    keep.data = false;
    keep.wallet = false;
  }
  return { ok: true, uninstalled: home, state: keep };
}

try {
  let out;
  if (cmd === 'backup') out = backup(opt('data', process.env.AGT_DATA_DIR || ''), opt('out', ''));
  else if (cmd === 'verify') out = verify(opt('backup', ''));
  else if (cmd === 'restore') out = restore(opt('backup', ''), opt('data', process.env.AGT_DATA_DIR || ''));
  else if (cmd === 'update') out = update(opt('app', ''), opt('src', ''), opt('sha256', ''));
  else if (cmd === 'rollback') out = rollback(opt('app', ''));
  else if (cmd === 'uninstall') out = uninstall(opt('home', ''));
  else {
    console.log('usage: node scripts/node-ops.mjs backup|verify|restore|update|rollback|uninstall [options]');
    process.exit(args.length ? 1 : 0);
  }
  console.log(JSON.stringify(out));
} catch (e) {
  fail(String(e && e.message || e));
}
