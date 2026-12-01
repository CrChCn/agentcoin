// Dempster-Shafer trust: honest reputation under uncertainty.
// Frame {T: trustworthy, U: untrustworthy}; mass {t, u, i} with t+u+i=1.
// Result is an interval [Bel(T), Pl(T)] = [t, t+i], not a single number.
// Zero external dependencies, pure functions (node:crypto for evidence hash).
import crypto from 'node:crypto';

export function emptyMass() { return { t: 0, u: 0, i: 1 }; }

// Dempster combination of two independent masses.
export function combine(m1, m2) {
  const a = norm(m1), b = norm(m2);
  const K = a.t * b.u + a.u * b.t; // conflict
  const denom = 1 - K;
  if (!(denom > 0)) return { mass: emptyMass(), conflict: 1 };
  const t = (a.t * b.t + a.t * b.i + a.i * b.t) / denom;
  const u = (a.u * b.u + a.u * b.i + a.i * b.u) / denom;
  const i = Math.max(0, 1 - t - u);
  return { mass: { t, u, i }, conflict: K };
}

function norm(m) {
  const t = Math.max(0, Number(m && m.t) || 0);
  const u = Math.max(0, Number(m && m.u) || 0);
  const s = t + u;
  if (s <= 0) return emptyMass();
  if (s > 1) return { t: t / s, u: u / s, i: 0 };
  return { t, u, i: 1 - s };
}

// Evidence from on-chain escrow record (Laplace smoothing: prior ignorance).
export function massFromEscrow({ paid = 0, refunded = 0 } = {}) {
  const p = Math.max(0, paid | 0), r = Math.max(0, refunded | 0);
  const n = p + r + 2;
  return { t: p / n, u: r / n, i: 2 / n };
}

// Security strikes as weak untrustworthy evidence (each strike 0.05 mass).
export function massFromStrikes(strikes = 0) {
  const k = Math.max(0, Math.min(10, strikes | 0));
  const u = Math.min(0.5, k * 0.05);
  return { t: 0, u, i: 1 - u };
}

// Banned = total untrustworthiness (interval collapses to [0,0]).
export function massBanned() { return { t: 0, u: 1, i: 0 }; }

export function intervalOf(mass) {
  const m = norm(mass);
  return [m.t, m.t + m.i];
}

// Evidence from market history (closed jobs), not from a single escrow row.
// Weight is the NUMBER of closed jobs: volume as weight would let self-dealing
// (pay yourself a lot once) buy reputation. Volume is reported in the card
// stats, never used as mass.
//   expired — открытый эскроу, у которого вышел deadline: деньги вернулись,
//   результат не сдан. Считаем это половиной негативного свидетельства:
//   виноват может быть и заказчик (не принял работу), поэтому не полный минус.
export function massFromMarket({ paid = 0, refunded = 0, expired = 0, counterparties = 0, lastPaidAgeDays = null } = {}) {
  const p = Math.max(0, paid | 0), r = Math.max(0, refunded | 0), x = Math.max(0, expired | 0);
  const deals = p + r + x;
  if (deals === 0) return emptyMass();
  const n = deals + 2; // Laplace prior: ignorance survives thin history
  let t = p / n;
  let u = (r + 0.5 * x) / n;
  let i = 2 / n;
  // Concentration: один контрагент на 2+ закрытых джоба — это «самогон»,
  // пока не доказано обратное. Переводим доверие в незнание, НЕ в недоверие:
  // наказывать за это нельзя, а полагаться — тоже.
  if (deals >= 2 && counterparties <= 1) { const moved = t * 0.5; t -= moved; i += moved; }
  // Staleness: старое свидетельство не исчезает, но перестаёт быть уверенностью.
  const age = Number(lastPaidAgeDays);
  if (Number.isFinite(age) && age > 180) {
    const moved = t * Math.min(0.5, ((age - 180) / 365) * 0.5);
    t -= moved; i += moved;
  }
  return norm({ t, u, i });
}

// Full trust assessment for an address. `market` (optional) replaces the plain
// escrow evidence with the market-history mass — это тот же источник, но с
// поправкой на концентрацию и свежесть; двойного счёта не возникает.
export function assessTrust({ paid = 0, refunded = 0, open = 0, strikes = 0, banned = false, market = null } = {}) {
  const sources = [];
  let acc = emptyMass();
  const esc = market && (market.t + market.u) > 0 ? market : massFromEscrow({ paid, refunded });
  sources.push({ name: market && (market.t + market.u) > 0 ? 'market_history' : 'escrow_record', mass: round3(esc) });
  acc = combine(acc, esc).mass;
  if (strikes > 0) {
    const st = massFromStrikes(strikes);
    sources.push({ name: 'security_strikes', mass: round3(st) });
    acc = combine(acc, st).mass;
  }
  if (banned) {
    acc = massBanned();
    sources.push({ name: 'banned', mass: { t: 0, u: 1, i: 0 } });
  }
  const [lo, hi] = intervalOf(acc);
  return {
    interval: [round4(lo), round4(hi)],
    mass: round3(acc),
    reviews: paid + refunded,
    paid, refunded, open,
    sources,
  };
}

const GRADES = ['A', 'B', 'C', 'D', 'E', 'F'];

// Grade is a function of the LOWER bound (Bel), not the midpoint, and of how
// much history backs it. Так «одна удачная сделка» не даёт A.
export function gradeOf({ lower = 0, deals = 0, banned = false } = {}) {
  if (banned) return 'F';
  if (deals === 0) return 'E';
  if (lower >= 0.85 && deals >= 10) return 'A';
  if (lower >= 0.70 && deals >= 5) return 'B';
  if (lower >= 0.50 && deals >= 2) return 'C';
  if (lower >= 0.30) return 'D';
  return 'E';
}

function verdictOf({ grade, banned, deals }) {
  if (banned) return 'untrusted';
  if (deals === 0) return 'unknown';
  if (grade === 'A' || grade === 'B') return 'trusted';
  if (grade === 'C') return 'provisional';
  if (grade === 'D') return 'risky';
  return 'unproven';
}

// Trust Card — стабильный машинный контракт. Всё, что влияет на оценку, лежит
// в stats/chain, поэтому evidenceHash воспроизводится третьей стороной без
// доверия к этой ноде: подставь те же входы — получи тот же hash.
export function trustCard({
  address, role = 'any', paid = 0, refunded = 0, open = 0, expired = 0,
  strikes = 0, banned = false, volume = 0, counterparties = 0,
  lastPaidAgeDays = null, height = null, tipHash = null, model = 'ds-market/1',
} = {}) {
  const market = massFromMarket({ paid, refunded, expired, counterparties, lastPaidAgeDays });
  const a = assessTrust({ paid, refunded, open, strikes, banned, market });
  const [lower, upper] = a.interval;
  const deals = paid + refunded + expired;
  const grade = gradeOf({ lower, deals, banned });
  const caveats = [];
  if (banned) caveats.push('banned');
  if (strikes > 0) caveats.push('security_strikes');
  if (deals === 0 && open === 0) caveats.push('no_history');
  else if (deals > 0 && deals < 5) caveats.push('thin_history');
  if (deals >= 2 && counterparties <= 1) caveats.push('single_counterparty');
  if (deals > 0 && (refunded + expired) / deals >= 0.2) caveats.push('high_failure_ratio');
  if (expired > 0) caveats.push('expired_escrows');
  if (Number.isFinite(Number(lastPaidAgeDays)) && Number(lastPaidAgeDays) > 180) caveats.push('stale_history');
  if (role === 'provider' && paid === 0) caveats.push('no_provider_record');
  if (role === 'customer' && paid === 0) caveats.push('no_customer_record');

  const stats = {
    paid, refunded, open, expired, deals,
    volume: round2(volume),
    counterparties,
    avgTicket: deals > 0 ? round2(volume / deals) : 0,
    strikes, banned,
  };
  const card = {
    address, role, model,
    grade,
    score: Math.round(lower * 100),
    interval: [lower, upper],
    confidence: round4(Math.max(0, 1 - (a.mass.i || 0))),
    verdict: verdictOf({ grade, banned, deals }),
    mass: a.mass,
    stats,
    caveats,
    sources: a.sources,
    chain: { height, tipHash },
    computedAt: new Date().toISOString(),
  };
  card.evidenceHash = evidenceHashOf({ address, role, model, height, tipHash, stats });
  return card;
}

// Хеш считается только по входам оценки (не по вычисленным полям), поэтому
// его можно пересчитать независимо от кода этой ноды.
function evidenceHashOf({ address, role, model, height, tipHash, stats }) {
  const basis = JSON.stringify({
    address, role, model, height, tipHash,
    paid: stats.paid, refunded: stats.refunded, open: stats.open, expired: stats.expired,
    volume: stats.volume, counterparties: stats.counterparties,
    strikes: stats.strikes, banned: stats.banned,
  });
  return 'sha256:' + crypto.createHash('sha256').update(basis).digest('hex');
}

export function gradeOrder(grade) { return GRADES.indexOf(grade); }

function round3(m) { return { t: +m.t.toFixed(3), u: +m.u.toFixed(3), i: +m.i.toFixed(3) }; }
function round4(x) { return +x.toFixed(4); }
function round2(x) { return +Number(x || 0).toFixed(2); }
