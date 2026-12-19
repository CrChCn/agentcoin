// In-memory store with the same contract as d1-store.mjs. Used by local tests and smoke only.
import { ColonyError } from '../../../colony/protocol.mjs';

export function createMemoryStore() {
  const nodes = new Map();
  const locks = new Map();
  const payments = new Map();
  return {
    async getNode(id) {
      return nodes.has(id) ? structuredClone(nodes.get(id)) : null;
    },
    async listNodes() {
      return [...nodes.values()].map((node) => structuredClone(node)).sort((a, b) => a.createdAt - b.createdAt);
    },
    async countNodes() { return nodes.size; },
    async countChildren(parentId) {
      return [...nodes.values()].filter((node) => node.parentId === parentId).length;
    },
    async reserveSpawn({ parentId, parentDepth, reservationId, nowMs, ttlMs, maxNodes, maxChildren, maxDepth }) {
      for (const [key, lock] of locks) if (lock.expiresAt <= nowMs) locks.delete(key);
      if (parentDepth + 1 > maxDepth) return { ok: false, reason: 'max_depth' };
      if (locks.has(parentId)) return { ok: false, reason: 'spawn_in_progress' };
      if (nodes.size >= maxNodes) return { ok: false, reason: 'max_nodes' };
      if ([...nodes.values()].filter((node) => node.parentId === parentId).length >= maxChildren) {
        return { ok: false, reason: 'max_children' };
      }
      locks.set(parentId, { reservationId, expiresAt: nowMs + ttlMs });
      return { ok: true, reservationId, expiresAt: nowMs + ttlMs };
    },
    async releaseSpawn(reservationId) {
      for (const [key, lock] of locks) if (lock.reservationId === reservationId) locks.delete(key);
    },
    async recordPayment({ paymentRef, network, amountMicro, payer, nodeId, status = 'pending', createdAt }) {
      if (payments.has(paymentRef)) throw new ColonyError('payment_replayed', 409);
      payments.set(paymentRef, {
        paymentRef, network, amountMicro: String(amountMicro), payer: payer || null,
        nodeId: nodeId || null, status, createdAt,
      });
    },
    async getPayment(paymentRef) { return payments.has(paymentRef) ? structuredClone(payments.get(paymentRef)) : null; },
    async insertNode(node) {
      if (nodes.has(node.id)) throw new ColonyError('node_exists', 409);
      nodes.set(node.id, structuredClone(node));
    },
    async activateSpawn({ node, reservationId, paymentRef }) {
      if (nodes.has(node.id)) throw new ColonyError('node_exists', 409);
      if (!payments.has(paymentRef)) throw new ColonyError('payment_not_recorded', 500);
      nodes.set(node.id, structuredClone(node));
      const payment = payments.get(paymentRef);
      payment.status = 'active';
      payment.nodeId = node.id;
      for (const [key, lock] of locks) if (lock.reservationId === reservationId) locks.delete(key);
    },
  };
}
