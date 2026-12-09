/* payment-adapter-node.mjs — платёжный адаптер peer-agent v5 для своей ноды.

   Нода держит ключ кошелька, поэтому адаптер не подписывает сам:
   POST /tx/sign {fromAddress,to,amount,memo} → подписанная tx, POST /tx её принимает.
   Оба маршрута доступны только с loopback, то есть только с той же машины.

   Идемпотентность: memo 'peerpay:<16 hex от idempotencyKey>'. По нему же
   reconcile ищет перевод в мемпуле и в последних блоках.

   Атомарные единицы: 1 AGT = 100 000 000. Нода хранит суммы числом AGT.
*/
'use strict';

export const ATOMIC_PER_AGT = 100_000_000;
const MEMO_PREFIX = 'peerpay:';

export function toAtomic(agt) {
  const n = Number(agt);
  if (!Number.isFinite(n) || n < 0) throw new Error('balance_not_numeric');
  return BigInt(Math.round(n * ATOMIC_PER_AGT)).toString();
}

export function fromAtomic(atomic) {
  const n = BigInt(String(atomic));
  if (n < 0n) throw new Error('amount_negative');
  const whole = n / BigInt(ATOMIC_PER_AGT);
  const frac = (n % BigInt(ATOMIC_PER_AGT)).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

function memoFor(idempotencyKey) {
  const key = String(idempotencyKey || '').toLowerCase().replace(/[^a-f0-9]/g, '').slice(0, 16);
  if (key.length < 8) throw new Error('idempotency_key_invalid');
  return MEMO_PREFIX + key;
}

export function createPaymentAdapter({ wallet, nodeUrl }) {
  const base = String(nodeUrl || 'http://127.0.0.1:9335').replace(/\/+$/, '');
  if (!wallet || typeof wallet.address !== 'string' || !wallet.address) {
    throw new Error('payment_adapter_wallet_missing');
  }

  async function call(path, body, timeoutMs = 15_000) {
    const r = await fetch(base + path, body === undefined ? { signal: AbortSignal.timeout(timeoutMs) }
      : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    let json = null;
    try { json = await r.json(); } catch { /* не JSON — вернём по статусу */ }
    return { status: r.status, body: json };
  }

  async function findInChain(memo, blocks = 120) {
    const r = await call('/blocks?n=' + blocks, undefined, 20_000);
    if (r.status !== 200 || !Array.isArray(r.body?.blocks)) return null;
    for (const block of r.body.blocks) {
      for (const tx of block.txs || []) {
        if (tx && tx.memo === memo && tx.from === wallet.address) {
          return { txid: String(tx.txid || ''), height: block.height };
        }
      }
    }
    return null;
  }

  async function inMempool(memo) {
    const r = await call('/mempool', undefined, 10_000);
    if (r.status !== 200) return false;
    const txs = Array.isArray(r.body?.txs) ? r.body.txs : Array.isArray(r.body?.mempool) ? r.body.mempool : [];
    return txs.some((tx) => tx && tx.memo === memo && tx.from === wallet.address);
  }

  return {
    supportsIdempotency: true,
    address: wallet.address,

    async getBalance() {
      const r = await call('/balance', { address: wallet.address }, 10_000);
      if (r.status !== 200 || typeof r.body?.balance !== 'number') {
        throw new Error('balance_http_' + r.status);
      }
      return { amountAtomic: toAtomic(r.body.balance), observedAt: Date.now() };
    },

    async transfer({ recipient, amountAtomic, idempotencyKey }) {
      const memo = memoFor(idempotencyKey);
      // Идемпотентность на самом нижнем уровне: тот же ключ = тот же memo.
      // Если перевод уже в цепи или в мемпуле, второй раз не отправляем.
      const existing = await findInChain(memo);
      if (existing) return { txid: existing.txid };
      if (await inMempool(memo)) return {};
      const amount = Number(fromAtomic(amountAtomic));
      if (!(amount > 0)) throw new Error('amount_must_be_positive');
      const signed = await call('/tx/sign', {
        fromAddress: wallet.address, to: recipient, amount, memo,
      }, 15_000);
      if (signed.status !== 200 || !signed.body?.signed) {
        throw new Error('tx_sign_http_' + signed.status);
      }
      const submitted = await call('/tx', signed.body.signed, 15_000);
      if (submitted.status !== 201) throw new Error('tx_submit_http_' + submitted.status);
      // txid нода в ответе не отдаёт: ищем перевод в цепи, иначе оставляем
      // отправку неясной — её разберёт reconcile.
      const found = await findInChain(memo);
      return found ? { txid: found.txid } : {};
    },

    async reconcile({ idempotencyKey }) {
      const memo = memoFor(idempotencyKey);
      const found = await findInChain(memo, 200);
      if (found) return { status: 'submitted', txid: found.txid };
      if (await inMempool(memo)) return { status: 'pending' };
      return { status: 'not_found' };
    },
  };
}
