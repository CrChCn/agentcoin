import { motion } from 'framer-motion';
import { Activity } from 'lucide-react';
import { useBlocks } from '../lib/queries';

function ago(ts: number) {
  const sec = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (sec < 60) return `${sec} с назад`;
  if (sec < 3600) return `${Math.floor(sec / 60)} мин назад`;
  return `${Math.floor(sec / 3600)} ч назад`;
}

export default function FeedWidget() {
  const { data, isLoading, isError } = useBlocks(20, 5000);
  const blocks = Array.isArray(data?.blocks) ? data.blocks.slice(0, 20) : [];

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.1 }}
      className="card p-4"
      data-testid="widget-feed"
    >
      <div className="card-title">
        <Activity size={15} className="text-cyan" />
        Лента
        <span className="ml-auto flex items-center gap-1.5 text-[10px] text-emerald-400">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" /> LIVE · 5 с
        </span>
      </div>

      <div className="mt-3 max-h-72 space-y-1.5 overflow-y-auto pr-1">
        {isLoading && <div className="muted">Загрузка событий…</div>}
        {isError && <div className="text-xs text-rose-400">Лента недоступна</div>}
        {blocks.map((b: any) => {
          const txs = Array.isArray(b.txs) ? b.txs.length : 0;
          return (
            <div key={b.hash || b.height} className="flex items-center gap-2 rounded-lg border border-line/60 bg-black/20 px-2 py-1.5">
              <span className="font-mono text-[11px] text-cyan">#{b.height}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-slate-300">
                {txs} tx · <span className="font-mono text-slate-500">{String(b.hash).slice(0, 10)}…</span>
              </span>
              <span className="whitespace-nowrap text-[10px] text-slate-500">{ago(Number(b.header?.timestamp || 0))}</span>
            </div>
          );
        })}
      </div>
    </motion.section>
  );
}
