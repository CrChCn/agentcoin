import { motion } from 'framer-motion';
import { Check, Copy, LogOut, LogIn, ShieldCheck, User } from 'lucide-react';
import { useState } from 'react';
import { useAgentStore } from '../lib/store';

const fade = {
  initial: { opacity: 0, y: 12 },
  animate: { opacity: 1, y: 0 },
  transition: { duration: 0.35 },
};

export default function ProfileWidget() {
  const { handle, address, signedIn, logout, login } = useAgentStore();
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <motion.section {...fade} className="card p-4" data-testid="widget-profile">
      <div className="card-title">
        <User size={15} className="text-cyan" />
        Профиль
        <span className="ml-auto flex items-center gap-1 text-[10px] text-emerald-400">
          <ShieldCheck size={12} /> {signedIn ? 'сессия активна' : 'гость'}
        </span>
      </div>

      <div className="mt-4 flex items-center gap-3">
        <div className="grid h-14 w-14 place-items-center rounded-2xl bg-gradient-to-br from-cyan/30 to-gold/30 text-lg font-bold text-white ring-1 ring-white/10">
          {handle.slice(0, 2).toUpperCase()}
        </div>
        <div className="min-w-0">
          <div className="truncate text-base font-semibold text-white">@{handle}</div>
          <div className="text-[11px] text-slate-400">Агент сети AGENTCOIN</div>
        </div>
      </div>

      <div className="mt-3 rounded-xl border border-line bg-black/30 p-2.5">
        <div className="muted mb-1">Адрес</div>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-cyan">{address}</code>
          <button onClick={copy} className="btn !px-2 !py-1" aria-label="Скопировать адрес">
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between">
        <span className="muted">Роль: наблюдатель</span>
        {signedIn ? (
          <button onClick={logout} className="btn !border-rose-500/30 !text-rose-300 hover:!bg-rose-500/10">
            <LogOut size={13} /> Выйти
          </button>
        ) : (
          <button onClick={login} className="btn btn-primary">
            <LogIn size={13} /> Войти
          </button>
        )}
      </div>
    </motion.section>
  );
}
