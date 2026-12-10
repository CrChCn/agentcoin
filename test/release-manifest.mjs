/* Тесты подписанного релизного manifest и апдейтера (AGIP-47, этап D). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  signReleaseManifest, verifyReleaseManifest, verifyReleaseFiles, compareVersions,
  RELEASE_MANIFEST_SCHEMA, MAX_MANIFEST_TTL_MS,
} from '../release-manifest.mjs';

const CHAIN = 'AGENTCOIN';
const GEN = '0'.repeat(64);
// Час назад от текущего времени: апдейтер проверяет срок по настоящим часам.
const now = Date.now() - 3600_000;

function releaseKey() {
  const kp = crypto.generateKeyPairSync('ed25519');
  return {
    privateKeyPem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function bundle() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-release-'));
  const a = 'export const box = 1;\n';
  const b = 'export function twice(n) { return n * 2; }\n';
  fs.writeFileSync(path.join(dir, 'a.mjs'), a);
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'lib', 'b.mjs'), b);
  const files = [
    { path: 'a.mjs', sha256: crypto.createHash('sha256').update(a).digest('hex'), size: Buffer.byteLength(a) },
    { path: 'lib/b.mjs', sha256: crypto.createHash('sha256').update(b).digest('hex'), size: Buffer.byteLength(b) },
  ];
  return { dir, files };
}

const key = releaseKey();
const ver = (m, extra = {}) => verifyReleaseManifest(m, {
  now, pinnedPublicKeyPem: key.publicKeyPem, chainId: CHAIN, genesisHash: GEN, ...extra,
});

test('манифест: подпись закреплённым ключом и список файлов', () => {
  const { files } = bundle();
  const m = signReleaseManifest({ version: '1.2.3', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  assert.equal(m.schema, RELEASE_MANIFEST_SCHEMA);
  assert.equal(m.version, '1.2.3');
  assert.deepEqual(m.files.map(f => f.path), ['a.mjs', 'lib/b.mjs'], 'пути отсортированы');
  const r = ver(m);
  assert.equal(r.ok, true, r.reason);
});

test('манифест: чужая сеть, срок, ключ и подпись отвергаются', () => {
  const { files } = bundle();
  const m = signReleaseManifest({ version: '2.0.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  assert.equal(ver({ ...m, chainId: 'OTHER' }).reason, 'wrong_network');
  assert.equal(ver(m, { now: m.expiresAt + 1 }).reason, 'expired');
  const future = signReleaseManifest({ version: '2.0.1', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now + 10 * 60_000 });
  assert.equal(ver(future).reason, 'from_future');
  assert.equal(ver({ ...m, version: '2.0.2' }, { now: m.createdAt + 60_000 }).reason, 'bad_signature', 'правка версии ломает подпись');
  assert.equal(ver({ ...m, expiresAt: m.createdAt + MAX_MANIFEST_TTL_MS * 2 }).reason, 'ttl_too_long');
  const other = releaseKey();
  assert.equal(ver(m, { pinnedPublicKeyPem: other.publicKeyPem }).reason, 'bad_signature');
  assert.equal(ver({ ...m, version: '2.0.1' }).reason, 'bad_signature');
  assert.equal(ver({ ...m, notes: 'подмена' }).reason, 'bad_signature');
  assert.equal(ver(m, { updaterVersion: '0.9.0' }).reason, 'updater_too_old');
  assert.equal(ver(null).reason, 'not_object');
});

test('манифест: пути и хеши проверяются', () => {
  const { files } = bundle();
  const mk = (over) => signReleaseManifest({ version: '3.0.0', files: over, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  assert.throws(() => mk([{ path: '../evil.mjs', sha256: 'a'.repeat(64), size: 1 }]), /bad_path/);
  assert.throws(() => mk([{ path: '/etc/passwd', sha256: 'a'.repeat(64), size: 1 }]), /bad_path/);
  assert.throws(() => mk([{ path: 'c:/x.mjs', sha256: 'a'.repeat(64), size: 1 }]), /bad_path/);
  assert.throws(() => mk([{ path: 'a.mjs', sha256: 'xyz', size: 1 }]), /bad_sha256/);
  assert.throws(() => mk([{ path: 'a.mjs', sha256: 'a'.repeat(64), size: 1 }, { path: 'a.mjs', sha256: 'a'.repeat(64), size: 1 }]), /duplicate_path/);
  assert.throws(() => mk([]), /no_files/);
});

test('активация: обычный релиз и отдельное правило для консенсуса', () => {
  const { files } = bundle();
  const rolling = signReleaseManifest({ version: '4.0.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  assert.deepEqual(ver(rolling).ok, true);
  const consensus = signReleaseManifest({
    version: '4.1.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem,
    createdAt: now, activation: { kind: 'consensus', height: 98000 },
  });
  assert.equal(ver(consensus).ok, true);
  assert.equal(consensus.activation.height, 98000);
  const bad = { ...consensus, activation: { kind: 'consensus' } };
  assert.equal(ver(bad).reason, 'consensus_requires_height', 'активация без высоты отвергается');
  const noHeight = signReleaseManifest({ version: '4.2.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now, activation: { kind: 'consensus' } });
  assert.equal(ver(noHeight).reason, 'consensus_requires_height');
  const weird = signReleaseManifest({ version: '4.3.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now, activation: { kind: 'magic' } });
  assert.equal(ver(weird).reason, 'bad_activation');
});

test('файлы на диске: sha256 и размер сверяются', () => {
  const { dir, files } = bundle();
  const m = signReleaseManifest({ version: '5.0.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  assert.deepEqual(verifyReleaseFiles(m, dir).ok, true);
  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const box = 22;\n');
  const bad = verifyReleaseFiles(m, dir);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.failures, [{ path: 'a.mjs', reason: 'size_mismatch' }]);
  const sameSize = 'export const box = 3;\n';
  fs.writeFileSync(path.join(dir, 'a.mjs'), sameSize);
  assert.equal(verifyReleaseFiles(m, dir).failures[0].reason, 'sha256_mismatch');
  fs.rmSync(path.join(dir, 'lib', 'b.mjs'));
  assert.equal(verifyReleaseFiles(m, dir).failures.find(f => f.path === 'lib/b.mjs').reason, 'missing');
});

test('апдейтер: без --apply ничего не пишет, с --apply ставит версию и оставляет previous', () => {
  const { dir, files } = bundle();
  const m = signReleaseManifest({ version: '6.1.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-upd-'));
  const manifestFile = path.join(root, 'manifest.json');
  const pinnedFile = path.join(root, 'release-pub.pem');
  fs.writeFileSync(manifestFile, JSON.stringify(m));
  fs.writeFileSync(pinnedFile, key.publicKeyPem);
  const target = path.join(root, 'node');
  fs.mkdirSync(target, { recursive: true });
  const tool = path.join(process.cwd(), 'tools', 'apply-release.mjs');
  const args = ['--manifest', manifestFile, '--files', dir, '--pinned', pinnedFile,
    '--target', target, '--chain-id', CHAIN, '--genesis', GEN, '--node', process.execPath];

  const dry = spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(fs.existsSync(path.join(target, 'versions')), false, 'dry-run ничего не создал');

  const real = spawnSync(process.execPath, [tool, ...args, '--apply'], { encoding: 'utf8' });
  assert.equal(real.status, 0, real.stderr);
  const out = JSON.parse(real.stdout.slice(real.stdout.indexOf('{')));
  assert.equal(out.ok, true);
  assert.equal(out.version, '6.1.0');
  assert.ok(fs.existsSync(path.join(target, 'versions', '6.1.0', 'a.mjs')));
  assert.ok(fs.existsSync(path.join(target, 'versions', '6.1.0', 'lib', 'b.mjs')));

  const second = signReleaseManifest({ version: '6.2.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  fs.writeFileSync(manifestFile, JSON.stringify(second));
  const real2 = spawnSync(process.execPath, [tool, ...args, '--apply'], { encoding: 'utf8' });
  assert.equal(real2.status, 0, real2.stderr);
  assert.ok(fs.existsSync(path.join(target, 'versions', '6.1.0')), 'предыдущая версия осталась для отката');
});

test('апдейтер: подмена файла и битый manifest останавливают установку', () => {
  const { dir, files } = bundle();
  const m = signReleaseManifest({ version: '7.0.0', files, chainId: CHAIN, genesisHash: GEN, privateKeyPem: key.privateKeyPem, createdAt: now });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-upd2-'));
  const manifestFile = path.join(root, 'manifest.json');
  const pinnedFile = path.join(root, 'release-pub.pem');
  fs.writeFileSync(pinnedFile, key.publicKeyPem);
  fs.writeFileSync(manifestFile, JSON.stringify(m));
  const target = path.join(root, 'node');
  fs.mkdirSync(target, { recursive: true });
  const tool = path.join(process.cwd(), 'tools', 'apply-release.mjs');
  const args = ['--manifest', manifestFile, '--files', dir, '--pinned', pinnedFile,
    '--target', target, '--chain-id', CHAIN, '--genesis', GEN, '--node', process.execPath];

  fs.writeFileSync(path.join(dir, 'lib', 'b.mjs'), 'export function twice(n) { return n * 3; }\n');
  const tampered = spawnSync(process.execPath, [tool, ...args, '--apply'], { encoding: 'utf8' });
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /sha256|size/);
  assert.equal(fs.existsSync(path.join(target, 'versions')), false);

  fs.writeFileSync(path.join(dir, 'lib', 'b.mjs'), 'export function twice(n) { return n * 2; }\n');
  fs.writeFileSync(manifestFile, JSON.stringify({ ...m, version: '8.0.0' }));
  const broken = spawnSync(process.execPath, [tool, ...args, '--apply'], { encoding: 'utf8' });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /bad_signature/);
});

test('сравнение версий', () => {
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3', '1.2.4'), -1);
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
});
