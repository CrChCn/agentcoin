import { motion } from 'framer-motion';
import { Vote } from 'lucide-react';
import { useGov } from '../lib/queries';

export default function VotesWidget() {
  const { data, isLoading, isError } = useGov();
  const proposals = Array.isArray(data?.proposals) ? data.proposals.slice(0, 3) : [];

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.25 }}
      className="card p-4"
      data-testid="widget-votes"
    >
      <div className="card-title">
        <Vote size={15} className="text-violet-300" />
        Голосования
        <span className="ml-auto text-[10px] text-slate-500">{data?.height ? `блок ${data.height}` : ''}</span>
      </div>

      <div className="mt-3 space-y-2.5">
        {isLoading && <div className="muted">Загрузка предложений…</div>}
        {isError && <div className="text-xs text-rose-400">Governance недоступен</div>}
        {proposals.map((p: any) => {
          const total = (p.yes || 0) + (p.no || 0) + (p.abstain || 0) || 1;
          const yes = Math.round(((p.yes || 0) / total) * 100);
          const no = Math.round(((p.no || 0) / total) * 100);
          return (
            <div key={p.ref} className="rounded-xl border border-line/70 bg-black/20 p-2.5">
              <div className="flex items-start gap-2">
                <span className="min-w-0 flex-1 text-[11px] font-medium leading-snug text-slate-200">{p.title}</span>
                <span
                  className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] uppercase ${
                    p.active ? 'bg-cyan/15 text-cyan' : p.passed ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-500/15 text-slate-400'
                  }`}
                >
                  {p.active ? 'active' : p.passed ? 'passed' : p.result || 'closed'}
                </span>
              </div>
              <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div className="bg-emerald-400" style={{ width: `${yes}%` }} />
                <div className="bg-rose-400" style={{ width: `${no}%` }} />
              </div>
              <div className="mt-1 flex justify-between text-[9px] text-slate-500">
                <span>yes {p.yes ?? 0}</span>
                <span>no {p.no ?? 0}</span>
                <span>abstain {p.abstain ?? 0}</span>
              </div>
            </div>
          );
        })}
      </div>
    </motion.section>
  );
}
