#!/usr/bin/env node
// check-site-pages.mjs — раскатка не должна оставить новую страницу без файла.
// node.mjs отдаёт страницы из site/ по литералам serveSitePage(res, '<page>').
// Проверяем, что для каждого литерала файл есть в staging (site/<page>) или уже
// стоит в src (site/<page>) — то же состояние, которое получится после копирования:
// staging перекрывает одноимённый файл из src.
//
// Использование:
//   node check-site-pages.mjs <stagingDir> <srcDir>
// stagingDir — что собираемся положить (модули сверху, страницы в site/),
// srcDir — что уже стоит на хосте.
import fs from 'node:fs';
import path from 'node:path';

const [rawStaging, rawSrc] = process.argv.slice(2);
if (!rawStaging || !rawSrc) {
  console.error('usage: node check-site-pages.mjs <stagingDir> <srcDir>');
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

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// node.mjs берём из staging (новая ревизия), иначе — тот, что стоит на хосте.
const nodeFile = isFile(path.join(stagingDir, 'node.mjs'))
  ? path.join(stagingDir, 'node.mjs')
  : isFile(path.join(srcDir, 'node.mjs')) ? path.join(srcDir, 'node.mjs') : null;
if (!nodeFile) {
  console.error(`✗ нет node.mjs ни в ${stagingDir}, ни в ${srcDir}`);
  process.exit(2);
}

let source;
try { source = fs.readFileSync(nodeFile, 'utf8'); } catch (error) {
  console.error(`✗ node.mjs не читается: ${error.message}`);
  process.exit(2);
}

// Объявление функции (function serveSitePage(res, page) {…} или стрелочную)
// убираем: иначе параметр page попадал в «вызовы с переменной».
// Заменяем пробелами, сохраняя переводы строк и смещения: ниже по смещению
// считается номер строки для отчёта.
const blank = (m) => m.replace(/[^\n]/g, ' ');
const code = source
  .replace(/(?:async\s+)?function\s+serveSitePage\s*\([^)]*\)\s*\{/g, blank)
  .replace(/(?:const|let|var)\s+serveSitePage\s*=\s*\([^)]*\)\s*=>/g, blank);

// Литерал: serveSitePage(res, 'reserve.html'). Разные имена аргумента-ответа
// (res, response) не важны — важен второй, литеральный.
const LITERAL_RE = /serveSitePage\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*(['"])([^'"\n]+)\1/g;
// Вызов с переменной: serveSitePage(res, p.slice(1)) — такую страницу из кода
// не вывести, поэтому честно сообщаем, что она вне проверки.
const DYNAMIC_RE = /serveSitePage\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*(?![^)]*['"])/g;

const lineOf = (index) => source.slice(0, index).split('\n').length;
const pages = new Map(); // page -> первая строка, где на него сослались
for (const match of code.matchAll(LITERAL_RE)) {
  const page = match[2].trim();
  if (!pages.has(page)) pages.set(page, lineOf(match.index ?? 0));
}
const dynamic = [...code.matchAll(DYNAMIC_RE)].length;

if (pages.size === 0) {
  console.log(`✓ node.mjs не ссылается на страницы site/ — проверять нечего`);
  process.exit(0);
}

const missing = [];
let staged = 0;
let inSrc = 0;
for (const [page, line] of pages) {
  const rel = path.posix.join('site', page.replace(/^\/+/, ''));
  if (isFile(path.join(stagingDir, rel))) { staged += 1; continue; }
  if (isFile(path.join(srcDir, rel))) { inSrc += 1; continue; }
  missing.push(`  ${rel} (node.mjs:${line})`);
}

if (missing.length) {
  console.error(`✗ нет страниц, на которые ссылается node.mjs (${missing.length}):`);
  for (const line of missing) console.error(line);
  console.error('  положи файлы в site/ staging-каталога и повтори');
  process.exit(1);
}
const note = dynamic ? `, ${dynamic} вызов(ов) с переменной вне проверки` : '';
console.log(`✓ страницы на месте: ${pages.size} (новых в пачке: ${staged}, уже на хосте: ${inSrc}${note})`);
