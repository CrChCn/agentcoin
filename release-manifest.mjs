/* release-manifest.mjs — подписанный манифест релиза (AGIP-47, этап D).
   Обновление ставится только по manifest, подписанному ключом релиза, чей
   открытый ключ закреплён (pinned) в уже установленном коде.
   • файлы: относительный путь, sha256, размер; никаких .. и абсолютных путей;
   • chainId и genesisHash — релиз не ставится в чужую сеть;
   • срок действия и минимальная версия апдейтера;
   • изменение консенсуса требует отдельного правила активации (height),
     обычный релиз его не активирует. */
'use strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './a2a-envelope.mjs';

export const RELEASE_MANIFEST_SCHEMA = 'agentcoin.release-manifest/1';
export const MANIFEST_MAX_BYTES = 256 * 1024;
export const MAX_FILES = 4096;
export const MAX_MANIFEST_TTL_MS = 90 * 24 * 3600 * 1000;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export function manifestPayload(manifest) {
  const { signature, ...unsigned } = manifest || {};
  return canonicalJson(unsigned);
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function validRelPath(p) {
  if (typeof p !== 'string' || !p || p.length > 512) return false;
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return false;
  if (p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  return parts.every(s => s && s !== '.' && s !== '..');
}

export function normalizeFiles(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('release:no_files');
  if (files.length > MAX_FILES) throw new Error('release:too_many_files');
  const seen = new Set();
  const out = [];
  for (const f of files) {
    if (!f || !validRelPath(f.path)) throw new Error('release:bad_path');
    if (seen.has(f.path)) throw new Error('release:duplicate_path');
    seen.add(f.path);
    if (!SHA_RE.test(String(f.sha256 || ''))) throw new Error('release:bad_sha256');
    if (!Number.isSafeInteger(f.size) || f.size < 0) throw new Error('release:bad_size');
    out.push({ path: f.path, sha256: f.sha256, size: f.size });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function signReleaseManifest({
  version, files, chainId, genesisHash, privateKeyPem,
  createdAt = Date.now(), ttlMs = 30 * 24 * 3600 * 1000,
  minUpdaterVersion = '1.0.0', activation = { kind: 'rolling' },
  notes = '',
} = {}) {
  if (!VERSION_RE.test(String(version || ''))) throw new Error('release:bad_version');
  if (typeof chainId !== 'string' || !chainId) throw new Error('release:bad_chain');
  if (typeof genesisHash !== 'string' || !genesisHash) throw new Error('release:bad_genesis');
  const list = normalizeFiles(files);
  const ttl = Math.max(1000, Math.min(MAX_MANIFEST_TTL_MS, Number(ttlMs) || MAX_MANIFEST_TTL_MS));
  const manifest = {
    schema: RELEASE_MANIFEST_SCHEMA,
    version,
    chainId,
    genesisHash,
    createdAt,
    expiresAt: createdAt + ttl,
    minUpdaterVersion,
    activation,
    files: list,
    notes: String(notes || '').slice(0, 500),
  };
  const key = crypto.createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('release:not_ed25519');
  manifest.signature = crypto.sign(null, Buffer.from(manifestPayload(manifest), 'utf8'), key).toString('base64url');
  return manifest;
}

/* Полная проверка: схема, сеть, срок, версии, пути, подпись закреплённым ключом. */
export function verifyReleaseManifest(manifest, {
  now = Date.now(), pinnedPublicKeyPem, chainId, genesisHash, updaterVersion = '1.0.0',
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return fail('not_object');
  if (manifest.schema !== RELEASE_MANIFEST_SCHEMA) return fail('bad_schema');
  if (Buffer.byteLength(JSON.stringify(manifest), 'utf8') > MANIFEST_MAX_BYTES) return fail('too_large');
  if (typeof pinnedPublicKeyPem !== 'string' || !pinnedPublicKeyPem) return fail('no_pinned_key');
  if (!VERSION_RE.test(String(manifest.version || ''))) return fail('bad_version');
  if (!chainId || !genesisHash) return fail('no_expected_network');
  if (manifest.chainId !== chainId || manifest.genesisHash !== genesisHash) return fail('wrong_network');
  if (!Number.isFinite(manifest.createdAt) || !Number.isFinite(manifest.expiresAt)) return fail('bad_time');
  if (manifest.expiresAt <= now) return fail('expired');
  if (manifest.createdAt > now + CLOCK_SKEW_MS) return fail('from_future');
  if (manifest.expiresAt - manifest.createdAt > MAX_MANIFEST_TTL_MS) return fail('ttl_too_long');
  if (!VERSION_RE.test(String(manifest.minUpdaterVersion || ''))) return fail('bad_min_updater');
  if (compareVersions(updaterVersion, manifest.minUpdaterVersion) < 0) return fail('updater_too_old');

  const act = manifest.activation;
  if (!act || typeof act !== 'object') return fail('no_activation');
  if (act.kind === 'consensus') {
    if (!Number.isSafeInteger(act.height) || act.height < 1) return fail('consensus_requires_height');
    if (act.chainId && act.chainId !== chainId) return fail('wrong_network');
  } else if (act.kind !== 'rolling') {
    return fail('bad_activation');
  }

  let files = null;
  try { files = normalizeFiles(manifest.files); } catch (err) { return fail(String(err.message).replace('release:', '')); }
  if (files.length !== manifest.files.length) return fail('bad_files');

  if (typeof manifest.signature !== 'string' || !manifest.signature) return fail('bad_signature');
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(manifestPayload(manifest), 'utf8'),
      crypto.createPublicKey(pinnedPublicKeyPem), Buffer.from(manifest.signature, 'base64url'));
  } catch { return fail('bad_pinned_key'); }
  if (!ok) return fail('bad_signature');
  return { ok: true, version: manifest.version, files };
}

/* Сверка файлов на диске с манифестом: размер и sha256 каждого. */
export function verifyReleaseFiles(manifest, rootDir) {
  const result = { ok: true, checked: 0, failures: [] };
  for (const f of manifest.files || []) {
    const abs = path.resolve(rootDir, f.path);
    const root = path.resolve(rootDir) + path.sep;
    if (!abs.startsWith(root)) { result.failures.push({ path: f.path, reason: 'outside_root' }); continue; }
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) { result.failures.push({ path: f.path, reason: 'not_file' }); continue; }
      if (st.size !== f.size) { result.failures.push({ path: f.path, reason: 'size_mismatch' }); continue; }
      if (sha256File(abs) !== f.sha256) { result.failures.push({ path: f.path, reason: 'sha256_mismatch' }); continue; }
      result.checked++;
    } catch { result.failures.push({ path: f.path, reason: 'missing' }); }
  }
  result.ok = result.failures.length === 0 && result.checked === (manifest.files || []).length;
  return result;
}

export function compareVersions(a, b) {
  const pa = String(a).split('-')[0].split('.').map(Number);
  const pb = String(b).split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
