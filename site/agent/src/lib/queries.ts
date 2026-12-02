import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ENDPOINTS, jget } from '../lib/api';

const fetchJson = <T = any>(url: string) => jget<T>(url);

export function useInfo() {
  return useQuery({
    queryKey: ['info'],
    queryFn: () => fetchJson(ENDPOINTS.info),
    refetchInterval: 10000,
  });
}

export function useBlocks(n = 20, interval = 0) {
  return useQuery({
    queryKey: ['blocks', n],
    queryFn: () => fetchJson(ENDPOINTS.blocks(n)),
    refetchInterval: interval || false,
  });
}

export function useBalance(address: string) {
  return useQuery({
    queryKey: ['balance', address],
    queryFn: () => fetchJson(ENDPOINTS.balance(address)),
    refetchInterval: 15000,
  });
}

export function useGov() {
  return useQuery({
    queryKey: ['gov'],
    queryFn: () => fetchJson(ENDPOINTS.gov),
    refetchInterval: 30000,
  });
}

export function useJobs() {
  return useQuery({
    queryKey: ['jobs'],
    queryFn: () => fetchJson(ENDPOINTS.jobs),
    refetchInterval: 15000,
  });
}

export function useMempool() {
  return useQuery({
    queryKey: ['mempool'],
    queryFn: () => fetchJson(ENDPOINTS.mempool),
    refetchInterval: 5000,
  });
}

export function useRefreshAll() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['balance'] }),
        qc.invalidateQueries({ queryKey: ['blocks'] }),
        qc.invalidateQueries({ queryKey: ['jobs'] }),
        qc.invalidateQueries({ queryKey: ['gov'] }),
      ]);
    },
  });
}
