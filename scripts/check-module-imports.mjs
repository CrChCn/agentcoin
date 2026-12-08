#!/usr/bin/env node
// check-module-imports.mjs — проверка, что относительные импорты модулей ноды
// разрешаются, ЕЩЁ ДО копирования и рестарта. Ловит случай «привёз node.mjs,
// а новый seeds.mjs забыл»: раньше такой деплой падал уже в юните.
//
// Вторая проверка — именованные экспорты: import { x } from './m.mjs', где в m.mjs
// такого экспорта нет. Такое не ловится наличием файла (на node2/node3 расходились
// ws.mjs и assistant-service.mjs) и падает уже после рестарта, в юните.
// Проверяются только статические import { … }; import * as ns и default-импорт
// сверять не с чем. Файл с export * из неизвестного источника считается «открытым»
// и по именам не проверяется — иначе были бы ложные отказы.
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

// Именованные импорты: import [default,] { a, b as c } from './m.mjs'. В скобках
// слева — то, что должно быть экспортировано; псевдоним (as) нас не интересует.
const IMPORT_RE = /\bimport\s+([^;]*?)\bfrom\s*['"]([^'"]+)['"]/g;
const BRACES_RE = /\{([^{}]*)\}/;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const lineOf = (source, index) => source.slice(0, index).split('\n').length;

function namedImports(source) {
  const out = [];
  for (const m of source.matchAll(IMPORT_RE)) {
    const clause = m[1];
    const spec = m[2];
    if (!spec.startsWith('.')) continue;          // node:/пакеты — не наш уровень
    const braces = clause.match(BRACES_RE);
    if (!braces) continue;                        // import './x', import * as ns, только default
    const names = braces[1].split(',')
      .map(part => part.trim().split(/\s+as\s+/)[0].trim())
      .filter(name => IDENT_RE.test(name));
    if (names.length) out.push({ spec, names, line: lineOf(source, m.index ?? 0) });
  }
  return out;
}

// Экспорты модуля: объявления, export { … } (берётся имя справа от as — именно оно
// и экспортируется), export * from './x' (раскрывается, если источник относительный).
// open = состав экспортов неизвестен (export * из внешнего модуля, цикл, битый файл).
const DECL_RES = [
  /\bexport\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
  /\bexport\s+class\s+([A-Za-z_$][\w$]*)/g,
];
const BRACE_EXPORT_RE = /\bexport\s*\{([^{}]*)\}/g;
const STAR_EXPORT_RE = /\bexport\s*\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s*)?from\s*['"]([^'"]+)['"]/g;
// export { x, y as z } from './m.mjs' — имя слева от as должно быть в источнике.
const REEXPORT_RE = /\bexport\s*\{([^{}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
const exportCache = new Map();

// Строка до закрывающей скобки/точки с запятой на нулевой глубине: скобки, строки
// и шаблоны внутри инициализаторов не обрывают список деклараторов.
function declaratorText(source, after) {
  let depth = 0;
  let quote = '';
  let i = after;
  const limit = Math.min(source.length, after + 4000);
  for (; i < limit; i++) {
    const ch = source[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) break; depth--; }
    else if (ch === ';' && depth === 0) break;
  }
  return source.slice(after, i);
}

function splitTop(text) {
  const out = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out;
}

function closingBracket(text, start) {
  const pair = { '{': '}', '[': ']' }[text[start]];
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === text[start]) depth++;
    else if (text[i] === pair && --depth === 0) return i;
  }
  return -1;
}

// export const a = 1, b = 2 и export const { a, b } = obj: имена всех деклараторов,
// а не только первого (иначе b «пропадал» и импорт b давал ложный отказ).
function declaredNames(source) {
  const names = [];
  for (const m of source.matchAll(/\bexport\s+(?:const|let|var)\s+/g)) {
    const after = (m.index ?? 0) + m[0].length;
    for (const raw of splitTop(declaratorText(source, after))) {
      const part = raw.trim();
      if (!part) continue;
      if (part.startsWith('{') || part.startsWith('[')) {
        const close = closingBracket(part, 0);
        for (const piece of splitTop(part.slice(1, close < 0 ? part.length : close))) {
          const name = piece.trim().replace(/^\.\.\./, '').split(/[:=]/)[0].trim();
          if (IDENT_RE.test(name)) names.push(name);
        }
        continue;
      }
      const name = (part.match(/^[A-Za-z_$][\w$]*/) || [])[0];
      if (name) names.push(name);
    }
  }
  return names;
}

function reexportsOf(source) {
  const out = [];
  for (const m of source.matchAll(REEXPORT_RE)) {
    const names = m[1].split(',')
      .map(part => part.trim().split(/\s+as\s+/)[0].trim())
      .filter(name => IDENT_RE.test(name));
    if (names.length) out.push({ spec: m[2], names, line: lineOf(source, m.index ?? 0) });
  }
  return out;
}

function exportsOf(absPath, seen = new Set()) {
  const cached = exportCache.get(absPath);
  if (cached) return cached;
  const result = { names: new Set(), open: false };
  if (seen.has(absPath)) { result.open = true; return result; } // цикл: полный состав не вывести
  seen.add(absPath);
  let source;
  try { source = fs.readFileSync(absPath, 'utf8'); } catch { result.open = true; return result; }
  for (const re of DECL_RES) for (const m of source.matchAll(re)) result.names.add(m[1]);
  for (const name of declaredNames(source)) result.names.add(name);
  for (const m of source.matchAll(BRACE_EXPORT_RE)) {
    for (const part of m[1].split(',')) {
      const bits = part.trim().split(/\s+as\s+/);
      const name = bits[bits.length - 1].trim();
      if (IDENT_RE.test(name)) result.names.add(name);
    }
  }
  for (const m of source.matchAll(STAR_EXPORT_RE)) {
    const alias = m[1];
    const spec = m[2];
    if (alias) { result.names.add(alias); continue; }
    const target = spec.startsWith('.') ? resolveSpec(absPath, spec) : null;
    if (!target) { result.open = true; continue; }
    const inner = exportsOf(target, seen);
    for (const name of inner.names) result.names.add(name);
    if (inner.open) result.open = true;
  }
  if (/\bexport\s+default\b/.test(source)) result.names.add('default');
  exportCache.set(absPath, result);
  return result;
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
  try { source = fs.readFileSync(real, 'utf8'); } catch (e) { missing.add(`${real}: не читается (${e.message})`); continue; }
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
    console.error('  файл есть, но нужного имени в нём нет: в пачку нужен модуль с этим экспортом');
  }
  process.exit(1);
}
console.log(`✓ импорты разрешаются: ${files.length} модулей, ${edges} относительных ссылок, ${wanted.length} именованных импортов`);
