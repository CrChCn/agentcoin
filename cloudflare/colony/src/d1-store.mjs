// D1 repository for Worker nodes, spawn locks and payments.
import { ColonyError } from '../../../colony/protocol.mjs';

function rowToNode(row) {
  if (!row) return null;
  let publicKey = null;
  let services = [];
  try { publicKey = JSON.parse(row.public_key_jwk); } catch {}
  try { services = JSON.parse(row.services_json || '[]'); } catch {}
  return {
    id: row.id,
    parentId: row.parent_id ?? null,
    depth: Number(row.depth),
    name: row.name,
    publicKey,
    apiBase: row.api_base,
    status: row.status,
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
    services,
  };
}

function isUniqueError(error) {
  return /UNIQUE|constraint/i.test(String(error && (error.message || error)));
}

export function createD1Store(db) {
  if (!db || typeof db.prepare !== 'function') throw new ColonyError('d1_binding_missing', 500);
  return {
    async getNode(id) {
      const row = await db.prepare('SELECT * FROM nodes WHERE id = ?').bind(id).first();
      return rowToNode(row);
    },
    async listNodes() {
      const res = await db.prepare('SELECT * FROM nodes ORDER BY created_at ASC').all();
      return (res?.results || []).map(rowToNode);
    },
    async countNodes() {
      const row = await db.prepare('SELECT COUNT(*) AS n FROM nodes').first();
      return Number(row?.n || 0);
    },
    async countChildren(parentId) {
      const row = await db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE parent_id = ?').bind(parentId).first();
      return Number(row?.n || 0);
    },
    async reserveSpawn({ parentId, parentDepth, reservationId, nowMs, ttlMs, maxNodes, maxChildren, maxDepth }) {
      await db.prepare('DELETE FROM spawn_locks WHERE expires_at <= ?').bind(nowMs).run();
      if (parentDepth + 1 > maxDepth) return { ok: false, reason: 'max_depth' };
      const lock = await db.prepare('SELECT reservation_id FROM spawn_locks WHERE parent_id = ?').bind(parentId).first();
      if (lock) return { ok: false, reason: 'spawn_in_progress' };
      const nodes = await db.prepare('SELECT COUNT(*) AS n FROM nodes').first();
      if (Number(nodes?.n || 0) >= maxNodes) return { ok: false, reason: 'max_nodes' };
      const children = await db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE parent_id = ?').bind(parentId).first();
      if (Number(children?.n || 0) >= maxChildren) return { ok: false, reason: 'max_children' };
      try {
        await db.prepare('INSERT INTO spawn_locks (parent_id, reservation_id, expires_at) VALUES (?, ?, ?)')
          .bind(parentId, reservationId, nowMs + ttlMs).run();
      } catch (error) {
        if (isUniqueError(error)) return { ok: false, reason: 'spawn_in_progress' };
        throw error;
      }
      return { ok: true, reservationId, expiresAt: nowMs + ttlMs };
    },
    async releaseSpawn(reservationId) {
      await db.prepare('DELETE FROM spawn_locks WHERE reservation_id = ?').bind(reservationId).run();
    },
    async recordPayment({ paymentRef, network, amountMicro, payer, nodeId, status = 'pending', createdAt }) {
      try {
        await db.prepare('INSERT INTO payments (payment_ref, network, amount_micro, payer, node_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(paymentRef, network, String(amountMicro), payer || null, nodeId || null, status, createdAt).run();
      } catch (error) {
        if (isUniqueError(error)) throw new ColonyError('payment_replayed', 409);
        throw error;
      }
    },
    async getPayment(paymentRef) {
      const row = await db.prepare('SELECT * FROM payments WHERE payment_ref = ?').bind(paymentRef).first();
      return row || null;
    },
    async insertNode(node) {
      try {
        await db.prepare('INSERT INTO nodes (id, parent_id, depth, name, public_key_jwk, api_base, status, created_at, last_seen_at, services_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(
            node.id, node.parentId ?? null, node.depth, node.name, JSON.stringify(node.publicKey),
            node.apiBase, node.status || 'online', node.createdAt, node.lastSeenAt ?? node.createdAt,
            JSON.stringify(node.services || []),
          ).run();
      } catch (error) {
        if (isUniqueError(error)) throw new ColonyError('node_exists', 409);
        throw error;
      }
    },
    async activateSpawn({ node, reservationId, paymentRef }) {
      const statements = [
        db.prepare('INSERT INTO nodes (id, parent_id, depth, name, public_key_jwk, api_base, status, created_at, last_seen_at, services_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(
            node.id, node.parentId ?? null, node.depth, node.name, JSON.stringify(node.publicKey),
            node.apiBase, node.status || 'online', node.createdAt, node.lastSeenAt ?? node.createdAt,
            JSON.stringify(node.services || []),
          ),
        db.prepare("UPDATE payments SET status = 'active', node_id = ? WHERE payment_ref = ?").bind(node.id, paymentRef),
        db.prepare('DELETE FROM spawn_locks WHERE reservation_id = ?').bind(reservationId),
      ];
      await db.batch(statements);
    },
  };
}
