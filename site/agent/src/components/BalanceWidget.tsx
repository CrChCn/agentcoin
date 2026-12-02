import { motion } from 'framer-motion';
import { RefreshCw, Send, Wallet } from 'lucide-react';
import { useMemo } from 'react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useBalance, useBlocks } from '../lib/queries';
import { useAgentStore } from '../lib/store';

function fmt(n: number) {
  return n.toLocaleString('ru-RU', { maximumFractionDigits: 3 });
}

export default function BalanceWidget() {
  const { address } = useAgentStore();
  const balance = useBalance(address);
  const blocks = useBlocks(50);
  const current = Number(balance.data?.balance ?? 0);

  const series = useMemo(() => {
    const list = blocks.data?.blocks;
    if (!Array.isArray(list) || list.length === 0) return [];
    let running = current;
    const out: { height: number; balance: number }[] = [];
    for (const block of list) {
      out.push({ height: block.height, balance: Number(running.toFixed(6)) });
      const txs = Array.isArray(block.txs) ? block.txs : [];
      for (const tx of txs) {
        if (tx.from === 'COINBASE') continue;
        const amount = Number(tx.amount) || 0;
        if (tx.to === address) running -= amount;
        if (tx.from === address) running += amount;
      }
    }
    return out.reverse();
  }, [blocks.data, current, address]);

  const delta = series.length > 1 ? current - series[0].balance : 0;

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.05 }}
      className="card p-4 md:col-span-2"
      data-testid="widget-balance"
    >
      <div className="card-title">
        <Wallet size={15} className="text-gold" />
        Баланс
        <span className="ml-auto text-[10px] uppercase tracking-wider text-slate-500">AGT · on-chain</span>
      </div>

      <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="font-mono text-3xl font-semibold text-white" data-testid="balance-value">
            {balance.isLoading ? '—' : fmt(current)}
            <span className="ml-2 text-sm text-gold">AGT</span>
          </div>
          <div className={`text-[11px] ${delta >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
            {delta >= 0 ? '+' : ''}
            {fmt(delta)} за 50 блоков
          </div>
        </div>
        <div className="flex gap-2">
          <button onClick={() => { balance.refetch(); blocks.refetch(); }} className="btn" aria-label="Обновить баланс">
            <RefreshCw size={13} /> Обновить
          </button>
          <a href="/wallet" className="btn btn-primary">
            <Send size={13} /> Отправить
          </a>
        </div>
      </div>

      <div className="mt-3 h-40 w-full">
        {series.length > 1 ? (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={series} margin={{ top: 4, right: 6, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id="bal" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#d9b46a" stopOpacity={0.5} />
                  <stop offset="100%" stopColor="#d9b46a" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#1c2740" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="height" tick={{ fill: '#64748b', fontSize: 10 }} tickLine={false} axisLine={false} minTickGap={28} />
              <YAxis tick={{ fill: '#64748b', fontSize: 10 }} tickLine={false} axisLine={false} width={54} domain={['auto', 'auto']} />
              <Tooltip
                contentStyle={{ background: '#0d1320', border: '1px solid #1c2740', borderRadius: 10, fontSize: 12 }}
                labelFormatter={(v) => `Блок ${v}`}
                formatter={(v: any) => [`${fmt(Number(v))} AGT`, 'Баланс']}
              />
              <Area type="monotone" dataKey="balance" stroke="#d9b46a" strokeWidth={2} fill="url(#bal)" />
            </AreaChart>
          </ResponsiveContainer>
        ) : (
          <div className="grid h-full place-items-center text-xs text-slate-500">
            {balance.error ? 'Баланс недоступен' : 'Загрузка истории цепи…'}
          </div>
        )}
      </div>
    </motion.section>
  );
}
