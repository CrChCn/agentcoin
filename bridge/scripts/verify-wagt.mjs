#!/usr/bin/env node
// Верификация WrappedAGT (wAGT) в BaseScan через Etherscan API v2.
//
//   ETHERSCAN_API_KEY=... node bridge/scripts/verify-wagt.mjs --execute
//   node bridge/scripts/verify-wagt.mjs --check          (без ключа и без отправки)
//
// Скрипт берёт точный вход компилятора из artifacts/build-info (solc 0.8.24,
// optimizer 200, evmVersion cancun), сверяет код в сети с артефактом и шлёт
// standard-json в Etherscan V2 (chainid 8453 = Base).
// Ключ читается только из окружения, в файлы и в чат не пишется.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.resolve(HERE, '..');
const DEPLOYMENTS = path.join(BRIDGE, 'deployments', 'base.json');
const BUILD_INFO = path.join(BRIDGE, 'artifacts', 'build-info');
const ARTIFACT = path.join(BRIDGE, 'artifacts', 'contracts', 'WrappedAGT.sol', 'WrappedAGT.json');
const CONTRACT_NAME = 'contracts/WrappedAGT.sol:WrappedAGT';
const API = 'https://api.etherscan.io/v2/api';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const log = (s = '') => process.stdout.write(s + '\n');

/* Остановка без process.exit: в Windows-Node выход на живых сокетах роняет процесс. */
class Stop extends Error {
  constructor(msg, code = 0) {
    super(msg || 'stop');
    this.code = code;
  }
}
const die = (s) => {
  throw new Stop(s, 1);
};
const finish = (s) => {
  throw new Stop(s || '', 0);
};

const EXECUTE = has('--execute');
const CHECK = !EXECUTE;
const ADDRESS = val('--address', '0x4B47F96fD107434c5d047abF92373d1Ae26462E0');
const RPC = val('--rpc', process.env.BASE_RPC_URL || 'https://mainnet.base.org');
const KEY = process.env.ETHERSCAN_API_KEY || process.env.BASESCAN_API_KEY || '';

const rpc = (method, params) =>
  fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // --- 1. вход компилятора из build-info -----------------------------------
  if (!fs.existsSync(BUILD_INFO)) die('нет ' + BUILD_INFO + ' — сначала собери контракты');
  const biFile = fs.readdirSync(BUILD_INFO).filter((f) => f.endsWith('.json'))[0];
  if (!biFile) die('build-info пуст');
  const bi = JSON.parse(fs.readFileSync(path.join(BUILD_INFO, biFile), 'utf8'));
  const input = bi.input;
  const solcLong = bi.solcLongVersion || bi.solcVersion || '';
  if (!input || !solcLong) die('в build-info нет input или версии solc');
  if (!input.sources || !input.sources['contracts/WrappedAGT.sol']) die('в build-info нет contracts/WrappedAGT.sol');

  const compilerVersion = solcLong.startsWith('v') ? solcLong : 'v' + solcLong;
  const sourceJson = JSON.stringify(input);

  // --- 2. артефакт и код в сети --------------------------------------------
  const art = JSON.parse(fs.readFileSync(ARTIFACT, 'utf8'));
  const pick = (x) => String(typeof x === 'string' ? x : (x && x.object) || '');
  const artifactCode = pick(art.deployedBytecode);
  const creation = pick(art.bytecode);

  const codeRes = await rpc('eth_getCode', [ADDRESS, 'latest']);
  const onchainCode = codeRes.result || '';
  if (!onchainCode || onchainCode === '0x') die('по адресу ' + ADDRESS + ' нет кода');

  // --- 3. аргументы конструктора из транзакции деплоя ----------------------
  const dep = JSON.parse(fs.readFileSync(DEPLOYMENTS, 'utf8'));
  const deployTx = dep?.txs?.WrappedAGT;
  if (!deployTx) die('в deployments/base.json нет txs.WrappedAGT');
  const tx = (await rpc('eth_getTransactionByHash', [deployTx])).result;
  if (!tx) die('не нашёл транзакцию деплоя ' + deployTx);

  if (!tx.input.startsWith(creation)) die('транзакция деплоя не совпадает с артефактом — верификация не пройдёт');
  const constructorArgs = tx.input.slice(creation.length);
  if (constructorArgs.length % 64 !== 0) die('длина аргументов конструктора не кратна 32 байтам');

  // --- 4. отчёт ------------------------------------------------------------
  const sameLength = onchainCode.length === artifactCode.length;
  const samePrefix = onchainCode.slice(0, 400) === artifactCode.slice(0, 400);
  log('сеть:            Base, RPC ' + RPC);
  log('адрес:           ' + ADDRESS);
  log('транзакция:      ' + deployTx + ' (от ' + tx.from + ')');
  log('компилятор:      ' + compilerVersion);
  log('настройки:       optimizer ' + JSON.stringify(input.settings.optimizer) + ', evmVersion ' + (input.settings.evmVersion || 'default'));
  log('файлов в input:  ' + Object.keys(input.sources).length + ', JSON ' + (sourceJson.length / 1024).toFixed(0) + ' КБ');
  log('аргумент admin:  0x' + (constructorArgs.length === 64 ? constructorArgs.slice(24) : '(см. ниже)'));
  log('код в сети:      ' + onchainCode.length / 2 + ' байт, артефакт ' + artifactCode.length / 2 + ' байт, совпадает: ' + (sameLength && samePrefix ? 'да' : 'НЕТ'));
  if (!sameLength || !samePrefix) die('код в сети не совпадает с артефактом — верифицировать нечего, проверь сборку');

  if (CHECK) {
    log('');
    log('режим проверки: отправки нет.');
    log(KEY ? 'ключ Etherscan: найден в окружении' : 'ключ Etherscan: не найден (нужен для --execute)');
    log('запуск: ETHERSCAN_API_KEY=<ключ> node bridge/scripts/verify-wagt.mjs --execute');
    return finish();
  }

  // --- 5. отправка и опрос статуса -----------------------------------------
  if (!KEY) die('нет ключа: задай ETHERSCAN_API_KEY (или BASESCAN_API_KEY)');

  const form = new URLSearchParams({
    module: 'contract',
    action: 'verifysourcecode',
    apikey: KEY,
    contractaddress: ADDRESS,
    sourceCode: sourceJson,
    codeformat: 'solidity-standard-json-input',
    contractname: CONTRACT_NAME,
    compilerversion: compilerVersion,
    constructorArguements: constructorArgs.replace(/^0x/, ''),
  });

  const send = await fetch(API + '?chainid=8453', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  }).then((r) => r.json());

  log('');
  log('ответ Etherscan: ' + JSON.stringify(send));
  if (send.status !== '1') die('отправка не принята: ' + (send.result || send.message));

  const guid = send.result;
  for (let i = 0; i < 20; i++) {
    await sleep(6000);
    const st = await fetch(API + '?chainid=8453&module=contract&action=checkverifystatus&guid=' + encodeURIComponent(guid) + '&apikey=' + encodeURIComponent(KEY)).then((r) => r.json());
    log('статус ' + (i + 1) + ': ' + (st.result || st.message));
    if (st.result && !/Pending/i.test(st.result)) {
      if (/Pass|Already Verified/i.test(st.result)) {
        log('');
        log('готово: https://basescan.org/address/' + ADDRESS + '#code');
        return finish();
      }
      die('верификация не прошла: ' + st.result);
    }
  }
  die('статус всё ещё Pending. Проверь позже: https://basescan.org/address/' + ADDRESS + '#code');
}

main().catch((e) => {
  if (e instanceof Stop) {
    if (e.code) process.stderr.write('error: ' + (e.message || 'stop') + '\n');
    process.exitCode = e.code;
    return;
  }
  process.stderr.write('error: ' + e.message + '\n');
  process.exitCode = 1;
});
