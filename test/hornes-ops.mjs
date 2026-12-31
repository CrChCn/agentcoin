'use strict';
// P1.4: локальная проверка обслуживания установки: backup/verify/restore,
// update с проверкой sha256, rollback, uninstall без удаления кошелька.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const SCRIPT = path.join(process.cwd(), 'scripts', 'node-ops.mjs');
function run(args, expectFail = false) {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    if (expectFail) throw new Error('ожидался отказ: ' + args.join(' '));
    return JSON.parse(out.trim().split('\n').pop());
  } catch (e) {
    if (!expectFail) throw new Error('команда упала: ' + args.join(' ') + ' :: ' + (e.stderr || e.message));
    return { failed: true, stderr: String(e.stderr || e.message) };
  }
}
function treeHash(dir) {
  const files = [];
  (function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full); else files.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  })(dir);
  const h = crypto.createHash('sha256');
  for (const rel of files) { h.update(rel + '\0'); h.update(fs.readFileSync(path.join(dir, rel))); h.update('\0'); }
  return h.digest('hex');
}
const write = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

test('P1.4: backup/verify/restore данных и обнаружение подмены', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-ops-'));
  const data = path.join(dir, 'data');
  write(path.join(data, 'keys', 'wallet.json'), '{"key":"secret-wallet"}');
  write(path.join(data, 'hornes-guests.json'), '{"guests":{}}');
  const backup = path.join(dir, 'backup');
  const b = run(['backup', '--data', data, '--out', backup]);
  assert.equal(b.ok, true);
  assert.equal(b.files, 2);
  assert.equal(run(['verify', '--backup', backup]).ok, true);
  // Подмена файла в резервной копии ловится.
  fs.writeFileSync(path.join(backup, 'files', 'keys', 'wallet.json'), 'tampered');
  assert.equal(run(['verify', '--backup', backup], true).failed, true);
  assert.equal(run(['restore', '--backup', backup, '--data', path.join(dir, 'restored')], true).failed, true);
  // Восстановление целой копии.
  run(['backup', '--data', data, '--out', path.join(dir, 'backup2')]);
  const restored = path.join(dir, 'restored');
  assert.equal(run(['restore', '--backup', path.join(dir, 'backup2'), '--data', restored]).ok, true);
  assert.equal(fs.readFileSync(path.join(restored, 'keys', 'wallet.json'), 'utf8'), '{"key":"secret-wallet"}');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1.4: update с проверкой sha256, сохранение ключей, rollback и uninstall', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-ops-'));
  const home = path.join(dir, 'home');
  const app = path.join(home, 'app');
  const data = path.join(home, 'data');
  write(path.join(app, 'node.mjs'), '// v1');
  write(path.join(data, 'keys', 'wallet.json'), '{"key":"keep-me"}');
  const v2 = path.join(dir, 'v2');
  write(path.join(v2, 'node.mjs'), '// v2');
  const sha = treeHash(v2);
  // Неверная контрольная сумма — обновление не применяется.
  const bad = run(['update', '--app', app, '--src', v2, '--sha256', '0'.repeat(64)], true);
  assert.equal(bad.failed, true);
  assert.equal(fs.readFileSync(path.join(app, 'node.mjs'), 'utf8'), '// v1');
  // Обновление без sha256 запрещено.
  assert.equal(run(['update', '--app', app, '--src', v2], true).failed, true);
  // Верное обновление: код обновлён, ключи не тронуты.
  assert.equal(run(['update', '--app', app, '--src', v2, '--sha256', sha]).ok, true);
  assert.equal(fs.readFileSync(path.join(app, 'node.mjs'), 'utf8'), '// v2');
  assert.equal(fs.readFileSync(path.join(data, 'keys', 'wallet.json'), 'utf8'), '{"key":"keep-me"}');
  // Откат возвращает v1.
  assert.equal(run(['rollback', '--app', app]).ok, true);
  assert.equal(fs.readFileSync(path.join(app, 'node.mjs'), 'utf8'), '// v1');
  // Удаление программы по умолчанию удаляет только код, кошелёк остаётся.
  const un = run(['uninstall', '--home', home]);
  assert.equal(un.ok, true);
  assert.equal(fs.existsSync(app), false);
  assert.equal(fs.readFileSync(path.join(data, 'keys', 'wallet.json'), 'utf8'), '{"key":"keep-me"}');
  // Полное удаление данных — только с двумя явными флагами.
  assert.equal(run(['uninstall', '--home', home, '--purge'], true).failed, true);
  assert.equal(fs.existsSync(data), true, 'без подтверждения кошелёк не удалён');
  assert.equal(run(['uninstall', '--home', home, '--purge', '--confirm-delete-wallet']).ok, true);
  assert.equal(fs.existsSync(data), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
