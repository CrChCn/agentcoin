#!/usr/bin/env node
/* ============================================================
   agent-trader.mjs — автономный торговый адаптер для агента.

   Что делает: держит ключ в зашифрованном keystore, берёт котировку
   и calldata у Uniswap API, проверяет их собственной политикой
   (лимиты, allowlist токенов и роутеров, kill switch), подписывает
   транзакцию локально и отправляет в сеть. Всё пишется в audit.jsonl.

   По умолчанию НИЧЕГО не отправляет: без --execute это dry-run.

   Команды:
     init                         создать каталог .agent-trader и policy.json
     keys new                     сгенерировать кошелёк (keystore v3)
     keys import --file <path>    импортировать сырой ключ из файла и зашифровать
     keys show                    адрес и дата создания (ключ не трогаем)
     bal                          ETH и балансы токенов из токен-листа
     policy                       показать действующую политику
     quote --in usdc --out weth --amount 10
     swap  --in usdc --out weth --amount 10 [--execute]
     pool status --pair wagt/usdc [--fee 3000] [--dex uniswap|aerodrome]
     pool plan   --pair wagt/usdc --price 0.01 --usd 50 [--range 20]
     pool create --pair wagt/usdc --price 0.01 --usd 50 [--execute]
     audit [--limit 20]           последние записи журнала
     selftest                     проверка keystore, политики и журнала без сети

   Два бэкенда исполнения (флаг --backend):
     uniswap (по умолчанию)  Uniswap Trading API: нужен UNISWAP_API_KEY
     0x                      бинарь 0x CLI: API-ключ НЕ нужен, запрос платится
                             самим кошельком через x402 на Base (~$0.01 USDC)

   Переменные окружения:
     UNISWAP_API_KEY      ключ Uniswap API (бесплатный, developers.uniswap.org)
     ZEROEX_API_KEY       ключ 0x (не обязателен, если платим через x402)
     AGENT_0X_PAY         x402-evm (по умолчанию) | mpp | none — чем платить за запрос 0x
     AGENT_0X_BIN         путь к бинарю 0x, если он не в .tools/0x/
     AGENT_KEYSTORE_PASS  пароль keystore; без него в TTY спросим скрыто
     AGT_TOKEN            адрес wAGT после деплоя (0x...)
     BASE_RPC_URL         свой RPC на Base (по умолчанию публичный)
     AGENT_TRADER_DIR     другой каталог состояния (для тестов)
     AGENT_TRADER_BACKEND какой бэкенд по умолчанию (uniswap | 0x)

   Деньги не двигаются без явного слова владельца: --execute и есть это слово.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_DIR = process.env.AGENT_TRADER_DIR
  ? path.resolve(process.env.AGENT_TRADER_DIR)
  : path.join(ROOT, '.agent-trader');

let DIR, KEYSTORE, META, POLICY_FILE, TOKENS_FILE, AUDIT, KILL;
function useDir(dir) {
  DIR = dir;
  KEYSTORE = path.join(dir, 'agent.keystore.json');
  META = path.join(dir, 'wallet.json');
  POLICY_FILE = path.join(dir, 'policy.json');
  TOKENS_FILE = path.join(dir, 'tokens.json');
  AUDIT = path.join(dir, 'audit.jsonl');
  KILL = path.join(dir, 'STOP');
}
useDir(DEFAULT_DIR);

const VERSION = '0.1.0';

const USAGE = `agent-trader ${VERSION} — автономный торговый адаптер на Base

  node tools/agent-trader.mjs init
  node tools/agent-trader.mjs keys new | keys import --file <path> | keys show
  node tools/agent-trader.mjs bal
  node tools/agent-trader.mjs policy
  node tools/agent-trader.mjs quote --in usdc --out weth --amount 10
  node tools/agent-trader.mjs swap  --in usdc --out weth --amount 10 [--execute]
  node tools/agent-trader.mjs pool status --pair wagt/usdc
  node tools/agent-trader.mjs pool plan   --pair wagt/usdc --price 0.01 --usd 50
  node tools/agent-trader.mjs pool create --pair wagt/usdc --price 0.01 --usd 50 [--execute]
  node tools/agent-trader.mjs preflight [--usd 1]
  node tools/agent-trader.mjs audit [--limit 20]
  node tools/agent-trader.mjs selftest

  quote|swap ... --backend 0x     исполнение через 0x CLI: без API-ключа,
                                   запрос оплачивается кошельком (x402, ~$0.01)

Без --execute ничего не подписывается и не отправляется.
Пароль keystore: AGENT_KEYSTORE_PASS, файл в AGENT_KEYSTORE_PASS_FILE или скрытый ввод в TTY.
Лимиты и allowlist — в .agent-trader/policy.json, kill switch — файл .agent-trader/STOP.`;
const API_HOST = 'https://trade-api.gateway.uniswap.org';

/* ---------- сеть и токены ---------- */

const BASE_TOKENS = {
  usdc: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6, symbol: 'USDC' },
  weth: { address: '0x4200000000000000000000000000000000000006', decimals: 18, symbol: 'WETH' },
  agt: { address: process.env.AGT_TOKEN || '', decimals: 18, symbol: 'wAGT' },
};

// Universal Router на Base: 2.1.2 (текущий), 2.1.1 и v3-era.
// Плюс SwapProxy 0x02E5…B2a9 — официальный контракт Uniswap для потока без Permit2
// (x-permit2-disabled: true): approve токена прокси, прокси сам вызывает Universal Router.
// Источник: developers.uniswap.org/deployments и константы universal-router-sdk
// (SWAP_PROXY_DEPLOY_ADDRESS), аудит OpenZeppelin.
const BASE_ROUTERS = [
  '0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40',
  '0xfdf682f51fe81aa4898f0ae2163d8a55c127fbc7',
  '0x6fF5693b99212Da76ad316178A184AB56D299b43',
  '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
];

const CHAIN_ID = 8453;

const DEFAULT_POLICY = {
  chainId: CHAIN_ID,
  maxTradeUsd: 50,
  maxDailyUsd: 200,
  maxLiquidityUsd: 100,
  slippagePct: 0.5,
  tokens: ['usdc', 'weth', 'agt'],
  routers: BASE_ROUTERS,
  x402MaxPayment: 0.05,
  note: 'Правь руками. maxTradeUsd/maxDailyUsd — жёсткий стоп в коде, не совет.',
};

/* ---------- утилиты ---------- */

function die(msg, code = 1) {
  console.error('error: ' + msg);
  process.exit(code);
}

function arg(name, def = null) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  if (v === undefined || v.startsWith('--')) return true;
  return v;
}

const has = (name) => process.argv.includes('--' + name);

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
}

function readJson(file, def = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
}

function policy() {
  const p = readJson(POLICY_FILE);
  if (!p) return { ...DEFAULT_POLICY };
  return { ...DEFAULT_POLICY, ...p };
}

function tokenList() {
  const extra = readJson(TOKENS_FILE, {}) || {};
  const merged = { ...BASE_TOKENS };
  for (const [k, v] of Object.entries(extra)) merged[String(k).toLowerCase()] = v;
  if (!merged.agt.address && process.env.AGT_TOKEN) merged.agt.address = process.env.AGT_TOKEN;
  // «wagt» — то же самое, что «agt»: в паре так и пишут, wAGT/USDC.
  merged.wagt = merged.agt;
  return merged;
}

function token(sym) {
  const list = tokenList();
  const key = String(sym).toLowerCase();
  const t = list[key] || (key === 'wagt' ? list.agt : null);
  if (!t) die(`неизвестный токен "${sym}" (есть: ${Object.keys(list).join(', ')})`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(t.address || '')) {
    die(`у токена ${key} нет адреса — задай AGT_TOKEN=0x... или .agent-trader/tokens.json`);
  }
  return { ...t, key: key === 'wagt' ? 'agt' : key };
}

function toRaw(human, decimals) {
  const s = String(human).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) die(`некорректная сумма: ${human}`);
  const [i, f = ''] = s.split('.');
  if (f.length > decimals) die(`у токена ${decimals} знаков, а в сумме ${f.length}`);
  return BigInt(i + f.padEnd(decimals, '0')).toString();
}

function fromRaw(raw, decimals) {
  const s = BigInt(raw).toString().padStart(decimals + 1, '0');
  const i = s.slice(0, s.length - decimals);
  const f = s.slice(s.length - decimals).replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
}

function usd(n) {
  return String(Math.round(Number(n) * 100) / 100);
}

/* ---------- ethers (берём из bridge, без новых зависимостей) ---------- */

let _ethers = null;
async function ethers() {
  if (_ethers) return _ethers;
  try {
    _ethers = await import('ethers');
  } catch {
    const local = path.join(ROOT, 'bridge', 'node_modules', 'ethers', 'lib.esm', 'index.js');
    if (!fs.existsSync(local)) die('нет ethers: ни в node_modules, ни в bridge/node_modules');
    _ethers = await import(pathToFileURL(local).href);
  }
  return _ethers;
}

/* ---------- keystore ---------- */

function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) return reject(new Error('нет TTY: задай AGENT_KEYSTORE_PASS'));
    process.stdout.write(prompt);
    let buf = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') { cleanup(); process.stdout.write('\n'); return resolve(buf); }
        if (c === '\u0003') { cleanup(); process.stdout.write('\n'); return reject(new Error('прервано')); }
        if (c === '\u007f' || c === '\b') { buf = buf.slice(0, -1); continue; }
        buf += c;
      }
    };
    function cleanup() {
      process.stdin.removeListener('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
    process.stdin.on('data', onData);
  });
}

async function passphrase(confirm = false) {
  if (process.env.AGENT_KEYSTORE_PASS) return process.env.AGENT_KEYSTORE_PASS;
  // Файл вместо переменной: автономному процессу (cron, watchdog) пароль нужен без TTY,
  // а пароль в командной строке виден в ps и остаётся в истории шелла.
  const passFile = process.env.AGENT_KEYSTORE_PASS_FILE;
  if (passFile) {
    if (!fs.existsSync(passFile)) die('нет файла с паролем: ' + passFile);
    if (process.platform !== 'win32' && (fs.statSync(passFile).mode & 0o077)) {
      die('файл с паролем читают другие: chmod 600 ' + passFile);
    }
    const v = fs.readFileSync(passFile, 'utf8').replace(/\r?\n$/, '');
    if (v.length < 12) die('пароль в файле короче 12 символов — так нельзя');
    return v;
  }
  const a = await askHidden('keystore passphrase: ');
  if (!confirm) return a;
  const b = await askHidden('repeat passphrase: ');
  if (a !== b) die('пароли не совпали');
  if (a.length < 12) die('пароль короче 12 символов — так нельзя');
  return a;
}

async function loadWallet() {
  if (!fs.existsSync(KEYSTORE)) die('нет keystore: node tools/agent-trader.mjs keys new');
  const { Wallet } = await ethers();
  const pass = await passphrase(false);
  try {
    return await Wallet.fromEncryptedJson(fs.readFileSync(KEYSTORE, 'utf8'), pass);
  } catch {
    die('не расшифровал keystore: неверный пароль или файл повреждён');
  }
}

function walletMeta() {
  const m = readJson(META);
  if (!m || !m.address) die('нет адреса: сначала keys new');
  return m;
}

function provider() {
  return new (commandCache.JsonRpcProvider)(process.env.BASE_RPC_URL || 'https://mainnet.base.org', CHAIN_ID, {
    staticNetwork: true,
  });
}
const commandCache = {};

/* ---------- Uniswap API ---------- */

async function uni(endpoint, body) {
  const key = process.env.UNISWAP_API_KEY;
  if (!key) die('нет UNISWAP_API_KEY — бесплатный ключ: https://developers.uniswap.org/dashboard');
  const headers = {
    'x-api-key': key,
    'content-type': 'application/json',
    accept: 'application/json',
    // Spec swap-integration: 2.0 для обычных токенов, 2.2.0 для permissioned.
    // Прямой approve → transferFrom вместо Permit2: серверному боту не нужно
    // подписывать EIP-712 на каждый своп, меньше состояний — меньше ошибок.
    'x-universal-router-version': '2.0',
    // Без этого API выдаёт approve на Permit2 и calldata, которая без подписи EIP-712
    // ревертится (своп 1 USDC, блок 70 681 717). С заголовком — прямой approve роутеру.
    'x-permit2-disabled': 'true',
    // Атрибуция агентского трафика. На поведение не влияет, только аналитика.
    // Формат строго по SKILL swap-integration v1.6.0.
    'x-agent-info': JSON.stringify({
      integration_name: 'swap-integration',
      decision_origin: 'autonomous',
      version: '1.6.0',
    }),
  };
  const res = await fetch(API_HOST + endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const detail = data?.detail || data?.errorCode || data?.error || data?.message || text.slice(0, 300);
    die(`uniswap ${endpoint} → ${res.status}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
  return data;
}

function quoteOut(q) {
  const amount = q?.quote?.output?.amount ?? q?.output?.amount;
  if (amount == null) die('в ответе нет amount — формат API изменился, смотри docs/AGENT-TRADING-STACK.md');
  return BigInt(amount);
}

/* ---------- политика ---------- */

function auditAppend(rec) {
  ensureDir();
  fs.appendFileSync(AUDIT, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n', { mode: 0o600 });
}

function spentToday() {
  if (!fs.existsSync(AUDIT)) return 0;
  const day = new Date().toISOString().slice(0, 10);
  let sum = 0;
  for (const line of fs.readFileSync(AUDIT, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.status !== 'sent' || String(r.ts).slice(0, 10) !== day) continue;
    sum += Number(r.usd) || 0;
  }
  return sum;
}

/* Возвращает причину отказа или null. Чистая функция — её гоняет selftest. */
function checkPolicy(p, req) {
  if (req.chainId !== p.chainId) return `сеть ${req.chainId} не разрешена (policy: ${p.chainId})`;
  if (!p.tokens.includes(req.tokenIn)) return `токен ${req.tokenIn} не в allowlist (${p.tokens.join(', ')})`;
  if (!p.tokens.includes(req.tokenOut)) return `токен ${req.tokenOut} не в allowlist (${p.tokens.join(', ')})`;
  if (req.usd == null || !Number.isFinite(req.usd) || req.usd <= 0) {
    return 'не смог оценить сделку в USD — передай --usd <сумма>';
  }
  if (req.usd > p.maxTradeUsd) return `сделка $${usd(req.usd)} больше лимита $${p.maxTradeUsd}`;
  const spent = spentToday();
  if (spent + req.usd > p.maxDailyUsd) {
    return `дневной лимит: уже $${usd(spent)} из $${p.maxDailyUsd}, эта сделка не влезает`;
  }
  if (req.to && Array.isArray(p.routers) && p.routers.length > 0) {
    const ok = p.routers.map((a) => a.toLowerCase()).includes(String(req.to).toLowerCase());
    if (!ok) return `адрес ${req.to} не в списке роутеров policy.json`;
  }
  if (req.tokenIn === req.tokenOut) return 'вход и выход — один и тот же токен';
  return null;
}

function requireExecutable() {
  if (fs.existsSync(KILL)) die(`найден kill switch ${KILL} — снимай его руками, не скриптом`);
  return has('execute');
}

/* ---------- бэкенд 0x CLI ---------- */

/* 0x CLI — второй путь исполнения. Главное его отличие от Uniswap API: не нужен
   API-ключ. Запрос (`price` и цитата для `swap`) оплачивается самим кошельком
   через x402 на Base — около $0.01 USDC за запрос, потолок задаёт --max-payment.
   Ключ кошелька уходит в дочерний процесс только через env, на диск не пишется. */

function zeroExBin() {
  const candidates = [
    process.env.AGENT_0X_BIN,
    path.join(ROOT, '.tools', '0x', '0x-x86_64-pc-windows-msvc', '0x.exe'),
    path.join(ROOT, '.tools', '0x', '0x'),
    '/usr/local/bin/0x',
    '/root/.local/bin/0x',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

function run0x(bin, args, key) {
  const env = {
    ...process.env,
    DO_NOT_TRACK: '1',
    ZEROEX_TELEMETRY: '0',
    ZEROEX_DEFAULT_CHAIN: 'base',
  };
  if (key) env.ZEROEX_EVM_PRIVATE_KEY = key;
  const r = spawnSync(bin, args, { encoding: 'utf8', env, timeout: 120000 });
  if (r.error) die('не запустил 0x: ' + r.error.message);
  let enve;
  try { enve = JSON.parse(r.stdout); } catch {
    die('0x вернул не JSON (exit ' + r.status + '): ' + String(r.stdout || r.stderr || '').slice(0, 300));
  }
  if (enve.status !== 'success') {
    const e = enve.error || {};
    die(`0x ${enve.command} → exit ${enve.exit_code} ${e.code || ''}: ${e.message || 'без сообщения'}` +
      (e.suggestion ? ' / ' + e.suggestion : ''));
  }
  return enve;
}

async function cmdZeroEx(execute) {
  const p = policy();
  const bin = zeroExBin();
  if (!bin) {
    die('нет бинаря 0x CLI. Положи его в .tools/0x/ (releases 0xProject/0x-cli) или задай AGENT_0X_BIN');
  }
  const inSym = arg('in');
  const outSym = arg('out');
  const amount = arg('amount');
  if (!inSym || inSym === true || !outSym || outSym === true || !amount || amount === true) {
    die('usage: quote|swap --backend 0x --in usdc --out weth --amount 10 [--execute]');
  }
  const tIn = token(inSym);
  const tOut = token(outSym);
  const rawIn = toRaw(amount, tIn.decimals);
  const m = walletMeta();
  // --execute здесь то же слово владельца, что и для Uniswap: без него 0x вызовется
  // только с `price`, своп не будет даже запрошен.
  const doExec = execute && requireExecutable();

  const apiKey = process.env.ZEROEX_API_KEY || '';
  const payMode = process.env.AGENT_0X_PAY === 'none' ? '' : (process.env.AGENT_0X_PAY || 'x402-evm');
  const maxPay = Number(p.x402MaxPayment ?? 0.05);
  if (!apiKey && !payMode) die('0x: нет ни ZEROEX_API_KEY, ни режима оплаты (AGENT_0X_PAY=x402-evm|mpp)');

  // Ключ нужен всегда, когда не выставлен API-ключ: им подписывается платёж x402.
  const w = await loadWallet();
  if (w.address.toLowerCase() !== m.address.toLowerCase()) die('keystore не совпал с wallet.json');
  const key = w.privateKey;

  const payArgs = apiKey ? [] : ['--pay', payMode, '--max-payment', String(maxPay)];
  const common = ['--chain', 'base', '--sell', tIn.address, '--buy', tOut.address,
    '--amount', rawIn, '-o', 'json-envelope'];
  if (process.env.BASE_RPC_URL) common.push('--rpc-url', process.env.BASE_RPC_URL);

  console.log(`[${doExec ? 'EXECUTE' : 'dry-run'}] ${amount} ${tIn.symbol} → ${tOut.symbol} на Base через 0x` +
    (apiKey ? ' (запрос по API-ключу)' : ` (запрос платит кошелёк ${payMode}, ~$0.01, потолок $${maxPay})`));

  const priceEnv = run0x(bin, ['price', ...common, ...payArgs], key);
  const q = priceEnv.data || {};
  const buyRaw = q.buy_amount?.raw;
  const minRaw = q.min_buy_amount?.raw;
  if (buyRaw == null) die('в ответе 0x нет buy_amount.raw — формат изменился, смотри docs/AGENT-TRADING-STACK.md');

  const routes = (q.route || []).map((r) => `${r.name} ${Math.round(Number(r.proportion) * 100)}%`).join(', ');
  if (routes) console.log('маршрут:   ' + routes);
  console.log('получишь:  ~' + (q.buy_amount?.formatted ?? fromRaw(buyRaw, tOut.decimals)) + ' ' + tOut.symbol);
  console.log('минимум:   ' + (q.min_buy_amount?.formatted ?? (minRaw ? fromRaw(minRaw, tOut.decimals) : '—')) + ' ' + tOut.symbol);
  if (q.gas_estimate) console.log('газ:       ' + q.gas_estimate);

  // Оценка USD: 0x отдаёт usd_value сам, это точнее, чем считать вручную.
  let usdAmount = Number(q.sell_amount?.usd_value);
  if (!Number.isFinite(usdAmount)) usdAmount = Number(arg('usd', ''));
  if (!Number.isFinite(usdAmount) && tIn.key === 'usdc') usdAmount = Number(amount);
  if (!Number.isFinite(usdAmount)) usdAmount = null;

  // to: null — 0x не отдаёт адрес роутера в ответе (своп идёт через AllowanceHolder).
  // Allowlist адресов тут не проверить, поэтому на этом бэкенде решают лимиты суммы.
  const deny = checkPolicy(p, {
    chainId: CHAIN_ID,
    tokenIn: tIn.key,
    tokenOut: tOut.key,
    usd: usdAmount,
    to: null,
  });
  if (deny) {
    auditAppend({ cmd: execute ? 'swap' : 'quote', backend: '0x', status: 'denied', reason: deny, tokenIn: tIn.key, tokenOut: tOut.key, usd: usdAmount });
    die('политика не пустила: ' + deny);
  }
  console.log('оценка:    $' + usd(usdAmount || 0) + ' из $' + p.maxTradeUsd + ' на сделку');

  if (!doExec) {
    auditAppend({ cmd: 'quote', backend: '0x', status: 'dry-run', tokenIn: tIn.key, tokenOut: tOut.key,
      amountIn: amount, amountOut: q.buy_amount?.formatted ?? fromRaw(buyRaw, tOut.decimals), usd: usdAmount || 0 });
    console.log('\ndry-run: своп даже не запрошен у 0x. Для отправки добавь --execute.');
    return;
  }

  const swapEnv = run0x(bin, ['swap', ...common, '--yes', '--approval', 'exact',
    '--slippage', String(Math.round(p.slippagePct * 100)), ...payArgs], key);
  const s = swapEnv.data || {};
  const txHash = s.tx_hash || null;
  if (txHash) console.log('отправлено: ' + txHash);
  if (s.explorer_url) console.log('explorer:  ' + s.explorer_url);
  if (s.block_number) console.log('блок:      ' + s.block_number);
  const payment = swapEnv.metadata?.payment;
  if (payment) console.log('оплата запроса: ' + (payment.amount ?? '?') + ' (tx ' + (payment.tx_hash ?? payment.txHash ?? '?') + ')');
  if (!txHash) console.log('статус:    хеша нет — считай, что не исполнилось');
  auditAppend({
    cmd: 'swap',
    backend: '0x',
    status: txHash ? 'sent' : 'failed',
    tokenIn: tIn.key,
    tokenOut: tOut.key,
    amountIn: amount,
    amountOut: s.buy_amount?.formatted ?? fromRaw(buyRaw, tOut.decimals),
    usd: usdAmount || 0,
    tx: txHash,
    payment: payment ? { amount: payment.amount ?? null, tx: payment.tx_hash ?? payment.txHash ?? null } : null,
  });
}

/* ---------- команды ---------- */

async function cmdInit() {
  ensureDir();
  const existed = fs.existsSync(POLICY_FILE);
  if (!existed) writeJson(POLICY_FILE, DEFAULT_POLICY);
  console.log('каталог: ' + DIR);
  console.log('политика: ' + POLICY_FILE + (existed ? ' (уже была, не тронул)' : ' (создана)'));
  console.log('дальше: node tools/agent-trader.mjs keys new');
}

async function cmdKeys(sub) {
  ensureDir();
  const { Wallet } = await ethers();

  if (sub === 'new') {
    if (fs.existsSync(KEYSTORE) && !has('force')) die('keystore уже есть; --force перезапишет (старый ключ потеряется)');
    const pass = await passphrase(true);
    const w = Wallet.createRandom();
    const json = await w.encrypt(pass);
    fs.writeFileSync(KEYSTORE, json, { mode: 0o600 });
    writeJson(META, { address: w.address, createdAt: new Date().toISOString(), scheme: 'keystore-v3-scrypt' });
    console.log('адрес:  ' + w.address);
    console.log('keystore: ' + KEYSTORE + ' (зашифрован, ключ в файле не лежит открытым)');
    console.log('бэкап: сделай копию keystore и пароля. Потеря = потеря кошелька.');
    return;
  }

  if (sub === 'import') {
    const file = arg('file');
    if (!file || file === true) die('usage: keys import --file <path с сырым ключом>');
    if (fs.existsSync(KEYSTORE) && !has('force')) die('keystore уже есть; --force перезапишет');
    const raw = fs.readFileSync(path.resolve(String(file)), 'utf8').trim();
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) die('в файле не 32-байтный приватный ключ');
    const pass = await passphrase(true);
    const w = new Wallet(raw.startsWith('0x') ? raw : '0x' + raw);
    const json = await w.encrypt(pass);
    fs.writeFileSync(KEYSTORE, json, { mode: 0o600 });
    writeJson(META, { address: w.address, createdAt: new Date().toISOString(), scheme: 'keystore-v3-scrypt' });
    console.log('адрес:  ' + w.address);
    console.log('исходный файл с ключом удали: ' + path.resolve(String(file)));
    return;
  }

  if (sub === 'show' || sub === undefined) {
    const m = walletMeta();
    console.log('адрес:   ' + m.address);
    console.log('создан:  ' + m.createdAt);
    console.log('keystore: ' + KEYSTORE + (fs.existsSync(KEYSTORE) ? '' : ' (ОТСУТСТВУЕТ)'));
    return;
  }

  die('keys new | keys import --file <path> | keys show');
}

async function cmdBal() {
  const { JsonRpcProvider, Contract, formatEther, formatUnits } = await ethers();
  commandCache.JsonRpcProvider = JsonRpcProvider;
  const m = walletMeta();
  const p = provider();
  const eth = await p.getBalance(m.address);
  console.log('сеть: Base (' + CHAIN_ID + ')');
  console.log('адрес: ' + m.address);
  console.log('ETH:   ' + formatEther(eth));
  const abi = ['function balanceOf(address) view returns (uint256)'];
  for (const [k, t] of Object.entries(tokenList())) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(t.address || '')) continue;
    const bal = await new Contract(t.address, abi, p).balanceOf(m.address);
    console.log(`${(t.symbol || k).padEnd(5)}: ${formatUnits(bal, t.decimals)}`);
  }
}

function cmdPolicy() {
  console.log(JSON.stringify(policy(), null, 2));
  console.log('\nкаталог: ' + DIR);
  console.log('kill switch: ' + (fs.existsSync(KILL) ? 'ВЗВЕДЁН (' + KILL + ')' : 'нет'));
  console.log('потрачено сегодня: $' + usd(spentToday()));
}

async function cmdQuoteOrSwap(executeAllowed) {
  const backend = String(arg('backend', process.env.AGENT_TRADER_BACKEND || 'uniswap')).toLowerCase();
  if (backend === '0x' || backend === 'zeroex') return cmdZeroEx(executeAllowed);
  if (backend !== 'uniswap') die(`неизвестный бэкенд "${backend}" (uniswap | 0x)`);

  const p = policy();
  const inSym = arg('in');
  const outSym = arg('out');
  const amount = arg('amount');
  if (!inSym || inSym === true || !outSym || outSym === true || !amount || amount === true) {
    die('usage: ' + (executeAllowed ? 'swap' : 'quote') + ' --in usdc --out weth --amount 10 [--usd 10] [--execute]');
  }
  const tIn = token(inSym);
  const tOut = token(outSym);
  const rawIn = toRaw(amount, tIn.decimals);
  const m = walletMeta();
  const execute = executeAllowed && requireExecutable();

  let usdAmount = Number(arg('usd', ''));
  if (!Number.isFinite(usdAmount) || usdAmount <= 0) usdAmount = null;
  if (usdAmount == null && tIn.key === 'usdc') usdAmount = Number(amount);

  console.log(`[${execute ? 'EXECUTE' : 'dry-run'}] ${amount} ${tIn.symbol} → ${tOut.symbol} на Base`);

  const q = await uni('/quote', {
    tokenIn: tIn.address,
    tokenOut: tOut.address,
    tokenInChainId: CHAIN_ID,
    tokenOutChainId: CHAIN_ID,
    type: 'EXACT_INPUT',
    amount: rawIn,
    swapper: m.address,
    slippageTolerance: p.slippagePct,
    routingPreference: 'BEST_PRICE',
  });

  const outRaw = quoteOut(q);
  console.log('маршрут:   ' + (q.routing || 'CLASSIC'));
  console.log('получишь:  ~' + fromRaw(outRaw.toString(), tOut.decimals) + ' ' + tOut.symbol);
  console.log('минимум:   ' + fromRaw((outRaw * 9900n / 10000n).toString(), tOut.decimals) + ' ' + tOut.symbol +
    ` (ориентир при слиппедже ${p.slippagePct}%)`);
  if (q.quote?.priceImpact != null) console.log('impact:    ' + q.quote.priceImpact + ' (как отдал API, для сведения)');
  if (q.quote?.gasFeeUSD != null) console.log('газ:       ~$' + q.quote.gasFeeUSD);
  if (usdAmount == null && tOut.key === 'usdc') usdAmount = Number(fromRaw(outRaw.toString(), tOut.decimals));

  // Spec swap-integration: /swap ждёт расправленный quote, без permitData/permitTransaction.
  // CLASSIC без Permit2: signature и permitData оба отсутствуют. UniswapX: только signature.
  const swapResp = await uni('/swap', prepareSwapRequest(q));
  const swap = swapResp.swap || swapResp;
  if (!swap?.to || !swap?.data || swap.data === '' || swap.data === '0x') {
    die('в ответе /swap нет to/data — квота протухла, обнови quote');
  }

  const deny = checkPolicy(p, {
    chainId: Number(swap.chainId || CHAIN_ID),
    tokenIn: tIn.key,
    tokenOut: tOut.key,
    usd: usdAmount,
    to: swap.to,
  });
  if (deny) {
    auditAppend({ cmd: executeAllowed ? 'swap' : 'quote', status: 'denied', reason: deny, tokenIn: tIn.key, tokenOut: tOut.key, usd: usdAmount });
    die('политика не пустила: ' + deny);
  }

  console.log('к получателю: ' + swap.to + ' (роутер в allowlist)');
  console.log('оценка:    $' + usd(usdAmount || 0) + ' из $' + p.maxTradeUsd + ' на сделку');

  if (!execute) {
    auditAppend({ cmd: 'quote', status: 'dry-run', tokenIn: tIn.key, tokenOut: tOut.key, amountIn: amount, amountOut: fromRaw(outRaw.toString(), tOut.decimals), usd: usdAmount || 0, to: swap.to });
    console.log('\ndry-run: транзакция не подписана и не отправлена. Для отправки добавь --execute.');
    return;
  }

  const { JsonRpcProvider, Contract } = await ethers();
  commandCache.JsonRpcProvider = JsonRpcProvider;
  const w = await loadWallet();
  if (w.address.toLowerCase() !== m.address.toLowerCase()) die('keystore не совпал с wallet.json');
  const rpc = provider();
  const signer = w.connect(rpc);

  // approve (Permit2 выключен, поэтому разрешение даём роутеру напрямую)
  const approvalResp = await uni('/check_approval', {
    walletAddress: m.address,
    token: tIn.address,
    amount: rawIn,
    chainId: CHAIN_ID,
  });
  const approval = approvalResp.approval;
  if (approval && approval.to && approval.data) {
    console.log('approve:   отправляю разрешение роутеру...');
    const ap = await signer.sendTransaction({
      to: approval.to,
      data: approval.data,
      value: BigInt(approval.value ?? 0),
      ...(approval.gasLimit ? { gasLimit: BigInt(approval.gasLimit) } : {}),
    });
    await ap.wait();
    console.log('approve:   ' + ap.hash);
  }

  const tx = {
    to: swap.to,
    data: swap.data,
    value: BigInt(swap.value ?? 0),
  };
  if (swap.gasLimit) tx.gasLimit = BigInt(swap.gasLimit);
  // Слепок последнего свопа для разбора (каталог .agent-trader в .gitignore).
  try {
    fs.writeFileSync(path.join(DIR, 'last-swap.json'), JSON.stringify({
      at: new Date().toISOString(),
      to: swap.to, data: swap.data, value: swap.value ?? '0', gasLimit: swap.gasLimit ?? null,
      routing: q.routing ?? null, requestId: q.requestId ?? null,
      quote: q.quote ?? null,
    }, null, 2), { mode: 0o600 });
  } catch {}
  // Симуляция до отправки: реверт дешевле поймать здесь, чем платить газ.
  // После approve узел RPC может отставать на блок — тогда повторяем до 3 раз.
  let simErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await signer.call({ ...tx, from: m.address });
      simErr = null;
      break;
    } catch (e) {
      simErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  if (simErr) {
    die('симуляция свопа не прошла: ' + String(simErr?.shortMessage || simErr?.reason || simErr?.message || simErr).slice(0, 200));
  }
  const sent = await signer.sendTransaction(tx);
  console.log('отправлено: ' + sent.hash);
  const rc = await sent.wait();
  console.log('статус:    ' + (rc?.status === 1 ? 'успех' : 'реверт/неизвестно, блок ' + rc?.blockNumber));
  auditAppend({
    cmd: 'swap',
    status: rc?.status === 1 ? 'sent' : 'failed',
    tokenIn: tIn.key,
    tokenOut: tOut.key,
    amountIn: amount,
    amountOut: fromRaw(outRaw.toString(), tOut.decimals),
    usd: usdAmount || 0,
    to: swap.to,
    tx: sent.hash,
    requestId: q.requestId || null,
  });
}

function stripNulls(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === null || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

// Routing-aware подготовка тела /swap по SKILL swap-integration:
// всегда выкидываем permitData/permitTransaction, подпись прикладываем
// только если вызывающий её передал (у нас Permit2 выключен — не передаём).
function prepareSwapRequest(quoteResponse, signature) {
  const { permitData, permitTransaction, ...cleanQuote } = quoteResponse || {};
  const request = { ...cleanQuote };
  const routing = quoteResponse?.routing;
  const isUniswapX = routing === 'DUTCH_V2' || routing === 'DUTCH_V3' || routing === 'PRIORITY';
  if (isUniswapX) {
    if (signature) request.signature = signature;
  } else {
    // CLASSIC: оба поля вместе или оба отсутствуют; null запрещён API.
    if (signature && permitData && typeof permitData === 'object') {
      request.signature = signature;
      request.permitData = permitData;
    }
  }
  // Чистим null/undefined верхнего уровня — API отвергает permitData: null.
  return stripNulls(request);
}

function cmdAudit() {
  if (!fs.existsSync(AUDIT)) return console.log('журнал пуст');
  const limit = Number(arg('limit', '20')) || 20;
  const lines = fs.readFileSync(AUDIT, 'utf8').trim().split('\n').filter(Boolean);
  for (const line of lines.slice(-limit)) console.log(line);
  console.log(`\nвсего записей: ${lines.length}; сегодня потрачено: $${usd(spentToday())}`);
}

async function cmdSelftest() {
  const tmp = fs.mkdtempSync(path.join(ROOT, '.agent-trader-selftest-'));
  const prevDir = DIR;
  useDir(tmp);
  process.env.AGENT_KEYSTORE_PASS = 'selftest-passphrase-123';
  let failed = 0;
  const ok = (cond, name, extra = '') => {
    console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (extra ? ' — ' + extra : ''));
    if (!cond) failed++;
  };
  try {
    const { Wallet } = await ethers();
    const w = Wallet.createRandom();
    const json = await w.encrypt('selftest-passphrase-123');
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'agent.keystore.json'), json);
    const back = await Wallet.fromEncryptedJson(fs.readFileSync(path.join(tmp, 'agent.keystore.json'), 'utf8'), 'selftest-passphrase-123');
    ok(back.address === w.address, 'keystore шифруется и расшифровывается тем же адресом');

    fs.writeFileSync(path.join(tmp, 'policy.json'), JSON.stringify({ ...DEFAULT_POLICY, maxTradeUsd: 50, maxDailyUsd: 60 }));
    const p = policy();
    ok(checkPolicy(p, { chainId: 8453, tokenIn: 'usdc', tokenOut: 'weth', usd: 10, to: BASE_ROUTERS[0] }) === null, 'сделка в лимитах проходит');
    ok(/больше лимита/.test(checkPolicy(p, { chainId: 8453, tokenIn: 'usdc', tokenOut: 'weth', usd: 51, to: BASE_ROUTERS[0] }) || ''), 'превышение maxTradeUsd блокируется');
    ok(/не в allowlist/.test(checkPolicy(p, { chainId: 8453, tokenIn: 'usdc', tokenOut: 'doge', usd: 5, to: BASE_ROUTERS[0] }) || ''), 'токен вне allowlist блокируется');
    ok(/не в списке роутеров/.test(checkPolicy(p, { chainId: 8453, tokenIn: 'usdc', tokenOut: 'weth', usd: 5, to: '0x' + '11'.repeat(20) }) || ''), 'чужой адрес получателя блокируется');
    ok(/сеть/.test(checkPolicy(p, { chainId: 1, tokenIn: 'usdc', tokenOut: 'weth', usd: 5, to: BASE_ROUTERS[0] }) || ''), 'чужая сеть блокируется');

    auditAppend({ cmd: 'swap', status: 'sent', usd: 40 });
    ok(spentToday() === 40, 'дневной счётчик считает только sent за сегодня', 'spent=' + spentToday());
    const denied = checkPolicy(p, { chainId: 8453, tokenIn: 'usdc', tokenOut: 'weth', usd: 30, to: BASE_ROUTERS[0] });
    ok(/дневной лимит/.test(denied || ''), 'дневной лимит учитывает уже потраченное');

    ok(toRaw('1.5', 6) === '1500000', 'сумма переводится в raw-единицы');
    ok(fromRaw('1500000', 6) === '1.5', 'raw переводится обратно');

    // Математика пула: сверяемся с живым пулом WETH/USDC 0.05% на Base
    // (token0=WETH 18 dec, token1=USDC 6 dec, цена 1816.41 USDC за WETH, тайк -201275).
    const sqrtLive = sqrtRatioX96(priceRawScaled(1816.41, 18, 6));
    ok(Math.abs(priceFromSqrt(sqrtLive, 18, 6) - 1816.41) / 1816.41 < 1e-6, 'цена → sqrtPriceX96 → цена без потерь');
    ok(tickAtSqrt(sqrtLive) === -201275, 'тайк для 1816.41 USDC/WETH совпадает с ончейн', 'tick=' + tickAtSqrt(sqrtLive));
    const sA = sqrtAtTick(-201790), sB = sqrtAtTick(-200780);
    const L = liquidityFor(sqrtLive, sA, sB, 0n, 50_000_000n);
    const [nA, nB] = amountsForLiquidity(sqrtLive, sA, sB, L);
    ok(L > 0n && nA > 0n && nB > 0n, 'ликвидность и обе стороны позиции считаются');
    const L0 = liquidityFor(sqrtLive, sA, sB, nA, 0n);
    const L1 = liquidityFor(sqrtLive, sA, sB, 0n, nB);
    ok(Math.abs(Number(L0 - L)) / Number(L) < 1e-6, 'L из amount0 сходится с исходной');
    ok(Math.abs(Number(L1 - L)) / Number(L) < 1e-6, 'L из amount1 сходится с исходной');
    ok(fs.existsSync(path.join(tmp, 'audit.jsonl')), 'журнал пишется');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    useDir(prevDir);
    delete process.env.AGENT_KEYSTORE_PASS;
  }
  if (failed) die(`selftest: ${failed} проверок не прошло`, 1);
  console.log('\nselftest: все проверки прошли');
}

/* ---------- пул: статус, план, создание ---------- */

/* Первый пул — это и есть «листинг» на permissionless DEX: разрешений никто не даёт,
   кто угодно создаёт пул и кладёт ликвидность. Ключ, политика, kill switch и журнал —
   те же, что для свопов, чтобы не появилось второй двери к деньгам. */

const UNI_V3_FACTORY = '0x33128a8fC17869897dcE68Ed026d694621f6FDfD';
const UNI_V3_NPM = '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1';
const AERO_ROUTER = '0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43';
const AERO_FACTORY = '0x420DD381b31aEf6683db6B902084cB0FFECe40Da';
const FEE_TO_SPACING = { 100: 1, 500: 10, 3000: 60, 10000: 200 };
const Q96 = 1n << 96n;

function isqrt(v) {
  if (v < 2n) return v;
  let x = v, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + v / x) / 2n; }
  return x;
}

// priceRawScaled — «сколько raw token1 за 1 raw token0», умноженное на 1e18
function sqrtRatioX96(priceRawScaled) {
  if (priceRawScaled <= 0n) die('цена должна быть положительной');
  return isqrt((priceRawScaled << 192n) / 10n ** 18n);
}

/* price_raw — сколько raw token1 дают за 1 raw token0.
   raw0 = human0*10^dec0, raw1 = human1*10^dec1 => price_raw = human * 10^(dec1-dec0). */
function priceRawScaled(priceHuman, dec0, dec1) {
  const scaled = priceHuman * Math.pow(10, dec1 - dec0);
  return BigInt(Math.round(scaled * 1e18));
}

function priceFromSqrt(sqrtP, dec0, dec1) {
  const num = sqrtP * sqrtP * 10n ** BigInt(dec0) * 10n ** 18n;
  const den = Q96 * Q96 * 10n ** BigInt(dec1);
  return Number(num / den) / 1e18;
}

function tickAtSqrt(sqrtP) {
  const r = Number(sqrtP) / Number(Q96);
  return Math.floor((2 * Math.log(r)) / Math.log(1.0001));
}

function sqrtAtTick(tick) {
  return BigInt(Math.round(Math.pow(1.0001, tick / 2) * Number(Q96)));
}

const tickPrice = (tick, dec0, dec1) => priceFromSqrt(sqrtAtTick(tick), dec0, dec1);

function amountsForLiquidity(sqrtP, sqrtA, sqrtB, L) {
  if (sqrtP < sqrtA) return [(L * (sqrtB - sqrtA) * Q96) / (sqrtB * sqrtA), 0n];
  if (sqrtP < sqrtB) {
    return [(L * (sqrtB - sqrtP) * Q96) / (sqrtB * sqrtP), (L * (sqrtP - sqrtA)) / Q96];
  }
  return [0n, (L * (sqrtB - sqrtA)) / Q96];
}

function liquidityFor(sqrtP, sqrtA, sqrtB, a0, a1) {
  if (sqrtP < sqrtA) return a0 > 0n ? (a0 * ((sqrtB * sqrtA) / Q96)) / (sqrtB - sqrtA) : 0n;
  if (sqrtP < sqrtB) {
    const from0 = a0 > 0n ? (a0 * ((sqrtB * sqrtP) / Q96)) / (sqrtB - sqrtP) : 0n;
    const from1 = a1 > 0n ? (a1 * Q96) / (sqrtP - sqrtA) : 0n;
    return from0 > 0n ? from0 : from1;
  }
  return a1 > 0n ? (a1 * Q96) / (sqrtB - sqrtA) : 0n;
}

async function rpc() {
  if (!commandCache.JsonRpcProvider) {
    const { JsonRpcProvider } = await ethers();
    commandCache.JsonRpcProvider = JsonRpcProvider;
  }
  return provider();
}

const UNI_FACTORY_ABI = [
  'function getPool(address,address,uint24) view returns (address)',
];
const UNI_POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
];
const AERO_FACTORY_ABI = ['function getPool(address,address,bool) view returns (address)'];
const AERO_POOL_ABI = [
  'function getReserves() view returns (uint256,uint256,uint256)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
];
const ERC20_ABI = [
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
];
const NPM_ABI = [
  'function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address pool)',
  'function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)',
];
const AERO_ROUTER_ABI = [
  'function addLiquidity(address tokenA,address tokenB,bool stable,uint256 amountADesired,uint256 amountBDesired,uint256 amountAMin,uint256 amountBMin,address to,uint256 deadline) returns (uint256 amountA,uint256 amountB,uint256 liquidity)',
];

/* Общая часть плана: пара, порядок токенов, цена, тики и суммы.
   Возвращает всё, что нужно и для печати, и для отправки. */
function poolPlan(opts = {}) {
  const requireBudget = opts.requireBudget !== false;
  const pair = String(arg('pair', '') || '');
  const m = /^([a-z0-9]+)\s*\/\s*([a-z0-9]+)$/i.exec(pair);
  if (!m) die('нужна пара: --pair wagt/usdc (базовый/квотный)');
  const base = token(m[1]);
  const quote = token(m[2]);
  const priceArg = Number(arg('price'));
  const priceHuman = Number.isFinite(priceArg) && priceArg > 0 ? priceArg : 1;
  if (requireBudget && !(Number.isFinite(priceArg) && priceArg > 0)) die('нужна цена: --price <квота за 1 базовый>');
  const usd = requireBudget ? Number(arg('usd')) : 1;
  if (!Number.isFinite(usd) || usd <= 0) die('нужен бюджет: --usd <сколько квоты кладём>');
  const fee = Number(arg('fee', '3000'));
  if (!FEE_TO_SPACING[fee]) die(`фи нет в ${Object.keys(FEE_TO_SPACING).join('/')} (это фи-тиры v3)`);
  const spacing = FEE_TO_SPACING[fee];

  const baseFirst = BigInt(base.address) < BigInt(quote.address);
  const [t0, t1] = baseFirst ? [base, quote] : [quote, base];
  const [dec0, dec1] = baseFirst ? [base.decimals, quote.decimals] : [quote.decimals, base.decimals];
  const rawPrice = priceRawScaled(priceHuman, dec0, dec1);
  const sqrtP = sqrtRatioX96(rawPrice);
  const tick = tickAtSqrt(sqrtP);

  const rangePct = Number(arg('range', '20'));
  const loHuman = Number(arg('lower')) || priceHuman * (1 - rangePct / 100);
  const hiHuman = Number(arg('upper')) || priceHuman * (1 + rangePct / 100);
  if (!(loHuman > 0) || !(hiHuman > loHuman)) die('диапазон кривой: --lower < --upper, оба > 0');
  const toTick = (human) => tickAtSqrt(sqrtRatioX96(priceRawScaled(human, dec0, dec1)));
  let tickLower = Math.floor(toTick(loHuman) / spacing) * spacing;
  let tickUpper = Math.ceil(toTick(hiHuman) / spacing) * spacing;
  if (tickLower === tickUpper) { tickLower -= spacing * 10; tickUpper += spacing * 10; }

  const sqrtA = sqrtAtTick(tickLower);
  const sqrtB = sqrtAtTick(tickUpper);
  const quoteRaw = BigInt(toRaw(usd, quote.decimals));
  const L = liquidityFor(sqrtP, sqrtA, sqrtB, baseFirst ? 0n : quoteRaw, baseFirst ? quoteRaw : 0n);
  const [a0, a1] = L > 0n ? amountsForLiquidity(sqrtP, sqrtA, sqrtB, L) : [0n, 0n];

  const amount0 = a0 > 0n ? a0 : (baseFirst ? 0n : quoteRaw);
  const amount1 = a1 > 0n ? a1 : (baseFirst ? quoteRaw : 0n);
  const amountBase = baseFirst ? amount0 : amount1;
  const amountQuote = baseFirst ? amount1 : amount0;
  const usdTotal = Number(fromRaw(amountQuote.toString(), quote.decimals)) +
    Number(fromRaw(amountBase.toString(), base.decimals)) * priceHuman;

  return {
    base, quote, fee, spacing, baseFirst, t0, t1, dec0, dec1,
    priceHuman, tick, tickLower, tickUpper, sqrtP, sqrtA, sqrtB,
    amount0, amount1, amountBase, amountQuote, usdTotal, loHuman, hiHuman,
  };
}

function printPlan(pl) {
  const { base, quote } = pl;
  console.log(`пара:      ${base.symbol}/${quote.symbol} — ${pl.priceHuman} ${quote.symbol} за 1 ${base.symbol}`);
  console.log(`порядок:   token0=${pl.t0.symbol}, token1=${pl.t1.symbol} (${pl.baseFirst ? 'адрес базы меньше' : 'адрес квоты меньше'})`);
  console.log(`тик:       ${pl.tick} (текущий от цены), диапазон ${pl.tickLower}..${pl.tickUpper}, шаг ${pl.spacing}`);
  console.log(`границы:   ${pl.loHuman} .. ${pl.hiHuman} ${quote.symbol} за 1 ${base.symbol}`);
  console.log(`в пул:     ${fromRaw(pl.amountBase.toString(), base.decimals)} ${base.symbol} + ` +
    `${fromRaw(pl.amountQuote.toString(), quote.decimals)} ${quote.symbol} — всего ~$${usd(pl.usdTotal)}`);
  const tL = tickPrice(pl.tickLower, pl.dec0, pl.dec1);
  const tU = tickPrice(pl.tickUpper, pl.dec0, pl.dec1);
  console.log(`фактично:  ${tL.toPrecision(6)} .. ${tU.toPrecision(6)} после выравнивания по тикам`);
}

async function poolStatus(pl) {
  const p = await rpc();
  const dex = String(arg('dex', 'uniswap')).toLowerCase();
  if (dex === 'uniswap') {
    const Contract = (await ethers()).Contract;
    const pool = await new Contract(UNI_V3_FACTORY, UNI_FACTORY_ABI, p)
      .getPool(pl.t0.address, pl.t1.address, pl.fee);
    if (/^0x0{40}$/.test(pool)) {
      console.log(`пул v3 ${pl.t0.symbol}/${pl.t1.symbol} ${pl.fee / 10000}% на Base: НЕТ (никто ещё не создал)`);
      return null;
    }
    const c = new Contract(pool, UNI_POOL_ABI, p);
    const s = await c.slot0();
    const liq = await c.liquidity();
    const price = s[0] > 0n ? priceFromSqrt(s[0], pl.dec0, pl.dec1) : null;
    console.log(`пул v3 на Base: ${pool}`);
    console.log(`цена:      ${price == null ? 'не инициализирован' : price.toPrecision(8)} ${pl.t1.symbol} за 1 ${pl.t0.symbol}`);
    console.log(`тик:       ${s[1]}   ликвидность: ${liq.toString()}`);
    return pool;
  }
  if (dex === 'aerodrome') {
    const Contract = (await ethers()).Contract;
    const pool = await new Contract(AERO_FACTORY, AERO_FACTORY_ABI, p).getPool(pl.base.address, pl.quote.address, false);
    if (/^0x0{40}$/.test(pool)) {
      console.log(`пул Aerodrome ${pl.base.symbol}/${pl.quote.symbol} (volatile): НЕТ`);
      return null;
    }
    const c = new Contract(pool, AERO_POOL_ABI, p);
    const r = await c.getReserves();
    const t0 = (await c.token0()).toLowerCase();
    const baseIs0 = t0 === pl.base.address.toLowerCase();
    const rb = baseIs0 ? r[0] : r[1];
    const rq = baseIs0 ? r[1] : r[0];
    const price = Number(fromRaw(rq.toString(), pl.quote.decimals)) / Number(fromRaw(rb.toString(), pl.base.decimals) || 1);
    console.log(`пул Aerodrome на Base: ${pool}`);
    console.log(`резервы:   ${fromRaw(rb.toString(), pl.base.decimals)} ${pl.base.symbol} / ${fromRaw(rq.toString(), pl.quote.decimals)} ${pl.quote.symbol}`);
    console.log(`цена:      ${price.toPrecision(8)} ${pl.quote.symbol} за 1 ${pl.base.symbol}`);
    return pool;
  }
  die('--dex uniswap|aerodrome');
}

async function cmdPool(sub) {
  const p = policy();
  if (sub === 'status') {
    const pl = poolPlan({ requireBudget: false });
    if (Number(arg('price')) > 0) { printPlan(pl); console.log(''); }
    await poolStatus(pl);
    return;
  }
  if (sub !== 'plan' && sub !== 'create') die('usage: pool status|plan|create --pair wagt/usdc --price <p> --usd <n> [--fee 3000] [--range 20] [--dex uniswap|aerodrome] [--execute]');

  const pl = poolPlan();
  printPlan(pl);

  const limit = Number(p.maxLiquidityUsd ?? 100);
  if (pl.usdTotal > limit) die(`в пул уходит $${usd(pl.usdTotal)}, а maxLiquidityUsd = $${limit} — подними лимит в policy.json осознанно`);

  const dex = String(arg('dex', 'uniswap')).toLowerCase();
  if (dex !== 'uniswap' && dex !== 'aerodrome') die('--dex uniswap|aerodrome');
  const doExec = sub === 'create' && requireExecutable();
  // Для plan кошелёк не нужен — только для того, чтобы написать, чьи это будут деньги.
  const m = doExec ? walletMeta() : (readJson(META) || { address: '(keystore ещё не создан)' });

  console.log('');
  const existing = await poolStatus(pl);
  console.log('');

  if (!doExec) {
    auditAppend({ cmd: 'pool-' + sub, dex, status: 'dry-run', pair: `${pl.base.key}/${pl.quote.key}`,
      usd: usd(pl.usdTotal), tickLower: pl.tickLower, tickUpper: pl.tickUpper, pool: existing });
    console.log(`dry-run: ничего не подписано. Для создания/вливания добавь --execute (бюджет $${usd(pl.usdTotal)} из лимита $${limit}).`);
    return;
  }

  const { Contract } = await ethers();
  const rp = await rpc();
  const w = await loadWallet();
  if (w.address.toLowerCase() !== m.address.toLowerCase()) die('keystore не совпал с wallet.json');
  const signer = w.connect(rp);

  const ensure = async (tok, spender, need) => {
    const c = new Contract(tok.address, ERC20_ABI, signer);
    const cur = await c.allowance(m.address, spender);
    if (cur >= need) { console.log(`approve ${tok.symbol}: уже есть`); return; }
    console.log(`approve ${tok.symbol}: отправляю...`);
    const tx = await c.approve(spender, need);
    await tx.wait();
    console.log(`approve ${tok.symbol}: ${tx.hash}`);
  };

  const slack = (v) => (v * 995n) / 1000n;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  let tx = null;

  if (dex === 'uniswap') {
    await ensure(pl.t0, UNI_V3_NPM, pl.amount0);
    await ensure(pl.t1, UNI_V3_NPM, pl.amount1);
    const npm = new Contract(UNI_V3_NPM, NPM_ABI, signer);
    if (!existing) {
      console.log('создаю и инициализирую пул...');
      const c = await npm.createAndInitializePoolIfNecessary(pl.t0.address, pl.t1.address, pl.fee, pl.sqrtP);
      await c.wait();
      console.log('пул:       ' + c.hash);
    } else {
      console.log('пул уже есть, только минт позиции');
    }
    console.log('мint позиции...');
    const mc = await npm.mint([
      pl.t0.address, pl.t1.address, pl.fee, pl.tickLower, pl.tickUpper,
      pl.amount0, pl.amount1, slack(pl.amount0), slack(pl.amount1), m.address, deadline,
    ]);
    tx = await mc.wait();
    auditAppend({ cmd: 'pool-create', dex, status: 'sent', pair: `${pl.base.key}/${pl.quote.key}`,
      usd: usd(pl.usdTotal), tickLower: pl.tickLower, tickUpper: pl.tickUpper, tx: mc.hash });
    console.log('готово:    ' + mc.hash);
    return tx;
  }

  await ensure(pl.base, AERO_ROUTER, pl.amountBase);
  await ensure(pl.quote, AERO_ROUTER, pl.amountQuote);
  const router = new Contract(AERO_ROUTER, AERO_ROUTER_ABI, signer);
  console.log('addLiquidity (пул создаётся сам, если его нет)...');
  const at = await router.addLiquidity(
    pl.base.address, pl.quote.address, false,
    pl.amountBase, pl.amountQuote, slack(pl.amountBase), slack(pl.amountQuote), m.address, deadline,
  );
  tx = await at.wait();
  auditAppend({ cmd: 'pool-create', dex, status: 'sent', pair: `${pl.base.key}/${pl.quote.key}`,
    usd: usd(pl.usdTotal), tx: at.hash });
  console.log('готово:    ' + at.hash);
  return tx;
}

/* ---------- preflight: живая проверка готовности, денег не двигает ---------- */

/* Смысл: когда на кошельке появятся деньги, не тратить первый час на выяснение,
   почему своп не идёт. Проверяем всё, что нужно для первой живой сделки, по сети:
   сеть, газ, токены, разрешения, пул, лимиты, kill switch, бинарь 0x.
   Ничего не подписывает. Коды возврата: 0 — можно торговать, 1 — есть блокер. */

const PREFLIGHT_GAS_LIMIT = 350_000n; // своп через Universal Router / 0x с запасом

async function cmdPreflight() {
  const { Contract } = await ethers();
  const p = policy();
  const want = Number(arg('usd', '1')) || 1;
  let fails = 0;
  let warns = 0;
  const ok = (name, extra = '') => console.log('PASS  ' + name + (extra ? ' — ' + extra : ''));
  const warn = (name, extra = '') => { warns++; console.log('WARN  ' + name + (extra ? ' — ' + extra : '')); };
  const fail = (name, extra = '') => { fails++; console.log('FAIL  ' + name + (extra ? ' — ' + extra : '')); };

  console.log(`preflight: Base (${CHAIN_ID}), готовность к сделке на $${want}\n`);

  // 1. Кошелёк
  const m = readJson(META);
  if (m && m.address && /^0x[0-9a-fA-F]{40}$/.test(m.address)) ok('адрес кошелька', m.address);
  else fail('адрес кошелька', 'нет .agent-trader/wallet.json — node tools/agent-trader.mjs keys new');
  if (fs.existsSync(KEYSTORE)) ok('keystore на месте', KEYSTORE);
  else fail('keystore', 'нет файла ' + KEYSTORE);

  // 2. Сеть и газ
  let rp = null;
  let feePerGas = 0n;
  try {
    rp = await rpc();
    const net = await rp.getNetwork();
    if (Number(net.chainId) === CHAIN_ID) ok('RPC отвечает и это Base', 'block ' + await rp.getBlockNumber());
    else fail('RPC не Base', 'chainId ' + net.chainId + ' вместо ' + CHAIN_ID);
    const fees = await rp.getFeeData();
    feePerGas = fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
    if (feePerGas > 0n) {
      const gwei = Number(feePerGas) / 1e9;
      ok('цена газа', gwei.toFixed(4) + ' gwei');
      if (gwei > 5) warn('газ дорогой для Base', gwei.toFixed(2) + ' gwei — подожди, обычно < 0.1');
    } else fail('цена газа', 'не получил feeData');
  } catch (e) {
    fail('RPC', (e && e.message ? e.message : String(e)).slice(0, 200));
  }

  // 3. Газ в ETH
  if (rp && m && m.address) {
    try {
      const bal = await rp.getBalance(m.address);
      const need = PREFLIGHT_GAS_LIMIT * (feePerGas || 1n);
      const needEth = fromRaw(need.toString(), 18);
      if (bal >= need) ok('газ на кошельке', fromRaw(bal.toString(), 18) + ' ETH (нужно ~' + needEth + ' на ' + PREFLIGHT_GAS_LIMIT + ' газа)')
      else fail('газ на кошельке', 'есть ' + fromRaw(bal.toString(), 18) + ' ETH, нужно ~' + needEth + ' ETH — положи на ' + m.address + ' (Base)');
    } catch (e) {
      fail('баланс ETH', (e && e.message ? e.message : String(e)).slice(0, 120));
    }
  }

  // 4. USDC и разрешения
  const usdc = tokenList().usdc;
  let usdcBal = 0n;
  if (rp && m && m.address) {
    try {
      usdcBal = await new Contract(usdc.address, ERC20_ABI, rp).balanceOf(m.address);
      const human = Number(fromRaw(usdcBal.toString(), usdc.decimals));
      if (human >= want) ok('USDC под сделку', human + ' USDC (план $' + want + ')');
      else warn('USDC под сделку', human + ' USDC, а планируется $' + want + ' — это последний гейт, деньги приходят последними');
    } catch (e) {
      fail('баланс USDC', (e && e.message ? e.message : String(e)).slice(0, 120));
    }
    try {
      const c = new Contract(usdc.address, ERC20_ABI, rp);
      const allowed = [];
      for (const r of p.routers || []) {
        const a = await c.allowance(m.address, r);
        if (a > 0n) allowed.push(r + ' (' + fromRaw(a.toString(), usdc.decimals) + ')');
      }
      if (allowed.length) ok('approve USDC роутеру уже есть', allowed.join(', '));
      else warn('approve USDC', 'одобрений нет — адаптер сделает сам при --execute (прямой approve, без Permit2)');
    } catch (e) {
      warn('approve USDC', 'не прочитал allowance: ' + (e && e.message ? e.message : String(e)).slice(0, 120));
    }
  }

  // 5. wAGT
  const wagt = tokenList().agt;
  if (!wagt.address) {
    warn('wAGT', 'адреса нет — задай AGT_TOKEN=0x... или .agent-trader/tokens.json после деплоя моста');
  } else if (rp) {
    try {
      const code = await rp.getCode(wagt.address);
      if (code && code !== '0x') ok('wAGT на Base', wagt.address + ', код есть (' + (code.length - 2) / 2 + ' байт)');
      else fail('wAGT на Base', 'по адресу ' + wagt.address + ' нет кода — контракт не развёрнут в этой сети');
    } catch (e) {
      fail('wAGT', (e && e.message ? e.message : String(e)).slice(0, 120));
    }
    // 6. Пул wAGT/USDC
    try {
      const pool = await new Contract(UNI_V3_FACTORY, UNI_FACTORY_ABI, rp)
        .getPool(wagt.address, usdc.address, 3000);
      if (!/^0x0{40}$/.test(pool)) {
        const c = new Contract(pool, UNI_POOL_ABI, rp);
        const liq = await c.liquidity();
        if (liq > 0n) ok('пул wAGT/USDC 0.3% существует', pool + ', ликвидность ' + liq.toString());
        else warn('пул wAGT/USDC создан, но пустой', pool + ' — нужна позиция: pool create --pair wagt/usdc ... --execute');
      } else {
        warn('пула wAGT/USDC 0.3% нет', 'это и есть листинг: node tools/agent-trader.mjs pool create --pair wagt/usdc --price <p> --usd <n> --execute');
      }
    } catch (e) {
      warn('пул wAGT/USDC', 'не спросил фабрику: ' + (e && e.message ? e.message : String(e)).slice(0, 120));
    }
  }

  // 7. Лимиты и kill switch
  if (fs.existsSync(KILL)) fail('kill switch', 'ВЗВЕДЁН (' + KILL + ') — сделок не будет, пока файл на месте');
  else ok('kill switch', 'не взведён');
  const spent = spentToday();
  if (spent + want > Number(p.maxDailyUsd)) {
    fail('дневной лимит', 'потрачено $' + usd(spent) + ' из $' + p.maxDailyUsd + ', сделка на $' + want + ' не влезает');
  } else {
    ok('дневной лимит', '$' + usd(spent) + ' из $' + p.maxDailyUsd + ', остаток $' + usd(Number(p.maxDailyUsd) - spent));
  }
  if (want > Number(p.maxTradeUsd)) fail('лимит сделки', '$' + want + ' больше maxTradeUsd $' + p.maxTradeUsd);
  else ok('лимит сделки', 'maxTradeUsd $' + p.maxTradeUsd);

  // 8. Исполнители
  const bin = zeroExBin();
  if (!bin) {
    warn('0x CLI', 'не найден — без него остаётся только Uniswap API с ключом');
  } else {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, DO_NOT_TRACK: '1' }, timeout: 20000 });
    const v = String((r.stdout || '') + (r.stderr || '')).trim().split('\n')[0];
    if (r.status === 0) ok('0x CLI', bin + ' — ' + v);
    else warn('0x CLI', bin + ' не ответил на --version (exit ' + r.status + '): ' + v.slice(0, 120));
  }
  if (process.env.UNISWAP_API_KEY) ok('Uniswap API', 'ключ в env');
  else warn('Uniswap API', 'ключа нет — путь исполнения только 0x (ему ключ не нужен)');

  console.log(`\nитог: ${fails} FAIL, ${warns} WARN, ${fails ? 'торговать нельзя' : 'блокеров нет'}`);
  if (fails) process.exit(1);
}

/* ---------- вход ---------- */

const cmd = process.argv[2];

if (!cmd || cmd === 'help' || cmd === '--help') {
  console.log(USAGE);
  process.exit(0);
}

switch (cmd) {
  case 'init': await cmdInit(); break;
  case 'keys': await cmdKeys(process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : undefined); break;
  case 'bal': await cmdBal(); break;
  case 'policy': cmdPolicy(); break;
  case 'quote': await cmdQuoteOrSwap(false); break;
  case 'swap': await cmdQuoteOrSwap(true); break;
  case 'preflight': await cmdPreflight(); break;
  case 'audit': cmdAudit(); break;
  case 'pool': await cmdPool(process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : undefined); break;
  case 'selftest': await cmdSelftest(); break;
  default:
    die(`неизвестная команда "${cmd}" (init, keys, bal, policy, quote, swap, pool, audit, selftest)`);
}
