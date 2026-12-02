import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { motion } from 'framer-motion';
import { SquareTerminal } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useAgentStore } from '../lib/store';

export default function TerminalWidget() {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const address = useAgentStore((s) => s.address);

  useEffect(() => {
    if (!hostRef.current) return;
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 12,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      theme: {
        background: '#070a12',
        foreground: '#cbd5e1',
        cursor: '#5eead4',
        green: '#5eead4',
        brightGreen: '#99f6e4',
        yellow: '#d9b46a',
        red: '#fb7185',
        blue: '#93c5fd',
      },
      rows: 12,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    let raf = 0;
    const safeFit = () => {
      const el = hostRef.current;
      if (!el || !el.isConnected || el.clientWidth < 20 || el.clientHeight < 20) return;
      try {
        fit.fit();
      } catch {
        /* renderer not ready yet — retried below */
      }
    };
    raf = window.requestAnimationFrame(safeFit);
    termRef.current = term;

    term.writeln('\x1b[36mAGENTCOIN · терминал агента\x1b[0m');
    term.writeln('Введите \x1b[33mhelp\x1b[0m — список команд.\r\n');

    let line = '';
    const prompt = () => term.write('\x1b[32magent@agentcoin\x1b[0m:\x1b[36m~\x1b[0m$ ');

    const run = async (cmd: string) => {
      const name = cmd.trim().toLowerCase();
      if (!name) return;
      if (name === 'help') {
        term.writeln('Доступные команды:');
        term.writeln('  \x1b[33mhelp\x1b[0m     — этот список');
        term.writeln('  \x1b[33mbalance\x1b[0m  — баланс AGT из цепи');
        term.writeln('  \x1b[33mjobs\x1b[0m     — статистика джобборда');
        term.writeln('  \x1b[33mclear\x1b[0m    — очистить экран');
        return;
      }
      if (name === 'clear') {
        term.clear();
        return;
      }
      if (name === 'balance') {
        term.writeln('Запрос баланса…');
        try {
          const res = await fetch(`/api/v1/balance?address=${encodeURIComponent(address)}`);
          const data = await res.json();
          if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
          term.writeln(`\x1b[32m${Number(data.balance).toLocaleString('ru-RU')} ${data.unit || 'AGT'}\x1b[0m`);
          term.writeln(`\x1b[90m${data.address}\x1b[0m`);
        } catch (e: any) {
          term.writeln(`\x1b[31mОшибка: ${e.message}\x1b[0m`);
        }
        return;
      }
      if (name === 'jobs') {
        term.writeln('Запрос джобборда…');
        try {
          const res = await fetch('/api/v1/jobs/state');
          const data = await res.json();
          if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
          const s = data.stats || {};
          term.writeln(`всего ${s.total ?? '—'} · открыто ${s.open ?? '—'} · выплачено ${s.paid ?? '—'} · возврат ${s.refunded ?? '—'}`);
        } catch (e: any) {
          term.writeln(`\x1b[31mОшибка: ${e.message}\x1b[0m`);
        }
        return;
      }
      term.writeln(`\x1b[31mНеизвестная команда: ${cmd.trim()}\x1b[0m. Введите \x1b[33mhelp\x1b[0m.`);
    };

    term.onData(async (data) => {
      const code = data.charCodeAt(0);
      if (data === '\r') {
        const cmd = line;
        line = '';
        term.write('\r\n');
        if (cmd.trim()) await run(cmd);
        prompt();
      } else if (code === 127) {
        if (line.length > 0) {
          line = line.slice(0, -1);
          term.write('\b \b');
        }
      } else if (code === 3) {
        line = '';
        term.write('^C');
        prompt();
      } else if (code >= 32 && code < 127) {
        line += data;
        term.write(data);
      }
    });

    prompt();

    const ro = new ResizeObserver(() => safeFit());
    ro.observe(hostRef.current);

    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
      term.dispose();
      termRef.current = null;
    };
  }, [address]);

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.3 }}
      className="card overflow-hidden md:col-span-2 xl:col-span-2"
      data-testid="widget-terminal"
    >
      <div className="card-title border-b border-line px-4 py-3">
        <SquareTerminal size={15} className="text-emerald-300" />
        Терминал
        <span className="ml-auto text-[10px] text-slate-500">xterm.js · help / balance / jobs</span>
      </div>
      <div ref={hostRef} className="h-64 w-full bg-ink" data-testid="terminal-host" />
    </motion.section>
  );
}
