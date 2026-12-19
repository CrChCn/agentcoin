// Durable Object: one isolated colony node per cell.
import { publicJwk } from '../../../colony/protocol.mjs';
import { createNodeState, signNodeRequest, workNode, flushNode, nodePublic } from './node-core.mjs';

function parseList(raw) {
  return String(raw || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 4);
}

function aiModels(env) {
  const fast = String(env.COLONY_AI_MODEL || '@cf/meta/llama-3.1-8b-instruct-fp8-fast');
  return {
    fast,
    premium: String(env.COLONY_AI_PREMIUM_MODEL || fast),
    image: String(env.COLONY_AI_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell'),
    fallback: parseList(env.COLONY_AI_FALLBACK_MODELS),
  };
}

export class ColonyNode {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      this.state = (await this.ctx.storage.get('state')) || null;
    });
  }

  async _save() {
    await this.ctx.storage.put('state', this.state);
  }

  async _scheduleAlarm() {
    const sec = Math.max(30, Number(this.state?.config?.heartbeatSec) || 60);
    await this.ctx.storage.setAlarm(Date.now() + sec * 1000);
  }

  async init(payload) {
    await this.ready;
    if (this.state) {
      return { ok: true, exists: true, publicKey: publicJwk(this.state.publicKeyJwk) };
    }
    this.state = await createNodeState(payload);
    await this._save();
    try {
      const current = await this.ctx.storage.getAlarm();
      if (!current) await this._scheduleAlarm();
    } catch {}
    return { ok: true, exists: false, publicKey: this.state.publicKeyJwk };
  }

  async signRequest(request) {
    await this.ready;
    if (!this.state) throw new Error('node_not_initialized');
    return signNodeRequest(this.state, request);
  }

  async work(request) {
    await this.ready;
    if (!this.state) return { ok: false, status: 404, code: 'node_not_found' };
    try {
      const result = await workNode({
        state: this.state,
        apiKeyHash: request?.apiKeyHash,
        body: request?.body,
        ai: this.env.AI || null,
        model: this.env.COLONY_AI_MODEL || '@cf/meta/llama-3.1-8b-instruct-fp8-fast',
        models: aiModels(this.env),
        gateway: this.env.COLONY_AI_GATEWAY || '',
        cacheTtl: Number(this.env.COLONY_AI_CACHE_TTL || 0) || 0,
        nowMs: request?.nowMs || Date.now(),
      });
      await this._save();
      return result;
    } catch {
      return { ok: false, status: 500, code: 'work_failed' };
    }
  }

  async flushReceipts() {
    await this.ready;
    if (!this.state) return { ok: false, error: 'node_not_found' };
    try {
      const result = await flushNode({
        state: this.state,
        node1Base: this.env.NODE1_BASE || 'https://agentcoin.work',
        fetchFn: fetch,
        nowMs: Date.now(),
      });
      await this._save();
      return result;
    } catch {
      return { ok: false, error: 'flush_failed' };
    }
  }

  async alarm() {
    await this.ready;
    if (!this.state) return;
    try {
      await this.flushReceipts();
    } catch {}
    await this._scheduleAlarm();
  }

  async getPublic(apiBase) {
    await this.ready;
    return this.state ? nodePublic(this.state, apiBase) : null;
  }
}
