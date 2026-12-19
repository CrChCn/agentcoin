// Node1 colony ledger: nodes, internal accounts, spawn payments and verified work receipts.
// This is a separate accounting contour in v1. It never mints AGT and never touches the chain.
import fs from 'node:fs';
import path from 'node:path';
import {
  COLONY_PATHS,
  COLONY_VERSION,
  ColonyError,
  DEFAULT_LIMITS,
  TASKS,
  USDC_BY_NETWORK,
  MICRO_AGT,
  agtToMicro,
  publicJwk,
  validateRegisterPayload,
  validateHeartbeatPayload,
  validateReceiptsPayload,
  validateJobRequest,
  verifyRequestSignature,
} from './protocol.mjs';

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? String(headers[key] ?? '') : '';
}

function samePublicKey(a, b) {
  return Boolean(a && b) && a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y;
}

function normalizeLimits(overrides = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const key of [
    'maxNodes', 'maxChildrenPerNode', 'maxDepth', 'heartbeatSec', 'offlineSec', 'spawnLockTtlMs',
    'bodyBytes', 'workPerMinute', 'workPerDay', 'aiDailyCalls', 'maxInputChars', 'maxOutputChars',
    'aiMaxTokens', 'aiTimeoutMs', 'receiptsPerBatch', 'maxReceiptsOutbox', 'authFailuresPerMinute',
    'authBlockSec', 'clockSkewSec', 'nonceTtlSec', 'parentShareBps', 'protocolShareBps',
  ]) {
    if (!Number.isSafeInteger(Number(limits[key])) || Number(limits[key]) < 0) {
      throw new ColonyError(`invalid_limit_${key}`, 500);
    }
    limits[key] = Number(limits[key]);
  }
  limits.spawnPriceAtomic = String(limits.spawnPriceAtomic);
  if (!/^[0-9]+$/.test(limits.spawnPriceAtomic) || BigInt(limits.spawnPriceAtomic) <= 0n) {
    throw new ColonyError('invalid_limit_spawn_price', 500);
  }
  if (limits.parentShareBps + limits.protocolShareBps !== 10000) {
    throw new ColonyError('invalid_share_bps', 500);
  }
  const token = USDC_BY_NETWORK[limits.network];
  if (token) {
    limits.asset = String(limits.asset || token.asset);
    limits.assetName = String(limits.assetName || token.name);
    limits.assetVersion = String(limits.assetVersion || token.version);
  }
  limits.payTo = limits.payTo ? String(limits.payTo) : '';
  limits.asset = limits.asset ? String(limits.asset) : '';
  return limits;
}

export class ColonyLedger {
  constructor({ dataDir, now = Date.now, limits = {} } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new ColonyError('data_dir_required', 500);
    this.now = now;
    this.limits = normalizeLimits(limits);
    this.dir = path.join(dataDir, 'colony');
    this.file = path.join(this.dir, 'state.json');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.state = this._load();
    this._ensureAccount('colony:protocol');
  }

  _load() {
    if (!fs.existsSync(this.file)) {
      return {
        version: 1,
        nodes: {},
        accounts: {},
        payments: {},
        receipts: {},
        jobs: {},
        nonces: {},
        journal: [],
        stats: { spawnPayments: 0, receiptsAccepted: 0, jobsFunded: 0, jobsPaid: 0 },
        agtRewardBudgetMicro: this.limits.agtRewardBudgetMicro,
        agtRewardedMicro: '0',
        createdAt: this.now(),
      };
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      throw new ColonyError('colony_state_corrupt', 500);
    }
    if (!raw || raw.version !== 1 || typeof raw.nodes !== 'object' || Array.isArray(raw.nodes)) {
      throw new ColonyError('colony_state_corrupt', 500);
    }
    for (const key of ['accounts', 'payments', 'receipts', 'jobs', 'nonces']) {
      if (!raw[key] || typeof raw[key] !== 'object' || Array.isArray(raw[key])) raw[key] = {};
    }
    if (!Array.isArray(raw.journal)) raw.journal = [];
    if (!raw.stats) raw.stats = { spawnPayments: 0, receiptsAccepted: 0, jobsFunded: 0, jobsPaid: 0 };
    if (!raw.agtRewardBudgetMicro) raw.agtRewardBudgetMicro = this.limits.agtRewardBudgetMicro;
    if (!raw.agtRewardedMicro) raw.agtRewardedMicro = '0';
    return raw;
  }

  _save() {
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    try {
      fs.renameSync(tmp, this.file);
    } catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EEXIST'].includes(error.code)) {
        fs.rmSync(this.file, { force: true });
        fs.renameSync(tmp, this.file);
      } else {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        throw error;
      }
    }
  }

  nowSec() {
    return Math.floor(this.now() / 1000);
  }

  _ensureAccount(id) {
    if (!this.state.accounts[id]) {
      this.state.accounts[id] = { agtMicro: '0', usdcMicro: '0', createdAt: this.now() };
    }
    return this.state.accounts[id];
  }

  _credit(accountId, field, amount, reason, ref) {
    if (typeof amount !== 'bigint' || amount < 0n) throw new ColonyError('invalid_credit', 500);
    const account = this._ensureAccount(accountId);
    const next = BigInt(account[field] || '0') + amount;
    account[field] = next.toString();
    account.updatedAt = this.now();
    this.state.journal.push({
      accountId, field, delta: amount.toString(), reason, ref, at: this.now(),
    });
    if (this.state.journal.length > 2000) this.state.journal.splice(0, this.state.journal.length - 2000);
    return account;
  }

  getAccount(nodeId) {
    const id = String(nodeId).startsWith('colony:') ? String(nodeId) : `colony:${nodeId}`;
    const acc = this.state.accounts[id];
    return acc ? { account: id, agtMicro: String(acc.agtMicro || '0'), usdcMicro: String(acc.usdcMicro || '0') } : null;
  }

  publicNode(node) {
    if (!node) return null;
    const offlineMs = this.limits.offlineSec * 1000;
    const status = this.now() - Number(node.lastSeenAt || 0) <= offlineMs ? 'online' : 'offline';
    return {
      id: node.id,
      parentId: node.parentId,
      depth: node.depth,
      name: node.name,
      publicKey: publicJwk(node.publicKey),
      apiBase: node.apiBase,
      services: node.services,
      status,
      createdAt: node.createdAt,
      lastSeenAt: node.lastSeenAt,
    };
  }

  config() {
    return {
      network: this.limits.network,
      spawnPriceAtomic: this.limits.spawnPriceAtomic,
      maxNodes: this.limits.maxNodes,
      maxChildrenPerNode: this.limits.maxChildrenPerNode,
      maxDepth: this.limits.maxDepth,
      heartbeatSec: this.limits.heartbeatSec,
      offlineSec: this.limits.offlineSec,
      workPerMinute: this.limits.workPerMinute,
      workPerDay: this.limits.workPerDay,
      aiDailyCalls: this.limits.aiDailyCalls,
      maxInputChars: this.limits.maxInputChars,
      maxOutputChars: this.limits.maxOutputChars,
      aiMaxTokens: this.limits.aiMaxTokens,
      parentShareBps: this.limits.parentShareBps,
      protocolShareBps: this.limits.protocolShareBps,
      tasks: Object.fromEntries(Object.entries(TASKS).map(([id, task]) => [id, { priceAgt: task.priceAgt, ai: task.ai, title: task.title }])),
    };
  }

  _pruneNonces(nowSec) {
    for (const [key, exp] of Object.entries(this.state.nonces)) {
      if (Number(exp) <= nowSec) delete this.state.nonces[key];
    }
  }

  _consumeNonce(nodeId, nonce, nowSec) {
    this._pruneNonces(nowSec);
    const key = `${nodeId}:${nonce}`;
    if (this.state.nonces[key]) throw new ColonyError('nonce_replayed', 409);
    this.state.nonces[key] = nowSec + this.limits.nonceTtlSec;
  }

  async _verifySigned({ nodeId, publicKey, method, path: requestPath, rawBody, headers, nowSec }) {
    const headerNode = headerValue(headers, 'x-colony-node');
    if (headerNode && headerNode !== nodeId) throw new ColonyError('node_header_mismatch', 401);
    const ts = headerValue(headers, 'x-colony-ts');
    const nonce = headerValue(headers, 'x-colony-nonce');
    const sig = headerValue(headers, 'x-colony-sig');
    const res = await verifyRequestSignature({
      publicKeyJwk: publicKey,
      nodeId,
      method,
      path: requestPath,
      body: rawBody,
      ts,
      nonce,
      sig,
      nowSec,
      maxSkewSec: this.limits.clockSkewSec,
    });
    if (!res.ok) {
      const code = res.reason === 'timestamp_skew' ? 'timestamp_skew' : 'invalid_signature';
      throw new ColonyError(code, 401, { reason: res.reason });
    }
    this._consumeNonce(nodeId, nonce, nowSec);
  }

  async register({ payload, rawBody, headers, nowSec = this.nowSec() }) {
    const input = validateRegisterPayload(payload);
    await this._verifySigned({
      nodeId: input.nodeId,
      publicKey: input.publicKey,
      method: 'POST',
      path: COLONY_PATHS.register,
      rawBody,
      headers,
      nowSec,
    });
    const existing = this.state.nodes[input.nodeId];
    if (existing) {
      if (!samePublicKey(existing.publicKey, input.publicKey)) throw new ColonyError('node_exists', 409);
      if (existing.parentId !== input.parentId) throw new ColonyError('node_exists', 409);
      if (input.spawn && existing.spawnPaymentRef !== input.spawn.paymentRef) throw new ColonyError('node_exists', 409);
      if (!input.spawn && existing.spawnPaymentRef) throw new ColonyError('node_exists', 409);
      return {
        ok: true,
        created: false,
        idempotent: true,
        node: this.publicNode(existing),
        account: this.getAccount(existing.id),
        config: this.config(),
      };
    }

    if (input.parentId === null) {
      const root = Object.values(this.state.nodes).find((n) => n.parentId === null);
      if (root) throw new ColonyError('root_exists', 409);
      const node = {
        id: input.nodeId,
        parentId: null,
        depth: 0,
        name: input.name,
        publicKey: input.publicKey,
        apiBase: input.apiBase,
        services: input.services,
        createdAt: this.now(),
        lastSeenAt: this.now(),
        heartbeatCount: 0,
        spawnPaymentRef: null,
      };
      this.state.nodes[node.id] = node;
      this._ensureAccount(`colony:${node.id}`);
      this._save();
      return {
        ok: true, created: true, idempotent: false,
        node: this.publicNode(node),
        account: this.getAccount(node.id),
        config: this.config(),
      };
    }

    const parent = this.state.nodes[input.parentId];
    if (!parent) throw new ColonyError('parent_not_found', 404);
    if (parent.depth + 1 > this.limits.maxDepth) throw new ColonyError('max_depth', 409);
    const children = Object.values(this.state.nodes).filter((n) => n.parentId === parent.id).length;
    if (children >= this.limits.maxChildrenPerNode) throw new ColonyError('max_children', 409);
    if (Object.keys(this.state.nodes).length >= this.limits.maxNodes) throw new ColonyError('max_nodes', 409);

    const spawn = input.spawn;
    if (!spawn) throw new ColonyError('spawn_payment_required', 400);
    if (spawn.network !== this.limits.network) throw new ColonyError('spawn_network_not_allowed', 400);
    if (spawn.amountMicroUsdc !== this.limits.spawnPriceAtomic) throw new ColonyError('spawn_amount_mismatch', 400);
    if (spawn.asset && this.limits.asset && spawn.asset.toLowerCase() !== this.limits.asset.toLowerCase()) {
      throw new ColonyError('spawn_asset_mismatch', 400);
    }
    if (spawn.payTo && this.limits.payTo && spawn.payTo.toLowerCase() !== this.limits.payTo.toLowerCase()) {
      throw new ColonyError('spawn_pay_to_mismatch', 400);
    }
    if (this.state.payments[spawn.paymentRef]) throw new ColonyError('payment_replayed', 409);

    const node = {
      id: input.nodeId,
      parentId: parent.id,
      depth: parent.depth + 1,
      name: input.name,
      publicKey: input.publicKey,
      apiBase: input.apiBase,
      services: input.services,
      createdAt: this.now(),
      lastSeenAt: this.now(),
      heartbeatCount: 0,
      spawnPaymentRef: spawn.paymentRef,
    };
    this.state.nodes[node.id] = node;
    this._ensureAccount(`colony:${node.id}`);
    this.state.payments[spawn.paymentRef] = {
      paymentRef: spawn.paymentRef,
      kind: 'spawn',
      network: spawn.network,
      amountMicroUsdc: spawn.amountMicroUsdc,
      asset: spawn.asset || this.limits.asset || null,
      payTo: spawn.payTo || this.limits.payTo || null,
      payer: spawn.payer || null,
      parentId: parent.id,
      nodeId: node.id,
      createdAt: this.now(),
    };

    const amount = BigInt(spawn.amountMicroUsdc);
    const parentShare = (amount * BigInt(this.limits.parentShareBps)) / 10000n;
    const protocolShare = amount - parentShare;
    this._credit(`colony:${parent.id}`, 'usdcMicro', parentShare, 'spawn_parent_share', spawn.paymentRef);
    this._credit('colony:protocol', 'usdcMicro', protocolShare, 'spawn_protocol_share', spawn.paymentRef);
    this.state.stats.spawnPayments = Number(this.state.stats.spawnPayments || 0) + 1;
    this._save();

    return {
      ok: true, created: true, idempotent: false,
      node: this.publicNode(node),
      account: this.getAccount(node.id),
      config: this.config(),
    };
  }

  async heartbeat({ payload, rawBody, headers, nowSec = this.nowSec() }) {
    const input = validateHeartbeatPayload(payload);
    const node = this.state.nodes[input.nodeId];
    if (!node) throw new ColonyError('node_not_found', 404);
    await this._verifySigned({
      nodeId: node.id,
      publicKey: node.publicKey,
      method: 'POST',
      path: COLONY_PATHS.heartbeat,
      rawBody,
      headers,
      nowSec,
    });
    node.lastSeenAt = this.now();
    node.heartbeatCount = Number(node.heartbeatCount || 0) + 1;
    this._save();
    return {
      ok: true,
      node: this.publicNode(node),
      config: this.config(),
      directives: [],
      now: this.now(),
    };
  }

  getNode(nodeId) {
    return this.publicNode(this.state.nodes[nodeId]);
  }

  getDirectory() {
    return Object.values(this.state.nodes)
      .sort((a, b) => Number(a.createdAt) - Number(b.createdAt))
      .map((node) => this.publicNode(node));
  }

  getJob(jobId) {
    const job = this.state.jobs[jobId];
    if (!job) return null;
    return { ...job };
  }

  createJob({ payload, nowMs = this.now() }) {
    const input = validateJobRequest(payload);
    const existing = this.state.jobs[input.jobId];
    if (existing) {
      if (existing.nodeId === input.nodeId && existing.task === input.task
        && existing.rewardAgtMicro === input.rewardAgtMicro && existing.paymentRef === input.paymentRef) {
        return { ok: true, created: false, job: { ...existing } };
      }
      throw new ColonyError('job_exists', 409);
    }
    const node = this.state.nodes[input.nodeId];
    if (!node) throw new ColonyError('node_not_found', 404);
    if (this.state.payments[input.paymentRef]) throw new ColonyError('payment_replayed', 409);
    const reward = BigInt(input.rewardAgtMicro);
    const budget = BigInt(this.state.agtRewardBudgetMicro || '0');
    const rewarded = BigInt(this.state.agtRewardedMicro || '0');
    const reserved = Object.values(this.state.jobs)
      .filter((job) => job.status === 'funded')
      .reduce((sum, job) => sum + BigInt(job.rewardAgtMicro || '0'), 0n);
    if (rewarded + reserved + reward > budget) throw new ColonyError('reward_budget_exhausted', 409);
    const job = {
      jobId: input.jobId,
      nodeId: input.nodeId,
      task: input.task,
      rewardAgtMicro: input.rewardAgtMicro,
      paymentRef: input.paymentRef,
      status: 'funded',
      createdAt: nowMs,
      paidAt: null,
      receiptId: null,
    };
    this.state.jobs[job.jobId] = job;
    this.state.payments[input.paymentRef] = {
      paymentRef: input.paymentRef,
      kind: 'job',
      nodeId: input.nodeId,
      jobId: input.jobId,
      createdAt: nowMs,
    };
    this.state.stats.jobsFunded = Number(this.state.stats.jobsFunded || 0) + 1;
    this._save();
    return { ok: true, created: true, job: { ...job } };
  }

  async acceptReceipts({ payload, rawBody, headers, nowSec = this.nowSec() }) {
    const input = validateReceiptsPayload(payload);
    const node = this.state.nodes[input.nodeId];
    if (!node) throw new ColonyError('node_not_found', 404);
    await this._verifySigned({
      nodeId: node.id,
      publicKey: node.publicKey,
      method: 'POST',
      path: COLONY_PATHS.receipts,
      rawBody,
      headers,
      nowSec,
    });

    const accepted = [];
    const rejected = [];
    const at = this.now();
    for (const receipt of input.receipts) {
      const prior = this.state.receipts[receipt.receiptId];
      if (prior) {
        if (prior.nodeId === node.id) {
          accepted.push({ receiptId: receipt.receiptId, rewardAgtMicro: '0', duplicate: true });
        } else {
          rejected.push({ receiptId: receipt.receiptId, error: 'receipt_id_conflict' });
        }
        continue;
      }
      let rewardMicro = '0';
      if (receipt.jobId) {
        const job = this.state.jobs[receipt.jobId];
        if (!job) { rejected.push({ receiptId: receipt.receiptId, error: 'job_not_found' }); continue; }
        if (job.nodeId !== node.id) { rejected.push({ receiptId: receipt.receiptId, error: 'job_not_for_node' }); continue; }
        if (job.status !== 'funded') { rejected.push({ receiptId: receipt.receiptId, error: 'job_not_funded' }); continue; }
        if (job.task !== receipt.task) { rejected.push({ receiptId: receipt.receiptId, error: 'task_mismatch' }); continue; }
        const amount = BigInt(job.rewardAgtMicro);
        const budget = BigInt(this.state.agtRewardBudgetMicro || '0');
        const rewarded = BigInt(this.state.agtRewardedMicro || '0');
        if (rewarded + amount > budget) {
          rejected.push({ receiptId: receipt.receiptId, error: 'reward_budget_exhausted' });
          continue;
        }
        this._credit(`colony:${node.id}`, 'agtMicro', amount, 'verified_job_reward', receipt.jobId);
        this.state.agtRewardedMicro = (rewarded + amount).toString();
        job.status = 'paid';
        job.paidAt = at;
        job.receiptId = receipt.receiptId;
        this.state.stats.jobsPaid = Number(this.state.stats.jobsPaid || 0) + 1;
        rewardMicro = amount.toString();
      }
      this.state.receipts[receipt.receiptId] = {
        receiptId: receipt.receiptId,
        nodeId: node.id,
        task: receipt.task,
        units: receipt.units,
        priceAgt: receipt.priceAgt,
        resultHash: receipt.resultHash,
        jobId: receipt.jobId || null,
        receiptTs: receipt.ts,
        acceptedAt: at,
        rewardAgtMicro: rewardMicro,
      };
      accepted.push({ receiptId: receipt.receiptId, rewardAgtMicro: rewardMicro, duplicate: false });
    }
    this.state.stats.receiptsAccepted = Number(this.state.stats.receiptsAccepted || 0) + accepted.filter((a) => !a.duplicate).length;
    this._save();
    return {
      ok: true,
      accepted,
      rejected,
      account: this.getAccount(node.id),
      stats: this.status(),
    };
  }

  status() {
    const budget = BigInt(this.state.agtRewardBudgetMicro || '0');
    const rewarded = BigInt(this.state.agtRewardedMicro || '0');
    const reserved = Object.values(this.state.jobs)
      .filter((job) => job.status === 'funded')
      .reduce((sum, job) => sum + BigInt(job.rewardAgtMicro || '0'), 0n);
    return {
      ok: true,
      service: 'agentcoin-colony-node1',
      version: COLONY_VERSION,
      nodes: Object.keys(this.state.nodes).length,
      accounts: Object.keys(this.state.accounts).length,
      jobs: Object.keys(this.state.jobs).length,
      receipts: Object.keys(this.state.receipts).length,
      spawnPayments: Number(this.state.stats.spawnPayments || 0),
      jobsFunded: Number(this.state.stats.jobsFunded || 0),
      jobsPaid: Number(this.state.stats.jobsPaid || 0),
      agtRewardBudgetMicro: budget.toString(),
      agtRewardedMicro: rewarded.toString(),
      agtReservedMicro: reserved.toString(),
      agtRewardRemainingMicro: (budget - rewarded - reserved).toString(),
      parentShareBps: this.limits.parentShareBps,
      protocolShareBps: this.limits.protocolShareBps,
    };
  }
}

export { normalizeLimits, MICRO_AGT, agtToMicro };
