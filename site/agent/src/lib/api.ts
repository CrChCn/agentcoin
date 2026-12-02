export type DiagReq = {
  url: string;
  method: string;
  status: number | null;
  ms: number;
  ok: boolean;
  at: number;
};

type Listener = () => void;

const requests: DiagReq[] = [];
const errors: string[] = [];
const listeners = new Set<Listener>();

function emit() {
  listeners.forEach((l) => l());
}

export function subscribeDiag(fn: Listener) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getDiag() {
  return { requests: requests.slice(), errors: errors.slice() };
}

export function recordError(msg: string) {
  errors.unshift(`${new Date().toLocaleTimeString()} ${msg}`);
  if (errors.length > 20) errors.pop();
  emit();
}

export function installErrorHooks() {
  window.addEventListener('error', (e) => recordError(`error: ${e.message}`));
  window.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
    recordError(`unhandled: ${String(e.reason).slice(0, 160)}`);
  });
}

export async function jget<T = any>(url: string, signal?: AbortSignal): Promise<T> {
  const started = performance.now();
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal,
      credentials: 'omit',
    });
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* keep text */
    }
    requests.unshift({
      url,
      method: 'GET',
      status: res.status,
      ms: Math.round(performance.now() - started),
      ok: res.ok,
      at: Date.now(),
    });
    if (requests.length > 40) requests.pop();
    emit();
    if (!res.ok) {
      const reason = data && typeof data === 'object' ? data.error || data.reason : '';
      throw new Error(`HTTP ${res.status}${reason ? ` · ${reason}` : ''}`);
    }
    return data as T;
  } catch (err: any) {
    requests.unshift({
      url,
      method: 'GET',
      status: null,
      ms: Math.round(performance.now() - started),
      ok: false,
      at: Date.now(),
    });
    if (requests.length > 40) requests.pop();
    emit();
    throw err;
  }
}

export const ENDPOINTS = {
  info: '/api/v1/info',
  blocks: (n: number) => `/api/v1/blocks?n=${n}`,
  mempool: '/api/v1/mempool',
  balance: (address: string) => `/api/v1/balance?address=${encodeURIComponent(address)}`,
  gov: '/api/v1/gov/state',
  jobs: '/api/v1/jobs/state',
};
