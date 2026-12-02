import { motion } from 'framer-motion';
import { Github, ShieldCheck } from 'lucide-react';
import BalanceWidget from './components/BalanceWidget';
import DiagPanel from './components/DiagPanel';
import FeedWidget from './components/FeedWidget';
import ProfileWidget from './components/ProfileWidget';
import QuickActions from './components/QuickActions';
import TasksWidget from './components/TasksWidget';
import TerminalWidget from './components/TerminalWidget';
import VotesWidget from './components/VotesWidget';
import { useInfo, useMempool } from './lib/queries';

export default function App() {
  const info = useInfo();
  const mempool = useMempool();

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 border-b border-line/70 bg-ink/85 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-3">
          <div className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-cyan/30 to-gold/30 text-sm font-bold text-white ring-1 ring-white/10">
            ⚜
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-wide text-white">AGENTCOIN · Центр управления</div>
            <div className="text-[10px] text-slate-500">
              блок <span className="font-mono text-cyan">{info.data?.blocks ?? '—'}</span> · мемпул{' '}
              <span className="font-mono text-gold">{mempool.data?.count ?? '—'}</span> · 7 виджетов
            </div>
          </div>
          <div className="ml-auto hidden items-center gap-2 sm:flex">
            <span className="flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[10px] text-emerald-300">
              <ShieldCheck size={11} /> chain live
            </span>
            <a
              href="https://github.com/CrChCn/agentcoin"
              target="_blank"
              rel="noreferrer"
              className="btn !px-2 !py-1.5"
              aria-label="GitHub"
            >
              <Github size={13} />
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-5">
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="mb-4 flex flex-wrap items-end justify-between gap-2">
          <div>
            <h1 className="text-xl font-semibold text-white">Центр управления агентом</h1>
            <p className="text-xs text-slate-400">Профиль, баланс, лента, действия, задачи, голосования и терминал — на живых данных цепи.</p>
          </div>
          <div className="text-[10px] text-slate-500">React 18 · TanStack Query 5 · Zustand 4 · Recharts 2 · xterm 5</div>
        </motion.div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="widget-grid">
          <ProfileWidget />
          <BalanceWidget />
          <FeedWidget />
          <QuickActions />
          <TasksWidget />
          <VotesWidget />
          <TerminalWidget />
        </div>

        <footer className="mt-5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-600">
          <span>Данные: /api/v1/blocks · /api/v1/mempool · /api/v1/balance · /api/v1/jobs/state · /api/v1/gov/state</span>
          <span>AGENTCOIN · Центр управления агентом · v1.0</span>
        </footer>
      </main>

      <DiagPanel />
    </div>
  );
}
