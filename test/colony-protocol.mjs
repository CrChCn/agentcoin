import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_SEPOLIA,
  COLONY_PATHS,
  ColonyError,
  DEFAULT_LIMITS,
  TASKS,
  agtToMicro,
  base64urlToBytes,
  bytesToBase64url,
  containsSecret,
  defaultServices,
  generateNodeKeypair,
  randomNonce,
  sha256Hex,
  signRequest,
  validateJobRequest,
  validateRegisterPayload,
  validateWorkRequest,
  verifyRequestSignature,
} from '../colony/protocol.mjs';

test('ECDSA P-256 request signatures: valid, tamper, wrong key and clock skew', async () => {
  const key = await generateNodeKeypair();
  const other = await generateNodeKeypair();
  const ts = 1_760_000_000;
  const nonce = randomNonce();
  const body = JSON.stringify({ hello: 'world' });
  const sig = await signRequest({
    privateKeyJwk: key.privateKey,
    nodeId: 'cf-test',
    method: 'POST',
    path: COLONY_PATHS.heartbeat,
    body,
    ts,
    nonce,
  });
  const verify = (overrides = {}) => verifyRequestSignature({
    publicKeyJwk: key.publicKey,
    nodeId: 'cf-test',
    method: 'POST',
    path: COLONY_PATHS.heartbeat,
    body,
    ts,
    nonce,
    sig,
    nowSec: ts,
    ...overrides,
  });
  assert.equal((await verify()).ok, true);
  assert.equal((await verify({ body: body + ' ' })).reason, 'invalid_signature');
  assert.equal((await verify({ publicKeyJwk: other.publicKey })).reason, 'invalid_signature');
  assert.equal((await verify({ path: COLONY_PATHS.register })).reason, 'invalid_signature');
  assert.equal((await verify({ nowSec: ts + 301 })).reason, 'timestamp_skew');
  assert.equal((await verify({ sig: 'not-a-signature' })).reason, 'invalid_signature');
});

test('base64url roundtrip and SHA-256 helper', async () => {
  const bytes = crypto.getRandomValues(new Uint8Array(64));
  assert.deepEqual(base64urlToBytes(bytesToBase64url(bytes)), bytes);
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('register payload validation for root and paid child', () => {
  const publicKey = { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'B'.repeat(43) };
  const base = {
    v: 1, type: 'register', nodeId: 'root', parentId: null, name: 'root',
    publicKey, apiBase: 'https://colony.test/v1/nodes/root',
    services: defaultServices(), spawn: null, ts: 1_760_000_000, nonce: randomNonce(),
  };
  const root = validateRegisterPayload(base);
  assert.equal(root.parentId, null);
  assert.equal(root.spawn, null);
  assert.equal(root.services.length, Object.keys(TASKS).length);

  const child = validateRegisterPayload({
    ...base, nodeId: 'cf-child', parentId: 'root', name: 'child',
    apiBase: 'https://colony.test/v1/nodes/cf-child',
    spawn: {
      paymentRef: '0x' + 'ab'.repeat(32), network: BASE_SEPOLIA,
      amountMicroUsdc: DEFAULT_LIMITS.spawnPriceAtomic,
      payer: `0x${'34'.repeat(20)}`, asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      payTo: `0x${'12'.repeat(20)}`,
    },
  });
  assert.equal(child.parentId, 'root');
  assert.equal(child.spawn.network, BASE_SEPOLIA);

  assert.throws(() => validateRegisterPayload({ ...base, parentId: null, spawn: child.spawn }), /root_spawn_payment_forbidden/);
  assert.throws(() => validateRegisterPayload({ ...base, nodeId: 'cf-child', parentId: 'root', spawn: null }), /spawn_payment_required/);
  assert.throws(() => validateRegisterPayload({ ...base, parentId: 'root', nodeId: 'cf-child', spawn: { ...child.spawn, amountMicroUsdc: 'abc' } }), /invalid_spawn_amount/);
  assert.throws(() => validateRegisterPayload({ ...base, publicKey: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad' } }), /invalid_public_key/);
  assert.throws(() => validateRegisterPayload({ ...base, apiBase: 'http://example.com' }), /invalid_api_base/);
  assert.throws(() => validateRegisterPayload({ ...base, extra: true }), /invalid_register_payload/);
  assert.throws(() => validateRegisterPayload({ ...base, services: [{ id: 'unknown', priceAgt: 1 }] }), /invalid_services/);
});

test('work, job, AGT units and secret guard', () => {
  assert.equal(agtToMicro('1').toString(), '1000000000');
  assert.equal(agtToMicro('0.000000001').toString(), '1');
  assert.throws(() => agtToMicro('0'), /invalid_agt_amount/);
  assert.throws(() => agtToMicro('1.0000000001'), /invalid_agt_amount/);

  const parsed = validateWorkRequest({ task: 'summarize', input: { text: 'Текст для разбора' } });
  assert.equal(parsed.task, 'summarize');
  assert.equal(parsed.jobId, null);
  assert.equal(validateWorkRequest({ task: 'status', input: {} }).task, 'status');
  assert.throws(() => validateWorkRequest({ task: 'summarize', input: { text: 'x'.repeat(4001) } }), /invalid_input/);
  assert.throws(() => validateWorkRequest({ task: 'summarize', input: { text: 'privateKey=secret-value' } }), /secrets_not_allowed/);
  assert.throws(() => validateWorkRequest({ task: 'summarize', input: { text: 'ok' }, extra: 1 }), /invalid_work_body/);
  assert.throws(() => validateWorkRequest({ task: 'mine', input: { text: 'ok' } }), /unsupported_task/);

  const job = validateJobRequest({ jobId: 'job-1', nodeId: 'cf-child', task: 'summarize', rewardAgt: '5', paymentRef: 'pay-1' });
  assert.equal(job.rewardAgtMicro, '5000000000');
  assert.throws(() => validateJobRequest({ jobId: 'job-1', nodeId: 'cf-child', task: 'summarize', rewardAgt: '0', paymentRef: 'pay-1' }), /invalid_agt_amount/);

  assert.equal(containsSecret('password: abc'), true);
  assert.equal(containsSecret('обычный текст про Agentcoin'), false);
});
