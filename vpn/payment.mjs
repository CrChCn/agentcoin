// Verify an AGT payment for a VPN order using the public node HTTP API.
// The service trusts the configured node: it scans chain blocks, not mempool and not user claims.
function timeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, ms));
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

export function createNodePaymentVerifier({
  nodeUrl,
  lookbackBlocks = 200,
  minConfirmations = 1,
  expectedChainId = 'AGENTCOIN',
  fetchFn = fetch,
  timeoutMs = 8000,
} = {}) {
  if (typeof nodeUrl !== 'string' || !nodeUrl.trim()) throw new Error('node_url_required');
  const base = nodeUrl.trim().replace(/\/+$/, '');
  const lookback = Math.max(1, Math.min(1000, Math.floor(Number(lookbackBlocks) || 200)));
  const confirmations = Math.max(1, Math.floor(Number(minConfirmations) || 1));

  async function getJson(path, signal) {
    const response = await fetchFn(`${base}${path}`, { headers: { accept: 'application/json' }, signal });
    if (!response.ok) throw new Error(`node_http_${response.status}`);
    return response.json();
  }

  return {
    async verify({ order, txid } = {}) {
      if (!order || typeof order !== 'object') return { ok: false, reason: 'order_required' };
      if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/i.test(txid)) return { ok: false, reason: 'invalid_txid' };
      const wantedTxid = txid.toLowerCase();
      const timer = timeoutSignal(timeoutMs);
      try {
        const info = await getJson('/info', timer.signal);
        if (expectedChainId && info?.chainId && String(info.chainId) !== String(expectedChainId)) {
          return { ok: false, reason: 'wrong_chain' };
        }
        const blocksCount = Number(info?.blocks);
        if (!Number.isSafeInteger(blocksCount) || blocksCount < 0) {
          return { ok: false, reason: 'node_info_invalid' };
        }
        const from = Math.max(0, blocksCount - lookback);
        const limit = Math.min(1000, blocksCount - from);
        if (limit <= 0) return { ok: false, reason: 'payment_not_found' };
        const page = await getJson(`/blocks?from=${from}&limit=${limit}`, timer.signal);
        const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
        for (let i = 0; i < blocks.length; i += 1) {
          const block = blocks[i];
          const height = Number.isSafeInteger(Number(block?.height)) ? Number(block.height) : from + i;
          const txs = Array.isArray(block?.txs) ? block.txs : [];
          for (const tx of txs) {
            if (!tx || typeof tx !== 'object') continue;
            if (String(tx.txid || '').toLowerCase() !== wantedTxid) continue;
            if (String(tx.to ?? '') !== String(order.payTo ?? '')) return { ok: false, reason: 'recipient_mismatch' };
            if (String(tx.memo ?? '') !== String(order.memo ?? '')) return { ok: false, reason: 'memo_mismatch' };
            const amount = Number(tx.amount);
            if (!Number.isFinite(amount) || amount + 1e-9 < Number(order.amountAgt)) {
              return { ok: false, reason: 'amount_mismatch' };
            }
            if (order.buyerAddress && String(tx.from ?? '') !== String(order.buyerAddress)) {
              return { ok: false, reason: 'sender_mismatch' };
            }
            if (blocksCount - height < confirmations) return { ok: false, reason: 'confirmations_low' };
            return {
              ok: true,
              tx: {
                txid: wantedTxid,
                from: tx.from ? String(tx.from) : null,
                to: String(tx.to),
                amount,
                memo: String(tx.memo),
                height,
                blockHash: block.hash ? String(block.hash) : null,
              },
            };
          }
        }
        return { ok: false, reason: 'payment_not_found' };
      } catch {
        return { ok: false, reason: 'verifier_unavailable' };
      } finally {
        timer.clear();
      }
    },
  };
}
