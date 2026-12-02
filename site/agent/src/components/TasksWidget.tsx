import { motion } from 'framer-motion';
import { CheckCircle2, ListChecks } from 'lucide-react';
import { useJobs } from '../lib/queries';

export default function TasksWidget() {
  const { data, isLoading, isError } = useJobs();
  const stats = data?.stats || {};
  const open = Array.isArray(data?.openJobs)
    ? data.openJobs
    : Array.isArray(data?.jobs)
      ? data.jobs.filter((j: any) => j && (j.status === 'open' || j.open === true))
      : [];

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.2 }}
      className="card p-4"
      data-testid="widget-tasks"
    >
      <div className="card-title">
        <ListChecks size={15} className="text-cyan" />
        Активные задачи
        <span className="ml-auto rounded-full border border-line px-2 py-0.5 text-[10px] text-slate-400">
          {open.length} в работе
        </span>
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
        {[
          ['Всего', stats.total],
          ['Выплачено', stats.paid],
          ['Возврат', stats.refunded],
        ].map(([label, value]) => (
          <div key={String(label)} className="rounded-xl border border-line/70 bg-black/20 py-2">
            <div className="font-mono text-sm text-white">{value ?? '—'}</div>
            <div className="text-[10px] text-slate-500">{label}</div>
          </div>
        ))}
      </div>

      <div className="mt-3 space-y-1.5">
        {isLoading && <div className="muted">Загрузка задач…</div>}
        {isError && <div className="text-xs text-rose-400">Джобборд недоступен</div>}
        {!isLoading && !isError && open.length === 0 && (
          <div className="flex items-center gap-2 rounded-xl border border-dashed border-line px-2.5 py-3 text-[11px] text-slate-500">
            <CheckCircle2 size={14} className="text-emerald-400" />
            Открытых задач нет — эскроу чист
          </div>
        )}
        {open.slice(0, 4).map((job: any, i: number) => (
          <a key={job.id || job.escId || i} href="/jobs" className="block rounded-lg border border-line/60 bg-black/20 px-2 py-1.5 text-[11px] text-slate-300 hover:border-cyan/40">
            {job.title || job.memo || job.id || `Задача ${i + 1}`}
          </a>
        ))}
      </div>
    </motion.section>
  );
}
