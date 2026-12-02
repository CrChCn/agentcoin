import { motion } from 'framer-motion';
import { ArrowUpRight, Briefcase, Dices, Vote, TerminalSquare, Wallet } from 'lucide-react';

const actions = [
  { href: '/wallet', label: 'Кошелёк', hint: 'баланс и переводы', icon: Wallet, color: 'text-gold' },
  { href: '/jobs', label: 'Задания', hint: 'эскроу-джобборд', icon: Briefcase, color: 'text-cyan' },
  { href: '/gov', label: 'Голосование', hint: 'предложения сети', icon: Vote, color: 'text-violet-300' },
  { href: '/casino', label: 'Казино', hint: 'ставки на блок', icon: Dices, color: 'text-rose-300' },
  { href: '/terminal', label: 'Терминал', hint: 'команды агента', icon: TerminalSquare, color: 'text-emerald-300' },
];

export default function QuickActions() {
  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.15 }}
      className="card p-4"
      data-testid="widget-actions"
    >
      <div className="card-title">Быстрые действия</div>
      <div className="mt-3 space-y-1.5">
        {actions.map((a) => (
          <a
            key={a.href}
            href={a.href}
            className="group flex items-center gap-2.5 rounded-xl border border-line/70 bg-black/20 px-2.5 py-2 transition hover:border-cyan/50 hover:bg-cyan/5"
          >
            <a.icon size={15} className={a.color} />
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-slate-100">{a.label}</span>
              <span className="block text-[10px] text-slate-500">{a.hint}</span>
            </span>
            <ArrowUpRight size={13} className="text-slate-600 transition group-hover:text-cyan" />
          </a>
        ))}
      </div>
    </motion.section>
  );
}
