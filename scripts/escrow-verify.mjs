#!/usr/bin/env node
// Проверка квитанций escrow: находит receiptSig + workerPub в инбоксе работника и проверяет
// подпись над digest. НИЧЕГО НЕ ПЛАТИТ и не подписывает — печатает вердикт для оператора.
// Запуск: node scripts/escrow-verify.mjs  (на ноде, loopback; нужен доступ к /agent/inbox)
import crypto from 'node:crypto';

const BASE = process.env.NODE_BASE || 'http://127.0.0.1:9335';
const LIMIT = Number(process.env.ESCROW_VERIFY_LIMIT || 20);

const sha256d = (s) => {
  const one = crypto.createHash('sha256').update(s, 'utf8').digest();
  return crypto.createHash('sha256').update(one).digest('hex');
};
const digestFor = (escId, taskHash, to, amount) =>
  sha256d(JSON.stringify({ role: 'escrow-receipt', escId, taskHash, to, amount }));

// ed25519 public key: PEM уже годится, hex (64 символа) оборачиваем в DER SPKI.
function pubKey(material) {
  const s = String(material || '').trim();
  if (s.includes('BEGIN PUBLIC KEY')) return crypto.createPublicKey(s);
  if (/^[0-9a-f]{64}$/i.test(s)) {
    const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(s, 'hex')]);
    return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  }
  return null;
}

async function get(path) {
  const r = await fetch(BASE + path, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('http_' + r.status);
  return r.json();
}

const out = [];
let state;
try { state = await get('/escrow/state'); } catch (e) {
  console.log(JSON.stringify({ at: new Date().toISOString(), error: 'escrow_state_unavailable', detail: String(e.message || e) }));
  process.exit(0);
}

const open = (state.escrows || []).filter((e) => e && e.status === 'open' && e.worker && !(e.paidOut > 0)).slice(0, LIMIT);

for (const e of open) {
  const rec = { escId: e.escId, worker: e.worker, amount: e.openedAmount, verdict: 'no_receipt' };
  try {
    const ib = await get('/agent/inbox?address=' + encodeURIComponent(e.worker));
    const msgs = (ib.messages || []).filter((m) => m && m.from === 'agent');
    let sig = null, pub = null, at = null;
    for (const m of msgs.slice(-20)) {
      const s = String(m.text || '');
      const sm = s.match(/[0-9a-f]{128}/i);
      const pm = s.match(/(-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----)|(?:\bpub\b[^0-9a-f]{0,12}([0-9a-f]{64})\b)/i);
      if (!sm || !pm) continue;
      const cand = pubKey(pm[1] || pm[2]);
      if (!cand) continue;
      // берём последнее сообщение, где есть и подпись, и ключ
      sig = sm[0]; pub = cand; at = m.at;
    }
    if (!sig || !pub) { rec.note = 'worker_pub_and_sig_not_found_in_inbox'; }
    else {
      const digest = digestFor(e.escId, e.taskHash, e.worker, Number(e.openedAmount));
      const ok = crypto.verify(null, Buffer.from(digest, 'hex'), pub, Buffer.from(sig, 'hex'));
      rec.verdict = ok ? 'verified' : 'mismatch';
      rec.sigAt = at ? new Date(at).toISOString() : null;
      rec.digest = digest.slice(0, 16) + '…';
      if (ok) rec.next = 'оператор подписывает payout: POST /escrow/payout {escId, workerReceiptSig, workerPub, employerConfirm}';
    }
  } catch (err) { rec.verdict = 'error'; rec.note = String(err.message || err); }
  out.push(rec);
}

console.log(JSON.stringify({ at: new Date().toISOString(), checked: out.length, results: out }));
