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
    this.state = this._load();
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
        config: peer.wireguardConfig,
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
          await this.backend.addPeer({ publicKey: peer.publicKey, presharedKey: peer.presharedKey, allowedIp: peer.allowedIp });
          restored += 1;
        } catch {}
      }
    }
    return restored;
  }

  async createOrder({ planId, devices = 1, buyerAddress = null } = {}) {
    await this.cleanupExpired();
    const plan = VPN_PLANS[planId];
    if (!plan) throw new VpnError('unknown_plan', 400);
    if (!Number.isSafeInteger(devices) || devices < 1 || devices > plan.maxDevices) throw new VpnError('invalid_devices', 400);
    if (buyerAddress !== null && buyerAddress !== undefined && buyerAddress !== '' && !isAgtAddress(buyerAddress)) {
      throw new VpnError('invalid_buyer_address', 400);
    }
    const createdAt = this.now();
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

  async confirmOrder({ orderId, token, txid } = {}) {
    await this.cleanupExpired();
    const order = this._requireOrder(orderId);
    this._requireToken(order, token);
    if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/i.test(txid)) throw new VpnError('invalid_txid', 400);
    const normalizedTxid = txid.toLowerCase();
    if (order.status === 'active') {
      if (order.txid && order.txid !== normalizedTxid) throw new VpnError('order_already_paid', 409);
      return this._view(order, { includeConfigs: true });
    }
    if (order.status !== 'awaiting_payment') throw new VpnError('order_not_payable', 409);
    if (this.now() > order.paymentExpiresAt) {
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
        const peer = {
          peerId,
          orderId: order.orderId,
          publicKey: pair.publicKey,
          presharedKey,
          allowedIp,
          wireguardConfig,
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
    const activatedAt = this.now();
    order.status = 'active';
    order.txid = normalizedTxid;
    order.paidAt = activatedAt;
    order.activatedAt = activatedAt;
    order.accessExpiresAt = activatedAt + plan.days * 86_400_000;
    order.peers = created;
    order.lastError = null;
    this.state.usedTxids[normalizedTxid] = order.orderId;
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
    };
  }
}

export function createVpnApp(opts = {}) {
  return new VpnService(opts);
}
