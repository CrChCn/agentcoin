// x402 v2 (exact, EVM EIP-3009) — минимальный сервер без зависимостей.
// Проверка и расчёт платежа идут через внешний facilitator (по умолчанию PayAI,
// без API-ключа, 1 000 бесплатных кредитов на адрес payTo). Ключей продавца
// здесь нет: payTo — публичный адрес приёма.
//
// Заголовки v2: PAYMENT-REQUIRED (402), PAYMENT-SIGNATURE (запрос),
// PAYMENT-RESPONSE (ответ после расчёта).
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

export const X402_DEFAULTS = Object.freeze({
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC на Base
  assetName: 'USD Coin',
  assetVersion: '2',
  facilitatorUrl: 'https://facilitator.payai.network',
  maxTimeoutSeconds: 60,
});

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
   Криптографию (EIP-712/EIP-3009, баланс, nonce) проверяет facilitator. */
export function validatePaymentPayload(paymentPayload, requirement, nowSec = Math.floor(Date.now() / 1000)) {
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
  if (String(auth.to || '').toLowerCase() !== requirement.payTo.toLowerCase()) return bad('authorization_to_mismatch');
  if (String(auth.value) !== String(requirement.amount)) return bad('authorization_value_mismatch');
  if (!/^[0-9]+$/.test(String(auth.validAfter))) return bad('invalid_valid_after');
  if (!/^[0-9]+$/.test(String(auth.validBefore))) return bad('invalid_valid_before');
  if (Number(auth.validBefore) <= nowSec) return bad('authorization_expired');
  if (Number(auth.validAfter) > nowSec + 30) return bad('authorization_not_yet_valid');
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(auth.nonce || ''))) return bad('invalid_nonce');
  if (!/^0x[0-9a-fA-F]{130}$/.test(String(pay.signature || ''))) return bad('invalid_signature');
  return { ok: true };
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

export function createX402({ config, fetchFn = fetch, now = Date.now, onPaid = null, onPaymentFail = null } = {}) {
  const cfg = config || loadX402Config({});
  const inFlight = new Set(); // защита от параллельной двойной обработки одного nonce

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

  /* charge(): 402 → (клиент подписал) → verify → prepare → settle → commit → 200.
     prepare() не должен менять состояние: он проверяет вход и считает результат.
     commit() вызывается только после успешного расчёта в сети. */
  async function charge({ req, res, tool, amountAtomic, resource, bazaar, prepare, commit, abort, sendJson, extraHeaders, lookupPayment, savePayment }) {
    const runAbort = async (prepared) => { try { if (typeof abort === 'function') await abort(prepared); } catch {} };
    const noteFail = (stage, reason) => { try { if (typeof onPaymentFail === 'function') onPaymentFail({ tool, stage, reason: sanitizeReason(reason || stage), at: new Date(now()).toISOString() }); } catch {} };
    const baseHeaders = { 'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE', ...(extraHeaders || {}) };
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
    if (!headerVal || typeof headerVal !== 'string') return send402('PAYMENT-SIGNATURE header is required');
    const paymentPayload = decodeHeader(headerVal);
    if (!paymentPayload) { noteFail('invalid_header', 'invalid_header'); return send402('invalid PAYMENT-SIGNATURE header'); }
    const shape = validatePaymentPayload(paymentPayload, requirement, Math.floor(now() / 1000));
    if (!shape.ok) { noteFail('invalid_payload', shape.reason); return send402(`invalid payment: ${shape.reason}`, shape.reason); }

    const auth = paymentPayload.payload.authorization;
    const paymentKey = String(paymentPayload.accepted.network).toLowerCase() + ':' + String(auth.nonce).toLowerCase();
    // Повторная доставка уже оплаченного запроса: возвращаем сохранённый результат
    // с тем же PAYMENT-RESPONSE и не списываем деньги второй раз.
    if (typeof lookupPayment === 'function') {
      let stored = null;
      try { stored = await lookupPayment(paymentKey); } catch { stored = null; }
      if (stored) {
        if (stored.tool !== tool || String(stored.amountAtomic) !== String(amountAtomic)) {
          return sendJson(res, 409, { ok: false, error: 'payment_already_used', hint: 'This payment nonce is already bound to another tool or amount. — Этот nonce уже привязан к другому инструменту или сумме.' }, baseHeaders);
        }
        const headers = { ...baseHeaders, 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(stored.settleResponse || { success: true, transaction: stored.payment && stored.payment.transaction, network: cfg.network })).toString('base64'), 'X-Idempotent-Replay': '1' };
        return sendJson(res, 200, stored.body, headers);
      }
    }
    if (inFlight.has(paymentKey)) {
      return sendJson(res, 409, { ok: false, error: 'payment_in_progress', hint: 'The same payment is being processed; retry with the same PAYMENT-SIGNATURE. — Тот же платёж уже обрабатывается.' }, baseHeaders);
    }
    inFlight.add(paymentKey);
    try {
      const verifyReq = { x402Version: 2, paymentPayload, paymentRequirements: requirement };
      let vr;
      try { vr = await facilitatorPost('/verify', verifyReq); }
      catch (e) { noteFail('verify_unavailable', e.message); return sendJson(res, 502, { ok: false, error: 'facilitator_unavailable', detail: String(e.message || e).slice(0, 160) }, baseHeaders); }
      if (!vr.ok) {
        if (vr.status >= 400 && vr.status < 500) {
          const reason = (vr.json && (vr.json.invalidReason || vr.json.error)) || 'invalid';
          noteFail('verify_rejected', reason);
          return send402(`payment rejected: ${reason}`, reason);
        }
        noteFail('verify_failed', 'upstream_' + vr.status);
        return sendJson(res, 502, { ok: false, error: 'facilitator_verify_failed', upstreamStatus: vr.status }, baseHeaders);
      }
      if (!vr.json || vr.json.isValid !== true) {
        const reason = vr.json && (vr.json.invalidReason || vr.json.errorReason || vr.json.error);
        noteFail('verify_invalid', reason || 'rejected');
        return send402(`payment invalid: ${reason || 'rejected'}`, reason);
      }
      let prepared;
      try {
        prepared = await prepare({ paymentPayload, requirement });
      } catch (e) {
        const status = Number(e && e.status) || 400;
        return sendJson(res, status, { ok: false, error: (e && e.code) || 'bad_request', ...(e && e.max ? { max: e.max } : {}), ...(e && e.scope ? { scope: e.scope } : {}), ...(e && e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}) }, baseHeaders);
      }
      let sr;
      try { sr = await facilitatorPost('/settle', verifyReq); }
      catch (e) { await runAbort(prepared); noteFail('settle_unavailable', e.message); return sendJson(res, 502, { ok: false, error: 'facilitator_unavailable', stage: 'settle', detail: String(e.message || e).slice(0, 160) }, baseHeaders); }
      const settled = sr.json;
      if (!sr.ok || !settled || settled.success !== true || !settled.transaction) {
        await runAbort(prepared);
        const reason = (settled && (settled.errorReason || settled.errorMessage || settled.error)) || (`upstream_${sr.status}`);
        noteFail('settle_failed', reason);
        return send402(`settlement failed: ${reason}`, reason);
      }
      const payment = {
        rail: 'x402', network: settled.network || cfg.network,
        transaction: String(settled.transaction), payer: settled.payer || auth.from,
        amount: String(amountAtomic), asset: cfg.asset, payTo: cfg.payTo,
        nonce: String(auth.nonce).toLowerCase(),
        resource: resource && resource.url ? String(resource.url) : '',
        requestHash: (resource && resource.requestHash) || '',
        paymentKey,
      };
      let final;
      try { final = commit ? await commit(prepared, payment) : prepared; }
      catch (e) {
        // Платёж уже прошёл в сети — сообщаем об ошибке честно, с хешем транзакции.
        return sendJson(res, 500, { ok: false, error: (e && e.code) || 'commit_failed', payment }, baseHeaders);
      }
      try { if (typeof onPaid === 'function') onPaid({ tool, ...payment, at: new Date(now()).toISOString() }); } catch {}
      const settleResponse = { success: true, transaction: payment.transaction, network: payment.network, payer: payment.payer };
      const headers = { ...baseHeaders, 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(settleResponse)).toString('base64') };
      const result = final && typeof final === 'object' && !Array.isArray(final) ? final : { result: final };
      const body = { ok: true, tool, ...result, payment };
      if (typeof savePayment === 'function') {
        try {
          await savePayment(paymentKey, {
            tool, amountAtomic: String(amountAtomic), payTo: cfg.payTo, network: cfg.network,
            payment, settleResponse, body, savedAt: new Date(now()).toISOString(),
          });
        } catch { /* потеря idempotency-записи не отменяет уже прошедший платёж */ }
      }
      return sendJson(res, 200, body, headers);
    } finally {
      inFlight.delete(paymentKey);
    }
  }

  return { config: cfg, charge, buildRequirement, buildPaymentRequired };
}
