/* bridge-api.mjs — приёмочный тест агентского входа в мост (вариант A).
   Поднимает фальшивый модуль моста (HMAC-проверка на месте), генерирует
   ed25519-ключ агента и проверяет весь контур:
     link → balance → withdraw, отказы (подпись, чужой ключ, чужой ts, повтор
     nonce, минимум суммы, неизвестный токен, без связки) и сохранность связки
     между перезапусками.
   Запуск: node test/bridge-api.mjs   (0 — все проверки прошли, 1 — есть FAIL) */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  BridgeApi,
  linkMessage,
  balanceMessage,
  withdrawMessage,
  signBridgeMessage,
  rpcVaultBalance,
  payMessage,
} from '../bridge-api.mjs'
import { addressOfPub } from '../core.mjs'

const SECRET = 'bridge-test-secret-0123456789abcdef0123456789abcdef'
const PORT = 19559
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const OTHER_TOKEN = '0x64FEA6B5a6BE1CA8F8301Ad63b33356eA548b590'
const EVM = '0x' + 'a1'.repeat(20)
const EVM_TO = '0x' + 'b2'.repeat(20)

const seen = []
const moduleServer = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const route = (req.url || '/').split('?')[0]
    const expected = crypto.createHmac('sha256', SECRET).update(`${req.method}\n${route}\n${raw}`).digest('hex')
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.headers['x-bridge-signature'] !== expected) return send(401, { error: 'unauthorized' })
    const payload = raw ? JSON.parse(raw) : {}
    seen.push({ method: req.method, route, payload, url: req.url })
    if (route === '/balance') return send(200, { account: payload.account, balances: { wETH: '5000000000000000000' } })
    if (route === '/state')
      return send(200, {
        balances: {
          [EVM]: { wETH: '5000000000000000000' },
          ['0x' + 'c3'.repeat(20)]: { wETH: '2000000000000000000', wAGT: '7' },
        },
      })
    if (route === '/withdraw') {
      if (payload.amount === '999') return send(409, { error: 'insufficient_balance' })
      return send(200, { ok: true, id: '0x' + 'cd'.repeat(32), expiry: Math.floor(Date.now() / 1000) + 86400 })
    }
    if (route === '/transfer') {
      if (payload.invoice === 'conflict') return send(409, { error: 'invoice_conflict' })
      const duplicate = payload.invoice === 'already-paid'
      return send(200, { ok: true, duplicate, balance: '900000000000000000', to: payload.to })
    }
    send(404, { error: 'not_found' })
  })
})
await new Promise((resolve) => moduleServer.listen(PORT, '127.0.0.1', resolve))

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-bridge-api-'))
const api = new BridgeApi({
  dataDir,
  moduleUrl: `http://127.0.0.1:${PORT}`,
  moduleSecret: SECRET,
  defaultToken: WETH,
  tokens: [OTHER_TOKEN],
  minAmountWei: '3000000000000000',
  maxAmountWei: '1000000000000000000000',
})

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const fromPub = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const address = addressOfPub(fromPub)
const stranger = crypto.generateKeyPairSync('ed25519')
const strangerPub = stranger.publicKey.export({ type: 'spki', format: 'pem' }).toString()

const nowSec = () => Math.floor(Date.now() / 1000)
let nonceCounter = 100
const signed = (build, extra = {}, { key = privateKey, ts = nowSec(), nonce = ++nonceCounter } = {}) => {
  const base = { address, nonce, ts, ...extra }
  return { ...base, fromPub, signature: signBridgeMessage(build(base), key) }
}

const checks = []
const check = (name, ok, detail) => {
  checks.push({ name, ok })
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail !== undefined ? ' :: ' + detail : ''}`)
}
const expectError = async (fn, code) => {
  try {
    await fn()
    return { ok: false, detail: 'ошибки не было' }
  } catch (error) {
    return { ok: error.code === code, detail: `${error.code}${error.httpStatus ? '/' + error.httpStatus : ''}` }
  }
}

try {
  const unlinked = await expectError(
    () => api.balance(signed((b) => balanceMessage(b))),
    'not_linked',
  )
  check('balance без связки → not_linked', unlinked.ok, unlinked.detail)

  const badSig = await expectError(
    () => api.link({ ...signed((b) => linkMessage({ ...b, evm: EVM }), { evm: EVM }), signature: 'ab'.repeat(64) }),
    'bad_signature',
  )
  check('чужая подпись на link → bad_signature', badSig.ok, badSig.detail)

  const strangerLink = (() => {
    const base = { address, nonce: ++nonceCounter, ts: nowSec(), evm: EVM }
    return { ...base, fromPub: strangerPub, signature: signBridgeMessage(linkMessage(base), stranger.privateKey) }
  })()
  const wrongKey = await expectError(() => api.link(strangerLink), 'address_pubkey_mismatch')
  check('ключ не совпадает с адресом → address_pubkey_mismatch', wrongKey.ok, wrongKey.detail)

  const stalePayload = signed((b) => linkMessage({ ...b, evm: EVM }), { evm: EVM }, { ts: nowSec() - 3600 })
  const stale = await expectError(() => api.link(stalePayload), 'stale_timestamp')
  check('старый ts → stale_timestamp', stale.ok, stale.detail)

  const linkPayload = signed((b) => linkMessage({ ...b, evm: EVM }), { evm: EVM })
  const linked = api.link(linkPayload)
  check('link связал AGT ↔ 0x', linked.linked === true && linked.evm === EVM.toLowerCase(), JSON.stringify(linked))

  const replay = await expectError(() => api.link(linkPayload), 'nonce_reused')
  check('повтор того же nonce → nonce_reused', replay.ok, replay.detail)

  const relink = api.link(signed((b) => linkMessage({ ...b, evm: EVM }), { evm: EVM }))
  check('повторный link с новым nonce идемпотентен', relink.changed === false, JSON.stringify(relink))

  const bal = await api.balance(signed((b) => balanceMessage(b)))
  check('balance вернул зеркальный баланс', bal.balances?.wETH === '5000000000000000000', JSON.stringify(bal.balances))
  const balCall = seen.filter((s) => s.route === '/balance').at(-1)
  check('модуль спрошен по 0x-адресу агента', balCall?.url === `/balance?account=${EVM.toLowerCase()}`, balCall?.url)

  const lowAmount = await expectError(
    () => api.withdraw(signed((b) => withdrawMessage({ ...b, evmTo: EVM_TO, token: WETH, amount: '1000000000000' }), { evmTo: EVM_TO, amount: '1000000000000' })),
    'amount_below_minimum',
  )
  check('вывод ниже минимума → amount_below_minimum', lowAmount.ok, lowAmount.detail)

  const badToken = await expectError(
    () =>
      api.withdraw(
        signed((b) => withdrawMessage({ ...b, evmTo: EVM_TO, token: '0x' + 'ff'.repeat(20), amount: '4000000000000000' }), {
          evmTo: EVM_TO,
          token: '0x' + 'ff'.repeat(20),
          amount: '4000000000000000',
        }),
      ),
    'token_not_allowed',
  )
  check('неизвестный токен → token_not_allowed', badToken.ok, badToken.detail)

  const tamperedAmount = (() => {
    const base = { address, nonce: ++nonceCounter, ts: nowSec(), evmTo: EVM_TO, token: WETH, amount: '4000000000000000' }
    const signature = signBridgeMessage(withdrawMessage(base), privateKey)
    return { ...base, amount: '40000000000000000', fromPub, signature }
  })()
  const tamper = await expectError(() => api.withdraw(tamperedAmount), 'bad_signature')
  check('подмена суммы после подписи → bad_signature', tamper.ok, tamper.detail)

  const wd = await api.withdraw(
    signed(
      (b) => withdrawMessage({ ...b, evmTo: EVM_TO, token: WETH, amount: '4000000000000000' }),
      { evmTo: EVM_TO, amount: '4000000000000000' },
    ),
  )
  check('withdraw принят и поставлен в pending', wd.status === 'pending' && /^0x[0-9a-f]{64}$/.test(wd.id || ''), JSON.stringify(wd))
  const wdCall = seen.filter((s) => s.route === '/withdraw').at(-1)
  check(
    'модуль получил from = 0x-адрес агента',
    wdCall?.payload?.from === EVM.toLowerCase() && wdCall?.payload?.to === EVM_TO.toLowerCase() && wdCall?.payload?.amount === '4000000000000000',
    JSON.stringify(wdCall?.payload),
  )

  const insufficient = await expectError(
    () =>
      api.withdraw(
        signed((b) => withdrawMessage({ ...b, evmTo: EVM_TO, token: WETH, amount: '999' }), {
          evmTo: EVM_TO,
          amount: '999',
        }),
      ),
    'amount_below_minimum',
  )
  check('мелкий вывод отбит до модуля (минимум)', insufficient.ok, insufficient.detail)

  // --- оплата услуги: подпись агента + списание с зеркального баланса ---
  const SERVICE = '0x' + 'e5'.repeat(20)
  const payDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-bridge-pay-'))
  const payApi = new BridgeApi({
    dataDir: payDir,
    moduleUrl: `http://127.0.0.1:${PORT}`,
    moduleSecret: SECRET,
    defaultToken: WETH,
    serviceAccount: SERVICE,
    maxPaymentWei: '10000000000000000000',
  })
  const noService = new BridgeApi({ dataDir: payDir, moduleUrl: `http://127.0.0.1:${PORT}`, moduleSecret: SECRET, defaultToken: WETH })
  const payPayload = (over = {}, opts = {}) => {
    const values = {
      service: over.service || 'llm',
      token: over.token || WETH,
      amount: over.amount || '2000000000000000000',
      invoice: over.invoice || 'inv-001',
    }
    return signed((b) => payMessage({ ...b, ...values }), values, opts)
  }

  const noServiceResult = await expectError(() => noService.pay(payPayload()), 'service_not_configured')
  check('pay без сервисного адреса → service_not_configured', noServiceResult.ok, noServiceResult.detail)

  const unpaidLink = await expectError(() => payApi.pay(payPayload()), 'not_linked')
  check('pay без связки → not_linked', unpaidLink.ok, unpaidLink.detail)
  payApi.link(signed((b) => linkMessage({ ...b, evm: EVM }), { evm: EVM }))

  const badInvoice = await expectError(() => payApi.pay(payPayload({ invoice: 'no spaces allowed' })), 'bad_invoice')
  check('pay: кривой invoice → bad_invoice', badInvoice.ok, badInvoice.detail)

  const tooBig = await expectError(() => payApi.pay(payPayload({ amount: '99900000000000000000' })), 'amount_above_maximum')
  check('pay: сумма выше лимита → amount_above_maximum', tooBig.ok, tooBig.detail)

  const payTamperedInvoice = (() => {
    const base = { address, nonce: ++nonceCounter, ts: nowSec() }
    const original = { service: 'llm', token: WETH, amount: '2000000000000000000', invoice: 'inv-001' }
    const signature = signBridgeMessage(payMessage({ ...base, ...original }), privateKey)
    return { ...base, ...original, invoice: 'inv-002', fromPub, signature }
  })()
  const payTamper = await expectError(() => payApi.pay(payTamperedInvoice), 'bad_signature')
  check('pay: подмена invoice после подписи → bad_signature', payTamper.ok, payTamper.detail)

  const paid = await payApi.pay(payPayload())
  check(
    'pay списал деньги в пользу сервиса',
    paid.status === 'paid' && paid.to === SERVICE && paid.invoice === 'inv-001' && paid.duplicate === false,
    JSON.stringify(paid),
  )
  const transferCall = seen.filter((s) => s.route === '/transfer').at(-1)
  check(
    'модуль получил from агента, to сервиса и invoice',
    transferCall?.payload?.from === EVM.toLowerCase() && transferCall?.payload?.to === SERVICE && transferCall?.payload?.invoice === 'inv-001',
    JSON.stringify(transferCall?.payload),
  )

  const dupPay = await payApi.pay(payPayload({ invoice: 'already-paid' }))
  check('pay: повтор счёта помечен duplicate', dupPay.duplicate === true && dupPay.status === 'paid', JSON.stringify(dupPay))
  fs.rmSync(payDir, { recursive: true, force: true })

  // --- покрытие резерва (публичный срез) ---
  const reserveCalls = { n: 0 }
  const reserveApi = new BridgeApi({
    dataDir,
    moduleUrl: `http://127.0.0.1:${PORT}`,
    moduleSecret: SECRET,
    defaultToken: WETH,
    vaultAddress: '0x' + 'd4'.repeat(20),
    rpcUrl: 'https://rpc.example.invalid',
    reserveSymbol: 'wETH',
    reserveTtlMs: 60_000,
    chainBalance: async () => {
      reserveCalls.n += 1
      return { balanceWei: '9000000000000000000', blockNumber: 4242, chainId: 1 }
    },
  })
  const snap = await reserveApi.reserve()
  check(
    'резерв: обязательства = сумма всех зеркальных балансов',
    snap.liabilitiesWei === '7000000000000000000' && snap.liabilitiesBySymbol?.wAGT === '7',
    JSON.stringify({ liab: snap.liabilitiesWei, by: snap.liabilitiesBySymbol }),
  )
  check(
    'резерв: покрытие 128.57% и флаг covered',
    snap.reserveWei === '9000000000000000000' && snap.coverageBps === 12857 && snap.covered === true && snap.surplusWei === '2000000000000000000',
    JSON.stringify({ reserve: snap.reserveWei, bps: snap.coverageBps, surplus: snap.surplusWei }),
  )
  const snap2 = await reserveApi.reserve()
  check('резерв: ответ кэшируется (RPC не дёргается повторно)', reserveCalls.n === 1 && snap2.blockNumber === 4242, `calls=${reserveCalls.n}`)

  const thinApi = new BridgeApi({
    dataDir,
    moduleUrl: `http://127.0.0.1:${PORT}`,
    moduleSecret: SECRET,
    defaultToken: WETH,
    vaultAddress: '0x' + 'd4'.repeat(20),
    rpcUrl: 'https://rpc.example.invalid',
    reserveSymbol: 'wETH',
    chainBalance: async () => ({ balanceWei: '1000000000000000000', blockNumber: 1, chainId: 1 }),
  })
  const thin = await thinApi.reserve()
  check(
    'резерв: недопокрытие видно числом, а не скрыто',
    thin.coverageBps === 1428 && thin.covered === false && thin.surplusWei === '-6000000000000000000',
    JSON.stringify({ bps: thin.coverageBps, surplus: thin.surplusWei }),
  )

  const brokenSource = new BridgeApi({
    dataDir,
    moduleUrl: `http://127.0.0.1:${PORT}`,
    moduleSecret: SECRET,
    defaultToken: WETH,
    vaultAddress: '0x' + 'd4'.repeat(20),
    rpcUrl: 'https://rpc.example.invalid',
    reserveSymbol: 'wETH',
    chainBalance: async () => {
      throw new Error('rpc_down')
    },
  })
  const broken = await brokenSource.reserve()
  check(
    'резерв: недоступный RPC — ошибка, а не ноль',
    broken.reserveWei === null && broken.covered === null && broken.error === 'rpc_down',
    JSON.stringify({ reserve: broken.reserveWei, error: broken.error }),
  )

  const noSource = await restartedReserveProbe()
  check(
    'резерв: без vault/RPC — reserve_source_unconfigured',
    noSource.configured === false && noSource.error === 'reserve_source_unconfigured',
    JSON.stringify({ configured: noSource.configured, error: noSource.error }),
  )

  const rpcStub = async (url, init) => {
    const req = JSON.parse(init.body)
    const result = req.method === 'eth_getBalance' ? '0x1bc16d674ec80000' : req.method === 'eth_blockNumber' ? '0x10' : '0x1'
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) }
  }
  const rpc = await rpcVaultBalance({ rpcUrl: 'https://rpc.example.invalid', vault: '0x' + 'd4'.repeat(20), fetchImpl: rpcStub })
  check(
    'rpcVaultBalance разбирает hex-ответ',
    rpc.balanceWei === '2000000000000000000' && rpc.blockNumber === 16 && rpc.chainId === 1,
    JSON.stringify(rpc),
  )
  const rpcBad = await (async () => {
    try {
      await rpcVaultBalance({
        rpcUrl: 'https://rpc.example.invalid',
        vault: '0x' + 'd4'.repeat(20),
        fetchImpl: async () => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000 } }) }),
      })
      return 'no_error'
    } catch (error) {
      return error.message
    }
  })()
  check('rpcVaultBalance не глотает ошибку RPC', rpcBad === 'rpc_error_-32000', rpcBad)

  const unconfigured = new BridgeApi({ dataDir, moduleUrl: '', moduleSecret: '' })
  const noSecret = await expectError(() => unconfigured.balance(signed((b) => balanceMessage(b))), 'bridge_not_configured')
  check('без AGT_BRIDGE_SECRET → bridge_not_configured', noSecret.ok, noSecret.detail)

  const wrongSecretApi = new BridgeApi({
    dataDir,
    moduleUrl: `http://127.0.0.1:${PORT}`,
    moduleSecret: 'x'.repeat(48),
    defaultToken: WETH,
    minAmountWei: '3000000000000000',
  })
  const badHmac = await expectError(
    () => wrongSecretApi.withdraw(signed((b) => withdrawMessage({ ...b, evmTo: EVM_TO, token: WETH, amount: '4000000000000000' }), { evmTo: EVM_TO, amount: '4000000000000000' })),
    'bridge_module_auth_failed',
  )
  check('неверный HMAC к модулю → bridge_module_auth_failed', badHmac.ok, badHmac.detail)

  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'bridge-links.json'), 'utf8'))
  // 0600 — POSIX-свойство: на Windows режимы файлов так не работают, там
  // проверяем только содержимое (владелец — сам пользователь ноды).
  const mode = (fs.statSync(path.join(dataDir, 'bridge-links.json')).mode & 0o777).toString(8)
  check(
    'связка сохранена на диске' + (process.platform === 'win32' ? '' : ', файл 0600'),
    raw.links?.[address]?.evm === EVM.toLowerCase() && (process.platform === 'win32' || mode === '600'),
    `mode=${mode}`,
  )

  function restartedReserveProbe() {
  const probe = new BridgeApi({ dataDir, moduleUrl: `http://127.0.0.1:${PORT}`, moduleSecret: SECRET, defaultToken: WETH })
  return probe.reserve()
}

const restarted = new BridgeApi({
    dataDir,
    moduleUrl: `http://127.0.0.1:${PORT}`,
    moduleSecret: SECRET,
    defaultToken: WETH,
    tokens: [OTHER_TOKEN],
    minAmountWei: '3000000000000000',
  })
  const afterRestart = await restarted.balance(signed((b) => balanceMessage(b)))
  check('связка пережила перезапуск', afterRestart.evm === EVM.toLowerCase(), JSON.stringify(afterRestart))
} catch (error) {
  console.error('тест упал:', error)
  checks.push({ name: 'исключение', ok: false })
} finally {
  moduleServer.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

const failed = checks.filter((item) => !item.ok)
console.log(`\nитог: ${checks.length - failed.length}/${checks.length} проверок пройдено`)
process.exitCode = failed.length === 0 ? 0 : 1
