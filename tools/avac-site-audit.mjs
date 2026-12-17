#!/usr/bin/env node
// avac-site-audit.mjs — боевой аудит публичного сайта agentcoin.work (только GET, без записи на сервере).
// Обходит страницы с главной, собирает инвентарь: заголовки, кнопки, формы, ссылки, ассеты,
// проверяет ответы 4xx/5xx и подозрительные тексты. Отчёт: JSON + краткая сводка.
//   node tools/avac-site-audit.mjs [baseUrl]
import fs from 'node:fs';
import path from 'node:path';

const BASE = (process.argv[2] || process.env.AUDIT_BASE || 'https://agentcoin.work').replace(/\/$/, '');
const MAX_PAGES = Number(process.env.AUDIT_MAX_PAGES || 140);
const OUT_JSON = process.env.AUDIT_OUT || path.join(process.cwd(), 'tmp-audit-crawl.json');
const UA = 'AgentcoinAudit/1.0 (+https://agentcoin.work)';

const SKIP_PREFIX = ['/cabinet/', '/api/v1/', '/_next/', '/agent/message', '/history/'];
const SKIP_EXT = /\.(png|jpe?g|gif|svg|ico|webp|css|js|mjs|json|txt|md|zip|tar\.gz|wasm|xml|woff2?|ttf|mp4|webm|pdf|sh|py)$/i;
const SUSPECT = [
  [/\bTODO\b|\bFIXME\b/, 'TODO/FIXME'],
  [/lorem ipsum/i, 'lorem'],
  [/\bundefined\b|\bNaN\b/, 'undefined/NaN'],
  [/Авгур|AUGUR/, 'старое имя AUGUR/Авгур'],
  [/casino|лотере|lottery/i, 'казино/лотерея'],
  [/coming soon|скоро будет|в разработке/i, 'заглушка'],
  [/example\.com|localhost:\d+/, 'тестовый адрес'],
];

const norm = (u, from) => {
  try {
    const url = new URL(u, from);
    if (url.origin !== new URL(BASE).origin) return null;
    return url.pathname.replace(/\/index\.html$/, '/') || '/';
  } catch { return null; }
};
const absUrl = (u, from) => { try { const x = new URL(u, from); return x.origin === new URL(BASE).origin ? x.href.replace(/#.*$/, '') : null; } catch { return null; } };

async function get(url, opts = {}) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'user-agent': UA, ...(opts.headers || {}) } });
    const text = opts.binary ? '' : await r.text();
    return { status: r.status, finalUrl: r.url, type: r.headers.get('content-type') || '', size: Number(r.headers.get('content-length') || text.length), ms: Date.now() - t0, text };
  } catch (e) {
    return { status: 0, finalUrl: url, type: '', size: 0, ms: Date.now() - t0, text: '', error: String(e.message || e) };
  }
}

const uniq = (a) => [...new Set(a)];
const strip = (s) => s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();

const pages = new Map();
const queue = ['/', '/llms.txt', '/api', '/docs', '/agent-room', '/stream', '/mine', '/mine.html', '/tasks', '/skills', '/status', '/ops', '/en', '/ru', '/avac', '/online'];
const seenAssets = new Map();
let fetched = 0;

async function auditPage(pathname) {
  const url = BASE + pathname;
  const r = await get(url, { headers: { accept: 'text/html,application/xhtml+xml,text/plain,*/*' } });
  const html = r.text || '';
  const isHtml = /text\/html/i.test(r.type) || /<!doctype html|<html/i.test(html.slice(0, 400));
  const rec = { path: pathname, status: r.status, finalUrl: r.finalUrl, type: r.type, size: r.size, ms: r.ms, html: isHtml };
  if (r.error) rec.error = r.error;
  if (isHtml) {
    rec.title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]?.trim() || null;
    rec.lang = (html.match(/<html[^>]*\blang=["']([^"']+)/i) || [])[1] || null;
    rec.h1 = uniq([...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => strip(m[1])).filter(Boolean));
    rec.buttons = uniq([...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/gi)].map(m => strip(m[1])).filter(Boolean));
    rec.links = uniq([...html.matchAll(/<a\b[^>]*href=["']([^"']+)["']/gi)].map(m => m[1]));
    rec.scripts = uniq([...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map(m => m[1]));
    rec.assets = uniq([...html.matchAll(/<(?:img|source|video|audio|link)\b[^>]*\b(?:src|href)=["']([^"']+)["']/gi)].map(m => m[1]).filter(u => !/^(data:|mailto:|tel:|#)/i.test(u))).slice(0, 80);
    rec.forms = (html.match(/<form\b/gi) || []).length;
    rec.ids = (html.match(/\bid=["'][^"']+["']/gi) || []).length;
    rec.textLen = strip(html).length;
    const text = strip(html);
    rec.suspects = SUSPECT.filter(([re]) => re.test(text)).map(([, name]) => name);
    if (!rec.title) rec.suspects.push('нет <title>');
    if (!rec.h1.length && rec.textLen > 200) rec.suspects.push('нет <h1>');
    for (const l of rec.links) {
      const n = norm(l, r.finalUrl || url);
      if (n && !pages.has(n) && !SKIP_PREFIX.some(p => n.startsWith(p)) && !SKIP_EXT.test(n) && queue.length + pages.size < MAX_PAGES) queue.push(n);
    }
  }
  pages.set(pathname, rec);
  return rec;
}

async function main() {
  while (queue.length && pages.size < MAX_PAGES) {
    const batch = queue.splice(0, 6).filter(p => !pages.has(p));
    if (!batch.length) continue;
    await Promise.all(batch.map(async (p) => { try { await auditPage(p); } catch (e) { pages.set(p, { path: p, status: 0, error: String(e) }); } }));
    fetched += batch.length;
    if (fetched % 30 === 0) process.stderr.write(`… ${pages.size} страниц\n`);
  }
  // Проверка всех внутренних ссылок/скриптов/ассетов (уникальные URL, HEAD/GET)
  const urls = new Map();
  for (const p of pages.values()) {
    const base = p.finalUrl || BASE + p.path;
    for (const u of [...(p.links || []), ...(p.scripts || []), ...(p.assets || [])]) {
      const a = absUrl(u, base);
      if (!a) continue;
      const clean = a.replace(/\?.*$/, '');
      if (/\/api\/v1\//.test(clean)) continue;
      if (/\/(api|health|life|info|stats|mempool|trust|providers|site\/release|skills\.json|llms\.txt)$/.test(clean) && clean.startsWith(BASE)) {
        if (!urls.has(clean)) urls.set(clean, { kind: 'link', from: p.path });
      } else if (!urls.has(clean)) urls.set(clean, { kind: p.scripts?.some(s => absUrl(s, base) === a) ? 'script' : 'asset', from: p.path });
    }
  }
  const list = [...urls.keys()].slice(0, 400);
  const check = {};
  for (let i = 0; i < list.length; i += 8) {
    await Promise.all(list.slice(i, i + 8).map(async (u) => {
      const r = await get(u, { binary: true });
      check[u] = { status: r.status, type: r.type, size: r.size, ms: r.ms, from: urls.get(u).from, kind: urls.get(u).kind };
    }));
    process.stderr.write(`… ссылки ${Math.min(i + 8, list.length)}/${list.length}\n`);
  }
  // Машинные точки входа
  const probes = {};
  for (const p of ['/health', '/life', '/info', '/mempool', '/llms.txt', '/skills.json', '/api', '/agent-room.json', '/agent.txt', '/index.txt', '/docs.txt', '/mine.txt', '/jobs.txt', '/gov.txt', '/mbc20.txt', '/activity.txt', '/genesis.txt', '/shield.txt', '/workspace.txt', '/stream.json', '/settlement.json', '/tree.json', '/robots.txt', '/avac']) {
    const r = await get(BASE + p, { headers: { accept: 'text/plain,application/json,*/*', 'user-agent': 'AVAC-agent/1.0' } });
    probes[p] = { status: r.status, type: r.type, size: r.size };
  }
  const pageArr = [...pages.values()];
  const brokenPages = pageArr.filter(p => p.status >= 400 || p.status === 0).map(p => ({ path: p.path, status: p.status, error: p.error }));
  const brokenRefs = Object.entries(check).filter(([, v]) => v.status >= 400 || v.status === 0).map(([u, v]) => ({ url: u.replace(BASE, ''), status: v.status, kind: v.kind, from: v.from }));
  const suspectPages = pageArr.filter(p => p.suspects?.length).map(p => ({ path: p.path, suspects: p.suspects }));
  const out = {
    at: new Date().toISOString(), base: BASE,
    summary: {
      pages: pageArr.length,
      pagesOk: pageArr.filter(p => p.status === 200).length,
      brokenPages: brokenPages.length,
      refsChecked: Object.keys(check).length,
      brokenRefs: brokenRefs.length,
      buttonsUnique: uniq(pageArr.flatMap(p => p.buttons || [])).length,
      linksUnique: uniq(pageArr.flatMap(p => p.links || [])).length,
      suspectPages: suspectPages.length,
    },
    brokenPages, brokenRefs, suspectPages, probes,
    pages: pageArr.map(p => ({ ...p, links: undefined, assets: undefined, buttons: p.buttons || [] })),
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify({ ...out, checks: check }, null, 2));
  console.log(JSON.stringify(out.summary, null, 2));
  if (brokenPages.length) console.log('BROKEN PAGES:', JSON.stringify(brokenPages, null, 1));
  if (brokenRefs.length) console.log('BROKEN REFS:', JSON.stringify(brokenRefs.slice(0, 60), null, 1));
  if (suspectPages.length) console.log('SUSPECT:', JSON.stringify(suspectPages.slice(0, 40), null, 1));
  console.log('PROBES:', JSON.stringify(Object.fromEntries(Object.entries(probes).map(([k, v]) => [k, v.status]))));
  console.log('wrote', OUT_JSON);
}
main().catch(e => { console.error(e); process.exit(1); });
