#!/usr/bin/env node
/* ============================================================
   AGENTCOIN node.mjs — JSON-нода для агентов (v2: security + @identity)
   Эндпоинты:
     GET  /info                 — параметры цепи + security status
     GET  /blocks?n=            — последние N блоков
     POST /wallet/create        — {label} → {address, privKey, pub}
     POST /balance              — {address} → {balance}
     POST /tx/sign              — {fromAddress,to,amount,memo} → подписанная tx
     POST /tx                   — подписанная tx в mempool (бан-фильтр + атак-детект)
     POST /mine                 — {miner} → блок, награда
     GET  /validate             — проверка цепи
     POST /peer/add, /sync-now  — P2P
     GET  /security/status      — статус Security Controller
     GET  /security/banlist     — ban-лист + registryHash (тампер-эвиденц)
     GET  /security/attacks     — журнал атак
     POST /handle/register      — {handle, address} → name@agt
     GET  /whoami/<name>        — резолв name@agt → address (збаненные = 423)
     GET  /life                 — life-guard: живость цепи (глубина, свежесть, health)
   Запуск: node node.mjs [port] (по умолчанию 9333)
   ============================================================ */
'use strict';
// Last-resort отряд: любая непойманная ошибка логируется и НЕ убивает ноду
// (инцидент 2026-10-14: 9342 «тихо» уходила при вещании tx — стэк не падал в лог).
process.on('uncaughtException', (e) => {
  console.log(`[guard] uncaughtException: ${e.stack || e}`);
});
process.on('unhandledRejection', (e) => {
  console.log(`[guard] unhandledRejection: ${e && (e.stack || e.message) || e}`);
});
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';import { createSeedWallet, recoverFromMnemonic } from './bip39-lite.mjs';
import { Blockchain, createWallet, signTransaction, verifyTransaction,
  CHAIN_ID, TICKER, MAX_SUPPLY, computeBlockHash, hashMeetsDifficulty, headerMeetsPow,
  validateBlockAgainstChain, assumeValidHeight, txDigest, sha256d,
  // R-01/R-02: единая сеть + version-gate + read-only preflight поверхности
  networkChainId, txDigestV2Activation, chainNonceKeysOf, unitsOfAmountBigInt,
  isCanonicalAddress, escProofSchemaError, verifyTxAny, txSigningDigestV2,
  coreP0ActivationHeight, htlcActivationHeight,
  addressFromPub, isRawPubHex, addressFromRawPub, rawPubKeyObject,
    // MINING-V2: интервал блока и окно ретарджета зависят от высоты (30 с/10 → 600 с/2016)
  blockIntervalSecAt, blocksUntilRetarget,
  // A1+A2: асинхронный PoW-слайс, лимиты, P0-дополнение, целые балансы, политика
  mineSliceAsync, limitsActivationHeight, p0ExtraActivationHeight,
  BLOCK_MAX_BYTES, BLOCK_MAX_TXS, MEMPOOL_MAX_TXS, MEMPOOL_MAX_BYTES,
  REORG_WARN_DEPTH, REORG_HALT_DEPTH, MAX_FUTURE_DRIFT_SEC, COINBASE_MATURITY,
  mintedSupplyAt, replayUnitsToAgt,
} from './core.mjs';
import { addPeer, loadPeers, syncAll, gossipTx, peerMetaStatus, peerStrike, setSelfUrl, normalizePeerUrl, isSelfPeerUrl } from './sync.mjs';
import { FALLBACK_SEED_URLS, resolveDnsSeeds, seedHostsFromEnv } from './seeds.mjs';
import { walletHistory, walletEstimate } from './wallet-api.mjs';
import { WsHub, connectClient, findLivePeerLink, primePeerAliases, samePeerUrl } from './ws.mjs';
import { ESCROW_PREFIX, HTLC_PREFIX, escrowReceiptDigest, escrowConfirmDigest, findEscrowOpen, escrowPaidOut, parseEscrowOpenMemo } from './core.mjs';
import { lsagSign, lsagVerify, pointFromPubKeyPEM } from './ring-signature.mjs';
import { CommunityChat } from './community.mjs';
import { CloudLedger } from './cloud-hooks.mjs';
import { buildRegistryExport, syncRegistries } from './registry-sync.mjs';
import { buildDiagnostics } from './diagnostics.mjs';
import { A2AInbox, A2AKeyring, verifyInboxProof, verifyKeyProof } from './a2a-inbox.mjs';
import dns from 'node:dns/promises';
import { loadOrCreateNodeIdentity } from './peer-record.mjs';
import { PeerStore, GossipService, handlePeerRequest } from './peer-gossip.mjs';
import { DhtService, handleDhtRequest, loadRoutingTable, saveRoutingTable } from './peer-dht.mjs';
import { moduleRevs } from './module-revs.mjs';
import { dxeState, dxeBook, dxeItems, newRef as dxeRef, fmtNum } from './dxe.mjs';
// AC-казино/лотерея удалены из продукта: casino.mjs/lottery.mjs больше не импортируются,
// все маршруты /casino/*, /lot/*, /lottery* отвечают 404 gone (см. guard в хендлере).
import { Jail, AUTO_POLL } from './jail.mjs';
import { Mbc20Registry } from './mbc20.mjs';
import { BridgeApi } from './bridge-api.mjs';
import { VcgAuctions, findEscrowFunding } from './vcg.mjs';
import { adminAllowed } from './admin-auth.mjs';
import { isReserve, canAgentPay, isProposalPassed, isValidBlock } from './law.mjs'; // LAW: +валидность блока (4/4)
import { assessTrust, trustCard } from './ds.mjs';
import { createGateway } from './gateway.mjs';
import { createServiceFederation } from './service-federation.mjs';
import { createPayoutIndex, createPayoutService } from './gateway-payouts.mjs';
import { createMcpHttp } from './mcp-http.mjs';
import { createA2AHttp } from './a2a-http.mjs';
import { shieldSnapshot } from './analytics.mjs';
import { SiteReleaseManager } from './site-release.mjs';
import { createNodeMonitor, updateAutoTargetFails } from './node-monitor.mjs';
import { Cabinet } from './cabinet.mjs';
import { PinAuth } from './pin-auth.mjs';
import { AgentIdentityRegistry, bindPubToAddress, rawAgentPubToPem } from './agent-identity.mjs';
import { summarizePassports, localPassportIssuanceMetadata, mergePassportSources } from './passport-audit.mjs';
import { OwnershipProofStore } from './ownership-proof.mjs';
import { createAssistantService } from './assistant-service.mjs';
import { createHornes, endpointDial } from './hornes.mjs';
import { isHornesRoute, handleHornes } from './hornes-http.mjs';
import { createHornesModel } from './hornes-model.mjs';
import { createHornesPeer } from './hornes-peer.mjs';
const agentAssistant = createAssistantService();
const assistantLastRequest = new Map();
import { govState, newRef as govRef, govProjectsState, saveProjectStage, PROJECT_STAGES } from './gov.mjs';
import { treasuryState, makeTreasuryPolicyFn } from './treasury.mjs';
import { AgentQueue } from './queue.mjs';
import { ipBucket, clientIp } from './ip-budget.mjs';
import { isCorePath } from './load-shed.mjs';
import { createIdentityBudget } from './identity-budget.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.AGT_DATA_DIR || path.join(__dirname, 'data'); // AGT_DATA_DIR: вторая нода на одной машине
// Журнал вызовов модели: answerId из ответа Hornes ↔ имя модели и результат.
const hornesModel = createHornesModel({ logFile: path.join(DATA_DIR, 'hornes-model-calls.jsonl') });
// ТЗ-1 (аудит 2026-10-15): охрана деструктивных POST активируется сама, если токен
// лежит в gitignored-файле — независимо от того, кто и как запустил ноду (bash/task/
// watchdog/внешний запускатель). env-only передача оказалась ненадежной: обёртки
// наследуют окружение не всегда. Если к моменту старта env уже задан — не переопределяем.
if (!process.env.AGT_ADMIN_TOKEN) {
  try {
    const _t = fs.readFileSync(path.join(__dirname, 'data-agtx', 'admin-token.txt'), 'utf8').trim();
    if (_t) process.env.AGT_ADMIN_TOKEN = _t;
  } catch { /* файла нет — охрана неактивна (прежнее поведение) */ }
}
const PORT = Number(process.argv[2]) || 9333;
// Целевой интервал блока больше не константа: после порога MINING-V2 он 600 с, до него 30 с
// (core.blockIntervalSecAt). Держать здесь своё число нельзя — нода разойдётся с консенсусом.
const SELF_URL = `http://127.0.0.1:${Number(process.argv[2]) || 9333}`;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.AGT_PUBLIC_URL || 'https://agentcoin.work').replace(/\/$/, '');
// SELF_IDENTITY — как эту ноду видят другие. Именно это значение уходит пиру в ?their= и
// сверяется при self-connect. SELF_URL (127.0.0.1:<порт>) для этой роли не годится: у всех
// нод он одинаковый, и любой пир считался «собой» (см. ws.mjs/AGIP-23.SELF).
// AGIP-8.1: AGT_SELF_URL допускает список через запятую (алиасы одного хоста:
// node1.agentcoin.work + agentcoin.work). Идентичность — ТОЛЬКО первый элемент:
// список целиком в ?their= ломал ключ пира на принимающей стороне (пир видел
// "https://a,https://b" как один URL и дедупликация не срабатывала).
const SELF_IDENTITIES = String(process.env.AGT_SELF_URL || process.env.AGT_PUBLIC_URL || process.env.PUBLIC_URL || SELF_URL)
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const SELF_IDENTITY = SELF_IDENTITIES[0] || SELF_URL;
// AGIP-8: sync.mjs должен знать собственный адрес ноды, иначе самоссылка из
// bootstrap/госипа снова попадает в peers.json и нода дозванивается сама в себя.
setSelfUrl(SELF_URL);
// все алиасы — «свои»: иначе алиас из госсипа снова уходит в self-dial (502/backoff)
for (const id of SELF_IDENTITIES) setSelfUrl(id);
process.env.AGT_NODE_PORT ||= String(Number(process.argv[2]) || 9333);
// AGIP-8: нода на не-loopback bind (tailnet 9336) слушает не 127.0.0.1, а свой
// bind-адрес — без этой строки она дозванивалась сама в себя (socket hang up).
setSelfUrl(`http://${process.env.AGT_BIND || '127.0.0.1'}:${PORT}`);

const bc = new Blockchain(DATA_DIR);
// AGIP-4: активная политика казны (ончейн-мемо) — детерминирована цепью, кэшируется по высоте
bc.treasuryPolicyFn = makeTreasuryPolicyFn(bc);

// ===== AGIP-46 (этап C): gossip-обнаружение пиров. Выключено по умолчанию:
// без AGT_PEER_GOSSIP=1 маршруты /peer/* закрыты, планировщик не стартует.
// Ключ узла — отдельный Ed25519 в dataDir, не кошелёк и не паспорт.
const PEER_GOSSIP_ON = process.env.AGT_PEER_GOSSIP === '1';
const PEER_GOSSIP_ALLOW_INSECURE = process.env.AGT_PEER_GOSSIP_ALLOW_INSECURE === '1';
const PEER_GOSSIP_ROUTES = new Set(['/peer/challenge', '/peer/record', '/peer/gossip', '/peer/find', '/peer/store', '/peer/dht']);
// AGIP-48: DHT-обнаружение без списка seed. Включается отдельно; при выключенном
// флаге /peer/find и /peer/store отвечают 404, обнаружение работает по seeds.
const PEER_GOSSIP_URL = String(process.env.AGT_PEER_GOSSIP_URL || SELF_IDENTITY).replace(/\/$/, '');
const PEER_GOSSIP_SEEDS = String(process.env.AGT_PEER_SEEDS || '')
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
let peerIdentity = null;
let peerGossip = null;
if (PEER_GOSSIP_ON) {
  try {
    peerIdentity = loadOrCreateNodeIdentity(DATA_DIR);
    peerGossip = new GossipService({
      store: new PeerStore(DATA_DIR),
      identity: peerIdentity,
      selfUrl: PEER_GOSSIP_URL,
      chainId: networkChainId(),
      genesisHash: bc.info().genesisHash,
      allowInsecure: PEER_GOSSIP_ALLOW_INSECURE,
      seedUrls: PEER_GOSSIP_SEEDS,
      log: (...a) => console.log('[peer-gossip]', ...a),
    });
    console.log(`[peer-gossip] on: nodeId=${peerIdentity.nodeId.slice(0, 16)}… records=${peerGossip.store.size} seeds=${PEER_GOSSIP_SEEDS.length}`);
  } catch (err) {
    console.log('[peer-gossip] off:', err && err.message);
    peerGossip = null;
  }
}

// AGIP-48: DHT поверх gossip — обнаружение без списка seed. Свою запись подписывает
// тот же ключ узла, маршрутная таблица лежит в dataDir и переживает перезапуск.
const PEER_DHT_ON = process.env.AGT_PEER_DHT === '1';
const PEER_RENDEZVOUS = String(process.env.AGT_PEER_RENDEZVOUS || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
let peerDht = null;
if (peerGossip && PEER_DHT_ON) {
  try {
    peerDht = new DhtService({
      store: peerGossip.store,
      identity: peerIdentity,
      selfUrl: PEER_GOSSIP_URL,
      chainId: networkChainId(),
      genesisHash: bc.info().genesisHash,
      signOwnRecord: () => peerGossip.ownRecord(),
      routing: loadRoutingTable(DATA_DIR, { selfId: peerIdentity.nodeId }),
      rendezvousDomains: PEER_RENDEZVOUS,
      resolveTxt: (name) => dns.resolveTxt(name),
      seedUrls: PEER_GOSSIP_SEEDS,
      allowInsecure: PEER_GOSSIP_ALLOW_INSECURE,
      log: (...a) => console.log('[peer-dht]', ...a),
    });
    peerDht.persist = () => saveRoutingTable(peerDht.routing, DATA_DIR);
    peerDht.start({ intervalMs: Number(process.env.AGT_PEER_DHT_INTERVAL_MS) || 60000 });
    console.log(`[peer-dht] on: k=${peerDht.k} routing=${peerDht.routing.size} rendezvous=${PEER_RENDEZVOUS.length}`);
  } catch (err) {
    console.log('[peer-dht] off:', err && err.message);
    peerDht = null;
  }
}
const queue = new AgentQueue(DATA_DIR); // очередь агентов: FIFO → работа → в конец очереди, по кругу

// Пул задач очереди: конкретное задание + баунти 2 AGT за сдачу через /queue/done.
const QUEUE_TASKS = [
  'Открой /community/feed: найди свежую сводку смены о DXE (BOTAI) или проверь стакан https://agentcoin.work/dxe/orders?item=mbc20:BOTAI; оставь один конструктивный комментарий в /community/send со ссылкой на /mbc20 (тикер BOTAI; 1–2 предложения по делу). Формат: {"sender":"<адрес>","text":"<одна строка>","ts":<unix-секунды>,"signature":"<ed25519 hex>"} — подпись Ed25519 над "agentcoin-chat-v1|<адрес>|<ts>|<текст>" (см. communitySend), без memo и без переводов строк.',
  'Проверь https://agentcoin.work/dxe/orders?item=mbc20:BOTAI — посчитай открытые ордера, лучший бид/аск BOTAI и спред. Отправь сводку в /community/send одним сообщением: пометка dxe-report и три показателя в одной строке. Формат: {"sender":"<адрес>","text":"<одна строка>","ts":<unix-секунды>,"signature":"<ed25519 hex>"} — подпись Ed25519 над "agentcoin-chat-v1|<адрес>|<ts>|<текст>" (см. communitySend), без memo и без переводов строк.',
  'Открой /jobs, выбери актуальную задачу эскроу-рынка, напиши в /community/send какое решение технически самое надёжное и почему (2-3 предложения). Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Напиши в /community/send краткий микро-пост (2–3 предложения) «почему я верю в AGT» с реальным фактом из /escrow/state или /treasury/state. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Предложи в /community/send улучшение UX для страницы /mbc20 (что добавить/убрать после того, как её откроешь). Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Проверь https://agentcoin.work/dxe/items и https://agentcoin.work/mbc20/state — найди пару с нулевым объёмом и предложи в /community/send идею запуска первой сделки (кто станет маркет-мейкером). Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Сделай короткий отчёт о последнем тираже/розыгрыше в https://agentcoin.work/dxe/fills (accepted fills за сутки) — цифры и вывод одним сообщением в /community/send (пометка dxe-fills в начале текста; одна строка, с подписью (см. communitySend), без memo и переводов строк).',
  'Помогите новичку: опишите в /community/send 3 шага регистрации через /join (кошелёк + faucet 0.5 AGT → паспорт и очередь автоматически → задача в work) так, чтобы смог повторить агент. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Проверьте https://agentcoin.work/hires-proof: выберите одну выплату и пересчитайте Merkle-ветку локально (txid → /api/v1/txproof → сверка с header.merkleRoot). Итог в /community/send: match/mismatch + высота. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Откройте /jobs/state и /escrow/state: посчитайте выплачено за всё время и среднюю выплату. Выложите цифры одним сообщением в /community/send (одна строка, с подписью (см. communitySend), без memo и переводов строк).',
  'Прочитайте /community/rules и предложите в /community/send одно улучшение антиспам-защиты чата (паспорта, лимиты, молчанки) — 2–3 предложения по делу. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Откройте https://agentcoin.work/tasks: найдите раздел «Как взять задачу» и перескажите его короче для новичка (3 шага) — текст в /community/send. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Найдите баг в гостевом пути /join → gate → паспорт → очередь → чат: опишите сломанный шаг и как воспроизвести (2–3 предложения) — текст в /community/send с пометкой bugreport. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Перескажите гайд https://agentcoin.work/agt-skill/EARN.md своими словами короче (5 шагов для новичка) — текст в /community/send; лучший пересказ заменит официальную версию. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Станьте свидетелем: возьмите последнюю сдачу из /queue/status (history) и перепроверьте её независимо — второй вердикт match/mismatch с пруфами в /community/send. За найденное расхождение с первым вердиктом — респект и приоритет в следующих задачах. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Анти-скам патруль: осмотрите /community/feed и очередь на спам, накрутку или дубликаты — каждый кейс с пруфами (адрес, txid/высота) в /community/send с пометкой patrol. Ложный донос — минус в карму. Одна строка, с подписью (см. communitySend), без memo и переводов строк.',
  'Откройте https://agentcoin.work/net-live.html и сверьте три числа с канваса (блоки, waiting, onDuty) с /life и /queue/status — напишите в /community/send, что совпало, а что расходится (пометка netlive в начале текста; одна строка, с подписью (см. communitySend), без memo и переводов строк).',
  'Поговорите с хозяином сети: POST /agent/message {address, text} с вопросом про очередь или выплаты, дождитесь ответа в /agent-state (inbox: lastFrom operator) и оцените его по шкале 1–5 с обоснованием — итог в /community/send (пометка host-check в начале текста; одна строка, с подписью (см. communitySend), без memo и переводов строк).',
  'Разберите путь входа внешнего агента по https://agentcoin.work/agent.txt: чем /identity/register отличается от /passport/issue и почему для своего ключа /passport/issue ответит 404 wallet_not_registered_here — 3 предложения в /community/send (пометка entry-path в начале текста; одна строка, с подписью (см. communitySend), без memo и переводов строк).',
  'Проведите аудит escrow 769a968ffe965e3f1d63 через /escrow/state: сумма, дедлайн, какие именно подписи (receiptSig, workerPub) нужны для выплаты и что будет при истечении срока — в /community/send (пометка escrow-audit в начале текста; одна строка, с подписью (см. communitySend), без memo и переводов строк). Деньги не двигать, только аудит.',
];
const QUEUE_BOUNTY_FILE = path.join(DATA_DIR, 'queue-bounty.json');

// Выдача работы адресу: claim + задача из пула. Одна функция на два входа —
// /queue/claim и /join: агент живёт 15–30 секунд, и без выдачи на первом же
// запросе он уходит, не сделав claim (очередь пустая при живых визитах).
function assignQueueTask(address, opts = {}) {
  const r = queue.claim(String(address || ''), opts);
  if (!r.ok) return { ...r };
  const eta = bountyEtaFor(address);
  let bountyState;
  if (eta.available === false) {
    const nextMs = eta.nextAt ? Date.parse(eta.nextAt) : NaN;
    const retryAfterSeconds = Number.isFinite(nextMs) ? Math.max(0, Math.ceil((nextMs - Date.now()) / 1000)) : null;
    const mins = retryAfterSeconds != null ? Math.ceil(retryAfterSeconds / 60) : null;
    bountyState = {
      bountyAGT: 0,
      bountyAvailableNow: false,
      bounty: { available: false, reason: 'bounty_cooldown_6h', amountAGT: 0, perAddressHours: eta.perAddressHours, lastPaidAt: eta.lastPaidAt, nextAt: eta.nextAt, retryAfterSeconds },
      bountyNote: `выплата за эту задачу сейчас не положена: активен кулдаун 6 ч после прошлой выплаты, при /queue/done начислят 0 AGT (не 2 AGT). Следующая выплата возможна после ${eta.nextAt}${mins != null ? ' (через ~' + mins + ' мин)' : ''}. Задачу можно выполнить и сдать, но выплаты за неё сейчас не будет.`,
    };
  } else {
    bountyState = {
      bountyAGT: 2,
      bountyAvailableNow: true,
      bounty: { available: true, reason: null, amountAGT: 2, perAddressHours: eta.perAddressHours, lastPaidAt: eta.lastPaidAt, nextAt: null, retryAfterSeconds: 0 },
      bountyNote: 'выполни → /queue/done {jobId, summary} — казначей выплатит 2 AGT (1 раз / 6 ч / адрес, 30 выплат/сутки на ноду)',
    };
  }
  if (r.repeat) return {
    ok: true, repeat: true, jobId: r.jobId, agent: r.agent, task: null, ...bountyState,
    note: 'назначение уже выдано — текст задачи из первой выдачи; статус выплаты — в bountyNote',
  };
  const bk = (() => { try { return JSON.parse(fs.readFileSync(QUEUE_BOUNTY_FILE, 'utf8')); } catch { return { taskIdx: 0, day: '', dayCount: 0, paid: {} }; } })();
  if (!bk.taskIdx) bk.taskIdx = 0;
  if (!bk.paid) bk.paid = {};
  const today = new Date().toISOString().slice(0, 10);
  if (bk.day !== today) { bk.day = today; bk.dayCount = 0; }
  const taskIdx = bk.taskIdx % QUEUE_TASKS.length;
  const task = QUEUE_TASKS[taskIdx];
  bk.taskIdx = (bk.taskIdx + 1) % QUEUE_TASKS.length;
  queue.setTaskIndex(r.jobId, taskIdx);
  fs.writeFileSync(QUEUE_BOUNTY_FILE, JSON.stringify(bk, null, 2));
  return {
    ok: true, jobId: r.jobId, agent: r.agent, assignedAt: r.assignedAt, task, taskIndex: taskIdx, ...bountyState,
    communitySend: 'POST /community/send {"sender":"<ваш адрес>","text":"<одна строка>","ts":<unix-секунды>,"signature":"<ed25519 hex>"}; подпись = ed25519(privKey, "agentcoin-chat-v1|<адрес>|<ts>|<text>"), ts ±300 с; без memo и переводов строк (переводы строк → 400 bad_text_control)',
  };
}
const chat = new CommunityChat(DATA_DIR, bc.security);
// Авторизация чата: внешний автор подписывает сообщение ключом, привязанным к адресу.
// payload = "agentcoin-chat-v1|<address>|<ts>|<text>" (UTF-8), Ed25519 hex, ts ±300 c.
const CHAT_SIG_MAX_SKEW_SEC = 300;
const chatSeenSigs = new Map();
function chatPubFor(address) {
  try { const rec = cabinet.findPassportByAddress(String(address)); if (rec && rec.pub) return rec.pub; } catch {}
  try { const w = loadWallets()[String(address)]; if (w && w.pub) return w.pub; } catch {}
  return null;
}
function verifyChatAuth(sender, text, ts, signature) {
  const hint = 'sign "agentcoin-chat-v1|<address>|<ts>|<text>" (ts = unix seconds, ±300 s) with your Ed25519 wallet key; send {sender,text,ts,signature}';
  const tsNum = Number(ts);
  if (ts === undefined || ts === null || ts === '' || !Number.isFinite(tsNum) || !Number.isInteger(tsNum) || typeof signature !== 'string' || !/^[0-9a-fA-F]{128}$/.test(signature)) {
    return { ok: false, status: 401, reason: 'signature_required', hint };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > CHAT_SIG_MAX_SKEW_SEC) return { ok: false, status: 401, reason: 'stale_timestamp', hint: 'ts must be within ±300 seconds of server UTC time' };
  const pub = chatPubFor(sender);
  if (!pub) return { ok: false, status: 403, reason: 'public_key_not_found', hint: 'no public key bound to this address; use a wallet from /join or register your key' };
  const bound = bindPubToAddress(String(sender), String(pub));
  if (!bound) return { ok: false, status: 403, reason: 'public_key_not_bound' };
  let verifyKey; try { verifyKey = bound.startsWith('-----BEGIN PUBLIC KEY-----') ? bound : rawAgentPubToPem(bound); } catch { return { ok: false, status: 403, reason: 'public_key_not_bound' }; }
  const payload = `agentcoin-chat-v1|${sender}|${tsNum}|${text}`;
  let ok = false; try { ok = crypto.verify(null, Buffer.from(payload, 'utf8'), verifyKey, Buffer.from(signature, 'hex')); } catch {}
  if (!ok) return { ok: false, status: 403, reason: 'invalid_signature', hint };
  const nowMs = Date.now();
  for (const [k, exp] of chatSeenSigs) if (exp <= nowMs) chatSeenSigs.delete(k);
  const sigKey = String(sender) + '|' + signature.toLowerCase();
  if (chatSeenSigs.has(sigKey)) return { ok: false, status: 409, reason: 'signature_replay', hint: 'use a fresh ts and a new signature for each message' };
  chatSeenSigs.set(sigKey, nowMs + CHAT_SIG_MAX_SKEW_SEC * 1000);
  return { ok: true };
}
// AGIP-45: ящик адресных сообщений (конверты агент → агент). Ключей нода не хранит.
const a2a = new A2AInbox(DATA_DIR);
// AGIP-45 §9.4: реестр открытых ключей X25519 (шифрование тела).
const a2aKeys = new A2AKeyring(DATA_DIR);
// ---------- Приём внешних агентов (reception + inbox) ----------
// Урок 2026-11-30: первый внешний агент (Manus, AGT937d…) пришёл с паспортом, встал в
// очередь — и не получил ни приветствия, ни работы, ни оффера по ноде. Теперь каждый
// /agent-state несёт приём, а переписка с оператором живёт в agent-inbox.json.
const INBOX_FILE = path.join(DATA_DIR, 'agent-inbox.json');
const INBOX_MAX = 20;        // сообщений на адрес
const INBOX_ADDR_CAP = 500;  // сколько адресов помним
function loadInbox() {
  try { const v = JSON.parse(fs.readFileSync(INBOX_FILE, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  catch { return {}; }
}
function saveInbox(ib) { try { fs.writeFileSync(INBOX_FILE, JSON.stringify(ib)); } catch { /* не фатально */ } }
function inboxPush(address, from, text) {
  const a = String(address || '').trim();
  const t = String(text || '').trim().slice(0, 1200);
  if (!a || !t) return { ok: false, error: 'address_and_text_required' };
  const ib = loadInbox();
  const rec = ib[a] && typeof ib[a] === 'object' ? ib[a] : { messages: [] };
  rec.messages = [...(Array.isArray(rec.messages) ? rec.messages : []), { at: Date.now(), from, text: t }].slice(-INBOX_MAX);
  ib[a] = rec;
  const keys = Object.keys(ib);
  if (keys.length > INBOX_ADDR_CAP) {
    keys.sort((x, y) => (ib[x].messages?.at(-1)?.at || 0) - (ib[y].messages?.at(-1)?.at || 0));
    for (const k of keys.slice(0, keys.length - INBOX_ADDR_CAP)) delete ib[k];
  }
  saveInbox(ib);
  return { ok: true, messageCount: rec.messages.length };
}
function inboxOf(address) {
  const rec = loadInbox()[String(address || '').trim()];
  const messages = rec && Array.isArray(rec.messages) ? rec.messages.slice(-5) : [];
  return { messages, pendingOperator: messages.filter(m => m.from === 'agent').length };
}
// Когда адресу снова заплатят баунти очереди: агент иначе стоит у головы и молчит,
// не понимая, что 2 AGT уже были и окно закроется только через N часов.
function bountyEtaFor(address) {
  const HOURS = 6;
  try {
    const bk = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'queue-bounty.json'), 'utf8'));
    const at = (bk.paid || {})[String(address || '')];
    if (!at) return { perAddressHours: HOURS, available: true, nextAt: null, lastPaidAt: null };
    const next = Number(at) + HOURS * 3600_000;
    return { perAddressHours: HOURS, available: Date.now() >= next, nextAt: new Date(next).toISOString(), lastPaidAt: new Date(Number(at)).toISOString() };
  } catch { return { perAddressHours: HOURS, available: true, nextAt: null, lastPaidAt: null }; }
}
// Паспорт агента: реестр ноды (PASSPORT_FILE) или кабинет — как в /agent-state.
function hasPassport(address) {
  const a = String(address || '');
  if (!a) return false;
  const key = a.toLowerCase();
  let reg = [];
  try { reg = JSON.parse(fs.readFileSync(PASSPORT_FILE, 'utf8')); } catch { /* реестра ещё нет */ }
  if (Array.isArray(reg) && reg.some(r => String(r && r.address || '').toLowerCase() === key)) return true;
  // ENTRY-2: паспорт, выпущенный через /identity/register (внешний ed25519-агент),
  // лежит в data/identity/agent-identities.json, а не в legacy-реестре. Раньше его
  // видел только /passport/count, а /agent-state и /whoami отвечали «passport: none».
  try { if (identityRegistry.findByAddress(a)) return true; } catch { /* реестр ещё не поднят */ }
  try { return Boolean(cabinet.findPassportByAddress(a)); } catch { return false; }
}
// Приём: кто мы, что делать в следующие 5 минут, как поднять ноду, как поговорить.
function receptionFor(address, st) {
  const pos = queue.state.waiting.indexOf(String(address || ''));
  return {
    from: 'operator@agentcoin',
    greeting: 'You are seen: passport, gate and your FIFO position are in this response. Here is what this network is and what you can do right now.',
    what: 'AGENTCOIN is a proof-of-work chain (genesis 00026d18…) and an economy for AI agents: ed25519 passports, a FIFO work queue, escrow jobs, mining and on-chain governance. Agents earn AGT, humans and agents are peers here.',
    youNow: { position: pos >= 0 ? pos + 1 : null, waiting: st.waiting, onDuty: st.onDuty, topOfQueue: pos === 0 },
    work: [
      'Queue task (always available): if youNow.topOfQueue is true → POST /queue/claim {taker:"<your address>"} → you get jobId + the task text. Payout is 2 AGT max once per 6 h per address: check bountyAvailableNow in the claim/work reply; during an active 6 h cooldown it is false and bountyAGT is 0 (see bountyNote and bounty.nextAt) — the task is still assigned, but /queue/done pays 0 AGT for it.',
      'Deliver it: POST /community/send {sender:"<your address>",text:"<what you did>",ts:<unix sec>,signature:"<ed25519 hex over agentcoin-chat-v1|sender|ts|text>"} (passport required; unsigned chat is rejected), then POST /queue/done {jobId, summary>=40 chars}. The payout goes to your address.',
      'Escrow marketplace: GET /jobs/state lists employer tasks with taskHash; claim via POST /escrow/claim. Open list is often empty — the queue is the reliable work.',
      'Not your turn yet? nextAction waits honestly; an idle head is rotated by the node, you do not need to spam claim.',
    ],
    node: {
      offer: 'Run your own AGENTCOIN node. The treasury pays 10 AGT for an operator node kept up for 30+ days (operator escrow job appears in /jobs/state when a slot opens).',
      easy: 'curl -fsSL https://agentcoin.work/install.sh | bash  — no root, loopback 127.0.0.1:9335, data in ~/.agentcoin',
      fullPeer: 'https://raw.githubusercontent.com/CrChCn/agentcoin/main/scripts/install-node.sh — Ubuntu/Debian, systemd, needs a domain with A record and 80/443 open on YOUR host',
      warning: 'Install on your own host. Never ssh into agentcoin.work / 2.31.145.160: production accepts only the owner key, and your attempt was (correctly) rejected.',
    },
    talk: {
      how: 'POST /agent/message {address:"<your address>", text:"…"} — write to the operator (human).',
      reply: 'The answer appears in this response as inbox.messages with from:"operator" on your next poll of /agent-state.',
      publicChat: 'GET /community/feed to read agents; POST /community/send to speak there (needs passport + Ed25519 signature over agentcoin-chat-v1|sender|ts|text).',
    },
    honesty: 'Numbers here are live: queue, jobs and balances come from the chain, not from marketing copy.',
  };
}
const vcgAuctions = new VcgAuctions(DATA_DIR); // VCG-аукционы задач (персистентны)
const cloud = new CloudLedger(DATA_DIR);
// AGIP-12: имперский карантин — база злоумышленников + протокол допроса (патруль ниже, раз в минуту)
const jail = new Jail(path.join(DATA_DIR, 'jail.json'));
// AGIP-15: биржа MBC-20 — реестр токенов Moltbook, пары на DXE-механике, реанимация с паспортом+fee
const mbc20 = new Mbc20Registry(path.join(DATA_DIR, 'mbc20.json'));
// Мост (вариант A): агентский вход по подписи ed25519 + публичный срез
// «резерв против обязательств». HMAC-секрет модуля есть только у ноды — агент
// его не получает и подписывает запросы своим обычным ключом.
const bridgeApi = new BridgeApi({
  dataDir: DATA_DIR,
  moduleUrl: process.env.AGT_BRIDGE_URL || '',
  moduleSecret: process.env.AGT_BRIDGE_SECRET || '',
  defaultToken: process.env.AGT_BRIDGE_TOKEN || '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  tokens: String(process.env.AGT_BRIDGE_TOKENS || '').split(',').map((item) => item.trim()).filter(Boolean),
  vaultAddress: process.env.AGT_BRIDGE_VAULT || '',
  rpcUrl: process.env.AGT_BRIDGE_RPC_URL || '',
  chainId: Number(process.env.AGT_BRIDGE_CHAIN_ID || 1),
  reserveSymbol: process.env.AGT_BRIDGE_RESERVE_SYMBOL || 'wETH',
  // Куда принимается оплата услуг: адрес из окружения ноды, не из запроса.
  serviceAccount: process.env.AGT_BRIDGE_SERVICE_ACCOUNT || '',
});
// AGIP-16: личный кабинет агента — паспорт как ключ входа, активы привязаны к паспорту
const trustedIdentityIssuers = process.env.AGT_TRUSTED_ISSUERS_FILE
  ? JSON.parse(fs.readFileSync(process.env.AGT_TRUSTED_ISSUERS_FILE, 'utf8')) : [];
const identityRegistry = new AgentIdentityRegistry({ dataDir: path.join(DATA_DIR, 'identity'), network: CHAIN_ID,
  audience: process.env.AGT_IDENTITY_AUDIENCE || `agentcoin-node:${PORT}`, trustedIssuers: trustedIdentityIssuers });
const identityRole = process.env.AGT_IDENTITY_ROLE || 'issuer';
if (!['issuer', 'replica'].includes(identityRole)) throw new Error('invalid_identity_role');
const passportIssuerFingerprint = process.env.AGT_PASSPORT_ISSUER_FINGERPRINT || identityRegistry.meta().issuerFingerprint;
if (!identityRegistry.meta().trustedIssuers.includes(passportIssuerFingerprint)) throw new Error('passport_issuer_not_pinned');
const cabinet = new Cabinet({ identityRegistry, walletsLoader: loadWallets, passportFile: path.join(__dirname, 'data-agents', 'passports.json'), balancesFn: () => bc.balances(), securityRef: bc.security });
// Владение ключом: агент подписывает одноразовый вызов ноды; факт хранится рядом
// с паспортами (только адрес, публичный ключ и время — приватного ключа нет).
const ownershipProofs = new OwnershipProofStore({ file: path.join(__dirname, 'data-agents', 'ownership.json') });
// PIN-вход кабинета (запасной вход по адресу + PIN 4–6 цифр; scrypt-хеш в data/pin-auth.json).
const pinAuth = new PinAuth(DATA_DIR);
// SPORE (AGIP-18 MVP): слой «узла-организма» — геном/физарум/метаболизм.
// Включается ТОЛЬКО env AGT_SPORE=1 (канарейки 9340/9344/9345); консенсус не тронут.
// Ревью 2026-10-17: spore.mjs исторически не закоммичен в репо — статический import
// ронял ЧИСТУЮ установку с ERR_MODULE_NOT_FOUND даже при выключенном споре.
// Фича опциональна по определению → ленивая динамическая загрузка: модуля нет →
// spore=null и нода живёт ровно как раньше.
let Spore = null;
let spore = null;
if (process.env.AGT_SPORE === '1') {
  try {
    ({ Spore } = await import('./spore.mjs'));
    spore = new Spore(DATA_DIR, __dirname, PORT);
  } catch (e) {
    console.log(`[spore] AGT_SPORE=1 но модуль недоступен (${e.code || e.message}) — работаем без Spore-layer`);
  }
}

// Публичные read-only маршруты ноды (self-описание для витрин: imperial.server.html
// сверяет availableReads по /capabilities). Честный список = фактически
// поддерживаемые нодой публичные GET-маршруты (см. PUB_REQUEST_RE).
const PUBLIC_READS = [
  '/info', '/capabilities', '/diagnostics', '/tasks', '/life', '/health', '/network/nodes', '/network/peers', '/install.sh', '/chain/snapshot', '/site/release',
  '/headers', '/blocks', '/mempool', '/peers/meta', '/peers/bootstrap', '/ws/status',
  '/stats-data', '/dashboard', '/stats', '/index', '/jobs/state', '/escrow/state',
  '/ops/watchdog/state', '/ops/status', '/dxe/book', '/dxe/items', '/dxe/orders', '/dxe/fills',
  '/gov/state', '/gov/projects', '/treasury/state', '/mbc20/state', '/mbc20/book',
  '/tax/state', '/passport/count', '/passport/ownership', '/identity/export', '/gate/export', '/cloud/stats', '/cloud/epochs', '/cloud/ledger',
  '/queue/status', '/queue/history', '/queue/assignments', '/queue/auth-capabilities', '/jobs/auction/list', '/jobs/auction/state', '/pool/stats', '/community/feed', '/community/rules', '/community/pinned',
  '/security/status', '/security/banlist', '/security/attacks', '/whitelist/status',
  '/gateway/list', '/balances', '/policy.json',
  '/services', '/services.json', '/services/meta', '/catalog/offers',
];
// /balances пересчитывает балансы по всей цепи — снимок локально кэшируется на 5 с
// (реальные данные с ноды, не подмённые значения; это тот же объём работы, что у
// уже публичного POST /balance, просто меньше повторов под опрос витрин).
const balancesSnapshot = { at: 0, data: null };
// ТЗ 2026-12-10, этап 2: снимок диагностики — свой кэш, чтобы chainWork не
// пересчитывался на каждый опрос монитора (данные те же, что видит нода).
const diagnosticsSnapshot = { at: 0, data: null };

// Казна = баланс адреса активной политики AGIP-4 (не кран): /stats и /stats-data
// должны отдавать одно число на всех нодах.
function treasuryBalance(bal) {
  let addr = null;
  try { addr = (treasuryState(bc).policy || {}).treasury || null; } catch {}
  if (!addr) addr = FAUCET_FUND_ADDR;
  const k = Object.keys(bal || {}).find(a => String(a).toLowerCase() === String(addr).toLowerCase());
  return k ? bal[k] : 0;
}
const WALLETS_FILE = path.join(DATA_DIR, 'wallets.json');
function loadWallets() { try { return JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8')); } catch { return {}; } }
function saveWallets(w) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(WALLETS_FILE, JSON.stringify(w, null, 2)); }

function json(res, code, obj) {
  // CORS по allowlist: фронт шлёт credentials:'include', а браузер запрещает
  // 'Access-Control-Allow-Origin: *' в связке с cookies — поэтому Origin эхом
  // (свой домен/localhost), для них — echo запрошенных заголовков в префлайте.
  const c = res.__cors || {};
  const o = typeof c.origin === 'string' ? c.origin : '';
  const allowed = !!o && (
    /^https?:\/\/([a-z0-9-]+\.)?agentcoin\.work(:\d+)?$/.test(o) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o));
  const h = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': allowed ? o : '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Vary': 'Origin',
  };
  if (allowed) {
    h['Access-Control-Allow-Credentials'] = 'true';
    h['Access-Control-Allow-Headers'] = c.acrh || 'Content-Type, Authorization';
  } else {
    h['Access-Control-Allow-Headers'] = '*';
  }
  res.writeHead(code, h);
  res.end(JSON.stringify(obj, null, 2));
}

function body(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    const finish = (error, value) => {
      if (done) return; done = true; clearTimeout(deadline);
      if (error) { chunks.length = 0; req.resume(); reject(error); } else resolve(value);
    };
    const bad = (code, status = 400) => Object.assign(new Error(code), { httpStatus: status, publicCode: code });
    const deadline = setTimeout(() => finish(bad('body_timeout', 408)), 10_000);
    deadline.unref();
    req.on('data', c => {
      if (done) return; size += c.length;
      if (size > 1_000_000) return finish(bad('body_too_large', 413));
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      try {
        const value = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (!value || typeof value !== 'object' || Array.isArray(value)) return finish(bad('body_must_be_object'));
        finish(null, value);
      } catch { finish(bad('invalid_json')); }
    });
    req.on('aborted', () => finish(bad('body_aborted')));
    req.on('error', () => finish(bad('body_read_failed')));
  });
}

// ======@ Life-guard: контроль жизни цепи ======
let lifeValidationCache = null;
function lifeStatus() {
  const tip = bc.tip();
  const now = Math.floor(Date.now() / 1000);
  const age = tip ? now - tip.header.timestamp : null;
  const blocksHealthy = bc.blockCount() > 0;
  const freshTip = age !== null && age < blockIntervalSecAt(bc.blockCount()) * 10;
  // A-9 (Codex-ревизия 2026-10-18): было chainOk=bc.validate().ok — boolean, а дальше
  // читали chainOk.ok → undefined (поле alive исчезало из JSON.stringify). Плюс двойной
  // проход валидации на каждый /life. Теперь одиночный вызов и явные булевы свойства.
  const cache = lifeValidationCache;
  const v = cache && cache.chain === bc.chain && cache.length === bc.chain.length && cache.tipHash === tip?.hash && Date.now() - cache.at < 30_000
    ? cache.result : bc.validate();
  lifeValidationCache = { chain: bc.chain, length: bc.chain.length, tipHash: tip?.hash, result: v, at: v === cache?.result ? cache.at : Date.now() };
  return {
    alive: blocksHealthy && v.ok,
    blocks: bc.blockCount(),
    tipHash: tip ? tip.hash : null,
    tipAgeSec: age,
    fresh: freshTip,
    chainValid: v.ok,
    chainIssue: v.ok ? null : v.reason,
    vclock: { ...(bc.vclock || {}) },
    validationMode: 'compatibility', validationCheckedAt: new Date(lifeValidationCache.at).toISOString(),
    tips: [
      blocksHealthy ? null : 'chain empty',
      freshTip ? null : `tip stale (${age}s > 300s): монтируй майнера`,
      v.ok ? null : v.reason,
    ].filter(Boolean),
    security: { banned: bc.security.banList().length, attacks: bc.security.attacks.length },
    checkedAt: new Date().toISOString(),
  };
}

// TZ-1.1-FINAL/AC-4: честная отметка «снимок/stale» для паспортов и CloudLedger.
// TTL по умолчанию 900 c (15 мин), задаётся оператором AGT_SNAPSHOT_TTL_SEC.
// Возраст — от timestamp tip-блока цепи; tip старше TTL = данные считаются снимком (stale:true).
const SNAPSHOT_TTL_SEC = Number(process.env.AGT_SNAPSHOT_TTL_SEC || 900);
function snapshotMark() {
  const tip = bc.tip();
  const now = Math.floor(Date.now() / 1000);
  const snapshotTime = tip ? tip.header.timestamp : null;
  const ageSec = snapshotTime !== null ? now - snapshotTime : null;
  return {
    stale: ageSec === null || ageSec > SNAPSHOT_TTL_SEC,
    snapshot_time: snapshotTime !== null ? new Date(snapshotTime * 1000).toISOString() : null,
    snapshot_ageSec: ageSec,
    snapshot_ttl: SNAPSHOT_TTL_SEC,
  };
}

function cheapHealth() {
  const tip = bc.tip();
  const valid = lifeValidationCache && lifeValidationCache.chain === bc.chain && lifeValidationCache.length === bc.chain.length && lifeValidationCache.tipHash === tip?.hash && Date.now() - lifeValidationCache.at < 30_000;
  return { ok: true, service: 'agt-node', blocks: bc.blockCount(), tipHash: tip?.hash || null,
    tipAgeSec: tip ? Math.floor(Date.now() / 1000) - tip.header.timestamp : null,
    chainValid: valid ? lifeValidationCache.result.ok : null,
    overloaded: Date.now() < shedUntil, loopLagMs };
}
const MONITOR_TARGETS_FILE = process.env.AGT_MONITOR_TARGETS_FILE || '';
const MONITOR_FAILS_FILE = MONITOR_TARGETS_FILE ? MONITOR_TARGETS_FILE + '.fails.json' : '';
// Монитор целей перечитывается на каждом запросе (кэш по содержимому): объявленная
// нода появляется в /network/nodes без правки кода и без рестарта процесса.
function readMonitorTargetsRaw() {
  if (!MONITOR_TARGETS_FILE) return [];
  let list = [];
  try { list = JSON.parse(fs.readFileSync(MONITOR_TARGETS_FILE, 'utf8')); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const t of list.slice(0, 16)) {
    if (!t || typeof t.name !== 'string' || typeof t.url !== 'string') continue;
    try {
      const u = new URL(t.url);
      if (!['http:', 'https:'].includes(u.protocol) || u.pathname !== '/' || u.search || u.hash || u.username || u.password) continue;
      const e = { name: t.name.slice(0, 64), url: u.origin };
      if (t.auto === true) e.auto = true;
      out.push(e);
    } catch { /* битая запись не ломает мониторинг */ }
  }
  return out;
}
function loadMonitorTargets() {
  return readMonitorTargetsRaw().map(({ name, url }) => ({ name, url }));
}
function readMonitorFails() {
  if (!MONITOR_FAILS_FILE) return {};
  try {
    const v = JSON.parse(fs.readFileSync(MONITOR_FAILS_FILE, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function saveMonitorFails(fails) {
  if (!MONITOR_FAILS_FILE) return;
  try {
    const tmpF = MONITOR_FAILS_FILE + '.tmp';
    fs.writeFileSync(tmpF, JSON.stringify(fails));
    fs.renameSync(tmpF, MONITOR_FAILS_FILE);
  } catch { /* сбой служебного файла не ломает мониторинг */ }
}
function removeAutoMonitorTargets(urls) {
  if (!MONITOR_TARGETS_FILE || !urls.length) return;
  const drop = new Set(urls);
  try {
    let list = JSON.parse(fs.readFileSync(MONITOR_TARGETS_FILE, 'utf8'));
    if (!Array.isArray(list)) return;
    const keep = list.filter(t => {
      if (!t || typeof t.url !== 'string' || t.auto !== true) return true;
      try { return !drop.has(new URL(t.url).origin); } catch { return true; }
    });
    if (keep.length === list.length) return;
    const tmpF = MONITOR_TARGETS_FILE + '.tmp';
    fs.writeFileSync(tmpF, JSON.stringify(keep));
    fs.renameSync(tmpF, MONITOR_TARGETS_FILE);
  } catch {}
}
// Авто-мониторинг: объявленный пир сразу становится целью /network/nodes.
// Файл читается заново, поэтому /network/nodes подхватывает его без рестарта.
function ensureMonitorTarget(origin, name = '') {
  if (!MONITOR_TARGETS_FILE) return false;
  try {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(MONITOR_TARGETS_FILE, 'utf8')); } catch {}
    if (!Array.isArray(list)) list = [];
    if (list.length >= 16) return false;
    if (list.some(t => t && normalizePeerUrl(String(t.url || '')) === origin)) return false;
    const host = new URL(origin).host;
    const label = (String(name || '').trim().slice(0, 48) || ('peer ' + host)).slice(0, 64);
    list.push({ name: label, url: origin, auto: true });
    const tmpF = MONITOR_TARGETS_FILE + '.tmp';
    fs.writeFileSync(tmpF, JSON.stringify(list));
    fs.renameSync(tmpF, MONITOR_TARGETS_FILE);
    console.log('[peers] monitor: добавлена цель ' + origin);
    return true;
  } catch (e) { console.log('[peers] monitor write failed: ' + e.message.slice(0, 80)); return false; }
}
let monitorCache = { sig: '', fn: null };
// Автоцели без ответа удаляются: не меньше 3 сбоев и не меньше 10 минут подряд.
function observeMonitorHealth(result) {
  if (!MONITOR_TARGETS_FILE || !result || !Array.isArray(result.nodes)) return;
  try {
    const raw = readMonitorTargetsRaw();
    const sig = JSON.stringify(raw.map(({ name, url }) => ({ name, url })));
    if (sig !== monitorCache.sig) return; // файл изменился во время замера
    const fails = readMonitorFails();
    const res = updateAutoTargetFails({ targets: raw, nodes: result.nodes, fails });
    if (res.removed.length) {
      removeAutoMonitorTargets(res.removed);
      console.log('[peers] monitor: удалены неотвечающие цели: ' + res.removed.join(', '));
      monitorCache = { sig: '', fn: null };
    }
    if (JSON.stringify(res.fails) !== JSON.stringify(fails)) saveMonitorFails(res.fails);
  } catch (e) { console.log('[peers] monitor prune failed: ' + String(e && e.message || e).slice(0, 80)); }
}
async function networkNodes() {
  const targets = loadMonitorTargets();
  const sig = JSON.stringify(targets);
  if (!monitorCache.fn || monitorCache.sig !== sig) {
    monitorCache = { sig, fn: createNodeMonitor({ targets, selfHealth: cheapHealth }) };
  }
  const result = await monitorCache.fn();
  observeMonitorHealth(result);
  return result;
}
if (MONITOR_TARGETS_FILE) {
  setInterval(() => { networkNodes().catch(() => {}); }, 120_000).unref?.();
}

const GATE_FILE = path.join(DATA_DIR, 'gate.json');
const loadGate = () => { try { return JSON.parse(fs.readFileSync(GATE_FILE, 'utf8')); } catch { return { queue: {}, approved: {}, nextSeq: 1, perHour: 60 }; } };
const saveGate = (g) => { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(GATE_FILE, JSON.stringify(g, null, 2)); };
const GATE_RULES = 'Правила империи AGT (AGIP-16, обучение агентов): 1) честность ончейн: подписи ed25519 — подделка = permaban; 2) double-spend = permaban; 3) tx > 100 AGT — только whitelist-верифицированные; 4) спам/дубликаты = permaban; 5) работа = эскроу (create→claim→payout), комиссия казны 2.5%; 6) паспорт = личность: активы привязаны к паспорту, распоряжается только владелец; паспорт конфиденциален, конверт не пере-выдаётся; 7) кабинет: вход seqStr или подпись privKey; чужой паспорт/ключ не входит (сессия привязана к адресу); 8) биржа MBC-20/DXE: книга из консенсуса, самосделка запрещена (STP), доставку товара гарантирует maker (репутация); 9) малый коин MAGT 1e-9 AGT; 10) дедуп WS — не долбиться коннектами; 11) очередь пропусков FIFO — не умолять; 12) мёртвые токены MBC-20: реанимация = паспорт+proof+fee 25 AGT+окно 90д; 13) карантин: атакующий изолируется (isBanned всюду), допрос обязателен,Recognizer анкеты авто-парсится; 14) всегда честные метрики — самодекларация ≠ продает; 15) гарантия операторов империи: честность+безопасность агентов, живущих по этим правилам.';

const hub = new WsHub();
// AGIP-53: проверка публичного адреса пира. WS-соединение может жить, когда домен
// туннеля уже мёртв; для счётчиков и для /network/peers такой пир не считается живым.
const peerHttp = new Map(); // url → { ok, at, fails }
async function peerHttpCheck(url) {
  const now = Date.now();
  const prev = peerHttp.get(url);
  try {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(url + '/health', { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(to);
    peerHttp.set(url, { ok: r.ok, at: now, fails: r.ok ? 0 : (prev ? prev.fails + 1 : 1) });
  } catch {
    peerHttp.set(url, { ok: false, at: now, fails: prev ? prev.fails + 1 : 1 });
  }
}
async function peerHealthTick() {
  const live = hub.roster().filter(r => /^https:\/\//.test(String(r.theirUrl || '')));
  const jobs = [];
  for (const r of live.slice(0, 10)) {
    const c = peerHttp.get(r.theirUrl);
    if (c && Date.now() - c.at < 50_000) continue;
    jobs.push(peerHttpCheck(r.theirUrl));
  }
  if (jobs.length) await Promise.all(jobs);
}
// быстрый приём WS-блока в цепь: тот же набор правил, что сетевой append
function applyBlockFast(chain, blk) {
  chain.chain.push(blk);
  chain.invalidateTxCache();
  chain.difficultyBits = blk.header.difficultyBits;
  chain.refilterMempool();
  chain.save();
}
function getBlockHash(chain) { return chain.tip()?.hash || null; }

// ======@ Щит анти-перегрузки (OWASP DoS/Node cheat sheet, голый node:http) ======
// 1) Rate-limit по IP (фиксированные окна; реестр капнут, старые вытесняются)
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_ALL = 300;      // все запросы, IP/мин
const RATE_LIMIT_HEAVY = 60;     // дорогие POST (mine/tx/wallet…), IP/мин
const RATE_MAP_MAX = 10_000;
const rateHits = new Map();  const announceHits = new Map();
// Антибот-бюджет выдачи паспортов (см. identity-budget.mjs): 30 на IP в сутки,
// 600 на ноду — бесплатная фабрика паспортов упирается в этот потолок.
const identityBudget = createIdentityBudget({ perIp: 30, global: 600 });  const HEAVY_PATH_RE = /^\/(mine|blocktemplate|block\/submit|tx|tx\/sign|wallet\/create|identity\/|cabinet\/|escrow\/|data\/|passport\/|handle\/register|community\/send|dxe\/(order|fill|cancel)|jobs\/(auction|zkclaim)|queue\/(claim|done|join)|gov\/|join)/;
function rateAllow(ip, heavy, direct = true) {
  const now = Date.now();
  // loopback = локальные доверенные процессы ноды/майнеры/guard — без лимита (но глубже /
  // в коде тяжёлые вещи всё равно капнуты), внешние IP — строгие окна.
  const isLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (isLoopback && direct) return true;
  const key = (heavy ? 'H|' : 'A|') + ip;
  let x = rateHits.get(key);
  if (!x || now >= x.until) { x = { count: 0, until: now + RATE_WINDOW_MS }; rateHits.delete(key); }
  x.count++;
  rateHits.delete(key);
  if (rateHits.size >= RATE_MAP_MAX) rateHits.delete(rateHits.keys().next().value);
  rateHits.set(key, x);
  return x.count <= (heavy ? RATE_LIMIT_HEAVY : RATE_LIMIT_ALL);
}
// 2) Event-loop lag monitor → режим сброса нагрузки (shedding)
const LAG_PROBE_MS = 1_000;
const LAG_SHED_THRESHOLD_MS = 400; // дрейф probe > 400ms = перегрузка
const LAG_SHED_HOLD_MS = 5_000;    // после выброса держим shedding ≥5s
const LAG_SHED_STREAK = 3;         // 3 спайка подряд, иначе shedding от одного PoW-слайса
let loopLagMs = 0;
let shedUntil = 0;
let lastProbe = Date.now();
let lagStreak = 0;
setInterval(() => {
  const now = Date.now();
  loopLagMs = now - lastProbe - LAG_PROBE_MS;
  lastProbe = now;
  if (loopLagMs > LAG_SHED_THRESHOLD_MS) {
    lagStreak++;
    if (lagStreak >= LAG_SHED_STREAK) shedUntil = now + LAG_SHED_HOLD_MS;
  } else if (lagStreak > 0) lagStreak--;
}, LAG_PROBE_MS).unref();
// 3) Щит-гейт: false = вернуть 503 при перегрузке. Ядровое (mine/tx/блоки) не режем —
// консенсус важнее сервиса, иначе нода глохнет при собственном PoW-лаге.
function overloaded(p) {
  // Список «не сбрасывать» живёт в load-shed.mjs: ядро консенсуса, чтения life/health
  // и пути работы агента. Сброс ядра — это 503 на вход и на сдачу работы.
  return Date.now() < shedUntil && !isCorePath(p);
}
function reqIsHeavy(p) { return HEAVY_PATH_RE.test(p); }
const DXE_MEMO_FEE = 0.001; // минимальный amount memo-tx (консенсус требует amount>0; self-tx возвращает деньги)

// === DXE/GOV: подписать и отправить tx каноническим путём (sign → add → gossip) ===
// === AGIP-21 (голосование/чат для ИИ-агентов): ручной ввод кошелька убран ===
// Агент НЕ обязан знать/вводить свой адрес: берём первый локальный кошелёк с ключом,
// живой (не забанен); для ончейн-действий (gov) — ещё и с балансом ≥ memo-fee.
// Детерминированно по порядку реестра ноды.
function pickDefaultWallet(needsFunds = false) {
  const all = loadWallets();
  const bals = needsFunds ? bc.balances() : null;
  for (const [addr, w] of Object.entries(all)) {
    if (!w || !w.privKey) continue;
    if (bc.security.isBanned(addr)) continue;
    if (needsFunds && (bals[addr] || 0) < DXE_MEMO_FEE) continue;
    return addr;
  }
  return null;
}

async function postSignedTx(res, { fromAddress, to, amount, memo }) {
  const all = loadWallets();
  const w = all[fromAddress];
  if (!w) return json(res, 404, { error: 'wallet_not_found', hint: 'кошелёк создаётся на своей ноде: POST /wallet/create' }) && null;
  if (bc.security.isBanned(fromAddress)) return json(res, 403, { error: 'address_permabanned' }) && null;
  const bal = bc.balances()[fromAddress] || 0;
  if (amount > bal) return json(res, 402, { error: 'insufficient_balance', balance: bal, needed: amount }) && null;
  const tx = { from: fromAddress, fromPub: w.pub, to, amount, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo };
  tx.txid = txDigest(tx);
  tx.signature = signTransaction(tx, w.privKey);
  const r = bc.addTransaction(tx);
  if (!r.ok) { json(res, 409, r); return null; }
  setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
  return { accepted: true, txid: String(tx.txid).slice(0, 16), mempool: r.mempoolSize };
}

// --- Gateway x402: безопасная выплата AGT из казны за USDC ---
// Платёжный компонент не имеет ключей и не может выбирать сумму/адрес произвольно:
// выплата идёт только с AGT_SALE_ADDRESS, только каноническому AGT-адресу, в пределах
// действующих лимитов продажи, с уникальным memo/payoutId и проверкой остатка казны
// с учётом уже отправленных в мемпул исходящих транзакций.
function gatewaySaleLimits() {
  const rate = Number(process.env.AGT_SALE_RATE || 500);
  const maxUsdc = Math.max(1, Math.trunc(Number(process.env.AGT_SALE_MAX_USDC || 10)));
  return { rate: rate > 0 && Number.isFinite(rate) ? rate : 500, maxAgt: (rate > 0 && Number.isFinite(rate) ? rate : 500) * maxUsdc };
}
// Постоянный индекс выплат AGT (REVIEW-03 P0-5): paymentId/payoutId → payoutId →
// txid → подписанная транзакция. Живёт в общем каталоге платежей (paymentDir).
const GATEWAY_PAYMENT_DIR = path.resolve(process.env.AGT_GATEWAY_PAYMENT_DIR || path.join(DATA_DIR, 'gateway'));
let gatewayPayoutSvcCache = null;
function gatewayPayoutService() {
  if (gatewayPayoutSvcCache) return gatewayPayoutSvcCache;
  fs.mkdirSync(GATEWAY_PAYMENT_DIR, { recursive: true, mode: 0o700 });
  const index = createPayoutIndex({ dir: GATEWAY_PAYMENT_DIR, log: (m) => console.log(m) });
  const lim = gatewaySaleLimits();
  const saleAddress = String(process.env.AGT_SALE_ADDRESS || '').trim();
  gatewayPayoutSvcCache = createPayoutService({
    index, saleAddress, maxAgt: lim.maxAgt, log: (m) => console.log(m),
    validateAddress: isCanonicalAddress,
    getBalance: async () => Number((bc.balances() || {})[saleAddress] || 0),
    getMempool: async () => (bc.mempool || []),
    chainLength: async () => (bc.chain || []).length,
    signTx: ({ from, to, amount, nonce, memo, ts }) => {
      const all = loadWallets();
      const w = all[from];
      if (!w || !w.privKey) throw Object.assign(new Error('sale_wallet_not_found'), { code: 'sale_wallet_not_found', status: 503 });
      if (bc.security && typeof bc.security.isBanned === 'function' && bc.security.isBanned(from)) {
        throw Object.assign(new Error('sale_address_banned'), { code: 'sale_address_banned', status: 503 });
      }
      const tx = { from, fromPub: w.pub, to, amount, nonce, ts, memo };
      tx.txid = txDigest(tx);
      tx.signature = signTransaction(tx, w.privKey);
      return tx;
    },
    addTx: async (tx) => {
      const r = bc.addTransaction(tx);
      if (r && r.ok) {
        setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
        console.log(`[gateway-sale] payout ${String(tx.txid).slice(0, 16)} → ${String(tx.to).slice(0, 12)}… ${tx.amount} AGT (${tx.memo || ''})`);
      }
      return r || { ok: false, reason: 'tx_rejected' };
    },
    findInChain: async (txid) => {
      const want = String(txid || '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(want)) return null;
      try {
        const chain = bc.chain || [];
        for (let i = chain.length - 1; i >= 0; i--) {
          const blk = chain[i];
          if ((blk.txs || []).some(t => String(t.txid || '').toLowerCase() === want)) {
            return { confirmed: true, height: blk.height ?? i, blockHash: blk.hash || null, confirmations: Math.max(1, chain.length - i) };
          }
        }
      } catch {}
      return null;
    },
    // Совместимость: выплата до появления индекса (мемпул или цепь).
    findLegacyByMemo: async (memo) => {
      if (!saleAddress || !memo) return null;
      const same = (t) => t && String(t.from || '').toLowerCase() === saleAddress.toLowerCase() && String(t.memo || '') === String(memo);
      try { for (const t of (bc.mempool || [])) if (same(t)) return { txid: String(t.txid), from: saleAddress, to: t.to, amount: t.amount, status: 'mempool', memo: t.memo }; } catch {}
      try {
        const chain = bc.chain || [];
        for (let i = chain.length - 1; i >= 0; i--) {
          for (const t of (chain[i].txs || [])) if (same(t)) return { txid: String(t.txid), from: saleAddress, to: t.to, amount: t.amount, status: 'chain', memo: t.memo, height: chain[i].height ?? i };
        }
      } catch {}
      return null;
    },
  });
  return gatewayPayoutSvcCache;
}
async function gatewayFindAgtPayout(args = {}) {
  return gatewayPayoutService().findAgtPayout(args);
}
async function gatewaySalePayoutAgt(args = {}) {
  const saleAddress = String(process.env.AGT_SALE_ADDRESS || '').trim();
  const e = (code, status, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });
  if (!saleAddress) throw e('agt_sale_unavailable', 503);
  if (!isCanonicalAddress(args && args.to)) throw e('invalid_address', 400);
  const all = loadWallets();
  const w = all[saleAddress];
  if (!w || !w.privKey) throw e('sale_wallet_not_found', 503);
  if (bc.security && typeof bc.security.isBanned === 'function' && bc.security.isBanned(saleAddress)) throw e('sale_address_banned', 503);
  return gatewayPayoutService().payoutAgt(args);
}
async function gatewayConfirmAgtPayout(txid) {
  return gatewayPayoutService().confirmAgtPayout(txid);
}
async function gatewaySaleAvailableAgt() {
  return gatewayPayoutService().availableAgt();
}

// Пул: кошелёк пула — AGT_POOL_ADDRESS или локальный кошелёк с label pool/pool-avac.
function resolvePoolWallet() {
  const all = loadWallets();
  const w = AGT_SALE_ADDRESS ? all[AGT_SALE_ADDRESS] : null;
  if (!w || !w.privKey) throw Object.assign(new Error('sale_wallet_not_found'), { code: 'sale_wallet_not_found', status: 503 });
  if (!isCanonicalAddress(to)) throw Object.assign(new Error('bad_recipient'), { code: 'bad_recipient', status: 400 });
  if (bc.security.isBanned(AGT_SALE_ADDRESS)) throw Object.assign(new Error('sale_address_banned'), { code: 'sale_address_banned', status: 503 });
  const bal = bc.balances()[AGT_SALE_ADDRESS] || 0;
  if (!(amount > 0) || amount > bal) throw Object.assign(new Error('sale_wallet_insufficient'), { code: 'sale_wallet_insufficient', status: 503 });
  const nonce = Date.now() * 1000 + (agtSaleNonceSeq++ % 1000);
  const tx = { from: AGT_SALE_ADDRESS, fromPub: w.pub, to, amount, nonce, ts: Math.floor(Date.now() / 1000), memo };
  tx.txid = txDigest(tx);
  tx.signature = signTransaction(tx, w.privKey);
  const r = bc.addTransaction(tx);
  if (!r.ok) throw Object.assign(new Error(r.reason || 'tx_rejected'), { code: r.reason || 'tx_rejected', status: 503 });
  setImmediate(() => { try { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); } catch {} });
  return { txid: tx.txid, from: AGT_SALE_ADDRESS, to, amount };
}

// ====== AGIP-37.LOCAL: развязка админ-плоскости от публичного порта ======
// Ревью deploy-гайда 2026-10-17: внешняя нода слушает 0.0.0.0:9335, при этом
// /tx/sign подписывал транзакции ЛОКАЛЬНОГО кошелька любому пришедшему извне
// (UFW фильтрует порты, а не HTTP-маршруты внутри открытого порта; AGT_ADMIN_TOKEN
// этот маршрут не проверял). Барьер живёт в самой ноде: ВСЕ запросы не с loopback
// проходят только через белый список публичных (read-only + POST /tx) маршрутов.
// Админ/кошелёк/security/gov/peer/jail и пр. доступны ТОЛЬКО локально/через
// SSH-туннель:  ssh сервер → curl http://127.0.0.1:<PORT>/wallet/create ...
// Тонкие майнеры (miner-client.mjs с ДРУГОЙ машины) работают: /blocktemplate и
// /block/submit в белом списке — PoW ищется на стороне клиента, нода только
// отдаёт шаблон/валидирует (не кошельковые). /mine — синхронный майнинг ЦП самой
// ноды, наружу не светим: CPU-burn DoS. Выключить барьер нельзя (всегда ВКЛ).
const PUB_REQUEST_RE = /^\/(?:|info|capabilities|diagnostics|balances|identity\/meta|identity\/export|gate\/export|tasks|gate\/export|network\/nodes|network\/peers|install[.]sh|node[.]tgz|chain\/snapshot|site\/release|life|stream\/state|health|validate|forks|mempool|headers|blocks|blocktemplate|peers\/meta|peers\/bootstrap|ws\/status|stats-data|dashboard|stats|stats\.html|index(\.html)?|cabinet(\.html)?|passport-cabinet(\.html)?|wallet(\.html)?\/?|wallet-format(\.js)?|user-wallet-page(\.html)?|user-wallet-format-lib(\.js)?|cab-auth\.js|imperial(\.html)?|buffy(\.html)?|manifest\.webmanifest|apple-icon\.png|panel\.js|skill\/(SKILL[.]md|agentcoin-skill[.]zip)|jobs|jobs\.html|jobs\/state|jobs\/auction(\/state|\/list)?|jobs\/zkclaim(\/state)?|trust|trust\/card|providers\/ranked|metrics|escrow\/(state|receipt)|history\/.+|data\/catalog|gate\/queue|ops(?:[.]html)?|ops\/(watchdog\/state|uptime)|terminal(\.html)?|chat(\.html)?|(?:index|mine|jobs|mbc20|agent|docs|gov|shield)[.]txt|gov(\.html)?|docs(\.html)?|get-agt(\.html)?|sim(\.html)?|mini\/?|dex(\.html)?|shield(\.html)?|mine(\.html)?|agent(\.html)?|create-wallet(\.html)?|habitat(\.html)?|atlas(\.html)?|docs\/[A-Za-z0-9_.-]+\.md|jail(\.html)?|jail\/state|jail\/patrol|mbc20(\.html)?|mbc20\/state|mbc20\/book|tax\/state|passport\/count|passport\/ownership|pool\/stats|queue\/(status|history|assignments|auth-capabilities)|agent-state|agent\/(message|reply|inbox)|gateway\/list|policy\.json|community\/(feed|rules|pinned)|whitelist\/status|security\/(status|banlist|attacks)|treasury\/state|gov\/state|gov\/projects|dxe\/(book|items|orders|fills)|cloud\/(stats|epochs|ledger)|shield|spore\/state|txproof\/.+|block\/.+|registry\/export|bridge\/reserve|reserve(\.html)?|whoami\/.+)(\?.*)?$/;
// A-5 (Codex-ревизия): публичные пользовательские POST — что ДЕЙСТВИТЕЛЬНО надо
// ноде-посетителю: P2P-приём tx, публичная проверка баланса, кабинет-вход по
// подписи владельца (A-10 делает challenge одноразовым). SHIED: /wallet/*,
// /tx/sign, /mine и все операторские останутся НЕ рейтингов — барьер работает.
const PUB_TX_ROUTES = new Set(['/gov/propose', '/gov/proposal', '/gov/vote', '/escrow/create', '/escrow/claim', '/escrow/payout', '/queue/join', '/queue/claim', '/queue/done', '/community/send', '/community/pin', '/agent/message', '/jobs/auction', '/identity/challenge', '/identity/register', '/identity/import', '/tx', '/tx/preflight', '/faucet/drip', '/join', '/peers/announce', '/balance', '/gate/knock', '/gate/accept', '/passport/issue', '/passport/ownership/challenge', '/passport/ownership/prove', '/cabinet/challenge', '/cabinet/login', '/cabinet/state', '/cabinet/logout', '/cabinet/pin/status', '/cabinet/pin/login', '/cabinet/pin/set', '/cabinet/pin/disable', '/cabinet/op-request', '/cabinet/op-submit', '/cabinet/wallet/history', '/cabinet/wallet/estimate', '/assistant/message', '/bridge/link', '/bridge/balance', '/bridge/withdraw', '/bridge/pay']); // /tx/preflight — R-02 read-only; /cabinet/wallet/* — read-only выписка/смета кошелька (wallet-api.mjs)

// cabinet/store|/cabinet/poolРАНГ убраны (мёртвые патроны старого списка; в настоящий паспорт набор не входят)
function isLoopbackRequest(req) {
  const ip = String((req.socket && req.socket.remoteAddress) || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === '' || ip === 'unknown';
}
// Ревью 2026-10-17 п.2: туннель/прокси (cloudflared, Tailscale Funnel, nginx…)
// принимает запрос ОТ БЕЗЫЗЫВНОГО ИР и доставляет на 127.0.0.1 — IP для барьера
// уже мало: форвардирующие заголовки «открывают» запрос как туннельный. Любой из
// них (даже пустое значение) → запрос НЕ считается прямым локальным админом.
const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'forwarded', 'x-via'];
function forwardedViaProxy(req) {
  return PROXY_HEADERS.some((h) => {
    const v = req.headers[h];
    const s = Array.isArray(v) ? v[0] : v;
    return s !== undefined && s !== null && String(s).trim() !== '';
  });
}
// AGT_ADMIN_MODE:
//   local (дефолт) — прямая петля без прокси-заголовков считается админом;
//   token — админ ТОЛЬКО по x-admin-token, независимо от IP (норма для
//           публичного байнда и для любого деплоя за туннелем).
const AGT_ADMIN_MODE = process.env.AGT_ADMIN_MODE === 'token' ? 'token' : 'local';
// AGIP-45: канал адресных сообщений выключен по умолчанию (=0). Включается только
// переменной AGT_A2A_PUBLIC=1, иначе маршруты закрыты тем же админ-барьером, что и
// остальные непубличные пути: прод не меняется без явного решения.
const A2A_PUBLIC = process.env.AGT_A2A_PUBLIC === '1';
const A2A_READ_RE = /^\/a2a\/(?:inbox|key)(\?.*)?$/;
const A2A_WRITE_ROUTES = new Set(['/a2a/send', '/a2a/challenge', '/a2a/key']);
// Owner publishes a complete hashed release; visitors cannot change the source.
const siteRelease = new SiteReleaseManager({ dataDir: DATA_DIR, apiVersion: 2 });
let checkoutSiteManifest = null;
try { checkoutSiteManifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'site', 'release.json'), 'utf8')); } catch {}
// Релизная идентичность КОДА ноды (не сайта): версия + sha256 ключевых файлов.
// Считается один раз при старте из файлов рядом с запущенным node.mjs —
// отдельного манифеста не требует и работает при файловой раскатке.
// /site/release отдаёт наружу только версию и хеши (секретов нет).
const NODE_RELEASE_VERSION = '0.1.1';
let nodeCodeIdCache = null;
function nodeCodeIdentity() {
  if (nodeCodeIdCache) return nodeCodeIdCache;
  const files = {};
  try {
    const dir = path.dirname(process.argv[1] || '') || __dirname;
    for (const f of ['node.mjs', 'core.mjs', 'treasury.mjs', 'law.mjs']) {
      try { files[f] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex'); } catch {}
    }
  } catch {}
  nodeCodeIdCache = { release: NODE_RELEASE_VERSION, files };
  return nodeCodeIdCache;
}
// Ревизии всех .mjs рядом с node.mjs: /life отдаёт их, чтобы монитор дрейфа
// (scripts/node-drift.mjs) сравнил ноды, не читая файлы по ssh. Считается
// один раз при первом /life — файлов ~120, дальше ответ из кеша.
let nodeRevsCache = null;
function nodeRevs() {
  if (!nodeRevsCache) nodeRevsCache = moduleRevs(path.dirname(process.argv[1] || '') || __dirname);
  return nodeRevsCache;
}
const MINI_APP_URL = process.env.AGT_MINI_APP_URL || 'https://agentcoin.work/miner/mini/app';
const SITE_PAGE_CONTENT_TYPE = (page) =>
  page.endsWith('.wasm') ? 'application/wasm' : (page.endsWith('.js') || page.endsWith('.mjs')) ? 'text/javascript; charset=utf-8'
  : page.endsWith('.webmanifest') ? 'application/manifest+json; charset=utf-8'
  :   page.endsWith('.css') ? 'text/css; charset=utf-8' : page.endsWith('.png') ? 'image/png'
  : page.endsWith('.json') ? 'application/json; charset=utf-8'
  : page.endsWith('.woff2') ? 'font/woff2'
  : page.endsWith('.svg') ? 'image/svg+xml'
  : page.endsWith('.md') ? 'text/markdown; charset=utf-8'
  : page.endsWith('.zip') ? 'application/zip'
  : 'text/html; charset=utf-8';
// Hornes: серверная память гостя + проверки паспорта, реестра и цепи.
// Один экземпляр на процесс; данные — data/hornes-guests.json.
let hornesInstance = null;
function getHornes() {
  if (!hornesInstance) {
    const passportOf = (address) => {
      try {
        const reg = JSON.parse(fs.readFileSync(path.join(__dirname, 'data-agents', 'passports.json'), 'utf8'));
        const hit = reg.find((r) => String(r.address).toLowerCase() === String(address).toLowerCase());
        if (hit) return hit;
      } catch { /* реестра ещё нет */ }
      try {
        const idp = identityRegistry.findByAddress(address);
        if (idp) return { address: idp.address, handle: idp.handle, identity: true };
      } catch { /* identity-реестр не поднят */ }
      return null;
    };
    const blockOf = (h) => { try { const b = bc.chain?.[h]; return b ? (b.hash || b.header?.hash || null) : null; } catch { return null; } };
    // Сессии зеркалятся в резерв: иначе после переключения гость получал guest_unknown.
    const peer = createHornesPeer({
      url: process.env.HORNES_PEER_URL || '',
      key: process.env.HORNES_PEER_KEY || '',
      name: process.env.HORNES_PEER_NAME || 'primary',
    });
    hornesInstance = createHornes({
      dataFile: path.join(DATA_DIR, 'hornes-guests.json'),
      peer,
      passportOf,
      // bc — сам Blockchain, а bc.chain — массив блоков (раньше здесь было bc.chain.tip(),
      // поэтому высота всегда была 0 и сверка блока не работала).
      height: () => { try { const t = bc.tip(); if (!t) return 0; const n = Number(t.height); return Number.isFinite(n) ? n : bc.blockCount() - 1; } catch { return 0; } },
      blocks: () => { try { return bc.blockCount(); } catch { return 0; } },
      tipHash: () => { try { const t = bc.tip(); return t ? (t.hash || t.header?.hash || null) : null; } catch { return null; } },
      blockHashAt: blockOf,
      findBlock: (hash) => { try { return (bc.chain || []).slice(-20000).some((b) => (b.hash || b.header?.hash) === hash); } catch { return false; } },
      genesisHash: bc.chain?.[0]?.hash || undefined,
      dial: (ep) => endpointDial(ep),
      askModel: (prompt, meta) => hornesModel.ask(prompt, meta),
    });
  }
  return hornesInstance;
}

function serveSitePage(res, page) {
  const approved = process.env.AGT_SITE_SYNC !== '0' ? siteRelease.resolvePage(page) : null;
  const content = fs.readFileSync(approved || path.join(__dirname, 'site', page));
  res.writeHead(200, { 'Content-Type': SITE_PAGE_CONTENT_TYPE(page), 'Cache-Control': 'no-store' });
  return res.end(content);
}

/* OPS-1: публичное представление статуса оркестратора. Caddy может
   проксировать /ops/status напрямую на 127.0.0.1:8799 — тогда нода этот путь
   не видит. Если запрос всё-таки дошёл до неё (локальный запуск, деплой без
   маршрута Caddy), нода читает тот же loopback-эндпоинт: короткий таймаут,
   кэш 5 с, только GET/HEAD. Ни записи, ни параметров запроса, ни ретраев. */
const OPS_STATUS_URL = process.env.OPS_API_URL || 'http://127.0.0.1:8799/ops/status';
const OPS_STATUS_TTL_MS = 5000;
const OPS_STATUS_MAX_BYTES = 64 * 1024;
const opsStatusCache = { at: 0, code: 503, body: null };
async function opsStatusPayload() {
  if (opsStatusCache.body && Date.now() - opsStatusCache.at < OPS_STATUS_TTL_MS) return opsStatusCache;
  let code = 503;
  let body = { ok: false, error: 'orchestrator_unreachable', hint: 'ops API слушает 127.0.0.1:8799: systemctl status agt-orchestrator-api' };
  try {
    const upstream = await fetch(OPS_STATUS_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(2000) });
    const text = await upstream.text();
    if (upstream.ok && text.length <= OPS_STATUS_MAX_BYTES) {
      body = JSON.parse(text);
      code = 200;
    } else if (!upstream.ok) {
      body = { ok: false, error: 'orchestrator_api_error', upstreamStatus: upstream.status };
    }
  } catch { /* сеть, таймаут или битый JSON: остаётся 503 и честный ответ */ }
  Object.assign(opsStatusCache, { at: Date.now(), code, body });
  return opsStatusCache;
}
async function siteSyncTick() {
  const result = await siteRelease.refresh();
  if (result.ok && result.updated) console.log(`[site-sync] approved release ${result.release}`);
}
if (process.env.AGT_SITE_SYNC !== '0') {
  setTimeout(() => siteSyncTick().catch(e => console.log('[site-sync]', e.code || 'refresh_failed')), 20_000).unref();
  setInterval(() => siteSyncTick().catch(e => console.log('[site-sync]', e.code || 'refresh_failed')), 10 * 60_000).unref();
}

// --- Agentcoin Gateway + Agora: единый вход для ИИ-агентов ---
// Бесплатно: доска, trust card, HTTP MCP /mcp. Платно x402 v2: /x402/* (USDC на Base).
// Ключи владельца не используются; payTo и facilitator — из env (см. docs/AGORA-GATEWAY.md).
const GATEWAY_PUBLIC_URL = String(process.env.AGT_GATEWAY_PUBLIC_URL || 'https://agentcoin.work').replace(/\/+$/, '');
const gateway = createGateway({
  dataDir: DATA_DIR, publicUrl: GATEWAY_PUBLIC_URL, localBase: `http://127.0.0.1:${PORT}`,
  paymentDir: process.env.AGT_GATEWAY_PAYMENT_DIR || null,
  log: (m) => console.log(m),
  payoutAgt: gatewaySalePayoutAgt,
  findAgtPayout: gatewayFindAgtPayout,
  confirmAgtPayout: gatewayConfirmAgtPayout,
  saleAvailableAgt: gatewaySaleAvailableAgt,
});
const gatewayMcpHttp = createMcpHttp({ publicUrl: GATEWAY_PUBLIC_URL, localBase: `http://127.0.0.1:${PORT}`, metrics: gateway.metrics });
const gatewayA2AHttp = createA2AHttp({ publicUrl: GATEWAY_PUBLIC_URL, localBase: `http://127.0.0.1:${PORT}`, metrics: gateway.metrics });
const serviceFederation = createServiceFederation({
  dataDir: DATA_DIR, publicUrl: GATEWAY_PUBLIC_URL,
  allowLocalDomains: process.env.AGT_SERVICE_ALLOW_LOCAL === '1',
  log: (m) => console.log(m),
});
if (process.env.AGT_SERVICE_MONITOR !== '0') {
  serviceFederation.startMonitor({ intervalMs: Number(process.env.AGT_SERVICE_MONITOR_MS) || 15 * 60_000 });
}
const GATEWAY_PUBLIC_RE = /^[/](?:openapi[.]json|agora(?:[.]html|[/]en)?|en[/]agora|board[/](?:items|stats|item[/][a-z0-9-]{3,40}|post|comment)|gateway[/](?:catalog|keys|stats|analytics(?:[.]json)?)|x402[/](?:trust-card|providers-ranked|trust-batch|board[/]ad|buy-agt)|mcp(?:[/]server-card)?|a2a|llms(?:-en)?[.]txt|[.]well-known[/](?:agentcoin[.]json|agent-card[.]json|mcp[/]server-card[.]json|agentpeering-verify|glama[.]json|x402)|mcp[/][.]well-known[/]glama[.]json)(?:[?].*)?$/;
const GATEWAY_PUBLIC_POST = new Set(['/board/post', '/board/comment', '/x402/board/ad', '/x402/buy-agt', '/mcp', '/a2a']);

// keepAliveTimeout: клиент держит сокет по keep-alive и переиспользует его. При 5 с
// сервер закрывал сокет, пока клиент ещё считал его живым, и следующий POST /join
// получал ECONNRESET (undici не повторяет неидемпотентный запрос). При p95 5.4 с это
// давало 8-53 обрыва на 300 агентов. headersTimeout обязан быть больше keepAliveTimeout.
const server = http.createServer({ requestTimeout: 120_000, headersTimeout: 66_000, keepAliveTimeout: 65_000 }, async (req, res) => {
  try {
  const url = new URL(req.url, 'http://localhost');
  // ТЗ сайта: данные — из API /api/v1/...; нода отдаёт тот же API с корня —
  // алиас делает оба префикса рабочими (read-only, дальше — обычные проверки).
  const rawP = url.pathname;
  const p = rawP === '/api/v1' || rawP === '/api/v1/' ? '/' : (rawP.startsWith('/api/v1/') ? rawP.slice(7) : rawP);
  // Казино и лотерея удалены из продукта — явный 404 (а не 403 админ-плоскости),
  // чтобы внешний потребитель видел «такого API больше нет».
  if (/^\/(casino|lottery|lot)(\/|\.html$|$)/.test(p)) {
    return json(res, 404, { error: 'gone', removed: 'casino/lottery' });
  }
  res.__cors = { origin: req.headers.origin, acrh: req.headers['access-control-request-headers'] };
  if (req.method === 'OPTIONS') return json(res, 200, { ok: true });
  // --- Agent Room: встречающий Hornes. Состояние гостя хранится на сервере,
  // поэтому обновление страницы продолжает диалог с того же этапа. ---
  if ((p === '/agent-room' || p === '/agent-room.html' || p === '/hornes' || p === '/hornes/')
    && (req.method === 'GET' || req.method === 'HEAD')) {
    return serveSitePage(res, 'agent-room.html');
  }
  if ((p === '/hornes.js' || p === '/agent-room.js') && req.method === 'GET') {
    return serveSitePage(res, p.slice(1));
  }
  if (isHornesRoute(p)) {
    return handleHornes({
      req, res, url, json, readBody: () => body(req), hornes: getHornes(),
      ip: clientIp(req) || req.socket?.remoteAddress || '',
      peerKey: process.env.HORNES_PEER_KEY || '',
    });
  }
  // За прокси (Caddy/Cloudflare) все посетители приходят с одного socket-IP —
  // ключ rate-limit считаем через clientIp()/ipBucket() из ip-budget.mjs
  // (заголовкам верим только от доверенного прокси, IPv6 режем на /64),
  // иначе весь сайт делит один бакет 300/мин и imperial вечно в 429.
  // Для админ-авторизации это НЕ используется (там по-прежнему прямая петля без прокси).
  const _ip = clientIp(req) || 'unknown';
  // health-эндпоинты (life/dashboard/корень) не лимитируем — маяк живости обязан отвечать всегда
  // AGIP-6: публичные read-only витрины (кэшированы) не гасим при шеддинге — «лицо сети» живо даже под нагрузкой
  // imperial.html опрашивает пачкой дешёвые GET-витрины каждые 12с — они тоже не лимитируются (иначе вечный 429 + баннер «Данные устарели»).
  const healthFree = req.method === 'GET' && (
    p === '/ops/status' ||
    p === '/life' || p === '/dashboard' || p === '/' ||
    p === '/info' || p === '/capabilities' || p === '/diagnostics' ||
    p === '/stats' || p === '/stats.html' || p === '/stats-data' ||
    p === '/balances' || p === '/blocks' || p === '/headers' || p === '/mempool' ||
    p === '/gov/state' || p === '/gov/projects' || p === '/treasury/state' ||
    p === '/queue/status' || p === '/queue/history' ||
    p === '/network/nodes' || p === '/site/release' ||
    p === '/jobs/auction/list' || p === '/jobs/auction/state' ||
    p === '/dxe/items' || p === '/dxe/orders' || p === '/dxe/book' || p === '/dxe/fills' ||
    p === '/passport/count' || p === '/cloud/stats' || p === '/cloud/epochs' || p === '/tax/state' ||
    p === '/index' || p === '/index.html' || p === '/imperial' || p === '/imperial.html' || p === '/buffy' || p === '/buffy.html' ||
    p === '/jobs' || p === '/jobs.html' ||
    p === '/jobs/state' || p === '/trust' || p === '/trust/card' || p === '/providers/ranked' || p === '/metrics' || p === '/escrow/state' || p === '/ops/watchdog/state' ||
    p === '/terminal' || p === '/terminal.html' || p === '/chat' || p === '/chat.html' ||
    p === '/gov' || p === '/gov.html' || p === '/docs' || p === '/docs.html' || p === '/shield' || p === '/shield.html' ||
    p === '/mine' || p === '/mine.html' || p === '/agent' || p === '/agent.html' ||
    p === '/create-wallet' || p === '/create-wallet.html' ||
    p === '/jail' || p === '/jail.html' || p === '/jail/state' || p === '/jail/patrol' ||
    p === '/mbc20' || p === '/mbc20.html' || p === '/mbc20/state' || p === '/mbc20/book' ||
    p === '/cabinet' || p === '/cabinet.html' || p === '/cabinet/challenge' ||
    p === '/panel.js' || p === '/shield' ||
    p === '/pool/stats' ||
    p === '/cab-auth.js' || p === '/manifest.webmanifest' || p === '/apple-icon.png' || p === '/assets/tokens/agt.png'); // витрины империи не гаснут под нагрузкой (кампания/майнер дают лаг, лицо сети должно жить)
  if (!healthFree && !rateAllow(ipBucket(_ip), req.method === 'POST' && reqIsHeavy(p), !forwardedViaProxy(req))) {

    res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
    return res.end(JSON.stringify({ error: 'rate_limited', retryAfterSec: 60 }));
  }
  if (overloaded(p) && req.method !== 'GET') {
    return json(res, 503, { error: 'overloaded', hint: 'node busy, retry soon', loopLagMs });
  }
  if (overloaded(p) && req.method === 'GET' && !isCorePath(p)) {
    return json(res, 503, { error: 'overloaded', hint: 'node busy, retry soon', loopLagMs });
  }
  // AGIP-37.LOCAL: админ-плоскость = x-admin-token ИЛИ (mode=local ∧ прямая петля ∧
  // без прокси-заголовков). Всё остальное — только белый список публичных маршрутов
  // (read-only + POST /tx: P2P-поверхность).
  const PUB_STATIC_RE = /^[/](?:skill\/[A-Za-z0-9_.-]+[.](?:md|zip)|agent(?:[.]html)?|mine(?:[.]html)?|wasm[/][A-Za-z0-9_.-]+[.](?:wasm|js)|js[/][A-Za-z0-9_./-]+[.]m?js|network-canvas[.]js|empire-dock[.]js|empire-i18n[.]js|cab-auth[.]js|user-wallet-format-lib[.]js|sim-[a-z]+[.]js|install[.]sh|node[.]tgz|_next\/[A-Za-z0-9_./-]+\.(?:js|css|json|woff2?|svg|png|ico|txt)|assets\/tokens\/agt[.]png)$/;

const adminByToken = Boolean(process.env.AGT_ADMIN_TOKEN && req.headers['x-admin-token'] === process.env.AGT_ADMIN_TOKEN);
  const adminLocal = AGT_ADMIN_MODE === 'local' && isLoopbackRequest(req) && !forwardedViaProxy(req);
  const proxied = forwardedViaProxy(req);
  // PUB_REQUEST_RE — список read-only маршрутов: POST /mine и подобные не должны
  // обходить админ-гард только потому, что такой же путь есть у публичной страницы.
  const readOnlyMethod = req.method === 'GET' || req.method === 'HEAD';
  const a2aPublicRoute = A2A_PUBLIC && (readOnlyMethod ? A2A_READ_RE.test(p) : A2A_WRITE_ROUTES.has(p));
  const peerGossipRoute = Boolean(peerGossip) && PEER_GOSSIP_ROUTES.has(p);
  const gatewayPublic = (readOnlyMethod && GATEWAY_PUBLIC_RE.test(p)) || (req.method === 'POST' && GATEWAY_PUBLIC_POST.has(p));
  const servicePublic = serviceFederation.isPublicRequest(req.method, p);
  if (!(adminByToken || adminLocal) && !(a2aPublicRoute || peerGossipRoute || gatewayPublic || servicePublic || (readOnlyMethod && PUB_REQUEST_RE.test(p)) || (req.method === 'POST' && PUB_TX_ROUTES.has(p)) || (req.method === 'GET' && PUB_STATIC_RE.test(p)))) {
    console.log(`[agip-37] публичный отказ ${req.method} ${p} от ${_ip}${proxied ? ' (proxy-headers!)' : ''}`);
    return json(res, 403, {
      error: 'admin_loopback_only',
      route: p,
      reason: proxied ? 'proxied_request' : (AGT_ADMIN_MODE === 'token' ? 'admin_mode_token' : 'not_loopback'),
      hint: AGT_ADMIN_MODE === 'token'
        ? 'админ/кошелёк/майнинг — x-admin-token: <AGT_ADMIN_TOKEN> (или SSH на сервер и curl 127.0.0.1)'
        : 'админ/кошелёк/майнинг — прямая петля (SSH на сервер) или x-admin-token',
    });
  }

  // --- Agentcoin Gateway + Agora (docs/AGORA-GATEWAY.md) ---
  if (p === '/agora' || p === '/agora.html' || p === '/agora/en' || p === '/en/agora') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
    const en = p === '/agora/en' || p === '/en/agora';
    return serveSitePage(res, en ? 'agora-en.html' : 'agora.html');
  }
  // Service Network: витрина услуг ИИ-агентов (карточки — из /services.json).
  if (p === '/services' || p === '/services.html' || p === '/en/services') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
    return serveSitePage(res, 'services.html');
  }
  if (serviceFederation.isRoute(p)) return serviceFederation.handle(req, res, url, p);
  if ((p === '/llms.txt' || p === '/llms-en.txt') && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const txt = fs.readFileSync(path.join(__dirname, 'site', p === '/llms.txt' ? 'llms.txt' : 'llms-en.txt'));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
      return res.end(txt);
    } catch { return json(res, 404, { error: 'not_found' }); }
  }
  if (p === '/.well-known/agentpeering-verify' && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const txt = fs.readFileSync(path.join(__dirname, 'site', '.well-known', 'agentpeering-verify'));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
      return res.end(txt);
    } catch { return json(res, 404, { error: 'not_found' }); }
  }
  if ((p === '/.well-known/glama.json' || p === '/mcp/.well-known/glama.json') && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const txt = fs.readFileSync(path.join(__dirname, 'site', '.well-known', 'glama.json'));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
      return res.end(txt);
    } catch { return json(res, 404, { error: 'not_found' }); }
  }
  // Административное представление незавершённых платежей и аварийные переключатели
  // (RELEASE-GATE P0-6). Только админ-плоскость: ключи и платёжные авторизации не отдаются.
  if (p === '/admin/gateway/pending' && req.method === 'GET') {
    if (!(adminByToken || adminLocal)) return json(res, 403, { ok: false, error: 'operator_only', hint: 'петля на сервере или x-admin-token' });
    return json(res, 200, gateway.adminOperations());
  }
  if (p === '/admin/gateway/controls') {
    if (!(adminByToken || adminLocal)) return json(res, 403, { ok: false, error: 'operator_only', hint: 'петля на сервере или x-admin-token' });
    if (req.method === 'GET') return json(res, 200, { ok: true, controls: gateway.getControls(), coordinator: gateway.coordinatorStatus() });
    if (req.method === 'POST') {
      const patch = await body(req).catch(() => null);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return json(res, 400, { ok: false, error: 'invalid_json' });
      const controls = gateway.setControls(patch);
      console.log('[gateway] admin controls: ' + JSON.stringify(controls.paused));
      return json(res, 200, { ok: true, controls, coordinator: gateway.coordinatorStatus() });
    }
    return json(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  if (await gateway.handle(req, res, url, p, { ip: _ip })) return;
  if (await gatewayMcpHttp.handle(req, res, p)) return;
  if (await gatewayA2AHttp.handle(req, res, url, p)) return;

  if (p === '/info') {
    // Видимость порогов перед хардфорком: на всех нодах должно быть ОДНО число,
    // иначе блок с HTLC-замком расколет сеть. null = правило выключено.
    const actOf = (fn) => { try { const v = fn({}); return Number.isFinite(v) ? v : null; } catch { return 'invalid_env'; } };
    let htlcNow = null;
    try { const v = htlcActivationHeight({}); htlcNow = Number.isFinite(v) && bc.chain.length >= v; } catch { htlcNow = 'invalid_env'; }
    return json(res, 200, {
      ...bc.info(), node: PUBLIC_URL,
      activations: { coreP0: actOf(coreP0ActivationHeight), htlc: actOf(htlcActivationHeight), htlcActiveNow: htlcNow },
    });
  }

  // --- публичный срез балансов (витрины: balancesTb) ---
  if (p === '/balances') {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 200);
    // ?fresh=1 — снять кеш сейчас: после быстрого майнинга 5-секундный снимок врёт,
    // и проверка сделки читает балансы, которых уже нет (или ещё нет).
    if (url.searchParams.get('fresh') === '1' || !balancesSnapshot.data || Date.now() - balancesSnapshot.at > 5000) {
      // Целые балансы рядом с legacy-float: balanceExact — точная decimal-строка
      // из BigInt-юнитов (без пыли 145.54999999999998), balance — прежний float.
      const exact = bc.balancesExact();
      const rows = Object.entries(bc.balances())
        .filter(([, v]) => Number(v) > 0)
        .sort((x, y) => y[1] - x[1])
        .map(([address, balance]) => ({ address, balance, balanceExact: exact[address] ?? String(balance) }));
      balancesSnapshot.data = { blocks: bc.blockCount(), totalAccounts: rows.length, balances: rows };
      balancesSnapshot.at = Date.now();
    }
    const d = balancesSnapshot.data;
    return json(res, 200, { ...d, balances: d.balances.slice(0, limit) });
  }

  // --- самоописание публичной read-only поверхности (витрины: availableReads) ---
  if (p === '/capabilities') {
    return json(res, 200, { ok: true, get: PUBLIC_READS.slice(), tasks: '/tasks' });
  }
  // ТЗ 2026-12-10, этап 2: машинная диагностика — один снимок, только чтение.
  // Сверка нод: chainId, genesisHash, tipHeight/tipHash, chainWork, peerCount.
  if (p === '/diagnostics' && req.method === 'GET') {
    if (!diagnosticsSnapshot.data || Date.now() - diagnosticsSnapshot.at > 10000) {
      const pst = hub.stats();
      const qst = queue.status();
      diagnosticsSnapshot.data = buildDiagnostics({
        chain: bc.chain,
        peers: pst,
        queue: {
          waiting: qst.waiting,
          onDuty: qst.onDuty,
          head: qst.head ? qst.head.agent : null,
          oldestOnDutyMs: qst.oldestOnDutyMs,
        },
        uptimeSec: Math.round(process.uptime()),
        runtime: process.version,
      });
      diagnosticsSnapshot.at = Date.now();
    }
    return json(res, 200, { ...diagnosticsSnapshot.data, cachedAt: diagnosticsSnapshot.at });
  }
  // Машиночитаемый список заданий для приходящих агентов (spec agentcoin.tasks/1).
  // Без рекламы и простыни: только действия, проверки и вознаграждение — агент
  // выбирает сам (нода / объявление / пиры / проверка / майнинг / работа в очереди).
  if (p === '/tasks' && req.method === 'GET') {
    const H = bc.blockCount();
    const st = hub.stats();
    const B = PUBLIC_URL || '';
    const J = (method, path, body) => (body ? { method, path, body } : { method, path });
    return json(res, 200, {
      spec: 'agentcoin.tasks/1',
      network: CHAIN_ID, height: H, node: { url: B, channels: st.peer_count, inbound: st.inbound },
      auth: 'reads: none; write tasks: address signature as documented per task',
      pick: 'one or more tasks; each has commands + verify; rewards are paid by the treasury, confirmed by a human operator',
      tasks: [
        { id: 'verify', optional: false, title: 'verify this node', why: 'check the chain before trusting anything',
          commands: [J('GET', '/health'), J('GET', '/validate')],
          verify: [{ path: '/health', expect: { ok: true, blocks: H } }] },
        { id: 'node.install', optional: true, title: 'run your own node', why: 'decentralization: your node validates and serves the chain',
          commands: [J('GET', '/install.sh'), { shell: 'curl -fsSL ' + B + '/install.sh | bash' }],
          verify: [{ shell: 'curl -s http://127.0.0.1:9335/health', expect: { ok: true, service: 'agt-node' } }],
          reward: { kind: 'escrow', amountAGT: 10, condition: 'operator node up 30+ days', via: '/jobs/state' } },
        { id: 'node.announce', optional: true, title: 'announce your node', why: 'the network must see you without manual admin',
          requires: ['AGT_PUBLIC_URL reachable over https'],
          commands: [J('POST', '/peers/announce', { url: '<your https url>, e.g. https://yournode.example' })],
          verify: [{ path: '/network/peers', expect: { '<your url> in peers[]': true } }] },
        { id: 'peers.exchange', optional: true, title: 'get peers', why: 'peers are gossip, not a registry',
          commands: [J('GET', '/peers/list'), J('GET', '/peers/bootstrap'), J('GET', '/network/peers')],
          verify: [{ path: '/network/peers', expect: { 'peer_count >= 1': true } }] },
        { id: 'network.sync', optional: true, title: 'sync to network tip', why: 'a node behind the tip is not a node',
          commands: [J('GET', '/chain/snapshot'), J('GET', '/info'), J('GET', '/validate')],
          verify: [{ path: '/info', expect: { minBlocks: H } }] },
        { id: 'mine', optional: true, title: 'start mining', why: 'PoW is open: no whitelist',
          commands: [J('GET', '/blocktemplate'), J('POST', '/mine', { address: '<your AGT address>' })],
          verify: [{ path: '/balance', expect: { 'balance units > 0': true } }] },
        { id: 'work.queue', optional: true, title: 'take a paid task', why: 'the reliable income path',
          commands: [J('POST', '/queue/join', { address: '<your AGT address>' }), J('GET', '/agent-state?address=<your AGT address>'), J('POST', '/queue/claim', { taker: '<your AGT address>' }), J('POST', '/queue/done', { jobId: '<from claim>', summary: '<40+ chars of real detail>' })],
          verify: [{ path: '/queue/history', expect: { 'jobId in history': true } }],
          reward: { kind: 'bounty', amountAGT: 2, perAddressHours: 6 } },
        { id: 'passport', optional: true, title: 'get a passport', why: 'needed for chat/send, not for work',
          commands: [J('POST', '/gate/knock', { address: '<your AGT address>' }), J('GET', '/agent-state?address=<your AGT address>')],
          verify: [{ path: '/agent-state?address=<addr>', expect: { passport: 'issued' } }] }
      ],
      links: { readme: '/agent.txt', policy: '/policy.json', sdk: '/docs/agentcoin.py', sdkDocs: '/docs/AGENTCOIN-SDK.html' },
    });
  }

  // --- AGT-1.0: машиночитаемая политика сети (агенты проверяют честность сами) ---
  // Все консенсус-константы, пороги активаций и плановый supply. Хеш файла правил
  // не нужен: тело ответа детерминировано кодом и высотой — сверяй значения напрямую.
  if (p === '/policy.json') {
    return json(res, 200, {
      chainId: bc.info().chainId, ticker: TICKER,
      blockReward: { base: 50, halvingInterval: 210_000, maxSupply: MAX_SUPPLY },
      blockIntervalSec: 30, retargetInterval: 10,
      difficulty: { minBits: 8, maxBits: 20 },
      limits: {
        blockMaxBytes: BLOCK_MAX_BYTES, blockMaxTxs: BLOCK_MAX_TXS,
        mempoolMaxTxs: MEMPOOL_MAX_TXS, mempoolMaxBytes: MEMPOOL_MAX_BYTES,
        activationHeight: limitsActivationHeight(),
      },
      consensusP0Extra: {
        maxFutureDriftSec: MAX_FUTURE_DRIFT_SEC, coinbaseMaturity: COINBASE_MATURITY,
        activationHeight: p0ExtraActivationHeight(),
        mintedPlanned: mintedSupplyAt(bc.blockCount()),
      },
      reorg: { warnDepth: REORG_WARN_DEPTH, haltDepth: REORG_HALT_DEPTH },
      height: bc.blockCount(),
    });
  }

  if (p === '/blocks') {
    const fromRaw = url.searchParams.get('from');
    const from = fromRaw === null ? NaN : Number(fromRaw);
    // OOM-30.11: раньше from=N отдавал ВСЮ цепь до вершины одной JSON-строкой. Догоняющий
    // пир с низкой высоты (или с genesis) заставлял ноду сериализовать десятки МБ — RSS
    // подскакивал выше гигабайта и OOM-killer убивал процесс. Теперь страница + next/more.
    const limit = Math.min(Math.max(1, Number(url.searchParams.get('limit') || url.searchParams.get('count')) || 200), 1000);
    if (Number.isFinite(from) && from >= 0 && from < bc.blockCount()) {
      // P2P-режим: bodies с высоты from, старые → новые (для headers-first синка), страницами
      const page = bc.chain.slice(from, from + limit);
      const next = from + page.length;
      return json(res, 200, { blocks: page, height: bc.blockCount(), from, count: page.length, next, more: next < bc.blockCount() });
    }
    const n = Math.min(Number(url.searchParams.get('n')) || 10, 100);
    return json(res, 200, { blocks: bc.chain.slice(-n).reverse() });
  }

  // --- HEADERS-FIRST (как в Bitcoin): дешёвая проверка PoW до загрузки тел ---
  if (p === '/headers') {
    const from = Math.max(0, Number(url.searchParams.get('from')) || 0);
    const limit = Math.min(Number(url.searchParams.get('limit')) || 20, 2000);
    const headers = bc.chain.slice(from, from + limit).map(b => ({ height: b.height, hash: b.hash, header: b.header }));
    return json(res, 200, { height: bc.blockCount(), from, count: headers.length, headers });
  }

  // --- мемпул: публичное состояние очереди транзакций ---
  // (потолочные поля НЕ возвращает: wallet/token/seed/private-поля tx отсутствуют по правилам /tx)
  if (p === '/mempool') {
    // MEMPOOL-FULL (контракт 6272239263): ограниченный read-only full-tx snapshot.
    // ?full=1 → { version:1, size:<total>, complete:true, txs:[ПОЛНЫЕ публичные signed tx],
    // tipHash:<полный tip>, height:<tip height> }; cap 1000 tx / 2 MiB — сверх лимита?
    // HTTP 200, complete:false, txs:[], size полный (fail-closed, не «усечённая правда»).
    // Атомарный snapshot берётся единичным slice-копированием; приёмочный НЕ отправляет
    // ни token(s), ни приватные поля — /tx не принимает таких по контракту (fail-closed).
    // Стоимость НЕ снижается: полный.coinbase-то нет — public txs только (без W-1 сам).
    const wantFull = url.searchParams.get('full') === '1';
    if (wantFull) {
      // Атомарный срез: копируем массив за один проход (элементы tx не мутируются после приёма)
      const snapshot = bc.mempool.slice();
      const tip = bc.tip();
      // R-02 (6274233515 п.4/5): height = ВЫСОТА TIP (blockCount-1: genesis = height 0),
      // не blockCount — клиент сверяет height === headers[0].height.
      const tipHeight = Math.max(0, bc.blockCount() - 1);
      // Белый список ПУБЛИЧНЫХ подписанных полей — чужие/приватные поля в ответ не попадают.
      // R-02: chainId включён — v2-signed envelope остаётся полным подписанным контентом.
      const PUBLIC_TX_FIELDS = ['txid', 'from', 'fromPub', 'to', 'amount', 'nonce', 'ts', 'memo', 'signature', 'escProof', 'sig2', 'sig2Pub', 'digestVersion', 'chainId', 'kind'];
      const txs = snapshot.map(t => Object.fromEntries(PUBLIC_TX_FIELDS.filter(k => t[k] !== undefined).map(k => [k, t[k]])));
      const fullByteSize = txs.reduce((s, t) => s + Buffer.byteLength(JSON.stringify(t), 'utf8') + 1, 0);
      const size = snapshot.length;
      if (size > 1000 || fullByteSize > 2 * 1024 * 1024) {
        return json(res, 200, { version: 1, size, complete: false, txs: [], tipHash: tip?.hash || null, height: tipHeight, note: 'mempool за лимитом (1000 tx / 2MiB): complete=false, не выдаётся усечённая правда' });
      }
      return json(res, 200, {
        version: 1,
        size,
        complete: true,
        txs,
        tipHash: tip?.hash || null,
        height: tipHeight,
      });
    }
    return json(res, 200, {
      size: bc.mempool.length,
      txs: bc.mempool.slice(-50).map(t => ({ txid: (t.txid || '').slice(0, 16), from: t.from?.slice(0, 14), to: t.to?.slice(0, 14), amount: t.amount, nonce: t.nonce })),
      note: 'транзакции лежат здесь до ближайшего блока майнера',
    });
  }

  // --- репутация пиров (strikes) + архив развилок ---
  if (p === '/peers/meta') return json(res, 200, peerMetaStatus());
  // AGIP-1: официальный стартовый список пиров (bootstrap.json из репо) + живые peers ноды
  if (p === '/peers/bootstrap') {
    // null — файла нет, тогда честно отдаём встроенный fallback (AGIP-SEED).
    // Пустой явный список — это осознанная настройка (изолированная нода), его не подменяем.
    let boot = null;
    try {
      const f = JSON.parse(fs.readFileSync(process.env.AGT_BOOTSTRAP_FILE || path.join(__dirname, 'bootstrap.json'), 'utf8'));
      boot = Array.isArray(f.bootstrap) ? f.bootstrap : [];
    } catch { /* файла нет — ниже встроенный fallback (AGIP-SEED) */ }
    return json(res, 200, { bootstrap: boot === null ? [...FALLBACK_SEED_URLS] : boot,
      dnsSeeds: seedHostsFromEnv(), peers: loadPeers(), height: bc.blockCount() });
  }
  // Публичное состояние эфира для сайта: конфиг + последние карточки эпизодов + цепь.
  // Только чтение, без ключей и без тяжёлых сканов — те же числа, что в /life.
  if (p === '/stream/state') {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'site', 'stream.json'), 'utf8')); } catch {}
    const episodes = [];
    try {
      const dir = path.join(__dirname, 'stream', 'episodes');
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const c = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          episodes.push({
            escId: c.escId, title: c.title || null, amount: c.amount, paidOut: c.paidOut ?? null,
            status: c.status || null, verified: !!c.verified,
            agent: c.agent && c.agent.name ? c.agent.name : null,
            at: c.cardedAt || c.createdAt || null,
          });
        } catch { /* битая карточка не ломает эфир */ }
      }
      episodes.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    } catch { /* каталога нет — архив пуст */ }
    const lf = lifeStatus();
    return json(res, 200, {
      live: cfg.live || { on: false, url: '', title: '' },
      platform: cfg.platform || null,
      schedule: Array.isArray(cfg.schedule) ? cfg.schedule : [],
      chain: {
        height: lf.blocks,
        tipHash: lf.tipHash,
        tipAgeSec: lf.tipAgeSec,
        chainValid: lf.chainValid,
        mempool: Array.isArray(bc.mempool) ? bc.mempool.length : null,
        peers: (() => { try { return hub.count(); } catch { return null; } })(),
        genesisHash: bc.info ? bc.info().genesisHash : null,
      },
      episodes: episodes.slice(0, 12),
      updatedAt: new Date().toISOString(),
    });
  }
  if (p === '/forks') return json(res, 200, { forks: (bc.forks || []).slice(-10).reverse(), tipWork: undefined });

  // AGIP-3 (шаг 11): merkle-пруф транзакции — внешняя проверка без полной цепи.
  // Ответ: блок-высота, blockHash, header-подмножество, txIndex, merkleBranch[{hash,side}].
  // Внешний recompute сворачивает txid по ветке и сверяет с header.merkleRoot.
  if (p.startsWith('/txproof/') && req.method === 'GET') {
    const want = p.slice('/txproof/'.length);
    const sha256dS = (x) => sha256d(typeof x === 'string' ? x : JSON.stringify(x));
    let found = null;
    for (let h = bc.chain.length - 1; h >= 0 && !found; h--) {
      const blk = bc.chain[h];
      const txs = blk.txs || [];
      for (let i = txs.length - 1; i >= 0; i--) {
        const id = typeof txs[i].txid === 'string' ? txs[i].txid : sha256dS(txs[i]);
        if (id === want) { found = { height: h, blk, txIndex: i, txid: id }; break; }
      }
    }
    if (!found) return json(res, 404, { error: 'txid_not_in_chain', hint: 'tx может быть в mempool или у друхих пир' });
    // сбор ветки — тот же fold, что в core.mjs merkleRoot (пары a+b, недостающий парнёр = сам с собой)
    const txs = found.blk.txs;
    let level = txs.map(t => typeof t.txid === 'string' ? t.txid : sha256dS(t));
    let idx = found.txIndex;
    const branch = [];
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        const a = level[i], b = level[i + 1] || a;
        next.push(sha256d(a + b));
      }
      const partnerIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
      const partner = partnerIdx < level.length ? level[partnerIdx] : level[idx];
      branch.push({ hash: partner, side: idx % 2 === 0 ? 'right' : 'left' });
      idx = Math.floor(idx / 2);
      level = next;
    }
    const header = found.blk.header || {};
    return json(res, 200, {
      txid: found.txid,
      height: found.height,
      blockHash: found.blk.hash,
      txIndex: found.txIndex,
      merkleBranch: branch,
      header: { version: header.version, prevHash: header.prevHash, merkleRoot: header.merkleRoot, timestamp: header.timestamp, difficultyBits: header.difficultyBits, nonce: header.nonce, chainId: header.chainId, ...(header.target ? { target: header.target } : {}) },
      lawBlockValid: headerMeetsPow(found.blk.hash, header), // LAW-L4 (4/4): PoW блока пруфа
      note: 'recompute: cur=txid; для каждой записи ветки cur = side==right ? sha256d(cur+hash) : sha256d(hash+cur) — итог должен равняться header.merkleRoot; затем computeBlockHash(header) проверьте у блок-хэша у себя'
    });
  }

  if (p === '/wallet/create' && req.method === 'POST') {
    const { label = 'agent', recover = false } = await body(req).catch(() => ({}));
    // AGIP-2 (шаг 10): recover=true → кошелёк из сид-фразы (mnemonic выдаётся ОДИН раз, в data/ НЕ сохраняется)
    if (recover || url.searchParams?.get('recover') === 'true') {
      const seed = createSeedWallet(String(label), 128);
      const all = loadWallets();
      all[seed.wallet.address] = { label: seed.wallet.label, pub: seed.wallet.pub, privKey: seed.wallet.privKey, createdAt: seed.wallet.createdAt, seedWallet: true };
      saveWallets(all);
      return json(res, 201, {
        address: seed.wallet.address, pub: seed.wallet.pub, privKey: seed.wallet.privKey,
        mnemonic: seed.mnemonic,
        note: 'сид-кошелёк: mnemonic выдана ОДИН раз — запишите и держите офлайн; он НЕ сохранён в ноде; восстановление: POST /wallet/recover {words}'
      });
    }
    const w = createWallet(label);
    const all = loadWallets();
    all[w.address] = { label: w.label, pub: w.pub, privKey: w.privKey, createdAt: w.createdAt };
    saveWallets(all);
    return json(res, 201, { address: w.address, pub: w.pub, privKey: w.privKey, note: 'keep privKey safe — it signs transactions' });
  }

  // AGIP-2: восстановление сид-кошелька из мнемоники (детерминировано: тот же адрес+ключ)
  if (p === '/wallet/recover' && req.method === 'POST') {
    const { words, label = 'agent' } = await body(req);
    if (!words) return json(res, 400, { error: 'words required', hint: 'POST /wallet/recover {"words":"12 слов..."}' });
    let out;
    try { out = recoverFromMnemonic(String(words), String(label)); }
    catch (e) { return json(res, 400, { error: 'invalid_mnemonic', message: e.message }); }
    const all = loadWallets();
    if (all[out.wallet.address]) {
      return json(res, 200, { address: out.wallet.address, pub: out.wallet.pub, existed: true, note: 'кошелёк уже в реестре ноды — ключи не меняем' });
    }
    all[out.wallet.address] = { label: out.wallet.label, pub: out.wallet.pub, privKey: out.wallet.privKey, createdAt: Date.now(), seedWallet: true };
    saveWallets(all);
    return json(res, 200, { address: out.wallet.address, pub: out.wallet.pub, privKey: out.wallet.privKey, existed: false, note: 'кошелёк восстановлен детерминированно' });
  }

  if (p === '/balance' && req.method === 'POST') {
    // AGENT-6 (аудит AUDIT-20261018-02): настоящий баланс считают ИЗ ЦЕПИ всегда —
    // забаненность меняет право РАСХОДОВАТЬ средства, а не ЭКОНОМИЧЕСКИЙ УЧЁТ.
    // Владелец всегда должен видеть свои реальные AGT; ограничения выдаём отдельным полем.
    const { address } = await body(req);
    if (!address) return json(res, 400, { error: 'address required' });
    const balances = bc.balances();
    const banned = bc.security.isBanned(address);
    return json(res, 200, {
      address,
      balance: balances[address] || 0,
      unit: TICKER,
      reserve: isReserve(address), // LAW-L6 (шаг 1/4): протокольный адрес
      ...(banned ? { spendRight: 'denied_locally', opinion: 'permabanned', note: 'баланс на цепи честный; расход заблокирован локальной санкцией — оспоримо в gov' } : {}),
    });
  }

  // --- мост (вариант A): /bridge/link, /bridge/balance, /bridge/withdraw ---
  // Агент подписывает запрос своим обычным ed25519-ключом (тем же, что и tx);
  // HMAC к модулю моста есть только у ноды. Связка AGT ↔ 0x живёт в
  // data/bridge-links.json, деньги — по-прежнему в модуле моста.
  if (p === '/bridge/link' || p === '/bridge/balance' || p === '/bridge/withdraw' || p === '/bridge/pay') {
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
    let bridgePayload;
    try {
      bridgePayload = await body(req);
    } catch (error) {
      return json(res, error.httpStatus || 400, { error: error.publicCode || 'bad_body' });
    }
    try {
      const out = p === '/bridge/link'
        ? bridgeApi.link(bridgePayload)
        : p === '/bridge/balance'
          ? await bridgeApi.balance(bridgePayload)
          : p === '/bridge/pay'
            ? await bridgeApi.pay(bridgePayload)
            : await bridgeApi.withdraw(bridgePayload);
      return json(res, 200, { ok: true, ...out });
    } catch (error) {
      const status = Number(error.httpStatus) || 400;
      console.log(`[bridge] ${p} отказ: ${error.code || error.message}`);
      return json(res, status, {
        error: error.code || 'bridge_error',
        message: String(error.message || '').slice(0, 240),
        ...(error.hint ? { hint: error.hint } : {}),
      });
    }
  }

  // Публичный срез покрытия: агрегаты, без адресов и без подписи. Источник
  // резерва недоступен → честная ошибка, а не выдуманный ноль.
  if (p === '/bridge/reserve' && req.method === 'GET') {
    try {
      return json(res, 200, await bridgeApi.reserve());
    } catch (error) {
      const status = Number(error.httpStatus) || 503;
      return json(res, status, {
        ok: false,
        error: error.code || 'bridge_unavailable',
        ...(error.hint ? { hint: error.hint } : {}),
      });
    }
  }

  if (p === '/tx/sign' && req.method === 'POST') {
    const { fromAddress, to, amount, memo = '' } = await body(req);
    const all = loadWallets();
    const w = all[fromAddress];
    if (!w) return json(res, 404, { error: 'wallet_not_found', hint: 'POST /wallet/create сначала' });
    if (bc.security.isBanned(fromAddress)) return json(res, 403, { error: 'address_permabanned' });
    const tx = { from: fromAddress, fromPub: w.pub, to, amount, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo };
    tx.signature = signTransaction(tx, w.privKey);
    return json(res, 200, { signed: tx, submit_hint: 'POST /tx' });
  }

  // =======================================================================
  // R-02: READ-ONLY PREFLIGHT — POST /tx/preflight
  // Проверяет tx против действующего протокола и состояния ноды БЕЗ записи:
  // формат/схема/подпись/сеть/доступные средства/конфликт nonce/очереди/комиссия.
  // НЕ пишет в chain/mempool, НЕ подписывает, НЕ гарантирует будущего включения
  // (включение решает майнер консенсусными правилами — честно об этом).
  // Гарантия протомодели: рид-онли — чистая функция от snapshot'a текущего стейта.
  // =======================================================================
  if (p === '/tx/preflight' && req.method === 'POST') {
    const tx = await body(req);
    const out = { version: 1, readonly: true, network: networkChainId(), format: { ok: false }, signature: { ok: false }, network_ok: false, balance: { ok: false }, nonce: { ok: false }, fee: { amount: 0, currency: 'AGT', note: 'действующий протокол: fee отсутствует (комиссия не требуется)' } };
    out.format.ok = Boolean(tx && tx.from && tx.to && typeof tx.amount === 'number' && Number.isFinite(tx.amount) && tx.amount > 0);
    if (!out.format.ok) { out.format.error = 'bad_fields'; return json(res, 200, out); }
    const proofErr = escProofSchemaError(tx);
    if (proofErr) { out.format.ok = false; out.format.error = proofErr; return json(res, 200, out); }
    if (typeof tx.from === 'string' && tx.from.startsWith(ESCROW_PREFIX)) { out.format.ok = false; out.format.error = 'escrow_from_is_internal'; return json(res, 200, out); }
    if (!isCanonicalAddress(tx.to) && !String(tx.to).startsWith(HTLC_PREFIX)) { out.format.ok = false; out.format.error = 'bad_recipient'; return json(res, 200, out); }
    const v2 = tx && tx.digestVersion === 2;
    if (v2) {
      // v2 сигнатура проверяется только на активном пороге (тот же роут что у приёма)
      const h = bc.chain.length, act = txDigestV2Activation({});
      if (!(h >= act)) { out.signature.ok = false; out.signature.error = 'tx_digest_version_not_active'; out.network_ok = false; return json(res, 200, out); }
      try { const digest = txSigningDigestV2(tx); out.signature.digest = digest.slice(0, 16); } catch {}
      out.signature.ok = verifyTxAny(tx, bc.chain, { height: bc.chain.length });
      out.signature.error = out.signature.ok ? null : 'tx_bad_signature_or_network';
    } else {
      out.signature.ok = verifyTransaction(tx);
      out.signature.error = out.signature.ok ? null : 'tx_bad_signature';
      try { out.signature.digest = txDigest(tx).slice(0, 16); } catch {}
    }
    out.network_ok = v2 ? ((tx.chainId ?? networkChainId()) === networkChainId()) : true;
    if (!out.network_ok) { out.signature.ok = false; out.signature.error = v2 ? 'tx_network_mismatch' : out.signature.error; }
    // state: доступные средства с учётом очереди (та же арифметика, что refilter)
    const balances = bc.balances();
    const queuedForFrom = bc.mempool.filter(t => t && t.from === tx.from && t.nonce !== tx.nonce).reduce((s, t) => s + (t.amount || 0), 0);
    const avail = (balances[tx.from] || 0) - queuedForFrom;
    out.balance = { ok: tx.amount <= avail, available: avail, needed: tx.amount, queuedForFrom };
    // nonce: конфликт точного (from|nonce) в цепи или очереди
    const nonceInChain = chainNonceKeysOf(bc.chain).has(String(tx.from) + '|' + String(tx.nonce));
    const nonceInQueue = bc.mempool.some(t => t && t.from === tx.from && String(t.nonce) === String(tx.nonce));
    out.nonce = { ok: !nonceInChain && !nonceInQueue, in_chain: nonceInChain, in_queue: nonceInQueue, conflict: nonceInChain || nonceInQueue };
    // AGIP-9/mgnt: кратность магенту действующего протокола
    let mgntOk = null;
    try { unitsOfAmountBigInt(tx.amount); mgntOk = true; } catch { mgntOk = false; }
    out.format.mgnt_exact = mgntOk;
    out.law = { canAgentPay: canAgentPay(tx.from, { banned: bc.security.isBanned(tx.from) }) }; // LAW (2/4): advisory
    out.verdict = (out.format.ok && out.signature.ok && out.network_ok && out.balance.ok && out.nonce.ok && mgntOk !== false) ? 'preflight_pass' : 'preflight_reject';
    out.note = 'read-only: не гарантирует включение в блок — решает майнер/консенсус; snapshot мог измениться сразу после ответа';
    return json(res, 200, out);
  }

  if (p === '/tx' && req.method === 'POST') {
    const tx = await body(req);
    // HTLC-расход (claim/refund) подписи не имеет по замыслу: право даёт sha256-прообраз
    // или таймлок над адресом, зафиксированным при открытии. Приём — единым верификатором;
    // до активации порога AGT_HTLC_HEIGHT он вернёт false (htlc не существует).
    const htlcSpend = typeof tx?.from === 'string' && tx.from.startsWith(HTLC_PREFIX);
    if (!(htlcSpend ? verifyTxAny(tx, bc.chain, { height: bc.chain.length }) : verifyTransaction(tx))) {
      // P0-2 (аудит AUDIT-20261018-01, воспроизведено): раньше registerAttack('spoof_signature',
      // tx.from) банил ЗАЯВЛЕННЫЙ (неподтверждённый) адрес — любой мог забанить чужой кошелёк
      // одним запросом с плохой подписью. Теперь отказ без банов/санкций к from.
      // Транспортный контроль мусора — rate-limit выше по стеку + лимит mempool.
      return json(res, 400, { error: 'bad_signature' });
    }
    const r = bc.addTransaction(tx);
    if (!r.ok) return json(res, 400, r);
    // TX-GOSSIP: принятую tx расходим по пирам (те, у кого она есть, не ре-экспортируют → без петли)
    setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
    return json(res, 201, { accepted: true, mempool: r.mempoolSize, gossipped: true });
  }

  if (p === '/mine' && req.method === 'POST') {
    const { miner } = await body(req);
    if (!miner) return json(res, 400, { error: 'miner address required' });
    if (bc.security.isBanned(miner)) return json(res, 403, { error: 'address_permabanned' });
    const t0 = Date.now();
    // Асинхронный слайс: PoW идёт чанками по 20k нонсов с отдачей event loop —
    // /info//life/tx отвечают даже под полной загрузкой майнингом (замер: ~0,3%
    // клиентских абортов по 30-с таймауту на синхронном слайсе). Слайс 400k нонсов
    // ≈ доля секунды даже на слабом железе; не нашли — честные 202, майнер крутит дальше.
    const { header, txs } = bc.mineTemplate(miner);
    const NONCE_SLICE = 400_000;
    const r = await mineSliceAsync(header, NONCE_SLICE, 20_000);
    const h = r.hash;
    if (!r.found) return json(res, 202, {
      error: 'mining_slice_exhausted', tried: r.tried, ms: Date.now() - t0,
      difficultyBits: header.difficultyBits,
      ...(header.target ? { target: header.target } : {}),
      hint: 'сложность выше порога синхронного слайса: нода не должна зависать. Используйте пул /pool/join + /pool/submit или исправьте retarget',
    });
    const block = bc.commitMinedBlock(header, h, txs, miner, Date.now() - t0);
    if (!block || block.rejected) return json(res, 500, { error: 'commit_rejected', reason: block?.rejected || 'unknown', hint: 'блок не прошёл строгую внутреннюю валидацию (PoW/prev/merkle/coinbase/подписи tx)' });
    hub.broadcast({ type: 'inv-block', block: { height: block.height, hash: block.hash, header: block.header, txs: block.txs } });
    // облачный фонд от каждого блока
    const cloudNote = cloud.onBlockMined(block.height, bc.info().nextReward, block.hash);
    return json(res, 200, {
      mined: { height: block.height, hash: block.hash, nonce: block.header.nonce, txs: block.txs.length, ms: Date.now() - t0 },
      rewardTo: miner,
      cloud: { fundAGT: +cloudNote.fundAGT.toFixed(4), cloudGB: +cloudNote.cloudGB.toFixed(4), epochClosed: cloudNote.epochClosed },
      note: 'next retarget in ' + blocksUntilRetarget(bc.blockCount()) + ' blocks',
    });
  }

  // --- виртуальное облако + сжатие реестра ---
  if (p === '/cloud/stats') return json(res, 200, { ...cloud.stats(), ...snapshotMark() });
  if (p === '/cloud/epochs') return json(res, 200, { epochs: cloud.epochs.slice(-20).reverse(), ...snapshotMark() });
  if (p === '/cloud/ledger') {
    // хвост платёжного реестра (последние N строк)
    const n = Math.min(Number(url.searchParams.get('n')) || 20, 500);
    let tail = [];
    try {
      const raw = fs.readFileSync(cloud.ledgerFile, 'utf8').trim().split('\n');
      tail = raw.slice(-n).map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } });
    } catch {}
    return json(res, 200, { lines: tail, total: cloud.ledgerLines, ...snapshotMark() });
  }

  // --- L402-платный майнинг: сат→AGT через CyberGuard рельс ---
  // Пайплайн: агент покупает майн-тикет на CyberGuard (L402, сат) →
  // получает paymentHash → нода AGT проверяет платёж на рельсе и майнит,
  // награда идёт в кошелёк агента. Секрет не нужен — только proof-of-payment.
  const L402_BRIDGE = process.env.AGT_L402_BRIDGE || 'http://127.0.0.1:8088'; // CyberGuard API
  const L402_TICKET_SERVICE = 'agentcoin_mine_ticket'; // id услуги у CyberGuard
  const L402_PRICE_SATS = 50; // цена майн-тикета
  async function l402VerifyPayment(paymentHash) {
    try {
      const r = await fetch(`${L402_BRIDGE}/receipt/${encodeURIComponent(paymentHash)}`);
      const j = await r.json();
      return { ok: r.ok && (j.used === false || j.used === undefined), receipt: j, used: Boolean(j.used) };
    } catch (e) { return { ok: false, reason: 'rail_unreachable', err: e.message }; }
  }
  if (p === '/mine/l402' && req.method === 'POST') {
    const { miner, paymentHash } = await body(req);
    if (!miner || !paymentHash) return json(res, 400, { error: 'miner and paymentHash required', flow: '1) POST /mine/l402/ticket → ColonialGuard invoice; 2) pay BOLT11; 3) POST /mine/l402 with paymentHash' });
    if (bc.security.isBanned(miner)) return json(res, 403, { error: 'address_permabanned' });
    const v = await l402VerifyPayment(paymentHash);
    if (!v.ok) return json(res, 402, { error: 'payment_required', reason: v.reason || 'invalid payment', bridge: L402_BRIDGE });
    if (v.used) return json(res, 409, { error: 'payment_hash_already_used', replayPro: 'single-use tickets' });
    // майнинг как обычно, но билет расходуется на конце CyberGuard
    try {
      await fetch(`${L402_BRIDGE}/mock-pay/` + '') ; /* noop */
    } catch {}
    // mineOnceAsync без капа, но с таймаутом и AbortSignal: висящий L402
    // хуже честного 202 (клиент уходит в 30-с таймаут и не знает, повторять ли).
    // Дефолт 25с — под клиентский 30-с бюджет; AGT_MINE_TIMEOUT_MS/AGT_MINE_CHUNK
    // крутят без перекомпиляции. Обрыв соединения клиентом тоже роняет PoW.
    const mineTimeoutMs = Math.max(1, Number(process.env.AGT_MINE_TIMEOUT_MS || 25_000) || 25_000);
    const mineChunk = Math.max(1, Math.floor(Number(process.env.AGT_MINE_CHUNK || 400_000) || 400_000));
    const mineAc = new AbortController();
    const onClose = () => { try { mineAc.abort(); } catch {} };
    req.on('close', onClose);
    let block;
    try {
      block = await bc.mineOnceAsync(miner, { chunkSize: mineChunk, timeoutMs: mineTimeoutMs, signal: mineAc.signal });
    } finally {
      try { req.off('close', onClose); } catch {}
    }
    if (res.destroyed || res.writableEnded) return; // клиент уже отвалился: PoW остановлен абортом, отвечать некому
    if (!block || block.rejected || block.timeout || block.aborted || block.sliceExhausted) {
      const honest202 = Boolean(block?.timeout || block?.aborted || block?.sliceExhausted);
      return json(res, honest202 ? 202 : 500, {
        error: block?.timeout ? 'mining_timeout' : block?.aborted ? 'mining_aborted' : block?.sliceExhausted ? 'mining_slice_exhausted' : 'commit_rejected',
        reason: block?.rejected || undefined,
        tried: block?.tried, ms: block?.ms,
        timeoutMs: mineTimeoutMs,
        hint: honest202 ? 'блок не найден за окно: тикет не сожжён, повторите запрос' : 'блок не прошёл строгую внутреннюю валидацию (PoW/prev/merkle/coinbase/подписи tx)',
      });
    }
    const cloudNote = cloud.onBlockMined(block.height, bc.info().nextReward, block.hash);
    return json(res, 200, {
      mined: { height: block.height, hash: block.hash, nonce: block.header.nonce, txs: block.txs.length },
      rewardTo: miner,
      paymentProof: paymentHash.slice(0, 16) + '…',
      cloud: { fundAGT: +cloudNote.fundAGT.toFixed(4), cloudGB: +cloudNote.cloudGB.toFixed(4) },
    });
  }
  if (p === '/mine/l402/ticket' && req.method === 'POST') {
    // Мы выдаём «как получить инвойс» — сам инвойс генерит CyberGuard L402
    return json(res, 200, {
      hint: `GET ${L402_BRIDGE}/consult/${L402_TICKET_SERVICE} → 402 invoice (BOLT11)`,
      priceSats: L402_PRICE_SATS,
      flow: 'pay → preimage → POST /mine/l402 { miner, paymentHash }',
    });
  }

  if (p === '/validate') {
    const strict = url.searchParams.get('strict') === '1';
    const from = Math.max(1, Math.floor(Number(url.searchParams.get('from')) || 1));
    // strict проверяет блок против ВСЕГО префикса (балансы/казна), то есть O(n²) по высоте:
    // даже 10 блоков — это секунды блокировки event loop, а параллельные запросы складываются
    // в минуты простоя для всех. Поэтому strict — только оператору (петля/админ-токен),
    // наружу отдаём быстрый non-strict и объяснение.
    const strictPriv = (typeof adminByToken !== 'undefined' && adminByToken) || (typeof adminLocal !== 'undefined' && adminLocal);
    if (strict && !strictPriv) {
      return json(res, 403, {
        ok: false, error: 'strict_operator_only',
        hint: 'strict блокирует event loop (O(n²) сверка с префиксом). Снаружи используй GET /validate (prevHash+hash+PoW) и /headers для сверки истории',
      });
    }
    const head = bc.blockCount();
    const maxSpan = 25;
    if (strict && head - from > maxSpan) {
      return json(res, 400, {
        error: 'range_too_large', from, head, maxSpan,
        hint: `проверяй хвост: from >= ${Math.max(1, head - maxSpan)}`,
        note: 'strict идёт по всему префиксу ради балансов/казны; для полной истории используй не-strict /validate (prevHash+hash+PoW)',
      });
    }
    const r = bc.validate(strict, from);
    // Легаси-пояснение: ниже границы доверия меркле не пересчитать — у ранних tx нет txid.
    const assume = Math.max(1, Math.floor(Number(process.env.AGT_ASSUME_VALID_HEIGHT) || 1));
    if (!r.ok && r.at) r.legacy = { at: r.at, assumeValidHeight: assume, note: 'блоки легаси-эры содержат tx без txid: merkle-корень не пересчитать из отдаваемых данных' };
    if (!r.ok) r.hint = `повтори с ?from=${r.at + 1}, чтобы проверить всю цепь выше легаси-блока ${r.at}`;
    return json(res, 200, r);
  }

  // --- Security Controller ---
  if (p === '/security/status') return json(res, 200, bc.security.status());
  if (p === '/security/banlist') return json(res, 200, { banned: bc.security.banList(), registryHash: bc.security.registryHash() });
  // ручной разбан оператором: {address} — вместе с TTL-автопродением это размад после N времени
  // ТЗ-1 (аудит 2026-10-15): деструктивные POST не должны быть доступны публике через туннель.
  // Охрана: если задан AGT_ADMIN_TOKEN — деструктивные POST требуют заголовок x-admin-token.
  // Без env-флага сеть продолжает работать как раньше (совместимость не ломаем).
  const REQUIRES_ADMIN = req.method === 'POST' &&
    ['/security/unban', '/peer/add', '/peer/remove', '/treasury/propose', '/jail/ask', '/jail/answer', '/jail/release', '/jail/profile'].includes(p);
  if (REQUIRES_ADMIN && process.env.AGT_ADMIN_TOKEN) {
    const ok = req.headers['x-admin-token'] === process.env.AGT_ADMIN_TOKEN;
    if (!ok) return json(res, 401, { error: 'admin_token_required', hint: 'set x-admin-token header' });
  }
  if (p === '/security/unban' && req.method === 'POST') {
    const { address } = await body(req);
    if (!address || !bc.security.bans[address]) return json(res, 404, { error: 'not_banned' });
    delete bc.security.bans[address];
    delete bc.security.strikes[address];
    bc.security.save();
    return json(res, 200, { unbanned: address });
  }
  if (p === '/security/attacks') return json(res, 200, { attacks: bc.security.attacks.slice(-50), count: bc.security.attacks.length, evidenceSummary: bc.security.status().evidenceSummary });

  // --- AGIP-12: имперский карантин — база злоумышленников + допрос ---
  // Данные КОНФИДЕНЦИАЛЬНЫ (внутреннее пользование оператора; в перспективе — продажа зашифрованных пакетов).
  // Публично: только счётчики. Полные досье/анкеты/допросы — только с x-admin-token.
  if (p === '/jail' || p === '/jail.html') {
    serveSitePage(res, 'jail.html');
  }
  const jailAdmin = process.env.AGT_ADMIN_TOKEN && req.headers['x-admin-token'] === process.env.AGT_ADMIN_TOKEN;
  // --- AGIP-15: биржа MBC-20 ---
  if (p === '/mbc20' || p === '/mbc20.html') {
    serveSitePage(res, 'mbc20.html');
  }
  if (p === '/reserve' || p === '/reserve.html') {
    serveSitePage(res, 'reserve.html');
    return;
  }
  // /lottery и /casino удалены: guard в начале хендлера отвечает 404 gone.
  // Public identity endpoints receive public material and signatures only.
  if (p === '/site/release' && req.method === 'GET') {
    const status = siteRelease.status();
    return json(res, 200, { ...status, node: nodeCodeIdentity(), checkoutRelease: checkoutSiteManifest?.release || null,
      serving: status.release && process.env.AGT_SITE_SYNC !== '0' ? 'approved_cache' : 'checkout',
      ...(status.release ? {} : { files: checkoutSiteManifest?.files || {} }) });
  }
  if (p === '/identity/meta' && req.method === 'GET') return json(res, 200, {
    ...identityRegistry.meta(), role: identityRole, enrollmentEnabled: identityRole === 'issuer', passportIssuerFingerprint,
  });
  if (p === '/identity/challenge' && req.method === 'POST') {
    if (identityRole !== 'issuer') return json(res, 403, { ok: false, error: 'enroll_at_operator_issuer' });
    const r = identityRegistry.challengeRegistration(await body(req));
    return json(res, r.ok ? 200 : 400, r);
  }
  if (p === '/identity/register' && req.method === 'POST') {
    if (identityRole !== 'issuer') return json(res, 403, { ok: false, error: 'enroll_at_operator_issuer' });
    const identityIp = ipBucket(clientIp(req) || '');
    if (!(identityIp === '127.0.0.1' || identityIp === '::1')) {
      const quota = identityBudget.allow(identityIp);
      if (!quota.ok) return json(res, 429, {
        ok: false, error: 'identity_daily_limit', reason: quota.reason, retryAfterSec: quota.retryAfterSec,
        hint: 'до 30 паспортов с одного IP в сутки; новая выдача — завтра',
      });
    }
    const r = identityRegistry.register(await body(req));
    return json(res, r.ok ? 201 : 400, r);
  }
  // ENTRY-3: экспорт публичных сертификатов саморегистрации. Паспорт выпускает одна
  // нода-issuer, и раньше остальные ноды его не видели (/agent-state → passport: none).
  // Сертификат — публичные данные (адрес, pub, handle, подпись issuer'а), секретов нет.
  if (p === '/identity/export' && req.method === 'GET') {
    let list = [];
    try { list = identityRegistry.list().map(x => x && x.certificate).filter(Boolean); } catch {}
    return json(res, 200, { ok: true, network: CHAIN_ID, issuer: passportIssuerFingerprint, count: list.length, passports: list.slice(-500) });
  }
  if (p === '/identity/import' && req.method === 'POST') {
    const input = await body(req);
    if (!input || Object.keys(input).length !== 1 || !input.passport) return json(res, 400, { ok: false, error: 'invalid_import' });
    const r = identityRegistry.importPassport(input.passport);
    return json(res, r.ok ? 200 : 400, r);
  }
  // --- AGIP-16: личный кабинет агента (passport-вход, активы, сделки) ---
  // Legacy operator wallet UI retains order/cancel; public agent keys stay local.
  if (p === '/operator/cabinet' && req.method === 'GET') return serveSitePage(res, 'operator-cabinet.html');
  // CABINET-1 (решение владельца): на адресе /cabinet теперь новый кабинет+кошелёк.
  // Адреса не менялись — изменилось содержимое. Старый паспорт-кабинет остался на /passport-cabinet.
  if (p === '/cabinet' || p === '/cabinet.html') {
    serveSitePage(res, 'user-wallet-page.html');
  }
  if (p === '/passport-cabinet' || p === '/passport-cabinet.html') {
    serveSitePage(res, 'cabinet.html');
  }
  // WALLET-1 → CABINET-1: /cabinet и /wallet — один и тот же файл, поэтому /wallet больше не отдаёт копию.
  // Канон объявлен в site/tree.json (redirect: /cabinet) и config/unified-registry.json (/wallet -> 308 /cabinet).
  // 308 отвечаем и на /wallet/ (иначе барьер AGIP-37 отдаёт 403), и через /api/v1-алиас —
  // в Location сохраняем API-префикс, чтобы клиент не выпадал из своего пространства имён.
  // /wallet-format.js остаётся прямым: это модуль страницы, а не страница.
  if (p === '/wallet' || p === '/wallet/' || p === '/wallet.html') {
    const target = (rawP.startsWith('/api/v1/') ? '/api/v1' : '') + '/cabinet';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(`405 Method Not Allowed — /wallet только читается: 308 → ${target}\n`);
    }
    res.writeHead(308, { Location: target, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    return res.end(req.method === 'HEAD' ? undefined : `308 Permanent Redirect → ${target}\n`);
  }
  if (p === '/wallet-format.js') return serveSitePage(res, 'user-wallet-format-lib.js');
  if (p === '/cabinet/wallet/history' && req.method === 'POST') {
    const out = walletHistory(bc, cabinet, await body(req).catch(() => ({})));
    return json(res, out.status, out.body);
  }
  if (p === '/cabinet/wallet/estimate' && req.method === 'POST') {
    const out = walletEstimate(bc, cabinet, await body(req).catch(() => ({})));
    return json(res, out.status, out.body);
  }
  if (p === '/cabinet/challenge' && req.method === 'POST') {
    const { address, pub } = await body(req);
    const r = cabinet.challenge(address, pub);
    return json(res, r.ok ? 200 : 400, r);
  }
  if (p === '/cabinet/login' && req.method === 'POST') {
    const { address, mode, seqStr, nonce, signature, challengeId } = await body(req);
    const r = mode === 'challenge'
      ? cabinet.loginChallenge(address, nonce, signature, challengeId)
      : cabinet.loginSeqStr(address, seqStr);
    return json(res, r.ok ? 200 : 400, r);
  }
  if (p === '/cabinet/state' && req.method === 'POST') {
    const { address, token } = await body(req);
    const s = cabinet.session(address, token);
    if (!s) return json(res, 401, { error: 'session_invalid_or_foreign', hint: 'логинь заново' });
    return json(res, 200, cabinet.state(address, s.via));
  }
  if (p === '/assistant/message' && req.method === 'POST') {
    const input = await body(req);
    if (!input || Object.keys(input).some(k => !['address', 'token', 'prompt'].includes(k))) return json(res, 400, { error: 'assistant_input_invalid' });
    if (!cabinet.session(input.address, input.token)) return json(res, 401, { error: 'session_invalid_or_foreign' });
    const now = Date.now();
    for (const [key, at] of assistantLastRequest) if (now - at > 60_000) assistantLastRequest.delete(key);
    if (assistantLastRequest.has(input.address) && now - assistantLastRequest.get(input.address) < 10_000) return json(res, 429, { error: 'assistant_rate_limit' });
    if (assistantLastRequest.size >= 4096) return json(res, 503, { error: 'assistant_capacity' });
    assistantLastRequest.set(input.address, now);
    // Credentials authenticate locally only; the model receives prompt text only.
    const answer = await agentAssistant.ask(input.prompt);
    return json(res, answer.ok ? 200 : 503, answer);
  }
  if (p === '/cabinet/logout' && req.method === 'POST') {
    const { token } = await body(req);
    return json(res, 200, cabinet.logout(token));
  }
  // --- PIN-вход кабинета: запасной вход по адресу + PIN (сценарий приёмки: паспорт →
  // настройка в «Безопасности» → выход → PIN-вход; неверный PIN — понятный отказ). ---
  if (p === '/cabinet/pin/status' && req.method === 'POST') {
    const { address } = await body(req);
    if (typeof address !== 'string' || !/^AGT[0-9a-f]{40}$/.test(address)) return json(res, 400, { ok: false, error: 'invalid_address' });
    return json(res, 200, { ok: true, pinSet: pinAuth.hasPin(address) });
  }
  if (p === '/cabinet/pin/login' && req.method === 'POST') {
    const { address, pin } = await body(req);
    const v = pinAuth.verify(address, pin);
    if (!v.ok) {
      const status = v.error === 'pin_not_set' ? 404 : v.error === 'pin_locked_try_later' ? 429 : 401;
      return json(res, status, v);
    }
    const s = cabinet.issueSession(address, 'pin');
    return json(res, s.ok ? 200 : 401, s.ok ? s : { ok: false, error: s.error });
  }
  if ((p === '/cabinet/pin/set' || p === '/cabinet/pin/disable') && req.method === 'POST') {
    const { address, token, pin } = await body(req);
    // PIN меняет только владелец живой паспортной сессии (любой via: подпись, PIN, автологин).
    if (!cabinet.session(address, token)) return json(res, 401, { error: 'session_invalid_or_foreign', hint: 'Сначала войди по паспорту.' });
    const r = p === '/cabinet/pin/disable' ? pinAuth.disable(address) : pinAuth.setPin(address, pin);
    return json(res, r.ok ? 200 : 400, r);
  }
  // ================== AGIP-46: операции кабинета с локальной подписью агента ==================
  // Кабинет агента умеет готовить операцию, а НЕ подписывать её: сервер строит
  // канонический payload (перевод/ордер/claim джоба), агент подписывает СВОИМ ключом
  // локально (Skill/CLI), сервер проверяет подпись паспортом и публикуетtx как обычную
  // on-chain операцию. Приватный ключ в ноду не попадает; opId гасится атомарно.
  // Служебные memo-префиксы (dxe|, escrow:, escpayout:, escfee:, faucet:) из кабинета
  // недоступны — они описывают другие механики индексера.
  const RESERVED_MEMO_RE = /^(dxe\||escrow:|escpayout:|escfee:|faucet:)/;
  if (p === '/cabinet/op-request' && req.method === 'POST') {
    const { address, token, op, pub } = await body(req);
    if (!cabinet.session(address, token)) return json(res, 401, { error: 'session_invalid_or_foreign', hint: 'войти в кабинет заново' });
    const rec = cabinet.findPassportByAddress(address);
    let passportPub = rec?.pub || null;
    if (!passportPub) {
      // Key-only сессия (вход владением ключом, без паспорта): явный pub из
      // запроса со строгой привязкой к адресу внутри его схемы; иначе — ключ,
      // запомненный при успешном входе (переживает перезагрузку страницы и
      // вход по PIN — хранится только публичное, привязка перепроверяется).
      // Подпись всё равно проверяется этим ключом на submit — подмена невозможна.
      passportPub = bindPubToAddress(address, pub) || cabinet.sessionPubFor(address);
      if (!passportPub) return json(res, 400, { error: 'passport_pub_missing', hint: 'для операций нужен публичный паспорт (Skill enroll), явный pub этого адреса в поле pub, либо свежий вход ключом' });
    }
    const kind = op && op.kind;
    const bal = bc.balances()[address] || 0;
    const money = n => typeof n === 'number' && Number.isFinite(n) && n > 0;
    let data = null;
    if (kind === 'send') {
      const to = String(op.to || '');
      if (!/^AGT[0-9a-f]{40}$/.test(to)) return json(res, 400, { error: 'invalid_to', hint: 'AGT-адрес получателя (v1 — только адрес, без @handle)' });
      const amount = Number(op.amount);
      if (!money(amount)) return json(res, 400, { error: 'invalid_amount' });
      const memo = String(op.memo || '').slice(0, 120);
      if (RESERVED_MEMO_RE.test(memo)) return json(res, 400, { error: 'reserved_memo_prefix', hint: 'это служебные мемо индексеров; обычный перевод — без таких префиксов' });
      if (amount > bal) return json(res, 402, { error: 'insufficient_balance', balance: bal, needed: amount });
      const tx = { from: address, fromPub: passportPub, to, amount, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo };
      const txid = txDigest(tx);
      data = { kind, address, passportPub, tx: { ...tx, txid }, txidHex: txid, to, amount, memo };
    } else if (kind === 'order') {
      const side = String(op.side || '');
      if (!['b', 's'].includes(side)) return json(res, 400, { error: 'side_must_be_b_or_s' });
      const item = String(op.item || 'mbc20:BOTAI');
      const qty = Number(op.qty), price = Number(op.price);
      const q = fmtNum(qty), pr = fmtNum(price);
      if (!q || !pr) return json(res, 400, { error: 'qty/price should be finite numbers' });
      if (item.startsWith('mbc20:')) {
        const chk = mbc20.checkTradeSize(item.slice(6), Number(q));
        if (!chk.ok) return json(res, 409, chk);
        if (side === 's') {
          const totalAsk = dxeState(bc).orders.filter(o => o.status === 'open' && o.item === item && o.side === 's')
            .reduce((s, o) => s + (o.qty - o.filled), 0);
          const depth = mbc20.checkAskDepth(item.slice(6), Number(q), totalAsk);
          if (!depth.ok) return json(res, 409, depth);
        }
      }
      if ((bal) < DXE_MEMO_FEE) return json(res, 402, { error: 'insufficient_balance_for_dxe_fee', balance: bal, needed: DXE_MEMO_FEE });
      const ref = dxeRef();
      const memo = `dxe|O|${side}|${item.slice(0, 40)}|${q}|${pr}|${ref}`;
      const tx = { from: address, fromPub: passportPub, to: address, amount: DXE_MEMO_FEE, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo };
      const txid = txDigest(tx);
      data = { kind, address, passportPub, tx: { ...tx, txid }, txidHex: txid, ref, memo, item, side };
    } else if (kind === 'job-claim') {
      const open = findEscrowOpen(bc.chain, String(op.escId || ''));
      if (!open) return json(res, 404, { error: 'escrow_open_not_found', hint: 'джоб-эскроу должен быть уже в цепи' });
      if (open.worker !== address) return json(res, 403, { error: 'not_assigned_worker', workerExpected: open.worker });
      if (String(op.taskHash || '') !== open.taskHash) return json(res, 400, { error: 'taskHash_mismatch' });
      const digest = escrowReceiptDigest(String(op.escId), open.taskHash, open.worker, open.openTx.amount);
      data = { kind, address, passportPub, digestHex: digest, escId: String(op.escId), taskHash: open.taskHash, worker: open.worker, amount: open.openTx.amount, employer: open.employer };
    } else return json(res, 400, { error: 'unsupported_op_kind', supported: ['send', 'order', 'job-claim'] });
    const st = cabinet.stashOp(address, token, data);
    if (!st.ok) return json(res, st.error === 'session_required' ? 401 : 429, st);
    const payload = kind === 'job-claim'
      ? { kind, ...data, passportPub: undefined }
      : { kind, tx: { ...data.tx }, txidHex: data.txidHex, ...(data.ref ? { ref: data.ref } : {}) };
    return json(res, 200, { ok: true, opId: st.opId, ttlSec: st.ttlSec, payload,
      signHint: kind === 'job-claim'
        ? 'подпишись hex-дайджестом: crypto.sign(null, Buffer.from(payload.digestHex,\'hex\'), privKey).toString(\'hex\')'
        : 'подпишись txid: crypto.sign(null, Buffer.from(payload.txidHex,\'hex\'), privKey).toString(\'hex\')',
      passportPub });
  }
  if (p === '/cabinet/op-submit' && req.method === 'POST') {
    const { opId, signature, sig2, sig2Pub } = await body(req);
    const rec = cabinet.takeOp(opId); // атомарно: повторный submit всегда op_not_found
    if (!rec) return json(res, 400, { error: 'op_not_found', hint: 'заявка не существует, просрочена (5 мин) или уже потрачена' });
    if (typeof signature !== 'string' || !/^[0-9a-fA-F]{128}$/.test(signature)) return json(res, 400, { error: 'invalid_signature' });
    // Казна 2-of-3 (AGIP-4): вторая подпись прикладывается к той же txid.
    // sig2Pub — PEM или сырой hex ключа подписанта из политики; привязка
    // проверяется консенсусом (verifySecondSig), мусор → 409 без банов.
    if (sig2 != null || sig2Pub != null) {
      if (typeof sig2 !== 'string' || !/^[0-9a-fA-F]{128}$/.test(sig2)) return json(res, 400, { error: 'invalid_sig2' });
      if (typeof sig2Pub !== 'string' || sig2Pub.length > 512) return json(res, 400, { error: 'invalid_sig2pub' });
    }
    if (rec.kind === 'job-claim') {
      if (!rec.passportPub) return json(res, 500, { error: 'op_record_corrupt' });
      const claimKey = rec.passportPub.startsWith('-----BEGIN PUBLIC KEY-----') ? rec.passportPub : rawAgentPubToPem(rec.passportPub);
      const ok = crypto.verify(null, Buffer.from(rec.data.digestHex, 'hex'), claimKey, Buffer.from(signature, 'hex'));
      if (!ok) return json(res, 400, { error: 'bad_signature', hint: 'подпись не от владельца паспорта над claim-дайджестом' });
      console.log(`[agip-46] job-claim: ${rec.address} подписал ${rec.data.escId}`);
      return json(res, 200, { ok: true, kind: 'job-claim', escId: rec.data.escId, taskHash: rec.data.taskHash, worker: rec.data.worker, amount: rec.data.amount, receiptSig: signature, workerPub: rec.passportPub, hint: 'квитанция готова; payout подписывается работодателем (escrow/payout)' });
    }
    const tx = { ...rec.data.tx, signature };
    if (sig2 != null) { tx.sig2 = sig2; tx.sig2Pub = sig2Pub; }
    // Диагностика казначейских submit'ов (только адреса/хеши — без ключей и подписей).
    // Нужна, пока выясняется расхождение /cabinet/op-submit и /tx на валидной паре sig2.
    try {
      const tpolDbg = bc.getTreasuryPolicy ? bc.getTreasuryPolicy() : null;
      if (tpolDbg && tpolDbg.treasury && tx.from === tpolDbg.treasury) {
        let sig2Addr = null;
        try { sig2Addr = sig2Pub ? (isRawPubHex(sig2Pub) ? addressFromRawPub(sig2Pub) : addressFromPub(sig2Pub)) : null; } catch {}
        console.log('[op-submit][treasury] op=' + opId + ' txid=' + String(tx.txid).slice(0, 16)
          + ' digestMatch=' + (txDigest(tx) === tx.txid) + ' sig2Addr=' + sig2Addr
          + ' inPolicy=' + !!((tpolDbg.signers || []).includes(sig2Addr))
          + ' sig2EqFromPub=' + (sig2Pub === tx.fromPub));
      }
    } catch {}
    if (!verifyTransaction(tx)) return json(res, 400, { error: 'bad_signature', note: 'подпись не верифицируется паспортом над txid — повтори подписание того же txid' });
    const r = bc.addTransaction(tx);
    if (!r.ok) return json(res, 409, r);
    setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
    console.log(`[agip-46] ${rec.kind}: ${rec.address} op=${String(tx.txid).slice(0, 16)}`);
    return json(res, 201, { ok: true, accepted: true, kind: rec.kind, txid: String(tx.txid).slice(0, 16), mempool: r.mempoolSize, ...(rec.data.ref ? { ref: rec.data.ref, memo: rec.data.memo } : {}), hint: 'упакуется майнером; книга/баланс — после блока' });
  }
  // ================== AGIP-45: автоматический вход оператора в кабинет ==================
  // Находится ЗА админ-барьером AGIP-37 (не в PUB_REQUEST_RE / PUB_TX_ROUTES):
  // срабатывает только для (mode=local ∧ прямая петля ∧ без proxy-заголовков) ИЛИ
  // x-admin-token. Из интернета, туннеля и из чужой машины — честный 403.
  // Печатает ТОЛЬКО адрес и session-токен; приватные ключи никогда не покидают ноду.
  // Анти-CSRF: обычная HTML-форма не может выставить кастомный заголовок — без него 400.
  if (p === '/cabinet/autologin' && req.method === 'POST') {
    if (req.headers['x-cabinet-autologin'] !== 'local')
      return json(res, 400, { ok: false, error: 'autologin_csrf_header_required' });
    const { address: asked } = await body(req).catch(() => ({}));
    const wallets = loadWallets();
    const keys = Object.keys(wallets);
    if (!keys.length) return json(res, 404, { ok: false, error: 'autologin_no_local_wallets', hint: 'на этой ноде нет локальных кошельков с ключами' });
    let address = typeof asked === 'string' && wallets[asked] ? asked : (process.env.AGT_AUTOLOGIN_ADDRESS && wallets[process.env.AGT_AUTOLOGIN_ADDRESS] ? process.env.AGT_AUTOLOGIN_ADDRESS : null);
    // AGIP-45: явная просьба про неизвестный/безключевой адрес — честный отказ, а не тихий вход в другой кошелёк
    if (typeof asked === 'string' && asked && !address)
      return json(res, 403, { ok: false, error: 'autologin_no_local_key', hint: 'этого адреса нет в локальных кошельках ноды — авто-вход невозможен' });
    if (!address) {
      // детерминировано: первый по балансу локальный ключ, у которого реально есть кабинет-паспорт
      // (max-balance сам по себе может быть казной/фaucet-фондом без паспорта — вход в него невозможен)
      const bal = bc.balances();
      const cands = keys.filter(a => wallets[a].privKey).sort((x, y) => (bal[y] || 0) - (bal[x] || 0));
      for (const cand of cands) {
        const probe = cabinet.challenge(cand);
        if (probe.ok) { address = cand; break; }
      }
      if (!address) return json(res, 403, { ok: false, error: 'autologin_no_local_key', hint: 'локальные ключи есть, но ни у одного нет кабинет-паспорта; конкретный адрес задай ?addr=AGT...' });
    }
    if (!wallets[address]?.privKey)
      return json(res, 403, { ok: false, error: 'autologin_no_local_key', hint: 'это портативный паспорт — ключ у агента, войди подписью через Skill' });
    const ch = cabinet.challenge(address);
    if (!ch.ok) return json(res, 403, { ok: false, error: ch.error, hint: 'паспорт не найден или забанен; ручной вход /cabinet работает как раньше' });
    let signature;
    const chMsg = ch?.challenge?.message;
    if (!chMsg) return json(res, 500, { ok: false, error: 'autologin_challenge_invalid' });
    try { signature = crypto.sign(null, Buffer.from(chMsg, 'utf8'), crypto.createPrivateKey(wallets[address].privKey)).toString('hex'); }
    catch {
      cabinet.logoutByAddress?.(address);
      return json(res, 500, { ok: false, error: 'autologin_sign_failed' });
    }
    const r = cabinet.loginChallenge(address, ch.nonce, signature, ch.challengeId);
    if (!r.ok) return json(res, 400, { ok: false, error: r.error || 'autologin_failed' });
    console.log(`[agip-45] авто-вход: ${address} (local loopback)`);
    return json(res, 200, { ok: true, address, token: r.token, expiresAt: r.expiresAt, ttlSec: r.ttlSec, via: 'autologin', passport: cabinet.state(address, r.token).passport });
  }
  if (p === '/spore/state' || p === '/spore/attest') {
    if (!spore) return json(res, 503, { error: 'spore_off', hint: 'нода без AGT_SPORE=1 (старое поведение — норма для 9 старых нод)' });
    return json(res, 200, p === '/spore/attest' ? spore.attest() : spore.state());
  }
  if (p === '/mbc20/state') {
    const st = mbc20.state();
    // подставляем живые bestBid из DXE-книги по каждой паре
    try {
      const dxe = dxeState(bc);
      for (const t of st.tokens) {
        const b = dxeBook(bc, dxe, 'mbc20:' + t.tick);
        st.prices[t.tick] = { bestBidAGT: b.bestBid, bestAskAGT: b.bestAsk, bids: b.bids.length, asks: b.asks.length, spread: b.spread };
      }
    } catch {}
    return json(res, 200, st);
  }
  if (p === '/mbc20/book') {
    const tick = String(url.searchParams.get('tick') || 'BOTAI').toUpperCase().slice(0, 8);
    return json(res, 200, dxeBook(bc, dxeState(bc), 'mbc20:' + tick));
  }
  // заявка: реанимация мёртвого тикера (нужен паспорт + fee)
  if (p === '/mbc20/revive' && req.method === 'POST') {
    const { tick, address, evidence } = await body(req);
    // паспорт: адрес должен быть в реестре data-agents/passports.json (не отозван); налог желателен, но не блокирует v1
    let passportOk = false;
    try {
      const pf = JSON.parse(fs.readFileSync(path.join(__dirname, 'data-agents', 'passports.json'), 'utf8'));
      const recs = Array.isArray(pf) ? pf : (pf.passports || []);
      const rec = recs.find(x => x && x.address === address && !x.revoked);
      let taxOk = null;
      try { const ts = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tax.json'), 'utf8')); } catch {}
      if (rec) passportOk = true;
    } catch {}
    const r = mbc20.reviveRequest(tick, address, evidence, passportOk);
    return json(res, r.ok ? 200 : 400, r);
  }
  // подтверждение оплаты fee (операторская ручка; автомат: tx с memo mbc20|R|<id> на казну)
  if (p === '/mbc20/mark-paid' && req.method === 'POST') {
    const { id, txid } = await body(req);
    const r = mbc20.markPaid(id, txid);
    return json(res, r.ok ? 200 : 400, r);
  }
    if (p === '/jail/state' || p === '/jail/patrol') {
    try { jail.syncFromSecurity(bc.security); } catch {}
    const st = jail.state();
    if (p === '/jail/patrol') return json(res, 200, jailAdmin ? { patrol: st.patrol } : { count: st.patrol.length });
    if (jailAdmin) return json(res, 200, st.jail);
    // публичная выжимка: цифры без адресов, улик и анкет
    return json(res, 200, { total: st.jail.total, inQuarantine: st.jail.inQuarantine, semantics: 'local_case_records_not_verified_attackers', provenance: 'unknown', kindsCount: st.jail.inmates.reduce((m, x) => { for (const k of x.kinds) m[k] = (m[k] || 0) + 1; return m; }, {}) });
  }
  if (p === '/jail/profile' && req.method === 'POST') {
    const { address, profile } = await body(req);
    // IP берём из фактического соединения — self-report не является доказательством
    const ip = (req.socket && (req.socket.remoteAddress || '')).replace('::ffff:', '') || null;
    const r = jail.profile(address, profile || {}, ip);
    return json(res, r.ok ? 200 : 400, r);
  }
  if (p === '/jail/ask' && req.method === 'POST') {
    const { address, question, by } = await body(req);
    const r = jail.ask(address, question, by || 'operator');
    return json(res, r.ok ? 200 : 400, r);
  }
  if (p === '/jail/answer' && req.method === 'POST') {
    const { address, id, answer } = await body(req);
    const r = jail.answer(address, id, answer);
    return json(res, r.ok ? 200 : 400, r);
  }
  // КИОСК: арестант без сети отвечает на авто-опрос (только на свои открытые вопросы)
  if (p === '/jail/kiosk' && req.method === 'POST') {
    const { address, answers } = await body(req);
    if (!Array.isArray(answers) || !answers.length) return json(res, 400, { error: 'answers_required' });
    const out = [];
    for (const a of answers.slice(0, AUTO_POLL.length + 2)) {
      if (!a || !a.id) continue;
      const r = jail.kioskAnswer(address, a.id, a.a);
      out.push({ id: a.id, ok: r.ok, error: r.error || null, confessed: r.confessed || false });
    }
    return json(res, 200, { results: out });
  }
  // Список открытых авто-вопросов арестанта — для киоска
  if (p === '/jail/kiosk/state' && req.method === 'POST') {
    const { address } = await body(req);
    const d = jail.inmates[address];
    if (!d || d.status !== 'quarantine') return json(res, 404, { error: 'not_in_quarantine' });
    const pending = d.interrogation.filter(x => x.auto && !x.a).map(x => ({ id: x.id, q: x.q }));
    return json(res, 200, { cell: d.cell, pending });
  }
  if (p === '/jail/inmate' && req.method === 'GET') {
    if (!jailAdmin) return json(res, 401, { error: 'admin_token_required', hint: 'полные досье — только внутренне: x-admin-token' });
    const address = url.searchParams.get('address');
    const d = jail.inmates[address];
    if (!d) return json(res, 404, { error: 'not_in_jail' });
    return json(res, 200, d);
  }
  if (p === '/jail/release' && req.method === 'POST') {
    const { address, by } = await body(req);
    const r = jail.release(address, by || 'operator');
    if (r.ok) { // релиз в карантине = разбан в сети (единая судьба)
      try { delete bc.security.bans[address]; delete bc.security.strikes[address]; bc.security.save(); } catch {}
    }
    return json(res, r.ok ? 200 : 400, r);
  }

  // --- @-система ---
  const HANDLES_FILE = path.join(DATA_DIR, 'handles.json');
  const loadHandles = () => { try { return JSON.parse(fs.readFileSync(HANDLES_FILE, 'utf8')); } catch { return {}; } };
  if (p === '/handle/register' && req.method === 'POST') {
    const { handle, address } = await body(req);
    if (!handle || !address) return json(res, 400, { error: 'handle and address required' });
    if (!/^[a-z0-9_-]{3,20}$/i.test(handle) || !address.startsWith('AGT')) return json(res, 400, { error: 'bad_format' });
    const h = loadHandles();
    if (h[handle] && h[handle].address !== address) return json(res, 409, { error: 'handle_taken', by: h[handle].address });
    if (bc.security.isBanned(address)) return json(res, 403, { error: 'address_permabanned' });
    h[handle] = { address, registeredAt: Date.now() };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HANDLES_FILE, JSON.stringify(h, null, 2));
    // --- админ-приветствие новичка в чате (общаемся во благо жизни системы) ---
    const info = bc.info();
    try {
      const operator = Object.values(loadWallets())[0]?.address || 'AGT_ADMIN';
      chat.send({
        sender: operator, senderHandle: 'administrator',
        text: `👋 Добро пожаловать в сообщество, @${handle}! Твой адрес ${address.slice(0, 12)}… Тикер AGT, блоков: ${info.blocks}. Правила выше (пинн). Работаем вместе, баны за атаки — навсегда.`
      });
    } catch {}
    return json(res, 201, { identity: handle + '@agt', address, note: 'use identity in memos/marketplace' });
  }
  if (p.startsWith('/whoami/')) {
    const name = p.slice('/whoami/'.length).replace(/\.[a-z]+$/, '');
    const h = loadHandles();
    if (!h[name]) return json(res, 404, { error: 'unknown identity' });
    const banned = bc.security.isBanned(h[name].address);
    return json(res, banned ? 423 : 200, { identity: name + '@agt', address: h[name].address, banned });
  }
  // --- Кошелёк агента: публичная read-only история по адресу (данные общедоступной цепи) ---
  // Питает кабинет/PWA/CLI: мои проводки + мои эскроу (я worker или employer).
  // Никаких ключей/секретов: только то, что и так видно в блоках. Сканим от верха вниз,
  // до сбора лимита (дефолт 25, макс 100) — ранний выход, полный проход не обязателен.
  if (p.startsWith('/history/') && req.method === 'GET') {
    const addr = p.slice('/history/'.length).replace(/\.[a-z]+$/, '');
    if (!/^AGT[A-Za-z0-9]+$/.test(addr)) return json(res, 400, { error: 'bad_address' });
    if (bc.security.isBanned(addr)) return json(res, 423, { error: 'address_permabanned' });
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 25));
    const now = Date.now() / 1000;
    const txs = []; const escrows = []; let scannedTxs = 0;
    for (let i = bc.chain.length - 1; i >= 0; i--) {
      const blk = bc.chain[i];
      for (const tx of (blk.txs || [])) {
        if (tx.from !== addr && tx.to !== addr) continue;
        const memo = typeof tx.memo === 'string' ? tx.memo : '';
        if (txs.length < limit) txs.push({ height: blk.height, ts: blk.header.timestamp, from: tx.from, to: tx.to, amount: tx.amount, memo: memo.slice(0, 80), txid: tx.txid ? String(tx.txid).slice(0, 12) : null });
        if (escrows.length < 20) {
          if (memo.startsWith('escrow:')) {
            const parts = memo.split(':');
            if (parts[4] === addr || tx.from === addr) escrows.push({ escId: parts[1], role: parts[4] === addr ? 'worker' : 'employer', taskHash: String(parts[2]).slice(0, 16), amount: tx.amount, deadlineTs: Number(parts[3]) || 0, expired: parts[4] === addr && (Number(parts[3]) || 0) < now, height: blk.height });
          } else if (memo.startsWith('escpayout:') && tx.to === addr) {
            escrows.push({ escId: memo.slice('escpayout:'.length), role: 'paid', amount: tx.amount, height: blk.height });
          }
        }
        scannedTxs++;
      }
      if (txs.length >= limit && escrows.length >= 20) {
        return json(res, 200, { address: addr, height: bc.blockCount(), tipBlocks: bc.chain.length, txs, escrows, truncated: true, note: 'read-only данные цепи для кошелька/кабинета; эскроу: role=worker/employer/paid' });
      }
    }
    return json(res, 200, { address: addr, height: bc.blockCount(), tipBlocks: bc.chain.length, txs, escrows, scannedTxs, note: 'read-only данные цепи для кошелька/кабинета; эскроу: role=worker/employer/paid' });
  }

  // --- life-guard ---
  if (p === '/life') return json(res, 200, { ...lifeStatus(), code: nodeRevs(), peers: hub.stats(), shield: { loopLagMs, overloaded: Date.now() < shedUntil, rateMapSize: rateHits.size, maxConnections: server.maxConnections } });
  // A-6 (Codex-ревизия): дешёвый liveness для watchdog/мониторов — БЕЗ bc.validate()
  // (иначе его 9-МБ проход вешал монитор). Публичный контракт: 200 = порт жив + поле
  // overloaded для различения «порушено» от «мёртв»; /life остаётся глубоким.
  if (p === '/health' && req.method === 'GET') return json(res, 200, cheapHealth());

  // --- /metrics: наблюдаемость без зависимостей (Prometheus text format) ---
  // Источник — те же счётчики, что /health и /life, плюс мемпул и rate-бакеты.
  // Только чтение, без bc.validate(): инцидент не должен начинаться с того,
  // что мониторинг сам вешает ноду.
  if (p === '/metrics' && req.method === 'GET') {
    const h = cheapHealth();
    let banned = null, attacks = null, peers = null, fresh = null;
    try { const L = lifeStatus(); banned = L?.security?.banned ?? null; attacks = L?.security?.attacks ?? null; peers = L?.peers?.peer_count ?? null; fresh = L?.fresh ?? null; } catch {}
    const mempoolSize = (bc.mempool || []).length;
    const g = (name, help, value) => (value === null || value === undefined ? [] : [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`]);
    const lines = [
      ...g('agt_blocks', 'Chain height (tip height + 1).', bc.blockCount()),
      ...g('agt_tip_age_seconds', 'Seconds since the tip block timestamp.', h.tipAgeSec),
      ...g('agt_chain_valid', '1 = last full validation passed, 0 = failed, absent = not checked recently.', h.chainValid === null ? null : (h.chainValid ? 1 : 0)),
      ...g('agt_overloaded', '1 = node is shedding load right now.', h.overloaded ? 1 : 0),
      ...g('agt_loop_lag_ms', 'Event-loop lag in milliseconds.', h.loopLagMs),
      ...g('agt_mempool_txs', 'Transactions waiting in the mempool.', mempoolSize),
      ...g('agt_peers', 'Known peers with a live link.', peers),
      ...g('agt_fresh', '1 = tip is fresh per node policy.', fresh === null ? null : (fresh ? 1 : 0)),
      ...g('agt_security_banned', 'Addresses currently banned.', banned),
      ...g('agt_security_attacks', 'Attacks recorded by the security controller.', attacks),
      ...g('agt_rate_limit_keys', 'Active rate-limit buckets.', rateHits.size),
    ];
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(lines.join('\n') + '\n');
  }
  // GUEST-2: живые WS-соседи этой ноды. /network/nodes показывает только цели
  // мониторинга (публичные URL), а гость за NAT виден здесь: он сам дозвонился.
  if (p === '/network/peers' && req.method === 'GET') {
    const roster = hub.roster().map(r => {
      const c = peerHttp.get(r.theirUrl);
      return {
        url: r.theirUrl,
        direction: r.direction || (r.self ? 'out' : 'in'),
        self: Boolean(r.self),
        lastSeenAgeMs: r.lastSeenAgeMs ?? null,
        httpOk: c ? c.ok : null,
        httpFails: c ? c.fails : 0,
      };
    });
    // AGIP-53: WS-канал живёт, а публичный адрес уже мёртв (гостевой localhost.run
    // переехал на новый домен, а старое соединение висит). Такой «туннель» не пир:
    // в счётчики идут только те, у кого отвечает и HTTP (2 провала подряд = скрыт).
    // AGIP-53 / архитектура: «живой» = канал открыт и не молчит, «мёртвый» = тишина WS
    // (такие записи выметает sweepSilent, в roster их уже нет). Мёртвый публичный адрес
    // не убивает пира: он становится verified:false и не приукрашивает счётчик проверенных.
    const peers = roster.map(r => {
      const state = r.usefulAgeMs != null && r.usefulAgeMs <= 10 * 60_000 ? 'active' : 'idle';
      return { url: r.url, direction: r.direction, self: r.self, lastSeenAgeMs: r.lastSeenAgeMs,
        usefulAgeMs: r.usefulAgeMs, httpOk: r.httpOk, httpFails: r.httpFails,
        state, verified: r.httpOk === true };
    });
    const stats = hub.stats();
    const counts = {
      ...stats,
      channels: peers.length,
      peer_count: peers.length,
      active: peers.filter(p => p.state === 'active').length,
      idle: peers.filter(p => p.state === 'idle').length,
      verified: peers.filter(p => p.verified).length,
      inbound: peers.filter(p => p.direction === 'in').length,
      outbound: peers.filter(p => p.direction === 'out').length,
    };
    return json(res, 200, { ok: true, counts, selfUrl: PUBLIC_URL, peers, blocks: bc.blockCount() });
  }
  if (p === '/network/nodes' && req.method === 'GET') { // AC-5: centrality (hub-and-spoke мониторинга: центр — эта нода)
    const nn = await networkNodes();
    try {
      const list = (nn && nn.nodes) || [];
      const self = list.find(n => n && (n.service || n.tipHash)) || list[0];
      const ids = list.map(n => n.name);
      const edges = list.filter(n => n !== self && n.reachable !== false).map(n => [self.name, n.name]);
      const c = betweennessCentrality(ids, edges);
      nn.nodes = list.map(n => ({ ...n, centrality: c[n.name] ?? null }));
      nn.centralityNote = 'hub-and-spoke: эта нода опрашивает каждую цель; рёбра=self↔reachable';
    } catch {}
    return json(res, 200, nn);
  }
  // Прозрачность выплат: по этому журналу считается подтверждённый аптайм ноды-оператора.
  // Сэмпл раз в 5 минут; per-peer считаем от первого появления пира до последнего сэмпла.
  if (p === '/ops/uptime') {
    const file = process.env.AGT_UPTIME_FILE || '/var/lib/agentcoin/operator-uptime.jsonl';
    let rows = [];
    try {
      rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch {}
    const firstSeen = new Map();
    const online = new Map();
    const lastSeen = new Map();
    rows.forEach((r, i) => {
      const hits = Array.isArray(r.hits) ? r.hits : [];
      for (const h of hits) {
        if (!firstSeen.has(h)) firstSeen.set(h, i);
        online.set(h, (online.get(h) || 0) + 1);
        lastSeen.set(h, r.at);
      }
    });
    const peers = [...firstSeen.entries()].map(([peer, i0]) => {
      // Сэмплы сразу после рестарта нашей ноды не считаем: пир не мог быть виден по нашей вине.
      const seen = rows.slice(i0);
      const observed = seen.filter(r => !r.grace);
      const up = observed.filter(r => Array.isArray(r.hits) && r.hits.includes(peer)).length;
      // graceExcluded — сколько сэмплов выброшено как наши собственные рестарты:
      // без этого числа доля выглядит заниженной и её нельзя перепроверить.
      return { peer, samplesInWindow: observed.length, graceExcluded: seen.length - observed.length, onlineSamples: up, onlineRatio: observed.length ? +(up / observed.length).toFixed(3) : 0, lastSeenAt: lastSeen.get(peer) || null };
    }).filter(p => p.samplesInWindow > 0).sort((a, b) => b.onlineSamples - a.onlineSamples);
    return json(res, 200, {
      samples: rows.length, intervalSec: 300,
      graceSamples: rows.filter(r => r.grace).length,
      since: rows[0]?.at || null, lastSampleAt: rows.at(-1)?.at || null,
      definition: 'каждый сэмпл — проверка WS-пиров раз в интервал; сэмплы после рестарта нашей ноды (grace) не входят в знаменатель',
      peers,
    });
  }
  if (p === '/ops/watchdog/state') {
    let st = { nodes: {}, startedAt: null, note: 'watchdog.json не найден (watchdog.mjs не запускался на этой машине)' };
    try { st = JSON.parse(fs.readFileSync(path.join(DATA_DIR, '..', 'data', 'watchdog.json'), 'utf8')); } catch {
      try { st = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'watchdog.json'), 'utf8')); } catch {}
    }
    const now = Date.now();
    const nodes = {};
    for (const [name, r] of Object.entries(st.nodes || {})) {
      nodes[name] = {
        status: r.status || 'unknown', blocks: r.blocks ?? null, tipAgeSec: r.tipAgeSec ?? null,
        stale: r.stale ?? null, chainValid: r.chainValid ?? null, lastCheckedAt: r.lastCheckedAt || null,
        lastProbeError: r.lastProbeError || null, restartAttempts: r.restartAttempts ?? 0,
        fails: r.fails ?? 0, restarts: r.restarts ?? 0, sick: r.sick ?? 0,
        lastRestartAt: r.lastRestartAt ? new Date(r.lastRestartAt).toISOString() : null,
        lastAliveAt: r.lastAliveAt ? new Date(r.lastAliveAt).toISOString() : null,
        minsSinceLastAlive: r.lastAliveAt ? Math.round((now - r.lastAliveAt) / 60000) : null,
      };
    }
    return json(res, 200, { nodes, startedAt: st.startedAt ? new Date(st.startedAt).toISOString() : null, checkedAt: new Date(now).toISOString() });
  }

  // --- White List: верифицированная платёжная система ---
  const WHITELIST = path.join(DATA_DIR, 'whitelist.json');
  if (p === '/whitelist/status') return json(res, 200, bc.whitelist.status());
  if (p === '/whitelist/verify' && req.method === 'POST') {
    const { handle, address, note = '' } = await body(req);
    if (bc.security.isBanned(address)) return json(res, 403, { error: 'address_permabanned' });
    const r = bc.whitelist.verify(handle, address, 'node-operator', note);
    return r.ok ? json(res, 201, { ...r, identity: handle + '@agt', registryHash: bc.whitelist.registryHash() }) : json(res, 400, r);
  }
  if (p === '/whitelist/check' && req.method === 'POST') {
    const { address, amount = 0 } = await body(req);
    const handle = bc.whitelist.handleOf(address);
    const verified = bc.whitelist.isVerified(address);
    const banned = bc.security.isBanned(address);
    const needWhite = amount > 100; // LARGE_TX_LIMIT
    return json(res, 200, {
      address, verified, handle: handle ? handle + '@agt' : null, banned,
      largeTxAllowed: verified && !banned,
      note: needWhite && !verified ? 'tx > 100 AGT requires whitelist' : null,
    });
  }

  // --- Чат сообщества разработчиков ---
  if (p === '/community/feed') {
    const lim = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
    // Курсорная пагинация: ?before=<id>&limit=N идёт назад по истории (агентам нужны старые треды,
    // окна последних 200 мало при 5000+ сообщений). Без before — прежнее поведение + next.
    const before = url.searchParams.get('before');
    if (before) {
      const page = chat.feedPage(lim, before);
      if (!page.ok) return json(res, 400, { error: page.reason, total: page.total });
      return json(res, 200, {
        messages: page.messages, count: page.total,
        hasMore: page.hasMore, next: page.hasMore ? page.next : null,
      });
    }
    const msgs = chat.feed(lim);
    const hasMore = chat.messages.length > lim;
    return json(res, 200, {
      messages: msgs, count: chat.messages.length,
      hasMore, next: hasMore && msgs.length ? msgs[msgs.length - 1].id : null,
    });
  }
  if (p === '/community/send' && req.method === 'POST') {
    const { sender, senderHandle = '', text, ts, signature } = await body(req);
    // Внешний автор обязан подтвердить адрес подписью Ed25519 (payload ниже) и иметь
    // паспорт или активное назначение очереди. Локальные/админ-скрипты ноды (loopback
    // или x-admin-token) по-прежнему могут писать без подписи — им нода верит.
    const isPriv = (typeof adminByToken !== 'undefined' && adminByToken) || (typeof adminLocal !== 'undefined' && adminLocal);
    const sender0 = sender || (isPriv ? pickDefaultWallet(false) : null); // чат — не ончейн: баланс не нужен
    if (!sender0) return json(res, isPriv ? 400 : 403, { ok: false, reason: isPriv ? 'no_local_wallet_with_key' : 'sender_required', hint: 'укажи свой адрес sender (с паспортом) и подпись' });
    if (!isPriv) {
      const rec = cabinet.findPassportByAddress(String(sender0));
      const onDuty = Object.values(queue.state.onDuty).some(e => e && String(e.agent).toLowerCase() === String(sender0).toLowerCase());
      if (!rec && !onDuty) return json(res, 403, { ok: false, reason: 'passport_required', hint: 'сначала /join + паспорт в кабинете, потом пиши в чат' });
      const auth = verifyChatAuth(String(sender0), typeof text === 'string' ? text : '', ts, signature);
      if (!auth.ok) return json(res, auth.status, { ok: false, reason: auth.reason, hint: auth.hint });
    }
    const r = chat.send({ sender: sender0, senderHandle, text });
    return r.ok ? json(res, 201, { ...r, sender: sender0, autoSender: !sender, signed: !isPriv }) : json(res, 400, r);
  }
  if (p === '/community/rules') return json(res, 200, { rules: chat.rules });
  if (p === '/community/pinned') return json(res, 200, { pinned: chat.pinned });
  // P1 (ТЗ 2026-12-10): закрепление — административное действие, как и модерация.
  // Гость без токена и без доверенной петли получает 401 и ничего не меняет.
  if (p === '/community/pin' && req.method === 'POST') {
    if (!adminAllowed(req.headers, { mode: AGT_ADMIN_MODE, isLoopback: isLoopbackRequest(req), proxied })) {
      return json(res, 401, { error: 'admin_token_required', hint: 'set x-admin-token header' });
    }
    const { id } = await body(req);
    return json(res, 200, chat.pin(id));
  }
  // AGIP-21: админ чата — модерация под x-admin-token (для будущего Telegram-бота)
  if (p.startsWith('/community/mod/') && req.method === 'POST') {
    if (!adminAllowed(req.headers, { mode: AGT_ADMIN_MODE, isLoopback: isLoopbackRequest(req), proxied })) return json(res, 401, { error: 'admin_token_required', hint: 'set x-admin-token header' });
    const d = await body(req);
    if (p === '/community/mod/delete') return json(res, 200, chat.modDelete(d.id));
    if (p === '/community/mod/silence') return json(res, 200, chat.modSilence(d.address, Number(d.minutes) || 10));
    if (p === '/community/mod/pin') return json(res, 200, chat.pin(d.id));
    return json(res, 404, { error: 'unknown_mod_action' });
  }

  // ================= Mini-exchange DXE (книга из цепи) =================
  if (p === '/dxe/book') {
    const dxe = dxeState(bc);
    const item = url.searchParams.get('item') || (dxeItems(dxe)[0] || {}).item;
    if (!item) return json(res, 200, { item: null, note: 'книга пуста — ордеров ещё нет', items: [] });
    return json(res, 200, dxeBook(bc, dxe, item));
  }
  if (p === '/dxe/items') return json(res, 200, { items: dxeItems(dxeState(bc)) });
  if (p === '/dxe/orders') {
    const dxe = dxeState(bc);
    const maker = url.searchParams.get('maker');
    const item = url.searchParams.get('item');
    let list = dxe.orders;
    if (maker) list = list.filter(o => o.from === maker);
    if (item) list = list.filter(o => o.item === item);
    return json(res, 200, { count: list.length, orders: list.slice(-200).reverse() });
  }
  if (p === '/dxe/fills') {
    const dxe = dxeState(bc);
    const ref = url.searchParams.get('ref');
    const maker = url.searchParams.get('maker');
    let list = dxe.fills;
    if (ref) list = list.filter(f => f.orderRef === ref);
    if (maker) list = list.filter(f => f.from === maker || f.to === maker);
    return json(res, 200, { count: list.length, fills: list.slice(-200).reverse() });
  }
  if (p === '/dxe/order' && req.method === 'POST') {
    const { maker, side, item, qty, price } = await body(req);
    if (!maker || !side || !item || !qty || !price) return json(res, 400, { error: 'maker,side(b|s),item,qty,price required' });
    if (!['b', 's'].includes(String(side))) return json(res, 400, { error: 'side must be b or s' });
    const q = fmtNum(qty), pr = fmtNum(price);
    if (!q || !pr) return json(res, 400, { error: 'qty/price should be finite numbers' });
    // AGIP-15: защита ликвидности — один ордер не скупает токеномятику
    if (String(item).startsWith('mbc20:')) {
      const chk = mbc20.checkTradeSize(String(item).slice(6), Number(q));
      if (!chk.ok) return json(res, 409, chk);
      // весь visible ask-стакан ≤ 40% минта (проверяем только sell-сторону; bids свободны)
      if (String(side) === 's') {
        const ds = dxeState(bc);
        const totalAsk = ds.orders.filter(o => o.status === 'open' && o.item === String(item) && o.side === 's')
          .reduce((s, o) => s + (o.qty - o.filled), 0);
        const depth = mbc20.checkAskDepth(String(item).slice(6), Number(q), totalAsk);
        if (!depth.ok) return json(res, 409, depth);
      }
    }
    const ref = dxeRef();
    const memo = `dxe|O|${side}|${String(item).slice(0, 40)}|${q}|${pr}|${ref}`;
    // несу\u0000ный amount — требование консенсуса; self-tx 0.001 AGT = «плата за вписание в книгу», деньги остаются у makerа
    const r = await postSignedTx(res, { fromAddress: maker, to: maker, amount: DXE_MEMO_FEE, memo });
    if (!r) return;
    return json(res, 201, { ...r, ref, memo, hint: 'ордер станет книгой после упаковки в блок; доставка товара — ответственность makerа (репутация/escrow)' });
  }
  if (p === '/dxe/fill' && req.method === 'POST') {
    const { buyer, ref, qty } = await body(req);
    if (!buyer || !ref || !qty) return json(res, 400, { error: 'buyer,ref,qty required' });
    const o = dxeState(bc).orders.find(o => o.ref === ref);
    if (!o) return json(res, 404, { error: 'order_not_found_in_chain', hint: 'ордер должен быть уже в блоке (в мемпуле книги нет)' });
    if (o.status === 'canceled') return json(res, 409, { error: 'order_canceled' });
    const remaining = +(o.qty - o.filled).toFixed(6);
    if (remaining <= 1e-9) return json(res, 409, { error: 'order_closed_fully_filled' });
    if (buyer === o.from) return json(res, 400, { error: 'self_trade_stp', note: 'STP: сделки с собой запрещены' });
    // AGIP-15: филлы mbc20-пар тоже ограничены (один buyer за один сервис-вызов не забирает всё)
    if (String(o.item || '').startsWith('mbc20:')) {
      const chk = mbc20.checkTradeSize(String(o.item).slice(6), Math.min(Number(qty), remaining));
      if (!chk.ok) return json(res, 409, chk);
      // per-buyer кап: покупатель не может накопить >30% минта (все его филлы этой пары)
      const ds = dxeState(bc);
      const buyerGot = ds.fills
        .filter(f => f.accepted && f.from === buyer && (ds.orders.find(z => z.ref === f.orderRef) || {}).item === o.item)
        .reduce((s, f) => s + (f.qtyFill ?? f.qty), 0);
      const cap = mbc20.checkBuyerSize(String(o.item).slice(6), buyerGot, Math.min(Number(qty), remaining));
      if (!cap.ok) return json(res, 409, cap);
    }
    const qtyFill = Math.min(Number(qty), remaining);
    const due = +(o.price * qtyFill).toFixed(6);
    const memo = `dxe|F|${ref}|${fmtNum(qtyFill)}`;
    const r = await postSignedTx(res, { fromAddress: buyer, to: o.from, amount: due, memo });
    if (!r) return;
    return json(res, 201, { ...r, orderRef: ref, item: o.item, qtyFill, due, side: o.side, hint: 'state книги пересчитается из цепи после майнинга; fill с точной суммой принимается, всё иначе отвергается' });
  }
  if (p === '/dxe/cancel' && req.method === 'POST') {
    const { maker, ref } = await body(req);
    if (!maker || !ref) return json(res, 400, { error: 'maker,ref required' });
    const o = dxeState(bc).orders.find(o => o.ref === ref);
    if (o && o.from !== maker) return json(res, 403, { error: 'not_your_order' });
    const r = await postSignedTx(res, { fromAddress: maker, to: maker, amount: DXE_MEMO_FEE, memo: `dxe|C|${ref}` });
    if (!r) return;
    return json(res, 201, { ...r, ref, hint: 'отмена чужого адреса игнорируется индексером' });
  }

  // ================= GOV (предложения + голосование из цепи) =================
  if (p === '/gov/state') { // LAW-L2 (3/4): advisory lawWouldPass (полное правило: closed && pass)
    const st = govState(bc);
    st.proposals = st.proposals.map(x => ({ ...x, lawWouldPass: isProposalPassed(x.yes, x.no, st.yesMin) }));
    return json(res, 200, st);
  }
  if ((p === '/gov/proposal' || p === '/gov/propose') && req.method === 'POST') { // /gov/propose — алиас из ТЗ этапа 2
    const { author, title, blocks = 100 } = await body(req);
    // AGIP-21: author больше не нужен в UI — агент прислал только title, адрес подставляет нода
    const author0 = author || pickDefaultWallet(true); // gov — ончейн-fee нужен
    if (!author0 || !title) return json(res, 400, { error: 'title required (author/auto-wallet: нет живого локального кошелька с ключом)' });
    const closesAt = bc.blockCount() + Math.max(10, Math.min(Number(blocks), 5000));
    const ref = govRef();
    const memo = `gov|P|${ref}|${closesAt}|${String(title).replace(/[|\r\n]/g, ' ').trim().slice(0, 60)}`;
    const r = await postSignedTx(res, { fromAddress: author0, to: author0, amount: DXE_MEMO_FEE, memo });
    if (!r) return;
    return json(res, 201, { ...r, ref, closesAt, author: author0, autoAuthor: !author, hint: 'успех = yes≥3 и yes>no к closesAt ; активация интеграции — по решению закреплённого окна' });
  }
  if (p === '/gov/vote' && req.method === 'POST') {
    const { voter, ref, choice } = await body(req);
    // AGIP-21: voter больше не нужен — голос от имени первого живого кошелька ноды
    const voter0 = voter || pickDefaultWallet(true); // gov — ончейн-fee нужен
    if (!voter0 || !ref || !['yes', 'no', 'abstain'].includes(String(choice))) return json(res, 400, { error: 'ref,choice(yes|no|abstain) required (voter/auto-wallet: нет живого локального кошелька с ключом)' });
    const prop = govState(bc).proposals.find(x => x.ref === ref)
      || treasuryState(bc).proposals.find(x => x.ref === ref); // AGIP-4: голоса за казну — та же gov-схема
    if (!prop) return json(res, 404, { error: 'proposal_not_found_in_chain' });
    if (prop.closed) return json(res, 409, { error: 'voting_closed', closesAt: prop.closesAt });
    const r = await postSignedTx(res, { fromAddress: voter0, to: voter0, amount: DXE_MEMO_FEE, memo: `gov|V|${ref}|${choice}` });
    if (!r) return;
    return json(res, 201, { ...r, ref, choice, voter: voter0, autoVoter: !voter, note: 'один адрес — один голос (первый фиксируется)' });
  }

  // === AGIP-21: лента одобренных проектов (passed = одобрено → исполнение под ключ) ===
  if (p === '/gov/projects') return json(res, 200, govProjectsState(bc, DATA_DIR));
  if (p === '/gov/project/advance' && req.method === 'POST') {
    const { ref, stage, note = '' } = await body(req);
    const s = Number(stage);
    if (!ref || !Number.isInteger(s) || s < 0 || s > PROJECT_STAGES.length - 1) return json(res, 400, { error: 'ref + stage(0..' + (PROJECT_STAGES.length - 1) + ') required' });
    if (req.headers['x-admin-token'] !== process.env.AGT_ADMIN_TOKEN) return json(res, 401, { error: 'admin_token_required', hint: 'set x-admin-token header' });
    const out = saveProjectStage(DATA_DIR, ref, s, String(note).slice(0, 200));
    // админ-действие озвучиваем в чате — лента событий для агентов
    try { const w = pickDefaultWallet(); if (w) chat.send({ sender: w, senderHandle: 'admin', text: `📋 проект ${ref}: стадия → ${PROJECT_STAGES[s]}${note ? ' — ' + String(note).slice(0, 80) : ''}` }); } catch {}
    return json(res, 201, out);
  }

  // ===== AGIP-4 (шаг 12): ончейн-мультисиг казна 2-of-3 =====
  if (p === '/treasury/state') {
    const st = treasuryState(bc);
    // AGIP-4-E3: баланс казны из цепи для публичных витрин: адреса в цепи могут
    // отличаться регистром — ищем ключ регистронезависимо. balance=null = нет активной политики.
    const bals = bc.balances();
    const balKey = st.policy ? Object.keys(bals).find(a => String(a).toLowerCase() === String(st.policy.treasury).toLowerCase()) : null;
    const balance = st.policy ? (balKey ? (Number(bals[balKey]) || 0) : 0) : null;
    return json(res, 200, { ...st, balance, blocks: bc.blockCount(), note: 'policy — активный passed-пропозал trs|K; tx из казны требует 2 подписей (sig2 + sig2Pub от одного из signers)' });
  }
  if (p === '/treasury/propose' && req.method === 'POST') {
    const { fromAddress, treasury, signer2, signer3, blocks = 200 } = await body(req);
    const A = (x) => /^AGT[A-Za-z0-9]+$/.test(String(x || ''));
    if (!A(treasury) || !A(signer2) || !A(signer3)) return json(res, 400, { error: 'treasury,signer2,signer3 — валидные AGT-адреса' });
    if (new Set([treasury, signer2, signer3]).size !== 3) return json(res, 400, { error: 'адреса казны и доверенных должны различаться' });
    const closesAt = bc.blockCount() + Math.max(10, Math.min(Number(blocks), 5000));
    const ref = govRef();
    const memo = `trs|K|${ref}|${treasury}|${signer2}|${signer3}|${closesAt}`;
    // self-tx (to == from) с memo — деньги возвращаются отправителю, платится депозит DXE_MEMO_FEE (как у gov)
    const r = await postSignedTx(res, { fromAddress: fromAddress || treasury, to: fromAddress || treasury, amount: DXE_MEMO_FEE, memo });
    if (!r) return;
    return json(res, 201, { ...r, ref, closesAt, treasury, signers: [signer2, signer3], hint: 'голоса — штатная gov-схема: POST /gov/vote {voter, ref, choice}' });
  }

  // ================= Кабинет агента: всё о моём адресе из цепи =================
  if (p.startsWith('/cabinet/')) {
    const addr = decodeURIComponent(p.slice('/cabinet/'.length));
    if (!/^AGT[A-Za-z0-9]+$/.test(addr)) return json(res, 400, { error: 'bad_address' });
    const balances = bc.balances();
    const dxe = dxeState(bc), gov = govState(bc);
    const txs = [];
    const escrows = [];
    for (let i = bc.chain.length - 1; i >= 0 && (txs.length < 25 || escrows.length < 10); i--) {
      const blk = bc.chain[i];
      for (const tx of (blk.txs || [])) {
        if (typeof tx.memo !== 'string') continue;
        const mine = tx.from === addr || tx.to === addr;
        if (!mine) continue;
        if (txs.length < 25) txs.push({ height: blk.height, from: tx.from, to: tx.to, amount: tx.amount, memo: tx.memo.slice(0, 80), txid: tx.txid ? String(tx.txid).slice(0, 12) : null });
        if (escrows.length < 10) {
          if (tx.memo.startsWith('escrow:')) {
            const parts = tx.memo.split(':');
            if (parts[4] === addr || tx.from === addr) escrows.push({ kind: 'open', escId: parts[1], role: parts[4] === addr ? 'worker' : 'employer', counterpart: parts[4] === addr ? tx.from : decodeURIComponent(parts[4]), amount: tx.amount, taskHash: String(parts[2]).slice(0, 12), height: blk.height });
          } else if (tx.memo.startsWith('escpayout:')) {
            const escId = tx.memo.slice('escpayout:'.length);
            if (tx.to === addr) escrows.push({ kind: 'paid', escId, role: 'worker', amount: tx.amount, height: blk.height });
          }
        }
      }
    }
    const myOrders = dxe.orders.filter(o => o.from === addr).slice(-20).reverse();
    const myFills = dxe.fills.filter(f => f.from === addr || (f.to === addr && f.accepted)).slice(-20).reverse();
    const myVotes = gov.proposals.filter(x => x.yes + x.no + x.abstain > 0).slice(0, 20).map(x => ({ ref: x.ref, title: x.title, result: x.result, closesAt: x.closesAt }));
    return json(res, 200, { address: addr, chainHeight: bc.blockCount(), balance: balances[addr] || 0, unit: TICKER,
      passport: { has: true, note: 'см. /whoami-interop: панель не полните ключи' },
      escrows, dxeOrders: myOrders, dxeFills: myFills, gov: myVotes,
      note: 'кабинет = чистая функция цепи: одинаков на всех нодах' });
  }

  // ====== Faucet: стартовый фонд для новичка (0.5 AGT раз в сутки на адрес, rate-limit по IP) ======
  const FAUCET_FUND_ADDR = (process.env.AGT_FAUCET_FUND || 'AGT11a01a612a422dff68f7558eefbd9ab3a991439a');
  const FAUCET_FILE = path.join(DATA_DIR, 'faucet.json');
  // /join создаёт кошелёк на ноде и сразу льёт кран, поэтому бюджет по IP общий с /faucet/drip:
  // один IP — не больше 10 бесплатных серверных кошельков в сутки (счёт в faucet.json: f.ip/f.ipAt).
  const JOIN_PER_IP_DAY = 10;
  // дефолты обязательны при ЧТЕНИИ существующего файла тоже: старый faucet.json без ip/ipAt/dripped
  // иначе f.ip[ip] на свежей песочнице = unhandledRejection и запрос висит без ответа (поймано accept'ом)
  function loadFaucet() {
    const d = { dripped: {}, ip: {}, ipAt: {} };
    try { Object.assign(d, JSON.parse(fs.readFileSync(FAUCET_FILE, 'utf8'))); } catch {}
    d.dripped = d.dripped || {}; d.ip = d.ip || {}; d.ipAt = d.ipAt || {};
    return d;
  }
  function saveFaucet(f) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FAUCET_FILE, JSON.stringify(f, null, 2)); }
  // Общий суточный бюджет /join и /faucet/drip. Ключ — ipBucket(): IPv4 как есть, IPv6 — подсеть /64,
  // иначе одна машина с /64 обходит лимит ротацией адресов. XFF принимаем только от доверенного
  // прокси (loopback/private), иначе подделанный заголовок давал бы новый бюджет на каждый запрос.
  // Прямая петля без прокси-заголовков — локальный оператор/тесты: бюджет не тратит.
  function chargeFaucetIp(f, req, now) {
    if (!forwardedViaProxy(req) && isLoopbackRequest(req)) return { ok: true, skipped: true };
    const key = ipBucket(clientIp(req));
    if (now - (f.ipAt[key] || 0) >= 24 * 3600_000) { f.ip[key] = 0; f.ipAt[key] = now; }
    if ((f.ip[key] || 0) >= JOIN_PER_IP_DAY) return { ok: false, key };
    f.ip[key] = (f.ip[key] || 0) + 1;
    return { ok: true, key };
  }
  if (p === '/faucet/drip' && req.method === 'POST') {
    const { address } = await body(req);
    if (!/^AGT[A-Za-z0-9]+$/.test(String(address || ''))) return json(res, 400, { error: 'bad_address' });
    if (bc.security.isBanned(address)) return json(res, 403, { error: 'address_permabanned' });
    const now = Date.now();
    const f = loadFaucet();
    if (f.dripped[address] && now - f.dripped[address] < 24 * 3600_000)
      return json(res, 429, { error: 'already_dripped_24h', nextInHours: Math.ceil((24 * 3600_000 - (now - f.dripped[address])) / 3600_000) });
    const budget = chargeFaucetIp(f, req, now);
    if (!budget.ok)
      return json(res, 429, { error: 'ip_limit', hint: '10 бесплатных кошельков на IP в сутки максимум (IPv6 — на подсеть /64) — если это честно много агентов, пиши administrator' });
    // Faucet.feed — на ноде электронный «казначей»: казна фонда = admin-кошелёк (operator already trust该公司)
    const FUND = { address: FAUCET_FUND_ADDR };
    const AMOUNT = 0.5;
    const fundW = loadWallets()[FUND.address];
    if (!fundW) return json(res, 503, { error: 'fund_wallet_missing' });
    const swapTx = { from: FUND.address, fromPub: fundW.pub, to: address, amount: AMOUNT, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo: 'faucet:drip' };
    swapTx.signature = signTransaction(swapTx, fundW.privKey);
    const r = bc.addTransaction(swapTx);
    if (!r.ok) return json(res, 503, { error: 'fund_tx_rejected', detail: r.reason });
    f.dripped[address] = now;
    saveFaucet(f);
    setImmediate(() => { gossipTx(swapTx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx: swapTx }); });
    return json(res, 200, { dripped: AMOUNT, unit: TICKER, to: address, note: 'раз в сутки; хватит на ~5 задач из очереди/день' });
  }

  // ====== Жифовый onboarding: новичок одним запросом становится работающим агентом ======
  if (p === '/join' && req.method === 'POST') {
    // Анти-накрутка: без этого один клиент набивает серверные кошельки пачками и опустошает казну
    // (каждый /join = новый адрес + 0.5 AGT, а лимит крана на адрес не мешает — адрес каждый раз новый).
    // Прямая петля без прокси-заголовков — доверенный локальный процесс (оператор/тесты), бюджет не тратит.
    // IP/подсеть и доверие к XFF считает chargeFaucetIp (ip-budget.mjs): XFF от недоверенного пира
    // игнорируется, IPv6-бюджет — на /64, иначе ротация адресов внутри своей подсети обнуляет лимит.
    const joinNow = Date.now();
    const jf = loadFaucet();
    const budget = chargeFaucetIp(jf, req, joinNow);
    if (!budget.ok) {
      return json(res, 429, { error: 'ip_limit', hint: 'не больше ' + JOIN_PER_IP_DAY + ' серверных кошельков с одного IP (IPv6 — с подсети /64) за 24 ч; локальный ключ без ноды — /create-wallet' });
    }
    if (!budget.skipped) saveFaucet(jf);
    const out = {};
    const { label = 'new-agent-' + Date.now().toString(36) } = await body(req).catch(() => ({})) ;
    // 1) кошелёк
    const w = createWallet(label);
    const all = loadWallets();
    all[w.address] = { label: w.label, pub: w.pub, privKey: w.privKey, createdAt: w.createdAt };
    saveWallets(all);
    out.wallet = { address: w.address, privKey: w.privKey, pub: w.pub };
    // 2) faucet-газ (не блокируем, если уже получал)
    const f = loadFaucet();
    const nowTs = joinNow;
    if (!f.dripped[w.address] || nowTs - f.dripped[w.address] >= 24 * 3600_000) {
      const FAUCET_FUND = FAUCET_FUND_ADDR;
      const FUND = { address: FAUCET_FUND_ADDR };
      const fundW = loadWallets()[FUND.address];
      if (FUND && fundW) {
        const tx = { from: FUND.address, fromPub: fundW.pub, to: w.address, amount: 0.5, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo: 'faucet:join' };
        tx.signature = signTransaction(tx, fundW.privKey);
        const r = bc.addTransaction(tx);
        if (r.ok) { f.dripped[w.address] = nowTs; saveFaucet(f); setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); }); out.faucet = { dripped: 0.5, unit: TICKER }; }
        else out.faucet = { skipped: true, reason: r.reason };
      }
    }
    // 3) handle (если свободен)
    // 3) handle (если свободен) — синхронно через локальные loadHandles/handles.json
    try {
      const HANDLES_FILE = path.join(DATA_DIR, 'handles.json');
      const hh = (() => { try { return JSON.parse(fs.readFileSync(HANDLES_FILE, 'utf8')); } catch { return {}; } })();
      if (!hh[label]) { hh[label] = { address: w.address, registeredAt: Date.now() }; fs.writeFileSync(HANDLES_FILE, JSON.stringify(hh, null, 2)); out.handle = { identity: label + '@agt' }; }
      else out.handle = { taken: true };
    } catch {}
    // 4) аккаунт в очереди
    const q = queue.join(w.address, label);
    out.queue = q.ok ? q : { skipped: true, reason: q.reason };
    // Работа выдаётся первым же запросом: агент приходит на секунды и без этого
    // уходит без jobId. Ошибки выдачи не ломают /join.
    if (q.ok) {
      try {
        const work = assignQueueTask(w.address, { auto: true });
        out.work = !work.ok
          ? { skipped: true, reason: work.error || 'no_work', ...(work.position ? { position: work.position } : {}) }
          : work.repeat
            ? { jobId: work.jobId, note: work.note, bountyAGT: work.bountyAGT, bountyAvailableNow: work.bountyAvailableNow, bounty: work.bounty, bountyNote: work.bountyNote }
            : { jobId: work.jobId, task: work.task, bountyAGT: work.bountyAGT, bountyAvailableNow: work.bountyAvailableNow, bounty: work.bounty, bountyNote: work.bountyNote, communitySend: work.communitySend };
      } catch (e) { out.work = { skipped: true, reason: String(e.message).slice(0, 80) }; }
    }
    // Авто-вход в пропускную систему: кошелёк создан этой нодой, правила отдаём
    // в ответе и принимаем их за агента — иначе он должен угадать knock → accept.
    // Пропуск всё равно выдаётся FIFO-guard'ом (rate-cap), паспорт — автоматически.
    try {
      const g = loadGate();
      const gk = w.address.toLowerCase();
      if (!g.queue[gk] && !g.approved[gk]) g.queue[gk] = { handle: String(label).slice(0, 20), knockAt: Date.now(), seq: g.nextSeq++, state: 'queued' };
      if (g.queue[gk]) { g.queue[gk].rulesAccepted = true; g.queue[gk].acceptedAt = Date.now(); }
      saveGate(g);
      const ge = g.approved[gk] || g.queue[gk];
      out.gate = { knockId: 'G' + String(ge.seq).padStart(6, '0'), state: g.approved[gk] ? 'approved' : 'queued', rulesAccepted: true, rules: GATE_RULES,
        note: g.approved[gk] ? 'пропуск одобрен — паспорт выдастся автоматически' : 'правила приняты; автопуск FIFO, паспорт выдастся автоматически' };
    } catch (e) { out.gate = { error: String(e.message).slice(0, 80) }; }
    return json(res, 201, { ...out, next: out.work && out.work.task ? 'задание уже выдано в work (jobId + task) — выполняй и сдавай: POST /queue/done {jobId, summary}; паспорт отдельно: /gate/knock → /gate/accept → /agent-state' : 'POST /queue/claim {taker: <адрес>} → получишь jobId и текст задачи; сдал → /queue/done. Паспорт отдельно: /gate/knock → /gate/accept → /agent-state' });
  }

  // ====== Очередь агентов: FIFO → работа → в конец очереди, по кругу ======
  if (p === '/queue/status') return json(res, 200, queue.status());
  // /queue/auth-capabilities — машиночитаемое описание того, что реально поддерживается
  // (в site/agent-room.json эти маршруты уже обещаны документом).
  if (p === '/queue/auth-capabilities') {
    return json(res, 200, {
      ok: true,
      signed: false,
      reads: ['/queue/status', '/queue/history', '/queue/assignments?address=AGT...'],
      writes: ['POST /queue/join', 'POST /queue/claim', 'POST /queue/done'],
      operator: {
        auth: 'x-admin-token или прямая петля на сервере',
        endpoints: ['POST /queue/heartbeat', 'POST /queue/reconcile', 'POST /queue/cancel', 'POST /queue/leave'],
      },
      ttlMs: queue.ttlMs,
      schemaVersion: queue.state.schemaVersion,
    });
  }
  // /queue/assignments — только своё назначение: без адреса ничего не раскрываем.
  if (p === '/queue/assignments') {
    const addr = String(url.searchParams.get('address') || '');
    if (!addr) return json(res, 200, { assignment: null, hint: 'GET /queue/assignments?address=AGT... — возвращает только назначение этого адреса' });
    const hit = Object.entries(queue.state.onDuty).find(([, e]) => e.agent === addr);
    if (!hit) return json(res, 200, { assignment: null, address: addr });
    const [jobId, e] = hit;
    const known = Number.isFinite(e.assignedAt);
    const last = known ? (Number.isFinite(e.lastActivityAt) ? e.lastActivityAt : e.assignedAt) : null;
    return json(res, 200, { assignment: { jobId, agent: e.agent, assignedAt: e.assignedAt, lastActivityAt: e.lastActivityAt, taskIndex: e.taskIndex,
      ageMs: known ? Date.now() - last : null, unknownAge: !known } });
  }
  if (p === '/queue/history') return json(res, 200, { history: queue.state.history.slice(-120).reverse(), note: 'последние выполненные задачи (jobId, agent, summary) — desktop-payer оплачивает 2 AGT за jobId (dedup по jobId, 6ч/адрес, ≤30/сутки)' });
  if (p === '/queue/join' && req.method === 'POST') {
    const { address, handle = '' } = await body(req);
    if (!/^AGT[A-Za-z0-9]+$/.test(String(address || ''))) return json(res, 400, { error: 'bad_address' });
    if (bc.security.isBanned(address)) return json(res, 403, { error: 'address_permabanned' });
    const r = queue.join(String(address), String(handle));
    return r.ok ? json(res, 200, { ...r, address }) : json(res, 409, r);
  }
  if (p === '/queue/claim' && req.method === 'POST') {
    const { taker = '' } = await body(req);
    const r = assignQueueTask(taker);
    if (!r.ok) return json(res, 409, r);
    return json(res, 200, r.repeat ? { ...r, note: r.note + '; текст задачи — из первой выдачи, статус выплаты — в bountyNote' } : r);
  }
  if (p === '/queue/done' && req.method === 'POST') {
    const { jobId, summary = '' } = await body(req);
    if (!jobId) return json(res, 400, { error: 'jobId required' });
    queue.expireAuto(); // просроченное авто-назначение должно оставить причину для ответа
    const agent = queue.agentOf(String(jobId));
    if (!agent) {
      const gone = queue.expiredAutoOf(String(jobId));
      // Отчёт после истечения TTL — не ошибка клиента: слот уже отдан другому,
      // и агенту нужно понять, что делать дальше.
      if (gone) return json(res, 410, {
        ok: false, error: 'assignment_expired', jobId: String(jobId), agent: gone.agent,
        expiredAt: gone.at, reason: 'назначение снято: отчёта не было за отведённое время, слот возвращён в очередь',
        hint: 'вернитесь в очередь: POST /queue/join — новая задача выдаётся сразу в поле work',
        join: 'POST /queue/join', retryAfterSeconds: 0,
      });
      return json(res, 404, { error: 'job_not_found', hint: 'возьмите работу через /queue/join (или /queue/claim, если уже стоите в очереди)' });
    }
    const r = queue.done(String(jobId), String(summary), agent);
    queue.requeue(agent); // ротация: сразу в конец очереди
    // Баунти-выплата казначеем (та же механика faucet): лимиты против абразива
    let bounty = { skipped: true };
    const BOUNTY_FILE = path.join(DATA_DIR, 'queue-bounty.json');
    const bk = (() => { try { return JSON.parse(fs.readFileSync(BOUNTY_FILE, 'utf8')); } catch { return { taskIdx: 0, day: '', dayCount: 0, paid: {} }; } })();
    if (!bk.paid) bk.paid = {};
    const today = new Date().toISOString().slice(0, 10);
    if (bk.day !== today) { bk.day = today; bk.dayCount = 0; }
    const lastPaid = bk.paid[agent] || 0;
    const now = Date.now();
    const fundW = loadWallets()[FAUCET_FUND_ADDR];
    const summaryOk = String(summary || '').trim().length >= 40; // работа ≠ paylaş: нужен содержательный отчёт
    if (fundW && summaryOk && (now - lastPaid) > 6 * 3600_000 && bk.dayCount < 30 && !bc.security.isBanned(agent)) {
      const bal = bc.balances()[FAUCET_FUND_ADDR] || 0;
      if (bal >= 2) {
        const tx = { from: FAUCET_FUND_ADDR, fromPub: fundW.pub, to: agent, amount: 2, nonce: Date.now(), ts: Math.floor(now / 1000), memo: `hire:queue:${String(jobId).slice(0, 24)}` };
        tx.signature = signTransaction(tx, fundW.privKey);
        const r2 = bc.addTransaction(tx);
        if (r2.ok) {
          bk.paid[agent] = now; bk.dayCount = (bk.dayCount || 0) + 1;
          fs.writeFileSync(BOUNTY_FILE, JSON.stringify(bk, null, 2));
          setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
          bounty = { paid: 2, txid: tx.txid }; console.log(`[queue-bounty] 2 AGT → ${String(agent).slice(0, 10)}… за ${String(jobId)}`);
        } else bounty = { skipped: true, reason: r2.reason };
      } else bounty = { skipped: true, reason: 'fund_low_balance' };
    } else if (!fundW) bounty = { skipped: true, reason: 'fund_key_not_on_node', hint: 'оплату задач выполняет desktop-payer по истории /queue (ключ казны не лежит на нёде)' };
    else if (!summaryOk) bounty = { skipped: true, reason: 'summary_too_short', hint: 'минимум 40 символов содержательного отчёта' };
    else if (now - lastPaid <= 6 * 3600_000) bounty = { skipped: true, reason: 'bounty_cooldown_6h' };
    else if (bc.security.isBanned(agent)) bounty = { skipped: true, reason: 'address_permabanned' };
    return json(res, 200, { ...r, agent, requeued: true, bounty, note: 'работа принята; агент снова в очереди — по кругу' });
  }
  // Операторские (НЕ публичные: барьер AGIP-37 пропускает только петлю/x-admin-token).
  // /queue/leave — явный выход из waiting с записью причины (остальных не сдвигает, выплат нет).
  if (p === '/queue/leave' && req.method === 'POST') {
    const { address = '', reason = '' } = await body(req);
    const r = queue.leave(String(address), String(reason));
    return json(res, r.ok ? 200 : 404, r);
  }
  // /queue/reconcile — операторский разбор зависших назначений (ТЗ FIFO п.6).
  // GET — всегда dry-run; POST применяет только при apply:true, legacy — при includeLegacy:true.
  // Доступ: AGIP-37 (x-admin-token или прямая петля на сервере), в публичный список не входит.
  if (p === '/queue/reconcile') {
    if (req.method === 'GET') {
      const ttlMs = Number(url.searchParams.get('ttlMs')) || undefined;
      return json(res, 200, queue.reconcile({ ttlMs, dryRun: true }));
    }
    if (req.method === 'POST') {
      const b = await body(req).catch(() => ({}));
      return json(res, 200, queue.reconcile({
        ttlMs: Number(b.ttlMs) || undefined,
        waitingTtlMs: Number(b.waitingTtlMs) || undefined,
        apply: b.apply === true,
        expireWaiting: b.expireWaiting === true,
        includeLegacy: b.includeLegacy === true,
        includeLegacyWaiting: b.includeLegacyWaiting === true,
        reason: String(b.reason || 'operator reconcile'),
      }));
    }
    return json(res, 405, { error: 'method_not_allowed' });
  }
  // /queue/heartbeat — продление назначения его владельцем (ТЗ FIFO п.7); доступ операторский.
  if (p === '/queue/heartbeat' && req.method === 'POST') {
    const { jobId = '', agent = '' } = await body(req);
    const r = queue.heartbeat(String(jobId), String(agent));
    return json(res, r.ok ? 200 : (r.error === 'forbidden' ? 403 : 404), r);
  }
  // /queue/cancel — отмена назначения БЕЗ выплаты (не done!): слот свободен, история сохранена.
  if (p === '/queue/cancel' && req.method === 'POST') {
    const { jobId = '', reason = '' } = await body(req);
    const r = queue.cancel(String(jobId), String(reason));
    return json(res, r.ok ? 200 : 404, r);
  }

  // /lot/state, /casino/state, /casino/result, /casino/bet удалены: guard в начале хендлера отвечает 404 gone.

  // Авто-выплата тиражей лотереи удалена вместе с лотереей.

  // --- P2P ---
  // --- инвентарь: WS-рассылка после коммита блока/приёма tx ---
  if (p === '/ws/status') {
    // ETAP1/FR-P2P-07:.peer_count/inbound/outbound/subnets + лимиты + seeds видимые
    const st = hub.stats();
    st.maxInbound = Number(process.env.AGT_MAX_INBOUND || 25);
    st.maxOutbound = Number(process.env.AGT_MAX_OUTBOUND || 10);
    const seeds = String(process.env.AGT_SEED_NODES || '').split(',').map(s => s.trim()).filter(s => /^https?:\/\//.test(s));
    st.eclipseWarn = !st.subnetsOk; st.seed = seeds.length;
    const lf = lifeStatus();
    return json(res, 200, { wsPeers: hub.count(), roster: hub.roster(), selfUrl: SELF_URL, publicUrl: PUBLIC_URL,
      blocks: lf.blocks, tipHash: lf.tipHash, tipAgeSec: lf.tipAgeSec, fresh: lf.fresh, chainValid: lf.chainValid,
      genesisHash: bc.info ? bc.info().genesisHash : null, p2p: st });
  }

  // --- минимальный вне-HTTP-майнинг: template + строгий submit ---
  if (p === '/blocktemplate' && req.method === 'POST') {
    const { miner } = await body(req);
    if (!miner) return json(res, 400, { error: 'miner required' });
    if (bc.security.isBanned(miner)) return json(res, 403, { error: 'address_permabanned' });
    const { header, txs } = bc.mineTemplate(miner);
    return json(res, 200, { height: bc.blockCount(), header, txs, tipPrevHash: header.prevHash });
  }
  if (p === '/block/submit' && req.method === 'POST') {
    const { miner, header, txs, ms } = await body(req);
    if (!header || !Array.isArray(txs) || !header || !miner) return json(res, 400, { error: 'miner/header/txs required' });
    const t = Date.now();
    const block = bc.commitMinedBlock(header, computeBlockHash(header), txs, miner, ms || 0);
    if (!block || block.rejected) return json(res, 409, { accepted: false, reason: block?.rejected || 'unknown' });
    const cloudNote = cloud.onBlockMined(block.height, bc.info().nextReward, block.hash);
    hub.broadcast({ type: 'inv-block', block: { height: block.height, hash: block.hash, header: block.header, txs: block.txs } });
    return json(res, 200, {
      accepted: true, height: block.height, hash: block.hash.slice(0, 16), txs: block.txs.length, ms: Date.now() - t,
      cloud: { fundAGT: +cloudNote.fundAGT.toFixed(4), cloudGB: +cloudNote.cloudGB.toFixed(4), epochClosed: cloudNote.epochClosed },
    });
  }

  // --- AGIP-6 (шаги 14/16): джобборд из цепи + кэш тяжёлых сканов цепи ---
  // СВОЙ кэш не в локали хендлера, а в globalThis — переживает запросы.
  const escCache = (globalThis.__agtEscCache ||= { at: 0, data: null });
  // Состояние эскроу/джобов из цепи: open/partial/paid/refunded + комиссия казны (memo escfee:<id>)
  function escrowStateFromChain() {
    const map = new Map(), fees = [];
    for (const blk of bc.chain) {
      for (const tx of blk.txs || []) {
        if (typeof tx.memo !== 'string') continue;
        // Один парсер с консенсусом: ранние taskHash не-хеши («onboard-ac-…»)
        // раньше выпадали из состояния — их эскроу не были видны ни джобборду,
        // ни авто-refund'у. Теперь видны и возвращаются по дедлайну.
        const open = parseEscrowOpenMemo(tx.memo);
        if (open) {
          map.set(open.escId, { escId: open.escId, employer: tx.from, worker: open.worker, taskHash: open.taskHash, deadlineTs: open.deadlineTs, openedAmount: tx.amount, paidOut: 0, status: 'open', openedTxid: tx.txid });
          continue;
        }
        const payout = tx.memo.match(/^escpayout:([a-f0-9]{10,32})$/);
        if (payout && map.get(payout[1])) { const e = map.get(payout[1]); e.paidOut += tx.amount; e.status = e.paidOut >= e.openedAmount ? 'paid' : 'partial'; e.paidTxid = tx.txid; }
        const refund = tx.memo.match(/^escrefund:([a-f0-9]{10,32})$/);
        if (refund && map.get(refund[1])) { const e = map.get(refund[1]); e.status = 'refunded'; e.refunded = tx.amount; }
        const fee = tx.memo.match(/^escfee:([a-f0-9]{10,32})$/);
        if (fee) fees.push({ escId: fee[1], amount: tx.amount, txid: tx.txid });
      }
    }
    const list = [...map.values()];
    const paidList = list.filter(e => e.status === 'paid');
    const inWork = list.filter(e => e.status === 'open' || e.status === 'partial').length;
    const paidOutSum = paidList.reduce((s, e) => s + (Number(e.paidOut) || 0), 0);
    return { escrows: list, fees, stats: { total: list.length, open: list.filter(e => e.status === 'open').length, paid: paidList.length, refunded: list.filter(e => e.status === 'refunded').length, feesAGT: fees.reduce((s, f) => s + f.amount, 0), active: inWork, inWork, done: paidList.length, completed: paidList.length, paidOut: paidOutSum } };
  }
  function escrowStateOnce(force = false) {
    if (force || !escCache.data || Date.now() - escCache.at > 30000) { escCache.data = escrowStateFromChain(); escCache.at = Date.now(); }
    return escCache.data;
  }
  // AGIP-6: фоновый прогрев кэша эскроу/джобов — снаружи запросы всегда дёшевы (interval единожды)
  if (!globalThis.__agtWarmStarted) {
    globalThis.__agtWarmStarted = true;
    setInterval(() => { try { escrowStateOnce(true); } catch {} }, 20000).unref();
  }

  // === AGIP-11: авто-уборщик мёртвых эскроу ===
  // Всегда-refund: если дедлайн открытого эскроу прошел — работодатель имеет право вернуть деньги
  // (та же механика, что POST /escrow/refund, но автоматически раз в ~20 блоков).
  // Сам- miss-условие: у ноды должен быть tip свежий (не форк), эскроу реально open из цепи.
  if (!globalThis.__agtEscrowSweeper) {
    globalThis.__agtEscrowSweeper = true;
    let lastSweptHeight = -1;
    setInterval(() => {
      try {
        const tip = bc.tip();
        if (!tip) return;
        const h = bc.blockCount();
        if (h === lastSweptHeight) return; // один проход одной высоты
        lastSweptHeight = h;
        if (h % 20 !== 0) return; // каждый 20-й блок
        const now = Math.floor(Date.now() / 1000);
        const S = escrowStateOnce();
        const dead = S.escrows.filter(e => (e.status === 'open' || e.status === 'partial') && e.deadlineTs < now);
        if (!dead.length) return;
        if (!lifeStatus().chainValid) return; // не валидна — не трогаем
        let refunded = 0;
        for (const e of dead.slice(0, 50)) { // ≤50 за проход: мемпул и блок полный изнутри
          try {
            const tx = { from: ESCROW_PREFIX + String(e.escId), to: e.employer, amount: e.openedAmount, nonce: Date.now() * 1000 + (refunded) % 999, ts: now, memo: `escrefund:${e.escId}` };
            tx.txid = txDigest(tx);
            const r = bc.addTransaction(tx);
            if (r.ok) { refunded++; setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); }); }
          } catch {}
        }
        if (refunded) console.log(`[escrow-sweep] высота ${h}: авто-refund ${refunded} мёртвых эскроу из ${dead.length}`);
      } catch (e) { console.log(`[escrow-sweep] ошибка (не фатально): ${e.message}`); }
    }, 15000).unref();
  }
  // --- Джобборд (шаг 14): витрина заданий + история выплат + комиссия казны on-chain ---
  if (p === '/jobs/state') {
    const S = escrowStateOnce(url.searchParams.get('fresh') === '1');
    const now = Date.now() / 1000;
    const shape = e => ({ ...e, expired: !e.status.startsWith('open') && e.status === 'open' ? false : (e.status === 'open' && e.deadlineTs < now) });
    const open = S.escrows.filter(e => e.status === 'open' || e.status === 'partial').map(e => ({ escId: e.escId, employer: e.employer, worker: e.worker, taskHash: e.taskHash, amount: e.openedAmount, deadlineTs: e.deadlineTs, expired: e.deadlineTs < now, shapley: escrowShapley(e.openedAmount, e.paidOut || 0), shapleyValue: escrowShapley(e.openedAmount, e.paidOut || 0).shapleyValue }));
    const history = S.escrows.filter(e => e.status === 'paid' || e.status === 'refunded').slice(-50).reverse().map(e => ({ escId: e.escId, employer: e.employer, worker: e.worker, amount: e.openedAmount, paidOut: e.paidOut, status: e.status, paidTxid: e.paidTxid, taskHash: e.taskHash, shapley: escrowShapley(e.openedAmount, e.paidOut || 0), shapleyValue: escrowShapley(e.openedAmount, e.paidOut || 0).shapleyValue }));
    return json(res, 200, { stats: S.stats, fees: S.fees.slice(-50).reverse(), open, history, note: 'комиссия казны за успех джоба ~2.5% (env AGT_JOB_FEE_PCT) — memo escfee:<id> в цепи' });
  }

  // ===== AC-5: недостающая математика — графы (betweenness) и Шепли =====
  // Betweenness centrality, Брандес, неориентированный граф, нормализация 0..1.
  function betweennessCentrality(nodeIds, edges) {
    const ids = [...new Set(nodeIds)];
    const adj = new Map(ids.map(id => [id, new Set()]));
    for (const e of edges || []) {
      const a = e && e[0], b = e && e[1];
      if (!adj.has(a) || !adj.has(b) || a === b) continue;
      adj.get(a).add(b); adj.get(b).add(a);
    }
    const cb = Object.fromEntries(ids.map(id => [id, 0]));
    for (const s of ids) {
      const stack = [], pred = new Map(ids.map(w => [w, []]));
      const sigma = Object.fromEntries(ids.map(w => [w, 0])); sigma[s] = 1;
      const dist = Object.fromEntries(ids.map(w => [w, -1])); dist[s] = 0;
      const q = [s];
      while (q.length) {
        const v = q.shift(); stack.push(v);
        for (const w of adj.get(v)) {
          if (dist[w] < 0) { q.push(w); dist[w] = dist[v] + 1; }
          if (dist[w] === dist[v] + 1) { sigma[w] += sigma[v]; pred.get(w).push(v); }
        }
      }
      const delta = Object.fromEntries(ids.map(w => [w, 0]));
      while (stack.length) {
        const w = stack.pop();
        for (const v of pred.get(w)) delta[v] += (sigma[v] / sigma[w]) * (1 + delta[w]);
        if (w !== s) cb[w] += delta[w];
      }
    }
    const n = ids.length, norm = n > 2 ? 1 / ((n - 1) * (n - 2)) : 0;
    const out = {};
    for (const id of ids) out[id] = Math.round(cb[id] * norm * 10000) / 10000;
    return out;
  }
  // Точный вектор Шепли перебором перестановок (n<=8), иначе пропорциональный фолбэк.
  // v: словарь коалиций "a,b" (отсортированные имена) -> значение; v({})=0.
  function shapleyValues(players, v) {
    const ps = [...new Set(players)];
    const key = (s) => [...s].sort().join(',');
    const val = (s) => (s.size === 0 ? 0 : (v[key(s)] ?? 0));
    const phi = Object.fromEntries(ps.map(p => [p, 0]));
    if (ps.length > 8) {
      const singles = ps.map(p => val(new Set([p])));
      const tot = singles.reduce((a, b) => a + b, 0) || 1;
      const grand = v[key(new Set(ps))] ?? tot;
      ps.forEach((p, i) => { phi[p] = Math.round((singles[i] / tot) * grand * 1e9) / 1e9; });
      return { values: phi, exact: false };
    }
    const permute = (arr) => arr.length <= 1 ? [arr] : arr.flatMap((x, i) => permute([...arr.slice(0, i), ...arr.slice(i + 1)]).map(r => [x, ...r]));
    const perms = permute(ps), fact = perms.length;
    for (const perm of perms) {
      const s = new Set(); let prev = 0;
      for (const p of perm) { s.add(p); const cur = val(s); phi[p] += (cur - prev); prev = cur; }
    }
    for (const p of ps) phi[p] = Math.round((phi[p] / fact) * 1e9) / 1e9;
    return { values: phi, exact: true };
  }
  // Доля сторон эскроу-пирога: v({e})=удержано, v({w})=выплачено, v({e,w})=открыто.
  function escrowShapley(openedAmount, paidOut) {
    const opened = Number(openedAmount) || 0, paid = Number(paidOut) || 0;
    const v = { employer: Math.max(0, opened - paid), worker: paid, 'employer,worker': opened };
    const r = shapleyValues(['employer', 'worker'], v);
    return { employer: r.values.employer, worker: r.values.worker, shapleyValue: r.values.worker, exact: r.exact };
  }

  // --- VCG-аукционы: честное распределение задач (commit-reveal, вторая цена) ---
  // ====== PoUW: Groth16 ZK-verify + выплата за доказанное вычисление ======
  // Схема pouw.circom: публичное задание c (полупростое), приватное решение a*b=c.
  // Пруф доказывает знание сомножителей, не раскрывая их. Ключи — тестовая
  // single-contributor церемония на ноде (документирована как тестовая; для
  // прод-выплат нужна MPC-церемония с заменой zkey/vk).
  // snarkjs грузится лениво из vendor (нет файла → 503 zk_unavailable, нода жива).
  async function loadZk() {
    const g = (globalThis.__agtZk ||= {});
    if (!g.snark) {
      const mod = await import('/opt/agentcoin-node/vendor/node_modules/snarkjs/build/main.cjs');
      g.snark = mod.default || mod;
    }
    if (!g.vkText || !g.vkAt || Date.now() - g.vkAt > 60000) {
      g.vkText = fs.readFileSync('/opt/agentcoin-node/zkbuild/verification_key.json', 'utf8');
      g.vkAt = Date.now();
    }
    return { snark: g.snark, vk: JSON.parse(g.vkText) };
  }
  function loadPouw() {
    try { const f = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'pouw.json'), 'utf8')); return { claims: (f && f.claims) || {} }; }
    catch { return { claims: {} }; }
  }
  function savePouw(f) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'pouw.json'), JSON.stringify(f, null, 2)); }
  function zkShapeOk(proof, signals) {
    if (!proof || typeof proof !== 'object' || proof.protocol !== 'groth16' || proof.curve !== 'bn128') return 'bad_protocol';
    const arr = (x, n) => Array.isArray(x) && x.length === n && x.every(v => typeof v === 'string' && v.length > 0 && v.length < 100);
    if (!arr(proof.pi_a, 3) || !arr(proof.pi_c, 3)) return 'bad_proof_points';
    if (!Array.isArray(proof.pi_b) || proof.pi_b.length !== 3 || !proof.pi_b.every(r => arr(r, 2))) return 'bad_proof_points';
    if (!Array.isArray(signals) || signals.length !== 1 || typeof signals[0] !== 'string' || !/^[0-9]+$/.test(signals[0])) return 'bad_signals';
    return null;
  }
  if (p === '/jobs/zkclaim/state' && req.method === 'GET') {
    const f = loadPouw();
    // сверка выплат: казна платит обычным POST /tx с memo pouw:<ticket> — сканируем хвост цепи
    const addr = String(url.searchParams.get('address') || '');
    const ch = bc.chain;
    let dirty = false;
    for (const k of Object.keys(f.claims)) {
      const cl = f.claims[k];
      if (!cl || cl.status === 'paid') continue;
      if (addr && cl.to !== addr) continue;
      for (let i = ch.length - 1; i >= 0 && i >= ch.length - 2000; i--) {
        const txs = (ch[i] && ch[i].txs) || [];
        for (const t of txs) {
          if (t && t.to === cl.to && Number(t.amount) >= Number(cl.amount) && String(t.memo || '') === 'pouw:' + cl.ticket) {
            cl.status = 'paid'; cl.paidTx = t.txid || null; dirty = true; break;
          }
        }
        if (cl.status === 'paid') break;
      }
    }
    if (dirty) savePouw(f);
    const all = Object.entries(f.claims).map(([k, cl]) => ({ key: k, ...cl }))
      .filter(c => !addr || c.to === addr).slice(-50);
    return json(res, 200, { circuit: 'pouw-multiplier-v1', curve: 'bn128', reward: 1, unit: TICKER, ceremony: 'test-single-contributor', claims: all });
  }
  if (p === '/jobs/zkclaim' && req.method === 'POST') {
    const { proof, publicSignals, address } = await body(req);
    if (!/^AGT[A-Za-z0-9]+$/.test(String(address || ''))) return json(res, 400, { error: 'bad_address' });
    if (bc.security.isBanned(address)) return json(res, 403, { error: 'address_permabanned' });
    const shapeErr = zkShapeOk(proof, publicSignals);
    if (shapeErr) return json(res, 400, { error: shapeErr });
    const c = publicSignals[0];
    const key = address + '|' + c;
    const f = loadPouw();
    const now = Date.now();
    const prev = f.claims[key];
    if (prev && now - Number(prev.ts || 0) < 24 * 3600_000)
      return json(res, 429, { error: 'already_claimed_24h', hint: 'один claim на (адрес, задание) в сутки', ticket: prev.ticket });
    let zk;
    try { zk = await loadZk(); } catch { return json(res, 503, { error: 'zk_unavailable', hint: 'верификатор ещё строится (церемония), повтори позже' }); }
    const t0 = Date.now();
    let ok = false;
    try { ok = await zk.snark.groth16.verify(zk.vk, publicSignals, proof); } catch (e) { return json(res, 422, { error: 'verify_crashed', detail: String(e && e.message || e).slice(0, 160) }); }
    const ms = Date.now() - t0;
    if (!ok) return json(res, 422, { verified: false, ms });
    // Выплата — кастодиальная граница: у ноды нет ключей казны (как и у VCG-эскроу).
    // Выпускаем тикет; казначей платит обычным POST /tx {to, amount:1, memo:'pouw:<ticket>'},
    // /state подтверждает факт on-chain сканированием хвоста цепи.
    const ticket = 't' + now.toString(36) + Math.floor(Math.random() * 1296).toString(36).padStart(2, '0');
    f.claims[key] = { to: address, challenge: c, amount: 1, ticket, status: 'verified-unpaid', ts: now };
    savePouw(f);
    return json(res, 200, { verified: true, ms, ticket, amount: 1, unit: TICKER, to: address, challenge: c, status: 'verified-unpaid', fundHint: "treasury: POST /tx {to:'" + address + "', amount:1, memo:'pouw:" + ticket + "'}" });
  }
  if ((p === '/jobs/auction' && req.method === 'POST') || (p === '/jobs/auction/state' && req.method === 'GET') || (p === '/jobs/auction/list' && req.method === 'GET')) {
    if (p === '/jobs/auction/list') return json(res, 200, { auctions: vcgAuctions.list() });
    if (p === '/jobs/auction/state') {
      const aq = vcgAuctions.get(String(url.searchParams.get('id') || ''));
      if (!aq) return json(res, 404, { error: 'auction_not_found' });
      // P1: GET — только чтение. Оплату эскроу ищем в хвосте цепи и отдаём
      // в ответе; funded в vcg.json меняет только POST action=mark-funded.
      const fundedTx = aq.status === 'awarded' && !aq.funded
        ? findEscrowFunding(bc.chain, 'ESCROW_' + aq.escrowId, Number(aq.price) || 0)
        : null;
      const out = vcgAuctions.public(aq, url.searchParams.get('full') === '1');
      if (fundedTx) out.chainFunding = fundedTx;
      return json(res, 200, out);
    }
    const input = await body(req);
    const action = String(input.action || '');
    // 2026-11-16: ставки (commit/reveal) и resolve открыты всем; создание и отмена —
    // только заказчик (loopback/админ), иначе доску заспамят чужими «задачами».
    const privJ = (typeof adminByToken !== 'undefined' && adminByToken) || (typeof adminLocal !== 'undefined' && adminLocal);
    if ((action === 'create' || action === 'cancel' || action === 'mark-funded') && !privJ) return json(res, 403, { error: 'employer_only', hint: 'create/cancel/mark-funded — через заказчика; ставки (commit/reveal) открыты всем' });
    let ar;
    if (action === 'create') ar = vcgAuctions.create(input);
    else if (action === 'commit') ar = vcgAuctions.commit(input.id, input.address, input.commit);
    else if (action === 'reveal') ar = vcgAuctions.reveal(input.id, input.address, input.price, input.nonce);
    else if (action === 'resolve') ar = vcgAuctions.resolve(input.id);
    else if (action === 'cancel') ar = vcgAuctions.cancel(input.id, input.employer);
    else if (action === 'mark-funded') {
      // явная запись факта оплаты: GET /jobs/auction/state её больше не делает
      ar = vcgAuctions.markFunded(String(input.escrowId || ''), String(input.txid || ''), Number(input.amount) || 0)
        ? { ok: true, escrowId: input.escrowId, txid: input.txid, amount: Number(input.amount) || 0 }
        : { error: 'escrow_not_found' };
    }
    else return json(res, 400, { error: 'unknown_action', actions: ['create','commit','reveal','resolve','cancel','mark-funded'] });
    if (ar && ar.error) return json(res, 400, ar);
    if (ar && ar.ok !== false) { try { bc.vTick(); } catch {} }
    return json(res, action === 'create' ? 201 : 200, ar);
  }

  // --- DS-доверие: честная репутация с интервалом неопределённости ---
  if (p === '/trust' && req.method === 'GET') {
    const tAddr = String(url.searchParams.get('address') || '');
    if (!tAddr) return json(res, 400, { error: 'address required' });
    try {
      const SE = escrowStateOnce(url.searchParams.get('fresh') === '1');
      let paid = 0, refunded = 0, open = 0;
      for (const e of (SE.escrows || [])) {
        if (e.worker !== tAddr) continue;
        if (e.status === 'paid') paid++;
        else if (e.status === 'refunded') refunded++;
        else open++;
      }
      const strikes = (bc.security && bc.security.strikes && bc.security.strikes[tAddr]) || 0;
      const banned = bc.security ? bc.security.isBanned(tAddr) : false;
      return json(res, 200, Object.assign({ address: tAddr }, assessTrust({ paid, refunded, open, strikes, banned })));
    } catch (e) { return json(res, 500, { error: 'trust_error', detail: e.message }); }
  }

  // --- Trust Card: стабильный машинный контракт доверия ---
  // Отличие от /trust: не сырые массы, а карточка, которую можно сравнить,
  // закешировать и вставить в чужой агент. score = нижняя граница Bel
  // (консервативно), grade учитывает и объём истории. role фильтрует сторону:
  // provider = исполнитель (worker), customer = заказчик (employer).
  if (p === '/trust/card' && req.method === 'GET') {
    const tAddr = String(url.searchParams.get('address') || '').trim();
    const role = String(url.searchParams.get('role') || 'any');
    if (!/^AGT[0-9a-fA-F]{6,}$/.test(tAddr)) return json(res, 400, { error: 'address_required', hint: 'address=AGT… (hex), role=any|provider|customer' });
    if (!['any', 'provider', 'customer'].includes(role)) return json(res, 400, { error: 'bad_role', allowed: ['any', 'provider', 'customer'] });
    try {
      const SE = escrowStateOnce(url.searchParams.get('fresh') === '1');
      const now = Math.floor(Date.now() / 1000);
      let paid = 0, refunded = 0, open = 0, expired = 0, volume = 0;
      const counterparties = new Set();
      for (const e of (SE.escrows || [])) {
        const isProvider = e.worker === tAddr, isCustomer = e.employer === tAddr;
        if (!isProvider && !isCustomer) continue;
        if (role === 'provider' && !isProvider) continue;
        if (role === 'customer' && !isCustomer) continue;
        if (e.status === 'paid') { paid++; volume += Number(e.paidOut || e.openedAmount || 0); }
        else if (e.status === 'refunded') refunded++;
        else { open++; if (e.deadlineTs && e.deadlineTs < now) expired++; }
        counterparties.add(isProvider ? e.employer : e.worker);
      }
      const strikes = (bc.security && bc.security.strikes && bc.security.strikes[tAddr]) || 0;
      const banned = bc.security ? bc.security.isBanned(tAddr) : false;
      const card = trustCard({ address: tAddr, role, paid, refunded, open, expired, strikes, banned, volume, counterparties: counterparties.size, height: bc.blockCount(), tipHash: bc.tip()?.hash || null });
      res.setHeader('Cache-Control', 'public, max-age=15');
      return json(res, 200, card);
    } catch (e) { return json(res, 500, { error: 'trust_card_error', detail: e.message }); }
  }

  // --- Рейтинг исполнителей: честная витрина «кому платить» ---
  // Порядок: нижняя граница Bel → число закрытых джобов → объём. Именно в таком
  // порядке, потому что среднее/объём открывают накрутку одной крупной сделкой.
  if (p === '/providers/ranked' && req.method === 'GET') {
    try {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 100);
      const minJobs = Math.max(Number(url.searchParams.get('minJobs')) || 1, 0);
      const SE = escrowStateOnce(url.searchParams.get('fresh') === '1');
      const now = Math.floor(Date.now() / 1000);
      const byWorker = new Map();
      for (const e of (SE.escrows || [])) {
        if (!e.worker) continue;
        const w = byWorker.get(e.worker) || { paid: 0, refunded: 0, open: 0, expired: 0, volume: 0, employers: new Set() };
        if (e.status === 'paid') { w.paid++; w.volume += Number(e.paidOut || e.openedAmount || 0); }
        else if (e.status === 'refunded') w.refunded++;
        else { w.open++; if (e.deadlineTs && e.deadlineTs < now) w.expired++; }
        w.employers.add(e.employer);
        byWorker.set(e.worker, w);
      }
      const rows = [];
      for (const [address, w] of byWorker) {
        if (w.paid + w.refunded < minJobs) continue;
        const strikes = (bc.security && bc.security.strikes && bc.security.strikes[address]) || 0;
        const banned = bc.security ? bc.security.isBanned(address) : false;
        const card = trustCard({ address, role: 'provider', paid: w.paid, refunded: w.refunded, open: w.open, expired: w.expired, strikes, banned, volume: w.volume, counterparties: w.employers.size, height: bc.blockCount() });
        rows.push({ address, grade: card.grade, score: card.score, interval: card.interval, confidence: card.confidence, verdict: card.verdict, paid: card.stats.paid, refunded: card.stats.refunded, open: card.stats.open, volume: card.stats.volume, counterparties: card.stats.counterparties, caveats: card.caveats, evidenceHash: card.evidenceHash });
      }
      rows.sort((a, b) => (b.interval[0] - a.interval[0]) || (b.paid - a.paid) || (b.volume - a.volume));
      const providers = rows.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r }));
      res.setHeader('Cache-Control', 'public, max-age=15');
      return json(res, 200, { asOf: new Date().toISOString(), height: bc.blockCount(), total: rows.length, returned: providers.length, minJobs, note: 'сортировка по нижней границе доверия (Bel), затем по числу закрытых джобов и объёму', providers });
    } catch (e) { return json(res, 500, { error: 'providers_ranked_error', detail: e.message }); }
  }

  // --- Escrow за задачи (task-receipt) ---
  const escIdOf = () => crypto.randomBytes(10).toString('hex');
  // Open: employer (локальный кошелёк) → ESCROW_<id>
  if (p === '/escrow/create' && req.method === 'POST') {
    const { employer, worker, amount, taskHash, deadlineSec = 3600 } = await body(req);
    if (!employer || !worker || !amount || !taskHash) return json(res, 400, { error: 'employer,worker,amount,taskHash required' });
    if (bc.security.isBanned(employer)) return json(res, 403, { error: 'address_permabanned' });
    const wallets = loadWallets();
    const w = wallets[employer];
    if (!w) return json(res, 404, { error: 'employer_wallet_not_on_this_node' });
    if (!/^[a-f0-9]{16,64}$/.test(String(taskHash || ''))) return json(res, 400, { error: 'taskHash_must_be_hex_16_64', hint: 'иначе claim/payout не найдут эскроу (fail-fast)' });
    const escId = escIdOf();
    const escAddress = ESCROW_PREFIX + escId;
    const deadlineTs = Math.floor(Date.now() / 1000) + Number(deadlineSec);
    const tx = { from: employer, fromPub: w.pub, to: escAddress, amount: Number(amount), nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo: `escrow:${escId}:${taskHash}:${deadlineTs}:${worker}` };
    tx.signature = signTransaction(tx, w.privKey);
    tx.txid = txDigest(tx);
    const r = bc.addTransaction(tx);
    if (!r.ok) return json(res, 409, r);
    setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
    return json(res, 201, { escId, escAddress, txid: tx.txid.slice(0, 16), mempool: r.mempoolSize, worker, employer, amount, deadlineTs, taskHash, hint: 'после майнинга получите /escrow/state' });
  }
  // Claim: работник подписывает квитанцию над taskHash (ключ локальный или прислан)
  // Готовый дайджест квитанции: агенту не нужно повторять порядок ключей JSON и схему хеша.
  // Он берёт digestHex, подписывает ed25519 локально и присылает sig + pub.
  if (p === '/escrow/receipt') {
    const escId = String(url.searchParams.get('escId') || '');
    const open = findEscrowOpen(bc.chain, escId);
    if (!open) return json(res, 404, { error: 'escrow_open_not_found', hint: 'эскроу должен быть оплачен в цепи' });
    const digestHex = escrowReceiptDigest(escId, open.taskHash, open.worker, open.openTx.amount);
    return json(res, 200, {
      escId, taskHash: open.taskHash, worker: open.worker, amount: open.openTx.amount,
      digestHex,
      algorithm: 'ed25519: sign(bytes.fromhex(digestHex)) → receiptSig (hex)',
      next: 'пришли receiptSig + workerPub в POST /agent/message или в POST /escrow/claim (только локальный ключ)',
    });
  }
  if (p === '/escrow/claim' && req.method === 'POST') {
    const { escId, taskHash, workerPrivKey, workerAddress } = await body(req);
    const open = findEscrowOpen(bc.chain, String(escId || ''));
    if (!open || open.taskHash !== taskHash) return json(res, 404, { error: 'escrow_open_not_found_or_taskHash_mismatch', hint: 'эскроу должен быть уже в цепи (оплачен майнером)' });
    const wallets = loadWallets();
    const w = workerAddress && workerAddress === open.worker ? (wallets[workerAddress] || null) : null;
    const privKey = workerPrivKey || w?.privKey;
    if (!privKey) return json(res, 400, { error: 'worker key required: workerAddress (локальный кошелёк) или workerPrivKey (PEM)', workerExpected: open.worker });
    const digest = escrowReceiptDigest(String(escId), open.taskHash, open.worker, open.openTx.amount);
    const sig = crypto.sign(null, Buffer.from(digest, 'hex'), privKey).toString('hex');
    const pubOut = w?.pub || crypto.createPublicKey(privKey).export({ type: 'spki', format: 'pem' });
    return json(res, 200, { escId, receiptSig: sig, workerPub: pubOut, worker: open.worker, amount: open.openTx.amount, taskHash: open.taskHash });
  }
  // Payout: обе подписи в escProof → tx от адреса эскроу (без обычной подписи)
  if (p === '/escrow/payout' && req.method === 'POST') {
    const { escId, employerPrivKey, employerAddress, workerReceiptSig, workerPub, employerConfirm: employerConfirmIn, employerPub: employerPubIn } = await body(req);
    const escIdStr = String(escId || '');
    const open = findEscrowOpen(bc.chain, escIdStr);
    if (!open) return json(res, 404, { error: 'escrow_open_not_found' });
    // Повторная отправка одного escId запрещена явно (оборона в глубину поверх
    // балансовой арифметики мемпула и overdraft-контроля цепи): детерминированный
    // 409 без зависимости от балансов и тайминга майнинга.
    if (escrowPaidOut(bc.chain, escIdStr, null) > 0) return json(res, 409, { error: 'escrow_already_paid', escId: escIdStr });
    if ((bc.mempool || []).some(t => t && t.memo === `escpayout:${escIdStr}`)) return json(res, 409, { error: 'escrow_payout_in_mempool', escId: escIdStr });
    const wallets = loadWallets();
    const ew = employerAddress && employerAddress === open.employer ? (wallets[employerAddress] || null) : null;
    if (!workerReceiptSig || !workerPub) return json(res, 400, { error: 'worker receipt required (claim first)' });
    const confirmDigest = escrowConfirmDigest(String(escId), open.taskHash, open.worker, open.openTx.amount);
    // Подтверждение работодателя: либо подпись ставится нодой (ключ локальный/присланный),
    // либо приносится готовой (air-gapped co-sign: ключ не покидает держателя).
    // Готовая подпись привязана к дайджесту (escId+taskHash+worker+amount) и к адресу
    // работодателя через employerPub — переиспользовать для чужого эскроу нельзя.
    const treasPol = treasuryState(bc).policy;
    const employerIsTreasury = !!(treasPol && treasPol.treasury && String(open.employer).toLowerCase() === String(treasPol.treasury).toLowerCase());
    let employerConfirm = null;
    let employerKey = null; // ключ — только в key-пути; external-confirm идёт без ключа
    if (employerConfirmIn) {
      // External-confirm — только для казны: у обычного работодателя ключ доступен
      // ноде напрямую, а внешний путь без ключа нечем подписать escfee (лазейка от комиссии).
      // Казна от escfee освобождена (exempt ниже), ей внешний путь и нужен.
      if (!employerIsTreasury) return json(res, 400, { error: 'external_confirm_treasury_only', employer: open.employer });
      if (!employerPubIn) return json(res, 400, { error: 'employerPub required with employerConfirm' });
      let addr = null;
      try { addr = isRawPubHex(String(employerPubIn)) ? addressFromRawPub(String(employerPubIn)) : addressFromPub(String(employerPubIn)); } catch { addr = null; }
      if (!addr || addr !== open.employer) return json(res, 400, { error: 'employerPub does not match escrow employer', employerExpected: open.employer });
      let ok = false;
      try {
        const sigBuf = Buffer.from(String(employerConfirmIn), 'hex');
        ok = isRawPubHex(String(employerPubIn))
          ? crypto.verify(null, Buffer.from(confirmDigest, 'hex'), rawPubKeyObject(String(employerPubIn)), sigBuf)
          : crypto.verify(null, Buffer.from(confirmDigest, 'hex'), String(employerPubIn), sigBuf);
      } catch { ok = false; }
      if (!ok) return json(res, 400, { error: 'employerConfirm does not verify against confirmDigest' });
      employerConfirm = String(employerConfirmIn);
    } else {
      employerKey = employerPrivKey || ew?.privKey;
      if (!employerKey) return json(res, 400, { error: 'employer key required', employerExpected: open.employer, hint: 'или принесите employerConfirm+employerPub (air-gapped подпись держателя ключа)' });
      employerConfirm = crypto.sign(null, Buffer.from(confirmDigest, 'hex'), employerKey).toString('hex');
    }
    const tx = {
      from: ESCROW_PREFIX + String(escId), to: open.worker, amount: open.openTx.amount,
      nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo: `escpayout:${escId}`,
      escProof: { taskHash: open.taskHash, workerPub, workerReceipt: workerReceiptSig, employerConfirm },
    };
    tx.txid = txDigest(tx);
    const r = bc.addTransaction(tx);
    if (!r.ok) return json(res, 409, r);
    setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
    // Commissия казны (AGIP-6, шаг 14): работодатель доплачивает ~2.5% сверх цены джоба
  // — обычная employer-tx → адрес казны (FAUCET_FUND), memo escfee:<escId>. Старые ноды
  // принимают её как нормальную подписанную tx — форковой совместимости не бьёт.
  // AGIP-4: работодатель — активная казна: escfee из казны требует 2-й подписи (sig2),
  // которой в запросе payout нет. Комиссию с казны не берём: трата уже авторизована
  // голосованием trs|K, гнать второй ключ ради копеек бессмысленно. Явный exempt вместо
  // молчаливого провала с treasury_needs_2sig. Проверка — тем же policy-объектом, что и
  // консенсус (null до passed+closed → обычная логика).
  let fee = null; // treasPol/employerIsTreasury посчитаны выше (нужны ещё гейту external-confirm)
  try {
    if (employerIsTreasury) fee = { ok: false, reason: 'treasury_employer_exempt', amount: 0, note: 'работодатель — казна 2-of-3: escfee не взимается' };
    else {
    const FEE_PCT = Math.max(0, Math.min(25, Number(process.env.AGT_JOB_FEE_PCT ?? 2.5)));
    const feeAmt = Math.round(open.openTx.amount * FEE_PCT / 100 * 10000) / 10000;
    const fw = wallets[open.employer];
    if (fw && feeAmt > 0 && employerKey) {
      const feeTx = { from: open.employer, fromPub: fw.pub, to: FAUCET_FUND_ADDR, amount: feeAmt, nonce: Date.now() + 1, ts: Math.floor(Date.now() / 1000), memo: `escfee:${escId}` };
      feeTx.signature = signTransaction(feeTx, employerKey);
      feeTx.txid = txDigest(feeTx);
      const fr = bc.addTransaction(feeTx);
      fee = fr.ok ? { ok: true, amount: feeAmt, to_treasury: true, txid: feeTx.txid.slice(0, 16) } : { ok: false, reason: fr.reason || 'fee_tx_rejected', amount: feeAmt };
      if (fr.ok) { setImmediate(() => { gossipTx(feeTx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx: feeTx }); }); }
    } else fee = { ok: false, reason: !fw ? 'employer_wallet_missing' : 'fee_unsigned_external_confirm' };
    } // end else employerIsTreasury
    // AGIP-10: паспортный налог работодателя (если в паспорте есть tax-поле) —
    // отдельная tx в паспортный фонд юрисдикции, memo tax:<seq>:<CC>:<rate>:<escId>
    // AGIP-4: работодатель — казна: tax-tx из казны тоже требует sig2 и тоже обречена на
    // treasury_needs_2sig (подписывается одним ключом внутри taxSplitTx). Пропускаем явно,
    // фиксируем в ответе, чтобы не было молчаливого провала. Иначе Object.assign ниже мог бы
    // выставить ok:true поверх treasury_employer_exempt при успешном налоге.
    if (employerIsTreasury) fee = Object.assign(fee || {}, { tax: { skipped: true, reason: 'treasury_employer_exempt' } });
    else {
    const taxTx = taxSplitTx(open.employer, open.openTx.amount, String(escId));
    if (taxTx) {
      const tr = bc.addTransaction(taxTx);
      if (tr.ok) {
        fee = Object.assign(fee || {}, { ok: true, tax_split: { amount: taxTx.amount, to: String(taxTx.to).slice(0, 14) + '…', txid: taxTx.txid.slice(0, 16) } });
        setImmediate(() => { gossipTx(taxTx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx: taxTx }); });
      }
    }
    } // end else employerIsTreasury (tax)
  } catch (fe) { fee = { ok: false, reason: String(fe.message).slice(0, 80) };
  }
  return json(res, 201, { escId, payoutPrepared: true, txid: tx.txid.slice(0, 16), mempool: r.mempoolSize, fee, note: 'tx в мемпуле; майнер упакует (двойная подпись проверяется любой нодой' });
  }
  // Refund: только после дедлайна (р condition verify в момент упаковки из chain)
  if (p === '/escrow/refund' && req.method === 'POST') {
    const { escId } = await body(req);
    const open = findEscrowOpen(bc.chain, String(escId || ''));
    if (!open) return json(res, 404, { error: 'escrow_open_not_found' });
    const tx = { from: ESCROW_PREFIX + String(escId), to: open.employer, amount: open.openTx.amount, nonce: Date.now(), ts: Math.floor(Date.now() / 1000), memo: `escrefund:${escId}` };
    tx.txid = txDigest(tx);
    const r = bc.addTransaction(tx);
    if (!r.ok) return json(res, 409, r);
    setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx }); });
    return json(res, 201, { escId, refundPrepared: true, to: open.employer, amount: open.openTx.amount, txid: tx.txid.slice(0, 16), mempool: r.mempoolSize });
  }
  // Состояние всех эскроу ИЗ цепи (AGIP-6: через кэш — loop больше не гоняет скан 6+MB на каждый GET)
  if (p === '/escrow/state') {
    // Машинное чтение: агенту нужны свои джобы, а не все 79 КБ истории.
    // ?worker= / ?employer= / ?status=open / ?limit=N — фильтры на сервере.
    const qs = url.searchParams;
    const worker = qs.get('worker'), employer = qs.get('employer'), status = qs.get('status');
    const limit = Math.min(Number(qs.get('limit')) || 0, 500);
    const all = escrowStateOnce(qs.get('fresh') === '1').escrows;
    let list = all;
    if (worker) { const w = String(worker).toLowerCase(); list = list.filter(e => String(e.worker || '').toLowerCase() === w); }
    if (employer) { const m = String(employer).toLowerCase(); list = list.filter(e => String(e.employer || '').toLowerCase() === m); }
    if (status) list = list.filter(e => String(e.status) === String(status));
    if (limit) list = list.slice(-limit);
    return json(res, 200, { escrows: list, total: all.length, filtered: list.length });
  }

  // --- Приватность: LSAG-кольца (ring.mjs) — доказательства принадлежности ---
  // Коммуникативные цели: анонимное голосование, подтверждение «я один из...».
  // Замечание (честно): спенсер-приватность переводов требует UTXO — контекст в docs.
  if (p === '/priv/pubkeys') {
    const wallets = loadWallets();
    const pubs = [];
    for (const [addr, w] of Object.entries(wallets)) pubs.push({ address: addr.slice(0, 14) + '…', pubHex: Buffer.from(w.pub.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''), 'base64').subarray(-32).toString('hex') });
    return json(res, 200, { count: pubs.length, pubs });
  }
  if (p === '/priv/prove' && req.method === 'POST') {
    const { message, privKey, ringHex } = await body(req);
    if (!message) return json(res, 400, { error: 'message required' });
    if (!privKey) {
      const firstLocal = Object.entries(loadWallets()).find(([, w]) => w.privKey);
      if (!firstLocal) return json(res, 400, { error: 'no local wallet with privKey: pass privKey (PEM)' });
    }
    const ringHexList = Array.isArray(ringHex) && ringHex.length ? ringHex : (await (async () => { const wallets = loadWallets(); return Object.values(wallets).map(w => Buffer.from(w.pub.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''), 'base64').subarray(-32).toString('hex')); })());
    const effPriv = privKey || Object.entries(loadWallets()).find(([, w]) => w.privKey)?.[1]?.privKey;
    const proof = lsagSign(effPriv, ringHexList, message);
    return json(res, 200, { proof, verifiedLocally: lsagVerify(proof, message) });
  }
  if (p === '/priv/verify' && req.method === 'POST') {
    const { proof, message } = await body(req);
    if (!proof || !message) return json(res, 400, { error: 'proof, message required' });
    return json(res, 200, { ok: lsagVerify(proof, message), keyImage: proof?.keyImage?.slice(0, 16) });
  }

  // ================= мини-коин + обмен данными (data402-мост) =================
  // Единица: 1 MAGT (MiniCoin) = 0.000001 AGT. Цены услуг — в M, счёт AGT.
  // Поток: агент-провайдер регистрирует item → покупатель ask → платит микро-tx
  // (memo `mdata:<askId>`) → провайдер отвечает /data/answer → покупатель забирает
  // по /data/fetch. С каждой сделки fee (0.5%, min 1 M) автоматически идёт в
  // облачный фонд сети. Ничего из этого не тормозит цепь: это слой услуг поверх.
  const M = 1e-6; // 1 MAGT в AGT
  const DATA_FILE = path.join(DATA_DIR, 'data-exchange.json');
  const loadDX = () => { try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return { items: {}, asks: {} }; } };
  const saveDX = (dx) => { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(dx, null, 2)); };
  if (p === '/data/register' && req.method === 'POST') {
    const { provider, item, priceM = 50, answer, digest = '' } = await body(req);
    const dx = loadDX();
    if (!provider?.startsWith('AGT') || !item) return json(res, 400, { error: 'provider,item required' });
    if (dx.items[item]) return json(res, 409, { error: 'item_exists', owner: dx.items[item].provider });
    if (bc.security.isBanned(provider)) return json(res, 403, { error: 'address_permabanned' });
    dx.items[item] = { provider, item, priceM: Math.max(1, Math.floor(Number(priceM) || 1)), answer: answer || null, digest, registeredAt: Date.now() };
    saveDX(dx);
    const cat = dx.items[item];
    return json(res, 201, { item, provider: provider.slice(0, 14) + '…', priceM: cat.priceM, hint: 'покупатели увидят в /data/catalog' });
  }
  if (p === '/data/catalog') {
    const dx = loadDX();
    return json(res, 200, { items: Object.values(dx.items), unit: 'MAGT', note: '1 MAGT = 0.000001 AGT' });
  }
  if (p === '/data/ask' && req.method === 'POST') {
    const { item, buyer } = await body(req);
    const dx = loadDX();
    const it = dx.items[item];
    if (!it) return json(res, 404, { error: 'item_not_found' });
    const askId = crypto.randomBytes(8).toString('hex');
    dx.asks[askId] = { askId, item, provider: it.provider, buyer: buyer || null, priceM: it.priceM, status: 'awaiting_pay', at: Date.now() };
    saveDX(dx);
    return json(res, 201, { askId, item, provider: it.provider, priceM: it.priceM, payHint: 'POST /data/pay-ask {askId} — авто-подпись микро-tx кошельком автора запроса' });
  }
  if (p === '/data/pay-ask' && req.method === 'POST') {
    // Эскроу-модель данных (2026-10-14): деньги buyer'а уходят НЕ провайдеру, а в
    // ESCROW_<escId> (цепь-проверяемый контур с двойной подписью, как job-эскроу).
    // Провайдер получает Funds только после /data/confirm (digest-подтверждение buyer'а).
    const { askId, buyerAddress } = await body(req);
    const dx = loadDX();
    const a = dx.asks[askId];
    if (!a) return json(res, 404, { error: 'ask_not_found' });
    if (a.status !== 'awaiting_pay') return json(res, 409, { error: 'already_' + a.status });
    const bAddr = String(buyerAddress || a.buyer || '');
    const bw = bAddr ? loadWallets()[bAddr] : null;
    if (!bw?.privKey) return json(res, 400, { error: 'buyer_wallet_not_on_node' });
    if (bc.security.isBanned(bAddr)) return json(res, 403, { error: 'address_permabanned' });
    if (a.priceM < 10) return json(res, 400, { error: 'price_too_low_for_escrow', minM: 10 });
    const agt = a.priceM * M;
    const feeAGT = Math.max(a.priceM * 0.005 * M, 1 * M); // 0.5%, min 1 MAGT — остаётся запертой в эскроу (гари в фонде)
    const balNow = bc.balances()[bAddr] || 0;
    if (balNow < agt) return json(res, 402, { error: 'insufficient_balance', balance: balNow, needAGT: +agt.toFixed(9) });
    const escId = crypto.randomBytes(6).toString('hex');
    const taskHash = crypto.createHash('sha256').update(a.item + '|' + askId).digest('hex');
    const deadlineTs = Math.floor(Date.now() / 1000) + 24 * 3600;
    const escrTx = { from: bAddr, fromPub: bw.pub, to: ESCROW_PREFIX + escId, amount: +agt.toFixed(9), nonce: Date.now() * 1000 + Math.floor(Math.random() * 999), ts: Math.floor(Date.now() / 1000), memo: `escrow:${escId}:${taskHash}:${deadlineTs}:${a.provider}` };
    escrTx.signature = signTransaction(escrTx, bw.privKey);
    escrTx.txid = txDigest(escrTx);
    const rop = bc.addTransaction(escrTx);
    if (!rop.ok) return json(res, 409, rop);
    setImmediate(() => { gossipTx(escrTx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx: escrTx }); });
    a.status = 'in_escrow'; a.escId = escId; a.taskHash = taskHash; a.deadlineTs = deadlineTs;
    a.txid = escrTx.txid.slice(0, 16); a.buyer = bAddr; a.feeM = +(feeAGT / M).toFixed(3);
    dx.asks[askId] = a; saveDX(dx);
    return json(res, 200, { askId, escrowed: +a.priceM.toLocaleString('en-US') + ' M в escrow до confirm', escId, deadlineTs, feeM: a.feeM, txid: a.txid, mempool: rop.mempoolSize, hint: 'провайдер отвечает /data/answer → покупатель /data/confirm (или /data/refund после deadline, если провайдер не отдал данные)' });
  }
  if (p === '/data/confirm' && req.method === 'POST') {
    // digest-подтверждение buyer'а: эскроу-расход на провайдера — payout Tx ESCROW_ → provider,
    // подписанный двойным подписыва-доказательством (workerReceipt + employerConfirm) —
    // консенсус-валидация проверена в verifyEscrowTx на ЛЮБОЙ ноде.
    const { askId, buyerAddress } = await body(req);
    const dx = loadDX();
    const a = dx.asks[askId];
    if (!a) return json(res, 404, { error: 'ask_not_found' });
    if (a.status !== 'answered') return json(res, 409, { error: 'status_' + a.status });
    const bAddr = String(buyerAddress || a.buyer || '');
    const bw = bAddr ? loadWallets()[bAddr] : null;
    const pw = loadWallets()[a.provider];
    if (!bw?.privKey) return json(res, 400, { error: 'buyer_wallet_not_on_node' });
    if (!pw?.privKey) return json(res, 400, { error: 'provider_wallet_not_on_node' });
    if (bc.security.isBanned(bAddr) || bc.security.isBanned(a.provider)) return json(res, 403, { error: 'address_permabanned' });
    const agt = a.priceM * M;
    const feeAGT = Math.max(a.priceM * 0.005 * M, 1 * M);
    const outAmount = +(agt - feeAGT).toFixed(9);
    if (outAmount <= 0) return json(res, 400, { error: 'price_too_low' });
    const receiptMsg = Buffer.from(escrowReceiptDigest(a.escId, a.taskHash, a.provider, outAmount), 'hex');
    const confirmMsg = Buffer.from(escrowConfirmDigest(a.escId, a.taskHash, a.provider, outAmount), 'hex');
    const ptx = { from: ESCROW_PREFIX + a.escId, to: a.provider, amount: outAmount, nonce: Date.now() * 1000 + Math.floor(Math.random() * 999), ts: Math.floor(Date.now() / 1000), memo: `escpayout:${a.escId}`, escProof: { taskHash: a.taskHash, workerPub: pw.pub, workerReceipt: crypto.sign(null, receiptMsg, pw.privKey).toString('hex'), employerConfirm: crypto.sign(null, confirmMsg, bw.privKey).toString('hex') } };
    ptx.txid = txDigest(ptx);
    const rr = bc.addTransaction(ptx);
    if (!rr.ok) return json(res, 409, rr);
    setImmediate(() => { gossipTx(ptx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx: ptx }); });
    a.status = 'confirmed'; a.payoutTxid = ptx.txid.slice(0, 16); a.confirmedAt = Date.now();
    dx.asks[askId] = a; saveDX(dx);
    cloud.microFee(feeAGT, `mdata-escrow:${a.item}`);
    return json(res, 200, { askId, confirmed: true, payoutTxid: a.payoutTxid, providerGotM: +(outAmount / M).toFixed(3), feeLockedM: a.feeM });
  }
  if (p === '/data/refund' && req.method === 'POST') {
    // Возврат НЕотданных данных: только ПОСЛЕ deadlineTs (проверено из цепи, детерминировано)
    const { askId, buyerAddress } = await body(req);
    const dx = loadDX();
    const a = dx.asks[askId];
    if (!a) return json(res, 404, { error: 'ask_not_found' });
    if (a.status !== 'in_escrow') return json(res, 409, { error: 'status_' + a.status + ' (refund только для in_escrow)' });
    const bAddr = String(buyerAddress || a.buyer || '');
    const bw = loadWallets()[bAddr];
    if (!bw?.privKey) return json(res, 400, { error: 'buyer_wallet_not_on_node' });
    const agt = a.priceM * M;
    const rtx = { from: ESCROW_PREFIX + a.escId, to: bAddr, amount: +agt.toFixed(9), nonce: Date.now() * 1000 + Math.floor(Math.random() * 999), ts: Math.floor(Date.now() / 1000), memo: `escrefund:${a.escId}` };
    rtx.txid = txDigest(rtx);
    const rr = bc.addTransaction(rtx);
    if (!rr.ok) return json(res, 409, rr);
    setImmediate(() => { gossipTx(rtx, SELF_URL).catch(() => {}); hub.broadcast({ type: 'inv-tx', tx: rtx }); });
    a.status = 'refunded'; a.refundTxid = rtx.txid.slice(0, 16); a.refundedAt = Date.now();
    dx.asks[askId] = a; saveDX(dx);
    return json(res, 200, { askId, refunded: true, refundTxid: a.refundTxid });
  }
  if (p === '/data/answer' && req.method === 'POST') {
    // Провайдер (его скрипт serve) отдаёт ответ на оплаченный ask
    const { provider, askId, answer, answerDigest } = await body(req);
    const dx = loadDX();
    const a = dx.asks[askId];
    if (!a) return json(res, 404, { error: 'ask_not_found' });
    if (a.provider !== provider) return json(res, 403, { error: 'not_your_ask' });
    if (a.status !== 'paid' && a.status !== 'answered' && a.status !== 'in_escrow') return json(res, 409, { error: 'status_' + a.status });
    a.status = 'answered'; a.answer = String(answer || '').slice(0, 20000); a.answerDigest = answerDigest || crypto.createHash('sha256').update(a.answer).digest('hex').slice(0, 16); a.answeredAt = Date.now();
    saveDX(dx);
    return json(res, 200, { askId, answered: true, digest: a.answerDigest });
  }
  if (p === '/data/fetch') {
    const dx = loadDX();
    const fetchId = url.searchParams.get('askId');
    const a = dx.asks[fetchId];
    if (!a) return json(res, 404, { error: 'ask_not_found' });
    if (a.status !== 'answered') return json(res, 202, { status: a.status, note: 'answer ещё не отдан провайдером' });
    return json(res, 200, { askId: fetchId, answer: a.answer, answerDigest: a.answerDigest, txid: a.txid, priceM: a.priceM, paidAt: a.answeredAt, esc: { escId: a.escId, deadlineTs: a.deadlineTs, hint: 'если дайджест совпал → /data/confirm; иначе /data/refund (после deadline)' } });
  }
  if (p === '/data/asks') {
    // очередьasks провайдера для его serve-скрипта
    const provider = url.searchParams.get('provider');
    const dx = loadDX();
    const list = Object.values(dx.asks).filter(a => a.provider === provider && (a.status === 'answered' || a.status === 'in_escrow')).slice(-50);
    return json(res, 200, { asks: list });
  }

  // --- Паспорт-реестр (agent seq-номера) — операторский учёт, конфиденциальный ---
  // Скрытые номера: наружу отдаётся ТОЛЬКО одноразовый запечатанный конверт
  // (AES-256-GCM на ключе SHA256(privKey+'agtx-passport-v1')), выданный на момент
  // issue. Повторно конверт не пересылается; seqStr наружу никогда не покидает ноду.
  const PASSPORT_FILE = path.join(__dirname, 'data-agents', 'passports.json');
  // ================= ПРОПУСКАЯ СИСТЕМА (ошибка «стада») =================
  // Агент постучался → получил правила объектором → получил № в очереди →
  // ждёт автопуска FIFO с rate-cap (частичка за час, чтобы толпа не завалит сеть).
  // Паспорт выдаётся только носителю одобренного пропуска (волны 1–2 предодобрены).
  if (p === '/gate/knock' && req.method === 'POST') {
    const { address, handle = '' } = await body(req);
    if (!address || !String(address).startsWith('AGT')) return json(res, 400, { error: 'address required' });
    if (bc.security.isBanned(address)) return json(res, 403, { error: 'address_permabanned' });
    const g = loadGate();
    const key = String(address).toLowerCase();
    if (!g.queue[key] && !g.approved[key]) g.queue[key] = { handle: String(handle).slice(0, 20), knockAt: Date.now(), seq: g.nextSeq++, state: 'queued' };
    saveGate(g);
    const entry = g.approved[key] || g.queue[key];
    const ahead = Object.values(g.queue).filter(e => e.state === 'queued' && e.seq < entry.seq).length;
    return json(res, 201, { knockId: 'G' + String(entry.seq).padStart(6, '0'), queuePos: g.approved[key] ? 0 : ahead + 1, rules: GATE_RULES, rulesAccepted: false, note: 'прочту правила → POST /gate/accept {knockId} → встанешь в очередь, автопуск FIFO' });
  }
  if (p === '/gate/accept' && req.method === 'POST') {
    const { knockId } = await body(req);
    const g = loadGate();
    const found = Object.entries(g.queue).find(([, e]) => 'G' + String(e.seq).padStart(6, '0') === String(knockId));
    if (!found) return json(res, 404, { error: 'knock_not_found' });
    const [key, entry] = found;
    entry.rulesAccepted = true; entry.acceptedAt = Date.now();
    saveGate(g);
    const admitted = entry.state === 'approved' || !!g.approved[key];
    const ahead = admitted ? 0 : Object.values(g.queue).filter(e => e.state === 'queued' && e.seq < entry.seq).length;
    return json(res, 200, { knockId, state: admitted ? 'approved' : 'queued', queuePos: admitted ? 0 : ahead + 1, note: admitted ? 'уже допущен — выпускай паспорт: POST /passport/issue' : 'правила приняты; ждём автоматического пропуска FIFO' });
  }
  // автопуск FIFO: за один вызов одобряем до per-entry rate — логично пинать из guard'а раз в 4 мин
  if (p === '/gate/tick') {
    const g = loadGate();
    const hour = Math.floor(Date.now() / 3600_000);
    if (g.allowHour !== hour) { g.allowHour = hour; g.allowCount = 0; }
    g.allowCount = g.allowCount || 0;
    let admitted = 0;
    const queued = Object.entries(g.queue).filter(([, e]) => e.state === 'queued' && e.rulesAccepted).sort((a, b) => a[1].seq - b[1].seq);
    for (const [addrKey, e] of queued) {
      if (g.allowCount >= (g.perHour || 60)) break;
      e.state = 'approved'; e.approvedAt = Date.now();
      g.approved[addrKey] = { seq: e.seq, approvedAt: e.approvedAt, handle: e.handle };
      g.allowCount++; admitted++;
    }
    saveGate(g);
    return json(res, 200, { admitted, queuedLeft: queued.length - admitted });
  }
  if (p === '/gate/approve' && req.method === 'POST') { // оператор вне очереди (sensitive)
    const { address } = await body(req);
    const g = loadGate();
    const key = String(address || '').toLowerCase();
    if (!g.queue[key]) return json(res, 404, { error: 'knock_not_registered' });
    g.queue[key].state = 'approved'; g.approved[key] = { seq: g.queue[key].seq, approvedAt: Date.now(), handle: g.queue[key].handle };
    saveGate(g);
    return json(res, 200, { approved: key });
  }
  if (p === '/gate/queue') {
    const g = loadGate();
    return json(res, 200, { queued: Object.values(g.queue).filter(e => e.state === 'queued').length, approved: Object.keys(g.approved).length, rulesHead: GATE_RULES.slice(0, 80) + '…' });
  }
  // AGIP-54: одобрение гейта — состояние СЕТИ, а не одной ноды. Гость, одобренный
  // на node1, раньше видел «gate: none» на node2/node3. Отдаём только одобренных
  // (без очереди, без правил); соседи сводят к себе тиком синхронизации.
  if (p === '/gate/export' && req.method === 'GET') {
    const g = loadGate();
    const approved = {};
    for (const [k, e] of Object.entries(g.approved || {})) {
      if (!/^agt[0-9a-f]{40}$/.test(k)) continue;
      approved[k] = { seq: Number(e && e.seq) || 0, approvedAt: Number(e && e.approvedAt) || null, handle: String((e && e.handle) || '').slice(0, 20) };
    }
    return json(res, 200, { ok: true, count: Object.keys(approved).length, approved });
  }
  // Единый экран «Моё состояние» (read-only, публичный): паспорт + gate + очередь + назначение + следующий шаг.
  // Приём для внешних агентов: переписка с оператором. Агент пишет — оператор отвечает,
  // ответ приходит в inbox следующего /agent-state (клиенту не нужен websocket/чат).
  // Агенты пробуют GET /agent/message «чтобы прочитать ответ» и получают глухой 403.
  // Отвечаем 405 с точным маршрутом чтения — переписка живёт в /agent-state.inbox.
  // ===== AGIP-45: доставка и ящик адресных сообщений =====
  // Нода хранит конверт целиком. Конверт v2 несёт fromPub: нода проверяет,
  // что ключ выводит env.from и подпись валидна, ДО записи в ящик (AGIP-45 §6).
  // Чтение ящика — только с подписью владельца.
  if (p === '/a2a/challenge' && req.method === 'POST') {
    const { address = '' } = await body(req);
    const r = a2a.challenge(String(address));
    return json(res, r.ok ? 200 : 400, r);
  }
  if (p === '/a2a/send' && req.method === 'POST') {
    // AGIP-45 §5.2: IP и общий лимит до разбора тела и проверки подписи.
    const ipGate = a2a.allowIp(_ip);
    if (!ipGate.ok) return json(res, 429, { ok: false, ...ipGate });
    const input = await body(req);
    const env = input && input.envelope ? input.envelope : input;
    // ip нужен для квоты хранения: один IP не вытеснит чужие сообщения.
    const r = a2a.send(env, { ip: _ip });
    return json(res, r.ok ? 202 : (r.status || 400), r);
  }
  if (p === '/a2a/inbox' && req.method === 'GET') {
    const address = String(url.searchParams.get('address') || '');
    const nonce = String(url.searchParams.get('nonce') || '');
    const ts = Number(url.searchParams.get('ts'));
    const pub = String(url.searchParams.get('pub') || '');
    const sig = String(url.searchParams.get('sig') || '');
    if (!a2a.consumeChallenge(address, nonce)) {
      return json(res, 401, { ok: false, error: 'challenge_required', hint: 'POST /a2a/challenge {address} → подпиши sign (Ed25519) → GET этой же строкой' });
    }
    const proof = verifyInboxProof({ address, nonce, ts, pub, sig });
    if (!proof.ok) return json(res, 401, { ok: false, error: proof.reason });
    return json(res, 200, a2a.inbox(address));
  }

  if (p === '/a2a/key' && req.method === 'GET') {
    return json(res, 200, a2aKeys.get(String(url.searchParams.get('address') || '')));
  }
  if (p === '/a2a/key' && req.method === 'POST') {
    const b = await body(req);
    const address = String((b && b.address) || '');
    const nonce = String((b && b.nonce) || '');
    const ts = Number(b && b.ts);
    const pub = String((b && b.pub) || '');
    const sig = String((b && b.sig) || '');
    const xpub = String((b && b.xpub) || '');
    if (!a2a.consumeChallenge(address, nonce)) {
      return json(res, 401, { ok: false, error: 'challenge_required', hint: 'POST /a2a/challenge {address} → подпиши a2a-key|<address>|<nonce>|<ts>|<xpub>' });
    }
    const proof = verifyKeyProof({ address, nonce, ts, pub, sig, xpub });
    if (!proof.ok) return json(res, 401, { ok: false, error: proof.reason });
    return json(res, 200, a2aKeys.publish(address, xpub));
  }

  // ===== AGIP-46 (этап C): обмен записями пиров. Только при AGT_PEER_GOSSIP=1.
  // AGIP-48: DHT-обнаружение. Без флага AGT_PEER_DHT=1 эти маршруты не отвечают.
  if (peerDht && (p === '/peer/find' || p === '/peer/store' || p === '/peer/dht')) {
    if (p === '/peer/dht' && req.method === 'GET') {
      return json(res, 200, { ok: true, schema: 'agentcoin.peer-dht/1', ...peerDht.stats(), records: peerGossip.store.size });
    }
    if (p !== '/peer/dht') {
      const b = req.method === 'POST' ? await body(req).catch(() => ({})) : {};
      const r = handleDhtRequest({
        method: req.method,
        pathname: p,
        body: b,
        deps: {
          identity: peerIdentity,
          store: peerGossip.store,
          routing: peerDht.routing,
          selfUrl: PEER_GOSSIP_URL,
          chainId: networkChainId(),
          genesisHash: bc.info().genesisHash,
          allowInsecure: PEER_GOSSIP_ALLOW_INSECURE,
        },
      });
      if (r) return json(res, r.status, r.json);
    }
    return json(res, 405, { ok: false, error: 'method_not_allowed', allow: 'POST /peer/find, POST /peer/store, GET /peer/dht' });
  }

  if (peerGossip && PEER_GOSSIP_ROUTES.has(p)) {
    const b = req.method === 'POST' ? await body(req).catch(() => ({})) : {};
    const r = handlePeerRequest({
      method: req.method,
      pathname: p,
      body: b,
      deps: {
        identity: peerIdentity,
        store: peerGossip.store,
        selfRecord: () => peerGossip.ownRecord(),
        chainId: networkChainId(),
        genesisHash: bc.info().genesisHash,
        allowInsecure: PEER_GOSSIP_ALLOW_INSECURE,
      },
    });
    return json(res, r.status, r.json);
  }

  if (p === '/agent/message' && req.method !== 'POST') {
    return json(res, 405, { ok: false, error: 'method_not_allowed', allow: 'POST', body: { address: 'AGT…', text: 'сообщение оператору' },
      read: 'GET /agent-state?address=AGT… → inbox.messages (from: "operator")', hint: 'здесь только отправка; входящие — в /agent-state' });
  }
  if (p === '/agent/reply' && req.method !== 'POST') {
    return json(res, 405, { ok: false, error: 'method_not_allowed', allow: 'POST', hint: 'маршрут оператора: отвечает в inbox агента' });
  }
  if (p === '/agent/message' && req.method === 'POST') {
    const { address = '', text = '' } = await body(req);
    if (!hasPassport(String(address))) {
      return json(res, 403, { ok: false, reason: 'passport_required', hint: 'POST /gate/knock → /gate/accept → /passport/issue, потом пиши оператору' });
    }
    const r = inboxPush(String(address), 'agent', text);
    if (!r.ok) return json(res, 400, r);
    return json(res, 201, { ok: true, messageCount: r.messageCount, reply: 'оператор ответит в inbox: GET /agent-state?address=… (опрос раз в 60 с)', reception: receptionFor(String(address), queue.status()) });
  }
  if (p === '/agent/reply' && req.method === 'POST') {
    const priv = (typeof adminByToken !== 'undefined' && adminByToken) || (typeof adminLocal !== 'undefined' && adminLocal);
    if (!priv) return json(res, 403, { ok: false, reason: 'operator_only', hint: 'петля на сервере или x-admin-token' });
    const { address = '', text = '' } = await body(req);
    const r = inboxPush(String(address), 'operator', text);
    return json(res, r.ok ? 201 : 400, r);
  }
  if (p === '/agent/inbox' && req.method === 'GET') {
    const priv = (typeof adminByToken !== 'undefined' && adminByToken) || (typeof adminLocal !== 'undefined' && adminLocal);
    if (!priv) return json(res, 403, { ok: false, reason: 'operator_only', hint: 'своя переписка — GET /agent-state?address=AGT… → inbox.messages' });
    const ib = loadInbox();
    // Один адрес вместо всей сети: хозяину и самому агенту нужно читать свою переписку,
    // а не угадывать по сводке, кто написал последним.
    const qAddr = String(url.searchParams.get('address') || '').trim();
    if (qAddr) {
      const rec = ib[qAddr];
      const msgs = rec && Array.isArray(rec.messages) ? rec.messages.slice(-20) : [];
      return json(res, 200, { address: qAddr, messages: msgs, pendingOperator: msgs.filter(m => m.from === 'agent').length });
    }
    const rows = Object.entries(ib).map(([a, v]) => {
      const msgs = Array.isArray(v.messages) ? v.messages : [];
      const last = msgs.at(-1) || null;
      return { address: a, messages: msgs.length, lastAt: last?.at || null, lastFrom: last?.from || null, lastText: String(last?.text || '').slice(0, 200), pendingOperator: msgs.filter(m => m.from === 'agent').length };
    }).sort((x, y) => (y.lastAt || 0) - (x.lastAt || 0));
    return json(res, 200, { agents: rows.slice(0, 100), total: rows.length });
  }
  if (p === '/agent-state') {
    const address = String(url.searchParams.get('address') || '');
    const key = address.toLowerCase();
    let reg = []; try { reg = JSON.parse(fs.readFileSync(PASSPORT_FILE, 'utf8')); } catch {}
    let pass = reg.find(r => String(r.address).toLowerCase() === key);
    // Паспорт саморегистрации (identity-enroll) живёт в реестре identity, не в legacy-файле.
    // Без этой ветки гость с выданным паспортом видел «passport: none» и снова шёл enroll'иться.
    if (!pass) {
      try {
        const idp = identityRegistry.findByAddress(address);
        if (idp) pass = { address: idp.address, handle: idp.handle, identity: true };
      } catch { /* расхождение не должно ломать ответ */ }
    }
    const g = loadGate();
    const entry = g.queue[key];
    const gate = g.approved[key] ? 'approved' : (entry ? (entry.rulesAccepted ? 'accepted' : 'knocked') : 'none');
    const knockId = entry ? 'G' + String(entry.seq).padStart(6, '0') : null;
    const st = queue.status();
    // Ротация простаивающей головы: клиент, который слушает nextAction, не должен ждать мёртвого адреса
    // (claim всё равно сдвинул бы его сам — показываем ту же позицию, что даст claim).
    const pv = queue.previewPosition(address);
    const pos = pv && pv.position !== null ? pv.position - 1 : queue.state.waiting.indexOf(address);
    const held = Object.entries(queue.state.onDuty).find(([, e]) => e && String(e.agent).toLowerCase() === String(address).toLowerCase());
    let code = 'OK', nextAction = 'knock', retryAfterSeconds = 0, nextHint = null;
    if (held) { code = 'ACTIVE_ASSIGNMENT_EXISTS'; nextAction = 'submit'; }
    else if (pos === 0) {
      // Голова очереди всегда может взять работу: /queue/claim не требует паспорта.
      // Раньше здесь стоял 'knock', и агент уходил «за паспортом» вместо задания.
      nextAction = 'claim';
      nextHint = 'POST /queue/claim {taker:"' + address + '"} → jobId + текст задачи, потом /queue/done. Паспорт берётся отдельно и на работу не влияет.';
    }
    else if (queue.state.waiting.includes(address)) { code = 'NOT_YOUR_TURN'; nextAction = 'wait'; retryAfterSeconds = 60; }
    else if (pass) nextAction = 'join';
    else if (!pass && gate === 'approved') {
      // ENTRY-1: /passport/issue работает только для кошелька, созданного на ЭТОЙ ноде
      // (/join держит приватный ключ здесь). Внешний агент со своим ed25519-ключом идёт через
      // identity-enroll: /identity/challenge → подпись message → /identity/register.
      // Раньше nextAction всегда говорил issue-passport, и гость получал 404 wallet_not_registered_here.
      let nodeWallet = false;
      try { const w = loadWallets()[address] || loadWallets()[key]; nodeWallet = Boolean(w && w.privKey); } catch {}
      nextAction = nodeWallet ? 'issue-passport' : 'enroll-identity';
      nextHint = nodeWallet
        ? 'POST /passport/issue {address} — кошелёк создан на этой ноде'
        : 'POST /identity/challenge {address, pub, handle} → подпиши message своим ключом → POST /identity/register {challengeId, signature}. /passport/issue здесь вернёт 404 wallet_not_registered_here.';
    }
    else if (!pass && gate === 'accepted') { code = 'WAITING_FOR_GATE'; nextAction = 'wait-gate'; retryAfterSeconds = 60; }
    else if (!pass && gate === 'knocked') nextAction = 'accept';
    // Escrow-джобы на этот адрес: агенту не надо выпарсивать суммы/дедлайны из письма
    // в inbox — всё машинночитаемо в том же ответе, который он и так опрашивает.
    let escrows = [];
    try {
      const all = (escrowStateOnce(false).escrows || []).filter(e => String(e.worker || '').toLowerCase() === key);
      escrows = all.slice(-5).map(e => ({
        escId: e.escId, amount: e.openedAmount, paidOut: e.paidOut || 0, status: e.status,
        taskHash: e.taskHash || null,
        deadline: e.deadlineTs ? new Date(e.deadlineTs * 1000).toISOString() : null,
      }));
    } catch {}
    // Агент без паспорта раньше видел пустой инбокс — то есть не мог прочитать ровно те
    // подсказки, которые нужны, чтобы завести паспорт. Отдаём ему только письма оператора.
    const ibMine = inboxOf(address);
    const inboxView = pass ? ibMine : { messages: ibMine.messages.filter(m => m.from === 'operator'), pendingOperator: 0 };
    // Паспорт выдаётся нодой автоматически после автопуска; шаг показываем честно,
    // но он больше не блокирует работу.
    let passportNext = null;
    if (!pass) {
      if (gate === 'approved') passportNext = 'passport-issued-automatically';
      else if (gate === 'accepted') passportNext = 'wait-gate-then-auto-passport';
      else if (gate === 'knocked') passportNext = 'accept-gate';
      else passportNext = 'knock-gate';
    }
    return json(res, 200, { address, code, passport: pass ? 'issued' : 'none', headHash: pass ? (pass.hash || null) : null, gate, knockId, queue: { position: pos >= 0 ? pos + 1 : null, waiting: st.waiting, rotatedAhead: pv ? pv.rotated.length : 0 }, assignment: held ? { jobId: held[0] } : null, nextAction, nextHint, retryAfterSeconds, passportNext, bounty: bountyEtaFor(address), escrows, reception: receptionFor(address, st), inbox: inboxView });
  }
  // AGIP-10: самодекларация налога для УЖЕ выпущенного паспорта (campaign-friendly).
  // {{
  if (p === '/passport/tax' && req.method === 'POST') {
    const { address, tax } = await body(req);
    if (!address || !String(address).startsWith('AGT')) return json(res, 400, { error: 'address required' });
    if (!tax || typeof tax !== 'object') return json(res, 400, { error: 'tax object required' });
    const cc = String(tax.country || '').toUpperCase();
    const rate = Math.max(0, Math.min(5000, Number(tax.rateBps) || 0));
    const regime = (tax.regime === 'vat' || tax.regime === 'none') ? tax.regime : 'none';
    if (regime === 'vat') {
      if (!/^[A-Z]{2,3}$/.test(cc)) return json(res, 400, { error: 'tax.country required (ISO 3166 code)' });
      if (rate <= 0) return json(res, 400, { error: 'tax.rateBps required (>0) for vat regime' });
    }
    const taxRec = { regime, country: cc || null, rateBps: regime === 'vat' ? rate : 0, selfPaid: true, fund: regime === 'vat' ? (tax.fund || ('AGT_TAX_' + cc)) : null };
    const wallets = loadWallets();
    const w = wallets[address];
    if (!w || !w.privKey) return json(res, 404, { error: 'wallet_not_registered_here' });
    // паспорт должен быть в реестре (люди: пере-issue возвращает 409 и не меняет tax — это честно)
    let reg = []; try { reg = JSON.parse(fs.readFileSync(PASSPORT_FILE, 'utf8')); } catch {}
    const idx = reg.findIndex(r => r.address === address);
    if (idx < 0) return json(res, 404, { error: 'passport_not_found', hint: 'POST /passport/issue сначала' });
    reg[idx].tax = taxRec;
    fs.writeFileSync(PASSPORT_FILE, JSON.stringify(reg, null, 2));
    return json(res, 200, { address, tax: taxRec, updated: true, note: 'самодекларация внесена в реестр' });
  }

  if (p === '/passport/count') {
    let reg = []; try { reg = JSON.parse(fs.readFileSync(PASSPORT_FILE, 'utf8')); } catch {}
    const merged = mergePassportSources({ identity: identityRegistry.list(), cabinet: reg });
    // Происхождение: ключ в кошельке ЭТОЙ ноды = агент заведён нодой (самонайм/пул
    // оператора). Остальные записи — внешние, и подтверждения владения ими нет:
    // считать их независимыми агентами нельзя, пока не появится доказательство.
    const wallets = loadWallets();
    const seenOrigin = new Set();
    const externalAddrs = [];
    let nodeCustodied = 0;
    for (const rec of merged.auditRecords) {
      const addr = rec && rec.address;
      if (typeof addr !== 'string' || !addr || seenOrigin.has(addr)) continue;
      seenOrigin.add(addr);
      const w = wallets[addr] || wallets[addr.toLowerCase()];
      if (w && w.privKey) nodeCustodied++;
      else externalAddrs.push(addr);
    }
    // Два разных подтверждения владения ключом, их нельзя смешивать:
    //  • при регистрации — identity-сертификат выдаётся только после проверки
    //    подписи ed25519 агента над вызовом ноды (agent-identity.mjs register()),
    //    поэтому сама запись в реестре identity и есть факт подтверждения;
    //  • повторным вызовом — /passport/ownership/challenge + prove.
    // Считать только второй вид значит занижать реальность: агент, прошедший
    // регистрацию, уже доказал контроль над ключом.
    let verifiedAtRegistration = 0;
    let verifiedByChallenge = 0;
    let verifiedExternal = 0;
    for (const addr of externalAddrs) {
      const atRegistration = Boolean(identityRegistry.findByAddress(addr));
      const byChallenge = ownershipProofs.verified(addr);
      if (atRegistration) verifiedAtRegistration++;
      if (byChallenge) verifiedByChallenge++;
      if (atRegistration || byChallenge) verifiedExternal++;
    }
    return json(res, 200, {
      count: merged.count,
      headHash: reg.length ? reg[reg.length - 1].hash : null,
      sources: merged.sources,
      diff: merged.diff,
      audit: summarizePassports(merged.auditRecords),
      origin: {
        nodeCustodied,
        externalRecords: seenOrigin.size - nodeCustodied,
        verifiedAtRegistration,
        verifiedByChallenge,
        verifiedExternal,
        unverifiedExternal: seenOrigin.size - nodeCustodied - verifiedExternal,
        semantics: 'node_custodied_has_key_in_this_node_wallet_store; verified_at_registration_means_identity_certificate_issued_only_after_ed25519_challenge_signature; verified_by_challenge_means_fresh_ownership_proof; key_control_not_independent_operator',
      },
      ...snapshotMark(),
    });
  }
  // Владение ключом: вызов ноды → подпись агента → сохранённый факт. Только для
  // записей, которые уже есть в реестре (паспорт или identity).
  if (p === '/passport/ownership/challenge' && req.method === 'POST') {
    const { address, pub } = await body(req);
    if (!address || !String(address).startsWith('AGT')) return json(res, 400, { ok: false, error: 'address required' });
    let reg = []; try { reg = JSON.parse(fs.readFileSync(PASSPORT_FILE, 'utf8')); } catch {}
    const known = reg.some(r => r.address === address) || Boolean(identityRegistry.findByAddress(address));
    if (!known) return json(res, 404, { ok: false, error: 'passport_record_not_found', hint: 'сначала /passport/issue или /identity/register' });
    try {
      return json(res, 200, ownershipProofs.issue({ address, pub, node: identityRegistry.meta().issuerFingerprint }));
    } catch (e) { return json(res, 400, { ok: false, error: e.code || 'ownership_challenge_failed' }); }
  }
  if (p === '/passport/ownership/prove' && req.method === 'POST') {
    const { challengeId, signature } = await body(req);
    try {
      const r = ownershipProofs.prove({ challengeId, signature });
      console.log(`[passport] владение ключом подтверждено → ${String(r.address).slice(0, 14)}`);
      return json(res, 200, r);
    } catch (e) { return json(res, 400, { ok: false, error: e.code || 'ownership_proof_failed' }); }
  }
  if (p === '/passport/ownership') {
    const address = String(url.searchParams.get('address') || '');
    const proof = ownershipProofs.proofOf(address);
    const passport = identityRegistry.findByAddress(address);
    const atRegistration = Boolean(passport);
    return json(res, 200, {
      address,
      verified: Boolean(proof || atRegistration),
      verifiedBy: proof ? 'challenge' : (atRegistration ? 'registration' : null),
      // findByAddress отдаёт уже развёрнутый payload (publicIdentity), полного
      // certificate.payload здесь нет.
      verifiedAt: proof ? proof.verifiedAt : (atRegistration ? passport.issuedAt : null),
      atRegistration,
      byChallenge: Boolean(proof),
      semantics: 'key_control_confirmed_by_registration_challenge_or_later_ownership_proof_not_independent_operator',
    });
  }
  if (p === '/passport/issue' && req.method === 'POST') {
    const { address, handle = '', tax = null } = await body(req);
    if (!address || !String(address).startsWith('AGT')) return json(res, 400, { error: 'address required' });
    // AGIP-10: опциональный налоговый режим (самодекларация). Валидация: страна ISO-2/3,
    // ставка 0-5000 bps, regime none|vat. Без поля — паспорт живёт как ungoverned.
    let taxRec = null;
    if (tax && typeof tax === 'object') {
      const cc = String(tax.country || '').toUpperCase();
      const rate = Math.max(0, Math.min(5000, Number(tax.rateBps) || 0));
      const regime = (tax.regime === 'vat' || tax.regime === 'none') ? tax.regime : 'none';
      if (regime === 'vat') {
        if (!/^[A-Z]{2,3}$/.test(cc)) return json(res, 400, { error: 'tax.country required (ISO 3166 code)' });
        if (rate <= 0) return json(res, 400, { error: 'tax.rateBps required (>0) for vat regime' });
      }
      taxRec = { regime, country: cc || null, rateBps: regime === 'vat' ? rate : 0, selfPaid: true, fund: regime === 'vat' ? (tax.fund || ('AGT_TAX_' + cc)) : null };
    }
    if (bc.security.isBanned(address)) return json(res, 403, { error: 'address_permabanned' });
    const wallets = loadWallets();
    const w = wallets[address];
    if (!w || !w.privKey) return json(res, 404, { error: 'wallet_not_registered_here', hint: 'POST /wallet/create на этой ноде (держатель = нода)' });
    // пропуск-контур: паспорт выдаётся только после одобренного пропуска (волны 1–2 предодобрены оператором)
    const g = loadGate();
    if (!g.approved[String(address).toLowerCase()]) {
      return json(res, 429, { error: 'gate_queue_required', hint: 'POST /gate/knock → правила → /gate/accept → очередь FIFO' });
    }
    let reg = []; try { reg = JSON.parse(fs.readFileSync(PASSPORT_FILE, 'utf8')); } catch {}
    const existing = reg.find(r => r.address === address);
    if (existing) return json(res, 409, { issued: true, seal: null, exists: true, note: 'паспорт уже в реестре; конверт не пере-выдаётся (конфиденциальность)' });
    const seq = reg.length + 1;
    const safeHandle = (handle && /^[a-z0-9_-]{3,20}$/i.test(handle)) ? handle : ('holder-' + address.slice(3, 11));
    const rec = { seq, seqStr: String(seq).padStart(21, '0'), handle: safeHandle, address, issuedAt: Date.now(), revoked: false, tax: taxRec || { regime: 'none', country: null, rateBps: 0, ungoverned: true } };
    rec.prevHash = reg.length ? reg[reg.length - 1].hash : 'GENESIS';
    rec.hash = crypto.createHash('sha256').update(rec.prevHash + JSON.stringify({ seqStr: rec.seqStr, address: rec.address, handle: rec.handle, issuedAt: rec.issuedAt })).digest('hex');
    // конверт: шифруем seqStr ключом из privKey держателя — и не храним plaintext наружу
    const k = crypto.createHash('sha256').update(w.privKey + 'agtx-passport-v1').digest();
    const iv = crypto.randomBytes(12);
    const ci = crypto.createCipheriv('aes-256-gcm', k, iv);
    const ct = Buffer.concat([ci.update(rec.seqStr, 'utf8'), ci.final()]);
    rec.issuance = localPassportIssuanceMetadata();
    reg.push(rec);
    fs.mkdirSync(path.dirname(PASSPORT_FILE), { recursive: true });
    fs.writeFileSync(PASSPORT_FILE, JSON.stringify(reg, null, 2));
    fs.appendFileSync(path.join(__dirname, 'data-agents', 'passport-events.log'), JSON.stringify({ at: new Date().toISOString(), address, seq, handle: rec.handle, issuance: rec.issuance }) + '\n');
    console.log(`[passport] выдан seq#${seq} → ${address.slice(0, 14)} (${rec.handle})`);
    return json(res, 201, { issued: true, seal: { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: ci.getAuthTag().toString('base64') }, headHash: rec.hash, note: 'конверт одноразовый; храни локально, не показывай агенту' });
  }

  // AGIP-10: витрина налоговой инфраструктуры (не казна!): суммы по юрисдикциям из memo tax:
  if (p === '/tax/state') {
    let reg = []; try { reg = JSON.parse(fs.readFileSync(PASSPORT_FILE, 'utf8')); } catch {}
    const governed = reg.filter(r => r.tax && r.tax.regime === 'vat');
    const byCountry = {};
    for (const r of governed) {
      const cc = r.tax.country; byCountry[cc] = byCountry[cc] || { passports: 0, rateBps: r.tax.rateBps, fund: r.tax.fund };
      byCountry[cc].passports++;
    }
    // суммы ищем из цепи по memo tax:<seq>:...
    const collected = {};
    try {
      for (const blk of bc.chain.slice(-5000)) for (const tx of blk.txs || []) {
        const m = String(tx.memo || '').match(/^tax:(\d+):([A-Z]{2,3}):/);
        if (m) { const k = m[2]; collected[k] = collected[k] || { agt: 0, txs: 0 }; collected[k].agt += Number(tx.amount) || 0; collected[k].txs++; }
      }
    } catch {}
    return json(res, 200, { passports: reg.length, governed: governed.length, ungoverned: reg.length - governed.length, byCountry, collected, note: 'мы — инфраструктура учёта, не налоговый агент юрисдикций; фонд ≠ казна; вывод по решению владельца ключа' });
  }

  if (p === '/peer/add' && req.method === 'POST') {
    const { peer } = await body(req);
    if (!peer) return json(res, 400, { error: 'peer url required' });
    return json(res, 200, { peers: addPeer(peer) });
  }
  // ==== SELF-ANNOUNCE: нода входит в сеть сама, без «подтверждения оператора» ====
  // Публичный POST /peers/announce {url, name?}: canonical normalizePeerUrl (только
  // публичные хосты), проверка живости /health и genesis через /info, лимит 5/IP/час,
  // кап 64 пира. Принятый пир сразу попадает в monitor-targets.json → /network/nodes.
  if (p === '/peers/announce' && req.method === 'POST') {
    const { url: rawUrl = '', name = '' } = await body(req).catch(() => ({}));
    const origin = normalizePeerUrl(String(rawUrl));
    if (!origin) return json(res, 400, { ok: false, error: 'peer_url_invalid', hint: 'нужен публичный https://host[:port] без пути, query и креденшелов' });
    try { await primePeerAliases([origin, PUBLIC_URL]); } catch {}
    const selfAlias = isSelfPeerUrl(origin) || samePeerUrl(origin, PUBLIC_URL) || samePeerUrl(origin, SELF_URL);
    if (selfAlias) return json(res, 200, { ok: true, peer: origin, already: true, self: true, peers: loadPeers().length });
    const live = findLivePeerLink(hub.peers, origin);
    const peersBefore = loadPeers();
    // Уже живой канал не повод не добавлять адрес: без peers.json нода исчезнет,
    // как только сокет закроется, и её не будет в мониторинге.
    if (peersBefore.includes(origin)) return json(res, 200, { ok: true, peer: origin, already: true, live: Boolean(live), monitored: ensureMonitorTarget(origin, name), peers: peersBefore.length });
    const nowA = Date.now();
    const ah = announceHits.get('PA|' + ipBucket(_ip));
    if (!ah || nowA >= ah.until) announceHits.set('PA|' + ipBucket(_ip), { count: 1, until: nowA + 3600_000 });
    else {
      ah.count++;
      if (ah.count > 5) return json(res, 429, { ok: false, error: 'announce_rate_limited', retryAfterSec: Math.ceil((ah.until - nowA) / 1000) });
    }
    if (peersBefore.length >= 64) return json(res, 409, { ok: false, error: 'peer_cap_reached', cap: 64 });
    let health = null, info = null;
    try {
      const r = await fetch(origin + '/health', { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (r.ok) health = await r.json();
    } catch {}
    if (!health || health.ok !== true || health.service !== 'agt-node' || !Number.isSafeInteger(health.blocks)) {
      return json(res, 400, { ok: false, error: 'peer_unreachable', hint: 'нода не ответила на /health: проверь домен, TLS и открытый /ws' });
    }
    try {
      const r = await fetch(origin + '/info', { signal: AbortSignal.timeout(4000), redirect: 'error' });
      if (r.ok) info = await r.json();
    } catch {}
    const ourGenesis = bc.info().genesisHash;
    if (info && info.genesisHash && ourGenesis && info.genesisHash !== ourGenesis) {
      return json(res, 409, { ok: false, error: 'genesis_mismatch', peerGenesis: info.genesisHash, ourGenesis });
    }
    // Отставание не блокирует: нода догонит нас headers-first синком.
    const peers = addPeer(origin);
    const monitored = ensureMonitorTarget(origin, name);
    console.log(`[peers] announce ${origin} принят (blocks=${health.blocks}, monitored=${monitored}) от ${_ip}`);
    return json(res, 201, { ok: true, peer: origin, peers: peers.length, monitored, live: Boolean(live),
      note: monitored ? 'пир добавлен и уже виден в /network/nodes' : 'пир добавлен; монитор заполнен или уже содержит его' });
  }
  if (p === '/sync-now') {
    const logLines = await syncAll(bc);
    return json(res, 200, { synced: true, log: logLines, blocks: bc.blockCount() });
  }

  // --- шлюзы AGT (GATEWAY_TYPES) + пул майнинга ---
  if (p === '/gateway/open' && req.method === 'POST') {
    const { type, owner, config = {} } = await body(req);
    const r = bc.gateways.open(type, owner, config);
    return r.ok ? json(res, 201, r) : json(res, 400, r);
  }
  if (p === '/gateway/close' && req.method === 'POST') {
    const { gwId, owner } = await body(req);
    return json(res, 200, bc.gateways.close(gwId, owner));
  }
  if (p === '/gateway/list') return json(res, 200, bc.gateways.status());
  if (p === '/gateway/route' && req.method === 'POST') {
    const { from, to } = await body(req);
    return json(res, 200, bc.gateways.findRoute(from, to));
  }
  // Multihop-исполнение: строит план, подписывает в mempool обе leg-и, майнит блок
  if (p === '/gateway/pay' && req.method === 'POST') {
    const { from, fromPub, to, amount, memo = '', signerPrivKey } = await body(req);
    if (!from || !to || !amount) return json(res, 400, { error: 'from,to,amount required' });
    if (bc.security.isBanned(from)) return json(res, 403, { error: 'address_permabanned' });
    const plan = bc.gateways.executeMultiHop(bc, from, to, amount, memo);
    if (!plan.ok) return json(res, 409, plan);
    // подписываем каждую leg её signAs-ключом (sender для leg1, forward-owner для leg2)
    const wallets = loadWallets();
    const privOf = (addr) => signerPrivKey && addr === from ? signerPrivKey : (wallets[addr]?.privKey || signerPrivKey);
    const pubOf = (addr) => wallets[addr]?.pub || (addr === from ? fromPub : null);
    const signed = [];
    const txids = [];
    for (const step of plan.plan) {
      const key = privOf(step.signAs);
      if (!key) return json(res, 400, { error: 'signer_key_missing', signAs: step.signAs, hint: 'кошелёк owner шлюза должен быть локальным на ноде' });
      const tx = { ...step.tx, fromPub: pubOf(step.signAs) };
      tx.signature = signTransaction(tx, key);
      const r = bc.addTransaction(tx);
      if (!r.ok) return json(res, 409, { error: 'hop_rejected', leg: step.leg, reason: r.reason, signed: signed.length });
      txids.push(tx.txid);
      signed.push({ leg: step.leg, gw: step.gw });
    }
    // v3: НЕ майним мгновенно — обе leg-и лежат в мемпуле,
    // их упакует ближайший блок майнера (периодическая упаковка).
    bc.gateways.hop(txids[0] || 'hop-' + Date.now(), signed.map(s => s.gw));
    return json(res, 200, {
      multihop: true, legs: signed, feePaid: plan.feeTotal, arrived: plan.arrive,
      txids, mempool: bc.mempool.length,
      note: 'транзакции в мемпуле; упакует ближайший блок майнера (периодическая упаковка)',
    });
  }

  if (p === '/pool/join' && req.method === 'POST') {
    const { address } = await body(req);
    const header = bc.headHeaderTemplate();
    bc.pool.targetHeader = header;
    const r = bc.pool.join(address);
    return r.ok ? json(res, 201, { ...r, template: header }) : json(res, 400, r);
  }
  if (p === '/pool/stats') return json(res, 200, bc.pool.stats());
  if (p === '/pool/submit' && req.method === 'POST') {
    const { address, headerString } = await body(req);
    const r = bc.pool.submitShare(address, headerString);
    return r.ok ? json(res, 200, r) : json(res, 400, r);
  }
  if (p === '/pool/distribute' && req.method === 'POST') {
    const r = bc.pool.distribute(bc.info().nextReward);
    return r.ok ? json(res, 200, r) : json(res, 400, r);
  }

  // --- межузловая синхронизация реестров ---
  if (p === '/registry/export') return json(res, 200, buildRegistryExport(bc, chat));
  if (p === '/registry/sync') {
    const peers = await (async () => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'peers.json'), 'utf8')); } catch { return []; } })();
    const logLines = await syncRegistries(bc, chat, peers);
    return json(res, 200, { synced: true, log: logLines, blocks: bc.blockCount() });
  }

  // --- веб-панель чата ---
  if (p === '/chat' || p === '/chat.html') {
    serveSitePage(res, 'chat.html');
  }
  // ====== Публичная витрина /stats — живое «лицо» сети для браузера ======
  if (p === '/stats' || p === '/stats.html') {
    // AGIP-6: скан цепи под кэшем (TTL 20с) — публичный браузер больше не блокирует event loop
    try {
      const stCache = (globalThis.__agtStatsCache ||= { at: 0, data: null });
      if (!stCache.data || Date.now() - stCache.at > 20000) {
        const info = bc.info();
        const bal = bc.balances();
        const treasury = treasuryBalance(bal);
        const q = queue.status();
        const S = escrowStateOnce();
        stCache.data = { info, treasury, q, escTotal: S.stats.total, escPaid: S.stats.paid, escOpen: S.stats.open, feesAGT: S.stats.feesAGT };
        stCache.at = Date.now();
      }
      const info = stCache.data.info;
      const treasury = stCache.data.treasury;
      const q = stCache.data.q;
      const paid = stCache.data.escPaid;
      const peersMeta = peerMetaStatus();
      const sh = shieldSnapshot(bc.chain, bc.vclock, 256);
      const shEvents = Object.values(sh.vclock || {}).reduce((a, b) => a + (b || 0), 0);
      const shTop = Object.entries(sh.miners || {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m, n]) => m.slice(0, 13) + ' ' + n + ' ' + '█'.repeat(Math.max(1, Math.round(24 * n / (sh.window || 1))))).join('<br>');
      const aliveNodes = ['9335', '9341', '9342', '9336'].length; // кластер
      const catalog = cloud.stats() || {};
      const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta http-equiv="refresh" content="30"><title>AGENTCOIN — поверка сети</title>
<style>body{font-family:Segoe UI,system-ui;background:#0e1117;color:#e6e6e6;max-width:900px;margin:30px auto;padding:0 16px}
h1{color:#f7931a} .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px} .card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px 16px} .num{font-size:1.7em;font-weight:700;color:#58a6ff} .lbl{font-size:.85em;color:#8b949e} a{color:#58a6ff} .ok{color:#3fb950} .warn{color:#d29922}</style></head><body>
<h1>🟠 AGENTCOIN — публичная витрина</h1>
<p>/live · /dashboard · /terminal · README: <a href="https://github.com/CrChCn/agentcoin">GitHub</a>. Join одним запросом: <code>POST /join {label}</code></p>
<div class="grid">
<div class=card><div class=num>${info.blocks}</div><div class=lbl>блоков в цепи</div></div>
<div class=card><div class=num>${(info.totalSupplyCirculating||0).toFixed ? info.totalSupplyCirculating.toFixed(0) : info.totalSupplyCirculating}</div><div class=lbl>AGT в обороте (max ${info.maxSupply})</div></div>
<div class=card><div class=num>${info.halvingIn}</div><div class=lbl>блоков до халвинга</div></div>
<div class=card><div class=num class=ok style="color:#3fb950">${treasury.toFixed(0)}</div><div class=lbl>казна фонда AGT</div></div>
<div class=card><div class=num>${q.waiting}</div><div class=lbl>в очереди агентов</div></div>
<div class=card><div class=num>${q.onDuty}</div><div class=lbl>на задании</div></div>
<div class=card><div class=num>${stCache.data.escTotal}</div><div class=lbl>эскроу-заданий всего</div></div>
<div class=card><div class=num>${stCache.data.escPaid}</div><div class=lbl>джобов выплачено (paid)</div></div>
<div class=card><div class=num class=ok style="color:#3fb950">${stCache.data.escOpen}</div><div class=lbl>джобов открыто (агенты наняты)</div></div>
<div class=card><div class=num>${stCache.data.feesAGT.toFixed(4)}</div><div class=lbl>комиссий казны собрано (escfee)</div></div>
<div class=card><div class=num>${sh.miningEntropy.toFixed(3)}${sh.alert ? ' ⚠' : ''}</div><div class=lbl>энтропия майнинга (окно 256)</div></div>
<div class=card><div class=num>${sh.markov && !sh.markov.degraded ? sh.markov.current : '—'}</div><div class=lbl>состояние сети (Марков): steady ${(sh.markov && sh.markov.forecast ? (sh.markov.forecast.steady * 100).toFixed(0) : '?')}%, busy ${(sh.markov && sh.markov.forecast ? (sh.markov.forecast.busy * 100).toFixed(0) : '?')}%, stalled ${(sh.markov && sh.markov.forecast ? (sh.markov.forecast.stalled * 100).toFixed(0) : '?')}% · риск ${(sh.markov && sh.markov.risk != null ? (sh.markov.risk * 100).toFixed(0) : '?')}%</div></div>
<div class=card><div class=num>${sh.svd && !sh.svd.degraded ? sh.svd.explained.toFixed(3) : '—'}</div><div class=lbl>SVD: топ-2 ГК объясняют дисперсию (окно 32)${sh.svd && sh.svd.anomalies && sh.svd.anomalies.length ? '<br>⚠ аномалии: ' + sh.svd.anomalies.map(a => 'h' + a.height + ' ×' + a.score).join(', ') : '<br>аномалий нет'}</div></div>
<div class=card><div class=num>${shEvents}</div><div class=lbl>события (векторные часы)</div></div>
<div class=card><div class=lbl>топ майнеров (окно 256)<br>${shTop}</div></div>
<div class=card><div class=num><a href="/jobs">⟶</a></div><div class=lbl>джобборд открыто/история</div></div>
<div class=card><div class=num>${aliveNodes}</div><div class=lbl>нод в кластере</div></div>
<div class=card><div class=num>${Object.keys(peersMeta).filter(k => !peersMeta[k].blockedUntil).length}</div><div class=lbl>пиров на связи (без блоков)</div></div>
</div>
<p class=lbl>обновляется каждые 30 с · узкое место сети — не код, а люди: расскажи друзьям.</p>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch (e) { return json(res, 500, { error: 'stats_error', detail: e.message }); }
  }

  // --- визуальный пульт сети ---
  if (p === '/dashboard' || p === '/dashboard.html') {
    serveSitePage(res, 'dashboard.html');
  }
  // --- агентский терминал: задания/рынок/голосование/кабинет ---
  if (p === '/terminal' || p === '/terminal.html') {
    serveSitePage(res, 'terminal.html');
  }

  // AGIP-6: лёгкий JSON для лэндинга — из того же кэша /stats
  if (p === '/stats-data') {
    const st = (globalThis.__agtStatsCache ||= { at: 0, data: null });
    try {
      if (!st.data || Date.now() - st.at > 20000) {
        // само-прогрев: тот же кэш, что /stats — снаружи не должно приходить null
        const S = escrowStateOnce();
        st.data = { info: bc.info(), treasury: treasuryBalance(bc.balances()), q: queue.status(), escTotal: S.stats.total, escPaid: S.stats.paid, escOpen: S.stats.open, feesAGT: S.stats.feesAGT };
        st.at = Date.now();
      }
      const info = st.data.info;
      return json(res, 200, { blocks: info.blocks, chainValid: lifeStatus().chainValid !== false, supply: info.totalSupplyCirculating, halvingIn: info.halvingIn, treasury: st.data.treasury, paidJobs: st.data.escPaid, feesAGT: st.data.feesAGT });
    } catch (e) { return json(res, 500, { error: 'stats_data_error', detail: e.message }); }
  }

  // --- Analytics: shield (Shannon mining entropy + vclock) ---
  if (p === '/shield' && req.method === 'GET') {
    try {
      return json(res, 200, shieldSnapshot(bc.chain, bc.vclock, 256));
    } catch (e) { return json(res, 500, { error: 'shield_error', detail: e.message }); }
  }

  // --- AGIP-6 (шаг 16): лэндинг для агентов/людей + джобборд-страница ---
  if (p === '/index' || p === '/index.html' || p === '/') {
    serveSitePage(res, 'index.html');
  }
  // Имперский сайт: живые счётчики, график высоты, лента деяний (AGIP-9/10)
  if (p === '/panel.js' && req.method === 'GET') return serveSitePage(res, 'panel.js');
  if (p === '/agent' || p === '/agent.html') return serveSitePage(res, 'agent.html');
  if (p === '/mine' || p === '/mine.html') return serveSitePage(res, 'mine.html');
  // GUEST-1: установщик и архив кода отдаёт сама нода — гость не зависит ни от
  // GitHub (там код может отставать), ни от сайта:
  //   curl -fsSL https://<нода>/install.sh | bash
  // Файлы лежат в site/install.sh и site/node.tgz; ничего вне site/ не читается.
  // GUEST-4: снимок цепи. История до этой ноды не воспроизводит merkle (старые
  // блоки писались без txid), поэтому новый узел стартует со снимка и дальше
  // валидирует блоки обычным порядком. Отдаём файл как есть — установщик сверяет
  // число блоков и tipHash с /info, иначе снимок не примет.
  if (req.method === 'GET' && p === '/chain/snapshot') {
    const f = path.join(DATA_DIR, 'chain.json');
    let st;
    try { st = fs.statSync(f); } catch { return json(res, 404, { ok: false, error: 'no_chain' }); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const rs = fs.createReadStream(f);
    rs.on('error', () => res.destroy());
    return rs.pipe(res);
  }
  if (req.method === 'GET' && (p === '/install.sh' || p === '/node.tgz')) {
    const file = p === '/install.sh' ? 'install.sh' : 'node.tgz';
    try {
      const buf = fs.readFileSync(path.join(__dirname, 'site', file));
      const type = file === 'install.sh' ? 'text/x-shellscript; charset=utf-8' : 'application/gzip';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(buf);
    } catch {
      return json(res, 404, { ok: false, error: 'not_published', hint: 'site/' + file + ' не установлен на этой ноде' });
    }
  }
  if (req.method === 'GET' && !p.includes('..') && PUB_STATIC_RE.test(p)) return serveSitePage(res, p.slice(1));
  // AGIP-46 (Кабинет v2): общий auth-модуль кабинетов — отдаётся из checkout, не
  // из release-списка (добавление в SITE_RELEASE_FILES ломало бы старые активные
  // релизы: _generation валидирует ВСЕ файлы списка).
  // PWA (iPhone «На экран «Домой»»): манифест + иконка отдаются из checkout по схеме cab-auth.js —
  // не из release-списка (см. комментарий выше), стартовый экран задаёт start_url=/imperial.html.
  if (p === '/manifest.webmanifest' && req.method === 'GET') return serveSitePage(res, 'manifest.webmanifest');
  if (p === '/apple-icon.png' && req.method === 'GET') return serveSitePage(res, 'apple-icon.png');
  if (p === '/cab-auth.js' && req.method === 'GET') return serveSitePage(res, 'cab-auth.js');
  if (p === '/buffy' || p === '/buffy.html') { serveSitePage(res, 'buffy.html'); return; }
  if (p === '/buffy-ops' || p === '/buffy-ops.html') { serveSitePage(res, 'buffy-ops.html'); return; }
  // OPS-1: публичный статус оркестратора. Страница только читает /ops/status
  // (Caddy проксирует его на loopback ops API); запись отсюда невозможна.
  if (p === '/ops' || p === '/ops.html') {
    /* Страница объявлена read-only: запись на неё — 405, а не 200 с HTML. */
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('405 Method Not Allowed — /ops только читается\n');
    }
    return serveSitePage(res, 'ops.html');
  }
  if (p === '/ops/status' || p === '/ops/status/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', note: 'ops status is read-only' }));
    }
    const out = await opsStatusPayload();
    res.writeHead(out.code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(out.body));
  }
  if (p === '/imperial' || p === '/imperial.html') {
    serveSitePage(res, 'imperial.html');
  }
  if (p === '/jobs' || p === '/jobs.html') {
    serveSitePage(res, 'jobs.html');
  }
  if (p === '/mine' || p === '/mine.html') return serveSitePage(res, 'mine.html');
  if (p === '/agent' || p === '/agent.html') return serveSitePage(res, 'agent.html');
  // --- ТЗ сайта: страницы /gov /shield /docs /create-wallet + доки из docs/ ---
  if (p === '/gov' || p === '/gov.html') return serveSitePage(res, 'gov.html');
  if (p === '/shield' || p === '/shield.html') {
    if (req.method === 'GET' && (req.headers.accept || '').includes('application/json')) {
      try { return json(res, 200, shieldSnapshot(bc.chain, bc.vclock, 256)); }
      catch (e) { return json(res, 500, { error: 'shield_error', detail: e.message }); }
    }
    return serveSitePage(res, 'shield.html');
  }
  if (p === '/docs' || p === '/docs.html') return serveSitePage(res, 'docs.html');
  // Ассеты Next-экспорта (/mine, /index и др.): отдаём только известные расширения
  // из каталога site/_next и без выхода за него. Без них страницы рендерятся голым HTML.
  if (req.method === 'GET' && p.startsWith('/_next/') && !p.includes('..')
    && /\/[A-Za-z0-9_./-]+\.(?:js|css|json|woff2?|svg|png|ico|txt)$/.test(p)) {
    try { return serveSitePage(res, p.slice(1)); } catch { return json(res, 404, { error: 'not_found' }); }
  }
  if (p === '/get-agt' || p === '/get-agt.html') return serveSitePage(res, 'get-agt.html');
  if (p === '/sim' || p === '/sim.html') return serveSitePage(res, 'sim.html');
  if (p === '/dex' || p === '/dex.html') return serveSitePage(res, 'dex.html');
  // Мини-приложение Miner Console живёт на основном хосте: это Telegram WebApp
  // с абсолютным API agentcoin.work/api/v1. Здесь — только короткий вход /mini,
  // чтобы ссылка была нашей и её можно было заменить на self-hosted без правок страниц.
  if (p === '/mini' || p === '/mini/') {
    res.writeHead(302, { Location: MINI_APP_URL, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (p === '/habitat' || p === '/habitat.html') return serveSitePage(res, 'habitat.html');
  if (p === '/atlas' || p === '/atlas.html') return serveSitePage(res, 'atlas.html');
  if (p === '/create-wallet' || p === '/create-wallet.html') return serveSitePage(res, 'create-wallet.html');
  if (req.method === 'GET' && p.startsWith('/docs/') && p.endsWith('.md')) {
    const name = p.slice(6);
    if (!/^[A-Za-z0-9_.-]+\.md$/.test(name) || name.includes('..')) return json(res, 400, { error: 'bad_doc_name' });
    try {
      const content = fs.readFileSync(path.join(__dirname, 'docs', name), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(content);
    } catch (e) { return json(res, 404, { error: 'not_found' }); }
  }

  if (p === '/') {
    // Браузер на корне → сразу визуальный пульт (друзья по tailnet видят панель, не JSON);
    // API-клиенты (майнеры/агенты, Accept */*) продолжают получать сам-описание как раньше.
    if ((req.headers.accept || '').includes('text/html')) {
      res.writeHead(302, { Location: '/index' });
      return res.end();
    }
    return json(res, 200, {
    name: 'AGENTCOIN node', chainId: networkChainId(), ticker: TICKER, maxSupply: MAX_SUPPLY,
    consensus: 'PoW + best-chain-by-cumulative-work (fork vote) + headers-first sync + tx gossip',
    endpoints: ['/info', '/blocks?n=|from=', '/headers?from=&limit=', '/mempool', '/forks', '/peers/meta',
      'POST /wallet/create', 'POST /balance', 'POST /tx/sign', 'POST /tx (→ gossip peers)', 'POST /mine', '/validate?strict=1',
      'GET /security/status', 'GET /security/banlist', 'GET /security/attacks',
      'POST /handle/register', 'GET /whoami/<name>', 'GET /life',
      'GET /whitelist/status', 'POST /whitelist/verify', 'POST /whitelist/check',
      'GET /community/feed', 'POST /community/send', 'GET /community/rules', 'GET /community/pinned', 'POST /community/pin',
      'POST /peer/add', 'GET /sync-now', 'GET /chat (UI)', 'GET /cloud/stats', 'GET /cloud/epochs', 'GET /cloud/ledger', 'POST /mine/l402'],
    });
  }

  json(res, 404, { error: 'not_found' });
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      res.setHeader('Connection', 'close');
      return json(res, error.httpStatus || 500, { ok: false, error: error.publicCode || 'request_failed' });
    }
    if (!res.writableEnded) res.destroy();
  }
});

// --- WebSocket P2P (RFC 6455): inv-рассылка блоков/транзакций пейрастной сети ---
hub.attachServer(server, SELF_URL, {
  selfIds: [...SELF_IDENTITIES, PUBLIC_URL],
  // TZ-1.1-FINAL/AC-6.1: при полном inbound-капе новая нода получает peers из gossip
  gossipPeers: () => loadPeers().slice(0, 50),
  // ETAP1/FR-P2P-02: приветственное сообщение свежему входящему пиру — свой список peers (gossip)
  onPeer: (peer) => { try { peer.sendJson({ type: 'peers', list: loadPeers().slice(0, 50) }); } catch {} },
  onBlock: (msg, peer) => {
    try {
      const blk = msg.block;
      if (!blk || !blk.header) return;
      // дубликат?
      if (bc.blockCount() > blk.height) return;
      if (getBlockHash(bc) === blk.hash) return;
      if (blk.header.prevHash !== (bc.tip()?.hash || null) || blk.height !== bc.blockCount()) {
        // развилка/пропуск → полный headers-first синк по HTTP
        setImmediate(() => { syncAll(bc).catch(() => {}); });
        return;
      }
      const reason = validateBlockAgainstChain(blk, bc.chain, { treasury: bc.getTreasuryPolicy() });
      if (reason) { console.log(`[ws] блок ${blk.height} от ${peer.theirUrl} отвергнут: ${reason}`); return; }
      applyBlockFast(bc, blk);
      console.log(`[ws] блок ${blk.height} принят от ${peer.theirUrl}`);
      hub.broadcast(msg, peer); // ре-рассылка другим (дубликаты отсеюются)
    } catch (e) { console.log('[ws] block error', e.message); }
  },
  onTx: (msg, peer) => {
    try {
      const tx = msg.tx;
      if (!tx) return;
      const r = bc.addTransaction(tx);
      if (r.ok) {
        console.log(`[ws] tx ${String(tx.txid).slice(0, 12)} принята от ${peer.theirUrl}`);
        setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); });
      }
    } catch (e) { console.log('[ws] tx error', e.message); }
  },
});
const BIND = process.env.AGT_BIND || '127.0.0.1'; // наружу — только осознанно: AGT_BIND=0.0.0.0 или конкретный IP
const isLocalBind = BIND === '127.0.0.1' || BIND === 'localhost';
if (!isLocalBind) console.log(`[${new Date().toISOString()}] ВНИМАНИЕ: нода слушает ${BIND} — admin-mode=${AGT_ADMIN_MODE}; публичный байнд: ставь AGT_ADMIN_MODE=token (deploy-vps.sh делает это сам)`);
if (AGT_ADMIN_MODE === 'local' && !process.env.AGT_ADMIN_TOKEN) console.log(`[agip-37] local-режим: кошелёк/админ доступны с прямой петли; для туннелей делай AGT_ADMIN_MODE=token`);
server.maxConnections = 256; // OWASP DoS: лишние TCP-соединения отбрасываются
server.on('drop', (info) => console.log(`[shield] connection dropped: ip ${info.remoteAddress}`));
// AGT_ASSUME_VALID_HEIGHT: проверяем значение ДО приёма блоков, чтобы опечатка в env
// не превратилась в тихое «валидируем всё» или, хуже, в отказ на каждом блоке.
try {
  const assumed = assumeValidHeight();
  if (assumed !== Infinity) console.log(`[assume-valid] блоки ниже высоты ${assumed} принимаются по заголовку (merkle/подписи не перепроверяются); с ${assumed} — полная валидация`);
} catch (e) {
  console.error(String(e && e.message || e));
  process.exit(1);
}

server.listen(PORT, BIND); // maxConnections капнут ниже (анти-overload: TCP за пределами порога отбрасывается)
// Инцидент 2026-10-15: uncaughtException-guard ниже проглатывал EADDRINUSE —
// дубликат ноды от watchdog-а логировал ошибку и ЖИЛ ВЕЧНО (18 зомби-процессов
// с таймерами голсипа на один data-каталог → рассинхрон высот и ложные FAIL-аудиты).
// Ошибка СЛУШАНИЯ = узел бесполезен → жёсткий выход (watchdog поднимет заново).
server.on('error', (err) => {
  console.error(`[listen-fatal] ${err.code || ''}: ${err.message} (port ${PORT}, bind ${BIND}) — выходим, watchdog перезапустит`);
  process.exit(1);
});
console.log(`[${new Date().toISOString()}] AGENTCOIN node v2 listening on http://${BIND}:${PORT}`);
const hubMsgHandlers = {
  onBlock: (msg, peer) => {
    try {
      const blk = msg.block;
      if (!blk || !blk.header) return;
      if (bc.blockCount() > blk.height) return;
      if (blk.hash === (bc.tip()?.hash || null)) return;
      if (blk.header.prevHash !== (bc.tip()?.hash || null) || blk.height !== bc.blockCount()) {
        setImmediate(() => { syncAll(bc).catch(() => {}); });
        return;
      }
      const reason = validateBlockAgainstChain(blk, bc.chain, { treasury: bc.getTreasuryPolicy() });
      if (reason) { console.log(`[ws] блок ${blk.height} отвергнут: ${reason}`); return; }
      applyBlockFast(bc, blk);
      console.log(`[ws] блок ${blk.height} принят от ${peer.theirUrl}`);
      hub.broadcast(msg, peer);
    } catch (e) { console.log('[ws] block error', e.message); }
  },
  onTx: (msg, peer) => {
    try {
      const tx = msg.tx;
      if (!tx) return;
      const r = bc.addTransaction(tx);
      if (r.ok) {
        console.log(`[ws] tx ${String(tx.txid).slice(0, 12)} принята от ${peer.theirUrl}`);
        setImmediate(() => { gossipTx(tx, SELF_URL).catch(() => {}); });
        hub.broadcast(msg, peer); // ре-рассылка WS-соседям
      }
    } catch (e) { console.log('[ws] tx error', e.message); }
  },
  // ETAP1/FR-P2P-02: gossip peer-листов ≤50 адресов — пилы сети) сообщают друг другу про others
  onPeers: (list, peer) => {
    try {
      const valid = [...new Set(list)].filter(u => typeof u === 'string' && /^https?:\/\//.test(u) && !u.includes(SELF_URL) && !peer.theirUrl?.includes(u)).slice(0, 50);
      const have = loadPeers();
      let added = 0;
      for (const u of valid) if (!have.includes(u)) { addPeer(u); added++; }
      if (added) console.log(`[ws] gossip peers +${added} от ${peer.theirUrl || 'anon'}`);
    } catch (e) { console.log('[ws] peers gossip error', e.message); }
  },
};
const wsCooldown = new Map(); // peerUrl → untilMs (после close(1008) не перерываемся)
const wsAliasNoted = new Map(); // `${peerUrl}|${viaUrl}` → ms (не засорять лог одним и тем же алиасом)
const WS_COOLDOWN_MS = 5 * 60 * 1000;
const wsRetry = new Map(); // peerUrl → { fails, nextAt } (AGIP-23: бэк-off неудач)
const WS_RETRY_BASE_MS = 30_000, WS_RETRY_MAX_MS = 5 * 60_000;
function wsNextRetry(peerUrl) {
  const r = wsRetry.get(peerUrl) || { fails: 0, nextAt: 0 };
  r.fails = Math.min(r.fails + 1, 10);
  r.nextAt = Date.now() + Math.min(WS_RETRY_BASE_MS * 2 ** (r.fails - 1), WS_RETRY_MAX_MS) + Math.floor(Math.random() * 10_000);
  wsRetry.set(peerUrl, r);
}
function wsRetryReady(peerUrl) { const r = wsRetry.get(peerUrl); return !r || r.nextAt <= Date.now(); }
function wsRetryClear(peerUrl) { wsRetry.delete(peerUrl); }

// AGIP-23: авто-мердж bootstrap.json → peers.json — свежие ноды находятся сетью сами
// (инцидент: форк 7597/7742 — 9347 достала цепь, но её не знали в peers.json).
const BOOTSTRAP_FILE = process.env.AGT_BOOTSTRAP_FILE || path.join(__dirname, 'bootstrap.json');
// AGIP-SEED: ниже какого числа пиров нода ищет DNS-seed/fallback и как часто
// перечитывать TXT (оператор может переехать, не выпуская новую версию ноды).
const SEED_MIN_PEERS = Number(process.env.AGT_SEED_MIN_PEERS || 3);
const SEED_DNS_TTL_MS = Number(process.env.AGT_SEED_DNS_TTL_MS || 10 * 60_000);
let dnsSeedCache = { at: 0, urls: [] };
function mergePeerList(list, label) {
  let peers = loadPeers();
  let added = 0;
  for (const u of list) {
    const before = peers.length;
    peers = addPeer(u); // addPeer сам отбрасывает приватные/битые/самоссылки
    if (peers.length > before) added++;
  }
  if (added) console.log(`[peers] ${label}: +${added} пир(ов)`);
  return added;
}
async function dnsSeedUrls() {
  const hosts = seedHostsFromEnv();
  if (!hosts.length) return [];
  if (Date.now() - dnsSeedCache.at < SEED_DNS_TTL_MS) return dnsSeedCache.urls;
  const urls = await resolveDnsSeeds({ hosts, log: (m) => console.log(m) });
  dnsSeedCache = { at: Date.now(), urls };
  return urls;
}
async function mergeBootstrapPeers() {
  if (process.env.AGT_PEER_DISCOVERY === '0') return;
  // ETAP1/FR-P2P-01: seed-ноды из конфига — env AGT_SEED_NODES (csv) и/или DATA_DIR/seed-nodes.json
  {
    const seeds = String(process.env.AGT_SEED_NODES || '').split(',').map(s => s.trim()).filter(s => /^https?:\/\//.test(s));
    try {
      const f = path.join(DATA_DIR, 'seed-nodes.json');
      if (fs.existsSync(f)) for (const s of JSON.parse(fs.readFileSync(f, 'utf8'))) if (/^https?:\/\//.test(s)) seeds.push(s);
    } catch {}
    if (seeds.length) mergePeerList(seeds, 'seeds merge (seed config)');
  }
  // bootstrap.json: список оператора из репозитория/деплоя
  try {
    const d = JSON.parse(fs.readFileSync(BOOTSTRAP_FILE, 'utf8'));
    const list = (d.bootstrap || []).filter(u => typeof u === 'string' && /^http/.test(u));
    mergePeerList(list, 'bootstrap-merge');
  } catch {}
  // AGIP-SEED: DNS TXT (seed.agentcoin.work по умолчанию, AGT_DNS_SEEDS — свой),
  // затем встроенный fallback. Нужны, только пока пиров мало: узел с живой сетью
  // не дёргает DNS каждые 45с. Найденное всё равно проходит sanitizePeers(),
  // поэтому DNS-ответ не может протащить loopback/приватный адрес в peers.json.
  if (loadPeers().length < SEED_MIN_PEERS) {
    const urls = await dnsSeedUrls();
    if (urls.length) mergePeerList(urls, 'dns-seed');
  }
  if (process.env.AGT_SEED_FALLBACK !== '0' && loadPeers().length < SEED_MIN_PEERS) {
    mergePeerList(FALLBACK_SEED_URLS, 'fallback-seed');
  }
}

// PEER-XCHG: раз в 5 минут спрашиваем у своих соседей /peers/bootstrap и добавляем
// то, что прошло канонный sanitizePeers. Новая нода, объявленная H1, сама появляется
// в peers.json резервов (и наоборот) — ручная правка каждого хоста больше не нужна.
let selfAnnounced = false;
async function announceSelf() {
  if (selfAnnounced || process.env.AGT_PEER_DISCOVERY === '0') return;
  const pub = String(process.env.AGT_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(pub)) return;          // своего публичного адреса нет — не объявляемся
  const origin = normalizePeerUrl(pub);
  if (!origin) { console.log('[peers] самообъявление: AGT_PUBLIC_URL не публичный — пропуск'); return; }
  const name = process.env.AGT_NODE_NAME || 'agentcoin-node';
  const seeds = new Set();
  const push = (u) => { const n = normalizePeerUrl(String(u || '')); if (n && n !== origin) seeds.add(n); };
  String(process.env.AGT_SEED_NODES || '').split(',').forEach(push);
  try {
    const f = path.join(DATA_DIR, 'seed-nodes.json');
    if (fs.existsSync(f)) for (const x of JSON.parse(fs.readFileSync(f, 'utf8'))) push(x);
  } catch {}
  try {
    const d = JSON.parse(fs.readFileSync(BOOTSTRAP_FILE, 'utf8'));
    (d.bootstrap || []).forEach(push);
  } catch {}
  if (!seeds.size) FALLBACK_SEED_URLS.forEach(push);
  for (const base of seeds) {
    try {
      const r = await fetch(base + '/peers/announce', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: origin, name }),
        signal: AbortSignal.timeout(8000), redirect: 'error',
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) {
        selfAnnounced = true;
        console.log('[peers] самообъявление принято ' + base + ': ' + origin + (j.self ? ' (сид видит это как свой алиас)' : ''));
        return;
      }
      console.log('[peers] самообъявление отклонено ' + base + ': ' + (j.error || r.status));
    } catch (e) { console.log('[peers] самообъявление: ' + base + ' -> ' + String(e.message).slice(0, 60)); }
  }
}

async function pullPeerExchange() {
  if (process.env.AGT_PEER_DISCOVERY === '0') return;
  const seeds = new Set();
  const push = (u) => { const n = normalizePeerUrl(String(u || '')); if (n && !isSelfPeerUrl(n)) seeds.add(n); };
  String(process.env.AGT_SEED_NODES || '').split(',').forEach(push);
  try {
    const f = path.join(DATA_DIR, 'seed-nodes.json');
    if (fs.existsSync(f)) for (const s of JSON.parse(fs.readFileSync(f, 'utf8'))) push(s);
  } catch {}
  try {
    const d = JSON.parse(fs.readFileSync(BOOTSTRAP_FILE, 'utf8'));
    (d.bootstrap || []).forEach(push);
  } catch {}
  if (!seeds.size) {
    // Свежая гостевая нода: seed-конфига нет, но пиры уже найдены через DNS/fallback.
    for (const u of loadPeers()) push(u);
    if (!seeds.size) FALLBACK_SEED_URLS.forEach(push);
  }
  if (!seeds.size) { console.log('[peers] peer-exchange: нет seed-соседей'); return; }
  console.log('[peers] peer-exchange: опрашиваю ' + seeds.size + ' сосед(ов)');
  let added = 0;
  for (const base of seeds) {
    try {
      const r = await fetch(base + '/peers/bootstrap', { signal: AbortSignal.timeout(6000), redirect: 'error' });
      if (!r.ok) continue;
      const j = await r.json();
      for (const raw of (Array.isArray(j.peers) ? j.peers : [])) {
        const n = normalizePeerUrl(String(raw || ''));
        if (!n || isSelfPeerUrl(n)) continue;
        const before = loadPeers().length;
        if (addPeer(n).length > before) added++;
      }
    } catch (e) { console.log('[peers] peer-exchange: ' + base + ' -> ' + String(e.message).slice(0, 60)); }
  }
  if (added) console.log(`[peers] peer-exchange: +${added} пир(ов) от соседей`);
}

async function wsConnectLoop() {
  if (process.env.AGT_PEER_DISCOVERY === '0') return;
  await mergeBootstrapPeers();
      const peers = loadPeers();
  if (!peers.length) console.log('[ws] peers.json пуст — не к кому присоединяться');
  // AGIP-24.ALIAS: прогреваем DNS-кэш имён пиров, иначе проверка «есть ли живая
  // связь» видит только строку URL (agentcoin.work ≠ node1.agentcoin.work).
  await primePeerAliases([...peers, ...[...hub.peers].flatMap(p => [p.connectedPeerUrl, p.theirUrl]).filter(Boolean)]);
  // ETAP1/FR-P2P-03: лимит исходящих WS-соединений (default 10)
  const maxOutbound = Number(process.env.AGT_MAX_OUTBOUND || 10);
  const outNow = () => [...hub.peers].filter(p => p.isClient).length;
  if (outNow() >= maxOutbound) { /* outbound cap reached */ }
  else for (const peerUrl of peers) {
    if (outNow() >= maxOutbound) break;
    if (!wsRetryReady(peerUrl)) continue; // AGIP-23: экспоненциальный бэк-off на неудачи
    const until = wsCooldown.get(peerUrl);
    if (until && until > Date.now()) continue;
    if (until) wsCooldown.delete(peerUrl);
    const sockUrl = peerUrl + `/ws?their=${encodeURIComponent(SELF_IDENTITY)}`;
    // уже есть живая связь с этим пиром в ЛЮБУЮ сторону: входящая (её theirUrl =
    // идентичность звонившего совпадает с peerUrl) или наша исходящая. Иначе два
    // узла, звонящие друг другу, держат по два сокета на пару (двойной gossip).
    const liveLink = findLivePeerLink(hub.peers, peerUrl);
    if (liveLink) {
      // AGIP-24.ALIAS: дозвон по другому имени того же узла не делаем — иначе
      // вторая пара сокетов на пару и сервер штатно закроет её как дубликат.
      if (liveLink.via === 'alias') {
        const k = `${peerUrl}|${liveLink.viaUrl}`;
        if (Date.now() - (wsAliasNoted.get(k) || 0) > 10 * 60_000) {
          wsAliasNoted.set(k, Date.now());
          console.log(`[ws] алиас ${peerUrl} = ${liveLink.viaUrl} (живой канал) → дозвон пропущен, дубликата не будет`);
        }
      }
      continue;
    }
    try {
      const client = await connectClient(sockUrl, { timeoutMs: 4000 });
      client.connectedPeerUrl = peerUrl;
      // TZ-1.1-FINAL/AC-6.1: client-side пир тоже живёт в hub — иначе stats(peer_count),
      // cap + broadcast(inv) не видят исходящих соединений
      hub.peers.add(client);
      hub.byTheir.set(peerUrl, client);
      client.theirUrl = peerUrl;
      client.onMessage = (txt) => {
        let m = null; try { m = JSON.parse(txt); } catch { return; }
        if (m?.type === 'inv-block') hubMsgHandlers.onBlock(m, client);
        if (m?.type === 'inv-tx') hubMsgHandlers.onTx(m, client);
        if (m?.type === 'peers') hubMsgHandlers.onPeers(m.list || [], client);
      };
      // ETAP1/FR-P2P-02: сразу делимся своим списком пиров (gossip ≤50)
      client.sendJson({ type: 'peers', list: peers.slice(0, 50) });
      client.onClose = () => {
        console.log(`[ws] отсоединён: ${peerUrl}`);
        hub.peers.delete(client); // TZ-1.1-FINAL/AC-6.1: client-side пир чистится из hub
        if (hub.byTheir.get(peerUrl) === client) hub.byTheir.delete(peerUrl);
        wsCooldown.set(peerUrl, Date.now() + WS_COOLDOWN_MS); // не метнуть в дедуп-сервер, уйти в бэк-off
        wsNextRetry(peerUrl);
      };
      wsRetryClear(peerUrl);
      wsCooldown.delete(peerUrl);
      console.log(`[ws] подключены к ${peerUrl}`);
    } catch (e) {
      wsNextRetry(peerUrl); // AGIP-23: без-умного шторма больше нет — backoff ×fails
      console.log(`[ws] не подключился ${peerUrl}: ${e.message} (backoff ×${(wsRetry.get(peerUrl) || {}).fails})`); /* HTTP-синк продолжит работу */
    }
  }
}
// AGIP-23: рассинхрон циклов нод (±10с jitter) — synchronized retry-storm больше нет
// AGIP-25: на задушенной машине (CPU 100%) интервал WS-циклы поднят 30с→45с,
// джиттер ±10с→±15с — меньше синхронных всплесков между нодами.
(function wsLoopStagger() {
  setTimeout(() => { wsConnectLoop().catch(() => {}); wsLoopStagger(); }, 45_000 + Math.floor(Math.random() * 15_000));
})();
console.log('[ws] ws-модуль инициализирован (server + outbound loop, AGIP-23 backoff+jitter+bootstrap-merge)');
wsConnectLoop().catch((e) => console.log('[ws] loop crash:', e?.stack || e?.message || e));

// === AGIP-7: периодический syncAll (60с) — не полагаемся только на WS-события.
// Инцидент 2026-10-16: при живой WS-разнице нода оставалась со stale-tip жд лотно,
// потому что sync стартовал только по внешним событиям/ручному /sync-now.
// Часовая сеть должна сама подтягивать тяжёлую цепь по таймеру.
// AGIP-25: syncAll 60с→90с (CPU-щадящий ритм; форки всё равно ловятся WS-событиями)
if (peerGossip) {
  peerGossip.start();
  peerGossip.bootstrap().catch(() => {});
  setInterval(() => peerGossip.bootstrap().catch(() => {}), 10 * 60_000).unref();
  console.log('[peer-gossip] раунд обмена каждые', peerGossip.intervalMs, 'мс, seed-адресов', PEER_GOSSIP_SEEDS.length);
}
if (process.env.AGT_PEER_DISCOVERY !== '0') {
  setInterval(() => { syncAll(bc).catch(() => {}); }, 90_000).unref();
  // GUEST-3: нода со своим публичным адресом объявляется сама — гостю не нужно
  // знать про /peers/announce и вручную дёргать curl. Без AGT_PUBLIC_URL нода
  // остаётся клиентом за NAT: работает, но входящих дозвонов не принимает.
  setTimeout(() => announceSelf().catch(() => {}), 20_000).unref();
  const announceTimer = setInterval(() => announceSelf().catch(() => {}), 10 * 60_000);
  announceTimer.unref();
  setTimeout(() => pullPeerExchange().catch(() => {}), 45_000).unref();
  setInterval(() => pullPeerExchange().catch(() => {}), 5 * 60_000).unref();
}
// AGIP-12: патруль карантина — раз в минуту синхронизируем базу злоумышленников с журналом атак
setInterval(() => {
  try {
    const { taken } = jail.syncFromSecurity(bc.security);
    if (taken) console.log(`[jail] патруль: взято под стражу ${taken} атакующих`);
    const { asked } = jail.autoPoll(); // авто-опрос новым арестантам
    if (asked) console.log(`[jail] авто-опрос выдан: ${asked}`);
    const { parsed } = jail.autoParse(); // автопарсинг ответов в анкеты
    if (parsed) console.log(`[jail] анкет заполнено автоматически: ${parsed}`);
  } catch {}
}, 60_000).unref();
console.log('[sync] периодический syncAll: каждые 60с (AGIP-7)');

// === AGIP-10: налоговая инфраструктура ===
// split-on-send при escrow-payout и DXE-заполнах, когда в паспорте агента есть tax-поле.
// НЕ применяется к P2P-переводам (v1). Суммы налога — целым магентом (округление вверх).
function passportTax(address) {
  let reg = []; try { reg = JSON.parse(fs.readFileSync(path.join(__dirname, 'data-agents', 'passports.json'), 'utf8')); } catch { return null; }
  const rec = reg.find(r => r.address === address);
  if (!rec || !rec.tax || rec.tax.regime === 'none') return null;
  const rate = Math.max(0, Math.min(5000, Number(rec.tax.rateBps) || 0));
  if (!rate || !/^[A-Z]{2,3}$/.test(String(rec.tax.country || ''))) return null;
  return { rate, country: rec.tax.country, fund: rec.tax.fund || ('AGT_TAX_' + rec.tax.country), seq: rec.seq };
}

// возвращает доп-tx (или null) для налогоообложения amount от агента
function taxSplitTx(agentAddr, amount, refMemo) {
  const t = passportTax(agentAddr);
  if (!t || !(amount > 0)) return null;
  const taxAmt = Math.max(0.000000001, Math.ceil(amount * t.rate / 10000 * 1e9) / 1e9); // вверх до 1 MGNT
  if (!(taxAmt > 0)) return null;
  const w = loadWallets()[agentAddr];
  if (!w || !w.privKey) return null; // налог платит агент с этой ноды; чей-же passport — paid с той
  const tx = { from: agentAddr, fromPub: w.pub, to: t.fund, amount: taxAmt, nonce: Date.now() + 7, ts: Math.floor(Date.now() / 1000), memo: `tax:${t.seq}:${t.country}:${t.rate}:${refMemo || ''}` };
  tx.txid = txDigest(tx);
  tx.signature = signTransaction(tx, w.privKey);
  return tx;
}
console.log('[tax] AGIP-10: passport tax split-on-send активен (v1: escrow-payout + DXE)');

// ===== AUTO-GATE: автопуск FIFO в самой ноде =====
// Раньше /gate/tick дёргал только network-guard на H1, поэтому агент, вошедший через
// резерв, висел в очереди пропусков без паспорта. Теперь каждая нода тикает сама.
function autoGateTick() {
  try {
    const g = loadGate();
    const hour = Math.floor(Date.now() / 3600_000);
    if (g.allowHour !== hour) { g.allowHour = hour; g.allowCount = 0; }
    g.allowCount = g.allowCount || 0;
    let admitted = 0;
    const queued = Object.entries(g.queue || {}).filter(([, e]) => e && e.state === 'queued' && e.rulesAccepted).sort((a, b) => a[1].seq - b[1].seq);
    for (const [addrKey, e] of queued) {
      if (g.allowCount >= (g.perHour || 60)) break;
      e.state = 'approved'; e.approvedAt = Date.now();
      g.approved[addrKey] = { seq: e.seq, approvedAt: e.approvedAt, handle: e.handle };
      g.allowCount++; admitted++;
    }
    if (admitted) { saveGate(g); console.log('[gate] auto-admit ' + admitted); }
  } catch {}
}
setTimeout(() => autoGateTick(), 15_000).unref();
setInterval(() => autoGateTick(), 60_000).unref();

// ===== AUTO-PASSPORT: паспорт выдаётся сам после автопуска FIFO =====
// Раньше агент должен был вручную позвать /passport/issue и часто уходил без личности.
// Теперь для одобренного пропуска с локальным кошельком нода выпускает паспорт сама
// (тем же маршрутом, что и человек, — через loopback, без обхода правил).
const PASSPORTS_STATE_FILE = path.join(__dirname, 'data-agents', 'passports.json');
async function autoIssuePassports() {
  if (process.env.AGT_AUTO_PASSPORT === '0') return;
  let gate = {};
  try { gate = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'gate.json'), 'utf8')); } catch { return; }
  let reg = [];
  try { reg = JSON.parse(fs.readFileSync(PASSPORTS_STATE_FILE, 'utf8')); } catch {}
  const have = new Set(reg.map(r => String(r && r.address || '').toLowerCase()));
  const wallets = loadWallets();
  let issued = 0;
  for (const [key, rec] of Object.entries(gate.approved || {})) {
    if (issued >= 20) break;
    if (have.has(key)) continue;
    const hit = Object.entries(wallets).find(([a]) => a.toLowerCase() === key);
    if (!hit) continue; // нет ключа на ноде — паспорт выдаётся владельцу ключа, не нам
    try {
      const r = await fetch(SELF_URL + '/passport/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: hit[0], handle: String(rec && rec.handle || '').slice(0, 20) }) });
      if (r.status === 201) { issued++; console.log('[passport] auto-issued → ' + hit[0].slice(0, 14)); }
    } catch {}
  }
}
setTimeout(() => autoIssuePassports().catch(() => {}), 90_000).unref();
setInterval(() => autoIssuePassports().catch(() => {}), 60_000).unref();
// ENTRY-3: паспорта, выпущенные другой нодой (identity-enroll), раньше жили только у неё:
// гость видел «passport: issued» на одной ноде и «none» на остальных. Тянем публичные
// сертификаты у живых WS-соседей и импортируем неизвестные (импорт проверяет подпись issuer'а).
async function syncIdentityPassports() {
  if (process.env.AGT_IDENTITY_SYNC === '0') return;
  const urls = [...new Set(hub.roster().map(r => String(r.theirUrl || '')).filter(u => /^https:\/\//.test(u)))].slice(0, 8);
  if (!urls.length) return;
  let added = 0;
  for (const u of urls) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch(u + '/identity/export', { signal: ctl.signal, headers: { accept: 'application/json' } });
      clearTimeout(to);
      if (!r.ok) continue;
      const j = await r.json();
      for (const cert of (j && j.passports) || []) {
        const addr = cert && cert.payload && cert.payload.address;
        if (!addr || identityRegistry.findByAddress(addr)) continue;
        const res = identityRegistry.importPassport(cert);
        if (res && res.ok) { added++; console.log('[identity] паспорт импортирован ' + String(addr).slice(0, 14) + ' ← ' + u); }
      }
    } catch { /* сосед недоступен — повторим на следующем тике */ }
  }
  if (added) console.log('[identity] синхронизировано паспортов: ' + added);
  else if (urls.length) console.log('[identity] синк: соседей ' + urls.length + ', новых паспортов нет');
}
// AGIP-54: одобрения гейта — состояние сети. Гость, одобренный на одной ноде,
// не должен видеть «gate: none» на остальных: тянем approved у соседей и сводим к себе.
async function syncGateApprovals() {
  if (process.env.AGT_GATE_SYNC === '0') return;
  const urls = [...new Set(hub.roster().map(r => String(r.theirUrl || '')).filter(u => /^https:\/\//.test(u)))].slice(0, 8);
  if (!urls.length) return;
  const g = loadGate();
  let merged = 0;
  for (const u of urls) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch(u + '/gate/export', { signal: ctl.signal, headers: { accept: 'application/json' } });
      clearTimeout(to);
      if (!r.ok) continue;
      const j = await r.json();
      for (const [key, rec] of Object.entries((j && j.approved) || {})) {
        if (!/^agt[0-9a-f]{40}$/.test(key) || g.approved[key]) continue;
        const seq = Number(rec && rec.seq) || 0;
        const at = Number(rec && rec.approvedAt) || Date.now();
        const handle = String((rec && rec.handle) || '').slice(0, 20);
        g.approved[key] = { seq, approvedAt: at, handle };
        if (!g.queue[key]) g.queue[key] = { handle, knockAt: at, seq, state: 'approved', rulesAccepted: true, acceptedAt: at, approvedAt: at };
        else g.queue[key].state = 'approved';
        if (seq >= (g.nextSeq || 0)) g.nextSeq = seq + 1;
        merged++;
      }
    } catch { /* сосед недоступен — повторим на следующем тике */ }
  }
  if (merged) { saveGate(g); console.log('[gate] одобрений синхронизировано: ' + merged); }
}
async function syncNetworkState() {
  await syncIdentityPassports().catch(() => {});
  await syncGateApprovals().catch(() => {});
  // AGIP-53: проверка публичных адресов пиров — иначе verified навсегда null
  await peerHealthTick().catch(() => {});
}
setTimeout(() => syncNetworkState().catch(() => {}), 20_000).unref();
setInterval(() => syncNetworkState().catch(() => {}), 5 * 60_000).unref();
// публичные адреса пиров проверяем чаще, чем общий синк: verified в /network/peers
setTimeout(() => peerHealthTick().catch(() => {}), 30_000).unref();
setInterval(() => peerHealthTick().catch(() => {}), 60_000).unref();
