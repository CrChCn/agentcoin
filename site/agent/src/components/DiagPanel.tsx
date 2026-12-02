import { Activity, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { getDiag, subscribeDiag } from '../lib/api';

export default function DiagPanel() {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(getDiag());

  useEffect(() => {
    setState(getDiag());
    return subscribeDiag(() => setState(getDiag()));
  }, []);

  useEffect(() => {
    (window as any).__agentDiag = {
      ...state,
      widgets: document.querySelectorAll('[data-testid^="widget-"]:not([data-testid="widget-grid"])').length,
      title: document.title,
    };
  }, [state]);

  const widgets = document.querySelectorAll('[data-testid^="widget-"]:not([data-testid="widget-grid"])').length;

  return (
    <div className="fixed bottom-3 right-3 z-50 print:hidden">
      {open && (
        <div className="mb-2 w-[330px] rounded-2xl border border-line bg-panel/95 p-3 shadow-glow" data-testid="diag-panel">
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-slate-200">
            <span>Диагностика · AC-2 / AC-5</span>
            <button onClick={() => setOpen(false)} aria-label="Закрыть диагностику">
              <X size={13} />
            </button>
          </div>
          <div className="mb-2 grid grid-cols-2 gap-1.5 text-[10px]">
            <div className="rounded-lg border border-line/70 bg-black/30 px-2 py-1">
              виджетов: <b className="text-cyan">{widgets}</b>
            </div>
            <div className="rounded-lg border border-line/70 bg-black/30 px-2 py-1">
              ошибок: <b className={state.errors.length ? 'text-rose-400' : 'text-emerald-400'}>{state.errors.length}</b>
            </div>
          </div>
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {state.requests.slice(0, 8).map((r, i) => (
              <div key={`${r.url}-${r.at}-${i}`} className="flex items-center gap-1.5 text-[10px]">
                <span
                  className={`rounded px-1 font-mono ${
                    r.ok ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300'
                  }`}
                >
                  {r.status ?? 'ERR'}
                </span>
                <span className="min-w-0 flex-1 truncate text-slate-400">{r.url.replace('/api/v1', '')}</span>
                <span className="text-slate-600">{r.ms}ms</span>
              </div>
            ))}
          </div>
          {state.errors.length > 0 && (
            <div className="mt-1 truncate text-[10px] text-rose-400" title={state.errors[0]}>
              {state.errors[0]}
            </div>
          )}
        </div>
      )}
      <button
        onClick={() => setOpen((v) => !v)}
        className="btn !rounded-full !border-cyan/40 !bg-panel !px-3 !py-2 text-[11px] shadow-glow"
        data-testid="diag-toggle"
      >
        <Activity size={13} className="text-cyan" /> Диагностика
      </button>
    </div>
  );
}
