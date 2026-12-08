// module-revs.mjs — ревизии модулей ноды для /life и монитора дрейфа.
//
// Один короткий sha256 на файл плюс общий src по отсортированному списку
// «имя:хеш»: по общему видно, что набор разошёлся, по файлам — что именно
// не доехало или осталось лишним. Читается один раз при первом /life.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function moduleRevs(dir) {
  const modules = {};
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.mjs')).sort(); } catch { return { src: null, count: 0, modules }; }
  for (const name of names) {
    try { modules[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex').slice(0, 8); } catch {}
  }
  const listed = names.filter(n => modules[n]);
  const src = crypto.createHash('sha256').update(listed.map(n => `${n}:${modules[n]}`).join('\n')).digest('hex').slice(0, 12);
  return { src, count: listed.length, modules };
}
