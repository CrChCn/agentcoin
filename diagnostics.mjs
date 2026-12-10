/* diagnostics.mjs — машинная диагностика ноды (ТЗ 2026-12-10, этап 2).
   Чистая сборка снимка: цепь и очередь только читаются, ничего не пишется.
   Ответ годится для сверки нод между собой и для мониторов. */
'use strict';
import { chainWork, computeBlockHash } from './core.mjs';

export const DIAGNOSTICS_SCHEMA = 'agentcoin.diagnostics/1';

const num = (v) => (Number.isFinite(v) ? v : 0);

export function buildDiagnostics({
  chain = [],
  peers = {},
  queue = {},
  now = Date.now(),
  uptimeSec = null,
  runtime = null,
} = {}) {
  const blocks = Array.isArray(chain) ? chain : [];
  const tip = blocks.length ? blocks[blocks.length - 1] : null;
  const genesisHeader = blocks.length && blocks[0] && blocks[0].header ? blocks[0].header : null;
  const tipHeader = tip && tip.header ? tip.header : null;

  let work = '0';
  if (blocks.length) {
    try { work = chainWork(blocks).toString(); }
    catch { work = '0'; } // битый хвост не должен валить диагностику
  }

  const inbound = num(peers.inbound);
  const outbound = num(peers.outbound);
  const peerCount = Number.isFinite(peers.peer_count) ? peers.peer_count : inbound + outbound;

  return {
    schema: DIAGNOSTICS_SCHEMA,
    now,
    chainId: tipHeader ? (tipHeader.chainId || null) : null,
    genesisHash: genesisHeader ? computeBlockHash(genesisHeader) : null,
    tipHeight: tip ? (Number.isFinite(tip.height) ? tip.height : blocks.length - 1) : null,
    tipHash: tip ? (tip.hash || null) : null,
    chainWork: work,
    blockCount: blocks.length,
    peerCount,
    peers: {
      inbound,
      outbound,
      subnetsOk: typeof peers.subnetsOk === 'boolean' ? peers.subnetsOk : null,
    },
    queue: {
      waiting: num(queue.waiting),
      onDuty: num(queue.onDuty),
      head: queue.head || null,
      oldestOnDutyMs: Number.isFinite(queue.oldestOnDutyMs) ? queue.oldestOnDutyMs : null,
    },
    uptimeSec: Number.isFinite(uptimeSec) ? uptimeSec : null,
    runtime: runtime || null,
    note: 'read-only снимок: chainId/genesisHash/tip/chainWork + пиры и очередь',
  };
}
