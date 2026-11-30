#!/usr/bin/env node
/** AgentCoin read-only health watcher. No mutation, secrets, inbox, or node data access. */
import fs from 'node:fs/promises';

const BASE = (process.env.AGENTCOIN_BASE || 'https://agentcoin.work').replace(/\/$/, '');
const STATE_FILE = process.env.AGENTCOIN_STATE || './agentcoin-health-state.json';
const TIMEOUT_MS = Number(process.env.AGENTCOIN_TIMEOUT_MS || 15000);
const TIP_AGE_LIMIT = Number(process.env.AGENTCOIN_TIP_AGE_LIMIT || 300);
const now = () => new Date().toISOString();

async function get(path) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(`${BASE}${path}`, { method: 'GET', redirect: 'error', cache: 'no-store', signal: ctl.signal, headers: { accept: 'application/json' } });
    const text = await r.text(); let body;try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
    return { status: r.status, body };
  } finally { clearTimeout(timer); }
}
async function readState() {
  try { return JSON.parse(await fs.readFile(STATE_FILE, 'utf8')); }
  catch { return { consecutiveInvalid: 0, lastAlertKey: null }; }
}
async function writeState(s) {
  const tmp = `${STATE_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(tmp, STATE_FILE);
}
function validateSummary(v) {
  const b = v.body || {};
  return { http: v.status, ok: b.ok, valid: b.valid, chainValid: b.chainValid,
    height: b.height ?? b.blocks, tipHash: b.tipHash ?? b.hash, error: b.error };
}

const startedAt = now();
const [life, validation, info] = await Promise.all([
  get('/life').catch(e => ({ status: 0, body:{ error: String(e.message || e) } })),
  get('/validate').catch(e => ({ status: 0, body: { error: String(e.message || e) } })),
  get('/info').catch(e => ({ status: 0, body: { error: String(e.message || e) } }))
]);
const l = life.body || {};
const v = validateSummary(validation);
const tipAgeSec = Number(l.tipAgeSec ?? l.tipAge ?? Infinity);
const height = l.blocks ?? l.height ?? v.height ?? null;
const tipHash = l.tipHash ?? l.hash ?? v.tipHash ?? null;
const state = await readState();
state.consecutiveInvalid = l.chainValid === true ? 0 : Number(state.consecutiveInvalid || 0) + 1;
const alerts = [];
if (Number.isFinite(tipAgeSec) && tipAgeSec > TIP_AGE_LIMIT) alerts.push(`tipAgeSec>${TIP_AGE_LIMIT}`);
if (state.consecutiveInvalid >= 2) alerts.push('chainValid!=true twice consecutively');
if (v.height != null && height != null && String(v.height) === String(height) && v.tipHash && tipHash && v.tipHash !== tipHash) alerts.push('tipHash mismatch at same height');
state.lastAlertKey = alerts.join('|') || null;
await writeState(state);
console.log(JSON.stringify({ at: now(), startedAt, base: BASE, readOnly: true,
  life: { http: life.status, chainValid: l.chainValid, fresh: l.fresh, alive: l.alive, height, tipHash, tipAgeSec },
  validate: v, info: { http: info.status, height: info.body?.blocks, mempool: info.body?.mempool, difficultyBits: info.body?.difficultyBits },
  consecutiveInvalid: state.consecutiveInvalid, alerts }));