// AGT-payable WireGuard VPN: orders, payment confirmation, peer provisioning and expiry.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateWireGuardKeypair, generatePresharedKey, renderClientConfig, validateEndpoint, validateWireGuardKey } from './wireguard.mjs';

export const VPN_PLANS = Object.freeze({
  vpn_month: Object.freeze({ id: 'vpn_month', title: 'VPN на 30 дней', days: 30, maxDevices: 1, priceAgt: 10 }),
  vpn_family_month: Object.freeze({ id: 'vpn_family_month', title: 'VPN на 30 дней, до 3 устройств', days: 30, maxDevices: 3, priceAgt: 25 }),
  vpn_year: Object.freeze({ id: 'vpn_year', title: 'VPN на 365 дней', days: 365, maxDevices: 1, priceAgt: 90 }),
});

export class VpnError extends Error {
  constructor(code, status = 400, extra = {}) {
    super(code);
    this.name = 'VpnError';
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

const AGT_ADDRESS_RE = /^AGT[0-9a-fA-F]{40}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAgtAddress(value) {
  return typeof value === 'string' && AGT_ADDRESS_RE.test(value);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function randomId(prefix, bytes = 10) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

function validateIpBase(base) {
  const value = String(base || '10.66.0').trim().replace(/\.+$/, '');
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!m || m.slice(1).some((part) => Number(part) > 255)) throw new VpnError('invalid_vpn_subnet', 500);
  return value;
}

function decodeStateKey(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  let key;
  if (/^[0-9a-fA-F]{64}$/.test(value)) key = Buffer.from(value, 'hex');
  else key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new VpnError('vpn_state_key_invalid', 500);
  return key;
}

function loadStateKey(dir, env) {
  const fromEnv = decodeStateKey(env.VPN_STATE_KEY);
  if (fromEnv) return fromEnv;
  const keyFile = path.join(dir, 'state.key');
  if (fs.existsSync(keyFile)) {
    const key = decodeStateKey(fs.readFileSync(keyFile, 'utf8'));
    if (!key) throw new VpnError('vpn_state_key_invalid', 500);
    return key;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, `${key.toString('base64')}\n`, { mode: 0o600 });
  return key;
}

function envInt(env, name, fallback, min = 1, max = 1_000_000) {
  const value = Number(env?.[name]);
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.min(max, Math.floor(value));
}

export function planList() {
  return Object.values(VPN_PLANS).map((plan) => ({ ...plan, priceAgt: plan.priceAgt }));
}

export class VpnService {
  constructor({
    dataDir,
    now = Date.now,
    env = {},
    backend,
    paymentVerifier,
    payTo = env.VPN_PAY_TO,
    endpoint = env.VPN_ENDPOINT,
    serverPublicKey = env.VPN_SERVER_PUBLIC_KEY,
    dns = env.VPN_DNS || '1.1.1.1, 1.0.0.1',
    allowedIps = env.VPN_ALLOWED_IPS || '0.0.0.0/0, ::/0',
    ipBase = env.VPN_SUBNET || '10.66.0',
    paymentTtlMs = Number(env.VPN_PAYMENT_TTL_SEC || 1800) * 1000,
    adminToken = env.VPN_ADMIN_TOKEN || '',
  } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new VpnError('data_dir_required', 500);
    if (!backend || typeof backend.addPeer !== 'function' || typeof backend.removePeer !== 'function') {
      throw new VpnError('wireguard_backend_required', 500);
    }
    if (!paymentVerifier || typeof paymentVerifier.verify !== 'function') {
      throw new VpnError('payment_verifier_required', 500);
    }
    if (!isAgtAddress(payTo)) throw new VpnError('vpn_pay_to_invalid', 500);
    validateWireGuardKey(serverPublicKey, 'server_public_key');
    this.now = now;
    this.backend = backend;
    this.paymentVerifier = paymentVerifier;
    this.payTo = payTo;
    this.endpoint = validateEndpoint(endpoint);
    this.serverPublicKey = serverPublicKey;
    this.dns = dns;
    this.allowedIps = allowedIps;
    this.ipBase = validateIpBase(ipBase);
    this.paymentTtlMs = Number.isFinite(paymentTtlMs) && paymentTtlMs > 0 ? Math.floor(paymentTtlMs) : 1_800_000;
    this.adminToken = String(adminToken || '');
    this.dir = path.join(dataDir, 'vpn');
    this.file = path.join(this.dir, 'state.json');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.stateKey = loadStateKey(this.dir, env);
    this.rateLimits = {
      orderPerMinute: envInt(env, 'VPN_ORDER_PER_MINUTE', 5),
      orderPerHour: envInt(env, 'VPN_ORDER_PER_HOUR', 20),
      orderGlobalPerMinute: envInt(env, 'VPN_ORDER_GLOBAL_PER_MINUTE', 30),
      confirmPerMinute: envInt(env, 'VPN_CONFIRM_PER_MINUTE', 10),
      confirmPerHour: envInt(env, 'VPN_CONFIRM_PER_HOUR', 60),
      confirmPerOrder: envInt(env, 'VPN_CONFIRM_ORDER_LIMIT', 5),
      confirmOrderWindowSec: envInt(env, 'VPN_CONFIRM_ORDER_WINDOW_SEC', 600),
      confirmGlobalPerMinute: envInt(env, 'VPN_CONFIRM_GLOBAL_PER_MINUTE', 60),
    };
    this.rateBuckets = new Map();
    this.state = this._load();
    this._migrateLegacySecrets();
  }

  _peerAad(peerId) {
    return `agentcoin-vpn-peer-v1:${peerId}`;
  }

  _encryptSecret(plaintext, aad) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.stateKey, iv);
    cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    return {
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ct: ct.toString('base64'),
    };
  }

  _decryptSecret(enc, aad) {
    if (!enc || enc.v !== 1 || enc.alg !== 'aes-256-gcm') throw new VpnError('vpn_state_decrypt_failed', 500);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.stateKey, Buffer.from(enc.iv, 'base64'));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(enc.ct, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw new VpnError('vpn_state_decrypt_failed', 500);
    }
  }

  _migrateLegacySecrets() {
    let changed = false;
    for (const order of Object.values(this.state.orders)) {
      for (const peer of order.peers || []) {
        const aad = this._peerAad(peer.peerId);
        if (typeof peer.presharedKey === 'string' && peer.presharedKey) {
          peer.presharedKeyEnc = this._encryptSecret(peer.presharedKey, aad);
          delete peer.presharedKey;
          changed = true;
        }
        if (typeof peer.wireguardConfig === 'string' && peer.wireguardConfig) {
          peer.wireguardConfigEnc = this._encryptSecret(peer.wireguardConfig, aad);
          delete peer.wireguardConfig;
          changed = true;
        }
      }
    }
    if (changed) this._save();
  }

  _checkRates(checks, nowMs) {
    const prepared = [];
    for (const { key, limit, windowMs } of checks) {
      const bucket = (this.rateBuckets.get(key) || []).filter((ts) => ts > nowMs - windowMs);
      if (bucket.length >= limit) {
        this.rateBuckets.set(key, bucket);
        const retryAfterSec = Math.max(1, Math.ceil((bucket[0] + windowMs - nowMs) / 1000));
        throw new VpnError('rate_limited', 429, { retryAfterSec });
      }
      prepared.push({ key, bucket });
    }
    for (const { key, bucket } of prepared) {
      bucket.push(nowMs);
      this.rateBuckets.set(key, bucket);
    }
    if (this.rateBuckets.size > 5000) {
      for (const [key, bucket] of this.rateBuckets) {
        const last = bucket[bucket.length - 1];
        if (!last || nowMs - last > 3_600_000) this.rateBuckets.delete(key);
      }
    }
  }

  _resetRate(key) {
    this.rateBuckets.delete(key);
  }

  _emptyState() {
    return { version: 1, orders: {}, peers: {}, usedTxids: {}, createdAt: this.now() };
  }

  _load() {
    if (!fs.existsSync(this.file)) return this._emptyState();
    let raw;
    try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { throw new VpnError('vpn_state_corrupt', 500); }
    if (!raw || raw.version !== 1 || !isPlainObject(raw.orders)) throw new VpnError('vpn_state_corrupt', 500);
    for (const key of ['orders', 'peers', 'usedTxids']) {
      if (!isPlainObject(raw[key])) raw[key] = {};
    }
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

  _requireOrder(orderId) {
    if (typeof orderId !== 'string' || !/^vpnord_[a-f0-9]{16,40}$/.test(orderId)) throw new VpnError('invalid_order_id', 400);
    const order = this.state.orders[orderId];
    if (!order) throw new VpnError('order_not_found', 404);
    return order;
  }

  _requireToken(order, token) {
    if (typeof token !== 'string' || !token) throw new VpnError('invalid_order_token', 401);
    if (!safeEqualHex(hashToken(token), order.tokenHash)) throw new VpnError('invalid_order_token', 401);
  }

  _view(order, { includeConfigs = false } = {}) {
    const plan = VPN_PLANS[order.planId];
    const out = {
      orderId: order.orderId,
      planId: order.planId,
      planTitle: plan?.title || order.planId,
      status: order.status,
      devices: order.devices,
      amountAgt: order.amountAgt,
      payTo: order.payTo,
      memo: order.memo,
      createdAt: order.createdAt,
      paymentExpiresAt: order.paymentExpiresAt,
      paidAt: order.paidAt || null,
      activatedAt: order.activatedAt || null,
      accessExpiresAt: order.accessExpiresAt || null,
      txid: order.txid || null,
    };
    if (order.lastError) out.lastError = order.lastError;
    if (includeConfigs && order.status === 'active') {
      out.configs = (order.peers || []).filter((peer) => !peer.revokedAt).map((peer) => ({
        peerId: peer.peerId,
        allowedIp: peer.allowedIp,
        config: this._decryptSecret(peer.wireguardConfigEnc, this._peerAad(peer.peerId)),
      }));
    }
    return out;
  }

  async _removeBackendPeer(peer) {
    try { await this.backend.removePeer({ publicKey: peer.publicKey }); } catch {}
  }

  async cleanupExpired(nowMs = this.now()) {
    let changed = false;
    let expiredOrders = 0;
    let revokedPeers = 0;
    for (const order of Object.values(this.state.orders)) {
      if (order.status === 'awaiting_payment' && Number(order.paymentExpiresAt || 0) <= nowMs) {
        order.status = 'expired';
        order.lastError = 'payment_window_expired';
        expiredOrders += 1;
        changed = true;
        continue;
      }
      if (order.status === 'active' && Number(order.accessExpiresAt || 0) <= nowMs) {
        for (const peer of order.peers || []) {
          if (peer.revokedAt) continue;
          peer.revokedAt = nowMs;
          this.state.peers[peer.peerId] ||= { peerId: peer.peerId, orderId: order.orderId, publicKey: peer.publicKey, allowedIp: peer.allowedIp, createdAt: peer.createdAt };
          this.state.peers[peer.peerId].revokedAt = nowMs;
          await this._removeBackendPeer(peer);
          revokedPeers += 1;
        }
        order.status = 'expired';
        order.lastError = 'subscription_expired';
        expiredOrders += 1;
        changed = true;
      }
    }
    if (changed) this._save();
    return { expiredOrders, revokedPeers };
  }

  async restoreActivePeers() {
    let restored = 0;
    for (const order of Object.values(this.state.orders)) {
      if (order.status !== 'active' || Number(order.accessExpiresAt || 0) <= this.now()) continue;
      for (const peer of order.peers || []) {
        if (peer.revokedAt) continue;
        try {
          const presharedKey = this._decryptSecret(peer.presharedKeyEnc, this._peerAad(peer.peerId));
          await this.backend.addPeer({ publicKey: peer.publicKey, presharedKey, allowedIp: peer.allowedIp });
          restored += 1;
        } catch {}
      }
    }
    return restored;
  }

  async createOrder({ planId, devices = 1, buyerAddress = null, clientIp = 'unknown' } = {}) {
    const nowMs = this.now();
    await this.cleanupExpired(nowMs);
    const ip = String(clientIp || 'unknown').slice(0, 80);
    this._checkRates([
      { key: `order:ip:${ip}:min`, limit: this.rateLimits.orderPerMinute, windowMs: 60_000 },
      { key: `order:ip:${ip}:hour`, limit: this.rateLimits.orderPerHour, windowMs: 3_600_000 },
      { key: 'order:global:min', limit: this.rateLimits.orderGlobalPerMinute, windowMs: 60_000 },
    ], nowMs);
    const plan = VPN_PLANS[planId];
    if (!plan) throw new VpnError('unknown_plan', 400);
    if (!Number.isSafeInteger(devices) || devices < 1 || devices > plan.maxDevices) throw new VpnError('invalid_devices', 400);
    if (buyerAddress !== null && buyerAddress !== undefined && buyerAddress !== '' && !isAgtAddress(buyerAddress)) {
      throw new VpnError('invalid_buyer_address', 400);
    }
    const createdAt = nowMs;
    const orderId = randomId('vpnord', 12);
    const accessToken = crypto.randomBytes(24).toString('hex');
    const order = {
      orderId,
      planId,
      devices,
      buyerAddress: buyerAddress || null,
      amountAgt: plan.priceAgt,
      payTo: this.payTo,
      memo: `vpn:${orderId}`,
      tokenHash: hashToken(accessToken),
      status: 'awaiting_payment',
      createdAt,
      paymentExpiresAt: createdAt + this.paymentTtlMs,
      paidAt: null,
      activatedAt: null,
      accessExpiresAt: null,
      txid: null,
      peers: [],
    };
    this.state.orders[orderId] = order;
    this._save();
    return { ...this._view(order), accessToken };
  }

  _allocateIps(count, reserved = new Set()) {
    const used = new Set(reserved);
    for (const order of Object.values(this.state.orders)) {
      if (order.status !== 'active') continue;
      for (const peer of order.peers || []) {
        if (!peer.revokedAt) used.add(peer.allowedIp);
      }
    }
    const ips = [];
    for (let octet = 2; octet <= 254 && ips.length < count; octet += 1) {
      const ip = `${this.ipBase}.${octet}`;
      if (!used.has(ip)) { used.add(ip); ips.push(ip); }
    }
    if (ips.length < count) throw new VpnError('vpn_pool_full', 503);
    return ips;
  }

  async confirmOrder({ orderId, token, txid, clientIp = 'unknown' } = {}) {
    const nowMs = this.now();
    await this.cleanupExpired(nowMs);
    const ip = String(clientIp || 'unknown').slice(0, 80);
    this._checkRates([
      { key: `confirm:ip:${ip}:min`, limit: this.rateLimits.confirmPerMinute, windowMs: 60_000 },
      { key: `confirm:ip:${ip}:hour`, limit: this.rateLimits.confirmPerHour, windowMs: 3_600_000 },
      { key: 'confirm:global:min', limit: this.rateLimits.confirmGlobalPerMinute, windowMs: 60_000 },
    ], nowMs);
    const order = this._requireOrder(orderId);
    this._requireToken(order, token);
    this._checkRates([
      { key: `confirm:order:${orderId}`, limit: this.rateLimits.confirmPerOrder, windowMs: this.rateLimits.confirmOrderWindowSec * 1000 },
    ], nowMs);
    if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/i.test(txid)) throw new VpnError('invalid_txid', 400);
    const normalizedTxid = txid.toLowerCase();
    if (order.status === 'active') {
      if (order.txid && order.txid !== normalizedTxid) throw new VpnError('order_already_paid', 409);
      this._resetRate(`confirm:order:${orderId}`);
      return this._view(order, { includeConfigs: true });
    }
    if (order.status !== 'awaiting_payment') throw new VpnError('order_not_payable', 409);
    if (nowMs > order.paymentExpiresAt) {
      order.status = 'expired';
      order.lastError = 'payment_window_expired';
      this._save();
      throw new VpnError('order_expired', 409);
    }
    const usedBy = this.state.usedTxids[normalizedTxid];
    if (usedBy && usedBy !== orderId) throw new VpnError('payment_reused', 409);
    if (usedBy === orderId && order.status === 'active') return this._view(order, { includeConfigs: true });
    let verification;
    try {
      verification = await this.paymentVerifier.verify({ order, txid: normalizedTxid });
    } catch {
      throw new VpnError('verifier_unavailable', 503);
    }
    if (!verification || verification.ok !== true) {
      const reason = verification?.reason || 'payment_not_found';
      if (reason === 'verifier_unavailable') throw new VpnError('verifier_unavailable', 503);
      throw new VpnError('payment_not_confirmed', 402, { reason });
    }
    const plan = VPN_PLANS[order.planId];
    const ips = this._allocateIps(order.devices);
    const created = [];
    try {
      for (let i = 0; i < ips.length; i += 1) {
        const pair = generateWireGuardKeypair();
        const presharedKey = generatePresharedKey();
        const peerId = randomId('peer', 8);
        const allowedIp = ips[i];
        const wireguardConfig = renderClientConfig({
          privateKey: pair.privateKey,
          address: allowedIp,
          dns: this.dns,
          serverPublicKey: this.serverPublicKey,
          presharedKey,
          endpoint: this.endpoint,
          allowedIps: this.allowedIps,
        });
        await this.backend.addPeer({ publicKey: pair.publicKey, presharedKey, allowedIp });
        const aad = this._peerAad(peerId);
        const peer = {
          peerId,
          orderId: order.orderId,
          publicKey: pair.publicKey,
          allowedIp,
          presharedKeyEnc: this._encryptSecret(presharedKey, aad),
          wireguardConfigEnc: this._encryptSecret(wireguardConfig, aad),
          createdAt: this.now(),
          revokedAt: null,
        };
        created.push(peer);
      }
    } catch {
      for (const peer of created) await this._removeBackendPeer(peer);
      order.lastError = 'provision_failed';
      this._save();
      throw new VpnError('provision_failed', 503);
    }
    const activatedAt = nowMs;
    order.status = 'active';
    order.txid = normalizedTxid;
    order.paidAt = activatedAt;
    order.activatedAt = activatedAt;
    order.accessExpiresAt = activatedAt + plan.days * 86_400_000;
    order.peers = created;
    order.lastError = null;
    this.state.usedTxids[normalizedTxid] = order.orderId;
    this._resetRate(`confirm:order:${orderId}`);
    for (const peer of created) {
      this.state.peers[peer.peerId] = {
        peerId: peer.peerId, orderId: order.orderId, publicKey: peer.publicKey, allowedIp: peer.allowedIp,
        createdAt: peer.createdAt, revokedAt: null,
      };
    }
    this._save();
    return this._view(order, { includeConfigs: true });
  }

  async getOrder({ orderId, token } = {}) {
    await this.cleanupExpired();
    const order = this._requireOrder(orderId);
    this._requireToken(order, token);
    return this._view(order, { includeConfigs: true });
  }

  _requireAdmin(token) {
    if (!this.adminToken) throw new VpnError('admin_not_configured', 503);
    if (typeof token !== 'string' || !safeEqualHex(hashToken(token), hashToken(this.adminToken))) throw new VpnError('invalid_admin_token', 401);
  }

  async revokePeer({ peerId, adminToken } = {}) {
    this._requireAdmin(adminToken);
    if (typeof peerId !== 'string' || !/^peer_[a-f0-9]{8,40}$/.test(peerId)) throw new VpnError('invalid_peer_id', 400);
    let found = null;
    for (const order of Object.values(this.state.orders)) {
      const peer = (order.peers || []).find((item) => item.peerId === peerId);
      if (peer) { found = { order, peer }; break; }
    }
    if (!found) throw new VpnError('peer_not_found', 404);
    if (!found.peer.revokedAt) {
      found.peer.revokedAt = this.now();
      found.order.lastError = 'peer_revoked';
      this.state.peers[peerId] ||= { peerId, orderId: found.order.orderId, publicKey: found.peer.publicKey, allowedIp: found.peer.allowedIp, createdAt: found.peer.createdAt };
      this.state.peers[peerId].revokedAt = found.peer.revokedAt;
      await this._removeBackendPeer(found.peer);
      if ((found.order.peers || []).every((item) => item.revokedAt)) found.order.status = 'revoked';
      this._save();
    }
    return { ok: true, peerId, orderId: found.order.orderId, revokedAt: found.peer.revokedAt, status: found.order.status };
  }

  async adminOrders({ adminToken } = {}) {
    this._requireAdmin(adminToken);
    await this.cleanupExpired();
    const orders = Object.values(this.state.orders).map((order) => ({
      ...this._view(order),
      activePeers: (order.peers || []).filter((peer) => !peer.revokedAt).length,
    }));
    return { ok: true, orders, stats: this.status() };
  }

  status() {
    const orders = Object.values(this.state.orders);
    const peers = Object.values(this.state.peers);
    return {
      ok: true,
      service: 'agentcoin-vpn',
      version: 1,
      network: 'AGENTCOIN',
      payTo: this.payTo,
      endpoint: this.endpoint,
      plans: planList(),
      orders: orders.length,
      activeOrders: orders.filter((order) => order.status === 'active').length,
      activePeers: peers.filter((peer) => !peer.revokedAt).length,
      totalPeers: peers.length,
      paymentTtlSec: Math.floor(this.paymentTtlMs / 1000),
      rateLimits: { ...this.rateLimits },
    };
  }
}

export function createVpnApp(opts = {}) {
  return new VpnService(opts);
}
