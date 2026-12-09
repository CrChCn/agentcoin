#!/usr/bin/env node
// check-module-imports.mjs — проверка, что относительные импорты модулей ноды
// разрешаются, ЕЩЁ ДО копирования и рестарта. Ловит случай «привёз node.mjs,
// а новый seeds.mjs забыл»: раньше такой деплой падал уже в юните.
//
// Вторая проверка — именованные экспорты: import { x } from './m.mjs', где в m.mjs
// такого экспорта нет. Наличие файла этого не ловит (на node2/node3 расходились
// ws.mjs и assistant-service.mjs), а юнит падает уже после рестарта.
//
// Третья проверка — обратная: файл, остающийся на хосте, импортирует модуль ИЗ
// пачки. Обход вперёд её не видит (он идёт от пачки), а новая копия модуля может
// потерять имя, которое нужно соседу: node.mjs на хосте берёт primePeerAliases
// из ws.mjs, а в пачке бывает только ws.mjs.
//
// Разбор намеренно минимальный и «непонятно — не проверяем»: если в модуле есть
// export *, деструктуризация в export const/let/var или список деклараторов через
// запятую, состав его экспортов считается неизвестным и по именам он не сверяется.
// Ошибаться в сторону «пропустил» дешевле, чем отказать раскатке на пустом месте.
//
// Использование:
//   node check-module-imports.mjs <stagingDir> <srcDir>
// stagingDir — что собираемся положить (новые файлы), srcDir — что уже стоит.
// Файл из staging перекрывает одноимённый в srcDir — проверяется именно то
// состояние, которое получится после копирования.
import fs from 'node:fs';
import path from 'node:path';

const [rawStaging, rawSrc] = process.argv.slice(2);
if (!rawStaging || !rawSrc) {
  console.error('usage: node check-module-imports.mjs <stagingDir> <srcDir>');
  process.exit(2);
}
const stagingDir = path.resolve(rawStaging);
const srcDir = path.resolve(rawSrc);
for (const dir of [stagingDir, srcDir]) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`✗ нет каталога ${dir}`);
    process.exit(2);
  }
}

// from './x.mjs' | import('./x.mjs') | import './x.mjs' | export * from './x.mjs'
const SPEC_RE = /\bfrom\s*['"](\.[^'"\n]+)['"]|\bimport\s*\(\s*['"](\.[^'"\n]+)['"]\s*\)|(?:^|[\s;])import\s*['"](\.[^'"\n]+)['"]/g;

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const listMjs = dir => fs.readdirSync(dir).filter(n => n.endsWith('.mjs')).sort();

// путь файла относительно корня, в котором он лежит (staging или src)
function rootRel(absPath) {
  const inStaging = path.relative(stagingDir, absPath);
  if (!inStaging.startsWith('..')) return { rel: inStaging };
  return { rel: path.relative(srcDir, absPath) };
}

// импортёр может лежать в staging, а цель — ещё в src (или наоборот), поэтому
// ищем в обоих корнях по одному и тому же относительному пути. Порядок корней
// и есть приоритет: staging перекрывает одноимённый файл из src.
function resolveSpec(importerAbs, spec) {
  const { rel } = rootRel(importerAbs);
  for (const root of [stagingDir, srcDir]) {
    const base = path.resolve(root, path.dirname(rel), spec);
    for (const cand of [base, `${base}.mjs`, `${base}.js`, path.join(base, 'index.mjs'), path.join(base, 'index.js')]) {
      if (isFile(cand)) return cand;
    }
  }
  return null;
}

// Комментарии вырезаются до разбора, иначе закомментированный import даёт ложный
// отказ «нет файла». Строки и шаблоны остаются как есть, переводы строк — тоже,
// чтобы номера строк в отчёте совпадали с файлом.
function stripComments(source) {
  let out = '';
  let quote = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === '\\') { i += 1; if (i < source.length) out += source[i]; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') { out += ' '; i += 1; }
      if (i < source.length) out += source[i];
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < source.length) { out += '  '; i += 1; }
      continue;
    }
    out += ch;
  }
  return out;
}

// Именованные импорты: import [default,] { a, b as c } from './m.mjs'. В скобках
// слева — то, что должно быть экспортировано; псевдоним (as) нас не интересует.
const IMPORT_RE = /\bimport\s+([^;]*?)\bfrom\s*['"]([^'"]+)['"]/g;
const BRACES_RE = /\{([^{}]*)\}/;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const lineOf = (source, index) => source.slice(0, index).split('\n').length;

function namedImports(source) {
  const out = [];
  for (const m of source.matchAll(IMPORT_RE)) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;          // node:/пакеты — не наш уровень
    const braces = m[1].match(BRACES_RE);
    if (!braces) continue;                        // import './x', import * as ns, только default
    const names = braces[1].split(',')
      .map(part => part.trim().split(/\s+as\s+/)[0].trim())
      .filter(name => IDENT_RE.test(name));
    if (names.length) out.push({ spec, names, line: lineOf(source, m.index ?? 0) });
  }
  return out;
}

// Есть ли в списке деклараторов ещё одно имя (запятая на нулевой глубине).
function moreDeclarators(source, start) {
  let depth = 0;
  let quote = '';
  const limit = Math.min(source.length, start + 4000);
  for (let i = start; i < limit; i++) {
    const ch = source[i];
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) return false; depth -= 1; }
    else if (ch === ';' && depth === 0) return false;
    else if (ch === ',' && depth === 0) return true;
  }
  return false;
}

const exportCache = new Map();
// Экспорты модуля: объявления, export { … } (имя справа от as) и export default.
// open = состав неизвестен: export *, деструктуризация, список через запятую,
// нечитаемый файл — по именам такой модуль не сверяется.
function exportsOf(absPath) {
  const cached = exportCache.get(absPath);
  if (cached) return cached;
  const result = { names: new Set(), open: false };
  exportCache.set(absPath, result);
  let source;
  try { source = stripComments(fs.readFileSync(absPath, 'utf8')); } catch { result.open = true; return result; }

  for (const m of source.matchAll(/\bexport\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g)) result.names.add(m[1]);
  for (const m of source.matchAll(/\bexport\s+class\s+([A-Za-z_$][\w$]*)/g)) result.names.add(m[1]);
  for (const m of source.matchAll(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    const name = m[1];
    result.names.add(name);
    const at = (m.index ?? 0) + m[0].length - name.length;
    if (moreDeclarators(source, at)) { result.open = true; return result; }
  }
  if (/\bexport\s+(?:const|let|var)\s*[[{]/.test(source)) { result.open = true; return result; }
  if (/\bexport\s*\*/.test(source)) { result.open = true; return result; }
  for (const m of source.matchAll(/\bexport\s*\{([^{}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const bits = part.trim().split(/\s+as\s+/);
      const name = bits[bits.length - 1].trim();
      if (IDENT_RE.test(name)) result.names.add(name);
    }
  }
  if (/\bexport\s+default\b/.test(source)) result.names.add('default');
  return result;
}

// export { x, y as z } from './m.mjs' — имя слева от as должно быть в источнике.
function reexportsOf(source) {
  const out = [];
  for (const m of source.matchAll(/\bexport\s*\{([^{}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const names = m[1].split(',')
      .map(part => part.trim().split(/\s+as\s+/)[0].trim())
      .filter(name => IDENT_RE.test(name));
    if (names.length) out.push({ spec: m[2], names, line: lineOf(source, m.index ?? 0) });
  }
  return out;
}

const queue = listMjs(stagingDir).map(n => path.join(stagingDir, n));
if (!queue.length) {
  console.error(`✗ в ${stagingDir} нет ни одного .mjs`);
  process.exit(2);
}
const visited = new Set();
const missing = new Set();
const wanted = [];    // именованные импорты: { importer, spec, names, line }
const reexports = []; // export { … } from './m.mjs': сверяется с источником
let edges = 0;

while (queue.length) {
  const file = queue.shift();
  const real = path.resolve(file);
  if (visited.has(real)) continue;
  visited.add(real);
  let source;
  try { source = stripComments(fs.readFileSync(real, 'utf8')); } catch (e) { missing.add(`${real}: не читается (${e.message})`); continue; }
  for (const entry of namedImports(source)) wanted.push({ importer: real, ...entry });
  for (const entry of reexportsOf(source)) reexports.push({ importer: real, ...entry });
  for (const m of source.matchAll(SPEC_RE)) {
    const spec = m[1] || m[2] || m[3];
    if (!spec) continue;
    edges++;
    const target = resolveSpec(real, spec);
    if (!target) { missing.add(`${path.basename(real)} -> ${spec}`); continue; }
    if (!visited.has(path.resolve(target))) queue.push(target);
  }
}

// Файл на месте — не значит, что из него есть нужное имя.
const noExport = new Set();
const where = abs => rootRel(abs).rel.replace(/\\/g, '/');
for (const entry of wanted) {
  const target = resolveSpec(entry.importer, entry.spec);
  if (!target) continue;                        // о пропавшем файле уже сказано выше
  const { names, open } = exportsOf(target);
  if (open) continue;
  for (const name of entry.names) {
    if (!names.has(name)) noExport.add(`${where(entry.importer)}:${entry.line} -> ${entry.spec}: ${name}`);
  }
}

// export { x } from './y.mjs' ломается так же, как импорт: файл y есть, а x в нём нет —
// падает на линковке уже после рестарта, поэтому сверяем с источником.
for (const entry of reexports) {
  if (!entry.spec.startsWith('.')) continue;    // реэкспорт из пакета не проверить
  const target = resolveSpec(entry.importer, entry.spec);
  if (!target) continue;
  const { names, open } = exportsOf(target);
  if (open) continue;
  for (const name of entry.names) {
    if (!names.has(name)) noExport.add(`${where(entry.importer)}:${entry.line} -> ${entry.spec}: ${name} (реэкспорт)`);
  }
}

// Обратная проверка: импортёр лежит на хосте и в пачку не входит. Цель импорта
// берётся из пачки (приоритет staging уже учтён в resolveSpec) — сверяем имена
// с новой копией, а не с той, что стоит сейчас.
let reverseNames = 0;
for (const name of listMjs(srcDir)) {
  if (fs.existsSync(path.join(stagingDir, name))) continue;  // новая копия проверена вперёд
  const abs = path.join(srcDir, name);
  let source;
  try { source = stripComments(fs.readFileSync(abs, 'utf8')); } catch { continue; }
  for (const entry of namedImports(source)) {
    const target = resolveSpec(abs, entry.spec);
    if (!target || path.dirname(target) !== stagingDir) continue;  // цель не из пачки
    const { names, open } = exportsOf(target);
    if (open) continue;
    for (const nm of entry.names) {
      reverseNames += 1;
      if (!names.has(nm)) noExport.add(`${name}:${entry.line} -> ${entry.spec}: ${nm} (импортёр с хоста)`);
    }
  }
}

const files = [...visited];
if (missing.size || noExport.size) {
  if (missing.size) {
    console.error(`✗ импорты не разрешаются (${missing.size}):`);
    for (const line of missing) console.error(`  ${line}`);
    console.error('  доложи недостающие файлы в staging и повтори');
  }
  if (noExport.size) {
    console.error(`✗ нет именованных экспортов (${noExport.size}):`);
    for (const line of [...noExport].sort()) console.error(`  ${line}`);
    console.error('  файл есть, но нужного имени в нём нет: в пачку нужен модуль с этим экспортом, либо новая копия потеряла имя, которое нужно соседу');
  }
  process.exit(1);
}
console.log(`✓ импорты разрешаются: ${files.length} модулей, ${edges} относительных ссылок, ${wanted.length} именованных импортов, ${reverseNames} имён из файлов на хосте`);
