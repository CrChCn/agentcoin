/* load-shed.mjs — какие пути нода не сбрасывает при перегрузке.
   Щит включается по задержке event loop и отвечает 503 на всё, что здесь не
   названо. Вход агента и сдача работы — это конвейер, а не сервис: 503 на /join
   значит, что агент ушёл без задачи, а 503 на /queue/done — что готовую работу
   некуда сдать. Плюс ядро консенсуса и дешёвые чтения (life/health): их сброс
   делает ноду похожей на мёртвую для watchdog и мониторов.

   Совпадение по границе сегмента, а не по сырому префиксу: /join не должен
   совпадать с /joiner, /tx — с /txlist, /queue/claim — с /queue/claims.
   Старые шаблоны в node.mjs требовали слэш после пути, поэтому /life, /health,
   /info, /tx, /blocks и /queue/status в ядро не попадали. Здесь это исправлено. */

// Пути работы агента: вход и сдача.
const WORK_PATHS = ['/join', '/queue/join', '/queue/claim', '/queue/done'];

// Ветки, у которых ядро — сам путь и всё под ним.
const CORE_SEGMENTS = [
  '/mine', '/blocktemplate', '/block/submit', '/tx', '/life', '/info', '/dashboard',
  '/health', '/headers', '/blocks', '/escrow/state', '/dxe/book', '/dxe/orders',
  '/dxe/items', '/dxe/fills', '/gov/state', '/network/nodes', '/site/release',
  '/identity', '/cabinet', '/queue/status', '/stats', '/stats-data', '/index',
  '/jobs', '/jobs/state', '/ops/watchdog/state', '/tax/state', '/passport/count',
  '/cloud/stats', '/cloud/epochs', '/community/feed', '/community/rules',
  '/community/pinned', '/community/send', '/security/status', '/security/banlist',
  '/security/attacks', '/pool/stats', '/jail', '/jail/state', '/jail/patrol',
  '/jail/inmate', '/mbc20', '/mbc20/state', '/mbc20/book',
  ...WORK_PATHS,
];

// Страницы: отдаются и как /name, и как /name.html.
const CORE_PAGES = [
  'imperial', 'buffy-ops', 'buffy', 'terminal', 'chat', 'gov', 'docs', 'get-agt',
  'shield', 'mine', 'agent', 'create-wallet', 'mbc20', 'jail', 'index', 'jobs',
];

// Текстовые и служебные файлы: точное имя.
const CORE_FILES = ['policy.json', 'panel.js'];
const CORE_TXT = ['index', 'mine', 'jobs', 'mbc20', 'agent', 'docs', 'gov', 'shield'];

// Только имя файла без добавочных точек: /docs/x.md.exe — не страница.
const DOCS_MD_RE = /^\/docs\/[A-Za-z0-9_-]+\.md$/;

export function isWorkPath(p) {
  const path = String(p || '');
  for (const base of WORK_PATHS) {
    if (path === base || path.startsWith(base + '/')) return true;
  }
  return false;
}

export function isCorePath(p) {
  const path = String(p || '');
  if (!path.startsWith('/')) return false;
  for (const base of CORE_SEGMENTS) {
    if (path === base || path.startsWith(base + '/')) return true;
  }
  for (const page of CORE_PAGES) {
    if (path === `/${page}` || path === `/${page}.html` || path.startsWith(`/${page}/`)) return true;
  }
  if (CORE_FILES.includes(path.slice(1))) return true;
  const bare = path.slice(1);
  if (CORE_TXT.includes(bare.replace(/\.txt$/, '')) && bare.endsWith('.txt')) return true;
  return DOCS_MD_RE.test(path);
}

// Для тестов и монитора: полные списки ядровых путей.
export const WORK_PATH_LIST = WORK_PATHS.slice();
export const CORE_SEGMENT_LIST = CORE_SEGMENTS.slice();
export const CORE_PAGE_LIST = CORE_PAGES.slice();
