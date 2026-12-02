#!/usr/bin/env node
/* migrate-baptism-to-executor.mjs — однократный идемпотентный перенос модуля.
 * Переименовывает data-agents/baptism → data-agents/executor, ключи профилей
 * baptism-aN → executor-aN, baptism-employer → executor-employer, журнал и
 * снимок состояния. Данные (адреса, ключи, счётчики, история чата) не меняются.
 * Повторный запуск ничего не дублирует и не теряет. Пишет JSON-отчёт без секретов.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.AGC_ROOT || '/opt/agentcoin-node/src';
const OLD_DIR = path.join(ROOT, 'data-agents', 'baptism');
const NEW_DIR = path.join(ROOT, 'data-agents', 'executor');
const OLD_STATE = path.join(OLD_DIR, 'state.json');
const NEW_STATE = path.join(NEW_DIR, 'state.json');
const SNAP_TARGETS = [
  path.join(NEW_DIR, 'executor-state.json'),
  path.join(ROOT, 'site', 'executor-state.json'),
  '/srv/agentcoin-empire/current/executor-state.json',
];
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z');
const BACKUP = process.env.AGC_BACKUP || `/root/backup-baptism-rename-${STAMP}`;

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

ensureDir(BACKUP);
const report = { ok: true, backup: BACKUP, moved: false, keysRenamed: 0, stateSource: null, snapshot: null, addresses: [], secondRun: false };

// 1. Каталог: переносим один раз, с бэкапом состояния.
if (!fs.existsSync(NEW_DIR) && fs.existsSync(OLD_DIR)) {
  ensureDir(path.dirname(NEW_DIR));
  fs.renameSync(OLD_DIR, NEW_DIR);
  report.moved = true;
}
ensureDir(NEW_DIR);
for (const f of ['state.json', 'baptism-state.json', 'baptism.log']) {
  const src = path.join(OLD_DIR, f), dst = path.join(NEW_DIR, f);
  if (fs.existsSync(src) && !fs.existsSync(dst)) fs.copyFileSync(src, dst);
}
if (fs.existsSync(path.join(NEW_DIR, 'baptism.log')) && !fs.existsSync(path.join(NEW_DIR, 'executor.log'))) {
  fs.renameSync(path.join(NEW_DIR, 'baptism.log'), path.join(NEW_DIR, 'executor.log'));
}

// 2. Состояние: бэкап и переименование ключей.
const state = readJson(NEW_STATE) || readJson(OLD_STATE);
report.stateSource = fs.existsSync(NEW_STATE) ? NEW_STATE : (state ? OLD_STATE : null);
if (!state) { console.log(JSON.stringify({ ...report, ok: false, reason: 'state.json not found' })); process.exit(1); }
if (!fs.existsSync(path.join(BACKUP, 'state.json')) && fs.existsSync(NEW_STATE)) {
  fs.copyFileSync(NEW_STATE, path.join(BACKUP, 'state.json'));
}
const agents = state.agents || {};
const renamed = {};
for (const [k, v] of Object.entries(agents)) {
  const nk = k.startsWith('baptism-') ? 'executor-' + k.slice('baptism-'.length) : k;
  if (nk !== k) report.keysRenamed++;
  if (v && typeof v === 'object' && typeof v.label === 'string' && v.label.startsWith('baptism-')) v.label = 'executor-' + v.label.slice('baptism-'.length);
  renamed[nk] = v;
}
state.agents = renamed;
if (state.employer && !state.employer.label) state.employer.label = 'executor-employer';
writeJsonAtomic(NEW_STATE, state);

// 3. Снимок для страницы (без секретов: только публичные поля, как в старом снапшоте).
const oldSnap = readJson(path.join(OLD_DIR, 'baptism-state.json')) || readJson(path.join(NEW_DIR, 'baptism-state.json'));
if (oldSnap) { report.snapshot = 'copied'; for (const t of SNAP_TARGETS) writeJsonAtomic(t, oldSnap); }
report.addresses = Object.entries(renamed).filter(([k]) => /-a[1-5]$/.test(k)).sort().map(([k, v]) => ({ id: k, address: v.address }));
fs.writeFileSync(path.join(BACKUP, 'migration-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
