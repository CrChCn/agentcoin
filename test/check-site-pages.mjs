// Offline: scripts/check-site-pages.mjs — гейт раскатки, который не даёт
// оставить новую страницу site/ без файла. Каталоги временные, сеть не нужна.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checker = path.join(root, 'scripts', 'check-site-pages.mjs');
const run = (staging, src) => spawnSync(process.execPath, [checker, staging, src], { encoding: 'utf8' });

const dirs = [];
function workspace(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-pages-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}
const missingLines = (stderr) => stderr.split('\n').filter((line) => line.trimStart().startsWith('site/'));

test.after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

const nodeWith = (...pages) => [
  'function serveSitePage(res, page) { res.end(page); }',
  ...pages.map((p) => `if (p === '/x') serveSitePage(res, '${p}');`),
  '',
].join('\n');

test('все страницы на месте: новая из staging, старая из src', () => {
  const src = workspace({ 'node.mjs': nodeWith('index.html'), 'site/index.html': '<html>ok</html>' });
  const staging = workspace({ 'node.mjs': nodeWith('index.html', 'reserve.html'), 'site/reserve.html': '<html>r</html>' });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /страницы на месте: 2 \(новых в пачке: 1, уже на хосте: 1\)/);
});

test('страницы нет ни в пачке, ни на хосте: отказ с путём и строкой', () => {
  const src = workspace({ 'node.mjs': nodeWith('index.html'), 'site/index.html': '<html>ok</html>' });
  const staging = workspace({ 'node.mjs': nodeWith('index.html', 'reserve.html') });
  const result = run(staging, src);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /нет страниц, на которые ссылается node\.mjs \(1\)/);
  const line = missingLines(result.stderr);
  assert.deepEqual(line, ['  site/reserve.html (node.mjs:3)']);
  assert.equal(result.stdout, '');
});

test('опечатка в имени страницы видна целиком, а не только первая', () => {
  const src = workspace({ 'node.mjs': nodeWith('index.html') });
  const staging = workspace({ 'node.mjs': nodeWith('index.html', 'reserve.html', 'jail.html') });
  const result = run(staging, src);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\(3\)/);
  assert.deepEqual(missingLines(result.stderr), [
    '  site/index.html (node.mjs:2)',
    '  site/reserve.html (node.mjs:3)',
    '  site/jail.html (node.mjs:4)',
  ]);
});

test('вложенная страница: site/docs/help.md проверяется по своему пути', () => {
  const src = workspace({ 'node.mjs': nodeWith('docs/help.md') });
  const ok = run(workspace({ 'site/docs/help.md': '# help' }), src);
  assert.equal(ok.status, 0, ok.stderr);
  const bad = run(workspace({ 'site/docs/help.txt': '# help' }), src);
  assert.equal(bad.status, 1);
  assert.deepEqual(missingLines(bad.stderr), ['  site/docs/help.md (node.mjs:2)']);
});

test('пачка только из страниц: node.mjs берётся с хоста', () => {
  const src = workspace({ 'node.mjs': nodeWith('reserve.html') });
  const staging = workspace({ 'site/reserve.html': '<html>r</html>' });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 \(новых в пачке: 1, уже на хосте: 0\)/);
});

test('node.mjs без ссылок на страницы: проверять нечего', () => {
  const src = workspace({ 'node.mjs': 'export const node = 1;\n' });
  const result = run(workspace({ 'extra.mjs': 'export const x = 1;\n' }), src);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /не ссылается на страницы/);
});

test('вызов с переменной не считается проверенным и честно отмечен', () => {
  const src = workspace({ 'node.mjs': "serveSitePage(res, p.slice(1));\nserveSitePage(res, 'index.html');\n", 'site/index.html': 'ok' });
  const result = run(workspace({}), src);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 вызов\(ов\) с переменной вне проверки/);
});

test('без аргументов — код 2 и подсказка', () => {
  const result = spawnSync(process.execPath, [checker], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage:/);
});
