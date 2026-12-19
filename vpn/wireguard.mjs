// WireGuard key helpers, config renderer and pluggable peer backends.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export function deriveWireGuardPublicKey(privateKeyBase64) {
  const raw = Buffer.from(String(privateKeyBase64), 'base64');
  if (raw.length !== 32) throw new Error('invalid_wireguard_private_key');
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicDer = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return publicDer.subarray(-32).toString('base64');
}

export function generateWireGuardKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const privateRaw = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const publicRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  if (publicRaw.toString('base64') !== deriveWireGuardPublicKey(privateRaw.toString('base64'))) {
    throw new Error('wireguard_keypair_mismatch');
  }
  return { privateKey: privateRaw.toString('base64'), publicKey: publicRaw.toString('base64') };
}

export function generatePresharedKey() {
  return crypto.randomBytes(32).toString('base64');
}

export function validateWireGuardKey(value, name = 'wireguard_key') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=?$/.test(value)) {
    throw new Error(`invalid_${name}`);
  }
  const raw = Buffer.from(value, 'base64');
  if (raw.length !== 32) throw new Error(`invalid_${name}`);
  return value;
}

export function validateEndpoint(value) {
  const endpoint = String(value || '').trim();
  if (!/^[A-Za-z0-9.\-\[\]:]{3,255}$/.test(endpoint) || !endpoint.includes(':')) {
    throw new Error('invalid_vpn_endpoint');
  }
  return endpoint;
}

export function renderClientConfig({
  privateKey,
  address,
  dns = '1.1.1.1, 1.0.0.1',
  serverPublicKey,
  presharedKey,
  endpoint,
  allowedIps = '0.0.0.0/0, ::/0',
  persistentKeepalive = 25,
}) {
  validateWireGuardKey(privateKey, 'client_private_key');
  validateWireGuardKey(serverPublicKey, 'server_public_key');
  validateWireGuardKey(presharedKey, 'preshared_key');
  if (typeof address !== 'string' || !/^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/.test(address)) {
    throw new Error('invalid_vpn_address');
  }
  const safeEndpoint = validateEndpoint(endpoint);
  const safeDns = String(dns || '').replace(/[^0-9a-fA-F:.,\s-]/g, '').trim() || '1.1.1.1';
  const safeAllowed = String(allowedIps || '').replace(/[^0-9a-fA-F:.,/\s-]/g, '').trim() || '0.0.0.0/0, ::/0';
  return [
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${address}/32`,
    `DNS = ${safeDns}`,
    '',
    '[Peer]',
    `PublicKey = ${serverPublicKey}`,
    `PresharedKey = ${presharedKey}`,
    `Endpoint = ${safeEndpoint}`,
    `AllowedIPs = ${safeAllowed}`,
    `PersistentKeepalive = ${Math.max(0, Math.min(120, Math.floor(Number(persistentKeepalive) || 25)))}`,
    '',
  ].join('\n');
}

export class MemoryWireGuardBackend {
  constructor() { this.peers = new Map(); this.addCount = 0; this.removeCount = 0; }
  async addPeer({ publicKey, presharedKey, allowedIp }) {
    this.addCount += 1;
    this.peers.set(publicKey, { publicKey, presharedKey, allowedIp });
  }
  async removePeer({ publicKey }) {
    this.removeCount += 1;
    this.peers.delete(publicKey);
  }
  async listPeers() { return [...this.peers.values()].map((p) => ({ ...p })); }
}

export class ExecWireGuardBackend {
  constructor({ interfaceName = 'wg0', wgBinary = 'wg', exec = execFileSync } = {}) {
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(String(interfaceName))) throw new Error('invalid_wireguard_interface');
    this.interfaceName = String(interfaceName);
    this.wgBinary = String(wgBinary);
    this.exec = exec;
  }
  _run(args, options = {}) {
    return this.exec(this.wgBinary, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options });
  }
  async addPeer({ publicKey, presharedKey, allowedIp }) {
    validateWireGuardKey(publicKey, 'peer_public_key');
    validateWireGuardKey(presharedKey, 'preshared_key');
    if (!/^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(allowedIp)) {
      throw new Error('invalid_peer_allowed_ip');
    }
    // PSK передаётся через временный файл 0600, чтобы не светить его в списке процессов
    // и не зависеть от поддержки /dev/stdin в wg.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-wg-'));
    try {
      const pskFile = path.join(dir, 'psk');
      fs.writeFileSync(pskFile, `${presharedKey}\n`, { mode: 0o600 });
      this._run(['set', this.interfaceName, 'peer', publicKey, 'preshared-key', pskFile, 'allowed-ips', `${allowedIp}/32`]);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
  async removePeer({ publicKey }) {
    validateWireGuardKey(publicKey, 'peer_public_key');
    this._run(['set', this.interfaceName, 'peer', publicKey, 'remove']);
  }
}

export function isWireGuardKey(value) {
  try { validateWireGuardKey(value); return true; } catch { return false; }
}
