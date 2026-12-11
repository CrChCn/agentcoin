#!/usr/bin/env node
/* ============================================================
   pilot-bridge.mjs — приёмочный прогон моста v1 на уже развёрнутом стенде.

   Что делает по шагам (каждый шаг — проверка, а не «просто транзакция»):
     1) читает deployments/<network>.json и проверяет, что код лежит по адресам,
        шлюз смотрит на тот же wAGT, GATEWAY_ROLE выдан, dstChainId совпадает;
     2) собирает порог подписей федерации и выпускает wAGT через mintAttested
        (нативная нога «залока» помечена в отчёте как модельная: живой цепи Agentcoin
        в этом прогоне нет — проверяется EVM-сторона и её инварианты);
     3) доказывает, что защиты живые: повтор того же eventId → AlreadyExecuted,
        меньше порога → ThresholdNotMet, больше maxMintPerOp → OverPerOpLimit
        (всё через eth_call, без трат газа);
     4) жжёт часть wAGT с адресом получателя в цепи Agentcoin (BurnRegistered);
     5) оператор вносит сжигание в учёт шлюза (observeBurn), проверяется доступ роли;
     6) сверяет резервы (reconcile.computeReserves): locked − circulating − burned = 0;
     7) пишет evidence/bridge-pilot-<network>-<ts>.json со всеми хешами и проверками.

   Локальная сеть — стенд разворачивается сам, если в файле деплоя нет кода:
     cd bridge && node node_modules/hardhat/internal/cli/cli.js run scripts/pilot-bridge.mjs

   Внешняя сеть (Sepolia) — только осознанно, и нужны ключи подписантов в env:
     CONFIRM_PILOT=sepolia BRIDGE_SIGNER_KEYS=0x...,0x...,0x... \
       node node_modules/hardhat/internal/cli/cli.js run --network sepolia scripts/pilot-bridge.mjs

   Переменные:
     CONFIRM_PILOT        имя сети — подтверждение для внешней сети (обязательно)
     BRIDGE_SIGNER_KEYS   ключи подписантов федерации через запятую (для тестнета)
     PILOT_AMOUNT_AGT     сколько выпустить, в AGT (по умолчанию 0.01)
     PILOT_RECIPIENT      кому выпускать (по умолчанию — деплоер)
     PILOT_AGT_RECIPIENT  адрес получателя при выводе в цепь Agentcoin (строка в memo)
     BRIDGE_DEPLOYMENT    путь к файлу деплоя вместо deployments/<network>.json

   Ключи не печатаются и в отчёт не попадают: в evidence только адреса и хеши.
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import hardhat from 'hardhat';

const { ethers, network, artifacts } = hardhat;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.resolve(HERE, '..');
const ROOT = path.resolve(BRIDGE_DIR, '..');
const OUT_DIR = path.join(BRIDGE_DIR, 'deployments');
const EVIDENCE_DIR = path.join(ROOT, 'evidence');

const AGT = 10n ** 18n;

function die(msg) {
  console.error('error: ' + msg);
  process.exit(1);
}

function argOf(name, def = null) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

function networkKind() {
  return network.name === 'hardhat' || network.name === 'localhost' ? 'local' : 'remote';
}

async function codeAt(address) {
  const code = await ethers.provider.getCode(address);
  return code && code !== '0x' ? code : null;
}

/* Стенд на локальной сети живёт только внутри одного прогона hardhat:
   файл deployments/hardhat.json от прошлого раза указывает в пустоту.
   Поэтому для local при отсутствии кода разворачиваем одноразовый стенд. */
async function deployEphemeralStand(accounts) {
  const wagArt = await artifacts.readArtifact('WrappedAGT');
  const gwArt = await artifacts.readArtifact('BridgeGateway');
  const [deployer] = accounts;
  const signers = accounts.slice(0, 5).map((a) => a.address);
  const wag = await new ethers.ContractFactory(wagArt.abi, wagArt.bytecode, deployer).deploy(deployer.address);
  await wag.waitForDeployment();
  const gw = await new ethers.ContractFactory(gwArt.abi, gwArt.bytecode, deployer).deploy(
    deployer.address, deployer.address, await wag.getAddress(), 0n, signers, 3,
    1000n * AGT, 10000n * AGT, 100000n * AGT
  );
  await gw.waitForDeployment();
  const rt = await wag.grantRole(await wag.GATEWAY_ROLE(), await gw.getAddress());
  await rt.wait();
  return {
    stand: 'ephemeral',
    files: { WrappedAGT: await wag.getAddress(), BridgeGateway: await gw.getAddress() },
    signers,
    threshold: 3,
  };
}

async function loadStand(accounts) {
  const file = process.env.BRIDGE_DEPLOYMENT
    ? path.resolve(process.env.BRIDGE_DEPLOYMENT)
    : path.join(OUT_DIR, network.name + '.json');
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}

  if (rec && rec.contracts) {
    const [wagCode, gwCode] = await Promise.all([codeAt(rec.contracts.WrappedAGT), codeAt(rec.contracts.BridgeGateway)]);
    if (wagCode && gwCode) {
      return {
        stand: networkKind() === 'local' ? 'deployment-file' : 'deployed',
        file,
        files: rec.contracts,
        signers: rec.config.signers,
        threshold: rec.config.threshold,
        deployTx: rec.txs || null,
      };
    }
    if (networkKind() === 'remote') {
      die(`в ${network.name} по адресам из ${path.basename(file)} нет кода — сначала deploy-bridge.mjs`);
    }
    console.log(`[stand] ${path.basename(file)} есть, но кода в этой (эфемерной) сети нет — разворачиваю стенд заново`);
  } else if (networkKind() === 'remote') {
    die(`нет ${file}: сначала разверни стенд deploy-bridge.mjs`);
  }
  const eph = await deployEphemeralStand(accounts);
  return { ...eph, deployTx: null, file: null };
}

function collectSigners(accounts, stand) {
  const wanted = new Set((stand.signers || []).map((s) => s.toLowerCase()));
  const found = [];
  for (const a of accounts) {
    if (wanted.has(a.address.toLowerCase()) && !found.some((f) => f.address === a.address)) found.push(a);
  }
  const keys = (process.env.BRIDGE_SIGNER_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const k of keys) {
    const w = new ethers.Wallet(k, ethers.provider);
    if (!wanted.has(w.address.toLowerCase())) die(`ключ ${w.address} не входит в список подписантов стенда`);
    if (!found.some((f) => f.address.toLowerCase() === w.address.toLowerCase())) found.push(w);
  }
  if (found.length < Number(stand.threshold)) {
    die(`нужно ${stand.threshold} подписей, а ключей федерации у меня ${found.length}. ` +
      `Задай BRIDGE_SIGNER_KEYS=ключ1,ключ2,ключ3 (адреса должны быть в config.signers файла деплоя)`);
  }
  return found;
}

async function main() {
  const kind = networkKind();
  const confirm = process.env.CONFIRM_PILOT || '';
  if (kind === 'remote' && confirm !== network.name) {
    die(`сеть "${network.name}" внешняя. Подтверди осознанно: CONFIRM_PILOT=${network.name} ` +
      `(прогон отправит настоящие транзакции и потратит газ)`);
  }

  const accounts = await ethers.getSigners();
  if (!accounts.length) die('нет аккаунтов: для внешней сети нужен ключ деплоера в hardhat.config.js (SEPOLIA_DEPLOYER_KEY)');
  const operator = accounts[0];
  const net = await ethers.provider.getNetwork();

  const stand = await loadStand(accounts);
  const fed = collectSigners(accounts, stand);
  const wag = await ethers.getContractAt('WrappedAGT', stand.files.WrappedAGT, operator);
  const gw = await ethers.getContractAt('BridgeGateway', stand.files.BridgeGateway, operator);

  const amountAgt = String(argOf('amount', process.env.PILOT_AMOUNT_AGT || '0.01'));
  const proto = await import('../proto.mjs');
  const rec = await import('../reconcile.mjs');
  const amountMgnt = proto.agtToMagnets(amountAgt);
  const amountWei = proto.magnetsToWei(amountMgnt);
  if (amountWei === 0n) die('сумма пилота нулевая — мост работает только с кратными 1e9 wei (1 magnet)');

  const recipient = String(argOf('recipient', process.env.PILOT_RECIPIENT || operator.address));
  if (!ethers.isAddress(recipient)) die('PILOT_RECIPIENT не адрес: ' + recipient);
  const agtRecipient = String(argOf('agt', process.env.PILOT_AGT_RECIPIENT || 'pilot-agentcoin-address'));

  console.log(`pilot моста: ${network.name} (chainId ${net.chainId}), стенд ${stand.stand}`);
  console.log(`wAGT ${stand.files.WrappedAGT} · gateway ${stand.files.BridgeGateway}`);
  console.log(`выпуск ${amountAgt} AGT → ${recipient}, получатель вывода в AGT: ${agtRecipient}`);
  console.log(`подписантов у меня ${fed.length} из ${stand.threshold} нужных\n`);

  const checks = [];
  const txs = {};
  const t0 = Date.now();
  const check = (name, ok, extra = '') => {
    checks.push({ name, ok: !!ok, extra });
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra ? ' — ' + extra : ''));
    return ok;
  };

  /* --- 1. состояние стенда ------------------------------------------------- */
  console.log('[1/6] состояние стенда');
  const gatewayWag = await gw.wag();
  check('gateway.wag() == адрес wAGT', gatewayWag.toLowerCase() === stand.files.WrappedAGT.toLowerCase(), gatewayWag);
  const role = await wag.GATEWAY_ROLE();
  check('wAGT.hasRole(GATEWAY_ROLE, gateway)', await wag.hasRole(role, stand.files.BridgeGateway));
  check('gateway.dstChainId == chainId сети', (await gw.dstChainId()) === net.chainId,
    (await gw.dstChainId()).toString());
  const threshold = Number(await gw.threshold());
  check('порог совпадает с файлом деплоя', threshold === Number(stand.threshold), `${threshold}-of-${await gw.signerCount()}`);
  check('выпуск не на паузе', !(await gw.mintPaused()));

  const supplyStart = await wag.totalSupply();
  const balStart = await wag.balanceOf(recipient);
  const mintedStart = await gw.totalMinted();
  const burnedStart = await gw.totalBurnedObserved();

  /* --- 2. выпуск: реальные подписи федерации ------------------------------- */
  console.log('\n[2/6] mintAttested — реальные ECDSA-подписи федерации');
  const pilotId = `pilot-${network.name}-${Date.now()}`;
  const lockDescriptor = {
    srcChainId: 'AGENTCOIN',
    destChainId: String(net.chainId),
    txid: crypto.createHash('sha256').update(pilotId).digest('hex'),
    vault: operator.address,
    amountMgnt: amountMgnt.toString(),
    sender: operator.address,
    evmRecipient: recipient,
    nonce: pilotId,
  };
  const eventId = '0x' + proto.agentcoinLockEventId(lockDescriptor);
  const inner = await gw.attestationInner(eventId, recipient, amountWei);
  const sigs = [];
  for (const k of fed.slice(0, threshold)) sigs.push(await k.signMessage(ethers.getBytes(inner)));

  // Сначала — отказы, которые ничего не стоят (eth_call, не транзакции).
  const staticErr = async (fn, args) => {
    try { await fn.staticCall(...args); return null; } catch (e) {
      return (e && (e.shortMessage || e.message)) ? String(e.shortMessage || e.message) : String(e);
    }
  };
  const fewSigs = sigs.slice(0, Math.max(1, threshold - 1));
  const e1 = await staticErr(gw.mintAttested, [eventId, recipient, amountWei, fewSigs]);
  check(`меньше порога (${fewSigs.length} из ${threshold}) отклоняется`, !!e1 && /ThresholdNotMet|Threshold/.test(e1), e1 || 'принялось (!)');
  const nearLimit = (BigInt(await gw.maxMintPerOp())) + amountWei;
  const innerBig = await gw.attestationInner(eventId, recipient, nearLimit);
  const sigsBig = [];
  for (const k of fed.slice(0, threshold)) sigsBig.push(await k.signMessage(ethers.getBytes(innerBig)));
  const e2 = await staticErr(gw.mintAttested, [eventId, recipient, nearLimit, sigsBig]);
  check('выше maxMintPerOp отклоняется', !!e2 && /OverPerOpLimit|OverPerOp/.test(e2), e2 || 'принялось (!)');

  const mt = await gw.mintAttested(eventId, recipient, amountWei, sigs);
  const mtr = await mt.wait();
  txs.mintAttested = mt.hash;
  const mintEvent = mtr.logs.map((l) => { try { return gw.interface.parseLog(l); } catch { return null; } })
    .find((l) => l && l.name === 'MintAttested');
  check('событие MintAttested с тем же eventId', !!mintEvent && mintEvent.args.eventId === eventId, mt.hash);
  check('баланс получателя вырос ровно на сумму', (await wag.balanceOf(recipient)) - balStart === amountWei);
  check('totalSupply вырос ровно на сумму', (await wag.totalSupply()) - supplyStart === amountWei);
  check('totalMinted шлюза вырос ровно на сумму', (await gw.totalMinted()) - mintedStart === amountWei);
  check('eventId помечен исполненным', await gw.executed(eventId));

  const e3 = await staticErr(gw.mintAttested, [eventId, recipient, amountWei, sigs]);
  check('повтор того же eventId отклоняется (идемпотентность)', !!e3 && /AlreadyExecuted/.test(e3), e3 || 'принялось (!)');

  /* --- 3. сжигание -------------------------------------------------------- */
  console.log('\n[3/6] burnWithRecipient — вывод обратно в цепь Agentcoin');
  const burnWei = (amountWei / 2n / 1_000_000_000n) * 1_000_000_000n; // половина, кратно magnet
  const burner = accounts.find((a) => a.address.toLowerCase() === recipient.toLowerCase());
  if (!burner) die('для сжигания нужен ключ получателя: передай --recipient со своего аккаунта (на тестнете — необязательно)');
  const bt = await wag.connect(burner).burnWithRecipient(burnWei, agtRecipient);
  const btr = await bt.wait();
  txs.burn = bt.hash;
  let burnEvent = null;
  let burnLogIndex = -1;
  btr.logs.forEach((l, i) => {
    try {
      const parsed = wag.interface.parseLog(l);
      if (parsed && parsed.name === 'BurnRegistered') { burnEvent = parsed; burnLogIndex = i; }
    } catch {}
  });
  check('событие BurnRegistered', !!burnEvent && burnEvent.args.amount === burnWei, bt.hash);
  check('получатель в событии = адрес в цепи Agentcoin',
    !!burnEvent && burnEvent.args.agentcoinRecipient === agtRecipient, agtRecipient);
  check('баланс уменьшился ровно на сожжённое', balStart + amountWei - (await wag.balanceOf(recipient)) === burnWei);

  /* --- 4. учёт сжиганий у оператора -------------------------------------- */
  console.log('\n[4/6] observeBurn — учёт для потолка обращения');
  const burnRef = '0x' + proto.evmBurnEventId({
    srcChainId: String(net.chainId),
    destChainId: 'AGENTCOIN',
    txHash: bt.hash,
    logIndex: burnLogIndex < 0 ? 0 : burnLogIndex,
    token: stand.files.WrappedAGT,
    amountWei: burnWei.toString(),
    burner: burner.address,
    agentcoinRecipient: agtRecipient,
  });
  const outsider = accounts.find((a) => !fed.some((f) => f.address === a.address));
  if (outsider) {
    const e4 = await staticErr(gw.connect(outsider).observeBurn, [burnRef, burnWei]);
    check('observeBurn не для посторонних', !!e4 && /AccessControl|unauthorized|missing role/i.test(e4), e4 || 'принялось (!)');
  }
  const ot = await gw.observeBurn(burnRef, burnWei);
  await ot.wait();
  txs.observeBurn = ot.hash;
  check('totalBurnedObserved вырос на сожжённое', (await gw.totalBurnedObserved()) - burnedStart === burnWei);

  /* --- 5. сверка резервов ------------------------------------------------- */
  console.log('\n[5/6] сверка резервов (reconcile)');
  /* Стенд может быть не пустым (второй прогон на том же деплое) — и это нормально:
     нативная нога у нас только эта, поэтому сверяем ДЕЛЬТЫ этого прогона, а не абсолют. */
  const supplyNow = (await wag.totalSupply()) - supplyStart;
  const block = await ethers.provider.getBlock('latest');
  const reserves = rec.computeReserves({
    lockedMgnt: amountMgnt,
    wagtTotalSupplyWei: supplyNow,
    burnedNotReleasedWei: burnWei,
    feesMgnt: 0n,
    checkpoints: {
      agentcoin: { height: block.number, hash: String(lockDescriptor.txid).slice(0, 16), at: Date.now() },
      evm: { block: block.number, hash: block.hash, finalized: false, at: Date.now() },
    },
  });
  check('delta: locked − circulating − burned = 0', reserves.ok,
    `locked ${reserves.locked} / circulating ${reserves.circulating} / burned ${reserves.burnedNotReleased} / unexplained ${reserves.unexplained}`);
  check('обращение шлюза не выше потолка', (await gw.totalMinted()) - (await gw.totalBurnedObserved()) <= (await gw.netOutstandingCap()));

  /* --- 6. отчёт ----------------------------------------------------------- */
  console.log('\n[6/6] evidence');
  const failed = checks.filter((c) => !c.ok);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(EVIDENCE_DIR, `bridge-pilot-${network.name}-${ts}.json`);
  const evidence = {
    kind: 'bridge-pilot-v1',
    network: network.name,
    chainId: Number(net.chainId),
    startedAt: new Date(t0).toISOString(),
    finishedAt: new Date().toISOString(),
    stand: {
      source: stand.stand,
      deploymentFile: stand.file,
      contracts: stand.files,
      deployTxs: stand.deployTx,
      signers: stand.signers,
      threshold,
      signersUsedForThisRun: fed.slice(0, threshold).map((f) => f.address),
    },
    nativeLeg: {
      note: 'нативная нога модельная: живой цепи Agentcoin в этом прогоне нет, eventId собран по тем же правилам proto.mjs',
      lockDescriptor,
      eventId,
    },
    amounts: {
      mintedWei: amountWei.toString(),
      mintedAgt: amountAgt,
      burnedWei: burnWei.toString(),
      circulatingWei: supplyNow.toString(),
      circulatingNote: 'дельта этого прогона (стенд мог быть использован раньше)',
      agtRecipient,
      evmRecipient: recipient,
    },
    txs,
    checks,
    result: failed.length ? 'FAIL' : 'PASS',
    failed: failed.map((f) => f.name),
    operator: operator.address,
    node: process.version,
    hardhat: JSON.parse(fs.readFileSync(path.join(BRIDGE_DIR, 'node_modules', 'hardhat', 'package.json'), 'utf8')).version,
  };
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n');
  console.log('отчёт: ' + file);
  console.log(`\nитог: ${checks.length - failed.length}/${checks.length} проверок, ${failed.length ? 'ПИЛОТ НЕ ПРОЙДЕН' : 'ПИЛОТ ПРОЙДЕН'}`);
  if (failed.length) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
