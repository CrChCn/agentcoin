#!/usr/bin/env node
// inject-presence.mjs — добавляет <script src="/presence.js" defer></script> перед </body>
// во все HTML-страницы сайта (идемпотентно). Использование: node tools/inject-presence.mjs site
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] || 'site';
const EXCLUDE = new Set((process.env.EXCLUDE || '').split(',').map(s => s.trim()).filter(Boolean));
const TAG = '<script src="/presence.js" defer></script>';
let changed = 0, skipped = 0;
const list = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.html$/i.test(e.name)) list.push(p);
  }
})(root);
for (const f of list) {
  const rel = path.relative(root, f).split(path.sep).join('/');
  if (EXCLUDE.has(rel) || EXCLUDE.has(path.basename(rel))) { skipped++; continue; }
  let h = fs.readFileSync(f, 'utf8');
  if (h.includes('presence.js')) { skipped++; continue; }
  const i = h.toLowerCase().lastIndexOf('</body>');
  if (i < 0) { console.log('NO_BODY', rel); skipped++; continue; }
  const eol = h.includes('\r\n') ? '\r\n' : '\n';
  h = h.slice(0, i) + TAG + eol + h.slice(i);
  fs.writeFileSync(f, h);
  changed++;
}
console.log(`presence.js: added to ${changed} page(s), skipped ${skipped}`);
