// Offline: scripts/check-module-imports.mjs — гейт, который раскатка прогоняет
// до копирования и после отката. Все каталоги временные, сеть и нода не нужны.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checker = path.join(root, 'scripts', 'check-module-imports.mjs');
const run = (staging, src) => spawnSync(process.execPath, [checker, staging, src], { encoding: 'utf8' });

const dirs = [];
function workspace(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-imports-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const missingLines = stderr => stderr.split('\n').filter(line => line.includes('->'));

test.after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

test('пропуск: все относительные импорты разрешаются (staging + src)', () => {
  const src = workspace({ 'a.mjs': 'export const a = 1;\n' });
  const staging = workspace({
    'node.mjs': "import './b.mjs';\nimport './a.mjs';\nexport const node = 1;\n",
    'b.mjs': 'export const b = 2;\n',
  });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /импорты разрешаются/i);
});

test('пропавший модуль: отказ с именем импортёра и спецификатора', () => {
  const src = workspace({ 'a.mjs': 'export const a = 1;\n' });
  const staging = workspace({ 'node.mjs': "import './a.mjs';\nimport './gone.mjs';\n" });
  const result = run(staging, src);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /импорты не разрешаются \(1\)/);
  assert.deepEqual(missingLines(result.stderr), ['  node.mjs -> ./gone.mjs']);
  assert.equal(result.stdout, '');
});

test('дубликаты: один и тот же пропавший импорт попадает в отчёт один раз', () => {
  const src = workspace({ 'a.mjs': 'export const a = 1;\n' });
  const staging = workspace({
    'node.mjs': "import './gone.mjs';\nimport './gone.mjs';\nimport { x } from './gone.mjs';\n",
  });
  const result = run(staging, src);
  assert.equal(result.status, 1);
  assert.deepEqual(missingLines(result.stderr), ['  node.mjs -> ./gone.mjs']);
  assert.match(result.stderr, /импорты не разрешаются \(1\)/);
});

test('приоритет staging: исправленная копия модуля перекрывает битую в src', () => {
  // в src a.mjs сломан, в staging — исправлен; гейт должен проверять staging-версию
  const src = workspace({ 'a.mjs': "import './only-in-src.mjs';\n" });
  const staging = workspace({
    'node.mjs': "import './a.mjs';\n",
    'a.mjs': "import './ok.mjs';\n",
    'ok.mjs': 'export const ok = true;\n',
  });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);

  // обратное направление: битая staging-копия не должна прятаться за целой src
  const srcGood = workspace({ 'node.mjs': "import './a.mjs';\n", 'a.mjs': 'export const a = 1;\n' });
  const stagingBad = workspace({ 'a.mjs': "import './nope.mjs';\n" });
  const broken = run(stagingBad, srcGood);
  assert.equal(broken.status, 1);
  assert.deepEqual(missingLines(broken.stderr), ['  a.mjs -> ./nope.mjs']);
});

test('транзитивные импорты из src тоже проверяются', () => {
  const src = workspace({ 'a.mjs': "import './b.mjs';\n" });
  const staging = workspace({ 'node.mjs': "import './a.mjs';\n" });
  const result = run(staging, src);
  assert.equal(result.status, 1);
  assert.deepEqual(missingLines(result.stderr), ['  a.mjs -> ./b.mjs']);
});

// Именованные экспорты: файл на месте, а нужного имени в нём нет. Именно так
// расходились ws.mjs и assistant-service.mjs на node2/node3 — гейт пропускал,
// а юнит падал уже после рестарта.
test('файл есть, экспорта нет — отказ до рестарта', () => {
  const src = workspace({ 'a.mjs': 'export const a = 1;\n' });
  const staging = workspace({ 'node.mjs': "import { a, b } from './a.mjs';\n" });
  const result = run(staging, src);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /нет именованных экспортов \(1\)/);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /импорты не разрешаются/);
  assert.ok(result.stderr.split('\n').includes('  node.mjs:1 -> ./a.mjs: b'), result.stderr);
});

test('export { x as y } и импорт с псевдонимом — совпадают по имени экспорта', () => {
  const src = workspace({
    'a.mjs': 'const x = 1;\nexport { x as renamed };\n',
    'b.mjs': 'export const real = 1;\n',
  });
  const staging = workspace({
    'node.mjs': "import { renamed } from './a.mjs';\nimport { real as local } from './b.mjs';\n",
  });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /именованных импортов/);
});

test('export * — состав неизвестен, поэтому модуль не проверяется (нет ложного отказа)', () => {
  const src = {
    'inner.mjs': 'export const deep = 1;\n',
    'mid.mjs': "export * from './inner.mjs';\n",
    'open.mjs': "export * from 'some-package';\n",
  };
  const staging = workspace({ 'node.mjs': "import { deep } from './mid.mjs';\nimport { anything } from './open.mjs';\n" });
  const result = run(staging, workspace(src));
  assert.equal(result.status, 0, result.stderr);
});

test('import * as ns не проверяется по именам', () => {
  const src = workspace({ 'a.mjs': 'export const a = 1;\n' });
  const staging = workspace({ 'node.mjs': "import * as ns from './a.mjs';\nimport './a.mjs';\n" });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);
});

test('приоритет staging для экспортов: новая копия модуля снимает отказ', () => {
  // случай node2/node3: в пачке только новый node.mjs, а на хосте старый ws.mjs
  // без нужного экспорта — гейт обязан отказать до копирования
  const node = "import { primePeerAliases } from './ws.mjs';\n";
  const staleSrc = workspace({ 'ws.mjs': 'export const old = 1;\n' });
  const broken = run(workspace({ 'node.mjs': node }), staleSrc);
  assert.equal(broken.status, 1);
  assert.ok(broken.stderr.split('\n').includes('  node.mjs:1 -> ./ws.mjs: primePeerAliases'), broken.stderr);

  // и обратное: положили в пачку модуль с этим экспортом — отказ снят
  const staged = workspace({ 'node.mjs': node, 'ws.mjs': 'export function primePeerAliases() {}\n' });
  assert.equal(run(staged, staleSrc).status, 0);
});

test('список деклараторов через запятую: модуль не сверяется, отказа нет', () => {
  // Разбор списка деклараторов убран намеренно: формы export const a = 1, b = 2
  // в модулях нет, а ошибка в собственном парсере стоила бы ложного отказа.
  const src = workspace({
    'a.mjs': "export const a = 1, b = 2;\nexport const cfg = { x: 1, y: 2 }, fn = () => 1;\n",
  });
  for (const names of ['a, b, cfg, fn', 'a, c']) {
    const result = run(workspace({ 'node.mjs': `import { ${names} } from './a.mjs';\n` }), src);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('закомментированные import/export не участвуют в проверке', () => {
  const src = workspace({ 'a.mjs': 'export const a = 1;\n' });
  const staging = workspace({
    'node.mjs': [
      "// import { gone } from './gone.mjs';",
      "// import './also-gone.mjs';",
      '/* import { nothing } from \'./nowhere.mjs\';',
      "   export { lost } from './nowhere2.mjs'; */",
      "import { a } from './a.mjs';",
      '// export const fake = 1;',
      'export const real = 1;',
      '',
    ].join('\n'),
  });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes('✓'), true);
});

test('export { x } from: имя сверяется с источником', () => {
  const src = workspace({ 'y.mjs': 'export const x = 1;\n' });
  const ok = run(workspace({ 'mid.mjs': "export { x } from './y.mjs';\n", 'node.mjs': "import { x } from './mid.mjs';\n" }), src);
  assert.equal(ok.status, 0, ok.stderr);

  // файл y2.mjs на месте, но missing в нём нет — реэкспорт сломан
  const staleSrc = workspace({ 'y2.mjs': 'export const other = 1;\n' });
  const broken = run(workspace({
    'mid2.mjs': "export { missing } from './y2.mjs';\n",
    'node.mjs': "import './mid2.mjs';\n",
  }), staleSrc);
  assert.equal(broken.status, 1);
  assert.ok(broken.stderr.split('\n').includes('  mid2.mjs:1 -> ./y2.mjs: missing (реэкспорт)'), broken.stderr);
});

// Обратная проверка: в пачке только ws.mjs, а node.mjs остаётся на хосте и берёт
// из него имена. Новая копия без имени ломала бы ноду только после рестарта.
test('новая копия модуля без имени, которое нужно файлу на хосте — отказ до рестарта', () => {
  const node = "import { WsHub, primePeerAliases } from './ws.mjs';\n";
  const src = workspace({ 'node.mjs': node, 'ws.mjs': 'export function WsHub() {}\nexport function primePeerAliases() {}\n' });
  const good = workspace({ 'ws.mjs': 'export function WsHub() {}\nexport function primePeerAliases() {}\n' });
  const ok = run(good, src);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /2 имён из файлов на хосте/);

  const broken = run(workspace({ 'ws.mjs': 'export function WsHub() {}\n' }), src);
  assert.equal(broken.status, 1, broken.stderr);
  assert.match(broken.stderr, /нет именованных экспортов \(1\)/);
  assert.ok(broken.stderr.split('\n').includes('  node.mjs:1 -> ./ws.mjs: primePeerAliases (импортёр с хоста)'), broken.stderr);
});

test('обратная проверка не трогает импортёров из самой пачки', () => {
  const files = { 'node.mjs': "import { a } from './a.mjs';\n", 'a.mjs': 'export const a = 1;\n' };
  const result = run(workspace(files), workspace(files));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0 имён из файлов на хосте/);
});

test('обратная проверка уважает export *: состав новой копии неизвестен — отказа нет', () => {
  const src = workspace({ 'node.mjs': "import { anything } from './ws.mjs';\n" });
  const staging = workspace({ 'ws.mjs': "export * from './impl.mjs';\n", 'impl.mjs': 'export const deep = 1;\n' });
  const result = run(staging, src);
  assert.equal(result.status, 0, result.stderr);
});

// Импортёр вне корня src не сканируется: гейт смотрит те же модули, что и раскатка.
test('вложенные подкаталоги src не обходятся в обратную сторону', () => {
  const src = workspace({ 'ws.mjs': 'export function WsHub() {}\n' });
  fs.mkdirSync(path.join(src, 'sub'));
  fs.writeFileSync(path.join(src, 'sub', 'deep.mjs'), "import { WsHub } from '../ws.mjs';\n");
  const result = run(workspace({ 'ws.mjs': 'export const other = 1;\n' }), src);
  assert.equal(result.status, 0, result.stderr);
});

test('без аргументов — код 2 и подсказка по запуску', () => {
  const result = spawnSync(process.execPath, [checker], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage:/);
});
