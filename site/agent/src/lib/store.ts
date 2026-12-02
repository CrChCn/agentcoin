import { create } from 'zustand';

export const DEFAULT_ADDRESS = 'AGT11a01a612a422dff68f7558eefbd9ab3a991439a';

type Point = { t: number; v: number };

type AgentState = {
  handle: string;
  address: string;
  signedIn: boolean;
  history: Point[];
  setHandle: (handle: string) => void;
  logout: () => void;
  login: () => void;
  pushBalance: (v: number) => void;
};

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem('agent-center-profile') || '{}');
  } catch {
    return {};
  }
})();

function persist(state: Pick<AgentState, 'handle' | 'address' | 'signedIn' | 'history'>) {
  try {
    localStorage.setItem('agent-center-profile', JSON.stringify(state));
  } catch {
    /* storage disabled */
  }
}

export const useAgentStore = create<AgentState>((set, get) => ({
  handle: saved.handle || 'agent-001',
  address: saved.address || DEFAULT_ADDRESS,
  signedIn: saved.signedIn !== false,
  history: Array.isArray(saved.history) ? saved.history : [],
  setHandle: (handle) => {
    set({ handle });
    persist({ ...get(), handle });
  },
  logout: () => {
    set({ signedIn: false });
    persist({ ...get(), signedIn: false });
  },
  login: () => {
    set({ signedIn: true });
    persist({ ...get(), signedIn: true });
  },
  pushBalance: (v) => {
    const history = [...get().history, { t: Date.now(), v }].slice(-40);
    set({ history });
    persist({ ...get(), history });
  },
}));
