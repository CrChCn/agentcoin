// x402 v2 (exact, EVM EIP-3009) — минимальный сервер без зависимостей.
// Проверка и расчёт платежа идут через внешний facilitator (по умолчанию PayAI,
// без API-ключа, 1 000 бесплатных кредитов на адрес payTo). Ключей продавца
// здесь нет: payTo — публичный адрес приёма.
//
// Устойчивость: каждый этап платежа фиксируется в журнале состояний
// (CREATED → VERIFIED → PREPARED → SETTLEMENT_PENDING → SETTLED →
// DELIVERY_PENDING → DELIVERED / FAILED / RECONCILIATION_REQUIRED / REFUNDED).
// Повторная выдача результата возможна только после проверки привязки запроса,
// плательщика, получателя, актива, сети, суммы и точного совпадения подписанной
// авторизации, которую facilitator уже проверил до расчёта.
import crypto from 'node:crypto';

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

export const X402_DEFAULTS = Object.freeze({
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC на Base
  assetName: 'USD Coin',
  assetVersion: '2',
  facilitatorUrl: 'https://facilitator.payai.network',
  maxTimeoutSeconds: 60,
});

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

export function loadX402Config(env = process.env) {
  const enabled = env.AGT_X402_ENABLED === '1';
  const payTo = String(env.AGT_X402_PAYTO || '').trim();
  const network = String(env.AGT_X402_NETWORK || X402_DEFAULTS.network).trim();
  const asset = String(env.AGT_X402_ASSET || X402_DEFAULTS.asset).trim();
  const assetName = String(env.AGT_X402_ASSET_NAME || X402_DEFAULTS.assetName);
  const assetVersion = String(env.AGT_X402_ASSET_VERSION || X402_DEFAULTS.assetVersion);
  const facilitatorUrl = String(env.AGT_X402_FACILITATOR_URL || X402_DEFAULTS.facilitatorUrl).trim().replace(/\/+$/, '');
  const timeoutMs = Math.max(1000, Number(env.AGT_X402_TIMEOUT_MS) || 15000);
  let urlOk = false;
  try {
    const u = new URL(facilitatorUrl);
    urlOk = u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname));
  } catch { urlOk = false; }
  const ok = Boolean(enabled && ADDR_RE.test(payTo) && /^eip155:\d+$/.test(network) && ADDR_RE.test(asset) && urlOk);
  return { ok, enabled: ok, payTo, network, asset, assetName, assetVersion, facilitatorUrl, timeoutMs, maxTimeoutSeconds: X402_DEFAULTS.maxTimeoutSeconds };
}

export function buildRequirement(config, { amountAtomic, resourceUrl, maxTimeoutSeconds } = {}) {
  return {
    scheme: 'exact',
    network: config.network,
    amount: String(amountAtomic),
    asset: config.asset,
    payTo: config.payTo,
    maxTimeoutSeconds: maxTimeoutSeconds || config.maxTimeoutSeconds || X402_DEFAULTS.maxTimeoutSeconds,
    extra: { name: config.assetName || 'USD Coin', version: config.assetVersion || '2' },
  };
}

export function buildPaymentRequired({ config, requirement, resource, error, bazaar }) {
  return {
    x402Version: 2,
    error: error || 'Payment required',
    resource: resource || { url: config.facilitatorUrl, mimeType: 'application/json' },
    accepts: [requirement],
    ...(bazaar ? { extensions: { bazaar } } : {}),
  };
}

/* Базовая проверка формы PaymentPayload до похода к facilitator.
   Криптографию (EIP-712/EIP-3009, баланс, nonce) проверяет facilitator.
   allowExpired нужен только для поиска ранее проверенной авторизации при
   безопасном восстановлении оплаченной операции. */
export function validatePaymentPayload(paymentPayload, requirement, nowSec = Math.floor(Date.now() / 1000), opts = {}) {
  const bad = (reason) => ({ ok: false, reason });
  if (!paymentPayload || typeof paymentPayload !== 'object' || Array.isArray(paymentPayload)) return bad('invalid_payload');
  if (paymentPayload.x402Version !== 2) return bad('invalid_x402_version');
  const acc = paymentPayload.accepted;
  if (!acc || typeof acc !== 'object') return bad('missing_accepted');
  if (acc.scheme !== 'exact') return bad('invalid_scheme');
  if (acc.network !== requirement.network) return bad('invalid_network');
  if (String(acc.asset || '').toLowerCase() !== requirement.asset.toLowerCase()) return bad('asset_mismatch');
  if (String(acc.payTo || '').toLowerCase() !== requirement.payTo.toLowerCase()) return bad('pay_to_mismatch');
  if (String(acc.amount) !== String(requirement.amount)) return bad('amount_mismatch');
  const pay = paymentPayload.payload;
  if (!pay || typeof pay !== 'object') return bad('missing_payload');
  const auth = pay.authorization;
  if (!auth || typeof auth !== 'object') return bad('missing_authorization');
  if (!ADDR_RE.test(String(auth.from || ''))) return bad('invalid_from');
  if (!ADDR_RE.test(String(auth.to || ''))) return bad('invalid_to');
  if (String(auth.to || '').toLowerCase() !== requirement.payTo.toLowerCase()) return bad('authorization_to_mismatch');
  if (String(auth.value) !== String(requirement.amount)) return bad('authorization_value_mismatch');
  if (!/^[0-9]+$/.test(String(auth.validAfter))) return bad('invalid_valid_after');
  if (!/^[0-9]+$/.test(String(auth.validBefore))) return bad('invalid_valid_before');
  if (!opts.allowExpired && Number(auth.validBefore) <= nowSec) return bad('authorization_expired');
  if (Number(auth.validAfter) > nowSec + 30) return bad('authorization_not_yet_valid');
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(auth.nonce || ''))) return bad('invalid_nonce');
  if (!/^0x[0-9a-fA-F]{130}$/.test(String(pay.signature || ''))) return bad('invalid_signature');
  return { ok: true };
}

// Идентификатор платежа: сеть + актив + плательщик + получатель + nonce.
// nonce сам по себе не является доказательством оплаты.
export function paymentIdentity(paymentPayload, requirement) {
  const acc = paymentPayload.accepted;
  const auth = paymentPayload.payload.authorization;
  const network = String(acc.network || requirement.network).toLowerCase();
  const asset = String(acc.asset || requirement.asset).toLowerCase();
  const payer = String(auth.from || '').toLowerCase();
  const payTo = String(auth.to || '').toLowerCase();
  const nonce = String(auth.nonce || '').toLowerCase();
  const authorizationId = 'auth_' + sha256(stableStringify({
    network, asset, from: payer, to: payTo, value: String(auth.value),
    validAfter: String(auth.validAfter), validBefore: String(auth.validBefore), nonce,
  })).slice(0, 40);
  const authSignatureHash = sha256(stableStringify({
    x402Version: paymentPayload.x402Version,
    accepted: { scheme: acc.scheme, network: acc.network, asset: String(acc.asset || ''), payTo: String(acc.payTo || ''), amount: String(acc.amount) },
    payload: {
      authorization: {
        from: String(auth.from || ''), to: String(auth.to || ''), value: String(auth.value),
        validAfter: String(auth.validAfter), validBefore: String(auth.validBefore), nonce,
      },
      signature: String(paymentPayload.payload.signature || ''),
    },
  }));
  const paymentKey = [network, asset, payer, payTo, nonce].join(':');
  const paymentId = 'pay_' + sha256('AGT-X402-PAYMENT\n' + paymentKey + '\n' + authSignatureHash).slice(0, 40);
  return { network, asset, payer, payTo, nonce, authorizationId, authSignatureHash, paymentKey, paymentId };
}

function decodeHeader(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (value.length > 16384) return null;
  try {
    const json = Buffer.from(value.trim(), 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function sanitizeReason(value) {
  return String(value || 'payment_invalid').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80);
}

function cloneJson(v) {
  try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); }
  catch { return null; }
}

export function createX402({ config, fetchFn = fetch, now = Date.now, onPaid = null, onPaymentFail = null, onReplay = null, onQuote = null, onAttempt = null, store = null, reconcilePayment = null } = {}) {
  const cfg = config || loadX402Config({});
  const localLocks = new Set();

  async function facilitatorPost(pathname, body) {
    const res = await fetchFn(`${cfg.facilitatorUrl}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, ok: res.ok, json, text };
  }

  const nowIso = () => new Date(now()).toISOString();

  function acquire(key) {
    if (store && typeof store.acquire === 'function') {
      const lock = store.acquire(key);
      if (!lock) return null;
      return lock;
    }
    if (localLocks.has(key)) return null;
    localLocks.add(key);
    return { release() { localLocks.delete(key); } };
  }

  function persist(record) {
    if (store && typeof store.save === 'function') return store.save(record);
    return record;
  }

  async function getRecord(key) {
    if (store && typeof store.get === 'function') return store.get(key);
    return null;
  }

  /* charge(): 402 → verify → prepare → settle → commit → 200.
     prepare() не меняет состояние (кроме безопасного резервирования, отменяемого abort()).
     commit() вызывается только после успешного расчёта в сети. */
  async function charge({ req, res, tool, amountAtomic, resource, bazaar, prepare, commit, abort, sendJson, extraHeaders, reconcile }) {
    const runAbort = async (prepared) => { try { if (typeof abort === 'function') await abort(prepared); } catch {} };
    const noteFail = (stage, reason) => { try { if (typeof onPaymentFail === 'function') onPaymentFail({ tool, stage, reason: sanitizeReason(reason || stage), at: nowIso() }); } catch {} };
    const baseHeaders = { 'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Idempotent-Replay', ...(extraHeaders || {}) };
    const send402 = (error, reason) => {
      const requirement = buildRequirement(cfg, { amountAtomic, resourceUrl: resource && resource.url });
      const body = buildPaymentRequired({ config: cfg, requirement, resource, error, bazaar });
      if (reason) body.errorReason = sanitizeReason(reason);
      const headers = { ...baseHeaders, 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(body)).toString('base64') };
      return sendJson(res, 402, body, headers);
    };
    if (!cfg.enabled) {
      return sendJson(res, 503, { ok: false, error: 'x402_not_configured', hint: 'Enable AGT_X402_ENABLED=1 and set AGT_X402_PAYTO on the node. — Включите AGT_X402_ENABLED=1 и задайте AGT_X402_PAYTO на ноде.' }, baseHeaders);
    }
    const requirement = buildRequirement(cfg, { amountAtomic, resourceUrl: resource && resource.url });
    const headerVal = req.headers['payment-signature'] || req.headers['x-payment'];
    if (!headerVal || typeof headerVal !== 'string') {
      try { if (typeof onQuote === 'function') onQuote({ tool }); } catch {}
      return send402('PAYMENT-SIGNATURE header is required');
    }
    try { if (typeof onAttempt === 'function') onAttempt({ tool }); } catch {}
    const paymentPayload = decodeHeader(headerVal);
    if (!paymentPayload) { noteFail('invalid_header', 'invalid_header'); return send402('invalid PAYMENT-SIGNATURE header'); }
    const nowSec = Math.floor(now() / 1000);
    // Сначала проверяем форму без срока действия: это нужно, чтобы найти уже
    // проверенную авторизацию и разрешить безопасное восстановление после истечения.
    const shape = validatePaymentPayload(paymentPayload, requirement, nowSec, { allowExpired: true });
    if (!shape.ok) { noteFail('invalid_payload', shape.reason); return send402(`invalid payment: ${shape.reason}`, shape.reason); }

    const auth = paymentPayload.payload.authorization;
    const id = paymentIdentity(paymentPayload, requirement);
    const requestHash = String((resource && resource.requestHash) || '');
    const lock = acquire(id.paymentKey);
    if (!lock) {
      return sendJson(res, 409, { ok: false, error: 'payment_in_progress', hint: 'The same payment is being processed; retry with the same PAYMENT-SIGNATURE. — Тот же платёж уже обрабатывается.' }, baseHeaders);
    }

    const paymentFromRecord = (rec) => ({
      rail: 'x402', network: rec.network || cfg.network,
      transaction: String(rec.transaction || (rec.settleResponse && rec.settleResponse.transaction) || ''),
      payer: (rec.payment && rec.payment.payer) || rec.payer || auth.from,
      amount: String(rec.amountAtomic ?? amountAtomic), asset: rec.asset || cfg.asset, payTo: rec.payTo || cfg.payTo,
      nonce: rec.nonce || id.nonce,
      resource: rec.resource || (resource && resource.url ? String(resource.url) : ''),
      requestHash: rec.requestHash || requestHash,
      paymentKey: rec.key || id.paymentKey,
      paymentId: rec.paymentId || id.paymentId,
      authorizationId: rec.authorizationId || id.authorizationId,
    });

    async function deliver(rec, prepared, payment, stateBefore) {
      let current = null;
      try { current = await getRecord(rec.key); } catch {}
      if (current && current.state === 'DELIVERED' && current.body) return sendReplay(current);
      // Фиксируем DELIVERY_PENDING до исполнения услуги/выплаты.
      const pending = { ...(current || rec), state: 'DELIVERY_PENDING', prepared: cloneJson(prepared), payment };
      let saved;
      try { saved = persist(pending); }
      catch (e) {
        logJournalError(tool, 'DELIVERY_PENDING', e);
        return sendJson(res, 500, { ok: false, error: 'payment_journal_write_failed', stage: 'delivery_pending', paymentKey: id.paymentKey, payment }, baseHeaders);
      }
      let final;
      try {
        final = commit ? await commit(prepared, payment) : prepared;
      } catch (e) {
        const code = (e && e.code) || 'commit_failed';
        const status = Number(e && e.status) || 500;
        try { persist({ ...saved, state: 'DELIVERY_PENDING', lastError: code }); } catch (we) { logJournalError(tool, 'DELIVERY_PENDING', we); }
        return sendJson(res, status, { ok: false, error: code, payment, paymentKey: id.paymentKey, state: 'DELIVERY_PENDING', recoverable: true, hint: 'Service is paid and not yet delivered. Retry with the same PAYMENT-SIGNATURE to recover; do not pay again. — Услуга оплачена, но не доставлена. Повторите с тем же PAYMENT-SIGNATURE; платить заново не нужно.' }, baseHeaders);
      }
      const settleResponse = rec.settleResponse || { success: true, transaction: payment.transaction, network: payment.network, payer: payment.payer };
      const headers = { ...baseHeaders, 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(settleResponse)).toString('base64') };
      const result = final && typeof final === 'object' && !Array.isArray(final) ? final : { result: final };
      const body = { ok: true, tool, ...result, payment };
      try {
        persist({ ...saved, state: 'DELIVERED', body, settleResponse, payment, deliveredAt: nowIso() });
      } catch (e) {
        logJournalError(tool, 'DELIVERED', e);
        return sendJson(res, 500, { ok: false, error: 'payment_journal_write_failed', stage: 'delivered', payment, paymentKey: id.paymentKey, state: 'DELIVERY_PENDING', recoverable: true }, baseHeaders);
      }
      return sendJson(res, 200, body, headers);
    }

    function logJournalError(t, stage, e) {
      try { console.error(`[x402] journal write failed tool=${t} stage=${stage}: ${e && e.code || e}`); } catch {}
    }

    function sendReplay(rec) {
      const headers = { ...baseHeaders, 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(rec.settleResponse || { success: true, transaction: rec.payment && rec.payment.transaction, network: rec.network || cfg.network })).toString('base64'), 'X-Idempotent-Replay': '1' };
      try { if (typeof onReplay === 'function') onReplay({ tool, paymentKey: rec.key, paymentId: rec.paymentId || id.paymentId, state: rec.state }); } catch {}
      return sendJson(res, 200, rec.body, headers);
    }

    try {
      let stored = await getRecord(id.paymentKey);
      if (stored) {
        const conflict = (reason) => sendJson(res, 409, { ok: false, error: 'payment_already_used', reason, hint: 'This payment is bound to another request, payer, recipient, asset, network, tool or amount. — Платёж привязан к другому запросу, плательщику, получателю, активу, сети, инструменту или сумме.' }, baseHeaders);
        if (stored.tool !== tool) return conflict('tool_mismatch');
        if (String(stored.amountAtomic) !== String(amountAtomic)) return conflict('amount_mismatch');
        if (String(stored.payTo || '').toLowerCase() !== String(cfg.payTo).toLowerCase()) return conflict('pay_to_mismatch');
        if (String(stored.asset || '').toLowerCase() !== String(cfg.asset).toLowerCase()) return conflict('asset_mismatch');
        if (String(stored.network || '').toLowerCase() !== String(cfg.network).toLowerCase()) return conflict('network_mismatch');
        if (String(stored.payer || '').toLowerCase() !== id.payer) return conflict('payer_mismatch');
        if (String(stored.nonce || '').toLowerCase() !== id.nonce) return conflict('nonce_mismatch');
        if (String(stored.requestHash || '') !== requestHash) return conflict('request_hash_mismatch');
        if (stored.authorizationId !== id.authorizationId) return conflict('authorization_mismatch');
        // Точное совпадение подписанной авторизации, которую facilitator проверил до settle.
        if (stored.authorizationSignatureHash !== id.authSignatureHash) return conflict('authorization_signature_mismatch');
        // Для возобновления/повтора срок действия авторизации может быть уже истёк;
        // подлинность доказывается точным совпадением ранее проверенной подписи.
        if (stored.state === 'FAILED' && !stored.retryable) {
          return sendJson(res, 402, { ok: false, error: 'payment_previously_failed', errorReason: stored.errorReason || 'failed', paymentKey: stored.key }, baseHeaders);
        }
        if (stored.state === 'FAILED' && stored.retryable) {
          // Проверка/подготовка не дошли до settle — можно повторить с той же авторизацией.
          stored = { ...stored, state: 'CREATED' };
        }
        if (stored.state === 'REFUNDED') {
          return sendJson(res, 409, { ok: false, error: 'payment_refunded', paymentKey: stored.key }, baseHeaders);
        }
        if (stored.state === 'DELIVERED') {
          if (!stored.body) return sendJson(res, 500, { ok: false, error: 'delivered_result_missing', paymentKey: stored.key }, baseHeaders);
          return sendReplay(stored);
        }
        if (['SETTLED', 'DELIVERY_PENDING', 'PAYOUT_SENT', 'PAYOUT_CONFIRMED'].includes(stored.state)) {
          const payment = stored.payment || paymentFromRecord(stored);
          if (!stored.prepared) {
            try { persist({ ...stored, state: 'RECONCILIATION_REQUIRED', lastError: 'prepared_missing' }); } catch {}
            return sendJson(res, 409, { ok: false, error: 'payment_reconciliation_required', paymentKey: stored.key, payment }, baseHeaders);
          }
          return await deliver(stored, stored.prepared, payment, stored.state);
        }
        if (stored.state === 'SETTLEMENT_PENDING' || stored.state === 'RECONCILIATION_REQUIRED') {
          const recon = typeof (reconcile || reconcilePayment) === 'function' ? (reconcile || reconcilePayment) : null;
          if (recon) {
            let rr = null;
            try { rr = await recon({ record: stored, paymentPayload, requirement }); } catch (e) { rr = null; }
            const rrOk = rr && rr.settled === true && typeof rr.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(rr.transaction)
              && (!rr.payer || !stored.payer || String(rr.payer).toLowerCase() === String(stored.payer).toLowerCase());
            if (rrOk) {
              const payment = { ...paymentFromRecord(stored), transaction: String(rr.transaction), payer: rr.payer || stored.payer };
              const settleResponse = { success: true, transaction: String(rr.transaction), network: payment.network, payer: payment.payer };
              try {
                stored = persist({ ...stored, state: 'SETTLED', transaction: payment.transaction, payment, settleResponse, settleResponseRaw: rr.raw || null, settledAt: nowIso() });
              } catch (e) { logJournalError(tool, 'SETTLED', e); return sendJson(res, 500, { ok: false, error: 'payment_journal_write_failed', stage: 'settled', payment, paymentKey: id.paymentKey }, baseHeaders); }
              try { if (typeof onPaid === 'function') onPaid({ tool, ...payment, at: nowIso() }); } catch {}
              return await deliver(stored, stored.prepared, payment, 'SETTLED');
            }
            if (rr && rr.settled === false && rr.safeToRetry === true) {
              try { stored = persist({ ...stored, state: 'PREPARED', reconcileSafeToRetry: true }); } catch {}
              // безопасный повтор settle разрешён только явным доверенным reconcile
            } else {
              if (stored.state !== 'RECONCILIATION_REQUIRED') { try { stored = persist({ ...stored, state: 'RECONCILIATION_REQUIRED', lastError: 'settlement_unknown' }); } catch {} }
              return sendJson(res, 409, { ok: false, error: 'payment_reconciliation_required', paymentKey: stored.key, state: 'RECONCILIATION_REQUIRED', transaction: stored.transaction || null, hint: 'Payment state is being reconciled; do not pay again. — Состояние платежа сверяется; повторно платить не нужно.' }, baseHeaders);
            }
          } else {
            if (stored.state !== 'RECONCILIATION_REQUIRED') { try { stored = persist({ ...stored, state: 'RECONCILIATION_REQUIRED', lastError: 'settlement_unknown' }); } catch {} }
            return sendJson(res, 409, { ok: false, error: 'payment_reconciliation_required', paymentKey: stored.key, state: 'RECONCILIATION_REQUIRED', transaction: stored.transaction || null, hint: 'The facilitator settlement result is unknown. Do not pay again; the operation is kept for reconciliation. — Результат расчёта неизвестен; повторно платить не нужно.' }, baseHeaders);
          }
        }
        // VERIFIED/PREPARED/CREATED — продолжаем с сохранённого этапа.
      } else {
        // Новая операция требует действующей авторизации.
        const full = validatePaymentPayload(paymentPayload, requirement, nowSec);
        if (!full.ok) { noteFail('invalid_payload', full.reason); return send402(`invalid payment: ${full.reason}`, full.reason); }
        const record = {
          key: id.paymentKey, state: 'CREATED', tool, amountAtomic: String(amountAtomic),
          payTo: cfg.payTo, asset: cfg.asset, network: cfg.network,
          payer: id.payer, payee: id.payTo, nonce: id.nonce,
          requestHash, resource: resource && resource.url ? String(resource.url) : '',
          authorizationId: id.authorizationId, authorizationSignatureHash: id.authSignatureHash, paymentId: id.paymentId,
          createdAt: nowIso(),
        };
        try { stored = persist(record); }
        catch (e) { logJournalError(tool, 'CREATED', e); return sendJson(res, 503, { ok: false, error: 'payment_journal_unavailable', hint: 'Payment was not sent to the facilitator. Retry later. — Платёж не отправлен фасилитатору; повторите позже.' }, baseHeaders); }
      }

      // 1. Проверка авторизации у facilitator (если ещё не проверена).
      if (!stored.verified || stored.state === 'CREATED') {
        const verifyReq = { x402Version: 2, paymentPayload, paymentRequirements: requirement };
        let vr;
        try { vr = await facilitatorPost('/verify', verifyReq); }
        catch (e) {
          noteFail('verify_unavailable', e.message);
          try { stored = persist({ ...stored, state: 'FAILED', retryable: true, errorReason: 'verify_unavailable' }); } catch {}
          return sendJson(res, 502, { ok: false, error: 'facilitator_unavailable', stage: 'verify', detail: String(e.message || e).slice(0, 160), retryable: true }, baseHeaders);
        }
        if (!vr.ok) {
          if (vr.status >= 400 && vr.status < 500) {
            const reason = (vr.json && (vr.json.invalidReason || vr.json.error)) || 'invalid';
            noteFail('verify_rejected', reason);
            try { persist({ ...stored, state: 'FAILED', retryable: false, errorReason: reason }); } catch {}
            return send402(`payment rejected: ${reason}`, reason);
          }
          noteFail('verify_failed', 'upstream_' + vr.status);
          try { persist({ ...stored, state: 'FAILED', retryable: true, errorReason: 'upstream_' + vr.status }); } catch {}
          return sendJson(res, 502, { ok: false, error: 'facilitator_verify_failed', upstreamStatus: vr.status, retryable: true }, baseHeaders);
        }
        if (!vr.json || vr.json.isValid !== true) {
          const reason = vr.json && (vr.json.invalidReason || vr.json.errorReason || vr.json.error);
          noteFail('verify_invalid', reason || 'rejected');
          try { persist({ ...stored, state: 'FAILED', retryable: false, errorReason: sanitizeReason(reason || 'rejected') }); } catch {}
          return send402(`payment invalid: ${reason || 'rejected'}`, reason);
        }
        try { stored = persist({ ...stored, state: 'VERIFIED', verified: true, verifyResponse: vr.json, verifiedAt: nowIso() }); }
        catch (e) { logJournalError(tool, 'VERIFIED', e); return sendJson(res, 503, { ok: false, error: 'payment_journal_unavailable', stage: 'verified' }, baseHeaders); }
      }

      // 2. Подготовка (до списания в сети) и сохранение PREPARED.
      let prepared = stored.prepared || null;
      if (!prepared) {
        try { prepared = await prepare({ paymentPayload, requirement, paymentKey: stored.key, record: stored }); }
        catch (e) {
          await runAbort(null);
          const status = Number(e && e.status) || 400;
          const code = (e && e.code) || 'bad_request';
          try { persist({ ...stored, state: 'FAILED', retryable: status >= 500, errorReason: code }); } catch {}
          return sendJson(res, status, { ok: false, error: code, ...(e && e.max ? { max: e.max } : {}), ...(e && e.scope ? { scope: e.scope } : {}), ...(e && e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}), ...(e && e.available !== undefined ? { available: e.available } : {}) }, baseHeaders);
        }
        try { stored = persist({ ...stored, state: 'PREPARED', prepared: cloneJson(prepared), preparedAt: nowIso() }); }
        catch (e) { await runAbort(prepared); logJournalError(tool, 'PREPARED', e); return sendJson(res, 503, { ok: false, error: 'payment_journal_unavailable', stage: 'prepared' }, baseHeaders); }
      }

      // 3. Расчёт в сети: SETTLEMENT_PENDING фиксируется ДО необратимого /settle.
      const settleReq = { x402Version: 2, paymentPayload, paymentRequirements: requirement };
      if (stored.state === 'RECONCILIATION_REQUIRED' && !stored.reconcileSafeToRetry) {
        return sendJson(res, 409, { ok: false, error: 'payment_reconciliation_required', paymentKey: stored.key, state: 'RECONCILIATION_REQUIRED' }, baseHeaders);
      }
      if (stored.reconcileSafeToRetry) {
        try { stored = persist({ ...stored, state: 'SETTLEMENT_PENDING', settleAttemptedAt: stored.settleAttemptedAt || nowIso(), lastSettleAttemptAt: nowIso(), paymentPayload, requirement, reconcileSafeToRetry: false }); }
        catch (e) { await runAbort(prepared); return sendJson(res, 503, { ok: false, error: 'payment_journal_unavailable', stage: 'settlement_pending' }, baseHeaders); }
      } else {
        try { stored = persist({ ...stored, state: 'SETTLEMENT_PENDING', settleAttemptedAt: stored.settleAttemptedAt || nowIso(), lastSettleAttemptAt: nowIso(), paymentPayload, requirement }); }
        catch (e) { await runAbort(prepared); logJournalError(tool, 'SETTLEMENT_PENDING', e); return sendJson(res, 503, { ok: false, error: 'payment_journal_unavailable', stage: 'settlement_pending' }, baseHeaders); }
      }
      let sr;
      try { sr = await facilitatorPost('/settle', settleReq); }
      catch (e) {
        noteFail('settle_unavailable', e.message);
        try { stored = persist({ ...stored, state: 'RECONCILIATION_REQUIRED', lastError: 'settle_uncertain', uncertain: true, lastSettleAt: nowIso() }); } catch {}
        return sendJson(res, 502, { ok: false, error: 'facilitator_unavailable', stage: 'settle', detail: String(e.message || e).slice(0, 160), paymentKey: stored.key, state: 'RECONCILIATION_REQUIRED', recoverable: true, hint: 'Settlement result is unknown. The payment is kept for automatic reconciliation; do not pay again. — Результат расчёта неизвестен; платёж сохранён для автоматической сверки, не платите заново.' }, baseHeaders);
      }
      const settled = sr.json;
      const uncertainStatus = sr.status >= 500 || sr.status === 408 || sr.status === 429 || sr.status === 0;
      const settledOk = sr.ok && settled && settled.success === true && typeof settled.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(settled.transaction);
      if (!settledOk) {
        // HTTP 500/502/503/504, обрыв, таймаут или нечитаемый ответ после /settle —
        // результат неопределён: НЕ FAILED, а RECONCILIATION_REQUIRED без повторной оплаты.
        if (uncertainStatus || !settled || typeof settled !== 'object') {
          noteFail('settle_uncertain', 'upstream_' + sr.status);
          try { stored = persist({ ...stored, state: 'RECONCILIATION_REQUIRED', lastError: 'settle_uncertain', detail: 'upstream_' + sr.status, lastSettleAt: nowIso() }); } catch {}
          return sendJson(res, sr.status >= 500 ? 502 : 503, { ok: false, error: 'payment_reconciliation_required', stage: 'settle', upstreamStatus: sr.status, paymentKey: stored.key, state: 'RECONCILIATION_REQUIRED', recoverable: true, hint: 'Settlement result is unknown. The payment is kept for automatic reconciliation; do not pay again. — Результат расчёта неизвестен; платёж сохранён для автоматической сверки, не платите заново.' }, baseHeaders);
        }
        // Явный отказ 4xx: расчёт не выполнен.
        await runAbort(prepared);
        const reason = (settled && (settled.errorReason || settled.errorMessage || settled.error)) || (`upstream_${sr.status}`);
        noteFail('settle_failed', reason);
        try { persist({ ...stored, state: 'FAILED', retryable: false, errorReason: sanitizeReason(reason) }); } catch {}
        return send402(`settlement failed: ${reason}`, reason);
      }
      // Проверяем соответствие получателя, плательщика, актива, сети и суммы.
      const payerOk = !settled.payer || String(settled.payer).toLowerCase() === String(auth.from || '').toLowerCase();
      const networkOk = !settled.network || String(settled.network).toLowerCase() === String(cfg.network).toLowerCase();
      const amountOk = settled.amount == null || String(settled.amount) === String(stored.amountAtomic);
      const assetOk = !settled.asset || String(settled.asset).toLowerCase() === String(stored.asset || cfg.asset).toLowerCase();
      const payToOk = !settled.payTo || String(settled.payTo).toLowerCase() === String(cfg.payTo).toLowerCase();
      if (!(payerOk && networkOk && amountOk && assetOk && payToOk)) {
        noteFail('settle_mismatch', 'settlement_mismatch');
        try { stored = persist({ ...stored, state: 'RECONCILIATION_REQUIRED', lastError: 'settlement_mismatch', lastSettleAt: nowIso() }); } catch {}
        return sendJson(res, 502, { ok: false, error: 'payment_reconciliation_required', stage: 'settle', paymentKey: stored.key, state: 'RECONCILIATION_REQUIRED', recoverable: true, hint: 'Settlement response does not match the payment; automatic reconciliation is required. Do not pay again. — Ответ расчёта не совпал с платежом; нужна сверка, не платите заново.' }, baseHeaders);
      }
      const payment = {
        rail: 'x402', network: settled.network || cfg.network,
        transaction: String(settled.transaction), payer: settled.payer || auth.from,
        amount: String(amountAtomic), asset: cfg.asset, payTo: cfg.payTo,
        nonce: id.nonce,
        resource: stored.resource || (resource && resource.url ? String(resource.url) : ''),
        requestHash: stored.requestHash || '',
        paymentKey: stored.key, paymentId: stored.paymentId, authorizationId: stored.authorizationId,
      };
      const settleResponse = { success: true, transaction: payment.transaction, network: payment.network, payer: payment.payer };
      try {
        stored = persist({ ...stored, state: 'SETTLED', transaction: payment.transaction, payment, settleResponse, settledAt: nowIso() });
      } catch (e) {
        logJournalError(tool, 'SETTLED', e);
        return sendJson(res, 500, { ok: false, error: 'payment_journal_write_failed', stage: 'settled', payment, paymentKey: stored.key, state: 'SETTLEMENT_PENDING', hint: 'USDC settlement was performed. Keep the transaction and retry with the same PAYMENT-SIGNATURE; do not pay again. — Расчёт USDC выполнен; сохраните транзакцию и повторите с тем же PAYMENT-SIGNATURE.' }, baseHeaders);
      }
      try { if (typeof onPaid === 'function') onPaid({ tool, ...payment, at: nowIso() }); } catch {}
      return await deliver(stored, prepared, payment, 'SETTLED');
    } finally {
      try { lock.release(); } catch {}
    }
  }

  return { config: cfg, charge, buildRequirement, buildPaymentRequired };
}
