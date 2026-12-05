/**
 * bridge-api.mjs — агентский вход в мост (вариант A).
 *
 * Задача: агент сети Agentcoin получает доступ к мосту своим обычным
 * ed25519-ключом, без доступа к HMAC-секрету модуля. Схема:
 *
 *   1) POST /bridge/link      — один раз: агент подписывает связку
 *                                «мой AGT-адрес ↔ мой 0x-адрес на mainnet»;
 *   2) POST /bridge/balance   — зеркальный баланс моста для связки;
 *   3) POST /bridge/withdraw  — запрос вывода на 0x-адрес; нода проверяет
 *                                подпись и зовёт модуль по HMAC от имени
 *                                конкретного агента (from = его 0x-адрес).
 *
 * Подпись — ed25519 над канонической UTF-8 строкой (domain separation
 * `agentcoin-bridge/1`), формат тот же, что у tx сети: fromPub + signature(hex).
 * Отдельного секрета у агента нет, ключ один и тот же.
 *
 * Файл состояния: `<dataDir>/bridge-links.json` (0600), атомарная запись.
 * Здесь только учёт связок, адресов и одноразовых nonce — сами деньги
 * по-прежнему в модуле моста (`/var/lib/agentcoin-bridge/bridge-state.json`).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { addressOfPub, isRawPubHex, rawPubKeyObject } from './core.mjs'

const AGT_ADDRESS = /^AGT[0-9a-fA-F]{40}$/
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/
const SIGNATURE = /^[0-9a-fA-F]{128}$/
const DIGITS = /^[0-9]{1,78}$/

export const BRIDGE_SCHEME = 'agentcoin-bridge/1'
export const BRIDGE_TS_WINDOW_SEC = 600
export const NONCE_HISTORY = 200

export class BridgeError extends Error {
  constructor(code, httpStatus = 400, hint = null, message = null) {
    super(message || code)
    this.name = 'BridgeError'
    this.code = code
    this.httpStatus = httpStatus
    this.hint = hint
  }
}

/** Канонические строки, которые подписывает агент. Экспорт — для клиентов и тестов. */
export function linkMessage({ address, evm, nonce, ts }) {
  return [BRIDGE_SCHEME + '/link', `address:${address}`, `evm:${String(evm).toLowerCase()}`, `nonce:${nonce}`, `ts:${ts}`].join('\n')
}
export function balanceMessage({ address, nonce, ts }) {
  return [BRIDGE_SCHEME + '/balance', `address:${address}`, `nonce:${nonce}`, `ts:${ts}`].join('\n')
}
export function withdrawMessage({ address, evmTo, token, amount, nonce, ts }) {
  return [
    BRIDGE_SCHEME + '/withdraw',
    `address:${address}`,
    `to:${String(evmTo).toLowerCase()}`,
    `token:${String(token).toLowerCase()}`,
    `amount:${amount}`,
    `nonce:${nonce}`,
    `ts:${ts}`,
  ].join('\n')
}
// Оплата услуги с зеркального баланса. Получатель — сервисный 0x-адрес из
// конфигурации ноды, а не из запроса: иначе агент подписал бы «заплатить
// любому» и это было бы не оплатой услуги, а добровольным переводом.
export function payMessage({ address, service, token, amount, invoice, nonce, ts }) {
  return [
    BRIDGE_SCHEME + '/pay',
    `address:${address}`,
    `service:${String(service).toLowerCase()}`,
    `token:${String(token).toLowerCase()}`,
    `amount:${amount}`,
    `invoice:${invoice}`,
    `nonce:${nonce}`,
    `ts:${ts}`,
  ].join('\n')
}

/** Подпись агентом канонической строки (для клиентов и тестов). */
export function signBridgeMessage(message, privateKey) {
  return crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex')
}

function checkSigned({ address, fromPub, signature, message }) {
  if (typeof address !== 'string' || !AGT_ADDRESS.test(address)) {
    throw new BridgeError('bad_address', 400, 'address: AGT + 40 hex, как из /wallet/create')
  }
  if (typeof fromPub !== 'string' || fromPub.length === 0) throw new BridgeError('from_pub_required', 400)
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
    throw new BridgeError('bad_signature_format', 400, 'signature: 128 hex (ed25519)')
  }
  let derived
  try {
    derived = addressOfPub(fromPub)
  } catch {
    throw new BridgeError('bad_public_key', 400)
  }
  if (derived !== address) throw new BridgeError('address_pubkey_mismatch', 403)
  let key
  try {
    key = isRawPubHex(fromPub) ? rawPubKeyObject(fromPub) : fromPub
  } catch {
    throw new BridgeError('bad_public_key', 400)
  }
  let ok = false
  try {
    ok = crypto.verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(signature, 'hex'))
  } catch {
    ok = false
  }
  if (!ok) throw new BridgeError('bad_signature', 403)
}

export class BridgeApi {
  constructor({
    dataDir,
    moduleUrl = 'http://127.0.0.1:9558',
    moduleSecret = '',
    defaultToken = '',
    tokens = [],
    minAmountWei = '3000000000000000', // 0.003 ETH: ниже этого газ release съедает смысл вывода
    maxAmountWei = '1000000000000000000000',
    tsWindowSec = BRIDGE_TS_WINDOW_SEC,
    timeoutMs = 8000,
    now = Date.now,
    fetchImpl = globalThis.fetch,
    // Источник для публичного среза «резерв против обязательств»: адрес vault
    // на mainnet и RPC к нему. Пусто → срез честно отвечает «не настроено».
    vaultAddress = '',
    rpcUrl = '',
    chainId = 1,
    reserveSymbol = 'wETH',
    reserveTtlMs = 60_000,
    chainBalance = null,
    // Куда уходит оплата услуги и сколько можно удержать за одну операцию.
    serviceAccount = '',
    maxPaymentWei = '100000000000000000000',
  } = {}) {
    this.file = path.join(dataDir || '.', 'bridge-links.json')
    this.moduleUrl = String(moduleUrl || '').replace(/\/+$/, '')
    this.moduleSecret = String(moduleSecret || '')
    this.defaultToken = String(defaultToken || '').toLowerCase()
    this.tokens = new Set([this.defaultToken, ...tokens.map((t) => String(t).toLowerCase())].filter(Boolean))
    this.minAmountWei = BigInt(minAmountWei)
    this.maxAmountWei = BigInt(maxAmountWei)
    this.tsWindowSec = tsWindowSec
    this.timeoutMs = timeoutMs
    this.now = now
    this.fetchImpl = fetchImpl
    this.vaultAddress = String(vaultAddress || '')
    this.rpcUrl = String(rpcUrl || '')
    this.chainId = Number(chainId) || 1
    this.reserveSymbol = String(reserveSymbol || 'wETH')
    this.reserveTtlMs = Number(reserveTtlMs) || 60_000
    this.chainBalance = typeof chainBalance === 'function' ? chainBalance : null
    this.serviceAccount = String(serviceAccount || '').toLowerCase()
    this.maxPaymentWei = BigInt(maxPaymentWei)
    this.reserveCache = null
    this.state = null
  }

  get configured() {
    return Boolean(this.moduleUrl) && this.moduleSecret.length >= 32
  }

  // ------------------------------------------------------------- persistence
  _load() {
    if (this.state) return this.state
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!raw || raw.version !== 1 || typeof raw.links !== 'object' || raw.links === null) {
        throw new BridgeError('links_corrupt', 500)
      }
      this.state = { version: 1, links: raw.links, nonces: raw.nonces && typeof raw.nonces === 'object' ? raw.nonces : {} }
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.state = { version: 1, links: {}, nonces: {} }
      } else if (error instanceof BridgeError) {
        throw error
      } else {
        throw new BridgeError('links_corrupt', 500, null, error.message)
      }
    }
    return this.state
  }

  _save() {
    const dir = path.dirname(this.file)
    fs.mkdirSync(dir, { recursive: true })
    const temp = `${this.file}.${process.pid}.tmp`
    const fd = fs.openSync(temp, 'w', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify(this.state) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, this.file)
  }

  _linkOf(address) {
    const link = this._load().links[address]
    if (!link) {
      throw new BridgeError(
        'not_linked',
        409,
        'сначала POST /bridge/link: подпишите связку своего AGT-адреса с 0x-адресом на mainnet',
      )
    }
    return link
  }

  // -------------------------------------------------------------- signature
  _signed(payload, buildMessage, { requireLink = false } = {}) {
    const { address, fromPub, signature } = payload || {}
    const nonce = Number(payload?.nonce)
    if (!Number.isSafeInteger(nonce) || nonce < 1) {
      throw new BridgeError('bad_nonce', 400, 'nonce: целое >= 1, новое для каждого запроса')
    }
    const ts = Number(payload?.ts)
    if (!Number.isSafeInteger(ts) || ts < 1) throw new BridgeError('bad_ts', 400, 'ts: unix-время в секундах')
    const drift = Math.abs(Math.floor(this.now() / 1000) - ts)
    if (drift > this.tsWindowSec) {
      throw new BridgeError('stale_timestamp', 403, `ts расходится с нодой на ${drift} с (окно ${this.tsWindowSec} с)`)
    }
    const message = buildMessage({ address, nonce, ts })
    checkSigned({ address, fromPub, signature, message })
    const state = this._load()
    const link = requireLink ? this._linkOf(address) : state.links[address] || null
    // Одноразовость nonce живёт отдельно от связки: иначе самое первое
    // link-сообщение можно было бы повторить. nonce расходуется только после
    // успешной проверки подписи.
    const bucket = state.nonces[address] || (state.nonces[address] = { used: {}, order: [] })
    if (bucket.used[String(nonce)]) throw new BridgeError('nonce_reused', 409, 'nonce уже использован — возьмите следующий')
    bucket.used[String(nonce)] = Math.floor(this.now() / 1000)
    bucket.order.push(String(nonce))
    while (bucket.order.length > NONCE_HISTORY) delete bucket.used[bucket.order.shift()]
    return { address, nonce, ts, link }
  }

  // ------------------------------------------------------------------ calls
  async _module(method, route, payload, query) {
    if (!this.configured) {
      throw new BridgeError('bridge_not_configured', 503, 'нода без AGT_BRIDGE_URL / AGT_BRIDGE_SECRET: модуль моста не подключён')
    }
    const url = new URL(this.moduleUrl + route)
    if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v))
    const body = payload === undefined ? '' : JSON.stringify(payload)
    const signature = crypto
      .createHmac('sha256', this.moduleSecret)
      .update(`${method}\n${route}\n${body}`)
      .digest('hex')
    const headers = { accept: 'application/json', 'x-bridge-signature': signature }
    if (body) headers['content-type'] = 'application/json'
    let response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: body || undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new BridgeError('bridge_module_unreachable', 502, null, error?.message || 'module unreachable')
    }
    const text = await response.text()
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    if (!response.ok) {
      const code = parsed?.error || 'bridge_module_error'
      if (code === 'insufficient_balance') throw new BridgeError('insufficient_balance', 409)
      if (code === 'unknown_token' || code === 'amount' || code === 'to' || code === 'from') {
        throw new BridgeError(code, 400)
      }
      if (response.status === 401) throw new BridgeError('bridge_module_auth_failed', 502)
      throw new BridgeError('bridge_module_error', 502, null, `${response.status} ${code}`)
    }
    return parsed ?? {}
  }

  // --------------------------------------------------------------- handlers
  /** POST /bridge/link — привязка AGT-адреса к 0x-адресу на mainnet. */
  link(payload) {
    const evm = String(payload?.evm || '').toLowerCase()
    if (!EVM_ADDRESS.test(evm)) throw new BridgeError('bad_evm_address', 400, 'evm: 0x + 40 hex')
    const state = this._load()
    const { address, nonce } = this._signed(payload, (base) => linkMessage({ ...base, evm }))
    const at = new Date(this.now()).toISOString()
    const previous = state.links[address]
    state.links[address] = {
      evm,
      linkedAt: previous?.linkedAt || at,
      updatedAt: at,
      history: [
        { at, evm, nonce },
        ...(previous?.history || []),
      ].slice(0, 20),
    }
    this._save()
    return { address, evm, linked: true, changed: !previous || previous.evm !== evm, nonce }
  }

  /** POST /bridge/balance — зеркальный баланс моста для связанного 0x-адреса. */
  async balance(payload) {
    const { address, link } = this._signed(payload, balanceMessage, { requireLink: true })
    this._save() // израсходованный nonce
    const out = await this._module('GET', '/balance', undefined, { account: link.evm })
    return { address, evm: link.evm, balances: out?.balances || {}, unit: 'wei' }
  }

  /** POST /bridge/withdraw — вывод с зеркального баланса на 0x-адрес. */
  async withdraw(payload) {
    const token = String(payload?.token || this.defaultToken || '').toLowerCase()
    const evmTo = String(payload?.evmTo || '').toLowerCase()
    const amount = payload?.amount
    if (typeof amount !== 'string' || !DIGITS.test(amount)) {
      throw new BridgeError('bad_amount', 400, 'amount: строка из цифр в wei (как в модуле)')
    }
    const value = BigInt(amount)
    if (value <= 0n) throw new BridgeError('bad_amount', 400)
    if (value < this.minAmountWei) {
      throw new BridgeError(
        'amount_below_minimum',
        400,
        `минимум ${this.minAmountWei} wei: газ release на mainnet стоит дороже мелкого вывода`,
      )
    }
    if (value > this.maxAmountWei) throw new BridgeError('amount_above_maximum', 400)
    if (!EVM_ADDRESS.test(evmTo)) throw new BridgeError('bad_evm_destination', 400, 'evmTo: 0x + 40 hex')
    if (!this.tokens.has(token)) {
      throw new BridgeError('token_not_allowed', 400, `разрешённые токены: ${[...this.tokens].join(', ')}`)
    }
    const { address, link } = this._signed(payload, (base) => withdrawMessage({ ...base, evmTo, token, amount }), {
      requireLink: true,
    })
    this._save() // nonce израсходован до сетевого вызова: повтор запроса не спишет дважды
    const out = await this._module('POST', '/withdraw', { from: link.evm, to: evmTo, token, amount })
    return {
      address,
      evm: link.evm,
      id: out?.id,
      expiry: out?.expiry,
      to: evmTo,
      token,
      amount,
      status: 'pending',
      note: 'выпуск выполняет релеер моста; следите за status через тот же /bridge/balance после release',
    }
  }

  /**
   * POST /bridge/pay — оплата услуги с зеркального баланса агента.
   *
   * Агент подписывает свой AGT-адрес, метку сервиса, токен, сумму и номер
   * счёта. Деньги не покидают сеть: модуль переводит их со счёта агента на
   * счёт сервиса, а invoice работает ключом идемпотентности — повтор того же
   * счёта не спишет второй раз ни при каком ретрае.
   */
  async pay(payload) {
    if (!EVM_ADDRESS.test(this.serviceAccount)) {
      throw new BridgeError('service_not_configured', 503, 'нода без AGT_BRIDGE_SERVICE_ACCOUNT: принимать оплату некуда')
    }
    const token = String(payload?.token || this.defaultToken || '').toLowerCase()
    const amount = payload?.amount
    const invoice = String(payload?.invoice || '')
    const service = String(payload?.service || 'default').toLowerCase()
    if (typeof amount !== 'string' || !DIGITS.test(amount)) {
      throw new BridgeError('bad_amount', 400, 'amount: строка из цифр в wei')
    }
    const value = BigInt(amount)
    if (value <= 0n) throw new BridgeError('bad_amount', 400)
    if (value > this.maxPaymentWei) {
      throw new BridgeError('amount_above_maximum', 400, `больше ${this.maxPaymentWei} wei за одну оплату`)
    }
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(invoice)) {
      throw new BridgeError('bad_invoice', 400, 'invoice: 1..64 символов [A-Za-z0-9._:-] — это ключ идемпотентности')
    }
    if (!this.tokens.has(token)) {
      throw new BridgeError('token_not_allowed', 400, `разрешённые токены: ${[...this.tokens].join(', ')}`)
    }
    const { address, link } = this._signed(
      payload,
      (base) => payMessage({ ...base, service, token, amount, invoice }),
      { requireLink: true },
    )
    this._save() // nonce израсходован до сетевого вызова: ретрай не спишет дважды
    const out = await this._module('POST', '/transfer', {
      from: link.evm,
      to: this.serviceAccount,
      token,
      amount,
      invoice,
    })
    return {
      address,
      evm: link.evm,
      service,
      invoice,
      token,
      amount,
      to: this.serviceAccount,
      duplicate: Boolean(out?.duplicate),
      status: 'paid',
      balanceAfter: out?.balance ?? null,
    }
  }

  /**
   * Публичный срез «резерв против обязательств».
   *
   * Обязательства — сумма всех зеркальных балансов из модуля (без адресов:
   * наружу уходят только агрегаты). Резерв — реальный ETH в vault на mainnet.
   * Смысл в том, чтобы любой мог проверить, покрыта ли сеть, а не поверить
   * на слово; поэтому при недоступном источнике резерва отдаётся error, а не
   * выдуманное число.
   */
  async reserve() {
    if (this.reserveCache && this.now() - this.reserveCache.at < this.reserveTtlMs) {
      return this.reserveCache.value
    }
    const state = await this._module('GET', '/state')
    const bySymbol = {}
    for (const balances of Object.values(state?.balances || {})) {
      if (!balances || typeof balances !== 'object') continue
      for (const [symbol, raw] of Object.entries(balances)) {
        let amount
        try {
          amount = BigInt(String(raw))
        } catch {
          continue
        }
        if (amount <= 0n) continue
        bySymbol[symbol] = (bySymbol[symbol] || 0n) + amount
      }
    }
    const liabilitiesBySymbol = {}
    for (const [symbol, amount] of Object.entries(bySymbol)) liabilitiesBySymbol[symbol] = amount.toString()
    const liabilitiesWei = bySymbol[this.reserveSymbol] || 0n

    let reserveWei = null
    let blockNumber = null
    let chainId = null
    let error = null
    if (!this.vaultAddress || !this.rpcUrl) {
      error = 'reserve_source_unconfigured'
    } else {
      try {
        const reader = this.chainBalance || rpcVaultBalance
        const out = await reader({
          rpcUrl: this.rpcUrl,
          vault: this.vaultAddress,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        reserveWei = BigInt(out.balanceWei)
        blockNumber = out.blockNumber ?? null
        chainId = out.chainId ?? null
      } catch (err) {
        error = String(err?.message || 'reserve_source_unreachable').slice(0, 120)
      }
    }

    const coverageBps =
      reserveWei === null || liabilitiesWei === 0n ? null : Number((reserveWei * 10000n) / liabilitiesWei)
    const value = {
      ok: true,
      configured: Boolean(this.vaultAddress && this.rpcUrl),
      symbol: this.reserveSymbol,
      vault: this.vaultAddress || null,
      chainId,
      blockNumber,
      reserveWei: reserveWei === null ? null : reserveWei.toString(),
      liabilitiesWei: liabilitiesWei.toString(),
      liabilitiesBySymbol,
      surplusWei: reserveWei === null ? null : (reserveWei - liabilitiesWei).toString(),
      coverageBps,
      covered: coverageBps === null ? null : coverageBps >= 10000,
      ...(error ? { error } : {}),
      at: new Date(this.now()).toISOString(),
    }
    this.reserveCache = { at: this.now(), value }
    return value
  }
}

/**
 * Баланс vault по JSON-RPC, без зависимостей: три вызова (баланс, блок, сеть).
 * Любая аномалия — исключение, а не ноль: ноль означал бы «сеть полностью
 * без резерва», и это нельзя показывать из-за таймаута.
 */
export async function rpcVaultBalance({ rpcUrl, vault, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const call = async (method, params) => {
    const response = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`rpc_http_${response.status}`)
    const payload = await response.json()
    if (payload?.error) throw new Error(`rpc_error_${payload.error.code ?? 'unknown'}`)
    return payload?.result
  }
  const [balanceHex, blockHex, chainHex] = await Promise.all([
    call('eth_getBalance', [vault, 'latest']),
    call('eth_blockNumber', []),
    call('eth_chainId', []),
  ])
  if (typeof balanceHex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(balanceHex)) throw new Error('rpc_bad_balance')
  const blockNumber = typeof blockHex === 'string' ? Number(BigInt(blockHex)) : null
  const chainId = typeof chainHex === 'string' ? Number(BigInt(chainHex)) : null
  return { balanceWei: BigInt(balanceHex).toString(), blockNumber, chainId }
}
