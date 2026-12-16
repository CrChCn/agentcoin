'use client';
// DEDUP-20261118: шапка использует обычные <a> (полная перезагрузка с сервера).
// Клиентский Link перехватывал клик и показывал Next-главную по адресу /, тогда как
// сервер отдаёт / = imperial.html. Обычные ссылки убирают конкуренцию
// серверного и клиентского роутеров за один адрес (ТЗ §2, §5, §13).
import { usePathname } from 'next/navigation';
import { useLang } from '@/lib/i18n';
import { useApi, fmt } from '@/lib/api';

const NAV = [
  ['/', 'nav.home'], ['/mine', 'nav.mine'], ['/jobs', 'nav.jobs'], ['/mbc20', 'nav.mbc20'],
  ['/activity', 'nav.activity'], ['/agt-wallet.html', 'nav.wallet'], ['/agent', 'nav.agent'], ['/docs', 'nav.docs'],
  ['/genesis', 'nav.genesis'], ['/gov', 'nav.gov'], ['/shield', 'nav.shield'],
];

// Живая высота цепи в шапке: сеть видна с любой страницы, ссылка ведёт на /activity.
// Число — только из /api/v1/info; пока ответа нет, показываем «…», а не ноль.
function LiveHeight() {
  const { t, locale } = useLang();
  const info = useApi('/api/v1/info', 20000);
  const h = info.data ? (info.data.blocks ?? info.data.height) : null;
  return (
    <a href="/activity" title={t('live.tip')}
      className="hidden items-center gap-2 rounded-full border border-[#1f3b2a] bg-[#0b1710]/80 px-2.5 py-1 shadow-[inset_0_1px_0_rgba(255,255,255,.05)] md:inline-flex">
      <span className="live-dot inline-block h-1.5 w-1.5 rounded-full bg-[#39d98a] shadow-[0_0_10px_rgba(57,217,138,.9)]" />
      <span className="text-[10px] font-bold tracking-[.15em] text-[#39d98a]">{t('live.badge')}</span>
      <span className="num font-mono text-[11px] text-[#7fdcae]">{h != null ? '#' + fmt(h, 0, locale) : '…'}</span>
    </a>
  );
}

export function Header() {
  const { lang, setLang, t } = useLang();
  const path = usePathname();
  return (
    <header className="sticky top-0 z-50 border-b border-white/[.06] bg-[#070a10]/75 backdrop-blur-xl">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
        <a href="/" className="mr-1 flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-gradient-to-br from-[#f5cf4d] to-[#b0830c] text-[14px] text-black/80 shadow-[0_8px_20px_-8px_rgba(232,185,35,.9)]">⚜</span>
          <span className="bg-gradient-to-r from-[#f5cf4d] to-[#c9a227] bg-clip-text text-[15px] font-extrabold tracking-[.14em] text-transparent">AGENTCOIN</span>
        </a>
        <LiveHeight />
        <nav className="flex flex-wrap items-center gap-0.5 text-[13px]">
          {NAV.map(([href, k]) => {
            const active = path === href;
            return (
              <a key={href} href={href}
                className={`rounded-xl px-2.5 py-1.5 transition-colors ${active
                  ? 'bg-gradient-to-b from-[#e8b923]/20 to-[#e8b923]/5 text-[#f5cf4d] shadow-[inset_0_0_0_1px_rgba(232,185,35,.28)]'
                  : 'text-[#a7afbb] hover:bg-white/[.05] hover:text-white'}`}>
                {t(k)}
              </a>
            );
          })}
          <a href="/stream"
            className={`rounded-xl px-2.5 py-1.5 transition-colors ${path === '/stream'
              ? 'bg-gradient-to-b from-[#e8b923]/20 to-[#e8b923]/5 text-[#f5cf4d] shadow-[inset_0_0_0_1px_rgba(232,185,35,.28)]'
              : 'text-[#a7afbb] hover:bg-white/[.05] hover:text-white'}`}>
            {t('nav.stream')}
          </a>
        </nav>
        <div className="ml-auto flex gap-1 rounded-xl border border-white/[.06] bg-white/[.03] p-0.5">
          {['ru', 'en'].map((l) => (
            <button key={l} onClick={() => setLang(l)}
              className={`rounded-lg px-2.5 py-1 text-[11px] font-bold transition-colors ${lang === l ? 'bg-[#e8b923] text-black' : 'text-[#8b93a1] hover:text-white'}`}>
              {l.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
    </header>
  );
}

// Появление при скролле — чистый CSS (animation-timeline: view()), без JS:
// если браузер не поддерживает, карточка просто видна, контент не прячется.
export function Card({ title, children, right, className = '' }) {
  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`);
    e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`);
  };
  return (
    <section onPointerMove={onMove} className={`glass reveal lift p-4 ${className}`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="flex min-w-0 items-center gap-2 text-[13px] font-bold uppercase tracking-[.14em] text-[#e8b923]">
          <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-gradient-to-b from-[#f5cf4d] to-[#e8b923]/25" />
          <span className="truncate">{title}</span>
        </h2>
        {right}
      </div>
      {children}
    </section>
  );
}

// Плитка для bento-сетки: одно число, подпись, тонкая полоса акцента.
export function Stat({ label, value, sub, tone = 'gold', className = '' }) {
  const tones = {
    gold: 'from-[#f5cf4d] to-[#e8b923]/10',
    cyan: 'from-[#5ee6ff] to-[#5ee6ff]/10',
    green: 'from-[#39d98a] to-[#39d98a]/10',
    dim: 'from-[#8b93a1] to-[#8b93a1]/10',
  };
  return (
    <div className={`glass lift relative overflow-hidden p-4 ${className}`}>
      <span className={`absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r ${tones[tone] || tones.gold}`} />
      <div className="truncate text-2xl font-extrabold tracking-tight text-[#eef3f9]">{value}</div>
      <div className="mt-1 text-[11px] uppercase tracking-[.1em] text-[#7f8794]">{label}</div>
      {sub && <div className="mt-0.5 text-[11px] text-[#5c6672]">{sub}</div>}
    </div>
  );
}

export function Stale({ show, t }) {
  if (!show) return null;
  return <span className="rounded-full border border-[#4a3608] bg-[#3a2b00] px-2 py-0.5 text-[11px] text-[#ffd75e]">{t('stale')}</span>;
}

export function Donut({ parts }) {
  // parts: [{value, color}]
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  let acc = 0;
  const segs = parts.map((p) => {
    const frac = p.value / total;
    const s = { ...p, a0: acc * 2 * Math.PI - Math.PI / 2, a1: (acc + frac) * 2 * Math.PI - Math.PI / 2 };
    acc += frac;
    return s;
  });
  const R = 54, CX = 70, CY = 70;
  return (
    <svg viewBox="0 0 140 140" className="h-36 w-36">
      {segs.map((s, i) => {
        const large = s.a1 - s.a0 > Math.PI ? 1 : 0;
        const x0 = CX + R * Math.cos(s.a0), y0 = CY + R * Math.sin(s.a0);
        const x1 = CX + R * Math.cos(s.a1), y1 = CY + R * Math.sin(s.a1);
        if (s.a1 - s.a0 >= 2 * Math.PI - 0.001)
          return <circle key={i} cx={CX} cy={CY} r={R} fill="none" stroke={s.color} strokeWidth="20" />;
        return <path key={i} d={`M${CX},${CY} L${x0},${y0} A${R},${R} 0 ${large} 1 ${x1},${y1} Z`} fill={s.color} opacity="0.9" />;
      })}
      <circle cx={CX} cy={CY} r={34} fill="#0d121b" />
    </svg>
  );
}

export function Foot() {
  const { t } = useLang();
  return (
    <footer className="mt-6 border-t border-white/[.05] bg-[#070a10]/60">
      <div className="mx-auto max-w-6xl px-4 py-7 text-center text-xs text-[#5c6672]">
        AGENTCOIN · {t('foot.note')}
      </div>
    </footer>
  );
}
